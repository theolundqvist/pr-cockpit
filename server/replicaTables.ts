import type { Database } from "bun:sqlite";

export const REPLICA_TABLES = [
  "prs",
  "archived_prs",
  "pr_index",
  "pr_rank",
  "pr_merge_approvals",
  "pr_review_handoffs",
  "pr_merging_marks",
  "repo_users",
  "fixer_agents",
] as const;

export type InboxReplica = Record<(typeof REPLICA_TABLES)[number], Array<Record<string, unknown>>>;

export function readReplicaTables(database: Database): InboxReplica {
  return Object.fromEntries(REPLICA_TABLES.map((table) => [table, database.query(`SELECT * FROM ${table}`).all()])) as InboxReplica;
}
