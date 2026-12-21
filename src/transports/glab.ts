import { type ExecException, execFile } from "node:child_process";
import { GitLabReadError, type GitLabReader, parseGitLabHost } from "../gitlab.js";
import { hierarchyQuery, issueBatchQuery, parseIssueBatch } from "./glab-graphql.js";

export interface GlabGitLabReaderOptions {
  /** GitLab host; a port is dropped, since glab configures it per host. Omit for the authenticated host of the current Git directory, or gitlab.com. */
  host?: string;
  /** Path or name of the glab executable (default `glab`). */
  binary?: string;
  timeoutMs?: number;
  maxBufferBytes?: number;
}

const READ_PATH =
  /^projects\/[A-Za-z0-9%._-]+\/(?:issues|merge_requests)\/[1-9]\d*(?:\/[a-z_]+)?(?:\?[a-z_]+=\w+(?:&[a-z_]+=\w+)*)?$/;

const HTTP_CODES: Record<string, string> = {
  "401": "UNAUTHORIZED",
  "403": "FORBIDDEN",
  "404": "NOT_FOUND",
  "429": "RATE_LIMITED",
};

function clean(value: string): string {
  return value
    .replace(/\p{Cc}/gu, " ")
    .trim()
    .slice(0, 300);
}

/** The HTTP status glab prints for a failed call, either as `(HTTP 429)` or as `glab: HTTP 429`. */
function httpStatus(stderr: string): string | undefined {
  return stderr.match(/\(HTTP (\d{3})\)/)?.[1] ?? stderr.match(/^glab: HTTP (\d{3})\b/m)?.[1];
}

function failure(error: ExecException, stderr: string) {
  if (error.code === "ENOENT")
    return new GitLabReadError("GLAB_NOT_FOUND", "glab is not installed or not on PATH");
  if (error.killed || error.signal)
    return new GitLabReadError("TIMEOUT", "glab did not finish in time");
  // A route an instance does not offer answers with a bare `glab: HTTP 404` and no message.
  if (/^glab: HTTP 404$/m.test(stderr))
    return new GitLabReadError("ROUTE_NOT_FOUND", clean(stderr));
  // glab prints "message (HTTP 404)" for a JSON error body and a bare "glab: HTTP 429" line otherwise.
  const status = httpStatus(stderr);
  return new GitLabReadError(
    (status && HTTP_CODES[status]) || "GLAB_FAILED",
    clean(stderr) || clean(error.message),
  );
}

const MIN_VERSION = [1, 126] as const;

/** Parses `glab version` output such as `glab 1.126.0 (abc123)`; older releases print `glab version 1.x.y`. */
function parseVersion(output: string): [number, number] | undefined {
  const match = output.trim().match(/^glab (?:version )?v?(\d+)\.(\d+)\.\d+/);
  return match ? [Number(match[1]), Number(match[2])] : undefined;
}

/**
 * Reads GitLab REST resources and batched GraphQL queries through glab without a shell.
 * glab holds the credentials, including `GITLAB_TOKEN`; this reader never sees a token.
 */
