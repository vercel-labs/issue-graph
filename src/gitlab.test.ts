import { describe, expect, test } from "vitest";
import {
  buildGitLabGraph,
  GitLabReadError,
  type GitLabReader,
  gitlabNodeKey,
  parseGitLabHost,
  parseGitLabLocator,
  parseGitLabUrl,
  renderGitLab,
  resolveGitLabReference,
} from "./gitlab.js";
import { gitlabDashboardModel } from "./gitlab-html.js";

const HOST = "gitlab.example.com";
const options = { maxDepth: 1, maxNodes: 80, hubThreshold: 12, concurrency: 2 };
const API = "acme/platform/api";
const WEB = "acme/platform/web";

type Kind = "issue" | "merge_request";

function url(path: string, kind: Kind, iid: number, host = HOST): string {
  return `https://${host}/${path}/-/${kind === "issue" ? "work_items" : "merge_requests"}/${iid}`;
}

function item(path: string, kind: Kind, iid: number, extra: Record<string, unknown> = {}) {
  return {
    id: iid * 10,
    iid,
    title: `${path} ${kind} ${iid}`,
    state: "opened",
    web_url: url(path, kind, iid),
    updated_at: "2026-01-01T00:00:00Z",
    ...extra,
  };
}

const note = (id: number, body: string, system = true) => ({ id, body, system });

/** A fake REST API: `routes` maps a request path without its query to a JSON body. */
function reader(routes: Record<string, unknown>, requests: string[] = []): GitLabReader {
  return {
    label: "fixture",
    async get(path) {
      requests.push(path);
      const [route, query] = path.split("?");
      const value = routes[route];
      if (value === undefined) {
        if (/\/(links|closed_by|closes_issues|notes|blocks|blockees)$/.test(route)) return [];
        throw new GitLabReadError("NOT_FOUND");
      }
      if (Array.isArray(value) && query) {
        const page = Number(new URLSearchParams(query).get("page"));
        return value.slice((page - 1) * 100, page * 100);
      }
      if (value instanceof Error) throw value;
      return value;
    },
  };
}

const base = (path: string, kind: Kind, iid: number) =>
  `projects/${encodeURIComponent(path)}/${kind === "issue" ? "issues" : "merge_requests"}/${iid}`;
const key = (path: string, kind: Kind, iid: number) => gitlabNodeKey(HOST, { path, kind, iid });

describe("GitLab host", () => {
  test("normalizes bare hosts and origins the same way", () => {
    expect(parseGitLabHost("GitLab.com:443")).toBe("gitlab.com");
    expect(parseGitLabHost("https://gitlab.com:443")).toBe("gitlab.com");
    expect(parseGitLabHost("gitlab.example.com:8443")).toBe("gitlab.example.com:8443");
    expect(parseGitLabHost("https://gitlab.example.com:8443/")).toBe("gitlab.example.com:8443");
  });

  test("rejects invalid ports and non-host input", () => {
    for (const bad of [
      "gitlab.example.com:99999",
      "gitlab.example.com:0",
      "gitlab.example.com:",
      "gitlab.example.com:80a",
      "gitlab.example.com/path",
      "gitlab.example.com//x",
      "user@gitlab.example.com",
      "--hostname=evil",
    ])
      expect(() => parseGitLabHost(bad), bad).toThrow(/Invalid GitLab host/);
  });
});

describe("GitLab locators", () => {
  test("parse issue, work item, incident, and MR URLs in nested groups", () => {
    expect(parseGitLabUrl(`https://${HOST}/${API}/-/issues/7`)).toEqual({
      host: HOST,
      path: API,
      kind: "issue",
      iid: 7,
    });
    expect(parseGitLabUrl(`https://${HOST}/${API}/-/work_items/7#note_1`)?.kind).toBe("issue");
    expect(parseGitLabUrl(`https://${HOST}/${API}/-/issues/incident/7`)?.iid).toBe(7);
    expect(parseGitLabUrl(`https://${HOST}:8443/${API}/-/merge_requests/7/diffs`)).toEqual({
      host: `${HOST}:8443`,
      path: API,
      kind: "merge_request",
      iid: 7,
    });
    expect(parseGitLabUrl(`https://${HOST}/groups/acme/-/work_items/3`)).toEqual({
      host: HOST,
      path: "acme",
      kind: "issue",
      iid: 3,
      group: true,
    });
    for (const rejected of [
      `http://${HOST}/${API}/-/issues/7`,
      `https://user:pass@${HOST}/${API}/-/issues/7`,
      `https://${HOST}/acme/-/issues/7`,
      `https://${HOST}/${API}/-/epics/7`,
    ])
      expect(parseGitLabUrl(rejected)).toBeUndefined();
  });

  test("parse full references and reject group URLs as seeds", () => {
    expect(parseGitLabLocator(`${API}#12`)).toEqual({ path: API, kind: "issue", iid: 12 });
    expect(parseGitLabLocator(`${API}!12`)).toEqual({ path: API, kind: "merge_request", iid: 12 });
    for (const rejected of [
      "#12",
      "api#12",
      `${API}#0`,
      `https://${HOST}/groups/acme/-/work_items/3`,
    ])
      expect(() => parseGitLabLocator(rejected)).toThrow(/Expected a GitLab/);
  });

  test("resolve system note references relative to the noted item's project", () => {
    expect(resolveGitLabReference("#4", API)).toEqual({ path: API, kind: "issue", iid: 4 });
    expect(resolveGitLabReference("web!5", API)).toEqual({
      path: WEB,
      kind: "merge_request",
      iid: 5,
    });
    expect(resolveGitLabReference("other/group/repo#6", API)?.path).toBe("other/group/repo");
  });

  test("keys keep issues and MRs with the same number apart and ignore path case", () => {
    expect(key(API, "issue", 1)).not.toBe(key(API, "merge_request", 1));
    expect(gitlabNodeKey(HOST, { path: "Acme/Platform/API", kind: "issue", iid: 1 })).toBe(
      key(API, "issue", 1),
    );
  });
});

