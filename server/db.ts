import { isGitLab } from "../shared/repository.ts";
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { hostname } from "node:os";
import {
  activeGithubRestCoverage,
  githubRestRequestsInFlight,
  setGithubGraphqlUsageRecorder,
  setGithubRestUsageRecorder,
  type GithubGraphqlUsageEvent,
  type GithubRestUsageEvent,
} from "./githubUsage.ts";
import type { PrDetailScope, PrIndexEntry } from "./review.ts";
import { SCHEMA_EPOCH } from "./schemaEpoch.ts";
import { prKey } from "./prKey.ts";
import { readReplicaTables, REPLICA_TABLES, type InboxReplica } from "./replicaTables.ts";
import { extractGithubMedia } from "./githubMedia.ts";
import { descriptionDigest } from "../shared/descriptionDigest.js";

const dataDir = Bun.env.COCKPIT_DATA_DIR ?? "data";
mkdirSync(dataDir, { recursive: true });

export const RUN_JOB_LOG_FORMAT_VERSION = 2;
export const db = new Database(`${dataDir}/cockpit.db`);
// Existing databases need an offline VACUUM to enable this; never rewrite a live cache at startup.
db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
db.exec("PRAGMA journal_mode = WAL;");
// WAL keeps the database consistent without an fsync per commit; FULL cost ~18 ms per write on the
// host disk, stalling the event loop for every lease renewal and background upsert. mmap serves large
// cached diffs and details without copying pages through SQLite's small page cache.
db.exec("PRAGMA synchronous = NORMAL;");
db.exec("PRAGMA mmap_size = 2147418112;");

db.exec(`
CREATE TABLE IF NOT EXISTS kitchen_prs (
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  PRIMARY KEY (repo, number)
);
CREATE TABLE IF NOT EXISTS prs (
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  state TEXT NOT NULL,
  is_draft INTEGER NOT NULL,
  title TEXT NOT NULL,
  author TEXT NOT NULL,
  base_ref TEXT NOT NULL,
  head_ref TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  additions INTEGER NOT NULL,
  deletions INTEGER NOT NULL,
  changed_files INTEGER NOT NULL,
  commit_count INTEGER NOT NULL,
  mergeable TEXT NOT NULL,
  merge_state_status TEXT NOT NULL DEFAULT '',
  auto_merge_enabled INTEGER NOT NULL DEFAULT 0,
  viewer_is_author INTEGER NOT NULL DEFAULT 0,
  viewer_review_requested INTEGER NOT NULL DEFAULT 0,
  viewer_review_state TEXT,
  ci_status TEXT NOT NULL,
  review_decision TEXT,
  unresolved_count INTEGER NOT NULL,
  needs_me_rank INTEGER NOT NULL,
  greptile_confidence INTEGER,
  greptile_reviewed_sha TEXT,
  greptile_unresolved_count INTEGER NOT NULL DEFAULT 0,
  detail_json TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (repo, number)
);

CREATE INDEX IF NOT EXISTS prs_rank_idx ON prs (needs_me_rank, updated_at DESC);

CREATE TABLE IF NOT EXISTS diffs (
  head_sha TEXT PRIMARY KEY,
  patch TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS file_contents (
  sha TEXT NOT NULL,
  path TEXT NOT NULL,
  content TEXT NOT NULL,
  PRIMARY KEY (sha, path)
);

CREATE TABLE IF NOT EXISTS mutations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  state TEXT NOT NULL,
  error TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS mutations_pr_idx ON mutations (repo, number, id);

-- Completed mutations are deleted, so Greptile mentions keep their own record for the 30-day cap.
CREATE TABLE IF NOT EXISTS greptile_requests (
  mutation_id INTEGER PRIMARY KEY,
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS greptile_requests_pr_idx ON greptile_requests (repo, number);
CREATE INDEX IF NOT EXISTS greptile_requests_created_idx ON greptile_requests (created_at);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS desktop_notifications (
  id TEXT PRIMARY KEY,
  event_json TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  claimed_at TEXT
);

CREATE INDEX IF NOT EXISTS desktop_notifications_pending_idx
ON desktop_notifications (claimed_at, created_at);

CREATE TABLE IF NOT EXISTS github_graphql_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  occurred_at TEXT NOT NULL,
  machine TEXT NOT NULL,
  credential TEXT NOT NULL DEFAULT 'user',
  credential_kind TEXT NOT NULL DEFAULT 'user',
  source TEXT NOT NULL,
  operation TEXT NOT NULL,
  cost INTEGER,
  used INTEGER,
  remaining INTEGER,
  reset_at TEXT,
  status TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS github_rest_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  occurred_at TEXT NOT NULL,
  machine TEXT NOT NULL,
  credential TEXT NOT NULL DEFAULT 'user',
  credential_kind TEXT NOT NULL DEFAULT 'user',
  source TEXT NOT NULL,
  method TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  resource TEXT NOT NULL,
  status INTEGER,
  used INTEGER,
  remaining INTEGER,
  reset_at TEXT,
  charged INTEGER,
  coverage_epoch TEXT,
  pr TEXT
);

CREATE TABLE IF NOT EXISTS pr_index (
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  title TEXT NOT NULL,
  state TEXT NOT NULL,
  is_draft INTEGER NOT NULL,
  author TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  merged_at TEXT,
  closed_at TEXT,
  -- GitHub's creation time, immutable once known; NULL when no ingestion source has reported it yet.
  created_at TEXT,
  involves_me INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (repo, number)
);

CREATE TABLE IF NOT EXISTS archived_prs (
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  archived_at TEXT NOT NULL,
  PRIMARY KEY (repo, number)
);

CREATE TABLE IF NOT EXISTS pr_rank (
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  position REAL NOT NULL,
  PRIMARY KEY (repo, number)
);

-- Explicit per-PR consent to merge safely, independent of pr_rank pins; see setSafeMergeApproval.
CREATE TABLE IF NOT EXISTS pr_merge_approvals (
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  approved_at TEXT NOT NULL,
  PRIMARY KEY (repo, number)
);

-- An agent's "ready for review" handoff for the exact head it verified; see setReviewHandoff.
CREATE TABLE IF NOT EXISTS pr_review_handoffs (
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  marked_at TEXT NOT NULL,
  PRIMARY KEY (repo, number)
);

-- An agent's note that Theo approved the PR and it is headed for merge; see setMergingMark.
CREATE TABLE IF NOT EXISTS pr_merging_marks (
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  marked_at TEXT NOT NULL,
  PRIMARY KEY (repo, number)
);

CREATE TABLE IF NOT EXISTS pr_detail_cache (
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  detail_json TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (repo, number)
);

CREATE TABLE IF NOT EXISTS merged_pr_analytics_cache (
  repo TEXT NOT NULL,
  base TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (repo, base)
);

CREATE TABLE IF NOT EXISTS repo_users (
  repo TEXT NOT NULL,
  login TEXT NOT NULL,
  user_id TEXT NOT NULL,
  avatar_url TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (repo, login)
);

CREATE TABLE IF NOT EXISTS webhook_registrations (
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  window_id TEXT,
  last_webhook_at TEXT,
  PRIMARY KEY (repo, number)
);

CREATE TABLE IF NOT EXISTS pr_webhook_activity (
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  received_at TEXT NOT NULL,
  checks_at TEXT,
  review_at TEXT,
  all_at TEXT,
  PRIMARY KEY (repo, number)
);


CREATE TABLE IF NOT EXISTS workflow_runs (
  repo TEXT NOT NULL,
  run_id INTEGER NOT NULL,
  run_attempt INTEGER NOT NULL,
  pr_number INTEGER,
  head_sha TEXT NOT NULL,
  head_branch TEXT NOT NULL,
  workflow_name TEXT NOT NULL,
  workflow_path TEXT NOT NULL DEFAULT '',
  display_title TEXT NOT NULL DEFAULT '',
  event TEXT NOT NULL DEFAULT '',
  actor_login TEXT,
  status TEXT NOT NULL,
  conclusion TEXT,
  event_at TEXT NOT NULL,
  created_at TEXT,
  updated_at TEXT,
  run_started_at TEXT,
  run_number INTEGER NOT NULL DEFAULT 0,
  html_url TEXT,
  jobs_fetched_at TEXT,
  reconciled_at TEXT,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (repo, run_id, run_attempt)
);

CREATE TABLE IF NOT EXISTS action_workflows (
  repo TEXT NOT NULL,
  workflow_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  state TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (repo, path)
);

CREATE INDEX IF NOT EXISTS workflow_runs_pr_idx ON workflow_runs (repo, pr_number, head_sha);

CREATE TABLE IF NOT EXISTS actions_leases (
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  bootstrapped_at TEXT,
  PRIMARY KEY (repo, number)
);

CREATE TABLE IF NOT EXISTS run_jobs (
  repo TEXT NOT NULL,
  job_id INTEGER NOT NULL,
  run_id INTEGER NOT NULL,
  run_attempt INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  head_branch TEXT NOT NULL DEFAULT '',
  workflow_name TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  status TEXT NOT NULL,
  conclusion TEXT,
  started_at TEXT,
  completed_at TEXT,
  html_url TEXT,
  runner_name TEXT,
  runner_group_name TEXT,
  labels_json TEXT NOT NULL DEFAULT '[]',
  failed_step TEXT,
  steps_json TEXT NOT NULL DEFAULT '[]',
  log_gz BLOB,
  log_bytes INTEGER,
  log_truncated INTEGER NOT NULL DEFAULT 0,
  log_error TEXT,
  log_format_version INTEGER NOT NULL DEFAULT ${RUN_JOB_LOG_FORMAT_VERSION},
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (repo, job_id)
);

CREATE INDEX IF NOT EXISTS run_jobs_sha_idx ON run_jobs (repo, head_sha, run_id, run_attempt);
`);

db.exec("DROP TABLE IF EXISTS review_rescores; DROP TABLE IF EXISTS review_scores;");

let workflowRunColumns = db.query("PRAGMA table_info(workflow_runs)").all() as Array<{ name: string; notnull: number }>;
const workflowRunPrNumber = workflowRunColumns.find((column) => column.name === "pr_number");
if (workflowRunPrNumber?.notnull === 1) {
  db.exec(`
    DROP INDEX IF EXISTS workflow_runs_pr_idx;
    ALTER TABLE workflow_runs RENAME TO workflow_runs_legacy;
    CREATE TABLE workflow_runs (
      repo TEXT NOT NULL,
      run_id INTEGER NOT NULL,
      run_attempt INTEGER NOT NULL,
      pr_number INTEGER,
      head_sha TEXT NOT NULL,
      head_branch TEXT NOT NULL,
      workflow_name TEXT NOT NULL,
      workflow_path TEXT NOT NULL DEFAULT '',
      display_title TEXT NOT NULL DEFAULT '',
      event TEXT NOT NULL DEFAULT '',
      actor_login TEXT,
      status TEXT NOT NULL,
      conclusion TEXT,
      event_at TEXT NOT NULL,
      created_at TEXT,
      updated_at TEXT,
      run_started_at TEXT,
      run_number INTEGER NOT NULL DEFAULT 0,
      html_url TEXT,
      jobs_fetched_at TEXT,
      reconciled_at TEXT,
      fetched_at TEXT NOT NULL,
      PRIMARY KEY (repo, run_id, run_attempt)
    );
    INSERT INTO workflow_runs (
      repo, run_id, run_attempt, pr_number, head_sha, head_branch, workflow_name,
      workflow_path, status, conclusion, event_at, html_url, jobs_fetched_at,
      reconciled_at, fetched_at
    )
    SELECT
      repo, run_id, run_attempt, pr_number, head_sha, head_branch, workflow_name,
      workflow_path, status, conclusion, event_at, html_url, jobs_fetched_at,
      reconciled_at, fetched_at
    FROM workflow_runs_legacy;
    DROP TABLE workflow_runs_legacy;
    CREATE INDEX workflow_runs_pr_idx ON workflow_runs (repo, pr_number, head_sha);
  `);
  workflowRunColumns = db.query("PRAGMA table_info(workflow_runs)").all() as Array<{ name: string; notnull: number }>;
}
for (const [name, definition] of [
  ["workflow_path", "TEXT NOT NULL DEFAULT ''"],
  ["display_title", "TEXT NOT NULL DEFAULT ''"],
  ["event", "TEXT NOT NULL DEFAULT ''"],
  ["actor_login", "TEXT"],
  ["created_at", "TEXT"],
  ["updated_at", "TEXT"],
  ["run_started_at", "TEXT"],
  ["run_number", "INTEGER NOT NULL DEFAULT 0"],
] as const) {
  if (!workflowRunColumns.some((column) => column.name === name)) {
    db.exec(`ALTER TABLE workflow_runs ADD COLUMN ${name} ${definition}`);
  }
}

const runJobColumns = db.query("PRAGMA table_info(run_jobs)").all() as Array<{ name: string }>;
for (const [name, definition] of [
  ["head_branch", "TEXT NOT NULL DEFAULT ''"],
  ["workflow_name", "TEXT NOT NULL DEFAULT ''"],
  ["runner_name", "TEXT"],
  ["runner_group_name", "TEXT"],
  ["labels_json", "TEXT NOT NULL DEFAULT '[]'"],
  ["log_format_version", "INTEGER NOT NULL DEFAULT 1"],
  ["steps_json", "TEXT NOT NULL DEFAULT '[]'"],
] as const) {
  if (!runJobColumns.some((column) => column.name === name)) {
    db.exec(`ALTER TABLE run_jobs ADD COLUMN ${name} ${definition}`);
  }
}

const webhookActivityColumns = db.query("PRAGMA table_info(pr_webhook_activity)").all() as Array<{ name: string }>;
for (const name of ["checks_at", "review_at", "all_at"]) {
  if (!webhookActivityColumns.some((column) => column.name === name)) {
    db.exec(`ALTER TABLE pr_webhook_activity ADD COLUMN ${name} TEXT`);
  }
}

