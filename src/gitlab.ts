import { components, crawlGraph, mapConcurrent } from "./crawl.js";
import type { GraphCrawlOptions } from "./types.js";
import {
  renderWorkMarkdown,
  validateWorkLimits,
  type WorkCoverage,
  workCoverage,
} from "./work-report.js";
import type { ReadCoverage, WorkEdge, WorkNode } from "./work-types.js";

const HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::\d{1,5})?$/;
const SEGMENT = /^[A-Za-z0-9_][\w.-]*$/;
const REFERENCE = /^(.*?)([#!])([1-9]\d*)$/;
const ITEM_PATH =
  /^\/(groups\/)?(.+?)\/-\/(issues(?:\/incident)?|work_items|merge_requests|epics)\/([1-9]\d*)(?:\/.*)?$/;
const MENTION = /^mentioned in ([a-z ]+?) ((?:[\w.-]+(?:\/[\w.-]+)*)?[#!][1-9]\d*)$/;
const PER_PAGE = 100;
const MAX_PAGES = 10;
export const GITLAB_MAX_CONCURRENCY = 16;
const GITLAB_REQUEST_CAP = 4;
export const GITLAB_ISSUE_BATCH_SIZE = 30;

export type GitLabItemKind = "issue" | "merge_request";

/** One issue or merge request. `group` marks a group-level work item, such as an epic. */
export interface GitLabItem {
  path: string;
  kind: GitLabItemKind;
  iid: number;
  group?: boolean;
}

export interface GitLabLocator extends GitLabItem {
  host?: string;
}

function validPath(path: string): boolean {
  const segments = path.split("/");
  return segments.length >= 2 && segments.every((segment) => SEGMENT.test(segment));
}

/**
 * A GitLab host name with an optional port, as a bare host or a bare https origin. The default
 * port 443 is dropped and an invalid port is rejected.
 */
export function parseGitLabHost(input: string): string {
  const value = input.trim().toLowerCase();
  let host: string | undefined;
  try {
    const url = new URL(value.startsWith("https://") ? value : `https://${value}`);
    const bare = value.replace(/^https:\/\//, "");
    if (
      url.pathname === "/" &&
      !url.search &&
      !url.hash &&
      !url.username &&
      !url.password &&
      url.port !== "0" &&
      !bare.endsWith(":")
    )
      host = url.host;
  } catch {}
  if (!host || !HOST.test(host))
    throw new Error(
      "Invalid GitLab host: use a host name such as gitlab.com, with an optional port",
    );
  return host;
}

/** An https issue, work item, or merge request URL; undefined for anything else. */
export function parseGitLabUrl(input: string): (GitLabItem & { host: string }) | undefined {
  try {
    const url = new URL(input);
    const match = url.pathname.match(ITEM_PATH);
    if (url.protocol !== "https:" || url.username || url.password || !match) return undefined;
    const [, group, path, route, iid] = match;
    const host = url.host.toLowerCase();
    if (!HOST.test(host) || (!validPath(path) && !(group && SEGMENT.test(path)))) return undefined;
    if (group ? route !== "work_items" && route !== "epics" : route === "epics") return undefined;
    return {
      host,
      path,
      kind: route === "merge_requests" ? "merge_request" : "issue",
      iid: Number(iid),
      ...(group ? { group: true } : {}),
    };
  } catch {
    return undefined;
  }
}

/** An item URL, or a full reference such as `group/project#12` or `group/project!12`. */
export function parseGitLabLocator(input: string): GitLabLocator {
  const fromUrl = parseGitLabUrl(input);
  if (fromUrl && !fromUrl.group) return fromUrl;
  const match = input.match(REFERENCE);
  if (!fromUrl && match && validPath(match[1]))
    return {
      path: match[1],
      kind: match[2] === "!" ? "merge_request" : "issue",
      iid: Number(match[3]),
    };
  throw new Error(
    "Expected a GitLab issue or merge request URL, or a reference such as group/project#12 or group/project!12",
  );
}

/**
 * Resolves a reference as GitLab prints it in a system note on an item in `from`: `#12` is in the
 * same project, `project#12` in the same namespace, and `group/project#12` is a full path.
 */
export function resolveGitLabReference(reference: string, from: string): GitLabItem | undefined {
  const match = reference.match(REFERENCE);
  if (!match) return undefined;
  const [, prefix, sigil, iid] = match;
  const path = !prefix
    ? from
    : prefix.includes("/")
      ? prefix
      : `${from.slice(0, from.lastIndexOf("/"))}/${prefix}`;
  if (!validPath(path)) return undefined;
  return { path, kind: sigil === "!" ? "merge_request" : "issue", iid: Number(iid) };
}

/** Node keys are host-scoped and case-insensitive, with GitLab's `#` for issues and `!` for MRs. */
export function gitlabNodeKey(host: string, item: GitLabItem): string {
  const path = `${item.group ? "groups/" : ""}${item.path.toLowerCase()}`;
  return `gitlab:${host}:${path}${item.kind === "merge_request" ? "!" : "#"}${item.iid}`;
}

export function gitlabReference(item: GitLabItem): string {
  return `${item.path}${item.kind === "merge_request" ? "!" : "#"}${item.iid}`;
}

function itemUrl(host: string, item: GitLabItem): string {
  const route = item.kind === "merge_request" ? "merge_requests" : "issues";
  return `https://${host}/${item.group ? "groups/" : ""}${item.path}/-/${item.group ? "work_items" : route}/${item.iid}`;
}

export interface GitLabReader {
  /** How the data was read, recorded as the report's source. */
  label?: string;
  /**
   * One REST API v4 GET, such as `projects/group%2Fproject/issues/12`, returning the JSON body.
   * Throw `new GitLabReadError("ROUTE_NOT_FOUND")` when GitLab reports that the API route
   * does not exist, as for merge request dependency routes on older instances.
   */
  get(path: string): Promise<unknown>;
  /** Batched work item read for up to `GITLAB_ISSUE_BATCH_SIZE` issues in one GraphQL request. */
  getIssues?(items: GitLabItem[]): Promise<GitLabIssueBatch>;
  /** The work item hierarchy widget for one issue, paginated with `after`. */
  getHierarchy?(path: string, iid: number, after?: string): Promise<unknown>;
}

export interface GitLabIssueRead {
  body: unknown;
  /** Link payloads, or undefined when GraphQL could not read them. */
  links?: unknown[];
  /** Closing merge request payloads, or undefined when GraphQL could not read them. */
  closing?: unknown[];
  /** Why a closing merge request list is incomplete, when GraphQL could not read all pages. */
  closingIncomplete?: "page-limit" | "read-failed";
}

export interface GitLabIssueBatch {
  /** False when the instance does not support the batched work item query. */
  supported: boolean;
  issues: Map<string, GitLabIssueRead>;
}

export class GitLabReadError extends Error {
  constructor(
    readonly code: string,
    detail?: string,
  ) {
    super(detail ? `GitLab read failed (${code}): ${detail}` : `GitLab read failed (${code})`);
    this.name = "GitLabReadError";
  }
}

export interface GitLabNode extends WorkNode {
  provider: "gitlab";
  projectPath: string;
  draft?: boolean;
}

export interface GitLabGraphOptions extends Omit<GraphCrawlOptions, "depthForEdge" | "expand"> {
  host?: string;
  generatedAt?: string;
}

export interface GitLabReport {
  schemaVersion: 1;
  source: "gitlab";
  generatedAt: string;
  host: string;
  readSource?: string;
  seeds: string[];
  scope: {
    relationships: readonly string[];
    crossProject: "one-hop";
    mentions: "system-notes-incoming";
    groupWorkItems: "listed-not-read";
  };
  limits: Required<Omit<GitLabGraphOptions, "host" | "generatedAt">>;
  coverageComplete: boolean;
  coverage: WorkCoverage & {
    /** Group-level work items that are linked but not read. */
    groupWorkItems: string[];
  };
  nodes: GitLabNode[];
  components: string[][];
}

type RecordValue = Record<string, unknown>;

function record(value: unknown): RecordValue | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as RecordValue;
}

function object(value: unknown): RecordValue {
  const result = record(value);
  if (!result) throw new GitLabReadError("INVALID_PAYLOAD");
  return result;
}

function text(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new GitLabReadError("INVALID_PAYLOAD");
  return value;
}

function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new GitLabReadError("INVALID_PAYLOAD");
  return value;
}

function api(item: GitLabItem, suffix = ""): string {
  const route = item.kind === "merge_request" ? "merge_requests" : "issues";
  return `projects/${encodeURIComponent(item.path)}/${route}/${item.iid}${suffix}`;
}

/**
 * The item a payload's `web_url` names, when it is on `host`. Issues from an external tracker,
 * which `closes_issues` can return, have no `web_url`.
 */
function linkedUrl(url: unknown, host: string): GitLabItem | undefined {
  const parsed = typeof url === "string" ? parseGitLabUrl(url) : undefined;
  if (!parsed || parsed.host !== host) return undefined;
  const { host: _, ...item } = parsed;
  return item;
}

interface Listing {
  items: unknown[];
  coverage: ReadCoverage;
}

const failed = (error: unknown): ReadCoverage["reason"] =>
  error instanceof GitLabReadError && error.code === "RATE_LIMITED"
    ? "rate-limited"
    : "read-failed";

/**
 * Reads up to MAX_PAGES pages; a failed or capped listing becomes incomplete coverage. After
 * MAX_PAGES full pages one more page probes for items, so a listing that ends exactly at the cap is
 * complete. A route GitLab does not offer on this instance is empty and complete.
 */
async function list(
  reader: GitLabReader,
  path: string,
  source: string,
  { paged = true, optionalRoute = false }: { paged?: boolean; optionalRoute?: boolean } = {},
): Promise<Listing> {
  const items: unknown[] = [];
  const result = (pages: number, reason?: ReadCoverage["reason"]): Listing => ({
    items,
    coverage: {
      source,
      transport: "rest",
      pages,
      complete: reason === undefined,
      ...(reason && { reason }),
    },
  });
  const pages = paged ? MAX_PAGES + 1 : 1;
  for (let page = 1; page <= pages; page++) {
    let body: unknown[];
    try {
      body = array(await reader.get(paged ? `${path}?per_page=${PER_PAGE}&page=${page}` : path));
    } catch (error) {
      if (
        page === 1 &&
        optionalRoute &&
        error instanceof GitLabReadError &&
        error.code === "ROUTE_NOT_FOUND"
      )
        return result(page);
      return result(page, failed(error));
    }
    if (page > MAX_PAGES) return body.length ? result(MAX_PAGES, "page-limit") : result(MAX_PAGES);
    items.push(...body);
    if (!paged || body.length < PER_PAGE) return result(page);
  }
  return result(pages);
}

type HierarchyEdge = { target: GitLabItem; direction: "incoming" | "outgoing" };

function hierarchyTarget(value: unknown, host: string): GitLabItem | undefined {
  if (value === null) return undefined;
  const target = linkedUrl(record(value)?.webUrl, host);
  return target?.kind === "issue" ? target : undefined;
}

/**
 * Reads the work item hierarchy widget: the parent from the first page and every child page.
 * GitLab reports a hidden parent or child, or children that no readable node backs, as a
 * partially read hierarchy.
 */
async function readHierarchy(
  reader: GitLabReader,
  item: GitLabItem,
  host: string,
): Promise<{ edges: HierarchyEdge[]; coverage?: ReadCoverage }> {
  const edges: HierarchyEdge[] = [];
  const incomplete = (pages: number, reason: ReadCoverage["reason"]) => ({
    edges,
    coverage: {
      source: "work item hierarchy",
      transport: "graphql" as const,
      pages,
      complete: false,
      reason,
    },
  });
  if (!reader.getHierarchy) return { edges };
  let after: string | undefined;
  let skippedTarget = false;
  for (let page = 1; page <= MAX_PAGES; page++) {
    try {
      const body = object(await reader.getHierarchy(item.path, item.iid, after));
      if (body.errors !== undefined && array(body.errors).length)
        throw new GitLabReadError("INVALID_PAYLOAD");
      const project = object(object(body.data).project);
      const nodes = array(object(project.workItems).nodes);
      const widgets = array(object(nodes[0]).widgets);
      const widget = widgets
        .map(object)
        .find((value) => value.__typename === "WorkItemWidgetHierarchy");
      if (!widget) return page === 1 ? { edges } : incomplete(page, "read-failed");
      if (page === 1 && (widget.hasParent === true || widget.parent != null)) {
        const target = hierarchyTarget(widget.parent, host);
        if (target) edges.push({ target, direction: "incoming" });
        else skippedTarget = true;
      }
      if (widget.children == null) {
        if (widget.hasChildren === true || skippedTarget || page > 1)
          return incomplete(page, "read-failed");
        return { edges };
      }
      const children = object(widget.children);
      for (const child of array(children.nodes)) {
        const target = hierarchyTarget(child, host);
        if (target) edges.push({ target, direction: "outgoing" });
        else skippedTarget = true;
      }
      const info = object(children.pageInfo);
      if (info.hasNextPage === false) {
        if (
          skippedTarget ||
          (widget.hasChildren === true && !edges.some((edge) => edge.direction === "outgoing"))
        )
          return incomplete(page, "read-failed");
        return { edges };
      }
      if (info.hasNextPage !== true || info.endCursor === after)
        throw new GitLabReadError("INVALID_PAYLOAD");
      after = text(info.endCursor);
    } catch (error) {
      return incomplete(page, failed(error));
    }
  }
  return incomplete(MAX_PAGES, skippedTarget ? "read-failed" : "page-limit");
}

/** `is_blocked_by` is the far end of a `blocks` link, so both ends share one native relation. */
const LINK_RELATIONS: Record<
  string,
  Pick<WorkEdge, "relation" | "direction" | "nativeRelation">
> = {
  relates_to: { relation: "related", direction: "undirected", nativeRelation: "relates_to" },
  blocks: { relation: "blocks", direction: "outgoing", nativeRelation: "blocks" },
  is_blocked_by: { relation: "blocks", direction: "incoming", nativeRelation: "blocks" },
};

interface Read {
  node: GitLabNode;
  targets: Map<string, GitLabItem>;
}

/** The two lists behind a merge request dependency link, as GitLab names their fields. */
const DEPENDENCY_ROUTES = [
  {
    path: "/blocks",
    source: "blocking merge requests",
    field: "blocking_merge_request",
    type: "is_blocked_by",
  },
  {
    path: "/blockees",
    source: "blocked merge requests",
    field: "blocked_merge_request",
    type: "blocks",
  },
] as const;

interface DependencyListing extends Listing {
  field: (typeof DEPENDENCY_ROUTES)[number]["field"];
  type: (typeof DEPENDENCY_ROUTES)[number]["type"];
}

function itemIdentity(body: RecordValue, item: GitLabItem, host?: string) {
  const reported = parseGitLabUrl(text(body.web_url));
  if (
    !reported ||
    reported.group ||
    reported.kind !== item.kind ||
    reported.iid !== item.iid ||
    reported.path.toLowerCase() !== item.path.toLowerCase()
  )
    throw new GitLabReadError("IDENTITY_MISMATCH");
  if (host && reported.host !== host)
    throw new GitLabReadError("HOST_MISMATCH", `${gitlabReference(item)} is on ${reported.host}`);
  return reported;
}

function graphQLListing(items: unknown[], source: string): Listing {
  return { items, coverage: { source, transport: "graphql", pages: 1, complete: true } };
}

/** Drops repeats by `web_url`, so a partial GraphQL page and its REST retry do not list one twice. */
function uniqueByUrl(items: unknown[]): unknown[] {
  const seen = new Set<string>();
  return items.filter((value) => {
    const url = record(value)?.web_url;
    if (typeof url !== "string") return true;
    if (seen.has(url)) return false;
    seen.add(url);
    return true;
  });
}

/**
 * Reads one item and its edges. `host` is the instance host; for the seed it may be unknown, and
 * the item's `web_url` names it. `cached` carries the item, links, and closing merge requests when
 * a batched GraphQL read already returned them.
 */
async function readItem(
  reader: GitLabReader,
  item: GitLabItem,
  depth: number,
  host: string | undefined,
  cached?: GitLabIssueRead,
): Promise<Read> {
  const body = object(cached?.body ?? (await reader.get(api(item))));
  const reported = itemIdentity(body, item, host);
  const instance = reported.host;
  const self: GitLabItem = { path: reported.path, kind: item.kind, iid: item.iid };
  const key = gitlabNodeKey(instance, self);
  const issue = item.kind === "issue";
  const links = issue
    ? cached?.links !== undefined
      ? graphQLListing(cached.links, "issue links")
      : list(reader, api(item, "/links"), "issue links", { paged: false })
    : undefined;
  const closingSource = issue ? "closing merge requests" : "closed issues";
  const cachedClosing = cached?.closing;
  const closing =
    cachedClosing === undefined
      ? list(reader, api(item, issue ? "/closed_by" : "/closes_issues"), closingSource)
      : cached?.closingIncomplete === undefined
        ? graphQLListing(cachedClosing, closingSource)
        : list(reader, api(item, issue ? "/closed_by" : "/closes_issues"), closingSource).then(
            (fallback) =>
              fallback.coverage.complete
                ? fallback
                : {
                    items: uniqueByUrl([...cachedClosing, ...fallback.items]),
                    coverage: {
                      ...fallback.coverage,
                      complete: false,
                      reason: fallback.coverage.reason ?? "read-failed",
                    },
                  },
          );
  const hierarchy = issue
    ? readHierarchy(reader, self, instance)
    : Promise.resolve({ edges: [] as HierarchyEdge[], coverage: undefined });
  const dependencies = issue
    ? []
    : DEPENDENCY_ROUTES.map(
        async (route): Promise<DependencyListing> => ({
          ...(await list(reader, api(item, route.path), route.source, { optionalRoute: true })),
          field: route.field,
          type: route.type,
        }),
      );
  const [linkListing, closingListing, noteListing, hierarchyResult, dependencyListings] =
    await Promise.all([
      links,
      closing,
      list(reader, api(item, "/notes"), "system notes"),
      hierarchy,
      Promise.all(dependencies),
    ]);
  const targets = new Map<string, GitLabItem>();
  const edges = new Map<string, WorkEdge>();
  const add = (target: GitLabItem, edge: Omit<WorkEdge, "to">) => {
    const to = gitlabNodeKey(instance, target);
    if (to === key) return;
    targets.set(to, target);
    edges.set(`${to}\0${edge.nativeRelation}\0${edge.evidence.id}`, { to, ...edge });
  };
  for (const value of linkListing?.items ?? []) {
    const link = object(value);
    const target = linkedUrl(link.web_url, instance);
    const type = text(link.link_type);
    if (!target) continue;
    add(target, {
      ...(LINK_RELATIONS[type] ?? {
        relation: "provider_specific",
        direction: "outgoing",
        nativeRelation: type,
      }),
      evidence: { kind: "relation", id: `link:${String(link.issue_link_id ?? link.id)}` },
    });
  }
  for (const value of closingListing.items) {
    const target = linkedUrl(object(value).web_url, instance);
    if (!target) continue;
    const [mr, closed] = issue ? [target, self] : [self, target];
    add(target, {
      relation: "provider_specific",
      direction: issue ? "incoming" : "outgoing",
      nativeRelation: "closes",
      evidence: {
        kind: "relation",
        id: `closes:${gitlabReference(mr).toLowerCase()}:${gitlabReference(closed).toLowerCase()}`,
      },
    });
  }
  for (const listing of dependencyListings) {
    let skipped = false;
    for (const value of listing.items) {
      const dependency = record(value);
      const payload = record(dependency?.[listing.field]);
      const target = payload && linkedUrl(payload.web_url, instance);
      if (target?.kind !== "merge_request") {
        skipped = true;
        continue;
      }
      add(target, {
        ...LINK_RELATIONS[listing.type],
        evidence: { kind: "relation", id: `dependency:${String(dependency?.id)}` },
      });
    }
    if (skipped && listing.coverage.complete)
      listing.coverage = { ...listing.coverage, complete: false, reason: "read-failed" };
  }
  for (const value of noteListing.items) {
    const note = object(value);
    if (note.system !== true || typeof note.body !== "string") continue;
    const match = note.body.trim().match(MENTION);
    // An epic is a group-level work item, which the project API can't read.
    const target =
      match && match[1] !== "epic" ? resolveGitLabReference(match[2], self.path) : undefined;
    if (!target) continue;
    add(target, {
      relation: "provider_specific",
      direction: "incoming",
      nativeRelation: "mentions",
      evidence: { kind: "relation", id: `note:${String(note.id)}` },
    });
  }
  for (const { target, direction } of hierarchyResult.edges) {
    add(target, {
      relation: "parent_of",
      direction,
      nativeRelation: "parent",
      evidence: {
        kind: "hierarchy",
        id: gitlabNodeKey(instance, direction === "outgoing" ? target : self),
      },
    });
  }
  const state = text(body.state);
  return {
    targets,
    node: {
      key,
      provider: "gitlab",
      authority: instance,
      nativeId: String(body.id ?? key),
      kind: issue ? "issue" : "pull-request",
      identifier: gitlabReference(self),
      projectPath: self.path,
      title: text(body.title),
      url: text(body.web_url),
      state: { name: state, type: state },
      ...(issue ? {} : { draft: body.draft === true }),
      updatedAt: typeof body.updated_at === "string" ? body.updated_at : "",
      archived: false,
      fetched: true,
      depth,
      edges: [...edges.keys()].sort().map((identity) => edges.get(identity) as WorkEdge),
      externalLinks: [],
      coverage: [
        ...(linkListing ? [linkListing.coverage] : []),
        closingListing.coverage,
        ...dependencyListings.map((listing) => listing.coverage),
        ...(hierarchyResult.coverage ? [hierarchyResult.coverage] : []),
        noteListing.coverage,
      ],
    },
  };
}

function unavailable(host: string, item: GitLabItem, depth: number, error: unknown): GitLabNode {
  return {
    key: gitlabNodeKey(host, item),
    provider: "gitlab",
    authority: host,
    nativeId: gitlabReference(item),
    kind: item.kind === "merge_request" ? "pull-request" : "issue",
    identifier: gitlabReference(item),
    projectPath: item.path,
    title: "Unavailable",
    url: itemUrl(host, item),
    state: { name: "unknown", type: "unknown" },
    updatedAt: "",
    archived: false,
    fetched: false,
    error:
      error instanceof GitLabReadError && /^[A-Z0-9_]{1,64}$/.test(error.code)
        ? error.code
        : "READ_FAILED",
    depth,
    edges: [],
    externalLinks: [],
    coverage: [],
  };
}

/**
 * Stops reading after the first rate limit: every later read fails as RATE_LIMITED without a
 * request, since GitLab counts blocked requests against the limit too. Requests also hold one of
 * `concurrency` slots, so nested parallel reads cannot exceed the limit, and a queued read checks
 * the rate limit inside its slot instead of firing after a 429.
 */
function stopOnRateLimit(reader: GitLabReader, concurrency: number): GitLabReader {
  let limited = false;
  let active = 0;
  const waiting: Array<() => void> = [];
  async function read<T>(request: () => Promise<T>): Promise<T> {
    if (active >= concurrency) await new Promise<void>((resolve) => waiting.push(resolve));
    else active++;
    try {
      if (limited) throw new GitLabReadError("RATE_LIMITED");
      return await request();
    } catch (error) {
      if (error instanceof GitLabReadError && error.code === "RATE_LIMITED") limited = true;
      throw error;
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  }
  const getIssues = reader.getIssues?.bind(reader);
  const getHierarchy = reader.getHierarchy?.bind(reader);
  return {
    get: (path) => read(() => reader.get(path)),
    ...(getIssues && { getIssues: (items) => read(() => getIssues(items)) }),
    ...(getHierarchy && {
      getHierarchy: (path, iid, after) => read(() => getHierarchy(path, iid, after)),
    }),
  };
}

/** Parses every seed, requires one host for the run, and drops repeated references. */
export function parseGitLabSeeds(seeds: readonly string[], requested?: string) {
  if (!seeds.length) throw new Error("Specify a GitLab issue or merge request URL or reference");
  let host = requested ? parseGitLabHost(requested) : undefined;
  const items = new Map<string, GitLabItem>();
  for (const seed of seeds) {
    const { host: given, ...item } = parseGitLabLocator(seed);
    if (given && host && given !== host)
      throw new Error("GitLab URL and --host disagree, or seed URLs use different hosts");
    host ??= given;
    const key = gitlabReference(item).toLowerCase();
    if (!items.has(key)) items.set(key, item);
  }
  return { host, items: [...items.values()] };
}

/**
 * Batched GraphQL reads for issues, cached until the crawl reads each item. A failed probe turns
 * batching off for the rest of the run so the crawl falls back to REST.
 */
function issueBatches(reader: GitLabReader, concurrency: number) {
  const cache = new Map<string, GitLabIssueRead>();
  let supported: boolean | undefined;
  let transientFailures = 0;
  const keyOf = (item: GitLabItem) => gitlabReference(item).toLowerCase();

  async function load(batch: GitLabItem[]) {
    const getIssues = reader.getIssues?.bind(reader);
    if (!getIssues || supported === false) return;
    try {
      const result = await getIssues(batch);
      if (supported === undefined) supported = result.supported;
      else if (!result.supported) supported = false;
      for (const [key, value] of result.issues) cache.set(key.toLowerCase(), value);
    } catch (error) {
      if (
        error instanceof GitLabReadError &&
        (error.code === "TIMEOUT" || error.code === "SERVER_ERROR")
      ) {
        transientFailures++;
        if (transientFailures < 2) return;
      }
      supported = false;
    }
  }

  async function prepare(items: GitLabItem[]) {
    const getIssues = reader.getIssues;
    if (!getIssues || supported === false) return;
    const groups = new Map<string, GitLabItem[]>();
    for (const item of items) {
      if (item.kind !== "issue" || item.group) continue;
      const path = item.path.toLowerCase();
      const group = groups.get(path);
      if (group) group.push(item);
      else groups.set(path, [item]);
    }
    const batches: GitLabItem[][] = [];
    for (const group of groups.values())
      for (let index = 0; index < group.length; index += GITLAB_ISSUE_BATCH_SIZE)
        batches.push(group.slice(index, index + GITLAB_ISSUE_BATCH_SIZE));
    if (supported === undefined && batches.length) {
      await load(batches.shift() as GitLabItem[]);
      if (supported === undefined && transientFailures === 1 && batches.length)
        await load(batches.shift() as GitLabItem[]);
    }
    await mapConcurrent(batches, concurrency, load);
  }

  return {
    prepare,
    get: (item: GitLabItem) => cache.get(keyOf(item)),
    take: (item: GitLabItem) => {
      const key = keyOf(item);
      const value = cache.get(key);
      cache.delete(key);
      return value;
    },
  };
}

interface SeedHost {
  host: string;
  failures?: Map<GitLabItem, unknown>;
  initial?: { item: GitLabItem; read: GitLabIssueRead };
}

/**
 * Finds the host for bare references: from a batched read when one succeeded, otherwise by reading
 * seeds in order until one answers. Earlier failures stay as unavailable nodes.
 */
async function discoverSeedHost(
  reader: GitLabReader,
  items: GitLabItem[],
  batches: ReturnType<typeof issueBatches>,
): Promise<SeedHost> {
  for (const item of items) {
    const cached = batches.get(item);
    if (!cached) continue;
    try {
      const { host } = itemIdentity(object(cached.body), item);
      return { host };
    } catch {
      batches.take(item);
    }
  }
  const failures = new Map<GitLabItem, unknown>();
  for (const item of items) {
    try {
      const body = await reader.get(api(item));
      const { host } = itemIdentity(object(body), item);
      return { host, failures, initial: { item, read: { body } } };
    } catch (error) {
      failures.set(item, error);
      if (error instanceof GitLabReadError && error.code === "RATE_LIMITED") throw error;
    }
  }
  throw failures.values().next().value;
}

/**
 * Reads a bounded GitLab neighborhood of issues and merge requests. Projects with a seed recurse to
 * `maxDepth`; references into other projects are read one hop and not expanded.
 */
export async function buildGitLabGraph(
  source: GitLabReader,
  seed: string | readonly string[],
  options: GitLabGraphOptions,
): Promise<GitLabReport> {
  validateWorkLimits(options, GITLAB_MAX_CONCURRENCY);
  const limits = {
    maxDepth: options.maxDepth,
    maxNodes: options.maxNodes,
    hubThreshold: options.hubThreshold,
    concurrency: Math.min(options.concurrency ?? GITLAB_REQUEST_CAP, GITLAB_REQUEST_CAP),
  };
  const { host: requested, items } = parseGitLabSeeds(
    typeof seed === "string" ? [seed] : seed,
    options.host,
  );
  const reader = stopOnRateLimit(source, limits.concurrency);
  const batches = issueBatches(reader, limits.concurrency);
  await batches.prepare(items.slice(0, limits.maxNodes));
  const discovered: SeedHost = requested
    ? { host: requested }
    : await discoverSeedHost(reader, items.slice(0, limits.maxNodes), batches);
  const { host } = discovered;
  const seeds = items.map((item) => ({ key: gitlabNodeKey(host, item) }));
  const known = new Map(items.map((item, index) => [seeds[index].key, item]));
  const projects = new Set(items.map((item) => item.path.toLowerCase()));
  const sameProject = (key: string) => projects.has(known.get(key)?.path.toLowerCase() ?? "");
  const isGroupItem = (key: string) => known.get(key)?.group === true;
  const itemFor = (key: string) => known.get(key) as GitLabItem;
  const { nodes, cappedOut } = await crawlGraph<GitLabNode>(
    seeds,
    {
      ...limits,
      expand: sameProject,
      depthForEdge: ({ edge, sourceDepth }) => (isGroupItem(edge.to) ? null : sourceDepth + 1),
    },
    async (key, depth) => {
      const item = itemFor(key);
      if (discovered.failures?.has(item))
        return unavailable(host, item, depth, discovered.failures.get(item));
      const cached =
        discovered.initial?.item === item ? discovered.initial.read : batches.take(item);
      try {
        const read = await readItem(reader, item, depth, host, cached);
        for (const [target, value] of read.targets)
          if (!known.has(target)) known.set(target, value);
        return read.node;
      } catch (error) {
        if (seeds.length === 1 && depth === 0) throw error;
        return unavailable(host, item, depth, error);
      }
    },
    async (keys, depth) => {
      if (depth > 0) await batches.prepare(keys.map(itemFor));
    },
  );
  const values = [...nodes.values()];
  const targets = values.flatMap((node) => node.edges.map((edge) => edge.to));
  const groupWorkItems = [...new Set(targets.filter(isGroupItem))].sort();
  const { coverage: base, coverageComplete } = workCoverage(
    nodes,
    cappedOut,
    (node) =>
      (node.depth === limits.maxDepth || !sameProject(node.key)) &&
      node.edges.some((edge) => !nodes.has(edge.to) && !isGroupItem(edge.to)),
  );
  const coverage = { ...base, groupWorkItems };
  return {
    schemaVersion: 1,
    source: "gitlab",
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    host,
    ...(source.label ? { readSource: source.label } : {}),
    seeds: seeds.map(({ key }) => key),
    scope: {
      relationships: [
        "issue links",
        "closing merge requests",
        ...(source.getHierarchy ? ["work item hierarchy"] : []),
        "merge request dependencies",
        "system note mentions",
      ],
      crossProject: "one-hop",
      mentions: "system-notes-incoming",
      groupWorkItems: "listed-not-read",
    },
    limits,
    coverageComplete,
    coverage,
    nodes: values,
    components: components(nodes),
  };
}

export function renderGitLab(report: GitLabReport): string {
  const hierarchy = report.scope.relationships.includes("work item hierarchy")
    ? "work item hierarchy, "
    : "";
  return renderWorkMarkdown(report, {
    title: `GitLab graph · ${report.host}`,
    scope: `Issue links, closing merge requests, ${hierarchy}merge request dependencies, and mentions from system notes. References into other projects are read one hop. Group-level work items are listed but not read.`,
    status: (node) => (node.draft ? " · draft" : ""),
    footer: report.coverage.groupWorkItems.length
      ? [`Group work items: ${report.coverage.groupWorkItems.length} linked, not read.`]
      : [],
  });
}
