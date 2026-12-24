import { beforeEach, describe, expect, mock, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backgroundQuotaAvailable, createPollOnce, nextPollDelayMs, type PollDeps } from "./poller.ts";
import type { PrDetailScope, PrLiveState, SearchHit } from "./review.ts";
import { GithubRequestError } from "./github.ts";
import type { GithubUsageSource } from "./githubUsage.ts";
import type { PrRow, WebhookRegistrationRow } from "./db.ts";
import type { PrRefreshUntil } from "./refreshScheduler.ts";

let registrations: WebhookRegistrationRow[] = [];
let searchHits: SearchHit[] = [];
let registrationStatuses = new Map<string, { state: string } | null>();
let statusLookupError: Error | null = null;
let searchedRepos: string[][] = [];

const refreshPr = mock(async (
  _repo: string,
  _number: number,
  _source?: GithubUsageSource,
  _scope?: PrDetailScope,
  _until?: PrRefreshUntil,
) => {});
const invalidateInbox = mock(() => {});
const publishPollCompleted = mock((_lastPollAt: string) => {});

let restAllowed = true;

const deps: PollDeps = {
  backgroundPollAllowed: async () => true,
  backgroundRestAllowed: async () => restAllowed,
  refreshWorktreeScan: async () => {},
  trackedRepos: async () => ["acme/tracked"],
  listWebhookRegistrations: () => [...registrations],
  searchOpenPrs: async (repos) => {
    searchedRepos.push(repos);
    return searchHits;
  },
  searchRecentPrs: async () => [],
  searchClosedPrs: async () => ({ items: [], failures: [] }),
  getPr: () => null,
  refreshPr,
  lookupPr: async (repo, number) => {
    if (statusLookupError) throw statusLookupError;
    return registrationStatuses.get(`${repo}#${number}`) ?? null;
  },
  deleteWebhookRegistrationsForPr: (repo, number) => {
    const before = registrations.length;
    registrations = registrations.filter((r) => r.repo !== repo || r.number !== number);
    return before - registrations.length;
  },
  reconcileForwarders: () => {},
  evictStalePrs: () => [],
  refreshCachedPrDetail: async () => {},
  evictReposNotIn: () => {},
  pruneMirrors: async () => {},
  upsertPrIndex: () => {},
  invalidateInbox,
  publishPollCompleted,
};

test("paces background GraphQL work across the quota window", () => {
  const resetAt = "2026-08-27T11:00:00.000Z";
  const now = Date.parse("2026-08-27T10:30:00.000Z");

  expect(backgroundQuotaAvailable({ limit: 5000, used: 2000, remaining: 3000, resetAt }, now)).toBe(true);
  expect(backgroundQuotaAvailable({ limit: 5000, used: 2500, remaining: 2500, resetAt }, now)).toBe(false);
  expect(backgroundQuotaAvailable({ limit: 5000, used: 4990, remaining: 10, resetAt }, now)).toBe(false);
});

test("allows the first refresh when GitHub reports a full unused window", () => {
  const now = Date.parse("2026-09-01T08:55:16.000Z");
  const resetAt = "2026-09-01T09:55:16.000Z";
  expect(backgroundQuotaAvailable({ limit: 5000, used: 0, remaining: 5000, resetAt }, now)).toBe(true);
});

test("a poll that could not reach GitHub retries on a short backoff capped at the interval", () => {
  expect(nextPollDelayMs(0, 180_000)).toBe(180_000);
  expect([1, 2, 3, 4, 5, 6, 7].map((failures) => nextPollDelayMs(failures, 180_000)))
    .toEqual([5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 180_000]);
  expect(nextPollDelayMs(3, 15_000)).toBe(15_000);
});

function registration(repo: string, number: number): WebhookRegistrationRow {
  return { window_id: "@1", repo, number, last_webhook_at: null };
}

function hit(repo: string, number: number): SearchHit {
  return { repo, number, title: "t", updatedAt: "2026-07-25T00:00:00Z", headRefOid: "abc", ciState: "SUCCESS" };
}

function registeredKeys(): string[] {
  return registrations.map((r) => `${r.repo}#${r.number}`).sort();
}

