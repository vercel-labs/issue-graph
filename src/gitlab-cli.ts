import {
  buildGitLabGraph,
  GITLAB_MAX_CONCURRENCY,
  type GitLabReader,
  type GitLabReport,
  parseGitLabHost,
  parseGitLabSeeds,
  renderGitLab,
} from "./gitlab.js";
import { gitlabDashboardModel } from "./gitlab-html.js";
import { runWorkCommand, type WorkCommand, type WorkIO } from "./work-command.js";

export const GITLAB_USAGE = `usage: issue-graph gitlab <issue-or-mr-url|group/project#N|group/project!N>... [options]

Read GitLab issue links, closing merge requests, merge request dependencies,
work item hierarchy, and mentions from system notes through the GitLab CLI
(glab).

  --host HOST           GitLab host (default: the URL's host, or the authenticated host of the current Git directory, or gitlab.com)
  --depth N             reference depth within seed projects, 0..8 (default 1)
  --max-nodes N         node cap, 1..1000 (default 80)
  --hub-threshold N     stop expanding non-seed hubs, 1..1000 (default 12)
  --concurrency N       requested parallelism, 1..16 (default 4, capped at 4 requests)
  --json                print JSON to stdout
  --html PATH           write an HTML explorer and save this project to the dashboard
  --open                open the HTML explorer (creates a temporary file if needed)
  --no-save             do not save this run to the dashboard
  --cluster             print a thematic clustering task for the calling agent
  --clusters PATH       apply proposed themes from JSON to --html or --open
  -h, --help            show help without running glab

Install glab 1.126 or later and sign in with \`glab auth login\`, or set
GITLAB_TOKEN, which glab sends only to its default or configured hosts. Issue
state, links, and closing merge requests use batched GraphQL where the instance
supports it; other reads are \`glab api --method GET\`. Nothing is written to
GitLab, local files are written only with --html or --open, and issue-graph
reads or stores no GitLab credential.
All seeds must use one host and share one crawl. Issues (#N) and merge requests
(!N) are separate nodes. Projects with seeds expand to --depth; references into
other projects are read one hop. Mentions come from "mentioned in" system
notes on the item that was mentioned, so an item's own outgoing text
references appear only when GitLab recorded them on the target. Group-level
work items, such as epics, are listed as link targets but not read.

A merge request's dependencies come from the merge requests that block it and
the merge requests it blocks. A work item's parent and children come from its
hierarchy widget. Hierarchy coverage is partial when a read fails or is
page-capped, or when GitLab reports a parent or child the account cannot read.
Exit codes: 0 complete within scope, 1 partial or failed, 2 invalid usage.`;

export type GitLabIO = WorkIO<GitLabReport>;

const GITLAB_COMMAND: WorkCommand<GitLabReport, GitLabReader> = {
  name: "GitLab",
  usage: GITLAB_USAGE,
  maxConcurrency: GITLAB_MAX_CONCURRENCY,
  authority: { flag: "--host", missing: "--host requires a GitLab host", parse: parseGitLabHost },
  noSeed: "Specify a GitLab issue or merge request URL or reference",
  resolve: (seeds, host) => parseGitLabSeeds(seeds, host).host,
  build: (reader, seeds, { authority, ...options }) =>
    buildGitLabGraph(reader, seeds, { ...options, host: authority }),
  render: renderGitLab,
  label: (report) => gitlabDashboardModel(report).label ?? report.host,
};

export function runGitLab(
  argv: string[],
  reader: (host?: string) => GitLabReader | Promise<GitLabReader>,
  io: GitLabIO,
): Promise<number> {
  return runWorkCommand(GITLAB_COMMAND, argv, reader, io);
}