const prsColumns = db.query("PRAGMA table_info(prs)").all() as Array<{ name: string }>;
if (!prsColumns.some((c) => c.name === "merge_state_status")) {
  db.exec("ALTER TABLE prs ADD COLUMN merge_state_status TEXT NOT NULL DEFAULT ''");
}
if (!prsColumns.some((c) => c.name === "auto_merge_enabled")) {
  db.exec("ALTER TABLE prs ADD COLUMN auto_merge_enabled INTEGER NOT NULL DEFAULT 0");
}
if (!prsColumns.some((c) => c.name === "viewer_is_author")) {
  db.exec("ALTER TABLE prs ADD COLUMN viewer_is_author INTEGER NOT NULL DEFAULT 0");
}
if (!prsColumns.some((c) => c.name === "viewer_review_requested")) {
  db.exec("ALTER TABLE prs ADD COLUMN viewer_review_requested INTEGER NOT NULL DEFAULT 0");
}
if (!prsColumns.some((c) => c.name === "viewer_review_state")) {
  db.exec("ALTER TABLE prs ADD COLUMN viewer_review_state TEXT");
}
if (!prsColumns.some((c) => c.name === "greptile_confidence")) {
  db.exec("ALTER TABLE prs ADD COLUMN greptile_confidence INTEGER");
}
if (!prsColumns.some((c) => c.name === "greptile_reviewed_sha")) {
  db.exec("ALTER TABLE prs ADD COLUMN greptile_reviewed_sha TEXT");
}
if (!prsColumns.some((c) => c.name === "greptile_unresolved_count")) {
  db.exec("ALTER TABLE prs ADD COLUMN greptile_unresolved_count INTEGER NOT NULL DEFAULT 0");
}
// Nullable: a replica copying rows from an older source leaves it empty rather than failing.
if (!prsColumns.some((c) => c.name === "body_media")) {
  db.exec("ALTER TABLE prs ADD COLUMN body_media TEXT");
  const backfill = db.prepare("UPDATE prs SET body_media = ? WHERE repo = ? AND number = ?");
  db.transaction(() => {
    for (const row of db.query<{ repo: string; number: number; detail_json: string }, []>("SELECT repo, number, detail_json FROM prs").all()) {
      backfill.run(bodyMediaJson(detailBody(row.detail_json)), row.repo, row.number);
    }
  })();
}
if (!prsColumns.some((c) => c.name === "body_digest")) {
  db.exec("ALTER TABLE prs ADD COLUMN body_digest TEXT");
  const backfill = db.prepare("UPDATE prs SET body_digest = ? WHERE repo = ? AND number = ?");
  db.transaction(() => {
    for (const row of db.query<{ repo: string; number: number; detail_json: string }, []>("SELECT repo, number, detail_json FROM prs").all()) {
      const body = detailBody(row.detail_json);
      backfill.run(body === null ? null : descriptionDigest(body), row.repo, row.number);
    }
  })();
}

// GitHub's creation time as a locally cached detail already recorded it (tracked first, then untracked), else NULL.
// Every pr_index write path resolves through this so a known time is never lost for want of a network read.
function cachedDetailCreatedAtSql(repo: string, number: string): string {
  return `COALESCE(
    (SELECT json_extract(prs.detail_json, '$.createdAt') FROM prs
      WHERE prs.repo = ${repo} AND prs.number = ${number} AND json_type(prs.detail_json, '$.createdAt') = 'text'),
    (SELECT json_extract(pr_detail_cache.detail_json, '$.createdAt') FROM pr_detail_cache
      WHERE pr_detail_cache.repo = ${repo} AND pr_detail_cache.number = ${number}
        AND json_type(pr_detail_cache.detail_json, '$.createdAt') = 'text')
  )`;
}

// Fills only unknown creation times; never a stand-in such as updated_at.
const BACKFILL_PR_INDEX_CREATED_AT_SQL =
  `UPDATE pr_index SET created_at = ${cachedDetailCreatedAtSql("pr_index.repo", "pr_index.number")} WHERE created_at IS NULL`;

const prIndexColumns = db.query("PRAGMA table_info(pr_index)").all() as Array<{ name: string }>;
if (!prIndexColumns.some((c) => c.name === "merged_at")) {
  db.exec("ALTER TABLE pr_index ADD COLUMN merged_at TEXT");
}
if (!prIndexColumns.some((c) => c.name === "closed_at")) {
  db.exec("ALTER TABLE pr_index ADD COLUMN closed_at TEXT");
}
if (!prIndexColumns.some((c) => c.name === "involves_me")) {
  db.exec("ALTER TABLE pr_index ADD COLUMN involves_me INTEGER NOT NULL DEFAULT 0");
}
if (!prIndexColumns.some((c) => c.name === "created_at")) {
  db.transaction(() => {
    db.exec("ALTER TABLE pr_index ADD COLUMN created_at TEXT");
    db.exec(BACKFILL_PR_INDEX_CREATED_AT_SQL);
  })();
}
db.exec("CREATE INDEX IF NOT EXISTS pr_index_terminal_idx ON pr_index (involves_me, state, COALESCE(merged_at, closed_at, updated_at) DESC)");
db.exec("CREATE INDEX IF NOT EXISTS pr_index_updated_idx ON pr_index (updated_at DESC)");

const webhookRegistrationColumns = db.query("PRAGMA table_info(webhook_registrations)").all() as Array<{ name: string; pk: number }>;
if (webhookRegistrationColumns.find((c) => c.name === "window_id")?.pk) {
  db.transaction(() => {
    db.exec(`
      CREATE TABLE webhook_registrations_rekey (
        repo TEXT NOT NULL,
        number INTEGER NOT NULL,
        window_id TEXT,
        last_webhook_at TEXT,
        PRIMARY KEY (repo, number)
      );
      INSERT INTO webhook_registrations_rekey (repo, number, window_id, last_webhook_at)
      SELECT repo, number, window_id, last_webhook_at
      FROM (
        SELECT repo, number, window_id, last_webhook_at,
          ROW_NUMBER() OVER (
            PARTITION BY repo, number
            ORDER BY last_webhook_at IS NULL, last_webhook_at DESC, rowid DESC
          ) AS row_number
        FROM webhook_registrations
      )
      WHERE row_number = 1;
      DROP TABLE webhook_registrations;
      ALTER TABLE webhook_registrations_rekey RENAME TO webhook_registrations;
    `);
  })();
}

// Old merge rows lack the click-time branch/method snapshot required by the current contract.
db.exec(`
  UPDATE mutations
  SET kind = 'merge', payload_json = json_set(payload_json, '$.kind', 'merge')
  WHERE kind = 'merge-squash';
  DELETE FROM mutations
  WHERE kind = 'merge' AND json_extract(payload_json, '$.baseRef') IS NULL;
`);

// Checkbox ticks moved from a single `task` to a `tasks` list so queued ticks can share one write.
db.exec(`
  UPDATE mutations
  SET payload_json = json_set(json_remove(payload_json, '$.task'), '$.tasks', json_array(json(json_extract(payload_json, '$.task'))))
  WHERE kind = 'edit-body' AND json_type(payload_json, '$.task') = 'object';
`);

// merge methods learned from GitHub or explicitly selected by the user, keyed per repo:base
db.exec(`
  CREATE TABLE IF NOT EXISTS merge_methods (
    repo TEXT NOT NULL,
    base_ref TEXT NOT NULL,
    method TEXT NOT NULL,
    learned_at TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'learned',
    PRIMARY KEY (repo, base_ref)
  );
`);
const mergeMethodColumns = db.query("PRAGMA table_info(merge_methods)").all() as Array<{ name: string }>;
if (!mergeMethodColumns.some((c) => c.name === "source")) {
  db.exec("ALTER TABLE merge_methods ADD COLUMN source TEXT NOT NULL DEFAULT 'learned'");
}
const diffColumns = db.query("PRAGMA table_info(diffs)").all() as Array<{ name: string }>;
if (!diffColumns.some((c) => c.name === "fetched_at")) {
  db.exec("ALTER TABLE diffs ADD COLUMN fetched_at TEXT NOT NULL DEFAULT ''");
}
for (const table of ["github_graphql_usage", "github_rest_usage"]) {
  const columns = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "credential")) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN credential TEXT NOT NULL DEFAULT 'user'`);
  }
  if (!columns.some((column) => column.name === "credential_kind")) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN credential_kind TEXT NOT NULL DEFAULT 'user'`);
  }
}
const githubRestUsageColumns = db.query("PRAGMA table_info(github_rest_usage)").all() as Array<{ name: string }>;
if (!githubRestUsageColumns.some((c) => c.name === "pr")) {
  db.exec("ALTER TABLE github_rest_usage ADD COLUMN pr TEXT");
}
db.exec(`
DROP INDEX IF EXISTS github_graphql_usage_window_idx;
DROP INDEX IF EXISTS github_rest_usage_window_idx;
DROP INDEX IF EXISTS github_rest_usage_pr_idx;
CREATE INDEX IF NOT EXISTS github_graphql_usage_credential_window_idx
ON github_graphql_usage (credential, reset_at, source, operation);
CREATE INDEX IF NOT EXISTS github_rest_usage_credential_window_idx
ON github_rest_usage (credential, resource, reset_at);
CREATE INDEX IF NOT EXISTS github_rest_usage_credential_pr_idx
ON github_rest_usage (credential, occurred_at) WHERE pr IS NOT NULL;
`);

const storedEpoch = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
if (storedEpoch !== SCHEMA_EPOCH) {
  db.exec("DELETE FROM diffs; DELETE FROM pr_detail_cache;");
  db.exec(`PRAGMA user_version = ${SCHEMA_EPOCH}`);
}

const fileContentColumns = db.query("PRAGMA table_info(file_contents)").all() as Array<{ name: string }>;
if (!fileContentColumns.some((column) => column.name === "fetched_at")) {
  db.exec("ALTER TABLE file_contents ADD COLUMN fetched_at TEXT NOT NULL DEFAULT ''");
}

// Retention selects rowids through small timestamp indexes, not cached payload overflow pages.
db.exec(`
CREATE INDEX IF NOT EXISTS pr_detail_cache_fetched_idx ON pr_detail_cache (fetched_at);
CREATE INDEX IF NOT EXISTS diffs_fetched_idx ON diffs (fetched_at);
CREATE INDEX IF NOT EXISTS run_jobs_fetched_idx ON run_jobs (fetched_at);
CREATE INDEX IF NOT EXISTS workflow_runs_fetched_idx ON workflow_runs (fetched_at);
CREATE INDEX IF NOT EXISTS file_contents_fetched_idx ON file_contents (fetched_at);
CREATE INDEX IF NOT EXISTS pr_webhook_activity_received_idx ON pr_webhook_activity (received_at);
`);

// Reusable-workflow runs carry an `@refs/...` suffix; this strips it.
const STATIC_WORKFLOW_PATH_SQL = "substr(workflow_path, 1, instr(workflow_path || '@refs/', '@refs/') - 1)";

// Per-run, per-commit, per-branch, recent and per-workflow Actions lookups sit on every PR refresh and Actions read.
// Without these each one walks every row the repository has ever cached (~70-200ms apiece).
db.exec(`
CREATE INDEX IF NOT EXISTS run_jobs_run_idx ON run_jobs (repo, run_id, run_attempt);
CREATE INDEX IF NOT EXISTS workflow_runs_sha_idx ON workflow_runs (repo, head_sha, run_id, run_attempt);
CREATE INDEX IF NOT EXISTS workflow_runs_branch_idx ON workflow_runs (repo, head_branch, event_at DESC, run_id DESC, run_attempt DESC);
CREATE INDEX IF NOT EXISTS workflow_runs_recent_idx ON workflow_runs (repo, event_at DESC, run_id DESC, run_attempt DESC);
CREATE INDEX IF NOT EXISTS workflow_runs_path_idx ON workflow_runs (repo, ${STATIC_WORKFLOW_PATH_SQL}, event_at DESC, run_id DESC, run_attempt DESC);
DROP INDEX IF EXISTS workflow_runs_repo_time_idx;
`);
const DAY_MS = 86_400_000;
const CACHE_RETENTION_DAYS = 30;
const RUN_JOB_RETENTION_DAYS = 7;

function retentionBatch(table: string, timestamp: string): (cutoff: string) => number {
  const stmt = db.prepare(`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${timestamp} < ? LIMIT 20)`);
  return (cutoff) => stmt.run(cutoff).changes;
}

const pruneRunJobsStmt = db.prepare<{ repo: string; run_id: number; run_attempt: number }, [string]>(
  "DELETE FROM run_jobs WHERE rowid IN (SELECT rowid FROM run_jobs WHERE fetched_at < ? LIMIT 20) RETURNING repo, run_id, run_attempt",
);
const unmarkRunJobsFetchedStmt = db.prepare(
  "UPDATE workflow_runs SET jobs_fetched_at = NULL WHERE repo = ? AND run_id = ? AND run_attempt = ?",
);
// A run whose jobs were pruned must refetch them instead of reading as a run without jobs.
const pruneRunJobsBatch = db.transaction((cutoff: string): number => {
  const pruned = pruneRunJobsStmt.all(cutoff);
  for (const job of pruned) unmarkRunJobsFetchedStmt.run(job.repo, job.run_id, job.run_attempt);
  return pruned.length;
});

// Actions jobs dominate the cache (millions of rows a month on a busy repo) and are refetched on demand,
// so they expire sooner; workflow runs stay longer because the review gate reads a PR's earlier heads.
const cacheRetention: Array<{ days: number; prune: (cutoff: string) => number }> = [
  { days: CACHE_RETENTION_DAYS, prune: retentionBatch("pr_detail_cache", "fetched_at") },
  { days: CACHE_RETENTION_DAYS, prune: retentionBatch("pr_webhook_activity", "received_at") },
  { days: CACHE_RETENTION_DAYS, prune: retentionBatch("diffs", "fetched_at") },
  { days: RUN_JOB_RETENTION_DAYS, prune: pruneRunJobsBatch },
  { days: CACHE_RETENTION_DAYS, prune: retentionBatch("workflow_runs", "fetched_at") },
  { days: CACHE_RETENTION_DAYS, prune: retentionBatch("file_contents", "fetched_at") },
];

export function pruneCacheBatch(table: number, cutoff?: string): number {
  const retention = cacheRetention[table]!;
  return retention.prune(cutoff ?? new Date(Date.now() - retention.days * DAY_MS).toISOString());
}

export function startCacheRetention(): () => void {
  let table = 0;
  let stopped = false;
  let timer: Timer;
  const sweep = () => {
    if (stopped) return;
    try {
      let delay = 100;
      if (table < cacheRetention.length && pruneCacheBatch(table) === 0) table++;
      if (table === cacheRetention.length) {
        const incremental = db.query<{ auto_vacuum: number }, []>("PRAGMA auto_vacuum").get()?.auto_vacuum === 2;
        const free = incremental && db.query<{ freelist_count: number }, []>("PRAGMA freelist_count").get()!.freelist_count > 0;
        if (free) {
          db.exec("PRAGMA incremental_vacuum(100)");
        } else {
          table = 0;
          delay = 60 * 60_000;
        }
      }
      timer = setTimeout(sweep, delay);
    } catch (error) {
      console.error("Cache retention failed:", error);
      timer = setTimeout(sweep, 60 * 60_000);
    }
    timer.unref();
  };
  timer = setTimeout(sweep, 100);
  timer.unref();
  return () => { stopped = true; clearTimeout(timer); };
}
// Every write that can change what an agent reads about a PR or run advances the revision of its scope, so an
// unchanged answer is reused and waiting listeners hear of a change. Triggers see writes from any code path;
// this process is the database's only writer.
db.exec(`
  CREATE TEMP TABLE change_revisions (scope TEXT PRIMARY KEY, revision INTEGER NOT NULL, unpublished INTEGER NOT NULL) WITHOUT ROWID;
  CREATE INDEX temp.change_revisions_unpublished_idx ON change_revisions (unpublished) WHERE unpublished = 1;
`);
for (const [table, scopes] of Object.entries({
  prs: ["'#' || number"],
  pr_detail_cache: ["'#' || number"],
  pr_webhook_activity: ["'#' || number"],
  actions_leases: ["'#' || number"],
  workflow_runs: ["'#' || pr_number", "'#' || head_sha", "'@' || run_id"],
  run_jobs: ["'#' || head_sha"],
})) {
  const advance = (row: "OLD" | "NEW") => scopes.map((scope) => {
    const value = `${row}.repo || ${scope.replace("|| ", `|| ${row}.`)}`;
    return `INSERT INTO change_revisions SELECT ${value}, 1, 1 WHERE ${value} IS NOT NULL
      ON CONFLICT (scope) DO UPDATE SET revision = revision + 1, unpublished = 1;`;
  }).join("\n");
  db.exec(`
    CREATE TEMP TRIGGER ${table}_change_insert AFTER INSERT ON main.${table} BEGIN ${advance("NEW")} END;
    CREATE TEMP TRIGGER ${table}_change_update AFTER UPDATE ON main.${table} BEGIN ${advance("OLD")} ${advance("NEW")} END;
    CREATE TEMP TRIGGER ${table}_change_delete AFTER DELETE ON main.${table} BEGIN ${advance("OLD")} END;
  `);
}
const changeRevisionStmt = db.prepare<{ revision: number }, [string]>("SELECT revision FROM change_revisions WHERE scope = ?");
const takeChangedScopesStmt = db.prepare<{ scope: string }, []>("UPDATE change_revisions SET unpublished = 0 WHERE unpublished = 1 RETURNING scope");