export function glabGitLabReader(options: GlabGitLabReaderOptions = {}): GitLabReader {
  const host = options.host === undefined ? undefined : parseGitLabHost(options.host);
  const binary = options.binary ?? "glab";
  const timeout = options.timeoutMs ?? 60_000;
  const maxBuffer = options.maxBufferBytes ?? 32 * 1024 * 1024;
  // glab 1.126 and later send GITLAB_TOKEN only to configured hosts; older ones send it to any --hostname.
  let supported: Promise<void> | undefined;
  const checkVersion = () =>
    new Promise<void>((resolve, reject) => {
      execFile(
        binary,
        ["version"],
        { encoding: "utf8", timeout, maxBuffer: 64 * 1024, killSignal: "SIGKILL" },
        (error, stdout, stderr) => {
          if (error) return reject(failure(error, stderr));
          const version = parseVersion(stdout);
          if (!version)
            return reject(
              new GitLabReadError("GLAB_VERSION_UNKNOWN", "could not read the glab version"),
            );
          const [major, minor] = version;
          if (major < MIN_VERSION[0] || (major === MIN_VERSION[0] && minor < MIN_VERSION[1]))
            return reject(
              new GitLabReadError(
                "GLAB_TOO_OLD",
                `glab ${major}.${minor} is older than ${MIN_VERSION.join(".")}; update glab`,
              ),
            );
          resolve();
        },
      );
    });
  // glab takes a bare hostname; its host configuration supplies a nondefault API port.
  const hostname = host?.replace(/:\d+$/, "");
  const hostArgs = hostname ? ["--hostname", hostname] : [];

  /**
   * Runs one `glab api` call. With `input`, the body goes to stdin and stdout may start with the
   * `--include` HTTP status line, so a GraphQL 429 is visible even when stderr has no status.
   * `graphql` allows an errors envelope as the answer, but only after any HTTP status failure.
   */
  async function run(args: string[], input?: string, graphql = false): Promise<unknown> {
    supported ??= checkVersion();
    await supported;
    return new Promise((resolve, reject) => {
      const child = execFile(
        binary,
        ["api", ...args],
        { encoding: "utf8", timeout, maxBuffer, killSignal: "SIGKILL" },
        (error, stdout, stderr) => {
          const status = stdout.match(/^HTTP\/[\d.]+ (\d{3})\b/)?.[1];
          const mapped = status ? HTTP_CODES[status] : undefined;
          if (mapped) return reject(new GitLabReadError(mapped, clean(stderr) || `HTTP ${status}`));
          if (status?.startsWith("5"))
            return reject(new GitLabReadError("SERVER_ERROR", `HTTP ${status}`));
          const separator = status ? /\r?\n\r?\n/.exec(stdout) : undefined;
          const body = separator ? stdout.slice(separator.index + separator[0].length) : stdout;
          let payload: unknown;
          let parsed = false;
          try {
            payload = JSON.parse(body);
            parsed = true;
          } catch {}
          // A process or HTTP status failure outranks the body: a REST error body can carry an
          // `errors` array, and only a GraphQL response may report errors that way.
          const failed = error ? failure(error, stderr) : undefined;
          if (
            failed &&
            (!graphql || httpStatus(stderr) !== undefined || failed.code !== "GLAB_FAILED")
          )
            return reject(failed);
          if (graphql && parsed && Array.isArray((payload as { errors?: unknown })?.errors))
            return resolve(payload);
          if (failed) return reject(failed);
          if (!parsed)
            return reject(new GitLabReadError("INVALID_PAYLOAD", "glab did not print JSON"));
          resolve(payload);
        },
      );
      if (input) {
        child.stdin?.on("error", () => {});
        child.stdin?.end(input);
      }
    });
  }

  const graphql = (query: string) =>
    run(
      [
        "--method",
        "POST",
        ...hostArgs,
        "graphql",
        "--include",
        "--header",
        "Content-Type: application/json",
        "--input",
        "-",
      ],
      JSON.stringify({ query }),
      true,
    );

  return {
    label: "glab",
    async get(path) {
      if (!READ_PATH.test(path)) throw new GitLabReadError("INVALID_PATH");
      return run(["--method", "GET", ...hostArgs, path]);
    },
    async getIssues(items) {
      const { query, variables } = issueBatchQuery(items);
      const payload = await run(
        [
          "--method",
          "POST",
          ...hostArgs,
          "graphql",
          "--include",
          "--header",
          "Content-Type: application/json",
          "--input",
          "-",
        ],
        JSON.stringify({ query, variables }),
        true,
      );
      return parseIssueBatch(payload, items);
    },
    async getHierarchy(path, iid, after) {
      return graphql(hierarchyQuery(path, iid, after));
    },
  };
}