describe("buildGitLabGraph", () => {
  test("reads links, closing MRs, and mentions, keeping #1 and !1 separate", async () => {
    const routes = {
      [base(API, "issue", 1)]: item(API, "issue", 1),
      [`${base(API, "issue", 1)}/links`]: [
        { ...item(API, "issue", 2), link_type: "blocks", issue_link_id: 31 },
        { ...item(WEB, "issue", 3), link_type: "relates_to", issue_link_id: 32 },
        {
          ...item("acme", "issue", 9),
          web_url: `https://${HOST}/groups/acme/-/work_items/9`,
          link_type: "is_blocked_by",
          issue_link_id: 33,
        },
      ],
      [`${base(API, "issue", 1)}/closed_by`]: [item(API, "merge_request", 1)],
      [`${base(API, "issue", 1)}/notes`]: [
        note(41, "mentioned in merge request web!8"),
        note(42, "mentioned in commit 0123abc"),
        note(44, "mentioned in epic acme/platform#6"),
        note(43, "mentioned in merge request !99", false),
      ],
      [base(API, "merge_request", 1)]: item(API, "merge_request", 1, { state: "merged" }),
      [`${base(API, "merge_request", 1)}/closes_issues`]: [
        item(API, "issue", 1),
        { id: "EXT-1", title: "External tracker issue" },
      ],
      [base(API, "issue", 2)]: item(API, "issue", 2),
      [`${base(API, "issue", 2)}/links`]: [
        { ...item(API, "issue", 1), link_type: "is_blocked_by", issue_link_id: 31 },
      ],
      [base(WEB, "issue", 3)]: item(WEB, "issue", 3),
      [`${base(WEB, "issue", 3)}/links`]: [
        { ...item(API, "issue", 1), link_type: "relates_to", issue_link_id: 32 },
        { ...item(WEB, "issue", 4), link_type: "relates_to", issue_link_id: 34 },
      ],
      [base(WEB, "merge_request", 8)]: item(WEB, "merge_request", 8, { draft: true }),
    };
    const requests: string[] = [];
    const report = await buildGitLabGraph(reader(routes, requests), url(API, "issue", 1), options);
    expect(report.host).toBe(HOST);
    expect(report.seeds).toEqual([key(API, "issue", 1)]);
    expect(report.nodes.map((node) => node.identifier).sort()).toEqual([
      `${API}!1`,
      `${API}#1`,
      `${API}#2`,
      `${WEB}!8`,
      `${WEB}#3`,
    ]);
    const seed = report.nodes.find((node) => node.key === key(API, "issue", 1));
    expect(
      seed?.edges.map((edge) => [edge.nativeRelation, edge.direction, edge.to]).sort(),
    ).toEqual(
      [
        ["blocks", "outgoing", key(API, "issue", 2)],
        ["closes", "incoming", key(API, "merge_request", 1)],
        [
          "blocks",
          "incoming",
          gitlabNodeKey(HOST, { path: "acme", kind: "issue", iid: 9, group: true }),
        ],
        ["mentions", "incoming", key(WEB, "merge_request", 8)],
        ["relates_to", "undirected", key(WEB, "issue", 3)],
      ].sort(),
    );
    const mr = report.nodes.find((node) => node.key === key(API, "merge_request", 1));
    expect(mr?.kind).toBe("pull-request");
    expect(mr?.edges[0].evidence).toEqual(
      seed?.edges.find((edge) => edge.nativeRelation === "closes")?.evidence,
    );
    expect(report.nodes.find((node) => node.identifier === `${WEB}!8`)?.draft).toBe(true);
    // Other projects are read one hop: web#4 is known but never requested.
    expect(requests.some((path) => path.startsWith(base(WEB, "issue", 4)))).toBe(false);
    expect(report.coverage.depthBoundaries).toContain(key(WEB, "issue", 3));
    // Group work items are listed but never read.
    expect(requests.some((path) => path.includes("acme/-/") || path.startsWith("groups/"))).toBe(
      false,
    );
    expect(report.coverage.groupWorkItems).toHaveLength(1);
    expect(report.coverageComplete).toBe(true);
    expect(requests.every((path) => path.startsWith("projects/"))).toBe(true);
    const markdown = renderGitLab(report);
    expect(markdown).toContain(`← closes: ${API}!1`);
    expect(markdown).toContain("Group work items: 1 linked, not read.");
  });

  test("takes the host from the seed's web_url when the seed is a reference", async () => {
    const report = await buildGitLabGraph(
      reader({ [base(API, "merge_request", 5)]: item(API, "merge_request", 5) }),
      `${API}!5`,
      options,
    );
    expect(report.host).toBe(HOST);
    expect(report.seeds).toEqual([key(API, "merge_request", 5)]);
  });

  test("rejects a seed on another host and a payload for another item", async () => {
    const routes = { [base(API, "issue", 1)]: item(API, "issue", 1) };
    await expect(
      buildGitLabGraph(reader(routes), `${API}#1`, { ...options, host: "gitlab.com" }),
    ).rejects.toMatchObject({ code: "HOST_MISMATCH" });
    await expect(
      buildGitLabGraph(
        reader({ [base(API, "issue", 1)]: item(API, "issue", 2) }),
        `${API}#1`,
        options,
      ),
    ).rejects.toMatchObject({ code: "IDENTITY_MISMATCH" });
    await expect(
      buildGitLabGraph(reader(routes), url(API, "issue", 1), { ...options, host: "gitlab.com" }),
    ).rejects.toThrow(/disagree/);
  });

  test("marks failed and page-capped listings partial and unreadable targets failed", async () => {
    const notes = Array.from({ length: 1000 }, (_, index) => note(index + 1, "changed the title"));
    const report = await buildGitLabGraph(
      reader({
        [base(API, "issue", 1)]: item(API, "issue", 1),
        [`${base(API, "issue", 1)}/links`]: new GitLabReadError("UNAUTHORIZED"),
        [`${base(API, "issue", 1)}/notes`]: [...notes, note(2000, "mentioned in issue #404")],
      }),
      `${API}#1`,
      options,
    );
    const seed = report.nodes[0];
    expect(seed.coverage.filter((listing) => !listing.complete)).toEqual([
      {
        source: "issue links",
        transport: "rest",
        pages: 1,
        complete: false,
        reason: "read-failed",
      },
      {
        source: "system notes",
        transport: "rest",
        pages: 10,
        complete: false,
        reason: "page-limit",
      },
    ]);
    expect(report.coverage.partial).toEqual([seed.key]);
    expect(report.coverageComplete).toBe(false);
  });

  test("a listing that ends exactly at the page cap is complete", async () => {
    const notes = Array.from({ length: 1000 }, (_, index) => note(index + 1, "changed the title"));
    const requests: string[] = [];
    const report = await buildGitLabGraph(
      reader(
        {
          [base(API, "issue", 1)]: item(API, "issue", 1),
          [`${base(API, "issue", 1)}/notes`]: notes,
        },
        requests,
      ),
      `${API}#1`,
      options,
    );
    expect(report.nodes[0].coverage.every(({ complete }) => complete)).toBe(true);
    expect(report.coverageComplete).toBe(true);
    expect(requests.some((request) => request.includes("notes?per_page=100&page=11"))).toBe(true);
  });

  test("keeps an unreadable linked item as an unavailable node", async () => {
    const report = await buildGitLabGraph(
      reader({
        [base(API, "issue", 1)]: item(API, "issue", 1),
        [`${base(API, "issue", 1)}/notes`]: [note(1, "mentioned in issue #2")],
      }),
      `${API}#1`,
      options,
    );
    const missing = report.nodes.find((node) => node.key === key(API, "issue", 2));
    expect(missing).toMatchObject({ fetched: false, error: "NOT_FOUND", title: "Unavailable" });
    expect(report.coverage.failed).toEqual([key(API, "issue", 2)]);
    expect(report.coverageComplete).toBe(false);
  });
});

