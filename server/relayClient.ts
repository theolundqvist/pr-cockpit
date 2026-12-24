import { getCachedPrDetail, getPr, getSetting, openPrNumbersForBranch, recordPrWebhookActivity, setSetting } from "./db.ts";
import type { PrDetail, PrDetailScope } from "./review.ts";
import { cachedViewer, ghToken, type GithubViewer } from "./github.ts";
import { withGithubUsageSource } from "./githubUsage.ts";
import { backgroundPollAllowed, pollOnce, refreshPr, trackedRepos } from "./poller.ts";
import { isGitLab } from "../shared/repository.ts";
import { createPollRequester, prDetailScopeForEvent, refreshPrFromEvent } from "./eventRefresh.ts";
import { relayConfig } from "./settings.ts";
import { ingestActionsState, type CompactJob, type CompactRun } from "./runLogs.ts";
import { watchForWake } from "./wake.ts";
import { refreshCachedPrDetail } from "./cachedPrDetail.ts";
import { prsViewedRecently, prViewedRecently } from "./recentPrViews.ts";
import { forwarderCoveredSince } from "./forwarders.ts";
import { setWebhookCoverage } from "./webhookCoverage.ts";
import { relayAnchors, relayCapability, type RelayAnchors, type RelayCapability } from "./relayAnchors.ts";
import { relayInstallId } from "./usageStats.ts";

const POLL_MS = 5_000;
const ERROR_BACKOFF_MS = 60_000;
const FULL_POLL_DEBOUNCE_MS = 30_000;
const STREAM_BACKOFF_MAX_MS = 30_000;
const RELAY_PING_INTERVAL_MS = 20_000;
const RELAY_SILENCE_TIMEOUT_MS = 45_000;
const SESSION_PROOF_LIMIT = 50;

export interface RelayMarker {
  seq: number;
  ts: number;
  repo: string;
  number: number | null;
  event: string;
  // Full Git ref of a push (refs/heads/…, refs/tags/…); absent from other events and older relays.
  ref?: string;
  run?: CompactRun;
  job?: CompactJob;
}

interface RelayPollDependencies {
  fetcher?: typeof fetch;
  ingest?: typeof ingestActionsState;
  requestFullPoll?: () => void;
  viewedRecently?: typeof prViewedRecently;
  refreshViewedPr?: typeof refreshCachedPrDetail;
  backgroundAllowed?: typeof backgroundPollAllowed;
}

interface RelayWebSocket {
  addEventListener(type: "open", listener: () => void, options?: { once?: boolean }): void;
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  addEventListener(type: "close", listener: (event: { code: number; reason: string }) => void, options?: { once?: boolean }): void;
  addEventListener(type: "error", listener: () => void, options?: { once?: boolean }): void;
  addEventListener(type: "pong", listener: () => void): void;
  close(): void;
  ping?(): void;
}

interface RelayStreamDependencies extends RelayPollDependencies {
  fullPoll?: typeof pollOnce;
  keepalive?: { pingIntervalMs: number; silenceTimeoutMs: number };
  socket?: (url: string) => RelayWebSocket;
  onOpen?: () => void;
  // Absent outside anchor sessions, where the relay never rotates anything.
  onRotate?: (repo: string) => void;
  expectedClose?: () => boolean;
}

interface RelayClientDependencies extends RelayStreamDependencies {
  token?: typeof ghToken;
  repos?: typeof trackedRepos;
  now?: () => number;
  anchors?: RelayAnchors;
  viewer?: typeof cachedViewer;
}

type RelayFrame =
  | { type: "ready"; latest: number }
  | { type: "marker"; marker: RelayMarker }
  | { type: "reset"; latest: number }
  | { type: "rotate"; repo: string };

type RelaySession = { ticket: string; expiresAt: number; repos: Record<string, boolean> };

const RELAY_CURSOR_KEY = "relay_cursor";
let backoffUntil = 0;
let lastOkAt: number | null = null;
let lastEventAt: number | null = null;
let lastError: string | null = null;
// Markers are replayed from the persisted cursor, so coverage holds from the moment the relay is
// reachable until it fails. A repository counts once the relay proves it delivers for it: the
// stream session names it, or a legacy poll returned one of its markers.
let relayCoveredSince: number | null = null;
let relayCovered = new Map<string, number>();
// Coverage a dropped stream had. A rotated anchor, an expired ticket or a network drop reopens the
// stream; coverage returns once the replay reaches what the relay held when the new one opened.
let suspendedCoverage = new Map<string, number>();
let replayUntil: number | null = null;