function changeRevision(scope: string): number {
  return changeRevisionStmt.get(scope)?.revision ?? 0;
}

// Changes whenever the PR's stored detail, or the Actions runs and jobs of `checksHead`, may have changed.
export function prAnswerRevision(repo: string, number: number, checksHead: string): string {
  return `${changeRevision(`${repo}#${number}`)}:${changeRevision(`${repo}#${checksHead}`)}`;
}

// Scopes written since the last call: `owner/repo#number`, `owner/repo#headSha` and `owner/repo@runId`.
export function takeChangedScopes(): string[] {
  return takeChangedScopesStmt.all().map((row) => row.scope);
}

// Presence expires at restart, but a completed catalog is durable evidence for its head.
db.exec("UPDATE actions_leases SET expires_at = datetime('now')");

export interface PrRow {
  repo: string;
  number: number;
  state: string;
  is_draft: number;
  title: string;
  author: string;
  base_ref: string;
  head_ref: string;
  head_sha: string;
  updated_at: string;
  additions: number;
  deletions: number;
  changed_files: number;
  commit_count: number;
  mergeable: string;
  merge_state_status: string;
  auto_merge_enabled: number;
  viewer_is_author: number;
  viewer_review_requested: number;
  viewer_review_state: string | null;
  ci_status: string;
  review_decision: string | null;
  unresolved_count: number;
  needs_me_rank: number;
  greptile_confidence: number | null;
  greptile_reviewed_sha: string | null;
  greptile_unresolved_count: number;
  detail_json: string;
  fetched_at: string;
  // JSON array of the body's GitHub media URLs, derived from detail_json on every write.
  body_media?: string | null;
  // descriptionDigest of the body, derived on every write; null when copied from an older replica source.
  body_digest?: string | null;
}

// Parsed once when a detail is stored, so serving the inbox never scans PR bodies.
function detailBody(detailJson: string): string | null {
  const detail: unknown = JSON.parse(detailJson);
  return detail && typeof detail === "object" && "body" in detail && typeof detail.body === "string" ? detail.body : null;
}

function bodyMediaJson(body: string | null): string {
  return JSON.stringify(body === null ? [] : extractGithubMedia(body, { videos: true }));
}

const bodyMediaStmt = db.prepare<{ repo: string; number: number; body_media: string }, []>(
  "SELECT repo, number, body_media FROM prs WHERE body_media IS NOT NULL AND body_media != '[]'",
);

// Description media for every stored PR that has any, keyed by prKey.
export function listBodyMedia(): Map<string, string[]> {
  return new Map(bodyMediaStmt.all().map((row) => [prKey(row), JSON.parse(row.body_media) as string[]]));
}

const prBodyMediaStmt = db.prepare<{ body_media: string | null }, [string, number]>(
  "SELECT body_media FROM prs WHERE repo = ? AND number = ?",
);

// One stored PR's description media in document order; null when the PR is not stored.
export function getBodyMedia(repo: string, number: number): string[] | null {
  const row = prBodyMediaStmt.get(repo, number);
  if (!row) return null;
  return row.body_media ? JSON.parse(row.body_media) as string[] : [];
}

const upsertStmt = db.prepare(`
INSERT INTO prs (
  repo, number, state, is_draft, title, author, base_ref, head_ref, head_sha,
  updated_at, additions, deletions, changed_files, commit_count, mergeable, merge_state_status,
  auto_merge_enabled, viewer_is_author, viewer_review_requested, viewer_review_state,
  ci_status, review_decision, unresolved_count, needs_me_rank, greptile_confidence, greptile_reviewed_sha,
  greptile_unresolved_count, detail_json, fetched_at, body_media, body_digest
) VALUES (
  $repo, $number, $state, $is_draft, $title, $author, $base_ref, $head_ref, $head_sha,
  $updated_at, $additions, $deletions, $changed_files, $commit_count, $mergeable, $merge_state_status,
  $auto_merge_enabled, $viewer_is_author, $viewer_review_requested, $viewer_review_state,
  $ci_status, $review_decision, $unresolved_count, $needs_me_rank, $greptile_confidence, $greptile_reviewed_sha,
  $greptile_unresolved_count, $detail_json, $fetched_at, $body_media, $body_digest
)
ON CONFLICT (repo, number) DO UPDATE SET
  state = excluded.state,
  is_draft = excluded.is_draft,
  title = excluded.title,
  author = excluded.author,
  base_ref = excluded.base_ref,
  head_ref = excluded.head_ref,
  head_sha = excluded.head_sha,
  updated_at = excluded.updated_at,
  additions = excluded.additions,
  deletions = excluded.deletions,
  changed_files = excluded.changed_files,
  commit_count = excluded.commit_count,
  mergeable = excluded.mergeable,
  merge_state_status = excluded.merge_state_status,
  -- auto_merge_enabled deliberately absent: insert-only, cockpit-owned, see setAutoMergeArmed
  viewer_is_author = excluded.viewer_is_author,
  viewer_review_requested = excluded.viewer_review_requested,
  viewer_review_state = excluded.viewer_review_state,
  ci_status = excluded.ci_status,
  review_decision = excluded.review_decision,
  unresolved_count = excluded.unresolved_count,
  needs_me_rank = excluded.needs_me_rank,
  greptile_confidence = excluded.greptile_confidence,
  greptile_reviewed_sha = excluded.greptile_reviewed_sha,
  greptile_unresolved_count = excluded.greptile_unresolved_count,
  detail_json = excluded.detail_json,
  fetched_at = excluded.fetched_at,
  body_media = excluded.body_media,
  body_digest = excluded.body_digest
WHERE excluded.fetched_at >= prs.fetched_at
`);

// A detail write is the authoritative local source of creation time; an index row written before it learns it here.
const learnPrIndexCreatedAtStmt = db.prepare(`
UPDATE pr_index SET created_at = ${cachedDetailCreatedAtSql("$repo", "$number")}
WHERE repo = $repo AND number = $number AND created_at IS NULL
`);

// Membership survives label removal and pruning of the live inbox.
function rememberKitchenPr(row: { repo: string; number: number; detail_json: string }): void {
  if (getSetting("cooking_section_enabled") !== "true") return;
  const labels = JSON.parse(row.detail_json)?.labels?.nodes;
  if (Array.isArray(labels) && labels.some((label) => typeof label.name === "string" && label.name.toLowerCase().trim().startsWith("kitchen:"))) {
    db.query("INSERT OR IGNORE INTO kitchen_prs (repo, number) VALUES (?, ?)").run(row.repo, row.number);
  }
}

let kitchenHistorySeeded = false;
// merge_attribution is a JSON array of the cached detail's viewer login, merger, and orderer, then
// whether the merger and orderer keys are present at all; NULL when no detail is cached.
export type KitchenHistoryRow = PrIndexRow & { merge_attribution?: string | null };
export function listKitchenHistory(limit: number, offset: number, withMergeAttribution = false): KitchenHistoryRow[] {
  // Recover pre-existing history from details already on disk; never fetch GitHub here.
  // It parses every cached detail (15 s on a large cache), so it runs once per install: from then on
  // rememberKitchenPr records each write, and turning the section off, which stops that, asks for it again.
  const recorded = getSetting("cooking_section_enabled") === "true";
  if (!kitchenHistorySeeded && !(recorded && getSetting("kitchen_history_seeded") === "true")) {
    db.exec(`INSERT OR IGNORE INTO kitchen_prs (repo, number)
    SELECT repo, number FROM prs WHERE EXISTS (
      SELECT 1 FROM json_each(detail_json, '$.labels.nodes') WHERE lower(trim(json_extract(value, '$.name'))) LIKE 'kitchen:%'
    ) UNION SELECT repo, number FROM pr_detail_cache WHERE EXISTS (
      SELECT 1 FROM json_each(detail_json, '$.labels.nodes') WHERE lower(trim(json_extract(value, '$.name'))) LIKE 'kitchen:%'
    )`);
    if (recorded) setSetting("kitchen_history_seeded", "true");
  }
  kitchenHistorySeeded = true;
  const rows = db.query<KitchenHistoryRow, [number, number]>(`SELECT p.* FROM pr_index p
    JOIN kitchen_prs k ON k.repo = p.repo AND k.number = p.number
    WHERE p.state = 'MERGED' AND p.involves_me = 1
    ORDER BY COALESCE(p.merged_at, p.closed_at, p.updated_at) DESC, p.repo, p.number DESC
    LIMIT ? OFFSET ?`).all(limit, offset);
  return withMergeAttribution ? rows.map((row) => ({ ...row, merge_attribution: mergeAttribution(row.repo, row.number) })) : rows;
}

const mergeAttributions = new Map<string, { revision: number; attribution: string | null }>();

// Reading it parses the PR's whole detail, and the inbox asks for a hundred merged PRs on every change.
function mergeAttribution(repo: string, number: number): string | null {
  const key = prKey({ repo, number });
  const revision = changeRevision(`${repo}#${number}`);
  const known = mergeAttributions.get(key);
  if (known?.revision === revision) return known.attribution;
  const fields = `json_array(json_extract(detail_json, '$.viewerLogin'), json_extract(detail_json, '$.mergedBy'),
    json_extract(detail_json, '$.orderedBy'), json_type(detail_json, '$.mergedBy') IS NOT NULL, json_type(detail_json, '$.orderedBy') IS NOT NULL)`;
  const attribution = db.query<{ attribution: string | null }, [string, number]>(`SELECT COALESCE(
    (SELECT ${fields} FROM prs WHERE repo = ?1 AND number = ?2),
    (SELECT ${fields} FROM pr_detail_cache WHERE repo = ?1 AND number = ?2)
  ) AS attribution`).get(repo, number)!.attribution;
  mergeAttributions.set(key, { revision, attribution });
  return attribution;
}

export function upsertPr(row: PrRow): void {
  rememberKitchenPr(row);
  const body = detailBody(row.detail_json);
  upsertStmt.run({
    $repo: row.repo,
    $number: row.number,
    $state: row.state,
    $is_draft: row.is_draft,
    $title: row.title,
    $author: row.author,
    $base_ref: row.base_ref,
    $head_ref: row.head_ref,
    $head_sha: row.head_sha,
    $updated_at: row.updated_at,
    $additions: row.additions,
    $deletions: row.deletions,
    $changed_files: row.changed_files,
    $commit_count: row.commit_count,
    $mergeable: row.mergeable,
    $merge_state_status: row.merge_state_status,
    $auto_merge_enabled: row.auto_merge_enabled,
    $viewer_is_author: row.viewer_is_author,
    $viewer_review_requested: row.viewer_review_requested,
    $viewer_review_state: row.viewer_review_state,
    $ci_status: row.ci_status,
    $review_decision: row.review_decision,
    $unresolved_count: row.unresolved_count,
    $needs_me_rank: row.needs_me_rank,
    $greptile_confidence: row.greptile_confidence,
    $greptile_reviewed_sha: row.greptile_reviewed_sha,
    $greptile_unresolved_count: row.greptile_unresolved_count,
    $detail_json: row.detail_json,
    $fetched_at: row.fetched_at,
    $body_media: bodyMediaJson(body),
    $body_digest: body === null ? null : descriptionDigest(body),
  });
  learnPrIndexCreatedAtStmt.run({ $repo: row.repo, $number: row.number });
}

const getPrStmt = db.prepare<PrRow, [string, number]>(
  "SELECT * FROM prs WHERE repo = ? AND number = ?",
);

export function getPr(repo: string, number: number): PrRow | null {
  return getPrStmt.get(repo, number) ?? null;
}

const prIsOpenStmt = db.prepare<{ open: number }, [string, number, string, number]>(`
SELECT EXISTS (SELECT 1 FROM prs WHERE repo = ? AND number = ? AND state IN ('OPEN', 'draft'))
  OR EXISTS (SELECT 1 FROM pr_index WHERE repo = ? AND number = ? AND state = 'OPEN') AS open
`);

export function prIsOpen(repo: string, number: number): boolean {
  return prIsOpenStmt.get(repo, number, repo, number)?.open === 1;
}

const getPrByBranchStmt = db.prepare<PrRow, [string, string]>(
  "SELECT * FROM prs WHERE repo = ? AND head_ref = ? ORDER BY updated_at DESC LIMIT 1",
);

export function getPrByBranch(repo: string, branch: string): PrRow | null {
  return getPrByBranchStmt.get(repo, branch) ?? null;
}

const setAutoMergeArmedStmt = db.prepare("UPDATE prs SET auto_merge_enabled = ? WHERE repo = ? AND number = ?");

export interface RepoUserRow {
  repo: string;
  login: string;
  user_id: string;
  avatar_url: string;
  fetched_at: string;
}

const listRepoUsersStmt = db.prepare<RepoUserRow, [string]>("SELECT * FROM repo_users WHERE repo = ? ORDER BY login ASC");

export function getRepoUsers(repo: string): RepoUserRow[] {
  return listRepoUsersStmt.all(repo);
}

const insertRepoUserStmt = db.prepare(`
INSERT INTO repo_users (repo, login, user_id, avatar_url, fetched_at) VALUES ($repo, $login, $user_id, $avatar_url, $fetched_at)
ON CONFLICT (repo, login) DO UPDATE SET user_id = excluded.user_id, avatar_url = excluded.avatar_url, fetched_at = excluded.fetched_at
`);
const deleteRepoUsersStmt = db.prepare("DELETE FROM repo_users WHERE repo = ?");

// full replace per refresh - GitHub's assignableUsers list is the current truth, stale logins should drop off
const setRepoUsersTxn = db.transaction((repo: string, users: Array<{ login: string; id: string; avatarUrl: string }>, fetchedAt: string) => {
  deleteRepoUsersStmt.run(repo);
  for (const u of users) {
    insertRepoUserStmt.run({ $repo: repo, $login: u.login, $user_id: u.id, $avatar_url: u.avatarUrl, $fetched_at: fetchedAt });
  }
});

export function setRepoUsers(repo: string, users: Array<{ login: string; id: string; avatarUrl: string }>, fetchedAt: string): void {
  setRepoUsersTxn(repo, users, fetchedAt);
}