function hierarchyPage(
  parent: string | null,
  children: (string | null)[],
  next?: string,
  { hasChildren = children.length > 0, hasParent = parent !== null } = {},
) {
  const widget = {
    __typename: "WorkItemWidgetHierarchy",
    hasChildren,
    hasParent,
    parent: parent === null ? null : { webUrl: parent },
    children: {
      nodes: children.map((webUrl) => (webUrl === null ? null : { webUrl })),
      pageInfo: { hasNextPage: next !== undefined, endCursor: next ?? null },
    },
  };
  return { data: { project: { workItems: { nodes: [{ widgets: [widget] }] } } } };
}

describe("GitLab request concurrency", () => {
  test("caps simultaneous API requests at the concurrency limit across seeds", async () => {
    let active = 0;
    let peak = 0;
    const source: GitLabReader = {
      label: "fixture",
      async get(path) {
        active++;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 1));
        active--;
        const route = path.split("?")[0];
        const match = route.match(/^projects\/(.+)\/merge_requests\/(\d+)$/);
        return match ? item(decodeURIComponent(match[1]), "merge_request", Number(match[2])) : [];
      },
    };
    const report = await buildGitLabGraph(
      source,
      [1, 2, 3, 4].map((iid) => url(API, "merge_request", iid)),
      { ...options, maxDepth: 0, concurrency: 4 },
    );
    expect(report.nodes).toHaveLength(4);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
  });
});

