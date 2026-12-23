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

type ReplicaTable = (typeof REPLICA_TABLES)[number];

// The rows that differ from the snapshot the replica already holds.
export type ReplicaDelta = {
  base: string;
  keys: Record<ReplicaTable, string[]>;
  removed: Record<ReplicaTable, string[]>;
};

export function rowKey(columns: string[], row: Record<string, unknown>): string {
  return JSON.stringify(columns.map((column) => row[column]));
}

export function replicaKeys(database: Database): Record<ReplicaTable, string[]> {
  return Object.fromEntries(REPLICA_TABLES.map((table) => [table, database
    .query<{ name: string; pk: number }, []>(`PRAGMA table_info(${table})`).all()
    .filter((column) => column.pk > 0).sort((a, b) => a.pk - b.pk).map((column) => column.name)])) as Record<ReplicaTable, string[]>;
}

export function applyReplicaDelta(held: InboxReplica, delta: ReplicaDelta, changed: InboxReplica): InboxReplica {
  return Object.fromEntries(REPLICA_TABLES.map((table) => {
    const rows = new Map(held[table].map((row) => [rowKey(delta.keys[table], row), row]));
    for (const key of delta.removed[table]) rows.delete(key);
    for (const row of changed[table]) rows.set(rowKey(delta.keys[table], row), row);
    return [table, [...rows.values()]];
  })) as InboxReplica;
}

export function readReplicaTables(database: Database): InboxReplica {
  return Object.fromEntries(REPLICA_TABLES.map((table) => [table, database.query(`SELECT * FROM ${table}`).all()])) as InboxReplica;
}