const repoUserIdStmt = db.prepare<{ user_id: string }, [string, string]>("SELECT user_id FROM repo_users WHERE repo = ? AND login = ?");

export function repoUserId(repo: string, login: string): string | null {
  return repoUserIdStmt.get(repo, login)?.user_id ?? null;
}

export interface WebhookRegistrationRow {
  window_id: string | null;
  repo: string;
  number: number;
  last_webhook_at: string | null;
}

export interface WebhookRegistrationKey {
  repo: string;
  number: number;
}

const listWebhookRegistrationsStmt = db.prepare<WebhookRegistrationRow, []>("SELECT * FROM webhook_registrations");

export function listWebhookRegistrations(): WebhookRegistrationRow[] {
  return listWebhookRegistrationsStmt.all();
}

const registrationsBoundToWindowStmt = db.prepare<WebhookRegistrationKey, { $window_id: string; $repo: string; $number: number }>(
  "SELECT repo, number FROM webhook_registrations WHERE window_id = $window_id AND NOT (repo = $repo AND number = $number)",
);
const clearOtherWebhookRegistrationsForWindowStmt = db.prepare(
  "UPDATE webhook_registrations SET window_id = NULL WHERE window_id = $window_id AND NOT (repo = $repo AND number = $number)",
);
const upsertWebhookRegistrationStmt = db.prepare(`
INSERT INTO webhook_registrations (repo, number, window_id, last_webhook_at) VALUES ($repo, $number, $window_id, NULL)
ON CONFLICT (repo, number) DO UPDATE SET
  window_id = COALESCE(excluded.window_id, webhook_registrations.window_id),
  last_webhook_at = NULL
`);
const setWebhookRegistrationTxn = db.transaction((repo: string, number: number, windowId: string | null): WebhookRegistrationKey[] => {
  const rebound = windowId
    ? registrationsBoundToWindowStmt.all({ $window_id: windowId, $repo: repo, $number: number })
    : [];
  if (windowId) clearOtherWebhookRegistrationsForWindowStmt.run({ $window_id: windowId, $repo: repo, $number: number });
  upsertWebhookRegistrationStmt.run({ $repo: repo, $number: number, $window_id: windowId });
  return rebound;
});

export function setWebhookRegistration(repo: string, number: number, windowId?: string): WebhookRegistrationKey[] {
  return setWebhookRegistrationTxn(repo, number, windowId ?? null);
}

const deleteWebhookRegistrationsForWindowStmt = db.prepare("DELETE FROM webhook_registrations WHERE window_id = ?");

export function deleteWebhookRegistrationsForWindow(windowId: string): boolean {
  return deleteWebhookRegistrationsForWindowStmt.run(windowId).changes > 0;
}

const deleteWebhookRegistrationStmt = db.prepare("DELETE FROM webhook_registrations WHERE repo = ? AND number = ?");

export function deleteWebhookRegistration(repo: string, number: number): boolean {
  return deleteWebhookRegistrationStmt.run(repo, number).changes > 0;
}

export function deleteWebhookRegistrationsForPr(repo: string, number: number): void {
  deleteWebhookRegistrationStmt.run(repo, number);
}

const touchWebhookRegistrationsStmt = db.prepare(
  "UPDATE webhook_registrations SET last_webhook_at = $last_webhook_at WHERE repo = $repo AND number = $number",
);

export function touchWebhookRegistrations(repo: string, number: number, at: string): void {
  touchWebhookRegistrationsStmt.run({ $repo: repo, $number: number, $last_webhook_at: at });
}

const recordPrWebhookActivityStmt = db.prepare(`
INSERT INTO pr_webhook_activity (repo, number, received_at, checks_at, review_at, all_at)
VALUES ($repo, $number, $received_at, $checks_at, $review_at, $all_at)
ON CONFLICT (repo, number) DO UPDATE SET received_at = excluded.received_at,
  checks_at = COALESCE(excluded.checks_at, checks_at),
  review_at = COALESCE(excluded.review_at, review_at),
  all_at = COALESCE(excluded.all_at, all_at)
`);

export function recordPrWebhookActivity(repo: string, number: number, receivedAt: string, scope: PrDetailScope = "all"): void {
  recordPrWebhookActivityStmt.run({
    $repo: repo,
    $number: number,
    $received_at: receivedAt,
    $checks_at: scope === "checks" ? receivedAt : null,
    $review_at: scope === "review" ? receivedAt : null,
    $all_at: scope === "all" ? receivedAt : null,
  });
}

const openPrNumbersForBranchStmt = db.prepare<{ number: number }, [string, string, string]>(
  "SELECT number FROM prs WHERE repo = ? AND state NOT IN ('MERGED', 'CLOSED') AND (base_ref = ? OR head_ref = ?)",
);

export function openPrNumbersForBranch(repo: string, branch: string): number[] {
  return openPrNumbersForBranchStmt.all(repo, branch, branch).map((row) => row.number);
}

export function openPrForAction(repo: string, headSha: string, headRef: string): PrRow | null {
  return db.prepare<PrRow, [string, string, string, string, string]>(`
    SELECT * FROM prs
    WHERE repo = ? AND state NOT IN ('MERGED', 'CLOSED')
      AND (head_sha = ? OR (head_sha != ? AND head_ref = ?))
    ORDER BY head_sha = ? DESC, updated_at DESC
    LIMIT 1
  `).get(repo, headSha, headSha, headRef, headSha) ?? null;
}

const lastWebhookAtForPrStmt = db.prepare<{ received_at: string }, [string, number]>(
  "SELECT received_at FROM pr_webhook_activity WHERE repo = ? AND number = ?",
);

export function lastWebhookAtForPr(repo: string, number: number): string | null {
  return lastWebhookAtForPrStmt.get(repo, number)?.received_at ?? null;
}

const webhookActivityStmt = db.prepare<Record<"checks_at" | "review_at" | "all_at", string | null>, [string, number]>(
  "SELECT checks_at, review_at, all_at FROM pr_webhook_activity WHERE repo = ? AND number = ?",
);

// The part of the PR that events after `since` changed.
export function webhookScopeSince(repo: string, number: number, since: string): PrDetailScope {
  const activity = webhookActivityStmt.get(repo, number);
  const sinceMs = Date.parse(since);
  const newer = (at: string | null | undefined) => !!at && Date.parse(at) > sinceMs;
  const checks = newer(activity?.checks_at);
  const review = newer(activity?.review_at);
  if (newer(activity?.all_at) || checks === review) return "all";
  return checks ? "checks" : "review";
}


// cockpit no longer calls GitHub's own auto-merge mutation, so this is the sole source of truth for "armed"
export function setAutoMergeArmed(repo: string, number: number, armed: boolean): void {
  setAutoMergeArmedStmt.run(armed ? 1 : 0, repo, number);
}

const countPrsStmt = db.prepare<{ count: number }, []>("SELECT COUNT(*) AS count FROM prs");

export function countPrs(): number {
  return countPrsStmt.get()!.count;
}

const listPrsStmt = db.prepare<PrRow, []>(
  "SELECT * FROM prs ORDER BY needs_me_rank ASC, updated_at DESC",
);

export function listPrs(): PrRow[] {
  return listPrsStmt.all();
}

// UTF-8 bytes as stored: a 30 MB diff skips the string decode here and the re-encode in the response
const getDiffStmt = db.prepare<{ patch: Uint8Array }, [string]>(
  "SELECT CAST(patch AS BLOB) AS patch FROM diffs WHERE head_sha = ?",
);

export function getDiff(headSha: string): Uint8Array | null {
  return getDiffStmt.get(headSha)?.patch ?? null;
}

const insertDiffStmt = db.prepare(
  "INSERT OR IGNORE INTO diffs (head_sha, patch, fetched_at) VALUES (?, ?, datetime('now'))",
);

export function saveDiff(headSha: string, patch: string): void {
  insertDiffStmt.run(headSha, patch);
}

const getFileContentsStmt = db.prepare<{ content: string }, [string, string]>(
  "SELECT content FROM file_contents WHERE sha = ? AND path = ?",
);

export function getFileContents(sha: string, path: string): string | null {
  return getFileContentsStmt.get(sha, path)?.content ?? null;
}

const saveFileContentsStmt = db.prepare(
  "INSERT OR IGNORE INTO file_contents (sha, path, content, fetched_at) VALUES (?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))",
);

export function saveFileContents(sha: string, path: string, content: string): void {
  saveFileContentsStmt.run(sha, path, content);
}

export interface WorkflowRunRow {
  repo: string;
  run_id: number;
  run_attempt: number;
  pr_number: number | null;
  head_sha: string;
  head_branch: string;
  workflow_name: string;
  workflow_path: string;
  display_title: string;
  event: string;
  actor_login: string | null;
  status: string;
  conclusion: string | null;
  event_at: string;
  created_at: string | null;
  updated_at: string | null;
  run_started_at: string | null;
  run_number: number;
  html_url: string | null;
  jobs_fetched_at: string | null;
  reconciled_at: string | null;
  fetched_at: string;
}

export interface ActionWorkflowRow {
  repo: string;
  workflow_id: number;
  name: string;
  path: string;
  state: string;
  fetched_at: string;
}

export interface RunJobRow {
  repo: string;
  job_id: number;
  run_id: number;
  run_attempt: number;
  head_sha: string;
  head_branch: string;
  workflow_name: string;
  name: string;
  status: string;
  conclusion: string | null;
  started_at: string | null;
  completed_at: string | null;
  html_url: string | null;
  runner_name: string | null;
  runner_group_name: string | null;
  labels_json: string;
  failed_step: string | null;
  steps_json: string;
  log_bytes: number | null;
  log_truncated: number;
  log_error: string | null;
  log_format_version: number;
  fetched_at: string;
}

const runStateRank = (status: string): number =>
  status === "completed" ? 2 : status === "in_progress" ? 1 : 0;
const jobStateRank = (status: string): number =>
  status === "completed" ? 2 : status === "in_progress" ? 1 : 0;

const getWorkflowRunStmt = db.prepare<WorkflowRunRow, [string, number, number]>(
  "SELECT * FROM workflow_runs WHERE repo = ? AND run_id = ? AND run_attempt = ?",
);
const upsertWorkflowRunStmt = db.prepare(`
  INSERT INTO workflow_runs (
    repo, run_id, run_attempt, pr_number, head_sha, head_branch, workflow_name, workflow_path,
    display_title, event, actor_login, status, conclusion, event_at, created_at, updated_at,
    run_started_at, run_number, html_url, fetched_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
  ON CONFLICT (repo, run_id, run_attempt) DO UPDATE SET
    pr_number = COALESCE(workflow_runs.pr_number, excluded.pr_number),
    head_sha = excluded.head_sha, head_branch = excluded.head_branch,
    workflow_name = excluded.workflow_name, workflow_path = excluded.workflow_path,
    display_title = excluded.display_title, event = excluded.event, actor_login = excluded.actor_login,
    status = excluded.status, conclusion = excluded.conclusion, event_at = excluded.event_at,
    created_at = excluded.created_at, updated_at = excluded.updated_at,
    run_started_at = excluded.run_started_at, run_number = excluded.run_number,
    html_url = excluded.html_url, fetched_at = datetime('now')
`);

type WorkflowRunInput =
  Omit<
    WorkflowRunRow,
    | "display_title"
    | "event"
    | "actor_login"
    | "created_at"
    | "updated_at"
    | "run_started_at"
    | "run_number"
    | "jobs_fetched_at"
    | "reconciled_at"
    | "fetched_at"
  >
  & Partial<Pick<
    WorkflowRunRow,
    "display_title" | "event" | "actor_login" | "created_at" | "updated_at" | "run_started_at" | "run_number"
  >>;

export function upsertWorkflowRun(run: WorkflowRunInput): boolean {
  const latest = db.prepare<{ attempt: number | null }, [string, number]>(
    "SELECT MAX(run_attempt) AS attempt FROM workflow_runs WHERE repo = ? AND run_id = ?",
  ).get(run.repo, run.run_id)?.attempt;
  if (latest !== null && latest !== undefined && run.run_attempt < latest) return false;
  const current = getWorkflowRunStmt.get(run.repo, run.run_id, run.run_attempt);
  if (current) {
    const incomingRank = runStateRank(run.status);
    const currentRank = runStateRank(current.status);
    const newer = Date.parse(run.event_at) > Date.parse(current.event_at);
    if (incomingRank < currentRank && !(isGitLab(run.repo) && newer)) return false;
    if (incomingRank === currentRank && Date.parse(run.event_at) < Date.parse(current.event_at)) return false;
    if (newer && isGitLab(run.repo)) {
      db.prepare("UPDATE workflow_runs SET jobs_fetched_at = NULL, reconciled_at = NULL WHERE repo = ? AND run_id = ?").run(run.repo, run.run_id);
    }
  }
  upsertWorkflowRunStmt.run(
    run.repo, run.run_id, run.run_attempt, run.pr_number, run.head_sha, run.head_branch,
    run.workflow_name, run.workflow_path, run.display_title ?? run.workflow_name, run.event ?? "",
    run.actor_login ?? null, run.status, run.conclusion, run.event_at, run.created_at ?? null,
    run.updated_at ?? run.event_at, run.run_started_at ?? null, run.run_number ?? 0, run.html_url,
  );
  return true;
}

export function workflowRunAttempt(repo: string, runId: number, attempt: number): WorkflowRunRow | null {
  return getWorkflowRunStmt.get(repo, runId, attempt) ?? null;
}

export function latestWorkflowRunAttempt(repo: string, runId: number): WorkflowRunRow | null {
  return db.prepare<WorkflowRunRow, [string, number]>(
    "SELECT * FROM workflow_runs WHERE repo = ? AND run_id = ? ORDER BY run_attempt DESC LIMIT 1",
  ).get(repo, runId) ?? null;
}

export function latestRunJobAttempt(repo: string, runId: number): number | null {
  return db.prepare<{ attempt: number | null }, [string, number]>(
    "SELECT MAX(run_attempt) AS attempt FROM run_jobs WHERE repo = ? AND run_id = ?",
  ).get(repo, runId)?.attempt ?? null;
}

export function queueWorkflowRunRerun(repo: string, runId: number, status: "queued" | "in_progress" = "queued"): WorkflowRunRow | null {
  const current = latestWorkflowRunAttempt(repo, runId);
  if (!current) return null;
  const now = new Date().toISOString();
  upsertWorkflowRun({
    repo,
    run_id: runId,
    run_attempt: current.run_attempt + 1,
    pr_number: current.pr_number,
    head_sha: current.head_sha,
    head_branch: current.head_branch,
    workflow_name: current.workflow_name,
    workflow_path: current.workflow_path,
    display_title: current.display_title,
    event: current.event,
    actor_login: current.actor_login,
    status,
    conclusion: null,
    event_at: now,
    created_at: current.created_at,
    updated_at: now,
    run_started_at: null,
    run_number: current.run_number,
    html_url: current.html_url,
  });
  return latestWorkflowRunAttempt(repo, runId);
}