describe("GitLab rate limits", () => {
  test("sends no reads after the first rate limit and marks the unread items failed", async () => {
    const requests: string[] = [];
    const links = [2, 3, 4].map((iid) => ({ ...item(API, "issue", iid), link_type: "relates_to" }));
    const report = await buildGitLabGraph(
      reader(
        {
          [base(API, "issue", 1)]: item(API, "issue", 1),
          [`${base(API, "issue", 1)}/links`]: links,
          [base(API, "issue", 2)]: new GitLabReadError("RATE_LIMITED"),
          [base(API, "issue", 3)]: item(API, "issue", 3),
          [base(API, "issue", 4)]: item(API, "issue", 4),
        },
        requests,
      ),
      `${API}#1`,
      { ...options, concurrency: 1 },
    );
    expect(requests.filter((request) => request.startsWith(base(API, "issue", 3)))).toEqual([]);
    expect(requests.filter((request) => request.startsWith(base(API, "issue", 4)))).toEqual([]);
    expect(report.nodes.filter((node) => !node.fetched).map((node) => node.error)).toEqual([
      "RATE_LIMITED",
      "RATE_LIMITED",
      "RATE_LIMITED",
    ]);
    expect(report.coverageComplete).toBe(false);
  });

  test("a rate-limited listing marks the item partial and stops the crawl", async () => {
    const requests: string[] = [];
    const report = await buildGitLabGraph(
      reader(
        {
          [base(API, "issue", 1)]: item(API, "issue", 1),
          [`${base(API, "issue", 1)}/links`]: [
            { ...item(API, "issue", 2), link_type: "relates_to" },
          ],
          [`${base(API, "issue", 1)}/notes`]: new GitLabReadError("RATE_LIMITED"),
          [base(API, "issue", 2)]: item(API, "issue", 2),
        },
        requests,
      ),
      `${API}#1`,
      options,
    );
    expect(report.nodes[0].coverage).toContainEqual({
      source: "system notes",
      transport: "rest",
      pages: 1,
      complete: false,
      reason: "rate-limited",
    });
    expect(requests.filter((request) => request.startsWith(base(API, "issue", 2)))).toEqual([]);
    expect(report.coverageComplete).toBe(false);
  });
});

