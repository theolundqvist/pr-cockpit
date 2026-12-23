import { reviewRoute } from "./reviewRoutes.ts";
import type { Subprocess } from "bun";
import { reconnectRendererEventClients } from "./cockpitServer.ts";
import { db, getPr, getSetting, listFailedMergeKeys, listPrs, replaceInboxReplica, setSetting, type PrRow } from "./db.ts";
import { prefetchDetailImages, setReplicaImageFetcher } from "./imageproxy.ts";
import { inboxRowChanged } from "./inboxRowChange.ts";
import { observePrNotifications } from "./notifications.ts";
import { setLastPollAt, lastPollAt } from "./poller.ts";
import { invalidateInbox, invalidatePr, publishPollCompleted } from "./rendererInvalidation.ts";
import type { ReplicaSnapshotRequest, ReplicaSnapshotResponse } from "./replicaSnapshotWorker.ts";
import { applyReplicaDelta, type InboxReplica, type ReplicaDelta } from "./replicaTables.ts";
import { configuredReplicaSshHost, pendingReviewsEnabled, readSettings, safeMergeApprovalEnabled, writeSettings } from "./settings.ts";

const SOURCE_PORT = Number(Bun.env.COCKPIT_PROXY_PORT ?? 4820);
const TUNNEL_PORT = Number(Bun.env.COCKPIT_REPLICA_LOCAL_PORT ?? 48203);
const SYNC_INTERVAL_MS = 5_000;
// A handshake with a busy source has taken 16 seconds; giving up sooner restarts it forever.
const TUNNEL_START_MS = 60_000;
// Requests and server start stop waiting sooner; the handshake goes on without them.
const TUNNEL_WAIT_MS = 5_000;
// A healthy sync ends within the tunnel wait plus the inbox fetch deadline; no success for longer means the loop stalled.
const SYNC_STALL_MS = 180_000;
// The inbox is several megabytes, which a slow connection needs a while to receive.
const INBOX_FETCH_MS = 90_000;
// Sent by replicas that can apply only the changed rows; others get the whole inbox.
const DELTA_HEADER = "x-pr-cockpit-replica-delta";
// Rows render media from the replicated PR table, so their viewer reads the same copy.
const PENDING_MUTATION_KINDS: Record<string, true> = {
  "pending-inline-comment": true,
  "edit-pending-comment": true,
  "delete-pending-comment": true,
  "discard-pending-review": true,
};
const LOCAL_API_PATHS = new Set([
  "/api/inbox",
  "/api/closed",
  "/api/pr-details",
  "/api/pr-states",
  "/api/repo-users",
  "/api/settings",
  "/api/notifications/claim",
  "/api/version",
  "/api/update",
  "/api/shutdown",
  "/api/image",
  "/api/replica/inbox",
  "/api/replica/status",
]);

// Replicas never copy the source's executable mutation queue; they mirror only which PRs' latest merge failed.
const FAILED_MERGES_SETTING = "replica_failed_merges";

export type ReplicaSnapshot = {
  revision: string;
  lastPollAt: string | null;
  viewerLogin: string | null;
  failedMergeKeys: string[];
  safeMergeApprovalEnabled: boolean;
  tables: InboxReplica;
  delta?: ReplicaDelta;
};

type ReplicaState = {
  host: string;
  connected: boolean;
  lastSyncedAt: string | null;
  lastError: string | null;
  viewerLogin: string | null;
  revision: string | null;
};

let state: ReplicaState = {
  host: "",
  connected: false,
  lastSyncedAt: null,
  lastError: null,
  viewerLogin: null,
  revision: null,
};

function isReplicaRows(value: unknown): value is Array<Record<string, unknown>> {
  return Array.isArray(value) && value.every((row) => row !== null && typeof row === "object" && !Array.isArray(row));
}