test("a failed provider cannot retire cached rows for the other, or prevent its refresh", async () => {
  const github = "acme/tracked";
  const gitlab = "gitlab.com/group/acme/tracked";
  for (const failed of [github, gitlab]) {
    const evictions: string[] = [];
    const refreshed: string[] = [];
    const poll = createPollOnce({
      ...deps,
      trackedRepos: async () => [github, gitlab],
      listWebhookRegistrations: () => [],
      searchOpenPrs: async (repos) => {
        expect(repos).toEqual([github]);
        if (failed === github) throw new Error("offline");
        return [hit(github, 7)];
      },
      gitlabSearch: async (repo) => {
        expect(repo).toBe(gitlab);
        if (failed === gitlab) throw new Error("offline");
        return [hit(gitlab, 7)];
      },
      gitlabClosed: async () => [],
      refreshPr: async (repo) => { refreshed.push(repo); },
      evictStalePrs: (repo) => { evictions.push(repo); return []; },
    });
    await poll();
    const available = failed === github ? gitlab : github;
    expect(evictions).toEqual([available]);
    expect(refreshed).toEqual([available]);
  }
});

describe("poll-loop registration lifecycle", () => {
  beforeEach(() => {
    registrations = [];
    searchHits = [];
    registrationStatuses = new Map();
    statusLookupError = null;
    searchedRepos = [];
    refreshPr.mockClear();
    invalidateInbox.mockClear();
    publishPollCompleted.mockClear();
  });

  test("refreshes and prunes local caches before skipping GitHub work when the quota gate is closed", async () => {
    let worktreesRefreshed = false;
    const evicted: string[][] = [];
    const pruned: string[][] = [];
    const result = await createPollOnce({
      ...deps,
      backgroundPollAllowed: async () => false,
      refreshWorktreeScan: async () => {
        worktreesRefreshed = true;
      },
      evictReposNotIn: (repos) => {
        evicted.push(repos);
      },
      pruneMirrors: async (repos) => {
        pruned.push(repos);
      },
    })();
    expect(result).toEqual({ checked: 0, refreshed: 0 });
    expect(worktreesRefreshed).toBe(true);
    expect(evicted).toEqual([["acme/tracked"]]);
    expect(pruned).toEqual([["acme/tracked"]]);
    expect(searchedRepos).toEqual([]);
  });

  test("personal search exhaustion does not suppress repository-scoped Actions work", async () => {
    const gates: string[] = [];
    const refreshed: string[] = [];
    const completed = Promise.withResolvers<void>();
    const result = await createPollOnce({
      ...deps,
      trackedRepos: async () => ["acme/app", "acme/user-only"],
      backgroundPollAllowed: async () => false,
      backgroundRestAllowed: async (repo) => {
        gates.push(repo!);
        return repo === "acme/app";
      },
      refreshRecentActions: async (repo) => {
        refreshed.push(repo);
        completed.resolve();
        return 0;
      },
      searchOpenPrs: async () => { throw new Error("Personal search is paused"); },
    })();
    await completed.promise;
    expect(result).toEqual({ checked: 0, refreshed: 0 });
    expect(gates).toEqual(["acme/app", "acme/user-only"]);
    expect(refreshed).toEqual(["acme/app"]);
  });

  test("prunes all local caches before returning for an empty repository scope", async () => {
    const evicted: string[][] = [];
    const pruned: string[][] = [];
    const result = await createPollOnce({
      ...deps,
      trackedRepos: async () => [],
      evictReposNotIn: (repos) => {
        evicted.push(repos);
      },
      pruneMirrors: async (repos) => {
        pruned.push(repos);
      },
    })();
    expect(result).toEqual({ checked: 0, refreshed: 0 });
    expect(evicted).toEqual([[]]);
    expect(pruned).toEqual([[]]);
    expect(searchedRepos).toEqual([]);
  });

  test("a refresh after repository edits waits for the new scope and shares its poll", async () => {
    let selected = ["acme/old"];
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let searches = 0;
    const poll = createPollOnce({
      ...deps,
      trackedRepos: async () => [...selected],
      searchOpenPrs: async (repos) => {
        searches++;
        if (repos.includes("acme/old")) {
          started.resolve();
          await release.promise;
          return [hit("acme/old", 1)];
        }
        return [hit("acme/new", 2), hit("acme/new", 3)];
      },
    });
    const oldPoll = poll();
    await started.promise;
    selected = ["acme/new"];
    const firstRefresh = poll();
    const secondRefresh = poll();
    release.resolve();
    expect(await oldPoll).toEqual({ checked: 1, refreshed: 1 });
    expect(await firstRefresh).toEqual({ checked: 2, refreshed: 2 });
    expect(await secondRefresh).toEqual({ checked: 2, refreshed: 2 });
    expect(searches).toBe(2);
  });

  test("callers arriving mid-poll share one trailing poll that searches after them", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let searches = 0;
    let hitsNow = [hit("acme/tracked", 1)];
    const poll = createPollOnce({
      ...deps,
      searchOpenPrs: async () => {
        searches++;
        if (searches === 1) {
          const snapshot = hitsNow;
          started.resolve();
          await release.promise;
          return snapshot;
        }
        return hitsNow;
      },
    });
    const running = poll();
    await started.promise;
    hitsNow = [hit("acme/tracked", 1), hit("acme/tracked", 2)];
    const first = poll();
    const second = poll();
    release.resolve();
    expect(await running).toEqual({ checked: 1, refreshed: 1 });
    expect(await first).toEqual({ checked: 2, refreshed: 2 });
    expect(await second).toEqual({ checked: 2, refreshed: 2 });
    expect(searches).toBe(2);
  });

  test("registered repo joins the search scope even when untracked", async () => {
    registrations = [registration("ext/repo", 5)];
    registrationStatuses.set("ext/repo#5", { state: "OPEN" });
    await createPollOnce(deps)();
    expect(searchedRepos[0]).toEqual(["acme/tracked", "ext/repo"]);
  });

  test("registration present in search hits refreshes without a direct status lookup", async () => {
    registrations = [registration("ext/repo", 5)];
    searchHits = [hit("ext/repo", 5)];
    statusLookupError = new Error("lookupPr must not run for open hits");
    await createPollOnce(deps)();
    expect(refreshPr.mock.calls).toContainEqual(["ext/repo", 5, "background poll", "all", "detail"]);
    expect(registeredKeys()).toEqual(["ext/repo#5"]);
  });

  test("a poll confirming the searched fields spends no detail fetch", async () => {
    searchHits = [hit("acme/tracked", 5)];
    const row = {
      detail_json: "{}",
      head_sha: "abc",
      updated_at: "2026-07-25T00:00:00Z",
      ci_status: "SUCCESS",
      fetched_at: "2026-07-20T00:00:00Z",
    } as PrRow;
    await createPollOnce({ ...deps, getPr: () => row })();
    expect(refreshPr).not.toHaveBeenCalled();
  });

  test("a REST search reuses cached head and CI only while webhooks covered the time since the snapshot", async () => {
    const row = {
      detail_json: "{}",
      head_sha: "abc",
      updated_at: "2026-07-25T00:00:00Z",
      ci_status: "PENDING",
      fetched_at: "2026-07-25T00:05:00.000Z",
    } as PrRow;
    let coveredSince: number | null = null;
    const answers: unknown[] = [];
    await createPollOnce({
      ...deps,
      getPr: () => row,
      webhookCoveredSince: () => coveredSince,
      searchOpenPrs: async (_repos, known) => {
        answers.push(known!("acme/tracked", 5, "2026-07-25T00:00:00Z"));
        coveredSince = Date.parse("2026-07-25T00:04:00Z");
        answers.push(known!("acme/tracked", 5, "2026-07-25T00:00:00Z"));
        answers.push(known!("acme/tracked", 5, "2026-07-25T00:09:00Z"));
        coveredSince = Date.parse("2026-07-25T00:06:00Z");
        answers.push(known!("acme/tracked", 5, "2026-07-25T00:00:00Z"));
        return [];
      },
    })();
    expect(answers).toEqual([null, { headRefOid: "abc", ciState: "PENDING" }, null, null]);
  });

  test("a search that confirms an unchanged PR lets later REST searches vouch for it under newer coverage", async () => {
    searchHits = [{ ...hit("acme/tracked", 5), ciState: "PENDING" }];
    const row = {
      detail_json: "{}",
      head_sha: "abc",
      updated_at: "2026-07-25T00:00:00Z",
      ci_status: "PENDING",
      fetched_at: "2026-07-20T00:00:00.000Z",
    } as PrRow;
    const answers: unknown[] = [];
    const poll = createPollOnce({
      ...deps,
      getPr: () => row,
      webhookCoveredSince: () => Date.parse("2026-07-24T00:00:00Z"),
      searchOpenPrs: async (_repos, known) => {
        answers.push(known!("acme/tracked", 5, "2026-07-25T00:00:00Z"));
        return searchHits;
      },
    });
    await poll();
    await poll();
    expect(answers).toEqual([null, { headRefOid: "abc", ciState: "PENDING" }]);
    expect(refreshPr).not.toHaveBeenCalled();
  });

  test("untracked unregistered hit is ignored", async () => {
    searchHits = [hit("ext/other", 9)];
    await createPollOnce(deps)();
    expect(refreshPr).not.toHaveBeenCalled();
  });

  test("registration absent from hits but OPEN is kept and refreshed", async () => {
    registrations = [registration("ext/repo", 5)];
    registrationStatuses.set("ext/repo#5", { state: "OPEN" });
    await createPollOnce(deps)();
    expect(registeredKeys()).toEqual(["ext/repo#5"]);
    expect(refreshPr.mock.calls).toContainEqual(["ext/repo", 5, "background poll", "all", "detail"]);
  });

  describe("comparison with GitHub", () => {
    const contexts = (...states: string[]) => states.map((state) => ({ __typename: "CheckRun", status: state === "QUEUED" ? state : "COMPLETED", conclusion: state === "QUEUED" ? null : state }));
    const stored = (checks: unknown[], fetched_at = "2026-07-25T00:05:00.000Z"): PrRow => ({
      detail_json: JSON.stringify({ lastCommit: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: checks } } } }] } }),
      head_sha: "abc", updated_at: "2026-07-25T00:00:00Z", ci_status: "PENDING", state: "OPEN", is_draft: 0, fetched_at,
      mergeable: "MERGEABLE", merge_state_status: "BLOCKED", review_decision: null, unresolved_count: 0,
    } as unknown as PrRow);
    const live: PrLiveState = {
      state: "OPEN", isDraft: false, updatedAt: "2026-07-25T00:00:00Z", headRefOid: "abc", ciState: "PENDING",
      mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED", reviewDecision: null, unresolvedCount: null,
      checkCounts: JSON.stringify([["QUEUED", 1], ["SUCCESS", 1]]),
    };
    const comparing = (state: () => PrLiveState | undefined, row: () => PrRow = () => stored(contexts("QUEUED", "SUCCESS"))): PollDeps => ({
      ...deps,
      getPr: row,
      lookupPr: async () => { throw new Error("the comparison already answered"); },
      fetchPrStates: async (_repo, numbers) => new Map(numbers.flatMap((number) => state() ? [[number, state()!] as const] : [])),
    });

    test("an unchanged registered PR outside the search is not reread", async () => {
      registrations = [registration("ext/repo", 5)];
      await createPollOnce(comparing(() => live))();
      expect(registeredKeys()).toEqual(["ext/repo#5"]);
      expect(refreshPr).not.toHaveBeenCalled();
    });

    test("rereads only the part of a PR that differs, searched or registered", async () => {
      const cases: Array<[Partial<PrLiveState>, PrDetailScope]> = [
        [{ checkCounts: JSON.stringify([["SUCCESS", 2]]) }, "checks"],
        [{ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }, "checks"],
        [{ reviewDecision: "APPROVED" }, "review"],
        [{ unresolvedCount: 2 }, "review"],
        [{ headRefOid: "def" }, "all"],
        [{ updatedAt: "2026-07-25T00:01:00Z" }, "all"],
      ];
      searchHits = [{ ...hit("acme/tracked", 5), ciState: "PENDING" }];
      registrations = [registration("ext/repo", 6)];
      for (const [change, scope] of cases) {
        refreshPr.mockClear();
        await createPollOnce(comparing(() => ({ ...live, ...change })))();
        expect(refreshPr.mock.calls.map((call) => [call[1], call[3]])).toEqual([[5, scope], [6, scope]]);
      }
    });

    test("a state whose refresh left the counts apart is not reread until either side moves", async () => {
      searchHits = [{ ...hit("acme/tracked", 5), ciState: "PENDING" }];
      let state = { ...live, checkCounts: JSON.stringify([["SUCCESS", 9]]) };
      let fetchedAt = "2026-07-25T00:05:00.000Z";
      const poll = createPollOnce(comparing(() => state, () => stored(contexts("SUCCESS"), fetchedAt)));
      await poll();
      await poll();
      expect(refreshPr).toHaveBeenCalledTimes(1);
      fetchedAt = "2026-07-25T00:06:00.000Z";
      await poll();
      expect(refreshPr).toHaveBeenCalledTimes(2);
      state = { ...live, checkCounts: JSON.stringify([["SUCCESS", 10]]) };
      await poll();
      expect(refreshPr).toHaveBeenCalledTimes(3);
    });

    test("a refresh that stored an outdated answer is repeated until the stored PR matches", async () => {
      searchHits = [{ ...hit("acme/tracked", 5), ciState: "PENDING" }];
      let row = stored(contexts("QUEUED", "SUCCESS"));
      const poll = createPollOnce(comparing(() => ({ ...live, ciState: "FAILURE" }), () => row));
      await poll();
      await poll();
      expect(refreshPr).toHaveBeenCalledTimes(2);
      row = { ...row, ci_status: "FAILURE" };
      await poll();
      expect(refreshPr).toHaveBeenCalledTimes(2);
    });

    test("after a base push asks for the recomputed merge state together, and rereads only PRs it changed", async () => {
      searchHits = [5, 6].map((number) => ({ ...hit("acme/tracked", number), ciState: "PENDING" }));
      const asked: number[][] = [];
      const settled = Promise.withResolvers<void>();
      refreshPr.mockImplementationOnce(async () => settled.resolve());
      await createPollOnce({
        ...comparing(() => live),
        mergeStateRetryMs: [1, 1],
        fetchPrStates: async (_repo, numbers) => {
          asked.push(numbers);
          if (asked.length === 1) return new Map(numbers.map((number) => [number, { ...live, mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" }]));
          return new Map(numbers.map((number) => [number, number === 6 ? { ...live, mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" } : live]));
        },
      })();
      expect(refreshPr).not.toHaveBeenCalled();
      await settled.promise;
      await Bun.sleep(10);
      expect(asked).toEqual([[5, 6], [5, 6]]);
      expect(refreshPr.mock.calls.map((call) => [call[1], call[3]])).toEqual([[6, "checks"]]);
    });
  });

  test("registration absent from hits and MERGED is dropped", async () => {
    registrations = [registration("ext/repo", 5)];
    registrationStatuses.set("ext/repo#5", { state: "MERGED" });
    await createPollOnce(deps)();
    expect(registeredKeys()).toEqual([]);
    expect(refreshPr).not.toHaveBeenCalled();
    expect(invalidateInbox).toHaveBeenCalledTimes(1);
  });

  test("a registered PR merged outside Cockpit leaves the inbox and its snapshot is reread", async () => {
    registrations = [registration("ext/repo", 5), registration("ext/repo", 6)];
    registrationStatuses.set("ext/repo#5", { state: "MERGED" });
    registrationStatuses.set("ext/repo#6", { state: "OPEN" });
    const evicted: Array<[string, number[]]> = [];
    const reread: string[] = [];
    await createPollOnce({
      ...deps,
      evictStalePrs: (repo, keep) => {
        evicted.push([repo, keep]);
        return repo === "ext/repo" ? [5] : [];
      },
      refreshCachedPrDetail: async (repo, number) => { reread.push(`${repo}#${number}`); },
    })();
    expect(evicted).toEqual([["acme/tracked", []], ["ext/repo", [6]]]);
    expect(reread).toEqual(["ext/repo#5"]);
  });

  test("registration whose PR lookup finds nothing is dropped", async () => {
    registrations = [registration("ext/repo", 5)];
    await createPollOnce(deps)();
    expect(registeredKeys()).toEqual([]);
  });

  test("status lookup failure keeps the registration", async () => {
    registrations = [registration("ext/repo", 5)];
    statusLookupError = new Error("github down");
    await createPollOnce(deps)();
    expect(registeredKeys()).toEqual(["ext/repo#5"]);
  });
});

test("closed-PR sweeps after the first only ask for PRs updated since the last complete sweep", async () => {
  const bounds: Array<string | null> = [];
  let failNext = false;
  const poll = createPollOnce({
    ...deps,
    searchClosedPrs: async (repos, updatedSince = null) => {
      bounds.push(updatedSince);
      if (!failNext) return { items: [], failures: [] };
      failNext = false;
      return { items: [], failures: [{ repo: repos[0]!, error: new GithubRequestError("search down", 503) }] };
    },
  });
  const error = console.error;
  console.error = () => {};
  try {
    setSystemTime(new Date("2026-09-24T08:00:00.000Z"));
    await poll();
    setSystemTime(new Date("2026-09-24T08:31:00.000Z"));
    failNext = true;
    await poll();
    setSystemTime(new Date("2026-09-24T09:02:00.000Z"));
    await poll();
  } finally {
    setSystemTime();
    console.error = error;
  }
  expect(bounds).toEqual([null, "2026-09-24T07:45:00.000Z", "2026-09-24T07:45:00.000Z"]);
});

test("a poll completes without waiting for the repo-wide Actions listing, and never stacks two", async () => {
  const order: string[] = [];
  let releaseActions!: () => void;
  const actionsGate = new Promise<void>((resolve) => { releaseActions = resolve; });
  let listings = 0;
  let inFlight = 0;
  let peak = 0;
  const poll = createPollOnce({
    ...deps,
    listWebhookRegistrations: () => [],
    actionsListingIntervalMs: () => 0,
    refreshRecentActions: async () => {
      listings++;
      await actionsGate;
      order.push("actions");
      return 0;
    },
    searchOpenPrs: async () => [1, 2, 3, 4, 5].map((number) => hit("acme/tracked", number)),
    refreshPr: async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await Bun.sleep(5);
      inFlight--;
      order.push("refresh");
    },
    publishPollCompleted: () => { order.push("complete"); },
  });
  expect(await poll()).toEqual({ checked: 5, refreshed: 5 });
  expect(order).toEqual(["refresh", "refresh", "refresh", "refresh", "refresh", "complete"]);
  expect(peak).toBe(3);

  await poll();
  expect(listings).toBe(1);
  releaseActions();
  while (!order.includes("actions")) await Bun.sleep(1);
  await Bun.sleep(1);
  await poll();
  expect(listings).toBe(2);
});

test("event-driven polls list repo-wide Actions runs at most once per poll interval", async () => {
  let listings = 0;
  const poll = createPollOnce({
    ...deps,
    listWebhookRegistrations: () => [],
    actionsListingIntervalMs: () => 180_000,
    refreshRecentActions: async () => {
      listings++;
      return 0;
    },
  });
  try {
    setSystemTime(new Date("2026-09-24T08:00:00.000Z"));
    await poll();
    await Bun.sleep(1);
    setSystemTime(new Date("2026-09-24T08:00:30.000Z"));
    await poll();
    setSystemTime(new Date("2026-09-24T08:02:59.000Z"));
    await poll();
    expect(listings).toBe(1);
    setSystemTime(new Date("2026-09-24T08:03:00.000Z"));
    await poll();
    expect(listings).toBe(2);
  } finally {
    setSystemTime();
  }
});

test("a REST pool at its background reserve skips the Actions listing but not the inbox poll", async () => {
  let listings = 0;
  const poll = createPollOnce({
    ...deps,
    listWebhookRegistrations: () => [],
    actionsListingIntervalMs: () => 0,
    searchOpenPrs: async () => [hit("acme/tracked", 1)],
    refreshRecentActions: async () => {
      listings++;
      return 0;
    },
  });
  restAllowed = false;
  try {
    expect(await poll()).toEqual({ checked: 1, refreshed: 1 });
    expect(listings).toBe(0);
    restAllowed = true;
    await poll();
    expect(listings).toBe(1);
  } finally {
    restAllowed = true;
  }
});

test("a poll searches without waiting for mirror pruning, and never stacks two prunes", async () => {
  const prune = Promise.withResolvers<void>();
  let prunes = 0;
  const poll = createPollOnce({
    ...deps,
    listWebhookRegistrations: () => [],
    pruneMirrors: async () => {
      prunes++;
      await prune.promise;
    },
  });
  try {
    await poll();
    await poll();
    expect(prunes).toBe(1);
  } finally {
    prune.resolve();
  }
  await Bun.sleep(1);
  await poll();
  expect(prunes).toBe(2);
});

test("a poll completes without waiting for the PR-index sweep, and never stacks two", async () => {
  const order: string[] = [];
  let releaseSweep!: () => void;
  const sweepGate = new Promise<void>((resolve) => { releaseSweep = resolve; });
  let sweeps = 0;
  const upserted: string[] = [];
  const poll = createPollOnce({
    ...deps,
    listWebhookRegistrations: () => [],
    searchOpenPrs: async () => [hit("acme/tracked", 1)],
    searchRecentPrs: async () => {
      sweeps++;
      await sweepGate;
      return [{ repo: "acme/tracked", number: 9, title: "t", state: "MERGED", isDraft: false, author: "a", updatedAt: "2026-09-24T08:00:00Z" }];
    },
    upsertPrIndex: (entries) => {
      upserted.push(...entries.map((entry) => `${entry.repo}#${entry.number}`));
      order.push("sweep");
    },
    publishPollCompleted: () => { order.push("complete"); },
  });
  try {
    setSystemTime(new Date("2026-09-24T08:00:00.000Z"));
    await poll();
    expect(order).toEqual(["complete"]);
    // Due again, but the first sweep is still running.
    setSystemTime(new Date("2026-09-24T08:31:00.000Z"));
    await poll();
    expect(sweeps).toBe(1);
    releaseSweep();
    while (!order.includes("sweep")) await Bun.sleep(1);
    expect(upserted).toEqual(["acme/tracked#9"]);
  } finally {
    releaseSweep();
    setSystemTime();
  }
});

test("a PR refresh publishes checks and status before the Actions catalog lands", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pr-cockpit-refresh-order-"));
  const url = (file: string) => JSON.stringify(new URL(file, import.meta.url).href);
  const scenario = `
    import { mock } from "bun:test";
    const head = "a".repeat(40);
    const detail = {
      title: "t", body: "", url: "https://github.com/acme/app/pull/7", state: "OPEN", isDraft: false,
      author: { login: "theo" }, baseRefName: "main", headRefName: "feature", headRefOid: head,
      updatedAt: "2026-09-24T08:00:00Z", additions: 1, deletions: 0, changedFiles: 1,
      commitCount: { totalCount: 1 }, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN",
      reviewDecision: null, viewerIsAuthor: true, viewerReviewRequested: false, viewerReviewState: null,
      reviews: { nodes: [] }, comments: { nodes: [] }, reviewThreads: { nodes: [] },
      lastCommit: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [] } } } }] },
    };
    const events = [];
    const github = await import(${url("./github.ts")});
    mock.module(${url("./github.ts")}, () => ({ ...github, fetchPrDetail: async () => detail }));
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const runLogs = await import(${url("./runLogs.ts")});
    mock.module(${url("./runLogs.ts")}, () => ({
      ...runLogs,
      cacheGithubActionsForCommit: async () => { events.push("catalog:start"); await gate; events.push("catalog:end"); },
    }));
    const dbm = await import(${url("./db.ts")});
    dbm.upsertPr({
      repo: "acme/app", number: 7, state: "OPEN", is_draft: 0, title: "old", author: "theo",
      base_ref: "main", head_ref: "feature", head_sha: head, updated_at: "2026-09-24T07:00:00Z",
      additions: 1, deletions: 0, changed_files: 1, commit_count: 1, mergeable: "MERGEABLE",
      merge_state_status: "CLEAN", auto_merge_enabled: 0, viewer_is_author: 1, viewer_review_requested: 0,
      viewer_review_state: null, ci_status: "PENDING", review_decision: null, unresolved_count: 0,
      needs_me_rank: 0, greptile_confidence: null, greptile_reviewed_sha: null, greptile_unresolved_count: 0,
      detail_json: JSON.stringify(detail), fetched_at: "2026-09-24T07:00:00Z",
    });
    const invalidation = await import(${url("./rendererInvalidation.ts")});
    invalidation.setRendererInvalidationPublisher((event) => {
      if (event.type === "pr") events.push("pr:" + dbm.getPr("acme/app", 7).title);
    });
    const { refreshPr } = await import(${url("./poller.ts")});
    let settled = false;
    const refresh = refreshPr("acme/app", 7, "relay", "all").then(() => { settled = true; });
    while (!events.includes("catalog:start")) await Bun.sleep(1);
    const beforeCatalog = { events: [...events], settled };
    release();
    await refresh;
    console.log(JSON.stringify({ beforeCatalog, events }));
    process.exit(0);
  `;
  try {
    const child = Bun.spawn([Bun.which("bun") ?? "bun", "-e", scenario], {
      env: { ...Bun.env, COCKPIT_DATA_DIR: dataDir },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (exitCode !== 0) throw new Error(stderr);
    const result = JSON.parse(stdout.trim().split("\n").at(-1)!);
    expect(result.beforeCatalog).toEqual({ events: ["pr:t", "catalog:start"], settled: false });
    expect(result.events).toEqual(["pr:t", "catalog:start", "catalog:end", "pr:t"]);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