describe("GitLab multi-seed and batched reads", () => {
  test("shares one crawl and reads each neighbor once across seeds", async () => {
    const requests: string[] = [];
    const routes = {
      [base(API, "issue", 1)]: item(API, "issue", 1),
      [base(API, "issue", 2)]: item(API, "issue", 2),
      [base(API, "issue", 3)]: item(API, "issue", 3),
      [`${base(API, "issue", 1)}/links`]: [{ ...item(API, "issue", 3), link_type: "relates_to" }],
      [`${base(API, "issue", 2)}/links`]: [{ ...item(API, "issue", 3), link_type: "relates_to" }],
    };
    const report = await buildGitLabGraph(
      reader(routes, requests),
      [`${API}#1`, `${API}#2`, url(API.toUpperCase(), "issue", 1)],
      options,
    );
    expect(report.seeds).toHaveLength(2);
    expect(report.nodes).toHaveLength(3);
    expect(requests.filter((request) => request === base(API, "issue", 3))).toHaveLength(1);
    expect(report.coverageComplete).toBe(true);
  });

  test("batches up to 30 seeds per request and reads a shared neighbor once", async () => {
    const requests: string[] = [];
    const batches: number[][] = [];
    const source: GitLabReader = {
      ...reader({}, requests),
      async getIssues(items) {
        batches.push(items.map(({ iid }) => iid));
        const issues = new Map(
          items.map(({ path, iid }) => [
            `${path}#${iid}`,
            {
              body: item(path, "issue", iid),
              links: iid <= 2 ? [{ ...item(API, "issue", 99), link_type: "relates_to" }] : [],
              closing: [],
            },
          ]),
        );
        return { supported: true, issues };
      },
    };
    const seeds = Array.from({ length: 31 }, (_, index) => `${API}#${index + 1}`);
    const report = await buildGitLabGraph(source, [...seeds, url(API.toUpperCase(), "issue", 1)], {
      ...options,
      concurrency: 16,
    });
    expect(batches.map((batch) => batch.length)).toEqual([30, 1, 1]);
    expect(batches[2]).toEqual([99]);
    expect(report.seeds).toHaveLength(31);
    expect(report.nodes).toHaveLength(32);
    expect(report.limits.concurrency).toBe(4);
    expect(report.coverageComplete).toBe(true);
    expect(requests).toHaveLength(32);
    expect(requests.every((request) => request.includes("/notes?"))).toBe(true);
    expect(report.nodes[0].coverage.map(({ source, transport }) => [source, transport])).toEqual([
      ["issue links", "graphql"],
      ["closing merge requests", "graphql"],
      ["system notes", "rest"],
    ]);
  });

  test("falls back to REST when the instance lacks the batched query", async () => {
    const requests: string[] = [];
    let batches = 0;
    const source: GitLabReader = {
      ...reader(
        {
          [base(API, "issue", 1)]: item(API, "issue", 1),
          [base(API, "issue", 2)]: item(API, "issue", 2),
          [`${base(API, "issue", 1)}/links`]: [
            { ...item(API, "issue", 2), link_type: "relates_to" },
          ],
        },
        requests,
      ),
      async getIssues() {
        batches++;
        return { supported: false, issues: new Map() };
      },
    };
    const report = await buildGitLabGraph(source, url(API, "issue", 1), options);
    expect(batches).toBe(1);
    expect(report.coverageComplete).toBe(true);
    expect(requests).toHaveLength(8);
  });

  test("does not fall back to network reads after a GraphQL 429", async () => {
    const requests: string[] = [];
    let batches = 0;
    const source: GitLabReader = {
      ...reader({}, requests),
      async getIssues() {
        batches++;
        throw new GitLabReadError("RATE_LIMITED");
      },
    };
    const seeds = Array.from({ length: 31 }, (_, index) => url(API, "issue", index + 1));
    const report = await buildGitLabGraph(source, seeds, options);
    expect(batches).toBe(1);
    expect(requests).toEqual([]);
    expect(report.coverage.failed).toEqual(report.seeds);
    expect(report.nodes.every((node) => node.error === "RATE_LIMITED")).toBe(true);
  });

  test.each([
    1, 2,
  ])("stops later GraphQL batches only after two transient failures (%s)", async (failures) => {
    const requests: string[] = [];
    const items = Array.from({ length: 61 }, (_, index) => index + 1);
    let batches = 0;
    const source: GitLabReader = {
      ...reader(
        Object.fromEntries(items.map((iid) => [base(API, "issue", iid), item(API, "issue", iid)])),
        requests,
      ),
      async getIssues(batch) {
        batches++;
        if (batches <= failures) throw new GitLabReadError("TIMEOUT");
        return {
          supported: true,
          issues: new Map(
            batch.map(({ iid }) => [
              `${API}#${iid}`,
              { body: item(API, "issue", iid), links: [], closing: [] },
            ]),
          ),
        };
      },
    };
    const seeds = items.map((iid) => url(API, "issue", iid));
    const report = await buildGitLabGraph(source, seeds, {
      ...options,
      maxDepth: 0,
      concurrency: 4,
    });
    expect(report.coverageComplete).toBe(true);
    expect(batches).toBe(failures === 1 ? 3 : 2);
    expect(requests.includes(base(API, "issue", 61))).toBe(failures === 2);
  });

  test("falls back to REST for a relation that GraphQL could not read", async () => {
    const requests: string[] = [];
    const source: GitLabReader = {
      ...reader(
        {
          [`${base(API, "issue", 1)}/links`]: [
            { ...item(API, "issue", 2), link_type: "relates_to" },
          ],
          [`${base(API, "issue", 1)}/closed_by`]: [item(API, "merge_request", 3)],
          [base(API, "merge_request", 3)]: item(API, "merge_request", 3),
        },
        requests,
      ),
      async getIssues(items) {
        return {
          supported: true,
          issues: new Map(
            items.map(({ path, iid }) => [
              `${path}#${iid}`,
              {
                body: item(path, "issue", iid),
                links: undefined,
                closing: undefined,
                closingIncomplete: "page-limit" as const,
              },
            ]),
          ),
        };
      },
    };
    const report = await buildGitLabGraph(source, url(API, "issue", 1), options);
    const seed = report.nodes[0];
    expect(seed.edges.map((edge) => edge.nativeRelation).sort()).toEqual(["closes", "relates_to"]);
    expect(seed.coverage).toContainEqual({
      source: "issue links",
      transport: "rest",
      pages: 1,
      complete: true,
    });
    expect(seed.coverage).toContainEqual({
      source: "closing merge requests",
      transport: "rest",
      pages: 1,
      complete: true,
    });
    expect(requests.some((request) => request.includes("/closed_by?"))).toBe(true);
    expect(report.coverageComplete).toBe(true);
  });

  test("keeps a partial GraphQL closing list when the REST fallback fails", async () => {
    const mergeRequest = item(API, "merge_request", 3);
    const source: GitLabReader = {
      ...reader({
        [`${base(API, "issue", 1)}/closed_by`]: new GitLabReadError("NOT_FOUND"),
        [base(API, "merge_request", 3)]: mergeRequest,
      }),
      async getIssues(items) {
        return {
          supported: true,
          issues: new Map(
            items.map(({ path, iid }) => [
              `${path}#${iid}`,
              {
                body: item(path, "issue", iid),
                links: [],
                closing: [mergeRequest],
                closingIncomplete: "page-limit" as const,
              },
            ]),
          ),
        };
      },
    };
    const report = await buildGitLabGraph(source, url(API, "issue", 1), options);
    const seed = report.nodes.find((node) => node.key === key(API, "issue", 1));
    expect(seed?.edges).toContainEqual(
      expect.objectContaining({
        to: key(API, "merge_request", 3),
        nativeRelation: "closes",
        direction: "incoming",
      }),
    );
    expect(seed?.coverage).toContainEqual({
      source: "closing merge requests",
      transport: "rest",
      pages: 1,
      complete: false,
      reason: "read-failed",
    });
    expect(report.coverage.partial).toEqual([key(API, "issue", 1)]);
    expect(report.coverageComplete).toBe(false);
  });
});

