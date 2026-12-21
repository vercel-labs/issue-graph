import { describe, expect, test } from "vitest";
import type { GitLabItem } from "../gitlab.js";
import { issueBatchQuery, parseIssueBatch } from "./glab-graphql.js";

const issues = (count: number, path = "acme/api"): GitLabItem[] =>
  Array.from({ length: count }, (_, index) => ({ kind: "issue", path, iid: index + 1 }));

describe("issueBatchQuery", () => {
  test("aliases 10 references per field for 21 issues", () => {
    const { query, variables } = issueBatchQuery(issues(21));
    expect(query.match(/: workItemsByReference/g)).toHaveLength(3);
    expect(query).toContain("closingMergeRequests");
    expect(query).toContain("linkedItems");
    expect(query).not.toContain("relatedMergeRequests");
    expect([variables.refs0.length, variables.refs1.length, variables.refs2.length]).toEqual([
      10, 10, 1,
    ]);
    expect(variables.refs2).toEqual(["acme/api#21"]);
  });

  test("rejects an empty batch, merge requests, group items, and mixed projects", () => {
    expect(() => issueBatchQuery([])).toThrow(RangeError);
    expect(() => issueBatchQuery([{ kind: "merge_request", path: "acme/api", iid: 1 }])).toThrow(
      RangeError,
    );
    expect(() => issueBatchQuery([{ kind: "issue", path: "acme", iid: 1, group: true }])).toThrow(
      RangeError,
    );
    expect(() => issueBatchQuery([...issues(1), ...issues(1, "acme/web")])).toThrow(RangeError);
  });
});

describe("parseIssueBatch", () => {
  const items = issues(1);
  const workItem = (features: unknown, reference = "acme/api#1") => ({
    id: "gid://gitlab/WorkItem/1",
    reference,
    title: "Issue 1",
    state: "OPEN",
    webUrl: "https://gitlab.example.com/acme/api/-/work_items/1",
    updatedAt: "2026-01-01T00:00:00Z",
    features,
  });

  test("reports an instance without the batched field as unsupported", () => {
    expect(parseIssueBatch({ errors: [{ message: "no such field" }] }, items)).toEqual({
      supported: false,
      issues: new Map(),
    });
  });

  test("drops links on their field error but keeps the issue and closing merge requests", () => {
    const payload = {
      data: {
        batch0: {
          nodes: [
            workItem({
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
                linkedItems: { nodes: [], pageInfo: { hasNextPage: false } },
              },
            }),
          ],
        },
      },
      errors: [{ path: ["batch0", "nodes", 0, "features", "linkedItems", "linkedItems"] }],
    };
    const result = parseIssueBatch(payload, items);
    expect(result.supported).toBe(true);
    expect(result.issues.get("acme/api#1")).toMatchObject({
      body: { title: "Issue 1", state: "opened" },
      links: undefined,
      closing: [{ web_url: "https://gitlab.example.com/acme/api/-/merge_requests/2" }],
    });
  });

  test("keeps closing merge requests from a truncated page and says why", () => {
    const payload = {
      data: {
        batch0: {
          nodes: [
            workItem({
              development: {
                closingMergeRequests: {
                  nodes: [
                    {
                      mergeRequest: {
                        webUrl: "https://gitlab.example.com/acme/api/-/merge_requests/2",
                      },
                    },
                  ],
                  pageInfo: { hasNextPage: true },
                },
              },
              linkedItems: { linkedItems: { nodes: [], pageInfo: { hasNextPage: false } } },
            }),
          ],
        },
      },
    };
    const result = parseIssueBatch(payload, items);
    expect(result.issues.get("acme/api#1")).toMatchObject({
      closing: [{ web_url: "https://gitlab.example.com/acme/api/-/merge_requests/2" }],
      closingIncomplete: "page-limit",
    });
  });

  test("ignores nodes that were not requested and issues without a usable state", () => {
    const payload = {
      data: {
        batch0: {
          nodes: [
            workItem(
              {
                development: {
                  closingMergeRequests: { nodes: [], pageInfo: { hasNextPage: false } },
                },
                linkedItems: { linkedItems: { nodes: [], pageInfo: { hasNextPage: false } } },
              },
              "acme/api#9",
            ),
            { reference: "acme/api#1", title: "Issue 1", state: "DELETED" },
          ],
        },
      },
    };
    expect(parseIssueBatch(payload, items).issues.size).toBe(0);
  });
});