const getRunJobStmt = db.prepare<RunJobRow, [string, number]>(
  `SELECT repo, job_id, run_id, run_attempt, head_sha, head_branch, workflow_name, name,
    status, conclusion, started_at, completed_at, html_url, runner_name, runner_group_name,
    labels_json, failed_step, steps_json, log_bytes, log_truncated, log_error, log_format_version, fetched_at
   FROM run_jobs WHERE repo = ? AND job_id = ?`,
);
const upsertRunJobStmt = db.prepare(`
  INSERT INTO run_jobs (
    repo, job_id, run_id, run_attempt, head_sha, head_branch, workflow_name, name,
    status, conclusion, started_at, completed_at, html_url, runner_name, runner_group_name,
    labels_json, failed_step, steps_json, fetched_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
  ON CONFLICT (repo, job_id) DO UPDATE SET
    run_id = excluded.run_id, run_attempt = excluded.run_attempt, head_sha = excluded.head_sha,
    head_branch = excluded.head_branch, workflow_name = excluded.workflow_name, name = excluded.name,
    status = excluded.status, conclusion = excluded.conclusion, started_at = excluded.started_at,
    completed_at = excluded.completed_at, html_url = excluded.html_url, runner_name = excluded.runner_name,
    runner_group_name = excluded.runner_group_name, labels_json = excluded.labels_json,
    failed_step = excluded.failed_step, steps_json = excluded.steps_json, fetched_at = datetime('now')
`);

export function upsertRunJob(
  job: Omit<RunJobRow, "steps_json" | "log_bytes" | "log_truncated" | "log_error" | "log_format_version" | "fetched_at"> & { steps_json?: string },
): boolean {
  const latest = db.prepare<{ attempt: number | null }, [string, number]>(
    "SELECT MAX(run_attempt) AS attempt FROM workflow_runs WHERE repo = ? AND run_id = ?",
  ).get(job.repo, job.run_id)?.attempt;
  if (latest !== null && latest !== undefined && job.run_attempt < latest) return false;
  const current = getRunJobStmt.get(job.repo, job.job_id);
  if (current && job.run_attempt < current.run_attempt) return false;
  if (current && job.run_attempt === current.run_attempt) {
    const incomingRank = jobStateRank(job.status);
    const currentRank = jobStateRank(current.status);
    if (incomingRank < currentRank) return false;
    const incomingAt = job.completed_at ?? job.started_at;
    const currentAt = current.completed_at ?? current.started_at;
    if (incomingRank === currentRank && incomingAt !== null && currentAt !== null && Date.parse(incomingAt) < Date.parse(currentAt)) return false;
  }
  upsertRunJobStmt.run(
    job.repo, job.job_id, job.run_id, job.run_attempt, job.head_sha, job.head_branch,
    job.workflow_name, job.name, job.status, job.conclusion, job.started_at, job.completed_at,
    job.html_url, job.runner_name, job.runner_group_name, job.labels_json, job.failed_step, job.steps_json ?? "[]",
  );
  return true;
}

const listRunJobsStmt = db.prepare<RunJobRow, [string, string]>(
  `SELECT j.repo, j.job_id, j.run_id, j.run_attempt, j.head_sha, j.head_branch,
    j.workflow_name, j.name, j.status, j.conclusion, j.started_at, j.completed_at,
    j.html_url, j.runner_name, j.runner_group_name, j.labels_json, j.failed_step, j.steps_json,
    j.log_bytes, j.log_truncated, j.log_error, j.log_format_version, j.fetched_at
   FROM run_jobs j
   WHERE j.repo = ? AND j.head_sha = ?
     AND NOT EXISTS (
       SELECT 1 FROM run_jobs newer
       WHERE newer.repo = j.repo AND newer.run_id = j.run_id
         AND newer.head_sha = j.head_sha AND newer.run_attempt > j.run_attempt
     )
     AND NOT EXISTS (
       SELECT 1 FROM workflow_runs newer
       WHERE newer.repo = j.repo AND newer.run_id = j.run_id AND newer.run_attempt > j.run_attempt
     )
   ORDER BY j.completed_at DESC, j.job_id DESC`,
);

export function listRunJobs(repo: string, headSha: string): RunJobRow[] {
  return listRunJobsStmt.all(repo, headSha);
}

const getRunJobLogStmt = db.prepare<{ log_gz: Uint8Array | null }, [string, number]>(
  "SELECT log_gz FROM run_jobs WHERE repo = ? AND job_id = ?",
);

export function getRunJobLog(repo: string, jobId: number): Uint8Array | null {
  return getRunJobLogStmt.get(repo, jobId)?.log_gz ?? null;
}

const saveRunJobLogStmt = db.prepare(
  `UPDATE run_jobs SET log_gz = ?, log_bytes = ?, log_truncated = 0, log_error = NULL,
    log_format_version = ${RUN_JOB_LOG_FORMAT_VERSION}
   WHERE repo = ? AND job_id = ? AND run_id = ? AND run_attempt = ? AND head_sha = ?`,
);

export function saveRunJobLog(
  repo: string, jobId: number, runId: number, runAttempt: number, headSha: string,
  gz: Uint8Array, bytes: number,
): boolean {
  return saveRunJobLogStmt.run(gz, bytes, repo, jobId, runId, runAttempt, headSha).changes > 0;
}

const saveRunJobLogErrorStmt = db.prepare(
  "UPDATE run_jobs SET log_error = ? WHERE repo = ? AND job_id = ? AND run_attempt = ?",
);

export function saveRunJobLogError(repo: string, jobId: number, runAttempt: number, error: string): void {
  saveRunJobLogErrorStmt.run(error, repo, jobId, runAttempt);
}

export function markWorkflowRunJobsFetched(repo: string, runId: number, runAttempt: number, currentJobs?: number[]): void {
  // GitLab retries replace jobs in the same pipeline. Only prune after every page has arrived.
  if (currentJobs) db.prepare("DELETE FROM run_jobs WHERE repo = ? AND run_id = ? AND run_attempt = ? AND job_id NOT IN (SELECT value FROM json_each(?))")
    .run(repo, runId, runAttempt, JSON.stringify(currentJobs));
  db.prepare("UPDATE workflow_runs SET jobs_fetched_at = datetime('now') WHERE repo = ? AND run_id = ? AND run_attempt = ?")
    .run(repo, runId, runAttempt);
}

export function markWorkflowRunReconciled(repo: string, runId: number, runAttempt: number): void {
  db.prepare("UPDATE workflow_runs SET reconciled_at = datetime('now') WHERE repo = ? AND run_id = ? AND run_attempt = ?")
    .run(repo, runId, runAttempt);
}

export function workflowRunsForLease(repo: string, number: number, headSha: string): WorkflowRunRow[] {
  return db.query<WorkflowRunRow, [string, number, string]>(
    "SELECT * FROM workflow_runs WHERE repo = ? AND pr_number = ? AND head_sha = ? ORDER BY run_id, run_attempt",
  ).all(repo, number, headSha);
}
export function workflowRunsForCommit(repo: string, headSha: string): WorkflowRunRow[] {
  return db.query<WorkflowRunRow, [string, string]>(
    "SELECT * FROM workflow_runs WHERE repo = ? AND head_sha = ? ORDER BY run_id, run_attempt",
  ).all(repo, headSha);
}

export function workflowRunsForPrBranch(repo: string, number: number, headBranch: string): WorkflowRunRow[] {
  return db.query<WorkflowRunRow, [string, string, number]>(`
    SELECT * FROM workflow_runs
    WHERE repo = ? AND head_branch = ? AND (pr_number IS NULL OR pr_number = ?)
      AND fetched_at >= datetime('now', '-72 hours')
    ORDER BY event_at DESC, run_id DESC, run_attempt DESC
  `).all(repo, headBranch, number);
}

// A PR branch's retained runs (30-day sweep) of one workflow created since the PR opened.
// The review gate counts a success on any earlier head, which can predate the 72-hour
// Actions window above; a run older than the PR cannot belong to it. event_at, which
// GitHub sets at or after creation, bounds the branch-index range scan.
export function workflowRunsForPrBranchSince(
  repo: string,
  number: number,
  headBranch: string,
  workflowPath: string,
  since: string,
): WorkflowRunRow[] {
  return db.query<WorkflowRunRow, [string, string, number, string, string, string]>(`
    SELECT * FROM workflow_runs
    WHERE repo = ? AND head_branch = ? AND (pr_number IS NULL OR pr_number = ?)
      AND workflow_path = ? AND event_at >= ? AND COALESCE(created_at, event_at) >= ?
    ORDER BY event_at DESC, run_id DESC, run_attempt DESC
  `).all(repo, headBranch, number, workflowPath, since, since);
}

const claimWorkflowRunForPrTxn = db.transaction((
  repo: string,
  runId: number,
  number: number,
  headBranch: string,
): boolean => {
  const attempts = db.query<{ pr_number: number | null; head_branch: string }, [string, number]>(
    "SELECT pr_number, head_branch FROM workflow_runs WHERE repo = ? AND run_id = ?",
  ).all(repo, runId);
  if (attempts.some((attempt) =>
    !attempt.head_branch
    || attempt.head_branch !== headBranch
    || (attempt.pr_number !== null && attempt.pr_number !== number)
  )) {
    return false;
  }
  db.prepare("UPDATE workflow_runs SET pr_number = ? WHERE repo = ? AND run_id = ? AND pr_number IS NULL")
    .run(number, repo, runId);
  return true;
});

export function claimWorkflowRunForPr(
  repo: string,
  runId: number,
  number: number,
  headBranch: string,
): boolean {
  return claimWorkflowRunForPrTxn(repo, runId, number, headBranch);
}

const RECENT_RUN_ORDER = "event_at DESC, run_id DESC, run_attempt DESC";
const recentRepoRunsStmt = db.prepare<WorkflowRunRow, [string, number]>(
  `SELECT * FROM workflow_runs WHERE repo = ? ORDER BY ${RECENT_RUN_ORDER} LIMIT ?`,
);
const recentPathRunsStmt = db.prepare<WorkflowRunRow, [string, string, number]>(
  `SELECT * FROM workflow_runs WHERE repo = ? AND ${STATIC_WORKFLOW_PATH_SQL} = ? ORDER BY ${RECENT_RUN_ORDER} LIMIT ?`,
);
const pathHasRunsStmt = db.prepare<{ found: number }, [string, string]>(
  `SELECT 1 AS found FROM workflow_runs WHERE repo = ? AND ${STATIC_WORKFLOW_PATH_SQL} = ? LIMIT 1`,
);

function newestRunFirst(left: WorkflowRunRow, right: WorkflowRunRow): number {
  if (left.event_at !== right.event_at) return left.event_at < right.event_at ? 1 : -1;
  return right.run_id - left.run_id || right.run_attempt - left.run_attempt;
}

// `repo IN (...)` cannot read an index in order, so SQLite sorted every cached run of every
// listed repo. Each repo (and path) reads only its newest rows from its own index range.
export function listWorkflowRuns(repos: string[], limit = 200): WorkflowRunRow[] {
  const runs = repos.flatMap((repo) => recentRepoRunsStmt.all(repo, limit));
  return runs.sort(newestRunFirst).slice(0, limit);
}

export function listWorkflowRunsForPaths(repos: string[], paths: string[], limit = 200): WorkflowRunRow[] {
  const runs = repos.flatMap((repo) => paths.flatMap((path) => recentPathRunsStmt.all(repo, path, limit)));
  return runs.sort(newestRunFirst).slice(0, limit);
}

export function listWorkflowRunsMatching(
  { repo, branch, workflows }: { repo: string; branch: string; workflows: string[] },
  limit = 200,
): WorkflowRunRow[] {
  const lowered = workflows.map((workflow) => workflow.toLowerCase());
  const marks = lowered.map(() => "?").join(", ");
  const clauses = [
    "repo = ?",
    ...(branch ? ["head_branch = ?"] : []),
    ...(marks ? [`(lower(workflow_name) IN (${marks}) OR lower(${STATIC_WORKFLOW_PATH_SQL}) IN (${marks}))`] : []),
  ];
  return db.query<WorkflowRunRow, Array<string | number>>(
    `SELECT * FROM workflow_runs WHERE ${clauses.join(" AND ")} ORDER BY ${RECENT_RUN_ORDER} LIMIT ?`,
  ).all(repo, ...(branch ? [branch] : []), ...lowered, ...lowered, limit);
}

export function hasWorkflowRunsForPath(repo: string, path: string): boolean {
  return pathHasRunsStmt.get(repo, path) !== null;
}

const deleteActionWorkflowsStmt = db.prepare("DELETE FROM action_workflows WHERE repo = ?");
const insertActionWorkflowStmt = db.prepare(
  "INSERT INTO action_workflows (repo, workflow_id, name, path, state, fetched_at) VALUES (?, ?, ?, ?, ?, ?)",
);
const replaceActionWorkflowsTxn = db.transaction((
  repo: string,
  workflows: Array<{ id: number; name: string; path: string; state: string }>,
  fetchedAt: string,
) => {
  deleteActionWorkflowsStmt.run(repo);
  for (const workflow of workflows) {
    insertActionWorkflowStmt.run(repo, workflow.id, workflow.name, workflow.path, workflow.state, fetchedAt);
  }
});

export function replaceActionWorkflows(
  repo: string,
  workflows: Array<{ id: number; name: string; path: string; state: string }>,
): void {
  replaceActionWorkflowsTxn(repo, workflows, new Date().toISOString());
}

export function listActionWorkflows(repos: string[]): ActionWorkflowRow[] {
  if (repos.length === 0) return [];
  const placeholders = repos.map(() => "?").join(", ");
  return db.query<ActionWorkflowRow, string[]>(
    `SELECT * FROM action_workflows WHERE repo IN (${placeholders}) ORDER BY name COLLATE NOCASE, path`,
  ).all(...repos);
}

// The rule builder offers each repository's workflow catalog: run names can carry a per-run
// `run-name`, while the catalog holds the stable names deploy workflows report.
export function listWorkflowNames(): Array<{ repo: string; name: string }> {
  return db.query<{ repo: string; name: string }, []>(
    "SELECT DISTINCT repo, name FROM action_workflows ORDER BY repo, name COLLATE NOCASE",
  ).all();
}

export function listRunJobsForRun(repo: string, runId: number, runAttempt: number): RunJobRow[] {
  return db.query<RunJobRow, [string, number, number]>(
    `SELECT repo, job_id, run_id, run_attempt, head_sha, head_branch, workflow_name, name,
      status, conclusion, started_at, completed_at, html_url, runner_name, runner_group_name,
      labels_json, failed_step, steps_json, log_bytes, log_truncated, log_error, log_format_version, fetched_at
     FROM run_jobs
     WHERE repo = ? AND run_id = ? AND run_attempt = ?
     ORDER BY COALESCE(started_at, completed_at), job_id`,
  ).all(repo, runId, runAttempt);
}