describe("GitLab work item hierarchy", () => {
  test("follows paged hierarchy in both directions and keeps cross-project work one hop", async () => {
    const routes = {
      [base(API, "issue", 1)]: item(API, "issue", 1),
      [base(API, "issue", 2)]: item(API, "issue", 2),
      [base(API, "merge_request", 2)]: item(API, "merge_request", 2),
      [`${base(API, "issue", 2)}/closed_by`]: [item(API, "merge_request", 2)],
      [base(WEB, "issue", 3)]: item(WEB, "issue", 3),
      [base(WEB, "issue", 4)]: item(WEB, "issue", 4),
    };
    const requests: string[] = [];
    const source: GitLabReader = {
      ...reader(routes, requests),
      async getHierarchy(path, iid, after) {
        if (path === WEB) return hierarchyPage(url(API, "issue", 1), [url(WEB, "issue", 4)]);
        if (iid === 2) return hierarchyPage(url(API, "issue", 1), []);
        return after === "next"
          ? hierarchyPage(null, [url(WEB, "issue", 3)])
          : hierarchyPage(null, [url(API, "issue", 2)], "next");
      },
    };
    const report = await buildGitLabGraph(source, url(API, "issue", 1), {
      ...options,
      maxDepth: 2,
    });
    expect(Object.fromEntries(report.nodes.map((node) => [node.identifier, node.depth]))).toEqual({
      [`${API}#1`]: 0,
      [`${API}#2`]: 1,
      [`${WEB}#3`]: 1,
      [`${API}!2`]: 2,
    });
    expect(requests).not.toContain(base(WEB, "issue", 4));
    expect(report.coverageComplete).toBe(true);
    expect(report.coverage.depthBoundaries).toContain(key(WEB, "issue", 3));
    const parentEdge = report.nodes[0].edges.find((edge) => edge.to === key(API, "issue", 2));
    expect(parentEdge).toMatchObject({ relation: "parent_of", direction: "outgoing" });
    const model = gitlabDashboardModel(report);
    expect(
      model.nodes[key(API, "issue", 1)].out.filter((edge) => edge.via === "parent of"),
    ).toMatchObject([{ to: key(API, "issue", 2) }, { to: key(WEB, "issue", 3) }]);
    expect(model.nodes[key(API, "issue", 2)].in).toContainEqual({
      from: key(API, "issue", 1),
      via: "child of",
      evidence: parentEdge?.evidence,
    });

    const childReport = await buildGitLabGraph(source, url(API, "issue", 2), options);
    expect(childReport.nodes[0].edges).toContainEqual({
      ...parentEdge,
      to: key(API, "issue", 1),
      direction: "incoming",
    });
    expect(childReport.nodes.map((node) => node.key)).toContain(key(API, "issue", 1));
  });

  test("keeps a legacy epic parent and reads later pages after an unrecognized child", async () => {
    const epic = gitlabNodeKey(HOST, { path: "acme", kind: "issue", iid: 9, group: true });
    const source: GitLabReader = {
      ...reader({ [base(API, "issue", 1)]: item(API, "issue", 1) }),
      async getHierarchy(_path, _iid, after) {
        return after === "next"
          ? hierarchyPage(null, [url(API, "issue", 2)])
          : hierarchyPage(
              `https://${HOST}/groups/acme/-/epics/9`,
              [`https://${HOST}/${API}/-/unknown/3`],
              "next",
            );
      },
    };
    const report = await buildGitLabGraph(source, url(API, "issue", 1), {
      ...options,
      maxDepth: 0,
    });
    expect(report.nodes[0].edges).toContainEqual(
      expect.objectContaining({
        to: key(API, "issue", 2),
        relation: "parent_of",
        direction: "outgoing",
      }),
    );
    expect(report.nodes[0].edges).toContainEqual(
      expect.objectContaining({ to: epic, relation: "parent_of", direction: "incoming" }),
    );
    expect(report.coverage.groupWorkItems).toEqual([epic]);
    expect(report.coverageComplete).toBe(false);
    expect(report.nodes[0].coverage).toContainEqual({
      source: "work item hierarchy",
      transport: "graphql",
      pages: 2,
      complete: false,
      reason: "read-failed",
    });
  });

  test("marks hierarchy partial when GitLab reports children but returns none", async () => {
    const source: GitLabReader = {
      ...reader({ [base(API, "issue", 1)]: item(API, "issue", 1) }),
      async getHierarchy() {
        return hierarchyPage(null, [], undefined, { hasChildren: true });
      },
    };
    const report = await buildGitLabGraph(source, url(API, "issue", 1), options);
    expect(report.nodes).toHaveLength(1);
    expect(report.coverageComplete).toBe(false);
    expect(report.coverage.partial).toEqual([key(API, "issue", 1)]);
    expect(report.nodes[0].coverage).toContainEqual({
      source: "work item hierarchy",
      transport: "graphql",
      pages: 1,
      complete: false,
      reason: "read-failed",
    });
  });

  test("reports partial coverage for a hidden parent with a null children field", async () => {
    const source: GitLabReader = {
      ...reader({ [base(API, "issue", 1)]: item(API, "issue", 1) }),
      async getHierarchy() {
        return {
          data: {
            project: {
              workItems: {
                nodes: [
                  {
                    widgets: [
                      {
                        __typename: "WorkItemWidgetHierarchy",
                        hasParent: true,
                        parent: null,
                        hasChildren: false,
                        children: null,
                      },
                    ],
                  },
                ],
              },
            },
          },
        };
      },
    };
    const report = await buildGitLabGraph(source, url(API, "issue", 1), options);
    expect(report.nodes[0].edges).toEqual([]);
    expect(report.nodes[0].coverage).toContainEqual({
      source: "work item hierarchy",
      transport: "graphql",
      pages: 1,
      complete: false,
      reason: "read-failed",
    });
    expect(report.coverage.partial).toEqual([key(API, "issue", 1)]);
    expect(report.coverageComplete).toBe(false);
  });

  test.each([
    ["a hidden parent", null, [], true],
    ["an unparseable parent", "invalid URL", [], true],
    ["a null child", null, [null], false],
  ] as const)("marks %s partial and keeps readable children", async (_, parent, children, hasParent) => {
    const source: GitLabReader = {
      ...reader({ [base(API, "issue", 1)]: item(API, "issue", 1) }),
      async getHierarchy() {
        return hierarchyPage(parent, [...children, url(API, "issue", 2)], undefined, { hasParent });
      },
    };
    const report = await buildGitLabGraph(source, url(API, "issue", 1), {
      ...options,
      maxDepth: 0,
    });
    expect(report.coverageComplete).toBe(false);
    expect(report.nodes[0].edges).toMatchObject([{ to: key(API, "issue", 2) }]);
    expect(report.nodes[0].coverage.filter((part) => !part.complete)).toEqual([
      {
        source: "work item hierarchy",
        transport: "graphql",
        pages: 1,
        complete: false,
        reason: "read-failed",
      },
    ]);
  });

  test.each([
    ["returns errors", { errors: [{ message: "Hierarchy read failed" }] }],
    ["omits the widget", { data: { project: { workItems: { nodes: [{ widgets: [] }] } } } }],
  ])("keeps earlier hierarchy edges when a later page %s", async (_reason, response) => {
    const source: GitLabReader = {
      ...reader({ [base(API, "issue", 1)]: item(API, "issue", 1) }),
      async getHierarchy(_path, _iid, after) {
        if (after) return response;
        return hierarchyPage(null, [url(API, "issue", 2)], "next");
      },
    };
    const report = await buildGitLabGraph(source, url(API, "issue", 1), {
      ...options,
      maxDepth: 0,
    });
    expect(report.coverageComplete).toBe(false);
    expect(report.coverage.partial).toEqual([key(API, "issue", 1)]);
    expect(report.nodes[0].edges).toMatchObject([{ to: key(API, "issue", 2) }]);
    expect(report.nodes[0].coverage).toContainEqual({
      source: "work item hierarchy",
      transport: "graphql",
      pages: 2,
      complete: false,
      reason: "read-failed",
    });
  });

  test("leaves hierarchy out of the scope when the reader cannot read it", async () => {
    const report = await buildGitLabGraph(
      reader({ [base(API, "issue", 1)]: item(API, "issue", 1) }),
      url(API, "issue", 1),
      options,
    );
    expect(report.scope.relationships).not.toContain("work item hierarchy");
    expect(renderGitLab(report)).not.toMatch(/work item hierarchy/i);
  });
});