function parseReplicaSnapshot(value: unknown): ReplicaSnapshot {
  if (!value || typeof value !== "object" || !("revision" in value) || typeof value.revision !== "string"
    || !("lastPollAt" in value) || !(value.lastPollAt === null || typeof value.lastPollAt === "string")
    || !("viewerLogin" in value) || !(value.viewerLogin === null || typeof value.viewerLogin === "string")
    || !("tables" in value) || !value.tables || typeof value.tables !== "object") {
    throw new Error("Replica source returned an invalid snapshot");
  }
  // Sources predating failed-merge mirroring omit the field; their inbox still imports.
  const failedMergeKeys = "failedMergeKeys" in value ? value.failedMergeKeys : [];
  if (!Array.isArray(failedMergeKeys) || !failedMergeKeys.every((key) => typeof key === "string")) {
    throw new Error("Replica source returned invalid failed merges");
  }
  const tables = value.tables;
  if (!("prs" in tables) || !isReplicaRows(tables.prs)
    || !("archived_prs" in tables) || !isReplicaRows(tables.archived_prs)
    || !("pr_index" in tables) || !isReplicaRows(tables.pr_index)
    || !("pr_rank" in tables) || !isReplicaRows(tables.pr_rank)
    || !("repo_users" in tables) || !isReplicaRows(tables.repo_users)
    || !("fixer_agents" in tables) || !isReplicaRows(tables.fixer_agents)) {
    throw new Error("Replica source returned invalid table rows");
  }
  // Sources predating safe-merge approval omit the flag and table; they cannot hold consent.
  const safeMergeApproval = "safeMergeApprovalEnabled" in value ? value.safeMergeApprovalEnabled : false;
  if (typeof safeMergeApproval !== "boolean") throw new Error("Replica source returned an invalid merge approval setting");
  const mergeApprovals = "pr_merge_approvals" in tables ? tables.pr_merge_approvals : [];
  if (!isReplicaRows(mergeApprovals)) throw new Error("Replica source returned invalid merge approvals");
  // Sources predating review handoffs omit the table; none of their PRs is marked.
  const reviewHandoffs = "pr_review_handoffs" in tables ? tables.pr_review_handoffs : [];
  if (!isReplicaRows(reviewHandoffs)) throw new Error("Replica source returned invalid review handoffs");
  const mergingMarks = "pr_merging_marks" in tables ? tables.pr_merging_marks : [];
  if (!isReplicaRows(mergingMarks)) throw new Error("Replica source returned invalid merging marks");
  return {
    revision: value.revision,
    lastPollAt: value.lastPollAt,
    viewerLogin: value.viewerLogin,
    failedMergeKeys,
    safeMergeApprovalEnabled: safeMergeApproval,
    tables: {
      prs: tables.prs,
      archived_prs: tables.archived_prs,
      pr_index: tables.pr_index,
      pr_rank: tables.pr_rank,
      pr_merge_approvals: mergeApprovals,
      pr_review_handoffs: reviewHandoffs,
      pr_merging_marks: mergingMarks,
      repo_users: tables.repo_users,
      fixer_agents: tables.fixer_agents,
    },
    delta: "delta" in value ? value.delta as ReplicaDelta : undefined,
  };
}

type Tunnel = { process: Subprocess<"ignore", "ignore", "pipe">; ready: Promise<void> };
let tunnel: Tunnel | null = null;
// Why the last tunnel failed to come up, until one does. Only the sync loop retries an unreachable source.
let tunnelFailure: Error | null = null;
// Failed syncs since the last success; an unreachable source fails every sync, so only an outage's first is logged.
let syncFailures = 0;
let syncTimer: Timer | null = null;
let syncInFlight: Promise<void> | null = null;
// The source's rows at state.revision, which the next delta builds on.
let heldTables: InboxReplica | null = null;
let sourceEvents: WebSocket | null = null;

export function replicaSshHost(): string {
  return configuredReplicaSshHost();
}

export function replicaEnabled(): boolean {
  return replicaSshHost().length > 0;
}

export function replicaViewerLogin(): string | null {
  return state.viewerLogin;
}

export function replicaStatus(): ReplicaState {
  if (state.connected && state.lastSyncedAt && Date.now() - Date.parse(state.lastSyncedAt) > SYNC_STALL_MS) {
    return { ...state, connected: false, lastError: `no successful sync since ${state.lastSyncedAt}` };
  }
  return { ...state };
}