export function listRunJobsForPrBranch(repo: string, number: number, headBranch: string): RunJobRow[] {
  return db.query<RunJobRow, [string, string, number]>(`
    SELECT j.repo, j.job_id, j.run_id, j.run_attempt, j.head_sha, j.head_branch,
      j.workflow_name, j.name, j.status, j.conclusion, j.started_at, j.completed_at,
      j.html_url, j.runner_name, j.runner_group_name, j.labels_json, j.failed_step, j.steps_json,
      j.log_bytes, j.log_truncated, j.log_error, j.log_format_version, j.fetched_at
    FROM workflow_runs r
    -- CROSS JOIN pins the branch's few runs as the outer loop; otherwise SQLite scans every job in the repo.
    CROSS JOIN run_jobs j
      ON r.repo = j.repo AND r.run_id = j.run_id AND r.run_attempt = j.run_attempt
    WHERE r.repo = ? AND r.head_branch = ? AND (r.pr_number IS NULL OR r.pr_number = ?)
      AND r.fetched_at >= datetime('now', '-72 hours')
      AND NOT EXISTS (
        SELECT 1 FROM workflow_runs newer
        WHERE newer.repo = r.repo AND newer.run_id = r.run_id
          AND newer.run_attempt > r.run_attempt
      )
    ORDER BY COALESCE(j.started_at, j.completed_at), j.job_id
  `).all(repo, headBranch, number);
}

export interface ActionsLeaseRow {
  repo: string;
  number: number;
  head_sha: string;
  expires_at: string;
  bootstrapped_at: string | null;
}

export function actionsLease(repo: string, number: number): ActionsLeaseRow | null {
  return db.query<ActionsLeaseRow, [string, number]>(
    "SELECT * FROM actions_leases WHERE repo = ? AND number = ? AND expires_at > datetime('now')",
  ).get(repo, number) ?? null;
}

export function actionsObservation(repo: string, number: number): ActionsLeaseRow | null {
  return db.query<ActionsLeaseRow, [string, number]>(
    "SELECT * FROM actions_leases WHERE repo = ? AND number = ?",
  ).get(repo, number) ?? null;
}

export function renewActionsLease(repo: string, number: number, headSha: string): ActionsLeaseRow {
  db.query(`
    INSERT INTO actions_leases (repo, number, head_sha, expires_at, bootstrapped_at)
    VALUES (?, ?, ?, datetime('now', '+2 minutes'), NULL)
    ON CONFLICT (repo, number) DO UPDATE SET
      head_sha = excluded.head_sha, expires_at = excluded.expires_at,
      bootstrapped_at = CASE
        WHEN actions_leases.head_sha = excluded.head_sha
        THEN actions_leases.bootstrapped_at
        ELSE NULL
      END
  `).run(repo, number, headSha);
  return actionsLease(repo, number)!;
}

export function markActionsLeaseBootstrapped(repo: string, number: number, headSha: string): void {
  db.prepare("UPDATE actions_leases SET bootstrapped_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE repo = ? AND number = ? AND head_sha = ?")
    .run(repo, number, headSha);
}



export interface MutationRow {
  id: number;
  repo: string;
  number: number;
  kind: string;
  payload_json: string;
  state: string;
  error: string | null;
  created_at: string;
}

const insertMutationStmt = db.prepare(`
INSERT INTO mutations (repo, number, kind, payload_json, state, error, created_at)
VALUES ($repo, $number, $kind, $payload_json, 'pending', NULL, $created_at)
`);

export function insertMutation(row: {
  repo: string;
  number: number;
  kind: string;
  payload_json: string;
  created_at: string;
}): number {
  const result = insertMutationStmt.run({
    $repo: row.repo,
    $number: row.number,
    $kind: row.kind,
    $payload_json: row.payload_json,
    $created_at: row.created_at,
  });
  return Number(result.lastInsertRowid);
}

const listMutationsForPrStmt = db.prepare<MutationRow, [string, number]>(
  "SELECT * FROM mutations WHERE repo = ? AND number = ? AND state != 'done' ORDER BY id ASC",
);

export function listMutationsForPr(repo: string, number: number): MutationRow[] {
  return listMutationsForPrStmt.all(repo, number);
}

const listPendingMutationsStmt = db.prepare<MutationRow, []>(
  "SELECT * FROM mutations WHERE state = 'pending' ORDER BY id ASC",
);

export function listPendingMutations(): MutationRow[] {
  return listPendingMutationsStmt.all();
}

const getMutationStmt = db.prepare<MutationRow, [number]>("SELECT * FROM mutations WHERE id = ?");

export function getMutation(id: number): MutationRow | null {
  return getMutationStmt.get(id) ?? null;
}

const listRefreshingMutationsStmt = db.prepare<MutationRow, []>(
  "SELECT * FROM mutations WHERE state = 'refreshing' ORDER BY id ASC",
);

export function listRefreshingMutations(): MutationRow[] {
  return listRefreshingMutationsStmt.all();
}

const setMutationRefreshingStmt = db.prepare(
  "UPDATE mutations SET payload_json = $payload_json, state = 'refreshing', error = NULL WHERE id = $id",
);

export function setMutationRefreshing(id: number, payloadJson: string): void {
  setMutationRefreshingStmt.run({ $id: id, $payload_json: payloadJson });
}

const setMutationStateStmt = db.prepare(
  "UPDATE mutations SET state = $state, error = $error WHERE id = $id",
);

export function setMutationState(id: number, state: string, error: string | null): void {
  setMutationStateStmt.run({ $id: id, $state: state, $error: error });
}

const deleteMutationStmt = db.prepare("DELETE FROM mutations WHERE id = ?");

export function deleteMutation(id: number): void {
  deleteMutationStmt.run(id);
}

export function failInterruptedMutations(): void {
  db.prepare("UPDATE mutations SET state = 'failed', error = 'interrupted' WHERE state = 'running'").run();
}

// Only a PR's newest merge attempt counts, so a fresh attempt after a failure supersedes it.
const listFailedMergeKeysStmt = db.prepare<{ repo: string; number: number }, []>(`
SELECT attempt.repo, attempt.number FROM mutations attempt
WHERE attempt.kind = 'merge' AND attempt.state = 'failed' AND attempt.id = (
  SELECT MAX(latest.id) FROM mutations latest
  WHERE latest.repo = attempt.repo AND latest.number = attempt.number AND latest.kind = 'merge'
)
`);

export function listFailedMergeKeys(): Set<string> {
  return new Set(listFailedMergeKeysStmt.all().map(prKey));
}

const deleteSupersededFailedMergesStmt = db.prepare(
  "DELETE FROM mutations WHERE repo = ? AND number = ? AND kind = 'merge' AND state = 'failed' AND id < ?",
);

// A newer merge attempt is the PR's merge intent; older failures must not resurface after it resolves.
export function deleteSupersededFailedMerges(repo: string, number: number, attemptId: number): void {
  deleteSupersededFailedMergesStmt.run(repo, number, attemptId);
}

const insertGreptileRequestStmt = db.prepare(
  "INSERT INTO greptile_requests (mutation_id, repo, number, created_at) VALUES ($mutation_id, $repo, $number, $created_at)",
);

export function insertGreptileRequest(row: { mutation_id: number; repo: string; number: number; created_at: string }): void {
  insertGreptileRequestStmt.run({ $mutation_id: row.mutation_id, $repo: row.repo, $number: row.number, $created_at: row.created_at });
}

const deleteGreptileRequestStmt = db.prepare("DELETE FROM greptile_requests WHERE mutation_id = ?");

export function deleteGreptileRequest(mutationId: number): void {
  deleteGreptileRequestStmt.run(mutationId);
}

const countGreptileRequestsSinceStmt = db.prepare<{ count: number }, [string]>(
  "SELECT COUNT(*) AS count FROM greptile_requests WHERE created_at >= ?",
);

export function countGreptileRequestsSince(since: string): number {
  return countGreptileRequestsSinceStmt.get(since)?.count ?? 0;
}

const prHasGreptileRequestStmt = db.prepare<{ found: number }, [string, number]>(
  "SELECT 1 AS found FROM greptile_requests WHERE repo = ? AND number = ? LIMIT 1",
);

export function prHasGreptileRequest(repo: string, number: number): boolean {
  return prHasGreptileRequestStmt.get(repo, number) !== null;
}

export interface PrIndexRow {
  repo: string;
  number: number;
  title: string;
  state: string;
  is_draft: number;
  author: string;
  updated_at: string;
  merged_at: string | null;
  closed_at: string | null;
  created_at: string | null;
  involves_me: number;
}

// Search results trail writes by minutes and index sweeps overlap PR refreshes, so an entry
// older than the stored row keeps the row's fields and only adds what never goes back.
const upsertPrIndexStmt = db.prepare(`
INSERT INTO pr_index (
  repo, number, title, state, is_draft, author, updated_at, merged_at, closed_at, created_at, involves_me
)
VALUES (
  $repo, $number, $title, $state, $is_draft, $author, $updated_at, $merged_at, $closed_at,
  COALESCE($created_at, ${cachedDetailCreatedAtSql("$repo", "$number")}), $involves_me
)
ON CONFLICT (repo, number) DO UPDATE SET
  title = CASE WHEN {newer} THEN excluded.title ELSE pr_index.title END,
  state = CASE WHEN {newer} THEN excluded.state ELSE pr_index.state END,
  is_draft = CASE WHEN {newer} THEN excluded.is_draft ELSE pr_index.is_draft END,
  author = CASE WHEN {newer} THEN excluded.author ELSE pr_index.author END,
  updated_at = CASE WHEN {newer} THEN excluded.updated_at ELSE pr_index.updated_at END,
  merged_at = COALESCE(excluded.merged_at, pr_index.merged_at),
  closed_at = COALESCE(excluded.closed_at, pr_index.closed_at),
  created_at = COALESCE(pr_index.created_at, excluded.created_at),
  involves_me = MAX(pr_index.involves_me, excluded.involves_me)
`.replaceAll("{newer}", "excluded.updated_at >= pr_index.updated_at"));

const upsertPrIndexTxn = db.transaction((entries: PrIndexEntry[]) => {
  for (const entry of entries) {
    upsertPrIndexStmt.run({
      $repo: entry.repo,
      $number: entry.number,
      $title: entry.title,
      $state: entry.state,
      $is_draft: entry.isDraft ? 1 : 0,
      $author: entry.author,
      $updated_at: entry.updatedAt,
      $merged_at: entry.mergedAt ?? null,
      $closed_at: entry.closedAt ?? null,
      $created_at: entry.createdAt ?? null,
      $involves_me: entry.involvesMe ? 1 : 0,
    });
  }
});

export function upsertPrIndex(entries: PrIndexEntry[]): void {
  upsertPrIndexTxn(entries);
}

const prIndexCreatedAtStmt = db.prepare<{ created_at: string | null }, [string, number]>(
  "SELECT created_at FROM pr_index WHERE repo = ? AND number = ?",
);

// Creation time a sweep or lookup recorded for a PR whose cached detail predates the field.
export function prIndexCreatedAt(repo: string, number: number): string | null {
  return prIndexCreatedAtStmt.get(repo, number)?.created_at ?? null;
}

const getPrIndexStmt = db.prepare<PrIndexRow, [string, number]>(
  "SELECT * FROM pr_index WHERE repo = ? AND number = ?",
);

export function getPrIndexEntry(repo: string, number: number): PrIndexRow | null {
  return getPrIndexStmt.get(repo, number) ?? null;
}

const listPrIndexStmt = db.prepare<PrIndexRow, []>(
  "SELECT * FROM pr_index ORDER BY updated_at DESC",
);

export function listPrIndex(): PrIndexRow[] {
  return listPrIndexStmt.all();
}

const listClosedPrsStmt = db.prepare<PrIndexRow, [number]>(`
SELECT *
FROM pr_index
WHERE state IN ('MERGED', 'CLOSED') AND involves_me = 1
ORDER BY COALESCE(merged_at, closed_at, updated_at) DESC
LIMIT ?
`);

export function listClosedPrs(limit: number): PrIndexRow[] {
  return listClosedPrsStmt.all(limit);
}

const getSettingStmt = db.prepare<{ value: string }, [string]>(
  "SELECT value FROM settings WHERE key = ?",
);

export function getSetting(key: string): string | null {
  return getSettingStmt.get(key)?.value ?? null;
}

const setSettingStmt = db.prepare(
  "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
);

export function setSetting(key: string, value: string): void {
  setSettingStmt.run(key, value);
}

function preservePrDetails(whereSql: string, params: Array<string | number>): void {
  db.prepare(`
    INSERT INTO pr_detail_cache (repo, number, head_sha, detail_json, fetched_at)
    SELECT repo, number, head_sha, detail_json, fetched_at
    FROM prs
    WHERE ${whereSql}
    ON CONFLICT (repo, number) DO UPDATE SET
      head_sha = excluded.head_sha,
      detail_json = excluded.detail_json,
      fetched_at = excluded.fetched_at
    WHERE excluded.fetched_at > pr_detail_cache.fetched_at
  `).run(...params);
}

const evictReposNotInTxn = db.transaction((repos: string[]) => {
  const placeholders = repos.map(() => "?").join(",");
  const whereSql = `repo NOT IN (${placeholders})`;
  preservePrDetails(whereSql, repos);
  db.prepare(`DELETE FROM pr_rank WHERE ${whereSql}`).run(...repos);
  db.prepare(`DELETE FROM pr_merge_approvals WHERE ${whereSql}`).run(...repos);
  db.prepare(`DELETE FROM pr_review_handoffs WHERE ${whereSql}`).run(...repos);
  db.prepare(`DELETE FROM pr_merging_marks WHERE ${whereSql}`).run(...repos);
  db.prepare(`DELETE FROM prs WHERE ${whereSql}`).run(...repos);
});

export function evictReposNotIn(repos: string[]): void {
  if (repos.length === 0) return;
  evictReposNotInTxn(repos);
}

const distinctPrReposStmt = db.prepare<{ repo: string }, []>("SELECT DISTINCT repo FROM prs");

export function distinctPrRepos(): string[] {
  return distinctPrReposStmt.all().map((row) => row.repo);
}

const evictStalePrsTxn = db.transaction((repo: string, keepNumbers: number[]): number[] => {
  const params: Array<string | number> = [repo, ...keepNumbers];
  const whereSql = keepNumbers.length === 0
    ? "repo = ?"
    : `repo = ? AND number NOT IN (${keepNumbers.map(() => "?").join(",")})`;
  const leftOpen = db.prepare<{ number: number }, Array<string | number>>(`SELECT number FROM prs WHERE ${whereSql} AND state = 'OPEN'`)
    .all(...params).map((row) => row.number);
  preservePrDetails(whereSql, params);
  db.prepare(`DELETE FROM pr_rank WHERE ${whereSql}`).run(...params);
  db.prepare(`DELETE FROM pr_merge_approvals WHERE ${whereSql}`).run(...params);
  db.prepare(`DELETE FROM pr_review_handoffs WHERE ${whereSql}`).run(...params);
  db.prepare(`DELETE FROM pr_merging_marks WHERE ${whereSql}`).run(...params);
  db.prepare(`DELETE FROM prs WHERE ${whereSql}`).run(...params);
  return leftOpen;
});

// Returns the evicted PRs whose last snapshot still says open.
export function evictStalePrs(repo: string, keepNumbers: number[]): number[] {
  return evictStalePrsTxn(repo, keepNumbers);
}

const setArchivedStmt = db.prepare(`
INSERT INTO archived_prs (repo, number, archived_at) VALUES ($repo, $number, $archived_at)
ON CONFLICT (repo, number) DO UPDATE SET archived_at = excluded.archived_at
`);

const unsetArchivedStmt = db.prepare("DELETE FROM archived_prs WHERE repo = ? AND number = ?");

