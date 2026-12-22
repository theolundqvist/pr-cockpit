import { Database } from "bun:sqlite";
import type { ReplicaSnapshot } from "./replica.ts";
import { readReplicaTables, type InboxReplica } from "./replicaTables.ts";

export type ReplicaSnapshotRequest = Pick<ReplicaSnapshot, "lastPollAt" | "failedMergeKeys" | "safeMergeApprovalEnabled"> & {
  id: number;
  databasePath: string;
  knownRevision: string | null;
};
// A null body means the requester already holds this revision.
export type ReplicaSnapshotResponse = { id: number; revision: string; body: Uint8Array<ArrayBuffer> | null };

declare const self: Worker;
let database: Database | null = null;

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
  const { id, databasePath, knownRevision, lastPollAt, failedMergeKeys, safeMergeApprovalEnabled } = event.data;
  database ??= new Database(databasePath, { readonly: true });
  const connection = database;
  // One read transaction, so every table comes from the same moment.
  const tables = connection.transaction(() => readReplicaTables(connection))();
  const content = JSON.stringify({ viewerLogin: snapshotViewerLogin(tables), failedMergeKeys, safeMergeApprovalEnabled, tables });
  const revision = `"${Bun.hash(content).toString(16)}"`;
  const body = knownRevision === revision ? null
    : Bun.gzipSync(`${JSON.stringify({ revision, lastPollAt }).slice(0, -1)},${content.slice(1)}`);
  self.postMessage({ id, revision, body } satisfies ReplicaSnapshotResponse, body ? [body.buffer] : []);
};
