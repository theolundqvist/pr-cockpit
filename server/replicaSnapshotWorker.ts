import { Database } from "bun:sqlite";
import type { ReplicaSnapshot } from "./replica.ts";
import { readReplicaTables, REPLICA_TABLES, replicaKeys, rowKey, type InboxReplica, type ReplicaDelta } from "./replicaTables.ts";

export type ReplicaSnapshotRequest = Pick<ReplicaSnapshot, "lastPollAt" | "failedMergeKeys" | "safeMergeApprovalEnabled"> & {
  id: number;
  databasePath: string;
  knownRevision: string | null;
  acceptsDelta: boolean;
};
// A null body means the requester already holds this revision.
export type ReplicaSnapshotResponse = { id: number; revision: string; body: Uint8Array<ArrayBuffer> | null };

declare const self: Worker;
let database: Database | null = null;

type RowHashes = Record<keyof InboxReplica, Map<string, number | bigint>>;
// What recent revisions held, so a replica on one of them gets only the rows that changed.
const served = new Map<string, RowHashes>();
const SERVED_REVISIONS = 8;

function snapshotViewerLogin(tables: InboxReplica): string | null {
  for (const row of tables.prs) {
    try {
      const parsed: unknown = JSON.parse(String(row.detail_json));
      if (parsed && typeof parsed === "object" && "viewerLogin" in parsed) {
        const login = parsed.viewerLogin;
        if (typeof login === "string" && login) return login;
      }
    } catch {}
  }
  return null;
}

self.onmessage = (event: MessageEvent<ReplicaSnapshotRequest>) => {
  const { id, databasePath, knownRevision, acceptsDelta, lastPollAt, failedMergeKeys, safeMergeApprovalEnabled } = event.data;
  database ??= new Database(databasePath, { readonly: true });
  const connection = database;
  // One read transaction, so every table comes from the same moment.
  const tables = connection.transaction(() => readReplicaTables(connection))();
  const keys = replicaKeys(connection);
  const base = acceptsDelta && knownRevision ? served.get(knownRevision) : undefined;
  const hashes = {} as RowHashes;
  const all: string[] = [];
  const changed: string[] = [];
  const removed = {} as ReplicaDelta["removed"];
  for (const table of REPLICA_TABLES) {
    const current: RowHashes[typeof table] = new Map();
    const before = base?.[table];
    const rows: string[] = [];
    const changedRows: string[] = [];
    for (const row of tables[table]) {
      const json = JSON.stringify(row);
      const key = rowKey(keys[table], row);
      const hash = Bun.hash(json);
      current.set(key, hash);
      rows.push(json);
      if (before && before.get(key) !== hash) changedRows.push(json);
    }
    hashes[table] = current;
    removed[table] = before ? [...before.keys()].filter((key) => !current.has(key)) : [];
    all.push(`"${table}":[${rows.join(",")}]`);
    changed.push(`"${table}":[${changedRows.join(",")}]`);
  }
  const settings = JSON.stringify({ viewerLogin: snapshotViewerLogin(tables), failedMergeKeys, safeMergeApprovalEnabled }).slice(0, -1);
  const content = `${settings},"tables":{${all.join(",")}}}`;
  const revision = `"${Bun.hash(content).toString(16)}"`;
  served.delete(revision);
  served.set(revision, hashes);
  if (served.size > SERVED_REVISIONS) served.delete(served.keys().next().value!);
  let body: ReplicaSnapshotResponse["body"] = null;
  if (knownRevision !== revision) {
    const delta = base && knownRevision ? { base: knownRevision, keys, removed } satisfies ReplicaDelta : undefined;
    const head = JSON.stringify({ revision, lastPollAt, delta }).slice(0, -1);
    body = Bun.gzipSync(`${head},${(delta ? `${settings},"tables":{${changed.join(",")}}}` : content).slice(1)}`);
  }
  self.postMessage({ id, revision, body } satisfies ReplicaSnapshotResponse, body ? [body.buffer] : []);
};