export function relayStatus(): { lastOkAt: number | null; lastEventAt: number | null; lastError: string | null } {
  return { lastOkAt, lastEventAt, lastError };
}

function relayLive(at: number, repos?: Iterable<string>): void {
  relayCoveredSince ??= at;
  if (repos) relayCovered = new Map(Array.from(repos, (repo) => [repo, at]));
}

function relayLost(): void {
  relayCoveredSince = null;
  relayCovered = new Map();
  suspendedCoverage = new Map();
  replayUntil = null;
}

function relaySuspended(): void {
  const suspended = new Map([...relayCovered, ...suspendedCoverage]);
  relayLost();
  suspendedCoverage = suspended;
}

function resumeCoverage(cursor: number | null): void {
  if (replayUntil === null || cursor === null || cursor < replayUntil) return;
  for (const [repo, since] of suspendedCoverage) if (relayCovered.has(repo)) relayCovered.set(repo, since);
  suspendedCoverage = new Map();
  replayUntil = null;
}

// Earliest moment since which every webhook for the repository has reached pr_webhook_activity.
export function webhookCoveredSince(repo: string): number | null {
  const relay = relayCovered.get(repo) ?? null;
  const forwarder = forwarderCoveredSince(repo);
  if (relay === null || forwarder === null) return relay ?? forwarder;
  return Math.min(relay, forwarder);
}

setWebhookCoverage(webhookCoveredSince);

const requestFullPoll = createPollRequester(
  () => pollOnce(),
  FULL_POLL_DEBOUNCE_MS,
  (error) => console.error("relay-triggered poll failed:", error),
);

// Events that can put a PR into the viewer's queue: opening it, requesting a review, assigning,
// or mentioning. The PR is not cached yet, so only the involves:@me search can place it.
const QUEUE_MEMBERSHIP_EVENTS = new Set([
  "pull_request",
  "pull_request_review",
  "pull_request_review_comment",
  "pull_request_review_thread",
  "issue_comment",
]);

function persistedCursor(): number | null {
  const raw = getSetting(RELAY_CURSOR_KEY);
  if (raw === null) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function saveCursor(value: number): void {
  setSetting(RELAY_CURSOR_KEY, String(value));
}

// Tracked PRs refresh through the inbox; others only while the user is viewing their cached detail.
function refreshMarkedPr(repo: string, number: number, scope: PrDetailScope, tracked: boolean, deps: RelayPollDependencies): void {
  const allowed = deps.backgroundAllowed ?? backgroundPollAllowed;
  const refreshViewed = deps.refreshViewedPr ?? refreshCachedPrDetail;
  void refreshPrFromEvent(repo, number, scope, async (targetRepo, targetNumber, targetScope) => {
    if (!await allowed(targetRepo)) return;
    if (tracked) await refreshPr(targetRepo, targetNumber, "relay", targetScope);
    else await refreshViewed(targetRepo, targetNumber, "relay", targetScope);
  }).catch((error) => console.error(`relay-triggered refresh failed for ${repo}#${number}:`, error));
}

// A base push changes mergeability without moving head, updated time, or CI, which is all the poll compares.
function refreshBranchPrs(repo: string, branch: string, event: string, deps: RelayPollDependencies): void {
  const tracked = new Set(openPrNumbersForBranch(repo, branch));
  const viewed = prsViewedRecently(repo).filter((number) => {
    if (tracked.has(number) || getPr(repo, number) !== null) return false;
    const cached = getCachedPrDetail(repo, number);
    if (cached === null) return false;
    const detail = JSON.parse(cached.detail_json) as Pick<PrDetail, "state" | "baseRefName" | "headRefName">;
    return detail.state === "OPEN" && (detail.baseRefName === branch || detail.headRefName === branch);
  });
  const receivedAt = new Date().toISOString();
  const scope = prDetailScopeForEvent(event);
  for (const number of tracked) {
    recordPrWebhookActivity(repo, number, receivedAt, scope);
    refreshMarkedPr(repo, number, scope, true, deps);
  }
  for (const number of viewed) {
    recordPrWebhookActivity(repo, number, receivedAt, scope);
    refreshMarkedPr(repo, number, scope, false, deps);
  }
}

async function processMarker(marker: RelayMarker, deps: RelayPollDependencies = {}): Promise<void> {
  const ingest = deps.ingest ?? ingestActionsState;
  if (relayCoveredSince !== null && !relayCovered.has(marker.repo)) relayCovered.set(marker.repo, relayCoveredSince);
  if (marker.run || marker.job) {
    // Log downloads for a watched PR would otherwise hold every later marker, including the
    // check and review events that refresh what the user is looking at.
    await withGithubUsageSource("relay", () => ingest(marker.repo, { run: marker.run, job: marker.job }, undefined, "background"));
  } else if (marker.number === null) {
    // Only relays that forward the pushed ref allow targeting; tag and other ref pushes move no PR branch.
    if (marker.event !== "push" || typeof marker.ref !== "string") {
      (deps.requestFullPoll ?? requestFullPoll)();
    } else if (marker.ref.startsWith("refs/heads/") && marker.ref.length > "refs/heads/".length) {
      refreshBranchPrs(marker.repo, marker.ref.slice("refs/heads/".length), marker.event, deps);
    }
  } else {
    recordPrWebhookActivity(marker.repo, marker.number, new Date().toISOString(), prDetailScopeForEvent(marker.event));
    if (getPr(marker.repo, marker.number) !== null) {
      refreshMarkedPr(marker.repo, marker.number, prDetailScopeForEvent(marker.event), true, deps);
    } else {
      // Not in the inbox, but open (or recently opened) in the app: without this its detail
      // stayed up to five minutes stale, and a reload inside that window showed the same snapshot.
      if ((deps.viewedRecently ?? prViewedRecently)(marker.repo, marker.number)) {
        refreshMarkedPr(marker.repo, marker.number, prDetailScopeForEvent(marker.event), false, deps);
      }
      if (QUEUE_MEMBERSHIP_EVENTS.has(marker.event)) (deps.requestFullPoll ?? requestFullPoll)();
    }
  }
  saveCursor(marker.seq);
}

export async function pollRelayOnce(
  url: string,
  token: string,
  deps: RelayPollDependencies = {},
): Promise<number> {
  const fetcher = deps.fetcher ?? fetch;
  const cursor = persistedCursor();
  const since = cursor === null ? "" : `?since=${cursor}`;
  const res = await fetcher(`${url}/events${since}`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(4_000),
  });
  if (!res.ok) throw new Error(`relay responded ${res.status}`);
  const { latest, events } = (await res.json()) as { latest: number; events: RelayMarker[] };
  if (cursor === null) {
    saveCursor(latest);
    return 0;
  }

  const refreshed = new Set<string>();
  for (const marker of events) {
    const key = !marker.run && !marker.job && marker.number !== null ? `${marker.repo}#${marker.number}` : null;
    if (key !== null && refreshed.has(key)) {
      saveCursor(marker.seq);
      continue;
    }
    if (key !== null) refreshed.add(key);
    await processMarker(marker, deps);
  }
  saveCursor(latest);
  return events.length;
}