export function replicaFailedMergeKeys(): Set<string> {
  return new Set(JSON.parse(getSetting(FAILED_MERGES_SETTING) ?? "[]") as string[]);
}

function sourceUrl(path: string): string {
  return `http://127.0.0.1:${TUNNEL_PORT}${path}`;
}

export function sourceChangesUrl(scope: string): string | null {
  return replicaEnabled() ? sourceUrl(`/api/events?scope=${encodeURIComponent(scope)}`).replace("http:", "ws:") : null;
}

function ensureSourceEvents(): void {
  if (sourceEvents) return;
  const socket = new WebSocket(sourceUrl("/api/events").replace("http:", "ws:"));
  sourceEvents = socket;
  socket.addEventListener("open", () => {
    if (sourceEvents !== socket) return;
    reconnectRendererEventClients();
  });
  socket.addEventListener("message", (message) => {
    if (sourceEvents !== socket) return;
    let event: unknown;
    try {
      event = JSON.parse(String(message.data));
    } catch {
      return;
    }
    // Detail reads use the source cache, committed before this event.
    if (event && typeof event === "object" && "type" in event && event.type === "pr"
      && "repo" in event && typeof event.repo === "string"
      && "number" in event && typeof event.number === "number" && Number.isSafeInteger(event.number)) {
      invalidatePr(event.repo, event.number);
    }
  });
  socket.addEventListener("error", () => socket.close());
  socket.addEventListener("close", () => {
    if (sourceEvents === socket) sourceEvents = null;
  });
}

async function waitForTunnel(process: Subprocess<"ignore", "ignore", "pipe">): Promise<void> {
  let failure: unknown = null;
  const deadline = Date.now() + TUNNEL_START_MS;
  while (Date.now() < deadline) {
    if (process.exitCode !== null) throw new Error(`SSH tunnel exited with code ${process.exitCode}`);
    try {
      const response = await fetch(sourceUrl("/healthz"), { signal: AbortSignal.timeout(1_000) });
      if (response.ok) return;
      failure = new Error(`source health returned ${response.status}`);
    } catch (error) {
      failure = error;
    }
    await Bun.sleep(100);
  }
  throw failure instanceof Error ? failure : new Error("SSH tunnel did not become ready");
}

// Requests share the starting tunnel's readiness: one that skipped ahead of it would be refused and kill it. While the
// source is unreachable, a request fails at once instead of waiting out another start; the sync loop retries it.
async function ensureTunnel(retry = false): Promise<Tunnel> {
  if (tunnelFailure && !retry) throw tunnelFailure;
  if (!tunnel || tunnel.process.exitCode !== null) tunnel = startTunnel();
  const current = tunnel;
  if (retry) {
    await current.ready;
    return current;
  }
  const { promise: expired, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    tunnelFailure = new Error("SSH tunnel is still connecting");
    reject(tunnelFailure);
  }, TUNNEL_WAIT_MS);
  try {
    await Promise.race([current.ready, expired]);
  } finally {
    clearTimeout(timer);
  }
  return current;
}

