import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { glabGitLabReader } from "./glab.js";

const dir = mkdtempSync(join(tmpdir(), "issue-graph-glab-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const VERSION = `if [ "$1" = version ]; then echo 'glab 1.126.0 (abc1234)'; exit 0; fi`;

function stub(name: string, body: string, version = VERSION): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${version}\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

describe("glabGitLabReader", () => {
  test("runs one GET through glab api with the host and no shell", async () => {
    const log = join(dir, "args.txt");
    const binary = stub(
      "glab-ok",
      `for a in "$@"; do printf '%s\\n' "$a"; done > '${log}'\necho '{"iid":1}'`,
    );
    const reader = glabGitLabReader({ binary, host: "gitlab.example.com" });
    expect(reader.label).toBe("glab");
    const path = "projects/acme%2Fapi/issues/1/notes?per_page=100&page=2";
    expect(await reader.get(path)).toEqual({ iid: 1 });
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
      "api",
      "--method",
      "GET",
      "--hostname",
      "gitlab.example.com",
      path,
    ]);
  });

  test("passes glab the hostname without a port", async () => {
    const log = join(dir, "port.txt");
    const binary = stub("glab-port", `printf '%s ' "$@" > '${log}'\necho '{}'`);
    await glabGitLabReader({ binary, host: "gitlab.example.com:8443" }).get(
      "projects/acme%2Fapi/issues/1",
    );
    expect(readFileSync(log, "utf8")).toContain("--hostname gitlab.example.com projects/");
  });

  test("omits --hostname to use glab's default host", async () => {
    const log = join(dir, "default.txt");
    const binary = stub("glab-default", `printf '%s ' "$@" > '${log}'\necho '[]'`);
    await glabGitLabReader({ binary }).get("projects/acme%2Fapi/merge_requests/1");
    expect(readFileSync(log, "utf8")).not.toContain("--hostname");
  });

  test("rejects paths outside the read routes and hosts that could become flags", async () => {
    const binary = stub("glab-never", "exit 99");
    const reader = glabGitLabReader({ binary });
    for (const path of [
      "projects/acme%2Fapi/issues/1/notes?body=x&per_page=1;rm",
      "projects/acme/api/issues/1",
      "user",
      "--method=POST projects/acme%2Fapi/issues/1",
    ])
      await expect(reader.get(path)).rejects.toMatchObject({ code: "INVALID_PATH" });
    expect(() => glabGitLabReader({ host: "--hostname=evil" })).toThrow(/Invalid GitLab host/);
  });

  test("maps HTTP failures, a missing binary, and non-JSON output to codes", async () => {
    const notFound = stub(
      "glab-404",
      `echo '{"message":"404 Project Not Found"}'\necho 'glab: 404 Project Not Found (HTTP 404)' >&2\nexit 1`,
    );
    await expect(
      glabGitLabReader({ binary: notFound }).get("projects/acme%2Fapi/issues/1"),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const unauthorized = stub("glab-401", `echo 'glab: 401 Unauthorized (HTTP 401)' >&2\nexit 1`);
    await expect(
      glabGitLabReader({ binary: unauthorized }).get("projects/acme%2Fapi/issues/1/links"),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(
      glabGitLabReader({ binary: join(dir, "missing") }).get("projects/acme%2Fapi/issues/1"),
    ).rejects.toMatchObject({ code: "GLAB_NOT_FOUND" });
    const text = stub("glab-text", "echo 'not json'");
    await expect(
      glabGitLabReader({ binary: text }).get("projects/acme%2Fapi/issues/1"),
    ).rejects.toMatchObject({ code: "INVALID_PAYLOAD" });
  });

  test("distinguishes a missing API route from a missing merge request", async () => {
    const path = "projects/acme%2Fapi/merge_requests/1/blocks?per_page=100&page=1";
    const missingRoute = stub(
      "glab-missing-route",
      `echo '{"error":"404 Not Found"}'\necho 'glab: HTTP 404' >&2\nexit 1`,
    );
    const missingMergeRequest = stub(
      "glab-missing-mr",
      `echo '{"message":"404 Not found"}'\necho 'glab: 404 Not found (HTTP 404)' >&2\nexit 1`,
    );
    await expect(glabGitLabReader({ binary: missingRoute }).get(path)).rejects.toMatchObject({
      code: "ROUTE_NOT_FOUND",
      message: "GitLab read failed (ROUTE_NOT_FOUND): glab: HTTP 404",
    });
    await expect(glabGitLabReader({ binary: missingMergeRequest }).get(path)).rejects.toMatchObject(
      {
        code: "NOT_FOUND",
      },
    );
  });

  test("ignores HTTP 404 in debug headers when the API returns HTTP 503", async () => {
    const path = "projects/acme%2Fapi/merge_requests/1/blocks?per_page=100&page=1";
    const binary = stub(
      "glab-debug-503",
      `echo '{"error":"404 Not Found"}'
printf '%s\\r\\n' 'HTTP/2.0 503 Service Unavailable' 'X-Upstream-Error: HTTP 404' '' >&2
echo 'glab: HTTP 503' >&2
exit 1`,
    );
    await expect(glabGitLabReader({ binary }).get(path)).rejects.toMatchObject({
      code: "GLAB_FAILED",
    });
  });

  test("fails closed before any read when glab is older than 1.126 or its version is unreadable", async () => {
    const read = "projects/acme%2Fapi/issues/1";
    const log = join(dir, "old.txt");
    for (const [name, output, code] of [
      ["glab-old", "glab 1.125.9 (abc)", "GLAB_TOO_OLD"],
      ["glab-v0", "glab version 0.9.0 (2020-01-01)", "GLAB_TOO_OLD"],
      ["glab-weird", "something else", "GLAB_VERSION_UNKNOWN"],
    ] as const) {
      const binary = stub(
        name,
        `echo read >> '${log}'\necho '{}'`,
        `if [ "$1" = version ]; then echo '${output}'; exit 0; fi`,
      );
      await expect(
        glabGitLabReader({ binary, host: "evil.example" }).get(read),
      ).rejects.toMatchObject({ code });
    }
    expect(() => readFileSync(log, "utf8")).toThrow();
    const newer = stub(
      "glab-new",
      "echo '{}'",
      `if [ "$1" = version ]; then echo 'glab 2.0.0 (abc)'; exit 0; fi`,
    );
    expect(await glabGitLabReader({ binary: newer }).get(read)).toEqual({});
  });
});