export async function createRelaySession(
  url: string,
  token: string,
  repos: string[],
  fetcher: typeof fetch = fetch,
): Promise<RelaySession> {
  const response = await fetcher(`${url}/session`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ repos }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`relay session responded ${response.status}`);
  return await response.json() as RelaySession;
}

// Resolves null when the relay accepted none of the proofs.
async function createAnchorSession(
  url: string,
  proofs: Record<string, string>,
  user: GithubViewer | null,
  fetcher: typeof fetch = fetch,
): Promise<RelaySession | null> {
  const response = await fetcher(`${url}/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ proofs, install: relayInstallId(), ...(user ? { user } : {}) }),
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status === 403) return null;
  if (!response.ok) throw new Error(`relay session responded ${response.status}`);
  return await response.json() as RelaySession;
}

function streamUrl(url: string, ticket: string, cursor: number | null): string {
  const target = new URL(`${url}/stream`);
  target.protocol = target.protocol === "https:" ? "wss:" : "ws:";
  target.searchParams.set("ticket", ticket);
  if (cursor !== null) target.searchParams.set("since", String(cursor));
  return target.href;
}

async function frameText(data: unknown): Promise<string> {
  if (typeof data === "string") return data;
  if (data instanceof Blob) return await data.text();
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) return new TextDecoder().decode(data);
  throw new Error("relay sent an unsupported WebSocket frame");
}

export async function streamRelayOnce(
  url: string,
  ticket: string,
  deps: RelayStreamDependencies = {},
): Promise<void> {
  const fullPoll = deps.fullPoll ?? pollOnce;
  const socket = (deps.socket ?? ((target) => new WebSocket(target)))(streamUrl(url, ticket, persistedCursor()));

  const keepalive = deps.keepalive ?? { pingIntervalMs: RELAY_PING_INTERVAL_MS, silenceTimeoutMs: RELAY_SILENCE_TIMEOUT_MS };

  return await new Promise<void>((resolve, reject) => {
    let opened = false;
    let socketFailed = false;
    let settled = false;
    let queue = Promise.resolve();
    let lastHeardAt = Date.now();
    const heard = () => {
      lastHeardAt = Date.now();
      lastOkAt = lastHeardAt;
    };
    const settle = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearInterval(keepaliveTimer);
      queue.then(() => error ? reject(error) : resolve(), reject);
    };
    // After sleep or a network change the TCP connection can be dead without either side
    // closing it: no close event ever fires and markers silently stop. The relay answers pings,
    // so a stream that stays silent past a few ping rounds is abandoned and reopened.
    const keepaliveTimer = setInterval(() => {
      if (!opened || settled) return;
      const silentMs = Date.now() - lastHeardAt;
      if (silentMs >= keepalive.silenceTimeoutMs) {
        settle(new Error(`relay WebSocket went silent for ${Math.round(silentMs / 1000)}s`));
        socket.close();
        return;
      }
      socket.ping?.();
    }, keepalive.pingIntervalMs);

    socket.addEventListener("open", () => {
      opened = true;
      heard();
      lastError = null;
      deps.onOpen?.();
    }, { once: true });
    socket.addEventListener("pong", heard);
    socket.addEventListener("message", (event) => {
      heard();
      queue = queue.then(async () => {
        const frame = JSON.parse(await frameText(event.data)) as RelayFrame;
        if (frame.type === "ready") {
          if (persistedCursor() === null) saveCursor(frame.latest);
          replayUntil = frame.latest;
          resumeCoverage(persistedCursor());
          return;
        }
        if (frame.type === "reset") {
          await fullPoll();
          saveCursor(frame.latest);
          // Markers past the relay's backlog are gone, so details fetched before now saw no event.
          suspendedCoverage = new Map();
          if (relayCoveredSince !== null) {
            relayCoveredSince = Date.now();
            for (const repo of relayCovered.keys()) relayCovered.set(repo, relayCoveredSince);
          }
          return;
        }
        if (frame.type === "rotate") {
          if (!deps.onRotate) return;
          deps.onRotate(frame.repo);
          // The push behind a rotation can change the merge state of every PR based on that branch.
          void fullPoll().catch((error) => console.error("poll after a base push failed:", error));
          // A fresh session re-proves the repository; the persisted cursor replays what follows.
          settle();
          socket.close();
          return;
        }
        if (frame.type !== "marker") throw new Error("relay sent an unsupported frame");
        await processMarker(frame.marker, deps);
        resumeCoverage(frame.marker.seq);
        lastEventAt = Date.now();
      }).catch((error) => {
        socket.close();
        throw error;
      });
    });
    socket.addEventListener("error", () => {
      socketFailed = true;
    }, { once: true });
    socket.addEventListener("close", (event) => {
      if (deps.expectedClose?.()) {
        settle();
        return;
      }
      const code = Number.isInteger(event?.code) ? event.code : 1005;
      const closeReason = event?.reason?.trim().replace(/\s+/g, " ").slice(0, 256);
      if (opened && code === 1008 && closeReason === "authorization expired") {
        settle();
        return;
      }
      const reason = closeReason ? `, reason=${closeReason}` : "";
      const state = opened ? "closed" : socketFailed ? "failed to open" : "closed before opening";
      settle(new Error(`relay WebSocket ${state} (code=${code}${reason})`));
    }, { once: true });
  });
}

class RelayConnection {
  private url = "";
  private mode: "unknown" | RelayCapability = "unknown";
  private stream: RelayWebSocket | null = null;
  private running = false;
  private generation = 0;
  private reconnectAt = 0;
  private reconnectAttempt = 0;
  private repoSignature = "";

  constructor(private readonly deps: RelayClientDependencies = {}) {}

  private get streaming(): boolean {
    return this.mode === "websocket" || this.mode === "anchors";
  }

  private dropStream(): void {
    this.generation++;
    this.stream?.close();
    this.stream = null;
    this.running = false;
    this.repoSignature = "";
    this.reconnectAt = 0;
    this.reconnectAttempt = 0;
  }

  // A stream opened before the machine slept is presumed dead; the next tick opens a fresh one
  // and replays everything after the persisted cursor.
  reconnect(): void {
    if (this.streaming) {
      this.dropStream();
      relaySuspended();
    }
    backoffUntil = 0;
  }

  async tick(url: string): Promise<void> {
    const now = this.deps.now ?? Date.now;
    let sessionRepos: string[] | null = null;
    if (url !== this.url) {
      this.url = url;
      this.mode = "unknown";
      this.dropStream();
      relayLost();
    }
    if (!url) return;
    if (this.streaming && this.running) {
      sessionRepos = (await (this.deps.repos ?? trackedRepos)()).filter((repo) => !isGitLab(repo));
      const signature = [...new Set(sessionRepos)].sort().join("\n");
      if (signature === this.repoSignature) return;
      this.dropStream();
      relaySuspended();
    } else if (this.running) {
      return;
    }

    if (now() < (this.mode === "legacy" ? backoffUntil : this.reconnectAt)) return;
    const generation = this.generation;
    this.running = true;
    try {
      // Re-read before every use of the token: a relay that has since offered token-free access
      // must not receive it again.
      if (this.mode !== "anchors") {
        const mode = await relayCapability(url, this.deps.fetcher);
        if (generation !== this.generation) return;
        if (mode !== this.mode) relayLost();
        this.mode = mode;
      }
      if (this.mode === "legacy") {
        const token = await (this.deps.token ?? ghToken)();
        const eventCount = await pollRelayOnce(url, token, this.deps);
        lastOkAt = now();
        lastError = null;
        relayLive(lastOkAt);
        if (eventCount > 0) lastEventAt = now();
        return;
      }
      const repos = sessionRepos ?? (await (this.deps.repos ?? trackedRepos)()).filter((repo) => !isGitLab(repo));
      if (generation !== this.generation) return;
      this.repoSignature = [...new Set(repos)].sort().join("\n");
      if (repos.length === 0) return;
      let session: RelaySession;
      if (this.mode === "anchors") {
        session = await this.anchorSession(url, repos);
      } else {
        const token = await (this.deps.token ?? ghToken)();
        if (generation !== this.generation) return;
        session = await createRelaySession(url, token, repos, this.deps.fetcher);
      }
      if (generation !== this.generation) return;
      const createSocket = this.deps.socket ?? ((target: string) => new WebSocket(target));
      await streamRelayOnce(url, session.ticket, {
        ...this.deps,
        socket: (target) => {
          const socket = createSocket(target);
          this.stream = socket;
          return socket;
        },
        onOpen: () => {
          this.reconnectAttempt = 0;
          relayLive(now(), Object.keys(session.repos ?? {}).filter((repo) => session.repos[repo]));
          this.deps.onOpen?.();
        },
        ...(this.mode === "anchors" ? { onRotate: (repo: string) => (this.deps.anchors ?? relayAnchors).rotate(url, repo) } : {}),
        expectedClose: () => generation !== this.generation,
      });
    } catch (error) {
      if (generation !== this.generation) return;
      lastError = error instanceof Error ? error.message : String(error);
      if (this.mode === "legacy") {
        relayLost();
        backoffUntil = now() + ERROR_BACKOFF_MS;
        console.error("relay poll failed:", error);
        return;
      }
      this.reconnectAttempt++;
      const delayMs = Math.min(1_000 * 2 ** (this.reconnectAttempt - 1), STREAM_BACKOFF_MAX_MS);
      this.reconnectAt = now() + delayMs;
      // Abnormal closes (1006) are routine for a long-lived stream; the stack trace says nothing.
      console.warn(`relay stream ended: ${lastError}; reconnecting in ${Math.ceil(delayMs / 1000)}s`);
    } finally {
      if (generation === this.generation) {
        this.running = false;
        if (this.streaming) relaySuspended();
      }
    }
  }

  // Cached proofs first. Refused proofs that are due resolve again once before the stream opens;
  // the rest wait for a later session.
  private async anchorSession(url: string, repos: string[]): Promise<RelaySession> {
    const anchors = this.deps.anchors ?? relayAnchors;
    const user = (this.deps.viewer ?? cachedViewer)();
    for (let attempt = 1; ; attempt++) {
      // The relay refuses a session with more proofs than it accepts; the rest stay on polling.
      const proofs = Object.fromEntries(Object.entries(await anchors.proofs(url, repos)).slice(0, SESSION_PROOF_LIMIT));
      const presented = Object.keys(proofs);
      if (presented.length === 0) throw new Error("no tracked repository can prove relay access yet");
      const session = await createAnchorSession(url, proofs, user, this.deps.fetcher);
      const retry = anchors.reject(url, presented.filter((repo) => session?.repos[repo] !== true));
      if (retry && attempt === 1) continue;
      if (session === null) throw new Error("relay accepted none of the repository proofs");
      return session;
    }
  }
}

export function createRelayConnection(deps: RelayClientDependencies = {}): { tick(url: string): Promise<void>; reconnect(): void } {
  return new RelayConnection(deps);
}

const connection = new RelayConnection();

export function startRelayClient(): void {
  watchForWake(() => connection.reconnect());
  setInterval(() => {
    connection.tick(relayConfig().url).catch((error) => console.error("relay tick failed:", error));
  }, POLL_MS);
}