function startTunnel(): Tunnel {
  const host = replicaSshHost();
  if (!host) throw new Error("No replica SSH host configured");
  const process = Bun.spawn([
    "ssh",
    "-o", "BatchMode=yes",
    "-o", "ExitOnForwardFailure=yes",
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=3",
    "-N",
    "-L", `127.0.0.1:${TUNNEL_PORT}:127.0.0.1:${SOURCE_PORT}`,
    host,
  ], { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  const current: Tunnel = {
    process,
    ready: waitForTunnel(process).then(() => {
      tunnelFailure = null;
      state = { ...state, host, connected: true, lastError: null };
    }, (error) => {
      tunnelFailure = error instanceof Error ? error : new Error(String(error));
      dropTunnel(current);
      throw error;
    }),
  };
  // A request may have stopped waiting; the sync loop logs the failure.
  current.ready.catch(() => {});
  process.exited.then(async (code) => {
    const error = (await new Response(process.stderr).text()).trim();
    if (tunnel !== current) return;
    state = { ...state, connected: false, lastError: error || `SSH tunnel exited with code ${code}` };
    tunnel = null;
  });
  return current;
}

// ssh can outlive its local forward (a hung reconnect), so a failed source request replaces the tunnel it used,
// never a newer one another request already started. A timeout only means the link is slow, and reconnecting over it is
// slower still; ssh's own keepalive ends a dead connection.
function dropTunnel(used: Tunnel | null, error?: unknown): void {
  if (!used || tunnel !== used) return;
  if (error instanceof Error && error.name === "TimeoutError") return;
  used.process.kill();
  tunnel = null;
}

// Returns whether the inbox changed: the source refreshes some PR every few seconds, mostly finding nothing new.
export function importInboxReplica(tables: InboxReplica): boolean {
  const previousPrs = new Map<string, PrRow | null>();
  for (const row of tables.prs) {
    if (typeof row.repo === "string" && typeof row.number === "number") {
      previousPrs.set(`${row.repo}\0${row.number}`, getPr(row.repo, row.number));
    }
  }
  let inboxChanged = replaceInboxReplica(tables).size > 0;
  for (const row of tables.prs) {
    if (typeof row.repo !== "string" || typeof row.number !== "number") continue;
    const next = getPr(row.repo, row.number);
    if (!next) continue;
    const previous = previousPrs.get(`${row.repo}\0${row.number}`) ?? null;
    observePrNotifications(previous, next);
    if (previous && inboxRowChanged(previous, next)) inboxChanged = true;
    if (previous?.detail_json !== next.detail_json) {
      prefetchDetailImages(JSON.parse(next.detail_json));
      invalidatePr(row.repo, row.number);
    }
  }
  return inboxChanged;
}

async function syncReplica(): Promise<void> {
  if (syncInFlight) return syncInFlight;
  syncInFlight = (async () => {
    let used: Tunnel | null = null;
    try {
      used = await ensureTunnel(true);
      ensureSourceEvents();
      const headers = new Headers();
      if (state.revision) {
        headers.set("if-none-match", state.revision);
        headers.set(DELTA_HEADER, "1");
      }
      const response = await fetch(sourceUrl("/api/replica/inbox"), {
        headers,
        signal: AbortSignal.timeout(INBOX_FETCH_MS),
      });
      if (response.status === 304) {
        const sourceLastPollAt = response.headers.get("x-pr-cockpit-last-poll-at") || null;
        setLastPollAt(sourceLastPollAt);
        state = { ...state, connected: true, lastSyncedAt: new Date().toISOString(), lastError: null };
        logSyncRecovery();
        if (sourceLastPollAt) publishPollCompleted(sourceLastPollAt);
        return;
      }
      if (!response.ok) throw new Error(`replica source returned ${response.status}: ${await response.text()}`);
      const snapshot = parseReplicaSnapshot(await response.json());
      if (snapshot.delta) snapshot.tables = applyReplicaDelta(heldTables!, snapshot.delta, snapshot.tables);
      // The source owns merge consent; its flag lands before its rows so a local clear never erases them.
      const mergeConsentChanged = safeMergeApprovalEnabled() !== snapshot.safeMergeApprovalEnabled;
      if (mergeConsentChanged) writeSettings({ safe_merge_approval_enabled: snapshot.safeMergeApprovalEnabled });
      const failedMerges = JSON.stringify(snapshot.failedMergeKeys);
      const failedMergesChanged = getSetting(FAILED_MERGES_SETTING) !== failedMerges;
      const rowsChanged = importInboxReplica(snapshot.tables);
      if (failedMergesChanged) setSetting(FAILED_MERGES_SETTING, failedMerges);
      setLastPollAt(snapshot.lastPollAt);
      const inboxChanged = rowsChanged || mergeConsentChanged || failedMergesChanged || state.viewerLogin !== snapshot.viewerLogin;
      state = {
        host: replicaSshHost(),
        connected: true,
        lastSyncedAt: new Date().toISOString(),
        lastError: null,
        viewerLogin: snapshot.viewerLogin,
        revision: snapshot.revision,
      };
      heldTables = snapshot.tables;
      logSyncRecovery();
      if (inboxChanged) invalidateInbox();
      if (snapshot.lastPollAt) publishPollCompleted(snapshot.lastPollAt);
    } catch (error) {
      dropTunnel(used, error);
      state = { ...state, connected: false, lastError: error instanceof Error ? error.message : String(error) };
      if (syncFailures++ === 0) console.error(`replica sync failed for ${replicaSshHost()}; retrying every ${SYNC_INTERVAL_MS / 1000}s:`, error);
    }
  })().finally(() => {
    syncInFlight = null;
  });
  return syncInFlight;
}

function logSyncRecovery(): void {
  if (syncFailures === 0) return;
  console.error(`replica sync for ${replicaSshHost()} recovered after ${syncFailures} failed attempts`);
  syncFailures = 0;
}

// Replicas only mirror the source's merge-approval flag: change it at the source and accept only the value the
// source confirms. The confirmed value lands (clearing local consent on disable) once no older snapshot can still
// import, and a full re-import follows so a concurrent source change is never hidden behind a matching ETag.
export async function setSourceSafeMergeApproval(enabled: boolean): Promise<void> {
  await ensureTunnel();
  const response = await fetch(sourceUrl("/api/settings"), {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ safe_merge_approval_enabled: enabled }),
    signal: AbortSignal.timeout(60_000),
  });
  const settings: unknown = await response.json().catch(() => null);
  if (!response.ok || !settings || typeof settings !== "object" || !("safe_merge_approval_enabled" in settings)
    || settings.safe_merge_approval_enabled !== enabled) {
    throw new Error(`PR Cockpit source ${replicaSshHost()} did not ${enabled ? "enable" : "disable"} safe merge approval`);
  }
  if (syncInFlight) await syncInFlight;
  writeSettings({ safe_merge_approval_enabled: enabled });
  state = { ...state, revision: null };
  await syncReplica();
}