export function setArchived(repo: string, number: number, archived: boolean): void {
  if (archived) {
    db.transaction(() => {
      setArchivedStmt.run({ $repo: repo, $number: number, $archived_at: new Date().toISOString() });
      unsetRankStmt.run(repo, number);
    })();
  } else {
    unsetArchivedStmt.run(repo, number);
  }
}

const archivedKeysStmt = db.prepare<{ repo: string; number: number }, []>(
  "SELECT repo, number FROM archived_prs",
);

export function listArchivedKeys(): Set<string> {
  return new Set(archivedKeysStmt.all().map(prKey));
}

const setRankStmt = db.prepare(`
INSERT INTO pr_rank (repo, number, position) VALUES ($repo, $number, $position)
ON CONFLICT (repo, number) DO UPDATE SET position = excluded.position
`);

const unsetRankStmt = db.prepare("DELETE FROM pr_rank WHERE repo = ? AND number = ?");

export function setRank(repo: string, number: number, position: number): void {
  setRankStmt.run({ $repo: repo, $number: number, $position: position });
}

export function unsetRank(repo: string, number: number): void {
  unsetRankStmt.run(repo, number);
}

const ranksStmt = db.prepare<{ repo: string; number: number; position: number }, []>(
  "SELECT repo, number, position FROM pr_rank",
);

export function getRanks(): Map<string, number> {
  return new Map(ranksStmt.all().map((r) => [prKey(r), r.position]));
}

const setSafeMergeApprovalStmt = db.prepare(`
INSERT INTO pr_merge_approvals (repo, number, approved_at) VALUES ($repo, $number, $approved_at)
ON CONFLICT (repo, number) DO NOTHING
`);

const unsetSafeMergeApprovalStmt = db.prepare("DELETE FROM pr_merge_approvals WHERE repo = ? AND number = ?");

// PR-wide consent that outlives new commits and base merges; closing, merging, or leaving the open inbox clears it.
// Returns whether the stored consent changed.
export function setSafeMergeApproval(repo: string, number: number, approved: boolean): boolean {
  const result = approved
    ? setSafeMergeApprovalStmt.run({ $repo: repo, $number: number, $approved_at: new Date().toISOString() })
    : unsetSafeMergeApprovalStmt.run(repo, number);
  return result.changes > 0;
}

const safeMergeApprovalKeysStmt = db.prepare<{ repo: string; number: number }, []>(
  "SELECT repo, number FROM pr_merge_approvals",
);

export function listSafeMergeApprovalKeys(): Set<string> {
  return new Set(safeMergeApprovalKeysStmt.all().map(prKey));
}

const hasSafeMergeApprovalStmt = db.prepare<{ found: number }, [string, number]>(
  "SELECT 1 AS found FROM pr_merge_approvals WHERE repo = ? AND number = ?",
);

export function hasSafeMergeApproval(repo: string, number: number): boolean {
  return hasSafeMergeApprovalStmt.get(repo, number)?.found === 1;
}

const clearSafeMergeApprovalsStmt = db.prepare<{ repo: string; number: number }, []>(
  "DELETE FROM pr_merge_approvals RETURNING repo, number",
);

export function clearSafeMergeApprovals(): Array<{ repo: string; number: number }> {
  return clearSafeMergeApprovalsStmt.all();
}

const setReviewHandoffStmt = db.prepare(`
INSERT INTO pr_review_handoffs (repo, number, head_sha, marked_at) VALUES ($repo, $number, $head_sha, $marked_at)
ON CONFLICT (repo, number) DO UPDATE SET head_sha = excluded.head_sha, marked_at = excluded.marked_at
WHERE pr_review_handoffs.head_sha != excluded.head_sha
`);

const unsetReviewHandoffStmt = db.prepare("DELETE FROM pr_review_handoffs WHERE repo = ? AND number = ?");

// Marks the PR ready for review at `headSha`, or clears the mark when `headSha` is null.
// Returns whether the stored handoff changed.
export function setReviewHandoff(repo: string, number: number, headSha: string | null): boolean {
  const result = headSha === null
    ? unsetReviewHandoffStmt.run(repo, number)
    : setReviewHandoffStmt.run({ $repo: repo, $number: number, $head_sha: headSha, $marked_at: new Date().toISOString() });
  return result.changes > 0;
}

const dropStaleReviewHandoffStmt = db.prepare(
  "DELETE FROM pr_review_handoffs WHERE repo = ? AND number = ? AND (? != 'OPEN' OR head_sha != ?)",
);

// The handoff covers only the verified head of an open PR: a push, close or merge ends it for good.
export function dropStaleReviewHandoff(repo: string, number: number, state: string, headSha: string): boolean {
  return dropStaleReviewHandoffStmt.run(repo, number, state, headSha).changes > 0;
}

const reviewHandoffsStmt = db.prepare<{ repo: string; number: number; head_sha: string; marked_at: string }, []>(
  "SELECT repo, number, head_sha, marked_at FROM pr_review_handoffs",
);

// PR key -> the head SHA the handoff was recorded at, and when it was recorded.
export function listReviewHandoffs(): Map<string, { headSha: string; markedAt: string }> {
  return new Map(reviewHandoffsStmt.all().map((row) => [prKey(row), { headSha: row.head_sha, markedAt: row.marked_at }]));
}

const reviewHandoffHeadStmt = db.prepare<{ head_sha: string }, [string, number]>(
  "SELECT head_sha FROM pr_review_handoffs WHERE repo = ? AND number = ?",
);

export function reviewHandoffHead(repo: string, number: number): string | null {
  return reviewHandoffHeadStmt.get(repo, number)?.head_sha ?? null;
}

const setMergingMarkStmt = db.prepare(
  "INSERT INTO pr_merging_marks (repo, number, marked_at) VALUES (?, ?, ?) ON CONFLICT (repo, number) DO NOTHING",
);
const unsetMergingMarkStmt = db.prepare("DELETE FROM pr_merging_marks WHERE repo = ? AND number = ?");

// Marks the PR as approved by Theo and headed for merge, or clears the mark. Unlike the review handoff it
// survives pushes, since agents still land fixes after approval. Returns whether the stored mark changed.
export function setMergingMark(repo: string, number: number, marked: boolean): boolean {
  const result = marked ? setMergingMarkStmt.run(repo, number, new Date().toISOString()) : unsetMergingMarkStmt.run(repo, number);
  return result.changes > 0;
}

const mergingMarkKeysStmt = db.prepare<{ repo: string; number: number }, []>("SELECT repo, number FROM pr_merging_marks");

export function listMergingMarkKeys(): Set<string> {
  return new Set(mergingMarkKeysStmt.all().map(prKey));
}

const hasMergingMarkStmt = db.prepare<{ found: number }, [string, number]>("SELECT 1 AS found FROM pr_merging_marks WHERE repo = ? AND number = ?");

export function hasMergingMark(repo: string, number: number): boolean {
  return hasMergingMarkStmt.get(repo, number)?.found === 1;
}

export interface CachedPrDetailRow {
  repo: string;
  number: number;
  head_sha: string;
  detail_json: string;
  fetched_at: string;
}

const upsertCachedPrDetailStmt = db.prepare(`
INSERT INTO pr_detail_cache (repo, number, head_sha, detail_json, fetched_at)
VALUES ($repo, $number, $head_sha, $detail_json, $fetched_at)
ON CONFLICT (repo, number) DO UPDATE SET
  head_sha = excluded.head_sha,
  detail_json = excluded.detail_json,
  fetched_at = excluded.fetched_at
WHERE excluded.fetched_at >= pr_detail_cache.fetched_at
`);

export function upsertCachedPrDetail(row: CachedPrDetailRow): void {
  rememberKitchenPr(row);
  upsertCachedPrDetailStmt.run({
    $repo: row.repo,
    $number: row.number,
    $head_sha: row.head_sha,
    $detail_json: row.detail_json,
    $fetched_at: row.fetched_at,
  });
  learnPrIndexCreatedAtStmt.run({ $repo: row.repo, $number: row.number });
}

const getCachedPrDetailStmt = db.prepare<CachedPrDetailRow, [string, number]>(
  "SELECT * FROM pr_detail_cache WHERE repo = ? AND number = ?",
);

export function getCachedPrDetail(repo: string, number: number): CachedPrDetailRow | null {
  return getCachedPrDetailStmt.get(repo, number) ?? null;
}

const upsertMergedPrAnalyticsStmt = db.prepare(`
INSERT INTO merged_pr_analytics_cache (repo, base, payload_json, fetched_at)
VALUES ($repo, $base, $payload_json, $fetched_at)
ON CONFLICT (repo, base) DO UPDATE SET
  payload_json = excluded.payload_json,
  fetched_at = excluded.fetched_at
`);

export function upsertMergedPrAnalyticsCache(repo: string, base: string, payloadJson: string, fetchedAt: string): void {
  upsertMergedPrAnalyticsStmt.run({ $repo: repo, $base: base, $payload_json: payloadJson, $fetched_at: fetchedAt });
}

const getMergedPrAnalyticsStmt = db.prepare<{ payload_json: string; fetched_at: string }, [string, string]>(
  "SELECT payload_json, fetched_at FROM merged_pr_analytics_cache WHERE repo = ? AND base = ?",
);

export function getMergedPrAnalyticsCache(repo: string, base: string): { payload_json: string; fetched_at: string } | null {
  return getMergedPrAnalyticsStmt.get(repo, base) ?? null;
}

// Rows are appended as requests finish, so the oldest come first and the scan stops at the first one to keep;
// comparing every row's time read a week of requests from disk, a freeze of seconds each hour.
function expiredUsageSql(table: string): string {
  return `DELETE FROM ${table} WHERE id < (
    SELECT id FROM ${table} WHERE occurred_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days') ORDER BY id LIMIT 1
  )`;
}

const insertGithubGraphqlUsageStmt = db.prepare(`
INSERT INTO github_graphql_usage (
  occurred_at, machine, credential, credential_kind, source, operation, cost, used, remaining, reset_at, status
) VALUES (
  $occurred_at, $machine, $credential, $credential_kind, $source, $operation, $cost, $used, $remaining, $reset_at, $status
)`);
const pruneGithubGraphqlUsageStmt = db.prepare(
  expiredUsageSql("github_graphql_usage"),
);
let lastGithubUsagePruneAt = 0;
const githubUsageTrackingStartedAt = new Date().toISOString();
const githubGraphqlTrackingStartedAt = new Map<string, string>([["user", githubUsageTrackingStartedAt]]);

setGithubGraphqlUsageRecorder((event: GithubGraphqlUsageEvent) => {
  const credential = event.credential ?? "user";
  if (!githubGraphqlTrackingStartedAt.has(credential)) {
    githubGraphqlTrackingStartedAt.set(credential, new Date().toISOString());
  }
  const now = Date.now();
  if (now - lastGithubUsagePruneAt >= 60 * 60_000) {
    pruneGithubGraphqlUsageStmt.run();
    lastGithubUsagePruneAt = now;
  }
  insertGithubGraphqlUsageStmt.run({
    $occurred_at: event.occurredAt,
    $machine: hostname(),
    $credential: credential,
    $credential_kind: event.credentialKind ?? "user",
    $source: event.source,
    $operation: event.operation,
    $cost: event.cost,
    $used: event.used,
    $remaining: event.remaining,
    $reset_at: event.resetAt ? new Date(event.resetAt).toISOString() : null,
    $status: event.status,
  });
});

interface GithubUsageRow {
  label: string;
  points: number;
  requests: number;
  unknown_cost_requests: number;
}

export interface GithubGraphqlUsageSummary {
  machine: string;
  recordedSince: string | null;
  localPoints: number;
  localRequests: number;
  unknownCostRequests: number;
  otherPoints: number | null;
  windowComplete: boolean;
  windowStartedAt: string;
  sources: Array<{ source: string; points: number; requests: number; unknownCostRequests: number }>;
  operations: Array<{ operation: string; points: number; requests: number; unknownCostRequests: number }>;
  history: Array<{
    resetAt: string;
    used: number | null;
    localPoints: number;
    localRequests: number;
    unknownCostRequests: number;
  }>;
  predictedUsed: number | null;
}

function githubUsageRows(column: "source" | "operation", resetAt: string, credential: string): GithubUsageRow[] {
  return db.query<GithubUsageRow, [string, string]>(`
    SELECT ${column} AS label,
      COALESCE(SUM(cost), 0) AS points,
      COUNT(*) AS requests,
      SUM(cost IS NULL) AS unknown_cost_requests
    FROM github_graphql_usage
    WHERE credential = ? AND julianday(reset_at) = julianday(?)
    GROUP BY ${column}
    ORDER BY points DESC, requests DESC, label
  `).all(credential, resetAt);
}

interface GithubUsageHistoryRow {
  reset_at: string;
  used: number | null;
  local_points: number;
  local_requests: number;
  unknown_cost_requests: number;
}

function githubUsageHistory(globalUsed: number, resetAt: string, credential: string): GithubGraphqlUsageSummary["history"] {
  const resetMs = Date.parse(resetAt);
  const hourMs = 60 * 60_000;
  const rows = db.query<GithubUsageHistoryRow, [string, string]>(`
    SELECT reset_at,
      MAX(used) AS used,
      COALESCE(SUM(cost), 0) AS local_points,
      COUNT(*) AS local_requests,
      SUM(cost IS NULL) AS unknown_cost_requests
    FROM github_graphql_usage
    WHERE credential = ? AND julianday(reset_at) > julianday(?)
    GROUP BY reset_at
  `).all(credential, new Date(resetMs - 72 * hourMs).toISOString());
  const byReset = new Map(rows.map((row) => [Date.parse(row.reset_at), row]));
  return Array.from({ length: 72 }, (_, index) => {
    const bucketResetMs = resetMs - (71 - index) * hourMs;
    const row = byReset.get(bucketResetMs);
    return {
      resetAt: new Date(bucketResetMs).toISOString(),
      used: bucketResetMs === resetMs ? globalUsed : row?.used ?? null,
      localPoints: row?.local_points ?? 0,
      localRequests: row?.local_requests ?? 0,
      unknownCostRequests: row?.unknown_cost_requests ?? 0,
    };
  });
}

export function predictGithubHourlyUsage(
  used: number,
  limit: number,
  windowStartedAt: string,
  nowMs = Date.now(),
): number | null {
  const elapsedMs = nowMs - Date.parse(windowStartedAt);
  if (used <= 0 || elapsedMs < 5 * 60_000) return null;
  return Math.min(limit, Math.round(used * 60 * 60_000 / Math.min(elapsedMs, 60 * 60_000)));
}


