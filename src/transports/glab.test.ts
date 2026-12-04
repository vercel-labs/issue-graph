import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { buildGitLabGraph } from "../gitlab.js";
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
    const limited = stub(
      "glab-429",
      `printf 'glab: HTTP 429\\nglab: rate limited, retry after 30s\\n' >&2\nexit 1`,
    );
    await expect(
      glabGitLabReader({ binary: limited }).get("projects/acme%2Fapi/issues/1"),
    ).rejects.toMatchObject({ code: "RATE_LIMITED" });
    const proxied = stub(
      "glab-proxied",
      `echo 'glab: upstream returned HTTP 429' >&2\necho 'glab: 404 Project Not Found (HTTP 404)' >&2\nexit 1`,
    );
    await expect(
      glabGitLabReader({ binary: proxied }).get("projects/acme%2Fapi/issues/1"),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const route = stub(
      "glab-route",
      `echo '{"error":"404 Not Found"}'\necho 'glab: HTTP 404' >&2\nexit 1`,
    );
    await expect(
      glabGitLabReader({ binary: route }).get("projects/acme%2Fapi/merge_requests/1/blocks"),
    ).rejects.toMatchObject({ code: "ROUTE_NOT_FOUND" });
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

test("batches work items through one aliased GraphQL request", async () => {
  const log = join(dir, "graphql-input.json");
  const args = join(dir, "graphql-args.txt");
  const payload = {
    data: {
      batch0: {
        nodes: [
          {
            id: "gid://gitlab/WorkItem/1",
            reference: "acme/api#1",
            title: "Issue 1",
            state: "OPEN",
            webUrl: "https://gitlab.example.com/acme/api/-/work_items/1",
            updatedAt: "2026-01-01T00:00:00Z",
            features: {
              development: {
                closingMergeRequests: {
                  nodes: [
                    {
                      mergeRequest: {
                        webUrl: "https://gitlab.example.com/acme/api/-/merge_requests/2",
                      },
                    },
                  ],
                  pageInfo: { hasNextPage: false },
                },
              },
              linkedItems: {
                linkedItems: {
                  nodes: [
                    {
                      linkId: "gid://gitlab/IssueLink/7",
                      linkType: "RELATES_TO",
                      workItem: { webUrl: "https://gitlab.example.com/acme/api/-/work_items/3" },
                    },
                  ],
                  pageInfo: { hasNextPage: false },
                },
              },
            },
          },
        ],
      },
    },
  };
  const payloadPath = join(dir, "graphql-payload.json");
  writeFileSync(payloadPath, JSON.stringify(payload));
  const binary = stub(
    "glab-graphql",
    `cat > '${log}'
    for a in "$@"; do printf '%s\\n' "$a"; done > '${args}'
    cat '${payloadPath}'`,
  );
  const reader = glabGitLabReader({ binary, host: "gitlab.example.com" });
  const items = [{ kind: "issue" as const, path: "acme/api", iid: 1 }];
  const result = await reader.getIssues?.(items);
  expect(result?.supported).toBe(true);
  expect(result?.issues.get("acme/api#1")).toMatchObject({
    body: { id: "1", title: "Issue 1", state: "opened" },
    links: [
      {
        web_url: "https://gitlab.example.com/acme/api/-/work_items/3",
        link_type: "RELATES_TO",
        issue_link_id: "7",
      },
    ],
    closing: [{ web_url: "https://gitlab.example.com/acme/api/-/merge_requests/2" }],
  });
  expect(readFileSync(args, "utf8").trim().split("\n")).toEqual([
    "api",
    "--method",
    "POST",
    "--hostname",
    "gitlab.example.com",
    "graphql",
    "--include",
    "--header",
    "Content-Type: application/json",
    "--input",
    "-",
  ]);
  const sent = JSON.parse(readFileSync(log, "utf8"));
  expect(sent.query).toContain("workItemsByReference");
  expect(sent.variables).toMatchObject({ scope0: "acme/api", refs0: ["acme/api#1"] });
});

test("treats a GraphQL schema error as an unsupported instance", async () => {
  const binary = stub(
    "glab-graphql-unsupported",
    `cat >/dev/null
    printf '%s\\n' '{"errors":[{"message":"Field workItemsByReference does not exist"}]}'
    exit 1`,
  );
  const reader = glabGitLabReader({ binary });
  await expect(reader.getIssues?.([{ kind: "issue", path: "acme/api", iid: 1 }])).resolves.toEqual({
    supported: false,
    issues: new Map(),
  });
});

test("reads a GraphQL 429 from the HTTP status line", async () => {
  const binary = stub(
    "glab-graphql-throttle",
    `cat >/dev/null
    printf 'HTTP/2.0 429 Too Many Requests\\nContent-Type: application/json\\r\\n\\r\\n{"errors":[{"message":"Rate limit exceeded"}]}'
    echo 'glab: Rate limit exceeded' >&2
    exit 1`,
  );
  const reader = glabGitLabReader({ binary });
  await expect(
    reader.getIssues?.([{ kind: "issue", path: "acme/api", iid: 1 }]),
  ).rejects.toMatchObject({ code: "RATE_LIMITED" });
});

test("treats a bare REST HTTP 429 as a rate limit even when stdout carries errors", async () => {
  const log = join(dir, "rest-429-calls.txt");
  const binary = stub(
    "glab-rest-throttle",
    `echo call >> '${log}'
    printf '%s\\n' '{"errors":[{"message":"Throttled"}]}'
    echo 'glab: HTTP 429' >&2
    exit 1`,
  );
  const reader = glabGitLabReader({ binary, host: "gitlab.example.com" });
  await expect(reader.get("projects/acme%2Fapi/issues/1")).rejects.toMatchObject({
    code: "RATE_LIMITED",
  });
  const report = await buildGitLabGraph(
    reader,
    ["1", "2"].map((iid) => `https://gitlab.example.com/acme/api/-/issues/${iid}`),
    { maxDepth: 0, maxNodes: 8, hubThreshold: 4, concurrency: 2 },
  );
  expect(report.coverage.failed).toEqual(report.seeds);
  expect(report.nodes.every((node) => node.error === "RATE_LIMITED")).toBe(true);
  // One direct read, then one GraphQL batch; every later read was refused without a request.
  expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(2);
});

test("reads one work item hierarchy page through GraphQL", async () => {
  const log = join(dir, "hierarchy-input.txt");
  const binary = stub(
    "glab-hierarchy",
    `cat > '${log}'
    printf '%s\\n' '{"data":{"project":{"workItems":{"nodes":[{"widgets":[]}]}}}}'`,
  );
  const reader = glabGitLabReader({ binary });
  await reader.getHierarchy?.("acme/api", 1, "cursor-1");
  const sent = JSON.parse(readFileSync(log, "utf8"));
  expect(sent.query).toContain('project(fullPath: "acme/api")');
  expect(sent.query).toContain('workItems(iid: "1", first: 1)');
  expect(sent.query).toContain('children(first: 100, after: "cursor-1")');
  expect(sent.query).toContain("WorkItemWidgetHierarchy");
});
