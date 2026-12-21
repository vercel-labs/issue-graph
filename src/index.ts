/**
 * The runtime-agnostic core: graph types, crawling, classification, ranking,
 * and rendering. Nothing here imports a Node builtin, so it bundles for any
 * runtime.
 *
 * The transports are separate entry points, so importing the core never
 * drags in `node:child_process`:
 *   ./transports/shell.js: `gh` shell-out
 *   ./transports/http.js: fetch + token
 *   ./transports/linear.js: Linear GraphQL
 *   ./transports/twg.js: `twg` shell-out for Jira
 *   ./transports/glab.js: `glab` shell-out for GitLab
 *   ./transports/youtrack.js: YouTrack REST API over fetch + token
 *
 * `snapshot.ts` (node:fs) and `cluster.ts` (node:child_process) are CLI
 * internals with no external consumer, so they are deliberately not exported.
 */
export * from "./classify.js";
export * from "./crawl.js";
export * from "./dashboard-filters.js";
export * from "./dashboard-query.js";
export * from "./dashboard-types.js";
export * from "./github.js";
export * from "./gitlab.js";
export * from "./html.js";
export * from "./jira.js";
export * from "./linear.js";
export * from "./linear-html.js";
export * from "./linear-queries.js";
export * from "./overlaps.js";
export * from "./plan.js";
export * from "./priority.js";
export * from "./reconcile.js";
export * from "./refs.js";
export * from "./render.js";
export * from "./schema.js";
export * from "./scoring.js";
export {
  buildClassificationPreview,
  buildEvaluationInput,
  fingerprintInput,
  SEMANTIC_MAX_INPUT_BYTES,
  SEMANTIC_MAX_TAXONOMY_BYTES,
  SEMANTIC_MODEL,
  SEMANTIC_POLICY_VERSION,
  SEMANTIC_PROJECTION_VERSION,
  SEMANTIC_RUBRIC_VERSION,
  validateSemanticRepo,
  validateTaxonomy,
} from "./semantic.js";
export * from "./semantic-evaluation.js";
export * from "./semantic-github.js";
export * from "./semantic-render.js";
export * from "./semantic-types.js";
export * from "./status.js";
export * from "./status-history.js";
export * from "./status-history-render.js";
export * from "./status-history-types.js";
export * from "./status-render.js";
export * from "./status-snapshot.js";
export * from "./transport.js";
export * from "./types.js";
export * from "./work-clusters.js";
export * from "./work-types.js";
export * from "./youtrack.js";