export async function startReplicaSync(): Promise<() => void> {
  const host = replicaSshHost();
  state = { ...state, host };
  setReplicaImageFetcher(async (raw) => {
    await ensureTunnel();
    return fetch(sourceUrl(`/api/image?url=${encodeURIComponent(raw)}`), {
      signal: AbortSignal.timeout(60_000),
    });
  });
  for (const row of listPrs()) prefetchDetailImages(JSON.parse(row.detail_json));
  await Promise.race([syncReplica(), Bun.sleep(TUNNEL_WAIT_MS)]);
  syncTimer = setInterval(() => void syncReplica(), SYNC_INTERVAL_MS);
  return () => {
    setReplicaImageFetcher(null);
    if (syncTimer) clearInterval(syncTimer);
    syncTimer = null;
    sourceEvents?.close();
    sourceEvents = null;
    tunnel?.process.kill();
    tunnel = null;
  };
}

let snapshotWorker: Worker | null = null;
let snapshotSequence = 0;
const pendingSnapshots = new Map<number, PromiseWithResolvers<ReplicaSnapshotResponse>>();

// Each sync reads, hashes and compresses every inbox row (17 MB on a busy source), which froze all other
// requests for a third of a second every five seconds, so a worker with its own read connection does it.
function buildReplicaSnapshot(request: Omit<ReplicaSnapshotRequest, "id">): Promise<ReplicaSnapshotResponse> {
  if (!snapshotWorker) {
    const worker = new Worker(new URL("./replicaSnapshotWorker.ts", import.meta.url).href);
    worker.onmessage = (event: MessageEvent<ReplicaSnapshotResponse>) => {
      pendingSnapshots.get(event.data.id)?.resolve(event.data);
      pendingSnapshots.delete(event.data.id);
    };
    worker.onerror = (event) => {
      worker.terminate();
      snapshotWorker = null;
      for (const pending of pendingSnapshots.values()) pending.reject(new Error(`Replica snapshot failed: ${event.message}`));
      pendingSnapshots.clear();
    };
    worker.unref();
    snapshotWorker = worker;
  }
  const id = ++snapshotSequence;
  const pending = Promise.withResolvers<ReplicaSnapshotResponse>();
  pendingSnapshots.set(id, pending);
  snapshotWorker.postMessage({ id, ...request } satisfies ReplicaSnapshotRequest);
  return pending.promise;
}