describe("GitLab merge request dependencies", () => {
  const seed = base(API, "merge_request", 1);
  const blocker = base(API, "merge_request", 2);
  const blocked = base(WEB, "merge_request", 3);

  test("follows dependencies in both directions within seed-project depth", async () => {
    const requests: string[] = [];
    const report = await buildGitLabGraph(
      reader(
        {
          [seed]: item(API, "merge_request", 1),
          [`${seed}/blocks`]: [{ id: 21, blocking_merge_request: item(API, "merge_request", 2) }],
          [`${seed}/blockees`]: [{ id: 13, blocked_merge_request: item(WEB, "merge_request", 3) }],
          [blocker]: item(API, "merge_request", 2),
          [`${blocker}/blockees`]: [
            { id: 21, blocked_merge_request: item(API, "merge_request", 1) },
          ],
          [`${blocker}/blocks`]: [
            { id: 42, blocking_merge_request: item(API, "merge_request", 4) },
          ],
          [blocked]: item(WEB, "merge_request", 3),
          [`${blocked}/blockees`]: [
            { id: 35, blocked_merge_request: item(WEB, "merge_request", 5) },
          ],
          [base(API, "merge_request", 4)]: item(API, "merge_request", 4),
        },
        requests,
      ),
      url(API, "merge_request", 1),
      { ...options, maxDepth: 2 },
    );
    const [root, incoming] = report.nodes;
    expect(root.edges).toEqual([
      expect.objectContaining({
        to: key(API, "merge_request", 2),
        relation: "blocks",
        nativeRelation: "blocks",
        direction: "incoming",
      }),
      expect.objectContaining({
        to: key(WEB, "merge_request", 3),
        relation: "blocks",
        nativeRelation: "blocks",
        direction: "outgoing",
      }),
    ]);
    expect(incoming.edges[0]).toMatchObject({
      to: root.key,
      direction: "outgoing",
      evidence: root.edges[0].evidence,
    });
    expect(report.nodes.map((node) => [node.identifier, node.depth])).toEqual([
      [`${API}!1`, 0],
      [`${API}!2`, 1],
      [`${WEB}!3`, 1],
      [`${API}!4`, 2],
    ]);
    expect(requests).toContain(`${seed}/blocks?per_page=100&page=1`);
    expect(requests).toContain(`${seed}/blockees?per_page=100&page=1`);
    expect(report.coverageComplete).toBe(true);
  });

  test("keeps readable dependencies when GitLab omits or changes targets", async () => {
    const report = await buildGitLabGraph(
      reader({
        [seed]: item(API, "merge_request", 1),
        [`${seed}/blocks`]: [
          null,
          { id: 11 },
          { id: 12, blocking_merge_request: null },
          { id: 13, blocking_merge_request: { web_url: "not a URL" } },
          {
            id: 14,
            blocking_merge_request: { web_url: url(API, "merge_request", 3, "other.test") },
          },
          { id: 21, blocking_merge_request: item(API, "merge_request", 2) },
        ],
        [base(API, "merge_request", 2)]: item(API, "merge_request", 2),
      }),
      url(API, "merge_request", 1),
      options,
    );
    expect(report.nodes[0].coverage.filter((part) => !part.complete)).toEqual([
      {
        source: "blocking merge requests",
        transport: "rest",
        pages: 1,
        complete: false,
        reason: "read-failed",
      },
    ]);
    expect(report.coverage.partial).toEqual([key(API, "merge_request", 1)]);
    expect(report.coverageComplete).toBe(false);
    expect(report.nodes[0].edges.map((edge) => edge.to)).toEqual([key(API, "merge_request", 2)]);
  });

  test("keeps coverage complete when GitLab lacks the dependency routes", async () => {
    const requests: string[] = [];
    const report = await buildGitLabGraph(
      reader(
        {
          [seed]: item(API, "merge_request", 1),
          [`${seed}/blocks`]: new GitLabReadError("ROUTE_NOT_FOUND"),
          [`${seed}/blockees`]: new GitLabReadError("ROUTE_NOT_FOUND"),
        },
        requests,
      ),
      url(API, "merge_request", 1),
      options,
    );
    expect(requests).toContain(`${seed}/blocks?per_page=100&page=1`);
    expect(requests).toContain(`${seed}/blockees?per_page=100&page=1`);
    expect(report.coverageComplete).toBe(true);
  });

  test("marks failed and page-capped dependency reads partial", async () => {
    const dependency = { id: 13, blocked_merge_request: item(WEB, "merge_request", 3) };
    const report = await buildGitLabGraph(
      reader({
        [seed]: item(API, "merge_request", 1),
        [`${seed}/blocks`]: new GitLabReadError("NOT_FOUND"),
        [`${seed}/blockees`]: Array.from({ length: 1001 }, () => dependency),
        [blocked]: item(WEB, "merge_request", 3),
      }),
      url(API, "merge_request", 1),
      options,
    );
    expect(report.nodes[0].coverage.filter((part) => !part.complete)).toEqual([
      {
        source: "blocking merge requests",
        transport: "rest",
        pages: 1,
        complete: false,
        reason: "read-failed",
      },
      {
        source: "blocked merge requests",
        transport: "rest",
        pages: 10,
        complete: false,
        reason: "page-limit",
      },
    ]);
    expect(report.nodes[0].edges.map((edge) => edge.to)).toEqual([key(WEB, "merge_request", 3)]);
    expect(report.coverageComplete).toBe(false);
  });
});