export function githubGraphqlUsage(globalUsed: number, globalLimit: number, resetAt: string, nowMs = Date.now(), credential = "user"): GithubGraphqlUsageSummary {
  const sources = githubUsageRows("source", resetAt, credential);
  const operations = githubUsageRows("operation", resetAt, credential);
  const localPoints = sources.reduce((sum, row) => sum + row.points, 0);
  const localRequests = sources.reduce((sum, row) => sum + row.requests, 0);
  const unknownCostRequests = sources.reduce((sum, row) => sum + row.unknown_cost_requests, 0);
  const first = db.query<{ occurred_at: string | null }, [string, string]>(
    "SELECT MIN(occurred_at) AS occurred_at FROM github_graphql_usage WHERE credential = ? AND julianday(reset_at) = julianday(?)",
  ).get(credential, resetAt);
  const windowStartedAt = new Date(Date.parse(resetAt) - 60 * 60_000).toISOString();
  const trackingStartedAt = githubGraphqlTrackingStartedAt.get(credential);
  const windowComplete = trackingStartedAt !== undefined && Date.parse(trackingStartedAt) <= Date.parse(windowStartedAt)
    && unknownCostRequests === 0;
  return {
    machine: hostname(),
    recordedSince: first?.occurred_at ?? null,
    localPoints,
    localRequests,
    unknownCostRequests,
    otherPoints: windowComplete ? Math.max(0, globalUsed - localPoints) : null,
    windowComplete,
    windowStartedAt,
    sources: sources.map((row) => ({
      source: row.label,
      points: row.points,
      requests: row.requests,
      unknownCostRequests: row.unknown_cost_requests,
    })),
    operations: operations.map((row) => ({
      operation: row.label,
      points: row.points,
      requests: row.requests,
      unknownCostRequests: row.unknown_cost_requests,
    })),
    history: githubUsageHistory(globalUsed, resetAt, credential),
    predictedUsed: predictGithubHourlyUsage(globalUsed, globalLimit, windowStartedAt, nowMs),
  };
}

const insertGithubRestUsageStmt = db.prepare(`
INSERT INTO github_rest_usage (
  occurred_at, machine, credential, credential_kind, source, method, endpoint, pr, resource, status, used, remaining, reset_at, charged, coverage_epoch
) VALUES (
  $occurred_at, $machine, $credential, $credential_kind, $source, $method, $endpoint, $pr, $resource, $status, $used, $remaining, $reset_at, $charged, $coverage_epoch
)`);
const pruneGithubRestUsageStmt = db.prepare(
  expiredUsageSql("github_rest_usage"),
);
let lastGithubRestUsagePruneAt = 0;
const actionsRunPrStmt = db.prepare<{ pr_number: number }, [string, number]>(
  "SELECT pr_number FROM workflow_runs WHERE repo = ? AND run_id = ? AND pr_number IS NOT NULL LIMIT 1",
);
const actionsJobPrStmt = db.prepare<{ pr_number: number }, [string, number]>(`
SELECT w.pr_number FROM run_jobs j
JOIN workflow_runs w ON w.repo = j.repo AND w.run_id = j.run_id
WHERE j.repo = ? AND j.job_id = ? AND w.pr_number IS NOT NULL LIMIT 1`);

function actionsTargetPr(target: GithubRestUsageEvent["actions"]): string | null {
  if (!target) return null;
  const row = (target.kind === "run" ? actionsRunPrStmt : actionsJobPrStmt).get(target.repo, target.id);
  return row ? `${target.repo}#${row.pr_number}` : null;
}

setGithubRestUsageRecorder((event: GithubRestUsageEvent) => {
  const now = Date.now();
  if (now - lastGithubRestUsagePruneAt >= 60 * 60_000) {
    pruneGithubRestUsageStmt.run();
    lastGithubRestUsagePruneAt = now;
  }
  insertGithubRestUsageStmt.run({
    $occurred_at: event.occurredAt,
    $machine: hostname(),
    $credential: event.credential ?? "user",
    $credential_kind: event.credentialKind ?? "user",
    $source: event.source,
    $method: event.method,
    $endpoint: event.endpoint,
    $pr: event.pr ?? actionsTargetPr(event.actions),
    $resource: event.resource,
    $status: event.status,
    $used: event.used,
    $remaining: event.remaining,
    $reset_at: event.resetAt ? new Date(event.resetAt).toISOString() : null,
    $charged: event.charged === null ? null : event.charged ? 1 : 0,
    $coverage_epoch: event.coverageEpoch,
  });
});

interface GithubRestUsageCounts {
  requests: number;
  chargedRequests: number;
  notModifiedRequests: number;
  unknownChargeRequests: number;
}

export interface GithubRestUsageSummary extends Omit<GithubRestUsageCounts, "requests"> {
  machine: string;
  recordedSince: string | null;
  windowStartedAt: string;
  windowComplete: boolean;
  // The running recording span without its epoch; null until a request opens one.
  coverage: { startedAt: string; eligible: boolean } | null;
  localRequests: number;
  otherRequests: number | null;
  sources: Array<{ source: string } & GithubRestUsageCounts>;
  endpoints: Array<{ method: string; endpoint: string } & GithubRestUsageCounts>;
  history: Array<{
    resetAt: string;
    used: number | null;
    localRequests: number;
    chargedRequests: number;
    unknownChargeRequests: number;
  }>;
}

interface GithubRestUsageRow {
  requests: number;
  charged_requests: number;
  not_modified_requests: number;
  unknown_charge_requests: number;
}

const REST_USAGE_COUNTS_SQL = `COUNT(*) AS requests,
  COALESCE(SUM(charged = 1), 0) AS charged_requests,
  COALESCE(SUM(status = 304), 0) AS not_modified_requests,
  COALESCE(SUM(charged IS NULL), 0) AS unknown_charge_requests`;

// Core requests of the windows ending in (?1, ?2]: windows last an hour, so a response belongs to
// the one its reset falls in, and a request that got no rate-limit headers to the hour it was made in.
const REST_CORE_WINDOWS_SQL = `credential = ?3 AND resource = 'core' AND (
  (reset_at > ?1 AND reset_at <= ?2)
  OR (reset_at IS NULL AND occurred_at >= ?1 AND occurred_at < ?2)
)`;

const HOUR_MS = 60 * 60_000;

function githubRestUsageCounts(row: GithubRestUsageRow): GithubRestUsageCounts {
  return {
    requests: row.requests,
    chargedRequests: row.charged_requests,
    notModifiedRequests: row.not_modified_requests,
    unknownChargeRequests: row.unknown_charge_requests,
  };
}

function githubRestUsageHistory(globalUsed: number, resetMs: number, credential: string): GithubRestUsageSummary["history"] {
  const rows = db.query<GithubRestUsageRow & { reset_at: string | null; occurred_at: string; used: number | null }, [string, string, string]>(`
    SELECT reset_at,
      MIN(occurred_at) AS occurred_at,
      MAX(CASE WHEN endpoint != '/rate_limit' THEN used END) AS used,
      ${REST_USAGE_COUNTS_SQL}
    FROM github_rest_usage
    WHERE ${REST_CORE_WINDOWS_SQL}
    GROUP BY reset_at, CASE WHEN reset_at IS NULL THEN occurred_at END
  `).all(new Date(resetMs - 72 * HOUR_MS).toISOString(), new Date(resetMs).toISOString(), credential);
  const history = Array.from({ length: 72 }, (_, index) => ({
    resetAt: new Date(resetMs - (71 - index) * HOUR_MS).toISOString(),
    used: null as number | null,
    localRequests: 0,
    chargedRequests: 0,
    unknownChargeRequests: 0,
  }));
  for (const row of rows) {
    // Hours before the current reset: a bucket holds resets in the hour up to its own and requests made in that hour.
    const offset = row.reset_at === null
      ? Math.ceil((resetMs - Date.parse(row.occurred_at)) / HOUR_MS) - 1
      : Math.floor((resetMs - Date.parse(row.reset_at)) / HOUR_MS);
    const point = history[71 - offset];
    if (!point) continue;
    if (row.used !== null) point.used = Math.max(point.used ?? 0, row.used);
    point.localRequests += row.requests;
    point.chargedRequests += row.charged_requests;
    point.unknownChargeRequests += row.unknown_charge_requests;
  }
  history[71]!.used = globalUsed;
  return history;
}

export function githubRestUsage(globalUsed: number, resetAt: string, credential = "user"): GithubRestUsageSummary {
  const resetMs = Date.parse(resetAt);
  const windowStartedAt = new Date(resetMs - HOUR_MS).toISOString();
  const coverage = activeGithubRestCoverage(credential);
  const window: [string, string, string | null, string] = [
    windowStartedAt, new Date(resetMs).toISOString(), coverage?.epoch ?? null, credential,
  ];
  const currentWindow = `credential = ?4 AND resource = 'core' AND coverage_epoch = ?3 AND (
    reset_at = ?2 OR (reset_at IS NULL AND occurred_at >= ?1 AND occurred_at < ?2)
  )`;
  const totals = db.query<GithubRestUsageRow & { recorded_since: string | null }, typeof window>(`
    SELECT MIN(occurred_at) AS recorded_since, ${REST_USAGE_COUNTS_SQL}
    FROM github_rest_usage
    WHERE ${currentWindow}
  `).get(...window)!;
  const sources = db.query<GithubRestUsageRow & { source: string }, typeof window>(`
    SELECT source, ${REST_USAGE_COUNTS_SQL}
    FROM github_rest_usage
    WHERE ${currentWindow}
    GROUP BY source
    ORDER BY charged_requests DESC, requests DESC, source
  `).all(...window);
  const endpoints = db.query<GithubRestUsageRow & { method: string; endpoint: string }, typeof window>(`
    SELECT method, endpoint, ${REST_USAGE_COUNTS_SQL}
    FROM github_rest_usage
    WHERE ${currentWindow}
    GROUP BY method, endpoint
    ORDER BY charged_requests DESC, requests DESC, endpoint, method
  `).all(...window);
  // A span opened while a GitHub CLI command could spend this budget unseen never attributes the rest.
  const windowComplete = coverage !== null && coverage.eligible && Date.parse(coverage.startedAt) <= resetMs - HOUR_MS;
  const reading = windowComplete && githubRestRequestsInFlight(credential) === 0 ? db.query<{ used: number | null; ambiguous_windows: number; headerless_charges: number }, typeof window>(`
    SELECT MAX(CASE WHEN charged = 1 AND reset_at = ?2 THEN used END) AS used,
      COALESCE(SUM(reset_at IS NOT NULL AND reset_at != ?2), 0) AS ambiguous_windows,
      COALESCE(SUM(charged = 1 AND (used IS NULL OR reset_at IS NULL)), 0) AS headerless_charges
    FROM github_rest_usage
    WHERE credential = ?4 AND resource = 'core' AND coverage_epoch = ?3 AND (
      reset_at = ?2 OR (occurred_at >= ?1 AND occurred_at < ?2)
    )
  `).get(...window)! : null;
  const { requests, ...counts } = githubRestUsageCounts(totals);
  return {
    machine: hostname(),
    recordedSince: totals.recorded_since,
    windowStartedAt,
    windowComplete,
    coverage: coverage && { startedAt: coverage.startedAt, eligible: coverage.eligible },
    localRequests: requests,
    ...counts,
    otherRequests: reading && counts.unknownChargeRequests === 0 && reading.headerless_charges === 0
      && reading.ambiguous_windows === 0 && reading.used !== null && reading.used >= counts.chargedRequests
      ? reading.used - counts.chargedRequests
      : null,
    sources: sources.map((row) => ({ source: row.source, ...githubRestUsageCounts(row) })),
    endpoints: endpoints.map((row) => ({ method: row.method, endpoint: row.endpoint, ...githubRestUsageCounts(row) })),
    history: githubRestUsageHistory(globalUsed, resetMs, credential),
  };
}

export interface GithubHotPr {
  pr: string;
  // Charged core REST calls in the last hour.
  calls: number;
  // The source that made most of them.
  source: string;
}

// Charged core REST calls that named a pull request in the last hour, hottest first.
export function githubHotPrs(nowMs = Date.now(), credential = "user"): GithubHotPr[] {
  return db.query<GithubHotPr, [string, string]>(`
    WITH by_source AS (
      SELECT pr, source, COUNT(*) AS calls
      FROM github_rest_usage
      WHERE credential = ?2 AND pr IS NOT NULL AND occurred_at >= ?1 AND resource = 'core' AND charged = 1
      GROUP BY pr, source
    ), ranked AS (
      SELECT pr, source, SUM(calls) OVER (PARTITION BY pr) AS total,
        ROW_NUMBER() OVER (PARTITION BY pr ORDER BY calls DESC, source) AS position
      FROM by_source
    )
    SELECT pr, total AS calls, source FROM ranked WHERE position = 1 ORDER BY total DESC, pr
  `).all(new Date(nowMs - HOUR_MS).toISOString(), credential);
}

export function readInboxReplica(): InboxReplica {
  return readReplicaTables(db);
}

function replicaBinding(value: unknown): SQLQueryBindings {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "bigint" || typeof value === "boolean") {
    return value;
  }
  throw new Error(`Unsupported replica value: ${typeof value}`);
}

// Returns the tables whose rows changed. A prs row counts only when it arrived or left: callers compare the rows of
// PRs that stayed, since a refresh rewrites fetched_at on every snapshot.
const replaceInboxReplicaTxn = db.transaction((snapshot: InboxReplica): Set<(typeof REPLICA_TABLES)[number]> => {
  const changed = new Set<(typeof REPLICA_TABLES)[number]>();
  // Inbox membership is authoritative, but removing/replacing a tracked row must
  // not discard the newest detail already observed by this replica.
  preservePrDetails("1", []);
  // Snapshots arrive every few seconds and mostly repeat the last one, so only changed rows are written: rewriting
  // every table blocked the server for most of each sync.
  for (const table of REPLICA_TABLES) {
    const info = db.query<{ name: string; pk: number }, []>(`PRAGMA table_info(${table})`).all();
    const columns = info.map((column) => column.name);
    const keys = info.filter((column) => column.pk > 0).sort((a, b) => a.pk - b.pk).map((column) => column.name);
    const keyOf = (row: Record<string, unknown>) => JSON.stringify(keys.map((key) => row[key]));
    const current = new Map(db.query<Record<string, unknown>, []>(`SELECT * FROM ${table}`).all().map((row) => [keyOf(row), row]));
    const upsert = db.prepare(`INSERT OR REPLACE INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`);
    const remove = db.prepare(`DELETE FROM ${table} WHERE ${keys.map((key) => `${key} = ?`).join(" AND ")}`);
    for (const row of snapshot[table]) {
      const key = keyOf(row);
      const previous = current.get(key);
      current.delete(key);
      let next = (table === "prs" && previous && String(previous.fetched_at) > String(row.fetched_at) ? previous : row) as Record<string, unknown>;
      // Creation time never changes, so a source that has not learned it (or predates the column) cannot erase it.
      if (table === "pr_index" && typeof row.created_at !== "string") {
        next = { ...row, created_at: typeof previous?.created_at === "string" ? previous.created_at : null };
      }
      const values = columns.map((column) => replicaBinding(next[column] ?? null));
      if (previous && columns.every((column, index) => previous[column] === values[index])) continue;
      upsert.run(...values);
      if (table !== "prs" || !previous) changed.add(table);
    }
    for (const row of current.values()) {
      remove.run(...keys.map((key) => replicaBinding(row[key])));
      changed.add(table);
    }
  }
  // An older source's index lacks the column even though its tracked details, now in prs, carry the time.
  db.exec(BACKFILL_PR_INDEX_CREATED_AT_SQL);
  return changed;
});

export function replaceInboxReplica(snapshot: InboxReplica): Set<(typeof REPLICA_TABLES)[number]> {
  return replaceInboxReplicaTxn(snapshot);
}