export async function replicaSnapshotResponse(request: Request): Promise<Response> {
  if (replicaEnabled()) return Response.json({ error: "A replica cannot serve as a replica source" }, { status: 409 });
  const polledAt = lastPollAt;
  const { revision, body } = await buildReplicaSnapshot({
    databasePath: db.filename,
    knownRevision: request.headers.get("if-none-match"),
    acceptsDelta: request.headers.has(DELTA_HEADER),
    lastPollAt: polledAt,
    failedMergeKeys: [...listFailedMergeKeys()],
    safeMergeApprovalEnabled: safeMergeApprovalEnabled(),
  });
  const headers = { etag: revision, "x-pr-cockpit-last-poll-at": polledAt ?? "" };
  return body ? new Response(body, { headers: { ...headers, "content-encoding": "gzip" } }) : new Response(null, { status: 304, headers });
}

export function isLocalReplicaRequest(request: Request, url: URL): boolean {
  if (url.pathname === "/api/inbox" && request.headers.get("x-pr-cockpit-cli") === "1") return false;
  // Embedded rows can include untracked details, which only the source retains.
  if (url.pathname === "/api/pr-details" && url.searchParams.get("rows") === "1") return false;
  const review = reviewRoute(url.pathname);
  if (LOCAL_API_PATHS.has(url.pathname) || review?.resource === "media") return true;
  // Prefetch asks for what is already held, and every open inbox PR is held here.
  if (review && !review.agent && review.resource === "" && url.searchParams.get("prefetch") === "1"
    && request.method === "GET" && getPr(review.repo, review.num)) return true;
  if (url.pathname === "/api/pr-index" && !url.searchParams.has("keys")) return true;
  if (url.pathname.startsWith("/api/tmux/")) return true;
  if (url.pathname === "/api/switch-branch") return true;
  return request.method === "OPTIONS";
}

export async function proxyReplicaRequest(request: Request, url: URL): Promise<Response | null> {
  if (!replicaEnabled() || !url.pathname.startsWith("/api/") || isLocalReplicaRequest(request, url)) return null;
  const pendingEnabled = pendingReviewsEnabled();
  if (reviewRoute(url.pathname)?.resource === "pending-review" && !pendingEnabled) return Response.json({ review: null });
  if (request.method === "POST" && url.pathname === "/api/mutations" && !pendingEnabled) {
    const body: unknown = await request.clone().json().catch(() => null);
    const payload = body && typeof body === "object" && "payload" in body ? body.payload : null;
    if (payload && typeof payload === "object" && "kind" in payload && typeof payload.kind === "string"
      && (PENDING_MUTATION_KINDS[payload.kind] || (payload.kind === "review-verdict" && "pendingReviewId" in payload))) {
      return Response.json({ error: "pending reviews are disabled" }, { status: 400 });
    }
  }
  let used: Tunnel | null = null;
  try {
    used = await ensureTunnel();
    const headers = new Headers(request.headers);
    headers.delete("host");
    if (pendingEnabled) headers.set("x-pr-cockpit-replica-pending-reviews", "1");
    // Release status settings belong to the replica; its source reads GitHub with them.
    if (url.pathname === "/api/release-status") headers.set("x-pr-cockpit-replica-release-status", JSON.stringify(readSettings().release_status));
    const upstream = await fetch(sourceUrl(`${url.pathname}${url.search}`), {
      method: request.method,
      headers,
      body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
      redirect: "manual",
      signal: AbortSignal.timeout(60_000),
    });
    if (upstream.ok && request.method === "GET" && reviewRoute(url.pathname)?.resource === "") {
      upstream.clone().json().then(prefetchDetailImages)
        .catch((error) => console.error(`replica image prefetch failed for ${url.pathname}:`, error));
    }
    const response = new Response(upstream.body, { status: upstream.status, headers: upstream.headers });
    if (upstream.ok && request.method !== "GET" && request.method !== "HEAD") void syncReplica();
    return response;
  } catch (error) {
    dropTunnel(used, error);
    state = { ...state, connected: false, lastError: error instanceof Error ? error.message : String(error) };
    return Response.json({ error: `PR Cockpit source ${replicaSshHost()} is unavailable` }, { status: 503 });
  }
}
