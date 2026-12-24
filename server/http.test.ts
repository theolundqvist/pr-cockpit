import { cacheGithubActionsForCommit } from "./runLogs.ts";
import { beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { buildFetchHandler as buildLiveFetchHandler, buildPrAgentSummary, checkoutTargetFor, formatPrAgentSummary, mergeabilityNeedsRefresh, normalizeAgentMutation, reviewThreadHandle, snapshotStatus, statsExcludingFiles, trackedDetailIsStale } from "./http.ts";
import type { PrDetail } from "./review.ts";
import { StalePrHeadError } from "./review.ts";
import { GithubRequestError, githubUserFallbacks } from "./github.ts";
import { db, getCachedPrDetail, getPr, getSetting, listKitchenHistory, listRunJobs, markActionsLeaseBootstrapped, markWorkflowRunJobsFetched, recordPrWebhookActivity, renewActionsLease, saveDiff, saveFileContents, saveRunJobLog, setMergingMark, setReviewHandoff, setSafeMergeApproval, setSetting, upsertCachedPrDetail, upsertPr, upsertPrIndex, upsertRunJob, upsertWorkflowRun } from "./db.ts";
import { testMatcher } from "../ui/src/lib/testPath.js";
import { setRendererInvalidationPublisher, type RendererInvalidation } from "./rendererInvalidation.ts";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// HTTP fixtures do not contact GitHub when refreshing the native workflow catalog.
function buildFetchHandler(port: number, dependencies: Parameters<typeof buildLiveFetchHandler>[1] = {}) {
  return buildLiveFetchHandler(port, { cacheGithubActionsForCommit: async () => {}, ...dependencies });
}

const pr = { additions: 999, deletions: 999 } as any;
const testRe = testMatcher("");

function trackedPrRow({
  repo,
  number,
  fetchedAt,
  mergeable = "MERGEABLE",
  mergeStateStatus = "CLEAN",
}: {
  repo: string;
  number: number;
  fetchedAt: string;
  mergeable?: string;
  mergeStateStatus?: string;
}) {
  const updatedAt = "2026-07-25T00:00:00Z";
  return {
    repo,
    number,
    state: "OPEN",
    is_draft: 0,
    title: "tracked",
    author: "octocat",
    base_ref: "main",
    head_ref: "feature",
    head_sha: "a".repeat(40),
    updated_at: updatedAt,
    additions: 1,
    deletions: 0,
    changed_files: 1,
    commit_count: 1,
    mergeable,
    merge_state_status: mergeStateStatus,
    auto_merge_enabled: 0,
    viewer_is_author: 1,
    viewer_review_requested: 0,
    viewer_review_state: null,
    ci_status: "SUCCESS",
    review_decision: null,
    unresolved_count: 0,
    needs_me_rank: 0,
    greptile_confidence: null,
    greptile_reviewed_sha: null,
    greptile_unresolved_count: 0,
    detail_json: JSON.stringify({
      number,
      title: "tracked",
      body: "",
      state: "OPEN",
      isDraft: false,
      updatedAt,
      headRefName: "feature",
      headRefOid: "a".repeat(40),
      baseRefName: "main",
      mergeable,
      mergeStateStatus,
      reviews: { nodes: [] },
      reviewRequests: { nodes: [] },
      comments: { nodes: [] },
      reviewThreads: { nodes: [] },
      commitList: { nodes: [] },
    }),
    fetched_at: fetchedAt,
  } as unknown as Parameters<typeof upsertPr>[0];
}

test("quota responses expose always-on user fallback accounting", async () => {
  const resetAt = new Date(Date.now() + 3_600_000).toISOString();
  const resource = { limit: 5_000, used: 0, remaining: 5_000, resetAt };
  const quota = { rest: resource, graphql: resource, fetchedAt: new Date().toISOString() };
  const handler = buildFetchHandler(4820, { fetchGithubQuota: async () => quota });
  const response = await handler(new Request("http://127.0.0.1:4820/api/quota"));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ...quota, userFallbacks: githubUserFallbacks() });
});

describe("statsExcludingFiles", () => {
  test("sums review files without double-counting tests or generated files", () => {
    const detail = {
      files: {
        totalCount: 5,
        nodes: [
          { path: "src/foo.ts", additions: 10, deletions: 2 },
          { path: "src/foo.test.ts", additions: 50, deletions: 40 },
          { path: "src/bar.ts", additions: 5, deletions: 1 },
          { path: "catalog.generated.md", additions: 250, deletions: 30 },
          { path: "assets/schema.json", additions: 20, deletions: 10 },
        ],
      },
    };
    expect(statsExcludingFiles(pr.additions, pr.deletions, detail.files, testRe, new Set(["assets/schema.json", "catalog.generated.md"]))).toEqual({ additions: 15, deletions: 3 });
  });

  test("falls back to raw totals when the 100-file cap was hit", () => {
    const detail = { files: { totalCount: 120, nodes: [{ path: "src/foo.ts", additions: 10, deletions: 2 }] } };
    expect(statsExcludingFiles(pr.additions, pr.deletions, detail.files, testRe, new Set())).toEqual({ additions: 999, deletions: 999 });
  });

  test("falls back to raw totals when detail_json predates the files field", () => {
    expect(statsExcludingFiles(pr.additions, pr.deletions, undefined, testRe, new Set())).toEqual({ additions: 999, deletions: 999 });
  });

  test("respects a custom test_path_regex", () => {
    const detail = {
      files: {
        totalCount: 3,
        nodes: [
          { path: "src/foo.ts", additions: 10, deletions: 2 },
          { path: "e2e/foo.ts", additions: 50, deletions: 40 },
          { path: "sdk.generated.ts", additions: 250, deletions: 30 },
        ],
      },
    };
    expect(statsExcludingFiles(pr.additions, pr.deletions, detail.files, testMatcher("^e2e/"), new Set())).toEqual({ additions: 10, deletions: 2 });
  });
});

describe("trackedDetailIsStale", () => {
  const now = Date.parse("2026-07-06T10:00:00Z");

  test("fresh row is served as-is", () => {
    expect(trackedDetailIsStale("2026-07-06T09:59:30Z", now)).toBe(false);
  });

  test("row older than the TTL triggers a refresh", () => {
    expect(trackedDetailIsStale("2026-07-06T09:58:00Z", now)).toBe(true);
  });

  test("boundary: exactly at the TTL is not stale", () => {
    expect(trackedDetailIsStale("2026-07-06T09:59:00Z", now)).toBe(false);
  });

  test("with webhook coverage only a newer webhook or the thirty-minute net makes it stale", () => {
    const coveredSince = Date.parse("2026-07-06T09:00:00Z");
    expect(trackedDetailIsStale("2026-07-06T09:55:00Z", now, "2026-07-06T09:54:00Z", coveredSince)).toBe(false);
    expect(trackedDetailIsStale("2026-07-06T09:55:00Z", now, "2026-07-06T09:56:00Z", coveredSince)).toBe(true);
    expect(trackedDetailIsStale("2026-07-06T09:29:00Z", now, null, coveredSince)).toBe(true);
  });

  test("coverage that began after the fetch cannot vouch for it", () => {
    expect(trackedDetailIsStale("2026-07-06T09:55:00Z", now, null, Date.parse("2026-07-06T09:56:00Z"))).toBe(true);
  });
});

describe("mergeabilityNeedsRefresh", () => {
  const now = Date.parse("2026-07-06T10:00:00Z");
  const transient = { state: "OPEN", isDraft: false, mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" };

  test("boundary: exactly at the transient TTL is not stale", () => {
    expect(mergeabilityNeedsRefresh("2026-07-06T09:59:30Z", transient, now)).toBe(false);
  });

  test("transient mergeability older than the TTL triggers a refresh", () => {
    expect(mergeabilityNeedsRefresh("2026-07-06T09:59:29.999Z", transient, now)).toBe(true);
  });

  test("one unresolved mergeability field triggers a refresh", () => {
    expect(mergeabilityNeedsRefresh("2026-07-06T09:00:00Z", {
      state: "OPEN",
      isDraft: false,
      mergeable: "MERGEABLE",
      mergeStateStatus: "UNKNOWN",
    }, now)).toBe(true);
  });

  test("stable mergeability does not trigger a refresh", () => {
    expect(mergeabilityNeedsRefresh("2026-07-06T09:00:00Z", {
      state: "OPEN",
      isDraft: false,
      mergeable: "MERGEABLE",
      mergeStateStatus: "BEHIND",
    }, now)).toBe(false);
  });

  test("draft mergeability does not trigger a refresh", () => {
    expect(mergeabilityNeedsRefresh("2026-07-06T09:00:00Z", {
      state: "OPEN",
      isDraft: true,
      mergeable: "UNKNOWN",
      mergeStateStatus: "UNKNOWN",
    }, now)).toBe(false);
  });

  test("closed PR mergeability does not trigger a refresh", () => {
    expect(mergeabilityNeedsRefresh("2026-07-06T09:00:00Z", {
      state: "MERGED",
      isDraft: false,
      mergeable: "UNKNOWN",
      mergeStateStatus: "UNKNOWN",
    }, now)).toBe(false);
  });
});

describe("health", () => {
  test("identifies the checkout serving the port", async () => {
    const response = await buildFetchHandler(4820)(new Request("http://127.0.0.1:4820/healthz"));
    const body = (await response.json()) as { root?: string; supervisor?: string; pid?: number };

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ root: process.cwd(), supervisor: "unmanaged", pid: process.pid });
  });
});

describe("retired score agent route", () => {
  test("cannot be launched through HTTP", async () => {
    const response = await buildFetchHandler(4820)(new Request("http://127.0.0.1:4820/api/agents/rescore", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repo: "example-org/webapp", number: 6133 }),
    }));
    expect(response.status).toBe(404);
  });
});

describe("all PRs", () => {
  const url = "http://127.0.0.1:4820/api/all-prs";
  const row = {
    repo: "acme/widgets", number: 1, title: "Outside my queue", author: "other-contributor",
    state: "OPEN" as const, isDraft: false, createdAt: "2026-08-20T00:00:00Z", updatedAt: "2026-09-01T00:00:00Z",
  };

  test("shows a completed rename over a cached repository list without letting older details win", async () => {
    const repo = "fixture/rename";
    const number = 9301;
    const original = { ...row, repo, number, title: "fix(mail): keep selection" };
    let fetches = 0;
    const handler = buildFetchHandler(4820, {
      trackedRepos: async () => [repo],
      fetchRepositoryOpenPrs: async () => { fetches++; return [original]; },
    });
    try {
      expect(await (await handler(new Request(url))).json()).toEqual({ prs: [original] });
      const current = {
        ...trackedPrRow({ repo, number, fetchedAt: "2026-09-02T00:00:00Z" }),
        title: "fix(calendar): keep selection",
        updated_at: "2026-09-02T00:00:00Z",
      };
      upsertPr(current);
      expect(await (await handler(new Request(url))).json()).toEqual({
        prs: [{ ...original, title: current.title, updatedAt: current.updated_at }],
      });
      upsertPr({ ...current, title: "Old title", updated_at: "2026-08-01T00:00:00Z" });
      expect(await (await handler(new Request(url))).json()).toEqual({ prs: [original] });
      expect(fetches).toBe(1);
    } finally {
      db.query("DELETE FROM prs WHERE repo = ? AND number = ?").run(repo, number);
    }
  });

  test("is lazy, restricts scope, sorts all authors, and leaves personal membership untouched", async () => {
    const calls: string[] = [];
    let tracked = ["acme/widgets", "acme/api"];
    const beforePrs = db.query("SELECT repo, number FROM prs ORDER BY repo, number").all();
    const beforeIndex = db.query("SELECT repo, number FROM pr_index ORDER BY repo, number").all();
    const handler = buildFetchHandler(4820, {
      trackedRepos: async () => tracked,
      fetchRepositoryOpenPrs: async (repo) => {
        calls.push(repo);
        return repo === "acme/api"
          ? [{ ...row, repo, number: 3 }, { ...row, repo, number: 2, isDraft: true }]
          : [{ ...row, number: 4, updatedAt: "2026-09-02T00:00:00Z" }, row];
      },
      fetchPrDetail: async () => { throw new Error("list must not warm details"); },
    });
    await handler(new Request("http://127.0.0.1:4820/healthz"));
    expect(calls).toEqual([]);
    const response = await handler(new Request(url));
    expect(response.status).toBe(200);
    expect((await response.json()).prs).toEqual([
      { ...row, number: 4, updatedAt: "2026-09-02T00:00:00Z" },
      { ...row, repo: "acme/api", number: 2, isDraft: true },
      { ...row, repo: "acme/api", number: 3 },
      row,
    ]);
    expect(calls).toEqual(["acme/api", "acme/widgets"]);
    expect(db.query("SELECT repo, number FROM prs ORDER BY repo, number").all()).toEqual(beforePrs);
    expect(db.query("SELECT repo, number FROM pr_index ORDER BY repo, number").all()).toEqual(beforeIndex);
    const scoped = await handler(new Request(url + "?repo=acme/api"));
    expect((await scoped.json()).prs.map((pr: { repo: string }) => pr.repo)).toEqual(["acme/api", "acme/api"]);
    const callsBeforeInvalid = [...calls];
    for (const query of ["?repo=untracked/repo", "?repo=acme/api&repo=untracked/repo", "?repo="]) {
      expect((await handler(new Request(url + query))).status).toBe(400);
    }
    tracked = [];
    expect(await (await handler(new Request(url))).json()).toEqual({ prs: [] });
    expect((await handler(new Request(url + "?repo=acme/api"))).status).toBe(400);
    expect(calls).toEqual(callsBeforeInvalid);
  });

  test("shares overlapping repository requests and expires successful results at 60 seconds", async () => {
    const clock = spyOn(Date, "now").mockReturnValue(1_000_000);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const calls: string[] = [];
    const handler = buildFetchHandler(4820, {
      trackedRepos: async () => ["acme/widgets", "acme/api"],
      fetchRepositoryOpenPrs: async (repo) => {
        calls.push(repo);
        await gate;
        return [{ ...row, repo }];
      },
    });
    try {
      const responses = [
        handler(new Request(url)),
        handler(new Request(url + "?repo=acme/widgets&repo=acme/api&repo=acme/api")),
      ];
      const subset = handler(new Request(url + "?repo=acme/api"));
      release();
      for (const response of await Promise.all(responses)) {
        expect(response.status).toBe(200);
        expect((await response.json()).prs).toEqual([{ ...row, repo: "acme/api" }, row]);
      }
      expect(await (await subset).json()).toEqual({ prs: [{ ...row, repo: "acme/api" }] });
      expect(calls).toEqual(["acme/api", "acme/widgets"]);
      clock.mockReturnValue(1_059_999);
      await handler(new Request(url));
      expect(calls).toEqual(["acme/api", "acme/widgets"]);
      clock.mockReturnValue(1_060_000);
      await handler(new Request(url));
      expect(calls).toEqual(["acme/api", "acme/widgets", "acme/api", "acme/widgets"]);
    } finally {
      release();
      clock.mockRestore();
    }
  });

  test("discards partial scopes, clears failed joins, and never serves expired data on failure", async () => {
    const clock = spyOn(Date, "now").mockReturnValue(2_000_000);
    let fail = true;
    const calls: string[] = [];
    const handler = buildFetchHandler(4820, {
      trackedRepos: async () => ["acme/api", "acme/widgets"],
      fetchRepositoryOpenPrs: async (repo) => {
        calls.push(repo);
        if (repo === "acme/widgets" && fail) throw new GithubRequestError("quota exhausted", 502);
        return [{ ...row, repo }];
      },
    });
    try {
      const failed = await Promise.all([handler(new Request(url)), handler(new Request(url))]);
      for (const response of failed) {
        expect(response.status).toBe(502);
        expect((await response.json()).prs).toBeUndefined();
      }
      expect(calls).toEqual(["acme/api", "acme/widgets"]);
      fail = false;
      const retried = await handler(new Request(url));
      expect(retried.status).toBe(200);
      expect((await retried.json()).prs).toEqual([{ ...row, repo: "acme/api" }, row]);
      expect(calls).toEqual(["acme/api", "acme/widgets", "acme/widgets"]);
      fail = true;
      clock.mockReturnValue(2_060_000);
      const expired = await handler(new Request(url));
      expect(expired.status).toBe(502);
      expect((await expired.json()).prs).toBeUndefined();
    } finally {
      clock.mockRestore();
    }
  });
});

describe("merged PR analytics", () => {
  beforeEach(() => db.exec("DELETE FROM merged_pr_analytics_cache"));

  test("returns the repository/base response, caps the window, and serves the durable cache", async () => {
    const calls: Array<{ repo: string; base: string }> = [];
    const analytics = {
      repo: "example-org/webapp",
      base: "release/v2",
      asOf: new Date().toISOString(),
      pullRequests: [{
        number: 42,
        title: "Ship release analytics",
        url: "https://github.com/example-org/webapp/pull/42",
        author: "octocat",
        mergedAt: "2026-08-26T09:30:00.000Z",
      }],
    };
    const fetchHandler = buildFetchHandler(4820, {
      fetchMergedPrAnalytics: async (repo, base) => {
        calls.push({ repo, base });
        return analytics;
      },
    });

    const url = "http://127.0.0.1:4820/api/merged-pr-analytics?repo=example-org%2Fwebapp&base=release%2Fv2&days=999";
    const response = await fetchHandler(new Request(url));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(analytics);
    expect(calls).toEqual([{ repo: "example-org/webapp", base: "release/v2" }]);

    const cachedResponse = await fetchHandler(new Request(url));
    expect(cachedResponse.status).toBe(200);
    expect(await cachedResponse.json()).toEqual(analytics);
    expect(calls).toHaveLength(1);
  });

  test("windows the cached payload to the requested days", async () => {
    const recent = {
      number: 7,
      title: "Fresh merge",
      url: "https://github.com/example-org/api/pull/7",
      author: "hubot",
      mergedAt: new Date(Date.now() - 24 * 60 * 60_000).toISOString(),
    };
    const old = { ...recent, number: 6, title: "Old merge", mergedAt: new Date(Date.now() - 40 * 24 * 60 * 60_000).toISOString() };
    const fetchHandler = buildFetchHandler(4820, {
      fetchMergedPrAnalytics: async (repo, base) => ({ repo, base, asOf: new Date().toISOString(), pullRequests: [recent, old] }),
    });

    const response = await fetchHandler(new Request(
      "http://127.0.0.1:4820/api/merged-pr-analytics?repo=example-org%2Fapi&base=main&days=30",
    ));
    const body = await response.json();
    expect(body.pullRequests).toEqual([recent]);
  });

  test("rejects invalid repository, base, and days parameters before fetching", async () => {
    let calls = 0;
    const fetchHandler = buildFetchHandler(4820, {
      fetchMergedPrAnalytics: async () => {
        calls += 1;
        throw new Error("should not fetch");
      },
    });
    const invalidQueries = [
      "base=main&days=30",
      "repo=example-org&base=main&days=30",
      "repo=example-org%2Fwebapp&days=30",
      "repo=example-org%2Fwebapp&base=..%2Fmain&days=30",
      "repo=example-org%2Fwebapp&base=main&days=0",
      "repo=example-org%2Fwebapp&base=main&days=1.5",
      "repo=example-org%2Fwebapp&base=main&days=recent",
    ];

    for (const query of invalidQueries) {
      const response = await fetchHandler(new Request(`http://127.0.0.1:4820/api/merged-pr-analytics?${query}`));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "invalid repo/base/days" });
    }
    expect(calls).toBe(0);
  });
});

test("file reads preserve transport and quota failures instead of reporting missing files", async () => {
  const root = mkdtempSync(join(tmpdir(), "cockpit-http-file-errors-"));
  const gh = join(root, "gh");
  writeFileSync(gh, "#!/bin/sh\nprintf 'fixture-token\\n'\n", { mode: 0o755 });
  const moduleUrl = new URL("./http.ts", import.meta.url).href;
  try {
    const script = `
      import { buildFetchHandler } from ${JSON.stringify(moduleUrl)};
      const handler = buildFetchHandler(4820);
      const request = () => new Request("http://127.0.0.1:4820/api/file?repo=example/widgets&path=src/value.ts&sha=${"a".repeat(40)}");
      globalThis.fetch = async () => { throw new TypeError("socket closed"); };
      const unavailable = await handler(request());
      const resetAt = Math.floor(Date.now() / 1000) + 600;
      globalThis.fetch = async () => Response.json({ message: "API rate limit exceeded" }, {
        status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(resetAt), "x-ratelimit-resource": "core" },
      });
      const limited = await handler(request());
      console.log(JSON.stringify({
        unavailable: { status: unavailable.status, body: await unavailable.json() },
        limited: { status: limited.status, body: await limited.json(), retryAfter: limited.headers.get("retry-after") },
      }));
    `;
    const child = Bun.spawn([process.execPath, "-e", script], {
      env: { ...Bun.env, COCKPIT_DATA_DIR: join(root, "data"), COCKPIT_GH_BIN: gh, COCKPIT_MOCK: "", COCKPIT_MOCK_DATA: "", COCKPIT_SENTRY_DSN: "" },
      stdout: "pipe", stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    if (code !== 0) throw new Error(stderr);
    const outcome = JSON.parse(stdout);
    expect(outcome.unavailable.status).toBe(503);
    expect(outcome.unavailable.body.kind).toBe("transport");
    expect(outcome.limited.status).toBe(403);
    expect(outcome.limited.body.kind).toBe("quota");
    expect(Number(outcome.limited.retryAfter)).toBeGreaterThan(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("hosted update policy", () => {
  test("hides updates and rejects update requests when updates are disabled", async () => {
    const previous = process.env.COCKPIT_UPDATE_DISABLED;
    process.env.COCKPIT_UPDATE_DISABLED = "1";
    try {
      const fetchHandler = buildFetchHandler(4820);
      const versionResponse = await fetchHandler(new Request("http://127.0.0.1:4820/api/version"));
      const updateResponse = await fetchHandler(new Request("http://127.0.0.1:4820/api/update", { method: "POST" }));
      const checkResponse = await fetchHandler(new Request("http://127.0.0.1:4820/api/version", { method: "POST" }));

      expect(versionResponse.status).toBe(200);
      expect(await versionResponse.json()).toMatchObject({ updateAvailable: false });
      expect(updateResponse.status).toBe(403);
      expect(await updateResponse.json()).toEqual({ error: "updates are disabled for this installation" });
      expect(checkResponse.status).toBe(403);
      expect(await checkResponse.json()).toEqual({ error: "updates are disabled for this installation" });
    } finally {
      if (previous === undefined) delete process.env.COCKPIT_UPDATE_DISABLED;
      else process.env.COCKPIT_UPDATE_DISABLED = previous;
    }
  });
});

describe("PR link bridge", () => {
  const fetchHandler = buildFetchHandler(4820);

  test("redirects the local HTTP URL to the registered app protocol", async () => {
    const response = await fetchHandler(new Request("http://127.0.0.1:4820/open/pr/example-org/webapp/5950"));

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("prcockpit://pr/example-org/webapp/5950");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  test("rejects malformed PR paths instead of producing an arbitrary protocol URL", async () => {
    const response = await fetchHandler(new Request("http://127.0.0.1:4820/open/pr/example-org/webapp/not-a-number"));

    expect(response.status).toBe(400);
  });

  test.each([
    ["/open/github.com/example-org/webapp/pull/5950", "prcockpit://github.com/example-org/webapp/pull/5950"],
    ["/open/https://github.com/example-org/webapp/pull/5950/files", "prcockpit://github.com/example-org/webapp/pull/5950/files"],
    ["/open/github.com/example-org/webapp/pull/5950/commits/0123abc?w=1", "prcockpit://github.com/example-org/webapp/pull/5950/commits"],
  ])("redirects a GitHub PR page path %s to the app protocol", async (path, location) => {
    const response = await fetchHandler(new Request(`http://127.0.0.1:4820${path}`));

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(location);
  });

  test.each([
    "/open/github.com/example-org/webapp/issues/5950",
    "/open/github.com/example-org/webapp/pull/0",
    "/open/github.com/example-org/web%22app/pull/5950",
    "/open/github.com/example-org/webapp/pull/5950/fi%3Ales",
  ])("rejects a malformed GitHub PR page path %s", async (path) => {
    const response = await fetchHandler(new Request(`http://127.0.0.1:4820${path}`));

    expect(response.status).toBe(400);
  });
});

describe("agent PR summary", () => {
  const detail = {
    title: "Fix calendar recurrence",
    body: "Keep recurrence expansion bounded.",
    url: "https://github.com/example-org/webapp/pull/6133",
    state: "OPEN",
    isDraft: false,
    mergeStateStatus: "CLEAN",
    mergeable: "MERGEABLE",
    reviewDecision: "REVIEW_REQUIRED",
    updatedAt: "2026-07-22T10:00:00Z",
    headRefName: "reconcile-cooldown",
    headRefOid: "a".repeat(40),
    reviews: { nodes: [] },
    reviewRequests: { nodes: [] },
    comments: { nodes: [] },
    lastCommit: {
      nodes: [{
        commit: {
          statusCheckRollup: {
            state: "PENDING",
            contexts: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                { __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: null, isRequired: true },
                { __typename: "CheckRun", name: "tests", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: null, isRequired: true },
                { __typename: "CheckRun", name: "review", status: "IN_PROGRESS", conclusion: null, detailsUrl: "https://example.com/review", isRequired: false },
                { __typename: "StatusContext", context: "deploy", state: "FAILURE", targetUrl: "https://example.com/deploy", isRequired: true },
                { __typename: "CheckRun", name: "trpc compat", status: "COMPLETED", conclusion: "SKIPPED", detailsUrl: null, isRequired: true },
                { __typename: "CheckRun", name: "browser", status: "COMPLETED", conclusion: "CANCELLED", detailsUrl: null, isRequired: false },
              ],
            },
          },
        },
      }],
    },
    reviewThreads: {
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [
        {
          id: "thread-calendar",
          isResolved: false,
          isOutdated: false,
          path: "src/calendar.ts",
          line: 42,
          comments: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [{ author: { login: "reviewer" }, body: "Handle  the\nDST boundary.", createdAt: "2026-07-22T09:00:00Z" }],
          },
        },
        {
          id: "thread-calendar-outdated",
          isResolved: false,
          isOutdated: true,
          path: "src/calendar.ts",
          line: null,
          comments: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [{ author: { login: "theo" }, body: "This still needs follow-up.", createdAt: "2026-07-22T09:30:00Z" }],
          },
        },
        { id: "thread-resolved", isResolved: true, isOutdated: false, path: "old.ts", line: 1, comments: { nodes: [] } },
      ],
    },
  } as unknown as PrDetail;

  test("includes every fetched check and the checked head", () => {
    const summary = buildPrAgentSummary("example-org/webapp#6133", detail, null);

    expect(summary.head).toBe("reconcile-cooldown");
    expect(summary.headSha).toBe("a".repeat(40));
    expect(summary.ci).toEqual({
      headSha: "a".repeat(40),
      checksFetched: true,
      state: "PENDING",
      complete: false,
      passed: 2,
      running: 1,
      failed: 1,
      cancelled: 1,
      skipped: 1,
      checks: [
        { name: "lint", state: "passed", required: true, url: null, logBytes: null },
        { name: "tests", state: "passed", required: true, url: null, logBytes: null },
        { name: "review", state: "running", required: false, url: "https://example.com/review", logBytes: null },
        { name: "deploy", state: "failed", required: true, url: "https://example.com/deploy", logBytes: null },
        { name: "trpc compat", state: "skipped", required: true, url: null, logBytes: null },
        { name: "browser", state: "cancelled", required: false, url: null, logBytes: null },
      ],
      workflowRuns: [],
    });
    expect(summary.openComments).toEqual([
      {
        handle: reviewThreadHandle("thread-calendar"),
        path: "src/calendar.ts",
        line: 42,
        outdated: false,
        comments: [{ author: "reviewer", body: "Handle  the\nDST boundary.", createdAt: "2026-07-22T09:00:00Z" }],
      },
      {
        path: "src/calendar.ts",
        handle: reviewThreadHandle("thread-calendar-outdated"),
        line: null,
        outdated: true,
        comments: [{ author: "theo", body: "This still needs follow-up.", createdAt: "2026-07-22T09:30:00Z" }],
      },
    ]);
    expect(summary.openCommentsComplete).toBe(true);
  });

  test("lists review bodies with author and verdict, skipping bodyless reviews", () => {
    const reviewed = structuredClone(detail) as PrDetail;
    reviewed.reviews = {
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [
        { id: "r1", databaseId: 77, author: { login: "review-bot" }, state: "CHANGES_REQUESTED", body: "Blocked · 2/5\n\nMissing tests.", submittedAt: "2026-07-22T09:40:00Z" },
        { id: "r2", databaseId: 78, author: { login: "theo" }, state: "APPROVED", body: "", submittedAt: "2026-07-22T09:50:00Z" },
      ],
    } as unknown as PrDetail["reviews"];

    const summary = buildPrAgentSummary("example-org/webapp#6133", reviewed, null);
    expect(summary.reviews).toEqual([{
      author: "review-bot",
      state: "CHANGES_REQUESTED",
      body: "Blocked · 2/5\n\nMissing tests.",
      createdAt: "2026-07-22T09:40:00Z",
      url: "https://github.com/example-org/webapp/pull/6133#pullrequestreview-77",
    }]);
    expect(summary.reviewsComplete).toBe(true);
    expect(formatPrAgentSummary(summary)).toContain("- @review-bot · changes requested · 2026-07-22T09:40:00Z: Blocked · 2/5 Missing tests.");
  });


  test("drops a failed check the moment the same job is queued again, so agents never chase a stale run", () => {
    const rerun = structuredClone(detail) as PrDetail;
    const nodes = rerun.lastCommit.nodes[0]!.commit.statusCheckRollup!.contexts.nodes as unknown[];
    nodes.push(
      { __typename: "CheckRun", name: "flaky", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: null, isRequired: false },
      { __typename: "CheckRun", name: "flaky", status: "QUEUED", conclusion: null, detailsUrl: null, isRequired: false },
      { __typename: "CheckRun", name: "browser", status: "QUEUED", conclusion: null, detailsUrl: null, isRequired: false },
    );

    const ci = buildPrAgentSummary("example-org/webapp#6133", rerun, null).ci;
    expect(ci.checks.filter((c) => c.name === "flaky")).toEqual([
      { name: "flaky", state: "running", required: false, url: null, logBytes: null },
    ]);
    expect(ci.checks.filter((c) => c.name === "browser")).toEqual([
      { name: "browser", state: "running", required: false, url: null, logBytes: null },
    ]);
    expect(ci.failed).toBe(1);
    expect(ci.cancelled).toBe(0);
    expect(ci.running).toBe(3);
  });

  test("successful replacement runs exclude cancelled history and zero-job workflows block success", async () => {
    const repo = "test/current-workflows";
    const head = detail.headRefOid;
    const current = structuredClone(detail);
    const rollup = current.lastCommit.nodes[0]!.commit.statusCheckRollup!;
    rollup.state = "FAILURE";
    const check = (id: number, workflow: string, conclusion: string) => ({
      __typename: "CheckRun" as const, name: "gate", status: "COMPLETED", conclusion,
      detailsUrl: null, startedAt: null, completedAt: null, isRequired: true,
      checkSuite: { workflowRun: { databaseId: id, workflow: { name: workflow } } },
    });
    rollup.contexts.nodes = [check(12, "Desktop", "SUCCESS"), check(11, "Desktop", "CANCELLED")];
    renewActionsLease(repo, 1, head);
    markActionsLeaseBootstrapped(repo, 1, head);
    for (const id of [11, 12]) {
      upsertWorkflowRun({
        repo, run_id: id, run_attempt: 1, pr_number: 1, head_sha: head,
        head_branch: current.headRefName, workflow_name: "Desktop", workflow_path: "desktop.yml",
        status: "completed", conclusion: id === 12 ? "success" : "cancelled",
        event_at: "2026-09-21T21:39:00Z", html_url: null,
      });
      upsertRunJob({
        repo, job_id: id, run_id: id, run_attempt: 1, head_sha: head,
        head_branch: current.headRefName, workflow_name: "Desktop", name: "gate",
        status: "completed", conclusion: id === 12 ? "success" : "cancelled",
        started_at: null, completed_at: null, html_url: null, runner_name: null,
        runner_group_name: null, labels_json: "[]", failed_step: null,
      });
      markWorkflowRunJobsFetched(repo, id, 1);
    }
    try {
      expect(buildPrAgentSummary(`${repo}#1`, current, null).ci).toMatchObject({
        state: "SUCCESS", complete: true, passed: 1, cancelled: 0, failed: 0,
      });
      expect(listRunJobs(repo, head).map((job) => job.conclusion).sort()).toEqual(["cancelled", "success"]);
      upsertWorkflowRun({
        repo, run_id: 13, run_attempt: 1, pr_number: 1, head_sha: head,
        head_branch: current.headRefName, workflow_name: "Mobile", workflow_path: "mobile.yml",
        status: "pending", conclusion: null, event_at: "2026-09-21T21:40:00Z", html_url: null,
      });
      markWorkflowRunJobsFetched(repo, 13, 1);
      upsertCachedPrDetail({ repo, number: 1, head_sha: head, detail_json: JSON.stringify(current), fetched_at: new Date().toISOString() });
      const selected = await buildFetchHandler(4820)(new Request(
        `http://127.0.0.1:4820/api/agent/pr/test/current-workflows/1/jobs?format=json&runId=13`,
      ));
      expect(selected.status).toBe(200);
      expect(await selected.json()).toMatchObject({ selectedRun: { id: 13, status: "pending" }, jobs: [] });
      expect(buildPrAgentSummary(`${repo}#1`, current, null).ci).toMatchObject({
        state: "PENDING", complete: false, passed: 1, failed: 0,
      });
      db.query("DELETE FROM workflow_runs WHERE repo = ?").run(repo);
      expect(buildPrAgentSummary(`${repo}#1`, current, null).ci).toMatchObject({
        state: "PENDING", complete: false,
      });
    } finally {
      for (const table of ["workflow_runs", "run_jobs", "actions_leases", "pr_detail_cache"]) db.query(`DELETE FROM ${table} WHERE repo = ?`).run(repo);
    }
  });

  test("a run cancelled before any job settles CI visibly, and a check's log size is its own job's", () => {
    const repo = "test/zero-job-settled";
    const current = structuredClone(detail);
    const head = current.headRefOid;
    current.lastCommit.nodes[0]!.commit.statusCheckRollup!.contexts.nodes = [{
      __typename: "CheckRun" as const, databaseId: 21, name: "gate", status: "COMPLETED", conclusion: "SKIPPED",
      detailsUrl: null, startedAt: null, completedAt: null, isRequired: true,
      checkSuite: { workflowRun: { databaseId: 20, workflow: { name: "Gate" } } },
    }];
    renewActionsLease(repo, 1, head);
    markActionsLeaseBootstrapped(repo, 1, head);
    const run = (id: number, workflow: string, conclusion: string) => {
      upsertWorkflowRun({
        repo, run_id: id, run_attempt: 1, pr_number: 1, head_sha: head, head_branch: current.headRefName,
        workflow_name: workflow, workflow_path: `${workflow}.yml`, status: "completed", conclusion,
        event_at: `2026-11-13T06:${id}:00Z`, html_url: null,
      });
      markWorkflowRunJobsFetched(repo, id, 1);
    };
    const job = (id: number, conclusion: string) => upsertRunJob({
      repo, job_id: id, run_id: id - 1, run_attempt: 1, head_sha: head, head_branch: current.headRefName,
      workflow_name: "Gate", name: "gate", status: "completed", conclusion, started_at: null, completed_at: null,
      html_url: null, runner_name: null, runner_group_name: null, labels_json: "[]", failed_step: null,
    });
    run(18, "Gate", "success");
    job(19, "success");
    saveRunJobLog(repo, 19, 18, 1, head, Bun.gzipSync(Buffer.from("earlier success")), 15);
    run(20, "Gate", "skipped");
    job(21, "skipped");
    run(30, "Approval", "cancelled");
    try {
      const summary = buildPrAgentSummary(`${repo}#1`, current, null);
      expect(summary.ci).toMatchObject({
        state: "CANCELLED", complete: true, cancelled: 0, checks: [{ name: "gate", logBytes: null }],
        workflowRuns: [{ id: 30, workflow: "Approval", holds: "CANCELLED" }],
      });
      expect(formatPrAgentSummary(summary, { digest: true })).toContain("- WORKFLOW CANCELLED: Approval · run 30 attempt 1");
    } finally {
      for (const table of ["workflow_runs", "run_jobs", "actions_leases"]) db.query(`DELETE FROM ${table} WHERE repo = ?`).run(repo);
    }
  });

  test("a replacement check repairs missing run coverage even under continuous webhooks", async () => {
    const repo = "test/replaced-run";
    const current = structuredClone(detail);
    const head = current.headRefOid;
    const nodes = current.lastCommit.nodes[0]!.commit.statusCheckRollup!.contexts.nodes;
    nodes.length = 0;
    const calls: string[] = [];
    const run = (id: number) => ({
      id, run_attempt: 1, head_sha: head, head_branch: "feature", name: "Triage", path: "triage.yml",
      status: "completed", conclusion: "skipped", updated_at: "2026-10-18T10:00:00Z", html_url: null,
    });
    const catalog = [run(10)];
    const refresh = () => cacheGithubActionsForCommit(repo, 1, head, {
      webhookCoveredSince: () => 0,
      fetchWorkflowRuns: async () => { calls.push("runs"); return catalog; },
      fetchRunJobs: async (_, id) => { calls.push(`jobs:${id}`); return []; },
      fetchJobLog: async () => "",
      restRemaining: async () => 5000,
    }, true, current.lastCommit);
    const ci = () => buildPrAgentSummary(`${repo}#1`, current, null).ci;
    const check = (id: number) => nodes.push({
      __typename: "CheckRun", databaseId: id, name: "triage", status: "COMPLETED", conclusion: "SKIPPED",
      detailsUrl: null, startedAt: null, completedAt: null, isRequired: false,
      checkSuite: { workflowRun: { databaseId: id, workflow: { name: "Triage" } } },
    });
    try {
      check(10);
      await refresh();
      expect(ci()).toMatchObject({ state: "SUCCESS", complete: true, skipped: 1 });
      check(20);
      expect(ci()).toMatchObject({ state: "PENDING", complete: false, skipped: 1 });
      await refresh();
      expect(ci()).toMatchObject({ state: "PENDING", complete: false });
      catalog.push(run(20));
      await refresh();
      expect(ci()).toMatchObject({ state: "SUCCESS", complete: true, skipped: 1 });
      check(15); // Delayed, superseded check is not a gap.
      await refresh();
      expect(calls).toEqual(["runs", "jobs:10", "runs", "runs", "jobs:20"]);
    } finally {
      for (const table of ["workflow_runs", "run_jobs", "actions_leases"]) db.query(`DELETE FROM ${table} WHERE repo = ?`).run(repo);
    }
  });

  test("settled head coverage survives lease expiry and newer detail snapshots with metadata-only runs", () => {
    const repo = "test/settled-metadata";
    const current = structuredClone(detail);
    const rollup = current.lastCommit.nodes[0]!.commit.statusCheckRollup!;
    // Captured shape: an earlier required success, then a skipped metadata-only workflow.
    rollup.contexts.nodes = [10, 20].map((id) => ({
      __typename: "CheckRun" as const, databaseId: id, name: id === 10 ? "Important (Backend)" : "Backend metadata-only",
      status: "COMPLETED", conclusion: id === 10 ? "SUCCESS" : "SKIPPED", isRequired: id === 10,
      detailsUrl: null, startedAt: null, completedAt: null,
      checkSuite: { workflowRun: { databaseId: id, workflow: { name: "Backend" } } },
    }));
    renewActionsLease(repo, 1, current.headRefOid);
    markActionsLeaseBootstrapped(repo, 1, current.headRefOid);
    for (const id of [10, 20]) {
      upsertWorkflowRun({
        repo, run_id: id, run_attempt: 1, pr_number: 1, head_sha: current.headRefOid,
        head_branch: current.headRefName, workflow_name: "Backend", workflow_path: "backend.yml",
        status: "completed", conclusion: id === 10 ? "success" : "skipped",
        event_at: "2026-10-18T10:00:00Z", html_url: null,
      });
      upsertRunJob({
        repo, job_id: id, run_id: id, run_attempt: 1, head_sha: current.headRefOid,
        head_branch: current.headRefName, workflow_name: "Backend",
        name: id === 10 ? "Important (Backend)" : "Backend metadata-only",
        status: "completed", conclusion: id === 10 ? "success" : "skipped",
        started_at: null, completed_at: null, html_url: null, runner_name: null,
        runner_group_name: null, labels_json: "[]", failed_step: null,
      });
      markWorkflowRunJobsFetched(repo, id, 1);
    }
    try {
      const before = buildPrAgentSummary(`${repo}#1`, current, null).ci;
      expect(before).toMatchObject({ state: "SUCCESS", complete: true, passed: 1, skipped: 1, running: 0 });
      db.query("UPDATE actions_leases SET expires_at = '2000-01-01', bootstrapped_at = '2026-10-18T10:00:00Z' WHERE repo = ?").run(repo);
      const snapshot = { ...current, agentSnapshot: snapshotStatus("2026-10-18T10:01:00Z", null) };
      expect(buildPrAgentSummary(`${repo}#1`, snapshot, null).ci).toEqual(before);
      renewActionsLease(repo, 1, current.headRefOid);
      expect(buildPrAgentSummary(`${repo}#1`, snapshot, null).ci).toEqual(before);
      // Reusing the required name honestly shows skipped, but still satisfies branch protection.
      const metadata = rollup.contexts.nodes[1]!;
      if (metadata.__typename !== "CheckRun") throw new Error("expected metadata check fixture");
      metadata.name = "Important (Backend)";
      metadata.isRequired = true;
      expect(buildPrAgentSummary(`${repo}#1`, snapshot, null).ci).toMatchObject({
        state: "SUCCESS", complete: true, passed: 0, skipped: 1,
      });
      rollup.contexts.pageInfo!.hasNextPage = true;
      expect(buildPrAgentSummary(`${repo}#1`, snapshot, null).ci).toMatchObject({ state: "PENDING", complete: false });
      rollup.contexts.pageInfo!.hasNextPage = false;
      db.query("UPDATE workflow_runs SET jobs_fetched_at = NULL WHERE repo = ? AND run_id = 20").run(repo);
      expect(buildPrAgentSummary(`${repo}#1`, snapshot, null).ci).toMatchObject({ state: "PENDING", complete: false });
      markWorkflowRunJobsFetched(repo, 20, 1);
      expect(buildPrAgentSummary(`${repo}#1`, { ...snapshot, headRefOid: "b".repeat(40) }, null).ci)
        .toMatchObject({ state: "PENDING", complete: false });
    } finally {
      for (const table of ["workflow_runs", "run_jobs", "actions_leases"]) db.query(`DELETE FROM ${table} WHERE repo = ?`).run(repo);
    }
  });

  test("keeps a four-minute-old snapshot recent without newer webhook evidence", () => {
    const fetchedAt = new Date(Date.now() - 4 * 60_000).toISOString();
    const agentSnapshot = snapshotStatus(fetchedAt, null);
    const output = formatPrAgentSummary(buildPrAgentSummary("example-org/webapp#6133", { ...detail, agentSnapshot }, null));

    expect(agentSnapshot).toEqual({
      fetchedAt,
      freshness: "recent",
      newerActivityAt: null,
    });
    expect(output).toContain(`Cached snapshot: 4m old · ${fetchedAt}`);
    expect(output).not.toContain("Cached snapshot: OUTDATED");
    expect(output).not.toContain("Cached snapshot is stale");
  });

  test("marks old, invalid, and future-dated snapshots outdated without webhook evidence", () => {
    const now = Date.parse("2026-09-05T12:51:47.000Z");
    expect(snapshotStatus("2026-09-04T12:51:31.191Z", null, now).freshness).toBe("outdated");
    expect(snapshotStatus("not-a-timestamp", null, now).freshness).toBe("outdated");
    expect(snapshotStatus("2026-09-05T12:52:00.000Z", null, now).freshness).toBe("outdated");
  });

  test("marks a snapshot outdated when a later webhook is known", () => {
    expect(snapshotStatus("2026-07-22T13:45:00Z", "2026-07-22T13:46:00Z")).toEqual({
      fetchedAt: "2026-07-22T13:45:00Z",
      freshness: "outdated",
      newerActivityAt: "2026-07-22T13:46:00Z",
    });
  });

  test("labels cached data when quota prevents refresh", () => {
    const fetchedAt = new Date(Date.now() - 11 * 60_000).toISOString();
    const newerActivityAt = new Date().toISOString();
    const resetAt = "2026-07-22T14:10:52.000Z";
    const summary = buildPrAgentSummary("example-org/webapp#6133", {
      ...detail,
      agentSnapshot: {
        fetchedAt,
        freshness: "outdated",
        newerActivityAt,
      },
    }, {
      rest: { limit: 5_000, used: 1, remaining: 4_999, resetAt },
      graphql: { limit: 5_000, used: 5_000, remaining: 0, resetAt },
      search: { limit: 30, used: 0, remaining: 30, resetAt },
      fetchedAt,
    });
    const original = getSetting("rest_fallback_enabled");
    setSetting("rest_fallback_enabled", "false");
    let output: string;
    let withFallback: string;
    try {
      output = formatPrAgentSummary(summary);
      setSetting("rest_fallback_enabled", "true");
      withFallback = formatPrAgentSummary(summary);
    } finally {
      setSetting("rest_fallback_enabled", original ?? "true");
    }
    // REST still refreshes the PR while GraphQL is empty, so the snapshot is not stuck.
    expect(withFallback).not.toContain("Refresh unavailable");

    expect(summary.snapshot).toEqual({ fetchedAt, freshness: "outdated", newerActivityAt });

    expect(output).toContain(`Cached snapshot: OUTDATED · 11m old · ${fetchedAt}`);
    expect(output).toContain(`Refresh unavailable until ${resetAt}: GitHub GraphQL quota exhausted.`);
    expect(output).toContain("Cached snapshot: OUTDATED");
    expect(output).toContain(`Known newer activity: webhook received ${newerActivityAt}.`);
    expect(output).toContain("This snapshot does not include that activity.");
    expect(output).toContain("Checks: 2 passed · 1 running · 1 failed · 1 cancelled · 1 skipped · 6 total");
    expect(output).toContain("## Body\n\nKeep recurrence expansion bounded.");
    expect(output).toContain("FAILED required: deploy");
    expect(output).toContain("SKIPPED required: trpc compat");
    expect(output).toContain("CANCELLED: browser");
    expect(output).toContain("`src/calendar.ts:42`");
    expect(output).toContain("`src/calendar.ts` · OUTDATED");
    expect(output).toContain("Head SHA: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  });

  test("omits the body with a read pointer when includeBody is false", () => {
    const output = formatPrAgentSummary(buildPrAgentSummary("example-org/webapp#6133", detail, null), { body: false });
    expect(output).toContain("## Body\n\n_Omitted. Read it with `pr-cockpit example-org/webapp#6133`._");
    expect(output).not.toContain("Keep recurrence expansion bounded.");
    expect(output).toContain("## Cockpit Status");
  });

  test("flags outdated auto-resolve-marker threads for manual resolution", () => {
    const original = getSetting("review_bots");
    const marked = structuredClone(detail);
    marked.reviewThreads.nodes[1]!.comments.nodes[0]!.body = "Fixed in the latest push. <!-- example-reviewer-inline -->";
    try {
      setSetting("review_bots", JSON.stringify([{ login: "example-reviewer", patterns: [], staleMarker: "example-reviewer-inline" }]));
      const output = formatPrAgentSummary(buildPrAgentSummary("example-org/webapp#6133", marked, null));
      expect(output).toContain(
        `- \`${reviewThreadHandle("thread-calendar-outdated")}\` · \`src/calendar.ts\` · OUTDATED · STALE AUTO-RESOLVE — resolve manually`,
      );

      setSetting("review_bots", "[]");
      expect(formatPrAgentSummary(buildPrAgentSummary("example-org/webapp#6133", marked, null))).not.toContain("STALE AUTO-RESOLVE — resolve manually");
    } finally {
      if (original === null) db.query("DELETE FROM settings WHERE key = 'review_bots'").run();
      else setSetting("review_bots", original);
    }
  });

  test("labels paginated checks and comments as partial", () => {
    const partial = structuredClone(detail);
    partial.lastCommit.nodes[0]!.commit.statusCheckRollup!.contexts.pageInfo = { hasNextPage: true, endCursor: "checks" };
    partial.reviewThreads.nodes[0]!.comments.pageInfo = { hasNextPage: true, endCursor: "comments" };
    const output = formatPrAgentSummary(buildPrAgentSummary("example-org/webapp#6133", partial, null));

    expect(output).toContain("_Partial: review threads or replies may be missing._");
  });

  test("distinguishes an empty check result from a missing check result", () => {
    const empty = structuredClone(detail);
    empty.lastCommit.nodes[0]!.commit.statusCheckRollup = null;
    expect(buildPrAgentSummary("example-org/webapp#6133", empty, null).ci).toMatchObject({
      checksFetched: true,
      complete: false,
      checks: [],
    });

    const missing = structuredClone(detail);
    missing.lastCommit.nodes = [];
    expect(buildPrAgentSummary("example-org/webapp#6133", missing, null).ci).toMatchObject({
      checksFetched: false,
      complete: false,
      checks: [],
    });
  });

  test("does not claim legacy comment snapshots are complete without pagination metadata", () => {
    const partial = structuredClone(detail);
    delete partial.reviewThreads.pageInfo;
    delete partial.reviewThreads.nodes[0]!.comments.pageInfo;

    expect(buildPrAgentSummary("example-org/webapp#6133", partial, null).openCommentsComplete).toBe(false);
  });
  test("renders only REST comments supplied for the requested since boundary", () => {
    const since = "2026-07-22T10:00:00Z";
    const output = formatPrAgentSummary(buildPrAgentSummary("example-org/webapp#6133", detail, null, since, [{
      kind: "thread",
      author: "reviewer",
      body: "  Keep this\nbounded. ",
      createdAt: "2026-07-22T10:05:00Z",
      path: "src/calendar.ts",
      line: 42,
      state: null,
      url: "https://github.com/example-org/webapp/pull/6133#discussion_r1",
    }]));

    expect(output).toContain(`## New Comments Since ${since}`);
    expect(output).toContain("thread · `src/calendar.ts:42`: Keep this bounded.");
    expect(output).toContain("https://github.com/example-org/webapp/pull/6133#discussion_r1");
    expect(output).not.toContain("Handle the DST boundary.");
  });

  test("keeps long comment bodies intact in the summary and compacts them only in markdown", () => {
    const long = `${"Finding: keep this bounded.\n\n".repeat(60)}final finding`;
    const threaded = structuredClone(detail);
    threaded.reviewThreads.nodes[0]!.comments.nodes[0]!.body = long;
    const summary = buildPrAgentSummary("example-org/webapp#6133", threaded, null, "2026-07-22T10:00:00Z", [{
      kind: "comment",
      author: "github-actions",
      body: long,
      createdAt: "2026-07-22T10:05:00Z",
      path: null,
      line: null,
      state: null,
      url: null,
    }]);

    expect(summary.newComments[0]!.body).toBe(long);
    expect(summary.openComments[0]!.comments[0]!.body).toBe(long);
    const output = formatPrAgentSummary(summary);
    expect(output).not.toContain("final finding");
    expect(output).toContain("Finding: keep this bounded. Finding: keep this bounded.");
  });

  test("digest renders only the delta: new comments plus failing checks", () => {
    const since = "2026-07-22T10:00:00Z";
    const output = formatPrAgentSummary(buildPrAgentSummary("example-org/webapp#6133", detail, null, since, [{
      kind: "review comment",
      author: "reviewer",
      body: "Keep this bounded.",
      createdAt: "2026-07-22T10:05:00Z",
      path: "src/calendar.ts",
      line: 42,
      state: null,
      url: "https://github.com/example-org/webapp/pull/6133#discussion_r1",
    }]), { digest: true });

    expect(output).toContain("- @reviewer · review comment · `src/calendar.ts:42`: Keep this bounded.");
    expect(output).toContain("CI: PENDING");
    expect(output).toContain("- FAILED required: deploy");
    expect(output).toContain("- CANCELLED: browser");
    expect(output).not.toContain("# Pull Request");
    expect(output).not.toContain("## ");
    expect(output).not.toContain("Full state");
    expect(output).not.toContain("State: OPEN");
    expect(output).not.toContain("- PASSED");
    expect(output).not.toContain("Quota:");
  });

  test("digest falls back to open review threads when no new comments arrived", () => {
    const output = formatPrAgentSummary(buildPrAgentSummary("example-org/webapp#6133", detail, null, "2026-07-22T10:00:00Z", []), { digest: true });

    expect(output).toContain("Handle the DST boundary.");
    expect(output).not.toContain("_No new comments._");
    expect(output).not.toContain("## Open Review Comments");
  });


  test("rejects malformed agent PR references", async () => {
    const response = await buildFetchHandler(4820)(new Request("http://127.0.0.1:4820/api/agent/pr/example-org/webapp/not-a-number"));
    expect(response.status).toBe(400);
  });

  test("resolves a cached review thread by its displayed handle", async () => {
    const repo = "cockpit-test/thread-resolution";
    const number = 987654325;
    const threadId = "PRRT_test_thread";
    const cachedDetail = {
      headRefOid: "a".repeat(40),
      body: "",
      comments: { nodes: [] },
      reviews: { nodes: [] },
      reviewThreads: {
        nodes: [{ id: threadId, isResolved: false, isOutdated: false, path: "src/value.ts", line: 7, comments: { nodes: [] } }],
      },
    } as unknown as PrDetail;
    upsertCachedPrDetail({
      repo,
      number,
      head_sha: cachedDetail.headRefOid,
      detail_json: JSON.stringify(cachedDetail),
      fetched_at: new Date().toISOString(),
    });
    const resolvedIds: string[] = [];
    const fetchHandler = buildFetchHandler(4820, {
      resolveReviewThread: async (repository, id) => {
        expect(repository).toBe(repo);
        resolvedIds.push(id);
      },
      fetchPrDetail: async () => ({
        ...cachedDetail,
        reviewThreads: { nodes: [{ ...cachedDetail.reviewThreads.nodes[0]!, isResolved: true }] },
      }),
    });
    const requestUrl = `http://127.0.0.1:4820/api/agent/pr/cockpit-test/thread-resolution/${number}/threads/${reviewThreadHandle(threadId)}`;
    const response = await fetchHandler(new Request(requestUrl, {
      method: "POST",
      headers: { "x-pr-cockpit-cli": "1" },
    }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ resolved: true, alreadyResolved: false });
    expect(resolvedIds).toEqual([threadId]);
    expect(JSON.parse(getCachedPrDetail(repo, number)!.detail_json).reviewThreads.nodes[0].isResolved).toBe(true);
    const repeated = await fetchHandler(new Request(requestUrl, {
      method: "POST",
      headers: { "x-pr-cockpit-cli": "1" },
    }));
    expect(await repeated.json()).toEqual({ resolved: true, alreadyResolved: true });
    expect(resolvedIds).toEqual([threadId, threadId]);
  });

  test("normalizes agent-friendly merge and thread mutations", () => {
    const repo = "cockpit-test/agent-mutations";
    const number = 987654327;
    const threadId = "PRRT_agent_mutation";
    const row = trackedPrRow({ repo, number, fetchedAt: new Date().toISOString() });
    const detail = JSON.parse(row.detail_json) as PrDetail;
    detail.reviewThreads.nodes = [{
      id: threadId,
      isResolved: false,
      isOutdated: false,
      path: "src/value.ts",
      line: 7,
      diffSide: "RIGHT",
      comments: {
        nodes: [{
          databaseId: 42,
          diffHunk: "",
          author: null,
          body: "root",
          createdAt: "2026-08-27T00:00:00Z",
          reactions: [],
        }],
      },
    }];
    upsertPr({ ...row, detail_json: JSON.stringify(detail) });
    const threadHandle = reviewThreadHandle(threadId);

    expect(normalizeAgentMutation(repo, number, detail, { kind: "merge", force: true, method: "rebase" })).toEqual({
      kind: "merge",
      force: true,
      baseRef: "main",
      headSha: detail.headRefOid,
      method: "rebase",
      source: "explicit",
    });
    expect(normalizeAgentMutation(repo, number, detail, {
      kind: "reply-to-thread",
      threadHandle,
      body: "fixed",
    })).toEqual({ kind: "reply-to-thread", rootCommentId: 42, body: "fixed" });
    expect(normalizeAgentMutation(repo, number, detail, {
      kind: "resolve-thread",
      threadHandle,
      resolved: false,
    })).toEqual({ kind: "resolve-thread", threadId, resolved: false });

    db.query("DELETE FROM prs WHERE repo = ? AND number = ?").run(repo, number);
  });

  test("accepts trusted CLI mutations through the agent route", async () => {
    const repo = "cockpit-test/agent-mutation-route";
    const number = 987654328;
    upsertPr(trackedPrRow({ repo, number, fetchedAt: new Date().toISOString() }));
    const handler = buildFetchHandler(4820);
    const url = `http://127.0.0.1:4820/api/agent/pr/cockpit-test/agent-mutation-route/${number}/mutations`;
    const denied = await handler(new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ payload: { kind: "auto-merge", enable: true } }),
    }));
    expect(denied.status).toBe(403);

    const accepted = await handler(new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-pr-cockpit-cli": "1" },
      body: JSON.stringify({ payload: { kind: "auto-merge", enable: true } }),
    }));
    expect(accepted.status).toBe(201);
    expect(await accepted.json()).toHaveProperty("id");
  });

  test("recomputes tracked PR rank when resolution refresh fails", async () => {
    const repo = "cockpit-test/thread-rank";
    const number = 987654326;
    const threadId = "PRRT_rank_thread";
    const row = trackedPrRow({ repo, number, fetchedAt: new Date().toISOString() });
    const detail = JSON.parse(row.detail_json) as PrDetail;
    detail.reviewThreads.nodes = [{
      id: threadId,
      isResolved: false,
      isOutdated: false,
      path: "src/value.ts",
      line: 7,
      diffSide: "RIGHT",
      comments: { nodes: [] },
    }];
    upsertPr({ ...row, unresolved_count: 1, needs_me_rank: 1, detail_json: JSON.stringify(detail) });
    const response = await buildFetchHandler(4820, {
      resolveReviewThread: async () => {},
      refreshPr: async () => {
        throw new Error("refresh unavailable");
      },
    })(new Request(
      `http://127.0.0.1:4820/api/agent/pr/cockpit-test/thread-rank/${number}/threads/${reviewThreadHandle(threadId)}`,
      { method: "POST", headers: { "x-pr-cockpit-cli": "1" } },
    ));

    expect(response.status).toBe(200);
    expect(getPr(repo, number)).toMatchObject({ unresolved_count: 0, needs_me_rank: 2 });
    db.query("DELETE FROM prs WHERE repo = ? AND number = ?").run(repo, number);
  });

  test("rejects browser posts to the thread mutation route", async () => {
    const response = await buildFetchHandler(4820)(new Request(
      "http://127.0.0.1:4820/api/agent/pr/example-org/webapp/6700/threads/0123456789",
      {
        method: "POST",
        headers: {
          host: "attacker.example",
          origin: "http://attacker.example",
          "sec-fetch-site": "same-origin",
          "x-pr-cockpit-cli": "1",
        },
      },
    ));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "loopback CLI request required" });
  });

  test("rejects malformed agent diff references", async () => {
    const response = await buildFetchHandler(4820)(new Request("http://127.0.0.1:4820/api/agent/pr/example-org/webapp/not-a-number/diff"));
    expect(response.status).toBe(400);
  });

  test("does not fetch an uncached PR diff from GitHub", async () => {
    const response = await buildFetchHandler(4820)(
      new Request("http://127.0.0.1:4820/api/agent/pr/cockpit-test/uncached/987654322/diff"),
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "PR is not cached yet" });
  });

  test("does not fetch an uncached PR file from GitHub", async () => {
    const response = await buildFetchHandler(4820)(
      new Request("http://127.0.0.1:4820/api/agent/pr/cockpit-test/uncached/987654322/file?path=src%2Fvalue.ts"),
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "PR is not cached yet" });
  });

  test("requires a path for agent file reads", async () => {
    const response = await buildFetchHandler(4820)(new Request("http://127.0.0.1:4820/api/agent/pr/example-org/webapp/6133/file"));
    expect(response.status).toBe(400);
  });

  test("old agent reads deduplicate background refresh and converge", async () => {
    const repo = "cockpit-test/revalidation";
    const number = 987654320;
    const staleDetail = {
      ...detail,
      title: "stale",
      headRefOid: "a".repeat(40),
      headRefName: "revalidation",
      baseRefName: "main",
    } as PrDetail;
    const freshDetail = {
      ...staleDetail,
      title: "fresh",
      headRefOid: "b".repeat(40),
    };
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let markFetchReturned!: () => void;
    const fetchReturned = new Promise<void>((resolve) => {
      markFetchReturned = resolve;
    });
    const refreshFinished = fetchReturned.then(async () => {
      await Promise.resolve();
    });
    let refreshCalls = 0;
    const fetchedAt = new Date().toISOString();
    const fetchHandler = buildFetchHandler(4820, {
      fetchPrDetail: async () => {
        refreshCalls += 1;
        await refreshGate;
        markFetchReturned();
        return freshDetail;
      },
      fetchGithubQuota: async () => ({
        rest: { limit: 5_000, used: 0, remaining: 5_000, resetAt: fetchedAt },
        graphql: { limit: 5_000, used: 0, remaining: 5_000, resetAt: fetchedAt },
        search: { limit: 30, used: 0, remaining: 30, resetAt: fetchedAt },
        fetchedAt,
      }),
      fetchPrCommentsSince: async () => [],
    });
    const url = `http://127.0.0.1:4820/api/agent/pr/cockpit-test/revalidation/${number}?format=json`;

    upsertCachedPrDetail({
      repo,
      number,
      head_sha: staleDetail.headRefOid,
      detail_json: JSON.stringify(staleDetail),
      fetched_at: new Date(Date.now() - 10 * 60_000).toISOString(),
    });

    try {
      const first = await fetchHandler(new Request(url));
      const second = await fetchHandler(new Request(url));
      const firstSummary = await first.json() as { title: string; snapshot: { freshness: string } };
      const secondSummary = await second.json() as { title: string };
      expect(firstSummary.title).toBe("stale");
      expect(firstSummary.snapshot.freshness).toBe("outdated");
      expect(secondSummary.title).toBe("stale");
      expect(refreshCalls).toBe(1);

      releaseRefresh();
      await refreshFinished;

      const refreshed = await fetchHandler(new Request(url));
      const refreshedSummary = await refreshed.json() as {
        title: string;
        headSha: string;
        ci: { headSha: string; checksFetched: boolean; checks: unknown[] };
        snapshot: { freshness: string };
      };
      expect(refreshedSummary.title).toBe("fresh");
      expect(refreshedSummary.headSha).toBe("b".repeat(40));
      expect(refreshedSummary.ci).toMatchObject({
        headSha: "b".repeat(40),
        checksFetched: true,
      });
      expect(refreshedSummary.ci.checks).toHaveLength(6);
      expect(refreshedSummary.snapshot.freshness).toBe("recent");
      expect(refreshCalls).toBe(1);
    } finally {
      releaseRefresh();
      if (refreshCalls > 0) await refreshFinished;
      db.query("DELETE FROM pr_detail_cache WHERE repo = ? AND number = ?").run(repo, number);
    }
  });

  test("an agent read refreshes only what events changed, and CI events may trail unless it listens", async () => {
    const repo = "test/agent-scope";
    const now = Date.parse("2026-10-25T12:00:00Z");
    setSystemTime(now);
    const window = { limit: 5000, used: 0, remaining: 5000, resetAt: new Date(now).toISOString() };
    const scopes: string[] = [];
    let covered: number | null = 0;
    const handler = buildFetchHandler(4820, {
      fetchGithubQuota: async () => ({ rest: window, graphql: window, search: window, fetchedAt: window.resetAt }),
      webhookCoveredSince: () => covered,
      refreshPr: async (_repo, _number, _source, scope) => { scopes.push(scope ?? "all"); },
    });
    const ago = (seconds: number) => new Date(now - seconds * 1000).toISOString();
    const read = async (number: number, fetched: number, events: Array<["checks" | "review" | "all", number]>, query = "") => {
      scopes.length = 0;
      upsertPr(trackedPrRow({ repo, number, fetchedAt: ago(fetched) }));
      for (const [scope, at] of events) recordPrWebhookActivity(repo, number, ago(at), scope);
      const summary = await (await handler(new Request(`http://127.0.0.1:4820/api/agent/pr/${repo}/${number}?format=json${query}`))).json() as { snapshot: { newerActivityAt: string | null } };
      return { scopes: [...scopes], newer: summary.snapshot.newerActivityAt !== null };
    };
    try {
      expect(await read(1, 45, [["checks", 5]])).toEqual({ scopes: [], newer: true });
      expect(await read(2, 45, [["checks", 5]], "&listen=1")).toEqual({ scopes: ["checks"], newer: true });
      expect(await read(3, 20, [["checks", 5]], "&listen=1")).toEqual({ scopes: [], newer: true });
      expect(await read(4, 90, [["checks", 5]])).toEqual({ scopes: ["checks"], newer: true });
      expect(await read(5, 20, [["review", 5]])).toEqual({ scopes: ["review"], newer: true });
      expect(await read(6, 20, [["review", 10], ["checks", 5]])).toEqual({ scopes: ["all"], newer: true });
      expect(await read(7, 20, [["all", 10], ["checks", 5]])).toEqual({ scopes: ["all"], newer: true });
      expect(await read(8, 90, [["review", 100], ["checks", 5]])).toEqual({ scopes: ["checks"], newer: true });
      expect(await read(10, 20 * 60, [])).toEqual({ scopes: [], newer: false });
      expect(await read(11, 31 * 60, [])).toEqual({ scopes: ["all"], newer: false });
      covered = null;
      expect(await read(9, 45, [["checks", 5]])).toEqual({ scopes: ["all"], newer: true });
    } finally {
      setSystemTime();
      for (const table of ["prs", "pr_detail_cache", "pr_webhook_activity"]) db.query(`DELETE FROM ${table} WHERE repo = ?`).run(repo);
    }
  });

  test("a merged PR outside the inbox is not reread by age, unless its checks still run or coverage is gone", async () => {
    const repo = "test/agent-merged";
    const now = Date.parse("2026-10-25T12:00:00Z");
    setSystemTime(now);
    const window = { limit: 5000, used: 0, remaining: 5000, resetAt: new Date(now).toISOString() };
    let covered: number | null = 0;
    let fetches = 0;
    const read = async (number: number, state: string, status: string) => {
      const row = trackedPrRow({ repo, number, fetchedAt: new Date(now - 10 * 60_000).toISOString() });
      const detail = JSON.parse(row.detail_json);
      detail.state = state;
      detail.lastCommit = { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [
        { __typename: "CheckRun", name: "build", status, conclusion: status === "COMPLETED" ? "SUCCESS" : null },
      ] } } } }] };
      upsertCachedPrDetail({ repo, number, head_sha: row.head_sha, detail_json: JSON.stringify(detail), fetched_at: row.fetched_at });
      fetches = 0;
      const handler = buildFetchHandler(4820, {
        fetchGithubQuota: async () => ({ rest: window, graphql: window, search: window, fetchedAt: window.resetAt }),
        webhookCoveredSince: () => covered,
        fetchPrDetail: async () => { fetches++; return detail; },
        cacheGithubActionsForCommit: async () => {},
      });
      const summary = await (await handler(new Request(`http://127.0.0.1:4820/api/agent/pr/${repo}/${number}?format=json`))).json() as { snapshot: { freshness: string } };
      return [fetches, summary.snapshot.freshness];
    };
    try {
      expect(await read(1, "MERGED", "COMPLETED")).toEqual([0, "recent"]);
      expect(await read(2, "MERGED", "IN_PROGRESS")).toEqual([1, "outdated"]);
      expect(await read(3, "OPEN", "COMPLETED")).toEqual([1, "outdated"]);
      covered = null;
      expect(await read(4, "MERGED", "COMPLETED")).toEqual([1, "outdated"]);
    } finally {
      setSystemTime();
      db.query("DELETE FROM pr_detail_cache WHERE repo = ?").run(repo);
    }
  });

  test("rapid stale agent reads share one revalidation per minute and a newer webhook permits one more", async () => {
    const repo = "test/agent-throttle";
    const number = 1;
    const now = Date.parse("2026-10-25T12:00:00Z");
    setSystemTime(now);
    const fetchedAt = new Date(now - 10 * 60_000).toISOString();
    upsertPr(trackedPrRow({ repo, number, fetchedAt }));
    let calls = 0;
    let commentCalls = 0;
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const window = { limit: 5000, used: 0, remaining: 5000, resetAt: fetchedAt };
    const handler = buildFetchHandler(4820, {
      fetchGithubQuota: async () => ({ rest: window, graphql: window, search: window, fetchedAt }),
      refreshPr: async () => { calls++; await gate; },
      fetchPrCommentsSince: async () => {
        commentCalls++;
        return [{ kind: "comment", author: "reviewer", body: "new", createdAt: new Date(now).toISOString(), path: null, line: null, state: null, url: null }];
      },
    });
    const url = `http://127.0.0.1:4820/api/agent/pr/${repo}/${number}?format=json`;
    try {
      const responses = await Promise.all(Array.from({ length: 5 }, () => handler(new Request(url))));
      expect(calls).toBe(1);
      release();
      await gate;
      await Promise.resolve();
      for (const response of responses) {
        expect(await response.json()).toMatchObject({ snapshot: { fetchedAt, freshness: "outdated", newerActivityAt: null } });
      }
      // Completed refreshes that leave an old snapshot must still be throttled.
      for (let i = 0; i < 5; i++) {
        expect((await handler(new Request(`${url}&fresh=1&since=${new Date(now - i * 1000).toISOString()}`))).status).toBe(200);
      }
      expect(calls).toBe(1);
      expect(commentCalls).toBe(1);
      setSystemTime(now + 1000);
      const webhookAt = new Date(now + 1000).toISOString();
      recordPrWebhookActivity(repo, number, webhookAt);
      const afterWebhook = await handler(new Request(url));
      expect(await afterWebhook.json()).toMatchObject({ snapshot: { fetchedAt, freshness: "outdated", newerActivityAt: webhookAt } });
      expect(calls).toBe(2);
      for (let i = 0; i < 5; i++) {
        expect((await handler(new Request(`${url}&fresh=1`))).status).toBe(409);
      }
      expect(calls).toBe(2);
      setSystemTime(now + 61_001);
      await handler(new Request(url));
      expect(calls).toBe(3);
    } finally {
      release();
      setSystemTime();
      for (const table of ["prs", "pr_detail_cache", "pr_webhook_activity"]) db.query(`DELETE FROM ${table} WHERE repo = ?`).run(repo);
    }
  });

  test("an agent read that cannot catch up with newer activity says why", async () => {
    const repo = "test/agent-refresh-error";
    const number = 1;
    const now = Date.parse("2026-10-25T12:00:00Z");
    setSystemTime(now);
    const fetchedAt = new Date(now - 10 * 60_000).toISOString();
    upsertPr(trackedPrRow({ repo, number, fetchedAt }));
    recordPrWebhookActivity(repo, number, new Date(now - 60_000).toISOString());
    const window = { limit: 5000, used: 0, remaining: 5000, resetAt: fetchedAt };
    const handler = buildFetchHandler(4820, {
      fetchGithubQuota: async () => ({ rest: window, graphql: window, search: window, fetchedAt }),
      refreshPr: async () => { throw new Error("GitHub secondary rate limit; retry after 12:05"); },
    });
    const url = `http://127.0.0.1:4820/api/agent/pr/${repo}/${number}`;
    try {
      const summary = await (await handler(new Request(`${url}?format=json`))).json() as { snapshot: { refreshError?: string } };
      expect(summary.snapshot.refreshError).toBe("GitHub secondary rate limit; retry after 12:05");
      setSystemTime(now + 61_000);
      expect(await (await handler(new Request(url))).text()).toContain("Refresh failed: GitHub secondary rate limit; retry after 12:05");
    } finally {
      setSystemTime();
      for (const table of ["prs", "pr_detail_cache", "pr_webhook_activity"]) db.query(`DELETE FROM ${table} WHERE repo = ?`).run(repo);
    }
  });

  test("a failed comment delta keeps the PR answer and says the comments are unavailable", async () => {
    const repo = "test/comment-quota";
    const number = 1;
    const fetchedAt = new Date().toISOString();
    upsertPr(trackedPrRow({ repo, number, fetchedAt }));
    const window = { limit: 5000, used: 5000, remaining: 0, resetAt: fetchedAt };
    const handler = buildFetchHandler(4820, {
      fetchGithubQuota: async () => ({ rest: window, graphql: window, search: window, fetchedAt }),
      fetchPrCommentsSince: async () => {
        throw new GithubRequestError("GitHub core quota exhausted until 2026-10-15T19:10:00Z", 403);
      },
    });
    const url = `http://127.0.0.1:4820/api/agent/pr/${repo}/${number}?fresh=1&since=${encodeURIComponent(fetchedAt)}`;
    try {
      const json = await handler(new Request(`${url}&format=json`));
      expect(json.status).toBe(200);
      expect(await json.json()).toMatchObject({
        state: "OPEN", newCommentsComplete: false, newCommentsError: "GitHub core quota exhausted until 2026-10-15T19:10:00Z",
      });
      expect(await (await handler(new Request(`${url}&digest=1`))).text())
        .toContain("New comments unavailable: GitHub core quota exhausted until 2026-10-15T19:10:00Z");
    } finally {
      for (const table of ["prs", "pr_detail_cache"]) db.query(`DELETE FROM ${table} WHERE repo = ?`).run(repo);
    }
  });

  test("a polled agent answer shows every stored change on the next read", async () => {
    const repo = "cockpit-test/polled-answer";
    const number = 987654399;
    const head = "a".repeat(40);
    const row = trackedPrRow({ repo, number, fetchedAt: new Date().toISOString() });
    const store = (change: object, columns: object = {}) =>
      upsertPr({ ...row, ...columns, detail_json: JSON.stringify({ ...JSON.parse(row.detail_json), ...change }) });
    const handler = buildFetchHandler(4820, { fetchGithubQuota: async () => null as never, refreshPr: async () => {} });
    const read = async () => {
      const { snapshot, ...summary } = await (await handler(new Request(`http://127.0.0.1:4820/api/agent/pr/${repo}/${number}?format=json&comments=1`))).json() as any;
      return { summary, snapshot };
    };
    const run = (status: string, conclusion: string | null) => upsertWorkflowRun({
      repo, run_id: 71, run_attempt: 1, pr_number: number, head_sha: head, head_branch: "feature",
      workflow_name: "CI", workflow_path: "ci.yml", status, conclusion, event_at: "2026-12-22T10:00:00Z", html_url: null,
    });
    const thread = {
      id: "thread", isResolved: false, isOutdated: false, path: "a.ts", line: 1,
      comments: { nodes: [{ author: { login: "octocat" }, body: "please fix", createdAt: "2026-12-22T10:00:00Z", diffHunk: "" }] },
    };
    const checks = { lastCommit: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE", contexts: { nodes: [{
      __typename: "CheckRun", databaseId: 72, name: "gate", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: null, isRequired: true,
    }] } } } }] } };
    try {
      store(checks);
      const changes: Array<[string, () => void, object]> = [
        // A resolved or new thread can be stored without a newer fetch time.
        ["comment", () => store({ ...checks, reviewThreads: { nodes: [thread] } }), { openComments: [{ path: "a.ts", comments: [{ body: "please fix" }] }] }],
        ["conflict", () => store({ ...checks, mergeStateStatus: "DIRTY" }, { merge_state_status: "DIRTY" }), { merge: "DIRTY", openComments: [] }],
        ["run started", () => run("in_progress", null), { ci: { workflowRuns: [{ id: 71, status: "in_progress" }] } }],
        ["run finished", () => run("completed", "failure"), { ci: { workflowRuns: [{ id: 71, status: "completed", conclusion: "failure", holds: "PENDING" }] } }],
        ["run jobs", () => markWorkflowRunJobsFetched(repo, 71, 1), { ci: { workflowRuns: [{ holds: "FAILURE" }] } }],
        ["job log", () => {
          upsertRunJob({
            repo, job_id: 72, run_id: 71, run_attempt: 1, head_sha: head, head_branch: "feature", workflow_name: "CI", name: "gate",
            status: "completed", conclusion: "failure", started_at: null, completed_at: null, html_url: null, runner_name: null,
            runner_group_name: null, labels_json: "[]", failed_step: null,
          });
          saveRunJobLog(repo, 72, 71, 1, head, Bun.gzipSync(Buffer.from("log")), 3);
        }, { ci: { complete: false, checks: [{ name: "gate", logBytes: 3 }] } }],
        ["catalog", () => { renewActionsLease(repo, number, head); markActionsLeaseBootstrapped(repo, number, head); }, { ci: { state: "FAILURE", complete: true } }],
        ["merging mark", () => setMergingMark(repo, number, true), { markedMerging: true }],
        ["handoff", () => setReviewHandoff(repo, number, head), { readyForReview: true }],
        ["merge", () => store({ ...checks, state: "MERGED" }, { state: "MERGED" }), { state: "MERGED", markedMerging: false, readyForReview: false }],
      ];
      let before = (await read()).summary;
      for (const [name, change, expected] of changes) {
        expect((await read()).summary, `${name}: unchanged`).toEqual(before);
        change();
        const { summary } = await read();
        expect(summary, name).toMatchObject(expected);
        expect(summary, name).not.toEqual(before);
        before = summary;
      }
      recordPrWebhookActivity(repo, number, new Date(Date.now() + 1_000).toISOString());
      expect((await read()).snapshot).toMatchObject({ freshness: "outdated", newerActivityAt: expect.any(String) });
    } finally {
      setMergingMark(repo, number, false);
      setReviewHandoff(repo, number, null);
      for (const table of ["prs", "workflow_runs", "run_jobs", "actions_leases", "pr_webhook_activity"]) db.query(`DELETE FROM ${table} WHERE repo = ?`).run(repo);
    }
  });

  test("agent reads join known newer activity and fresh responses reject a webhook arriving during refresh", async () => {
    const repo = "test/known-newer";
    const number = 1;
    const oldHead = "a".repeat(40);
    const newHead = "b".repeat(40);
    const fetchedAt = new Date(Date.now() - 60_000).toISOString();
    upsertCachedPrDetail({ repo, number, head_sha: oldHead, detail_json: JSON.stringify(detail), fetched_at: fetchedAt });
    recordPrWebhookActivity(repo, number, new Date(Date.now() - 30_000).toISOString());
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const refreshStarted = new Promise<void>((resolve) => { started = resolve; });
    let calls = 0;
    const quotaWindow = { limit: 5000, used: 0, remaining: 5000, resetAt: fetchedAt };
    const quota = { rest: quotaWindow, graphql: quotaWindow, search: quotaWindow, fetchedAt };
    const handler = buildFetchHandler(4820, {
      fetchGithubQuota: async () => quota,
      fetchPrDetail: async () => {
        calls++;
        started();
        await gate;
        return { ...detail, headRefOid: newHead };
      },
    });
    const url = `http://127.0.0.1:4820/api/agent/pr/${repo}/${number}?format=json`;
    try {
      let answered = false;
      const response = handler(new Request(url)).then((result) => { answered = true; return result; });
      await refreshStarted;
      expect(answered).toBe(false);
      release();
      expect(await (await response).json()).toMatchObject({
        headSha: newHead, snapshot: { freshness: "recent", newerActivityAt: null },
      });
      expect(calls).toBe(1);
      let commentFetches = 0;
      const racingHandler = buildFetchHandler(4820, {
        fetchGithubQuota: async () => quota,
        fetchPrDetail: async () => {
          recordPrWebhookActivity(repo, number, new Date(Date.now() + 1000).toISOString());
          return { ...detail, headRefOid: newHead };
        },
        fetchPrCommentsSince: async () => {
          commentFetches++;
          return [];
        },
      });
      recordPrWebhookActivity(repo, number, new Date(Date.now() + 1).toISOString());
      const racing = await racingHandler(new Request(`${url}&fresh=1&since=${encodeURIComponent(fetchedAt)}`));
      expect(racing.status).toBe(409);
      // Listen retries a rejected read every second; each retry must not spend REST on comments.
      expect(commentFetches).toBe(0);
    } finally {
      release();
      for (const table of ["pr_detail_cache", "pr_webhook_activity"]) db.query(`DELETE FROM ${table} WHERE repo = ?`).run(repo);
    }
  });

  test("agent and app reads keep the newest snapshot when a PR becomes tracked", async () => {
    const repo = "http-snapshots/promotion";
    const number = 96136;
    const fetchedAt = new Date().toISOString();
    const older = trackedPrRow({ repo, number, fetchedAt: new Date(Date.now() - 10_000).toISOString() });
    const head = "b".repeat(40);
    const detail = { ...JSON.parse(older.detail_json), headRefOid: head };
    upsertCachedPrDetail({ repo, number, head_sha: head, detail_json: JSON.stringify(detail), fetched_at: fetchedAt });
    const handler = buildFetchHandler(4820, {
      fetchGithubQuota: async () => ({
        rest: { limit: 5_000, used: 0, remaining: 5_000, resetAt: fetchedAt },
        graphql: { limit: 5_000, used: 0, remaining: 5_000, resetAt: fetchedAt },
        search: { limit: 30, used: 0, remaining: 30, resetAt: fetchedAt },
        fetchedAt,
      }),
      revalidateTrackedPr: () => {},
      revalidateCachedPrDetail: () => {},
    });
    const agentUrl = `http://127.0.0.1:4820/api/agent/pr/${repo}/${number}`;
    try {
      const first = await (await handler(new Request(`${agentUrl}?format=json`))).json();
      expect(first).toMatchObject({ headSha: head, snapshot: { fetchedAt } });
      upsertPr(older);
      const markdown = await (await handler(new Request(agentUrl))).text();
      expect(markdown).toContain(head);
      expect(markdown).toContain(fetchedAt);
      expect(markdown).not.toContain(older.head_sha);
      const jsonRead = await (await handler(new Request(`${agentUrl}?format=json`))).json();
      expect(jsonRead).toMatchObject({ headSha: head, snapshot: { fetchedAt } });
      const appRead = await (await handler(new Request(`http://127.0.0.1:4820/api/pr/${repo}/${number}`))).json();
      expect(appRead.headRefOid).toBe(head);
      const bulk = await (await handler(new Request(`http://127.0.0.1:4820/api/pr-details?keys=${encodeURIComponent(`${repo}#${number}`)}`))).json();
      expect(bulk.details[`${repo}#${number}`].headRefOid).toBe(head);
    } finally {
      db.run("DELETE FROM prs WHERE repo = ? AND number = ?", [repo, number]);
      db.run("DELETE FROM pr_detail_cache WHERE repo = ? AND number = ?", [repo, number]);
    }
  });

  test("a late cold fetch returns the winning persisted snapshot, not its older result", async () => {
    const repo = "http-snapshots/cold-race";
    const number = 96137;
    const older = trackedPrRow({ repo, number, fetchedAt: new Date().toISOString() });
    const oldDetail = JSON.parse(older.detail_json);
    let started!: () => void;
    let finish!: () => void;
    const entered = new Promise<void>((resolve) => { started = resolve; });
    const waiting = new Promise<void>((resolve) => { finish = resolve; });
    const handler = buildFetchHandler(4820, {
      fetchPrDetail: async () => { started(); await waiting; return oldDetail; },
    });
    const startTime = Date.now();
    setSystemTime(startTime);
    try {
      const request = handler(new Request(`http://127.0.0.1:4820/api/pr/${repo}/${number}`));
      await entered;
      setSystemTime(startTime + 1_000);
      const head = "c".repeat(40);
      const fetchedAt = new Date().toISOString();
      upsertCachedPrDetail({
        repo, number, head_sha: head, fetched_at: fetchedAt,
        detail_json: JSON.stringify({ ...oldDetail, headRefOid: head }),
      });
      finish();
      expect((await (await request).json()).headRefOid).toBe(head);
      expect(getCachedPrDetail(repo, number)?.fetched_at).toBe(fetchedAt);
    } finally {
      finish();
      setSystemTime();
      db.run("DELETE FROM pr_detail_cache WHERE repo = ? AND number = ?", [repo, number]);
    }
  });

  test("a first app open answers before the Actions catalog and republishes once it lands", async () => {
    const repo = "http-snapshots/cold-catalog";
    const number = 96138;
    const detail = JSON.parse(trackedPrRow({ repo, number, fetchedAt: new Date().toISOString() }).detail_json);
    let finishCatalog!: () => void;
    const catalog = new Promise<void>((resolve) => { finishCatalog = resolve; });
    const events: RendererInvalidation[] = [];
    setRendererInvalidationPublisher((event) => events.push(event));
    const handler = buildFetchHandler(4820, {
      fetchPrDetail: async () => detail,
      cacheGithubActionsForCommit: () => catalog,
    });
    try {
      const response = await Promise.race([
        handler(new Request(`http://127.0.0.1:4820/api/pr/${repo}/${number}`)),
        Bun.sleep(200).then(() => { throw new Error("detail waited for the Actions catalog"); }),
      ]);
      expect((await response.json()).headRefOid).toBe(detail.headRefOid);
      expect(events.filter((event) => event.type === "pr" && event.repo === repo)).toEqual([]);
      finishCatalog();
      await Bun.sleep(0);
      expect(events.filter((event) => event.type === "pr" && event.repo === repo)).toEqual([{ type: "pr", repo, number }]);
    } finally {
      finishCatalog();
      setRendererInvalidationPublisher(() => {});
      db.run("DELETE FROM pr_detail_cache WHERE repo = ? AND number = ?", [repo, number]);
    }
  });

  test("an old tracked agent read revalidates in the background; a fresh one does not", async () => {
    const repo = "cockpit-test/tracked-revalidate";
    const number = 987654322;

    let refreshCalls = 0;
    let releaseRefresh!: () => void;
    let markRefreshFinished!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const refreshFinished = new Promise<void>((resolve) => {
      markRefreshFinished = resolve;
    });
    const fetchHandler = buildFetchHandler(4820, {
      refreshPr: async () => {
        refreshCalls += 1;
        await refreshGate;
        markRefreshFinished();
      },
    });
    const url = `http://127.0.0.1:4820/api/agent/pr/${repo}/${number}?format=json`;

    try {
      upsertPr(trackedPrRow({ repo, number, fetchedAt: new Date(Date.now() - 10 * 60_000).toISOString() }));
      const stale = await fetchHandler(new Request(url));
      expect((await stale.json() as { snapshot: { freshness: string } }).snapshot.freshness).toBe("outdated");
      // Second stale read lands while the first refresh is still in flight.
      await fetchHandler(new Request(url));
      expect(refreshCalls).toBe(1);
      releaseRefresh();
      await refreshFinished;
      // Let the revalidator drop its in-flight entry, so a wrong refresh here would not dedup away.
      await new Promise((resolve) => setTimeout(resolve, 0));

      upsertPr(trackedPrRow({ repo, number, fetchedAt: new Date().toISOString() }));
      const fresh = await fetchHandler(new Request(url));
      expect((await fresh.json() as { snapshot: { freshness: string } }).snapshot.freshness).toBe("recent");
      expect(refreshCalls).toBe(1);
    } finally {
      db.query("DELETE FROM prs WHERE repo = ? AND number = ?").run(repo, number);
    }
  });

  test("serves a requested PR file from Cockpit's cache", async () => {
    const repo = "cockpit-test/agent-file";
    const number = 987654321;
    const headSha = "a".repeat(40);
    const path = "src/value.ts";
    upsertCachedPrDetail({
      repo,
      number,
      head_sha: headSha,
      detail_json: JSON.stringify({ baseRefName: "main" }),
      fetched_at: new Date().toISOString(),
    });
    saveFileContents(headSha, path, "export const value = 42;\n");

    try {
      const response = await buildFetchHandler(4820)(
        new Request(`http://127.0.0.1:4820/api/agent/pr/cockpit-test/agent-file/${number}/file?path=${encodeURIComponent(path)}`),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(await response.text()).toBe("export const value = 42;\n");
    } finally {
      db.query("DELETE FROM pr_detail_cache WHERE repo = ? AND number = ?").run(repo, number);
      db.query("DELETE FROM file_contents WHERE sha = ? AND path = ?").run(headSha, path);
    }
  });
});

describe("PR detail refresh", () => {
  test("PR detail and preloads show replacement checks without losing run history", async () => {
    const repo = "cockpit-test/replaced-checks";
    const number = 987654405;
    const row = trackedPrRow({ repo, number, fetchedAt: new Date().toISOString() });
    const detail = JSON.parse(row.detail_json);
    const check = (run: number, job: number, conclusion: string, workflow = 1) => ({
      __typename: "CheckRun", databaseId: job, name: "gate", status: "COMPLETED", conclusion,
      detailsUrl: null, startedAt: null, completedAt: null, isRequired: true,
      checkSuite: { workflowRun: { databaseId: run, workflow: { databaseId: workflow, name: "CI" } } },
    });
    const handler = buildFetchHandler(4820);
    try {
      for (const [replacement, independent, expected, hasNextPage = false] of [
        ["SUCCESS", "SKIPPED", "SUCCESS"],
        ["SUCCESS", "FAILURE", "FAILURE"],
        [null, "SUCCESS", "PENDING"],
        [null, "FAILURE", "PENDING"],
        [null, "CANCELLED", "PENDING"],
        ["CANCELLED", "SUCCESS", "FAILURE"],
        ["SUCCESS", "SKIPPED", "PENDING", true],
        ["SUCCESS", "SKIPPED", "PENDING", "legacy"],
      ] as const) {
        const nodes = [
          { ...check(20, 200, replacement ?? ""), conclusion: replacement, status: replacement ? "COMPLETED" : "IN_PROGRESS" },
          check(10, 100, "CANCELLED"),
          check(20, 190, "FAILURE"),
          check(15, 150, independent, 2),
        ];
        if (hasNextPage === "legacy") {
          nodes.push(...Array.from({ length: 96 }, (_, index) => check(10, index, "CANCELLED")));
        }
        detail.lastCommit = { nodes: [{ commit: { statusCheckRollup: {
          state: "FAILURE", contexts: { nodes, pageInfo: hasNextPage === "legacy" ? undefined : { hasNextPage, endCursor: null } },
        } } }] };
        upsertPr({ ...row, detail_json: JSON.stringify(detail) });
        const direct = await (await handler(new Request(`http://127.0.0.1:4820/api/pr/${repo}/${number}?prefetch=1`))).json() as PrDetail;
        const bulk = await (await handler(new Request(`http://127.0.0.1:4820/api/pr-details?keys=${encodeURIComponent(`${repo}#${number}`)}`))).json() as { details: Record<string, PrDetail> };
        for (const response of [direct, bulk.details[`${repo}#${number}`]]) {
          const rollup = response!.lastCommit.nodes[0]!.commit.statusCheckRollup!;
          expect(rollup.state).toBe(expected);
          expect(rollup.contexts.nodes.map((node) => node.__typename === "CheckRun" ? node.databaseId : null)).toEqual([200, 150]);
          expect(rollup.contexts.pageInfo?.hasNextPage).toBe(Boolean(hasNextPage));
        }
        expect(JSON.parse(getPr(repo, number)!.detail_json).lastCommit.nodes[0].commit.statusCheckRollup.contexts.nodes).toEqual(nodes);
      }
    } finally {
      db.query("DELETE FROM prs WHERE repo = ? AND number = ?").run(repo, number);
    }
  });

  test("a stale tracked read paints the stored snapshot, and ?fresh=1 joins its refresh", async () => {
    const repo = "cockpit-test/stale-tracked";
    const number = 987654326;
    let refreshCalls = 0;
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const fetchHandler = buildFetchHandler(4820, {
      refreshPr: async () => {
        refreshCalls += 1;
        await refreshGate;
        upsertPr(trackedPrRow({ repo, number, fetchedAt: new Date().toISOString(), mergeStateStatus: "BEHIND" }));
      },
    });
    const url = `http://127.0.0.1:4820/api/pr/${repo}/${number}`;

    try {
      upsertPr(trackedPrRow({ repo, number, fetchedAt: new Date(Date.now() - 10 * 60_000).toISOString(), mergeStateStatus: "CLEAN" }));
      const stale = await fetchHandler(new Request(url));
      expect(stale.headers.get("x-cockpit-revalidating")).toBe("1");
      expect((await stale.json() as { mergeStateStatus: string }).mergeStateStatus).toBe("CLEAN");

      const freshResponse = fetchHandler(new Request(`${url}?fresh=1`));
      releaseRefresh();
      const fresh = await freshResponse;
      expect(fresh.headers.get("x-cockpit-revalidating")).toBeNull();
      expect((await fresh.json() as { mergeStateStatus: string }).mergeStateStatus).toBe("BEHIND");
      expect(refreshCalls).toBe(1);

      const current = await fetchHandler(new Request(url));
      expect(current.headers.get("x-cockpit-revalidating")).toBeNull();
      expect(refreshCalls).toBe(1);
    } finally {
      releaseRefresh();
      db.query("DELETE FROM prs WHERE repo = ? AND number = ?").run(repo, number);
    }
  });

  test("with webhook coverage, reopening details refreshes only PRs with a newer webhook", async () => {
    const repo = "cockpit-test/covered-walk";
    const numbers = [987654401, 987654402, 987654403];
    const refreshed: number[] = [];
    const fetchHandler = buildFetchHandler(4820, {
      refreshPr: async (_repo, number) => {
        refreshed.push(number);
        upsertPr(trackedPrRow({ repo, number, fetchedAt: new Date().toISOString() }));
      },
      webhookCoveredSince: () => Date.now() - 60 * 60_000,
    });
    const walk = async () => {
      for (const number of numbers) {
        const response = await fetchHandler(new Request(`http://127.0.0.1:4820/api/pr/${repo}/${number}?fresh=1`));
        expect(response.status).toBe(200);
      }
    };

    try {
      for (const number of numbers) {
        upsertPr(trackedPrRow({ repo, number, fetchedAt: new Date(Date.now() - 5 * 60_000).toISOString() }));
      }
      recordPrWebhookActivity(repo, numbers[0]!, new Date(Date.now() - 6 * 60_000).toISOString());
      await walk();
      await walk();
      expect(refreshed).toEqual([]);

      recordPrWebhookActivity(repo, numbers[1]!, new Date().toISOString());
      await walk();
      await walk();
      expect(refreshed).toEqual([numbers[1]!]);
    } finally {
      db.query("DELETE FROM prs WHERE repo = ?").run(repo);
      db.query("DELETE FROM pr_webhook_activity WHERE repo = ?").run(repo);
    }
  });

  test("a prefetch serves only the stored detail and never reaches GitHub", async () => {
    const repo = "cockpit-test/prefetch-detail";
    const number = 987654404;
    let githubCalls = 0;
    const fetchHandler = buildFetchHandler(4820, {
      fetchPrDetail: async () => {
        githubCalls++;
        throw new Error("prefetch reached GitHub");
      },
      refreshPr: async () => {
        githubCalls++;
      },
    });
    const url = `http://127.0.0.1:4820/api/pr/${repo}/${number}?prefetch=1`;

    try {
      const missing = await fetchHandler(new Request(url));
      expect(missing.status).toBe(204);
      expect(await missing.text()).toBe("");

      upsertPr(trackedPrRow({ repo, number, fetchedAt: new Date(Date.now() - 60 * 60_000).toISOString() }));
      const stored = await fetchHandler(new Request(url));
      expect(stored.status).toBe(200);
      expect(stored.headers.get("x-cockpit-revalidating")).toBeNull();
      expect((await stored.json() as { number: number }).number).toBe(number);
      expect(githubCalls).toBe(0);
    } finally {
      db.query("DELETE FROM prs WHERE repo = ? AND number = ?").run(repo, number);
    }
  });

  test("an old normal tracked read revalidates transient mergeability without blocking", async () => {
    const repo = "cockpit-test/transient-mergeability";
    const number = 987654323;
    let refreshCalls = 0;
    let releaseRefresh!: () => void;
    let markRefreshFinished!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const refreshFinished = new Promise<void>((resolve) => {
      markRefreshFinished = resolve;
    });
    const fetchHandler = buildFetchHandler(4820, {
      refreshPr: async () => {
        refreshCalls += 1;
        await refreshGate;
        upsertPr(trackedPrRow({
          repo,
          number,
          fetchedAt: new Date().toISOString(),
          mergeable: "MERGEABLE",
          mergeStateStatus: "BEHIND",
        }));
        markRefreshFinished();
      },
    });
    const url = `http://127.0.0.1:4820/api/pr/cockpit-test/transient-mergeability/${number}`;

    try {
      upsertPr(trackedPrRow({
        repo,
        number,
        fetchedAt: new Date(Date.now() - 61_000).toISOString(),
        mergeable: "UNKNOWN",
        mergeStateStatus: "UNKNOWN",
      }));
      const stale = await fetchHandler(new Request(url));
      expect((await stale.json() as { mergeStateStatus: string }).mergeStateStatus).toBe("UNKNOWN");
      expect(refreshCalls).toBe(1);

      releaseRefresh();
      await refreshFinished;
      const refreshed = await fetchHandler(new Request(url));
      expect((await refreshed.json() as { mergeStateStatus: string }).mergeStateStatus).toBe("BEHIND");
      expect(refreshCalls).toBe(1);
    } finally {
      releaseRefresh();
      db.query("DELETE FROM prs WHERE repo = ? AND number = ?").run(repo, number);
    }
  });

  test("an untracked read revalidates transient mergeability without blocking", async () => {
    const repo = "cockpit-test/untracked-mergeability";
    const number = 987654324;
    const staleDetail = {
      state: "OPEN",
      isDraft: false,
      mergeable: "UNKNOWN",
      mergeStateStatus: "UNKNOWN",
      updatedAt: "2026-07-25T00:00:00Z",
      headRefName: "feature",
      headRefOid: "a".repeat(40),
      baseRefName: "main",
      body: "",
      reviews: { nodes: [] },
      reviewRequests: { nodes: [] },
      comments: { nodes: [] },
      reviewThreads: { nodes: [] },
    };
    let releaseRefresh!: () => void;
    let markRefreshFinished!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const refreshFinished = new Promise<void>((resolve) => {
      markRefreshFinished = resolve;
    });
    let refreshCalls = 0;
    const fetchHandler = buildFetchHandler(4820, {
      fetchPrDetail: async () => {
        refreshCalls += 1;
        await refreshGate;
        markRefreshFinished();
        return {
          ...staleDetail,
          mergeable: "MERGEABLE",
          mergeStateStatus: "BEHIND",
        } as unknown as PrDetail;
      },
    });
    const url = `http://127.0.0.1:4820/api/pr/cockpit-test/untracked-mergeability/${number}`;

    try {
      upsertCachedPrDetail({
        repo,
        number,
        head_sha: staleDetail.headRefOid,
        detail_json: JSON.stringify(staleDetail),
        fetched_at: new Date(Date.now() - 31_000).toISOString(),
      });
      const stale = await fetchHandler(new Request(url));
      expect((await stale.json() as { mergeStateStatus: string }).mergeStateStatus).toBe("UNKNOWN");
      expect(refreshCalls).toBe(1);

      releaseRefresh();
      await refreshFinished;
      await new Promise((resolve) => setTimeout(resolve, 0));
      const refreshed = await fetchHandler(new Request(url));
      expect((await refreshed.json() as { mergeStateStatus: string }).mergeStateStatus).toBe("BEHIND");
      expect(refreshCalls).toBe(1);
    } finally {
      releaseRefresh();
      db.query("DELETE FROM pr_detail_cache WHERE repo = ? AND number = ?").run(repo, number);
    }
  });

  test("untracked cached details include scores explicitly posted by review apps", async () => {
    const repo = "example/widgets";
    const number = 987654325;
    const detail = JSON.parse(trackedPrRow({ repo, number, fetchedAt: new Date().toISOString() }).detail_json);
    detail.comments.nodes = [{
      id: "review-app-comment", author: { login: "quality-app", __typename: "Bot" },
      body: "Quality score: 8/10", createdAt: "2026-07-25T00:00:00Z",
    }];
    detail.commitList.nodes = [{ commit: { oid: detail.headRefOid, committedDate: "2026-07-24T00:00:00Z" } }];
    upsertCachedPrDetail({
      repo, number, head_sha: detail.headRefOid,
      detail_json: JSON.stringify(detail), fetched_at: new Date().toISOString(),
    });
    try {
      const response = await buildFetchHandler(4820)(new Request(`http://127.0.0.1:4820/api/pr/${repo}/${number}`));
      expect(response.status).toBe(200);
      expect((await response.json()).reviewerScores).toEqual({ "quality-app": { score: 4, stale: false } });
    } finally {
      db.query("DELETE FROM pr_detail_cache WHERE repo = ? AND number = ?").run(repo, number);
    }
  });
});

describe("PR title index", () => {
  test("hydrates explicitly requested missing titles and caches them", async () => {
    const repo = "cockpit-test/title-index";
    const number = 987654320;
    const updatedAt = "2026-07-24T20:00:00.000Z";
    let lookupCalls = 0;
    const fetchHandler = buildFetchHandler(4820, {
      lookupPrIndexes: async (requestedRepo, numbers) => {
        lookupCalls += 1;
        expect(requestedRepo).toBe(repo);
        expect(numbers).toEqual([number]);
        return [{
          repo,
          number,
          title: "Hydrated PR title",
          state: "MERGED",
          isDraft: false,
          author: "theo",
          updatedAt,
        }];
      },
    });
    const url = `http://127.0.0.1:4820/api/pr-index?keys=${encodeURIComponent(`${repo}#${number}`)}`;

    db.query("DELETE FROM pr_index WHERE repo = ? AND number = ?").run(repo, number);
    try {
      const first = await fetchHandler(new Request(url));
      expect(await first.json()).toEqual({
        prs: [{
          repo,
          number,
          title: "Hydrated PR title",
          state: "MERGED",
          isDraft: false,
          author: "theo",
          updatedAt,
        }],
      });

      const second = await fetchHandler(new Request(url));
      expect((await second.json() as { prs: unknown[] }).prs).toHaveLength(1);
      expect(lookupCalls).toBe(1);
    } finally {
      db.query("DELETE FROM pr_index WHERE repo = ? AND number = ?").run(repo, number);
    }
  });

  test("treats deleted pull requests as an expected empty lookup", async () => {
    const errors: unknown[][] = [];
    const originalError = console.error;
    console.error = (...args) => errors.push(args);
    try {
      const fetchHandler = buildFetchHandler(4820, {
        lookupPrIndexes: async () => {
          throw new GithubRequestError("pull request not found", 404);
        },
      });
      const url = `http://127.0.0.1:4820/api/pr-index?keys=${encodeURIComponent("cockpit-test/missing#987654321")}`;
      const response = await fetchHandler(new Request(url));
      expect(await response.json()).toEqual({ prs: [] });
      expect(errors).toEqual([]);
    } finally {
      console.error = originalError;
    }
  });
});

describe("PR file edits", () => {
  const requestBody = {
    repo: "base-owner/base-repo",
    number: 42,
    path: "src/value.ts",
    expectedHeadOid: "a".repeat(40),
    content: "export const value = 42;\n",
    message: "Edit value",
  };

  function fileEditRequest(body: Record<string, unknown>): Request {
    return new Request("http://127.0.0.1:4820/api/pr-file-edit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  test("writes the exact replacement, refreshes in the background, and returns its commit", async () => {
    let received: unknown;
    let markRefreshStarted!: () => void;
    const refreshStarted = new Promise<void>((resolve) => {
      markRefreshStarted = resolve;
    });
    let markRefreshFinished!: () => void;
    const refreshFinished = new Promise<void>((resolve) => {
      markRefreshFinished = resolve;
    });
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let refreshCompleted = false;
    let refreshCalls = 0;
    const commitOid = "c".repeat(40);
    const fetchHandler = buildFetchHandler(4820, {
      commitPrFileEdit: async (input) => {
        received = input;
        return { commitOid };
      },
      refreshPr: async (repo, number) => {
        refreshCalls += 1;
        expect(repo).toBe(requestBody.repo);
        expect(number).toBe(requestBody.number);
        markRefreshStarted();
        await refreshGate;
        refreshCompleted = true;
        markRefreshFinished();
      },
    });

    const responsePromise = fetchHandler(fileEditRequest(requestBody));
    await refreshStarted;
    try {
      const response = await responsePromise;
      expect(received).toEqual(requestBody);
      expect(refreshCalls).toBe(1);
      expect(refreshCompleted).toBe(false);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true, commitOid });
    } finally {
      releaseRefresh();
      await refreshFinished;
    }
  });

  test("accepts an empty full replacement", async () => {
    let received: unknown;
    const body = { ...requestBody, content: "" };
    const fetchHandler = buildFetchHandler(4820, {
      commitPrFileEdit: async (input) => {
        received = input;
        return { commitOid: "c".repeat(40) };
      },
      refreshPr: async () => {},
    });

    const response = await fetchHandler(fileEditRequest(body));
    expect(received).toEqual(body);
    expect(response.status).toBe(200);
  });

  test("returns stale-head without refreshing after a stale write", async () => {
    let writeCalls = 0;
    let refreshCalls = 0;
    const fetchHandler = buildFetchHandler(4820, {
      commitPrFileEdit: async () => {
        writeCalls += 1;
        throw new StalePrHeadError();
      },
      refreshPr: async () => {
        refreshCalls += 1;
      },
    });

    const response = await fetchHandler(fileEditRequest(requestBody));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "PR head changed; reload before committing",
      code: "stale-head",
    });
    expect(writeCalls).toBe(1);
    expect(refreshCalls).toBe(0);
  });

  test("returns guided setup when REST workflow access is missing", async () => {
    const body = { ...requestBody, path: ".github/workflows/ci.yml" };
    const auth = {
      ok: false,
      state: "missing-scopes" as const,
      login: "octocat",
      error: "Allow workflow access.",
      requiredScopes: ["repo", "workflow"],
      missingScopes: ["workflow"],
    };
    const fetchHandler = buildFetchHandler(4820, {
      commitPrFileEdit: async () => {
        throw new GithubRequestError(
          'GitHub REST request failed: 403 {"message":"Resource not accessible by personal access token"}',
          502,
        );
      },
      githubAuthStatus: async (scopes) => {
        expect(scopes).toEqual(["repo", "workflow"]);
        return auth;
      },
      refreshPr: async () => {},
    });

    const response = await fetchHandler(fileEditRequest(body));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: "Allow workflow access.",
      code: "github-setup",
      auth,
    });
  });

  test("starts GitHub setup with only allowed requested scopes", async () => {
    let requestedScopes: readonly string[] = [];
    const auth = {
      ok: false,
      state: "authorizing" as const,
      login: "octocat",
      error: null,
      requiredScopes: ["repo", "workflow"],
      missingScopes: ["workflow"],
    };
    const fetchHandler = buildFetchHandler(4820, {
      startGithubSetup: async (scopes) => {
        requestedScopes = scopes ?? [];
        return auth;
      },
    });

    const response = await fetchHandler(new Request("http://127.0.0.1:4820/api/auth/setup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scopes: ["workflow", "repo"] }),
    }));
    expect(response.status).toBe(200);
    expect(requestedScopes).toEqual(["repo", "workflow"]);
    expect(await response.json()).toEqual(auth);
  });

  const invalidRequests: [string, Record<string, unknown>][] = [
    ["a traversal path", { ...requestBody, path: "../private.ts" }],
    ["an abbreviated head SHA", { ...requestBody, expectedHeadOid: "a".repeat(39) }],
    ["a multiline message", { ...requestBody, message: "Edit value\nand more" }],
    ["a blank message", { ...requestBody, message: "   " }],
    ["an overlong message", { ...requestBody, message: "x".repeat(201) }],
    ["an escaped lone high surrogate in content", { ...requestBody, content: String.fromCharCode(0xd800) }],
  ];

  for (const [description, body] of invalidRequests) {
    test(`rejects ${description} without writing`, async () => {
      let writeCalls = 0;
      let refreshCalls = 0;
      const fetchHandler = buildFetchHandler(4820, {
        commitPrFileEdit: async () => {
          writeCalls += 1;
          return { commitOid: "c".repeat(40) };
        },
        refreshPr: async () => {
          refreshCalls += 1;
        },
      });

      const response = await fetchHandler(fileEditRequest(body));
      expect(response.status).toBe(400);
      expect(writeCalls).toBe(0);
      expect(refreshCalls).toBe(0);
    });
  }
});

describe("commit message generation", () => {
  test("uses the cached PR title and edited hunk", async () => {
    const repo = "cockpit-test/commit-message";
    const number = 987654321;
    const row = trackedPrRow({ repo, number, fetchedAt: new Date().toISOString() });
    row.title = "Stop queued staging deploys";
    row.detail_json = JSON.stringify({
      ...JSON.parse(row.detail_json),
      title: row.title,
      body: "Keep only the newest pending deployment.",
    });
    upsertPr(row);
    let received: unknown;
    const fetchHandler = buildFetchHandler(4820, {
      generateCommitMessage: async (input) => {
        received = input;
        return "fix(ci): remove the deployment queue";
      },
    });

    const response = await fetchHandler(new Request("http://127.0.0.1:4820/api/commit-message", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        repo,
        number,
        path: ".github/workflows/eas.yml",
        hunk: "@@ -64,1 +64,0 @@\n-      queue: max",
      }),
    }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ message: "fix(ci): remove the deployment queue" });
    expect(received).toEqual({
      title: row.title,
      path: ".github/workflows/eas.yml",
      hunk: "@@ -64,1 +64,0 @@\n-      queue: max",
    });
  });
});

describe("PR diff head overrides", () => {
  const repo = "cockpit-test/head-only-diff";
  const number = 987654319;
  const baseSha = "b".repeat(40);
  const trackedHead = "c".repeat(40);
  const requestedHead = "d".repeat(40);
  const diffKey = `${baseSha}...${requestedHead}`;
  const patch = "diff --git a/src/value.ts b/src/value.ts\n";

  test("uses the cached three-dot diff for a requested head", async () => {
    db.query("DELETE FROM prs WHERE repo = ? AND number = ?").run(repo, number);
    db.query("DELETE FROM pr_detail_cache WHERE repo = ? AND number = ?").run(repo, number);
    db.query("DELETE FROM diffs WHERE head_sha = ?").run(diffKey);
    upsertCachedPrDetail({
      repo,
      number,
      head_sha: trackedHead,
      detail_json: JSON.stringify({ baseRefName: "main", baseRefOid: baseSha }),
      fetched_at: new Date().toISOString(),
    });
    saveDiff(diffKey, patch);

    try {
      const response = await buildFetchHandler(4820)(
        new Request(`http://127.0.0.1:4820/api/pr/cockpit-test/head-only-diff/${number}/diff?head=${requestedHead}`),
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(patch);
    } finally {
      db.query("DELETE FROM pr_detail_cache WHERE repo = ? AND number = ?").run(repo, number);
      db.query("DELETE FROM diffs WHERE head_sha = ?").run(diffKey);
    }
  });

  test("pins the three-dot diff to a captured base after the PR's base moves", async () => {
    db.query("DELETE FROM prs WHERE repo = ? AND number = ?").run(repo, number);
    db.query("DELETE FROM pr_detail_cache WHERE repo = ? AND number = ?").run(repo, number);
    db.query("DELETE FROM diffs WHERE head_sha = ?").run(diffKey);
    upsertCachedPrDetail({
      repo,
      number,
      head_sha: requestedHead,
      detail_json: JSON.stringify({ baseRefName: "main", baseRefOid: "e".repeat(40) }),
      fetched_at: new Date().toISOString(),
    });
    saveDiff(diffKey, patch);

    try {
      const response = await buildFetchHandler(4820)(
        new Request(`http://127.0.0.1:4820/api/pr/cockpit-test/head-only-diff/${number}/diff?base=${baseSha}&head=${requestedHead}&mode=three-dot`),
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(patch);
    } finally {
      db.query("DELETE FROM pr_detail_cache WHERE repo = ? AND number = ?").run(repo, number);
      db.query("DELETE FROM diffs WHERE head_sha = ?").run(diffKey);
    }
  });

  test("rejects base-only, malformed head, and unsupported mode overrides", async () => {
    const fetchHandler = buildFetchHandler(4820);

    for (const query of [
      `?base=${baseSha}`,
      "?head=not-a-sha",
      `?base=${baseSha}&head=${requestedHead}&mode=one-dot`,
      `?head=${requestedHead}&mode=two-dot`,
    ]) {
      const response = await fetchHandler(
        new Request(`http://127.0.0.1:4820/api/pr/cockpit-test/head-only-diff/${number}/diff${query}`),
      );
      expect(response.status).toBe(400);
    }
  });
});

describe("recently closed PRs", () => {
  test("returns terminal PRs in event order and normalizes limits", async () => {
    const repo = "cockpit-test/recently-closed";
    const entries = Array.from({ length: 205 }, (_, number) => {
      const terminalAt = new Date(Date.UTC(2026, 7, 1, 0, 0, number)).toISOString();
      return {
        repo,
        number,
        title: `PR ${number}`,
        state: number % 2 === 0 ? "MERGED" : "CLOSED",
        isDraft: false,
        author: "theo",
        // Odd rows model index entries from before creation time was recorded.
        createdAt: number % 2 === 0 ? new Date(Date.UTC(2026, 5, 1, 0, 0, number)).toISOString() : null,
        updatedAt: "2026-07-01T00:00:00.000Z",
        mergedAt: number % 2 === 0 ? terminalAt : null,
        closedAt: number % 2 === 0 ? null : terminalAt,
        involvesMe: true,
      };
    });
    upsertPrIndex(entries);
    const fetchHandler = buildFetchHandler(4820);

    try {
      const limitedResponse = await fetchHandler(new Request("http://127.0.0.1:4820/api/closed?limit=2"));
      const limited = await limitedResponse.json() as { prs: Array<Record<string, unknown>> };
      expect(limitedResponse.status).toBe(200);
      expect(limited.prs).toHaveLength(2);
      expect(limited.prs.map((pr) => pr.number)).toEqual([204, 203]);
      expect(limited.prs[0]).toEqual({
        repo,
        number: 204,
        title: "PR 204",
        author: "theo",
        state: "MERGED",
        isDraft: false,
        createdAt: "2026-06-01T00:03:24.000Z",
        updatedAt: "2026-07-01T00:00:00.000Z",
        mergedAt: "2026-08-01T00:03:24.000Z",
        closedAt: null,
        terminalAt: "2026-08-01T00:03:24.000Z",
      });
      expect(limited.prs[1]?.createdAt).toBeNull();

      const cappedResponse = await fetchHandler(new Request("http://127.0.0.1:4820/api/closed?limit=999"));
      const capped = await cappedResponse.json() as { prs: unknown[] };
      expect(capped.prs).toHaveLength(200);

      const fallbackResponse = await fetchHandler(new Request("http://127.0.0.1:4820/api/closed?limit=nonsense"));
      const fallback = await fallbackResponse.json() as { prs: unknown[] };
      expect(fallback.prs).toHaveLength(100);

      const defaultResponse = await fetchHandler(new Request("http://127.0.0.1:4820/api/closed"));
      const defaults = await defaultResponse.json() as { prs: unknown[] };
      expect(defaults.prs).toHaveLength(100);
    } finally {
      db.query("DELETE FROM pr_index WHERE repo = ?").run(repo);
    }
  });
});

describe("PR creation time", () => {
  test("lists actual creation time, keeps the first known value, and reports unknowns as null", async () => {
    const repo = "cockpit-test/created-at";
    const tracked = (number: number, createdAt?: string) => {
      const row = trackedPrRow({ repo, number, fetchedAt: new Date().toISOString() });
      row.detail_json = JSON.stringify({ ...JSON.parse(row.detail_json), ...(createdAt ? { createdAt } : {}) });
      return row;
    };
    const entry = (number: number, createdAt: string | null | undefined, updatedAt: string) => ({
      repo, number, title: `PR ${number}`, state: "MERGED", isDraft: false, author: "theo",
      updatedAt, mergedAt: updatedAt, involvesMe: true, ...(createdAt === undefined ? {} : { createdAt }),
    });
    upsertPr(tracked(1, "2026-05-01T00:00:00Z"));
    // Detail cached before creation time was fetched: the index's recorded value fills in.
    upsertPr(tracked(2));
    upsertPrIndex([{ ...entry(2, "2026-05-02T00:00:00Z", "2026-07-25T00:00:00Z"), state: "OPEN", mergedAt: null }]);
    upsertPr(tracked(3));
    upsertPrIndex([entry(4, "2026-05-04T00:00:00Z", "2026-07-01T00:00:00Z")]);
    // Later sweeps that disagree or omit the field never move an already-known creation time.
    upsertPrIndex([entry(4, "2026-06-30T00:00:00Z", "2026-07-02T00:00:00Z")]);
    upsertPrIndex([entry(4, null, "2026-07-03T00:00:00Z"), entry(5, undefined, "2026-07-03T00:00:00Z")]);
    const fetchHandler = buildFetchHandler(4820);
    const createdAtByNumber = async (path: string) => {
      const body = await (await fetchHandler(new Request(`http://127.0.0.1:4820${path}`))).json() as {
        prs: Array<{ repo: string; number: number; createdAt: string | null }>;
      };
      return Object.fromEntries(body.prs.filter((pr) => pr.repo === repo).map((pr) => [pr.number, pr.createdAt]));
    };

    try {
      expect(await createdAtByNumber("/api/inbox")).toEqual({ 1: "2026-05-01T00:00:00Z", 2: "2026-05-02T00:00:00Z", 3: null });
      expect(await createdAtByNumber(`/api/inbox?q=${encodeURIComponent(`state:merged repo:${repo}`)}`))
        .toEqual({ 4: "2026-05-04T00:00:00Z", 5: null });
      expect(await createdAtByNumber("/api/closed?limit=200")).toEqual({ 4: "2026-05-04T00:00:00Z", 5: null });
    } finally {
      db.query("DELETE FROM prs WHERE repo = ?").run(repo);
      db.query("DELETE FROM pr_index WHERE repo = ?").run(repo);
    }
  });
});

describe("PR rows", () => {
  test("serves inbox rows for tracked PRs and for PRs only opened by link", async () => {
    const repo = "cockpit-test/pr-rows";
    const fetchedAt = new Date().toISOString();
    upsertPr(trackedPrRow({ repo, number: 1, fetchedAt }));
    const linked = {
      ...JSON.parse(trackedPrRow({ repo, number: 2, fetchedAt }).detail_json),
      title: "linked",
      isDraft: true,
      author: { login: "hubot" },
      additions: 5,
      deletions: 2,
      changedFiles: 1,
      commitCount: { totalCount: 1 },
      viewerIsAuthor: false,
      viewerReviewRequested: false,
      viewerReviewState: null,
      reviewDecision: "REVIEW_REQUIRED",
      lastCommit: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE", contexts: { nodes: [] } } } }] },
      reviewThreads: { nodes: [{ isResolved: false, isOutdated: false, comments: { nodes: [] } }] },
      labels: { nodes: [{ name: "bug", color: "d73a4a" }] },
      kitchenEnteredAt: "2026-07-22T09:00:00Z",
    };
    upsertCachedPrDetail({ repo, number: 2, head_sha: linked.headRefOid, detail_json: JSON.stringify(linked), fetched_at: fetchedAt });
    const handler = buildFetchHandler(4820);
    const get = async (path: string) => await (await handler(new Request(`http://127.0.0.1:4820${path}`))).json() as {
      rows: Record<string, unknown>;
      prs: Array<{ repo: string; number: number }>;
      details: Record<string, unknown>;
    };

    try {
      const keys = encodeURIComponent([`${repo}#1`, `${repo}#2`, `${repo}#3`, "not-a-key"].join(","));
      const body = await get(`/api/pr-details?rows=1&keys=${keys}`);
      expect(Object.keys(body.rows)).toEqual([`${repo}#1`, `${repo}#2`]);
      expect(body).toHaveProperty("viewerLogin");
      const inbox = await get("/api/inbox");
      expect(body.rows[`${repo}#1`]).toEqual(inbox.prs.find((row) => row.repo === repo && row.number === 1));
      expect(body.rows[`${repo}#2`]).toMatchObject({
        title: "linked",
        isDraft: true,
        author: "hubot",
        ciStatus: "FAILURE",
        reviewDecision: "REVIEW_REQUIRED",
        unresolvedCount: 1,
        additions: 5,
        deletions: 2,
        labels: [{ name: "bug", color: "d73a4a" }],
        kitchenEnteredAt: "2026-07-22T09:00:00Z",
        media: [],
      });
      expect((await get(`/api/pr-details?keys=${keys}`)).details).not.toHaveProperty(`${repo}#3`);
    } finally {
      db.query("DELETE FROM prs WHERE repo = ?").run(repo);
      db.query("DELETE FROM pr_detail_cache WHERE repo = ?").run(repo);
    }
  });
});

describe("PR states", () => {
  test("answers a batch of PR links from tracked rows and the repository index without fetching", async () => {
    const repo = "cockpit-test/pr-states";
    const fetchedAt = new Date().toISOString();
    const tracked = (number: number, fields: Record<string, unknown>, labels: string[] = []) => {
      const row = { ...trackedPrRow({ repo, number, fetchedAt }), ...fields };
      row.detail_json = JSON.stringify({ ...JSON.parse(row.detail_json), labels: { nodes: labels.map((name) => ({ name })) } });
      upsertPr(row);
    };
    tracked(1, { title: "open", ci_status: "SUCCESS" });
    tracked(2, { title: "draft", state: "draft", is_draft: 1, ci_status: "PENDING" });
    tracked(3, { title: "ordered", ci_status: "FAILURE" }, ["kitchen: oven"]);
    tracked(4, { title: "burnt" }, ["kitchen: burnt"]);
    const indexed = { repo, author: "octocat", updatedAt: "2026-07-25T00:00:00Z", isDraft: false };
    upsertPrIndex([
      { ...indexed, number: 5, title: "merged", state: "MERGED", mergedAt: "2026-07-25T00:00:00Z" },
      { ...indexed, number: 6, title: "closed", state: "CLOSED", closedAt: "2026-07-25T00:00:00Z" },
    ]);
    let githubReads = 0;
    const handler = buildFetchHandler(4820, {
      fetchPrDetail: async () => { githubReads++; throw new Error("no GitHub reads"); },
      refreshPr: async () => { githubReads++; },
    });

    try {
      const keys = [1, 2, 3, 4, 5, 6, 7].map((number) => `${repo}#${number}`).concat("not-a-key");
      const response = await handler(new Request(`http://127.0.0.1:4820/api/pr-states?keys=${encodeURIComponent(keys.join(","))}`));
      expect(await response.json()).toEqual({
        states: {
          [`${repo}#1`]: { title: "open", state: "open", kitchen: null, ci: "passing" },
          [`${repo}#2`]: { title: "draft", state: "draft", kitchen: null, ci: "running" },
          [`${repo}#3`]: { title: "ordered", state: "ordered", kitchen: "In the oven", ci: "failing" },
          [`${repo}#4`]: { title: "burnt", state: "ordered", kitchen: "Burnt", ci: "passing" },
          [`${repo}#5`]: { title: "merged", state: "merged", kitchen: null, ci: null },
          [`${repo}#6`]: { title: "closed", state: "closed", kitchen: null, ci: null },
        },
      });
      expect(githubReads).toBe(0);
    } finally {
      db.query("DELETE FROM prs WHERE repo = ?").run(repo);
      db.query("DELETE FROM pr_index WHERE repo = ?").run(repo);
    }
  });

  test("reports approved state only when safe-merge approval is enabled and not outranked by ordered or terminal states", async () => {
    const repo = "cockpit-test/pr-states-approved";
    const fetchedAt = new Date().toISOString();
    const prevSetting = getSetting("safe_merge_approval_enabled");
    const tracked = (number: number, fields: Record<string, unknown>, labels: string[] = []) => {
      const row = { ...trackedPrRow({ repo, number, fetchedAt }), ...fields };
      row.detail_json = JSON.stringify({ ...JSON.parse(row.detail_json), labels: { nodes: labels.map((name) => ({ name })) } });
      upsertPr(row);
    };
    tracked(1, { title: "approved open", ci_status: "SUCCESS" });
    tracked(2, { title: "approved ordered", ci_status: "SUCCESS" }, ["kitchen: oven"]);
    tracked(3, { title: "approved draft", state: "draft", is_draft: 1, ci_status: "PENDING" });
    setSafeMergeApproval(repo, 1, true);
    setSafeMergeApproval(repo, 2, true);
    setSafeMergeApproval(repo, 3, true);
    const handler = buildFetchHandler(4820);
    const keys = [1, 2, 3].map((number) => `${repo}#${number}`).join(",");

    try {
      setSetting("safe_merge_approval_enabled", "false");
      const disabled = await (await handler(new Request(`http://127.0.0.1:4820/api/pr-states?keys=${encodeURIComponent(keys)}`))).json();
      expect(disabled).toEqual({
        states: {
          [`${repo}#1`]: { title: "approved open", state: "open", kitchen: null, ci: "passing" },
          [`${repo}#2`]: { title: "approved ordered", state: "ordered", kitchen: "In the oven", ci: "passing" },
          [`${repo}#3`]: { title: "approved draft", state: "draft", kitchen: null, ci: "running" },
        },
      });

      setSetting("safe_merge_approval_enabled", "true");
      const enabled = await (await handler(new Request(`http://127.0.0.1:4820/api/pr-states?keys=${encodeURIComponent(keys)}`))).json();
      expect(enabled).toEqual({
        states: {
          [`${repo}#1`]: { title: "approved open", state: "approved", kitchen: null, ci: "passing" },
          [`${repo}#2`]: { title: "approved ordered", state: "ordered", kitchen: "In the oven", ci: "passing" },
          [`${repo}#3`]: { title: "approved draft", state: "approved", kitchen: null, ci: "running" },
        },
      });
    } finally {
      db.query("DELETE FROM prs WHERE repo = ?").run(repo);
      db.query("DELETE FROM pr_merge_approvals WHERE repo = ?").run(repo);
      if (prevSetting === null) db.query("DELETE FROM settings WHERE key = 'safe_merge_approval_enabled'").run();
      else setSetting("safe_merge_approval_enabled", prevSetting);
    }
  });

  test("reports merging for marked open PRs over approval and draft, below ordered and terminal states", async () => {
    const repo = "cockpit-test/pr-states-merging";
    const fetchedAt = new Date().toISOString();
    const prevSetting = getSetting("safe_merge_approval_enabled");
    const tracked = (number: number, fields: Record<string, unknown>, labels: string[] = []) => {
      const row = { ...trackedPrRow({ repo, number, fetchedAt }), ...fields };
      row.detail_json = JSON.stringify({ ...JSON.parse(row.detail_json), labels: { nodes: labels.map((name) => ({ name })) } });
      upsertPr(row);
    };
    tracked(1, { title: "merging open", ci_status: "SUCCESS" });
    tracked(2, { title: "merging approved", ci_status: "SUCCESS" });
    tracked(3, { title: "merging draft", is_draft: 1, ci_status: "PENDING" });
    tracked(4, { title: "merging ordered", ci_status: "SUCCESS" }, ["kitchen: oven"]);
    tracked(5, { title: "merging merged", state: "MERGED" });
    tracked(6, { title: "approved only", ci_status: "SUCCESS" });
    for (const number of [1, 2, 3, 4, 5]) setMergingMark(repo, number, true);
    setSafeMergeApproval(repo, 2, true);
    setSafeMergeApproval(repo, 6, true);
    const handler = buildFetchHandler(4820);
    const keys = [1, 2, 3, 4, 5, 6].map((number) => `${repo}#${number}`).join(",");

    try {
      setSetting("safe_merge_approval_enabled", "true");
      const result = await (await handler(new Request(`http://127.0.0.1:4820/api/pr-states?keys=${encodeURIComponent(keys)}`))).json();
      expect(result).toEqual({
        states: {
          [`${repo}#1`]: { title: "merging open", state: "merging", kitchen: null, ci: "passing" },
          [`${repo}#2`]: { title: "merging approved", state: "merging", kitchen: null, ci: "passing" },
          [`${repo}#3`]: { title: "merging draft", state: "merging", kitchen: null, ci: "running" },
          [`${repo}#4`]: { title: "merging ordered", state: "ordered", kitchen: "In the oven", ci: "passing" },
          [`${repo}#5`]: { title: "merging merged", state: "merged", kitchen: null, ci: null },
          [`${repo}#6`]: { title: "approved only", state: "approved", kitchen: null, ci: "passing" },
        },
      });
    } finally {
      db.query("DELETE FROM prs WHERE repo = ?").run(repo);
      db.query("DELETE FROM pr_merging_marks WHERE repo = ?").run(repo);
      db.query("DELETE FROM pr_merge_approvals WHERE repo = ?").run(repo);
      if (prevSetting === null) db.query("DELETE FROM settings WHERE key = 'safe_merge_approval_enabled'").run();
      else setSetting("safe_merge_approval_enabled", prevSetting);
    }
  });

  test("reports ready when the current head is marked ready for review and omits it for stale, ordered, or terminal PRs", async () => {
    const repo = "cockpit-test/pr-states-ready";
    const fetchedAt = new Date().toISOString();
    const headSha = "a".repeat(40);
    const staleSha = "b".repeat(40);
    const tracked = (number: number, fields: Record<string, unknown>, labels: string[] = [], detailOverrides: Record<string, unknown> = {}) => {
      const row = { ...trackedPrRow({ repo, number, fetchedAt }), ...fields };
      row.detail_json = JSON.stringify({ ...JSON.parse(row.detail_json), ...detailOverrides, labels: { nodes: labels.map((name) => ({ name })) } });
      upsertPr(row);
    };
    tracked(1, { title: "ready open", head_sha: headSha, ci_status: "SUCCESS" });
    tracked(2, { title: "stale ready", head_sha: headSha, ci_status: "SUCCESS" });
    tracked(3, { title: "ordered ready", head_sha: headSha, ci_status: "SUCCESS" }, ["kitchen: oven"]);
    tracked(4, { title: "merged ready", state: "MERGED", head_sha: headSha }, [], { state: "MERGED" });
    setReviewHandoff(repo, 1, headSha);
    setReviewHandoff(repo, 2, staleSha);
    setReviewHandoff(repo, 3, headSha);
    setReviewHandoff(repo, 4, headSha);
    const handler = buildFetchHandler(4820);
    const keys = [1, 2, 3, 4].map((number) => `${repo}#${number}`).join(",");

    try {
      const result = await (await handler(new Request(`http://127.0.0.1:4820/api/pr-states?keys=${encodeURIComponent(keys)}`))).json();
      expect(result).toEqual({
        states: {
          [`${repo}#1`]: { title: "ready open", state: "open", kitchen: null, ci: "passing", ready: true },
          [`${repo}#2`]: { title: "stale ready", state: "open", kitchen: null, ci: "passing" },
          [`${repo}#3`]: { title: "ordered ready", state: "ordered", kitchen: "In the oven", ci: "passing" },
          [`${repo}#4`]: { title: "merged ready", state: "merged", kitchen: null, ci: null },
        },
      });
    } finally {
      db.query("DELETE FROM prs WHERE repo = ?").run(repo);
      db.query("DELETE FROM pr_review_handoffs WHERE repo = ?").run(repo);
    }
  });
});

describe("PR description media", () => {
  test("lists every stored description attachment in order, beyond the three a row carries", async () => {
    const repo = "cockpit-test/description-media";
    const asset = (id: number) => `https://github.com/user-attachments/assets/0000000${id}-aaaa-bbbb-cccc-dddddddddddd`;
    const withMedia = trackedPrRow({ repo, number: 1, fetchedAt: new Date().toISOString() });
    withMedia.detail_json = JSON.stringify({
      ...JSON.parse(withMedia.detail_json),
      body: [
        `![before](${asset(1)})`,
        `<img width="400" src="${asset(2)}" />`,
        "```md",
        `![not rendered](${asset(9)})`,
        "```",
        asset(3),
        `![after](${asset(4)}) and ![again](${asset(1)})`,
        `<video src="${asset(5)}"></video>`,
      ].join("\n"),
    });
    upsertPr(withMedia);
    upsertPr(trackedPrRow({ repo, number: 2, fetchedAt: new Date().toISOString() }));
    const fetchHandler = buildFetchHandler(4820);
    const get = (path: string) => fetchHandler(new Request(`http://127.0.0.1:4820/api/pr/${path}/media`));

    try {
      const listed = await get(`${repo}/1`);
      expect(listed.status).toBe(200);
      expect(await listed.json()).toEqual({ media: [asset(1), asset(2), asset(3), asset(4), asset(5)] });

      const empty = await get(`${repo}/2`);
      expect(empty.status).toBe(200);
      expect(await empty.json()).toEqual({ media: [] });

      expect((await get(`${repo}/3`)).status).toBe(404);
      expect((await get(`${repo}/0`)).status).toBe(400);
    } finally {
      db.query("DELETE FROM prs WHERE repo = ?").run(repo);
    }
  });
});

describe("merge method preference", () => {
  test("stores an explicit preference for the PR base branch", async () => {
    const repo = "cockpit-test/merge-method";
    const number = 987654323;
    upsertCachedPrDetail({
      repo,
      number,
      head_sha: "b".repeat(40),
      detail_json: JSON.stringify({ baseRefName: "production" }),
      fetched_at: new Date().toISOString(),
    });
    try {
      const response = await buildFetchHandler(4820)(
        new Request(`http://127.0.0.1:4820/api/pr/${repo}/${number}/merge-method`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ method: "merge" }),
        }),
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ method: "merge", source: "explicit", baseRef: "production" });
      expect(
        db.query("SELECT method, source FROM merge_methods WHERE repo = ? AND base_ref = ?").get(repo, "production"),
      ).toEqual({ method: "merge", source: "explicit" });

      const invalid = await buildFetchHandler(4820)(
        new Request(`http://127.0.0.1:4820/api/pr/${repo}/${number}/merge-method`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ method: "octopus" }),
        }),
      );
      expect(invalid.status).toBe(400);
    } finally {
      db.query("DELETE FROM merge_methods WHERE repo = ?").run(repo);
      db.query("DELETE FROM pr_detail_cache WHERE repo = ? AND number = ?").run(repo, number);
    }
  });

  test("returns JSON when the PR base is unavailable", async () => {
    const response = await buildFetchHandler(4820)(
      new Request("http://127.0.0.1:4820/api/pr/cockpit-test/missing-base/987654324/merge-method", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ method: "squash" }),
      }),
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "Error: no base ref known for cockpit-test/missing-base#987654324 - cannot pick merge method",
    });
  });
});

describe("contextual editor target", () => {
  test("contains an existing PR file in the canonical checkout", async () => {
    const checkout = mkdtempSync(join(tmpdir(), "pr-cockpit-editor-target-"));
    const outside = mkdtempSync(join(tmpdir(), "pr-cockpit-editor-outside-"));
    mkdirSync(join(checkout, "src"));
    writeFileSync(join(checkout, "src", "current.ts"), "export {};\n");
    writeFileSync(join(outside, "secret.ts"), "secret\n");
    symlinkSync(join(outside, "secret.ts"), join(checkout, "src", "escape.ts"));
    try {
      const canonicalCheckout = realpathSync(checkout);
      expect(await checkoutTargetFor(checkout, "src/current.ts")).toEqual({
        path: canonicalCheckout,
        target: join(canonicalCheckout, "src", "current.ts"),
      });
      await expect(checkoutTargetFor(checkout, "../outside.ts")).rejects.toThrow("escapes the checkout");
      await expect(checkoutTargetFor(checkout, "src/escape.ts")).rejects.toThrow("symlink escapes");
      await expect(checkoutTargetFor(checkout, "src/deleted.ts")).rejects.toThrow("does not exist");
    } finally {
      rmSync(checkout, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
describe("Actions viewer API", () => {
  test("serves current and selected-commit workflow jobs with on-demand logs", async () => {
    const repo = "http-actions/viewer";
    const number = 96133;
    const head = "f".repeat(40);
    const previous = "e".repeat(40);
    const row = trackedPrRow({ repo, number, fetchedAt: "2026-08-25T08:00:00Z" });
    const detail = { ...JSON.parse(row.detail_json), headRefOid: head };
    detail.commitList.nodes.push({
      commit: { oid: previous, messageHeadline: "Previous commit", committedDate: "2026-08-25T07:00:00Z" },
    });
    upsertPr({
      ...row,
      head_sha: head,
      detail_json: JSON.stringify(detail),
    });
    upsertWorkflowRun({
      repo,
      run_id: 44,
      run_attempt: 1,
      pr_number: number,
      head_sha: head,
      head_branch: "actions-viewer",
      workflow_name: "CI",
      workflow_path: ".github/workflows/ci.yml",
      status: "completed",
      conclusion: "failure",
      event_at: "2026-08-25T08:02:00Z",
      html_url: "https://github.com/http-actions/viewer/actions/runs/44",
    });
    upsertRunJob({
      repo,
      job_id: 4401,
      run_id: 44,
      run_attempt: 1,
      head_sha: head,
      head_branch: "actions-viewer",
      workflow_name: "CI",
      name: "build",
      status: "completed",
      conclusion: "failure",
      started_at: "2026-08-25T08:00:00Z",
      completed_at: "2026-08-25T08:02:00Z",
      html_url: "https://github.com/http-actions/viewer/actions/runs/44/job/4401",
      runner_name: "runner-3",
      runner_group_name: "hosted",
      labels_json: "[\"arm64\"]",
      failed_step: "Compile",
    });
    upsertWorkflowRun({
      repo,
      run_id: 43,
      run_attempt: 1,
      pr_number: number,
      head_sha: previous,
      head_branch: "actions-viewer",
      workflow_name: "CI",
      workflow_path: ".github/workflows/ci.yml",
      status: "completed",
      conclusion: "success",
      event_at: "2026-08-25T07:02:00Z",
      html_url: "https://github.com/http-actions/viewer/actions/runs/43",
    });
    upsertRunJob({
      repo,
      job_id: 4301,
      run_id: 43,
      run_attempt: 1,
      head_sha: previous,
      head_branch: "actions-viewer",
      workflow_name: "CI",
      name: "build previous",
      status: "completed",
      conclusion: "success",
      started_at: "2026-08-25T07:00:00Z",
      completed_at: "2026-08-25T07:02:00Z",
      html_url: "https://github.com/http-actions/viewer/actions/runs/43/job/4301",
      runner_name: "runner-2",
      runner_group_name: "hosted",
      labels_json: "[\"arm64\"]",
      failed_step: null,
    });
    let activations = 0;
    const fetchHandler = buildFetchHandler(4820, {
      activateActionsLease: () => {
        activations++;
        return Promise.withResolvers<void>().promise;
      },
      actionJobLog: async (_repo, _headSha, jobId) => ({
        job: listRunJobs(repo, head).find((job) => job.job_id === jobId)!,
        body: "complete log",
        state: "ready",
      }),
    });

    try {
      const actionsResponse = await Promise.race([
        fetchHandler(new Request(`http://127.0.0.1:4820/api/pr/http-actions/viewer/${number}/actions`)),
        Bun.sleep(50).then(() => {
          throw new Error("Actions response waited for cache repair");
        }),
      ]);
      expect(actionsResponse.status).toBe(200);
      expect(await actionsResponse.json()).toMatchObject({
        headSha: head,
        runs: [{ id: 44 }],
        jobs: [{ id: 4401 }],
      });
      expect(activations).toBe(1);

      const logResponse = await fetchHandler(new Request(`http://127.0.0.1:4820/api/pr/http-actions/viewer/${number}/actions/jobs/4401/log`));
      expect(logResponse.status).toBe(200);
      expect(await logResponse.json()).toMatchObject({ body: "complete log", state: "ready", job: { id: 4401, name: "build" } });
      const historicalLoads: string[] = [];
      let logHead = "";
      const historicalHandler = buildFetchHandler(4820, {
        cacheGithubActionsForCommit: async (_repo, _number, sha) => {
          historicalLoads.push(sha);
        },
        actionJobLog: async (_repo, sha, jobId) => {
          logHead = sha;
          return {
            job: listRunJobs(repo, previous).find((job) => job.job_id === jobId)!,
            body: "previous log",
            state: "ready",
          };
        },
      });
      const historicalResponse = await historicalHandler(new Request(
        `http://127.0.0.1:4820/api/pr/http-actions/viewer/${number}/actions?sha=${previous}`,
      ));
      expect(historicalResponse.status).toBe(200);
      expect(await historicalResponse.json()).toMatchObject({
        headSha: previous,
        runs: [{ id: 43, conclusion: "success" }],
        jobs: [{ id: 4301, name: "build previous", conclusion: "success" }],
      });
      expect(historicalLoads).toEqual([previous]);

      const historicalLog = await historicalHandler(new Request(
        `http://127.0.0.1:4820/api/pr/http-actions/viewer/${number}/actions/jobs/4301/log?sha=${previous}`,
      ));
      expect(historicalLog.status).toBe(200);
      expect(await historicalLog.json()).toMatchObject({ body: "previous log", job: { id: 4301 } });
      expect(logHead).toBe(previous);


      let finishActivation = () => {};
      const activation = new Promise<void>((resolve) => {
        finishActivation = resolve;
      });
      const graphHandler = buildFetchHandler(4820, {
        activateActionsLease: () => activation,
        actionWorkflowGraphs: async () => {
          finishActivation();
          return [{
            path: ".github/workflows/ci.yml",
            name: "CI",
            jobs: [
              { id: "build", name: "Build", needs: [], uses: null },
              { id: "test", name: "Test", needs: ["build"], uses: null },
            ],
          }];
        },
      });
      const graphResponse = await graphHandler(new Request(`http://127.0.0.1:4820/api/pr/http-actions/viewer/${number}/actions/graph`));
      expect(graphResponse.status).toBe(200);
      expect(await graphResponse.json()).toEqual({
        headSha: head,
        workflows: [{
          path: ".github/workflows/ci.yml",
          name: "CI",
          jobs: [
            { id: "build", name: "Build", needs: [], uses: null },
            { id: "test", name: "Test", needs: ["build"], uses: null },
          ],
        }],
      });
    } finally {
      db.run("DELETE FROM run_jobs WHERE repo = ?", [repo]);
      db.run("DELETE FROM workflow_runs WHERE repo = ?", [repo]);
      db.run("DELETE FROM prs WHERE repo = ? AND number = ?", [repo, number]);
    }
  });

  test("trusted agent route requests one current-head Actions run", async () => {
    const repo = "http-actions/requested";
    const number = 96134;
    const head = "e".repeat(40);
    const row = trackedPrRow({ repo, number, fetchedAt: "2026-08-25T08:00:00Z" });
    upsertPr({
      ...row,
      head_sha: head,
      detail_json: JSON.stringify({ ...JSON.parse(row.detail_json), headRefOid: head }),
    });
    let requested: unknown = null;
    const fetchHandler = buildFetchHandler(4820, {
      cacheActionsRun: async (...args) => {
        requested = args;
        return "fetched";
      },
    });

    try {
      const response = await fetchHandler(new Request(
        `http://127.0.0.1:4820/api/agent/pr/http-actions/requested/${number}/runs/987/cache`,
        { method: "POST", headers: { "X-PR-Cockpit-CLI": "1" } },
      ));
      expect(response.status).toBe(200);
      expect(requested).toEqual([repo, number, head, "feature", null, 987]);
      expect(await response.text()).toContain("Actions run 987: fetched");
    } finally {
      db.run("DELETE FROM prs WHERE repo = ? AND number = ?", [repo, number]);
    }
  });


  test("trusted Actions routes isolate current and historical run attempts", async () => {
    const repo = "http-actions/branch-jobs";
    const number = 96135;
    const head = "a".repeat(40);
    const row = trackedPrRow({ repo, number, fetchedAt: new Date().toISOString() });
    upsertPr({ ...row, head_sha: head, detail_json: JSON.stringify({ ...JSON.parse(row.detail_json), mergeCommit: { oid: "f".repeat(40) } }) });
    const now = new Date().toISOString();
    const runs = [
      { id: 70, attempt: 1, owner: number, sha: "b".repeat(40), branch: "feature", status: "completed" },
      { id: 71, attempt: 1, owner: null, sha: head, branch: "feature", status: "completed" },
      { id: 72, attempt: 1, owner: number, sha: head, branch: "other", status: "completed" },
      { id: 73, attempt: 1, owner: number + 1, sha: head, branch: "feature", status: "completed" },
      { id: 74, attempt: 1, owner: number, sha: head, branch: "feature", status: "completed" },
      { id: 74, attempt: 2, owner: number, sha: head, branch: "feature", status: "in_progress" },
      { id: 75, attempt: 1, owner: number, sha: "c".repeat(40), branch: "feature", status: "completed" },
      { id: 76, attempt: 1, owner: null, sha: "f".repeat(40), branch: "production", status: "in_progress" },
    ];
    for (const run of runs) {
      upsertWorkflowRun({
        repo,
        run_id: run.id,
        run_attempt: run.attempt,
        pr_number: run.owner,
        head_sha: run.sha,
        head_branch: run.branch,
        workflow_name: "Dispatch",
        event: run.id === 70 ? "workflow_dispatch" : "push",
        workflow_path: ".github/workflows/dispatch.yml",
        status: run.status,
        conclusion: run.status === "completed" ? (run.id === 70 || run.id === 74 ? "failure" : "success") : null,
        event_at: now,
        html_url: null,
      });
      upsertRunJob({
        repo,
        job_id: run.id * 10 + run.attempt,
        run_id: run.id,
        run_attempt: run.attempt,
        head_sha: run.sha,
        head_branch: run.branch,
        workflow_name: "Dispatch",
        name: `job-${run.id}-${run.attempt}`,
        status: run.status,
        conclusion: run.status === "completed" ? (run.id === 70 || run.id === 74 ? "failure" : "success") : null,
        started_at: now,
        completed_at: run.status === "completed" ? now : null,
        html_url: null,
        runner_name: null,
        runner_group_name: null,
        labels_json: "[]",
        failed_step: null,
      });
    }
    saveRunJobLog(repo, 701, 70, 1, "b".repeat(40), Bun.gzipSync("earlier commit failure"), 22);
    saveRunJobLog(repo, 741, 74, 1, head, Bun.gzipSync("first attempt failure"), 21);
    db.query("UPDATE workflow_runs SET fetched_at = datetime('now', '-73 hours') WHERE repo = ? AND run_id IN (70, 75)")
      .run(repo);
    db.run("UPDATE workflow_runs SET reconciled_at = ? WHERE repo = ? AND run_id = ?", [now, repo, 70]);
    const fetchHandler = buildFetchHandler(4820);

    try {
      const all = await fetchHandler(new Request(
        `http://127.0.0.1:4820/api/agent/pr/http-actions/branch-jobs/${number}/jobs?format=json`,
      ));
      expect(all.status).toBe(200);
      expect(await all.json()).toMatchObject({
        runs: [
          { id: 74, attempt: 2, event: "push", headSha: head },
          { id: 71, attempt: 1, event: "push", headSha: head, reconciled: false },
        ],
        jobs: [{ id: 711, headSha: head }, { id: 742, headSha: head }],
      });

      const exact = await fetchHandler(new Request(
        `http://127.0.0.1:4820/api/agent/pr/http-actions/branch-jobs/${number}/jobs?format=json&runId=74`,
      ));
      expect(exact.status).toBe(200);
      expect(await exact.json()).toMatchObject({
        runs: [{ id: 74, attempt: 2 }],
        selectedRun: { id: 74, attempt: 2, status: "in_progress", reconciled: false },
        jobs: [{ id: 742 }],
      });

      const historical = await fetchHandler(new Request(
        `http://127.0.0.1:4820/api/agent/pr/http-actions/branch-jobs/${number}/jobs?format=json&runId=70`,
      ));
      expect(historical.status).toBe(200);
      expect(await historical.json()).toMatchObject({
        runs: [{ id: 70, headSha: "b".repeat(40) }],
        selectedRun: { id: 70, headSha: "b".repeat(40) },
        jobs: [{ id: 701, runId: 70, headSha: "b".repeat(40) }],
      });

      const logsUrl = `http://127.0.0.1:4820/api/agent/pr/http-actions/branch-jobs/${number}/logs`;
      const currentLogs = await (await fetchHandler(new Request(logsUrl))).text();
      expect(currentLogs).not.toContain("earlier commit failure");
      expect(currentLogs).not.toContain("first attempt failure");
      const earlierLogs = await (await fetchHandler(new Request(`${logsUrl}?runId=70`))).text();
      expect(earlierLogs).toContain("earlier commit failure");
      expect(earlierLogs).toContain("b".repeat(40));
      expect(earlierLogs).not.toContain("first attempt failure");
      const latestAttempt = await (await fetchHandler(new Request(`${logsUrl}?runId=74`))).text();
      expect(latestAttempt).not.toContain("first attempt failure");
      const firstAttempt = await (await fetchHandler(new Request(`${logsUrl}?runId=74&attempt=1`))).text();
      expect(firstAttempt).toContain("first attempt failure");
      const missingAttempt = await fetchHandler(new Request(`${logsUrl}?runId=74&attempt=3`));
      expect(missingAttempt.status).toBe(404);
      const otherBranchLogs = await fetchHandler(new Request(`${logsUrl}?runId=72`));
      expect(otherBranchLogs.status).toBe(404);
      const unselectedAttempt = await fetchHandler(new Request(`${logsUrl}?attempt=1`));
      expect(unselectedAttempt.status).toBe(400);

      const rejected = await fetchHandler(new Request(
        `http://127.0.0.1:4820/api/agent/pr/http-actions/branch-jobs/${number}/jobs?format=json&runId=72`,
      ));
      const stale = await fetchHandler(new Request(
        `http://127.0.0.1:4820/api/agent/pr/http-actions/branch-jobs/${number}/jobs?format=json&runId=75`,
      ));
      expect(stale.status).toBe(200);
      expect(await stale.json()).toMatchObject({ selectedRun: { id: 75 } });
      expect(rejected.status).toBe(404);
      const mergeRun = await fetchHandler(new Request(
        `http://127.0.0.1:4820/api/agent/pr/http-actions/branch-jobs/${number}/jobs?format=json&runId=76`,
      ));
      expect(mergeRun.status).toBe(200);
      expect(await mergeRun.json()).toMatchObject({ selectedRun: { id: 76, status: "in_progress" }, jobs: [{ id: 761 }] });
    } finally {
      db.run("DELETE FROM run_jobs WHERE repo = ?", [repo]);
      db.run("DELETE FROM workflow_runs WHERE repo = ?", [repo]);
      db.run("DELETE FROM prs WHERE repo = ? AND number = ?", [repo, number]);
    }
  });

  test("agent repo runs list one branch's newest attempts and its jobs outside any PR", async () => {
    const repo = "http-actions/deploys";
    const previousRepos = getSetting("repos") ?? "";
    setSetting("repos", [previousRepos, repo].filter(Boolean).join(","));
    const runs = [
      { id: 80, attempt: 1, branch: "staging", workflow: "Release", path: ".github/workflows/release.yml", status: "completed", conclusion: "failure", at: "2026-11-04T10:00:00Z" },
      { id: 80, attempt: 2, branch: "staging", workflow: "Release", path: ".github/workflows/release.yml", status: "in_progress", conclusion: null, at: "2026-11-04T10:05:00Z" },
      { id: 81, attempt: 1, branch: "staging", workflow: "Release", path: ".github/workflows/release.yml", status: "completed", conclusion: "success", at: "2026-11-04T09:00:00Z" },
      { id: 82, attempt: 1, branch: "staging", workflow: "Lint", path: ".github/workflows/lint.yml", status: "completed", conclusion: "success", at: "2026-11-04T11:00:00Z" },
      { id: 83, attempt: 1, branch: "main", workflow: "Release", path: ".github/workflows/release.yml", status: "completed", conclusion: "success", at: "2026-11-04T12:00:00Z" },
    ];
    for (const run of runs) {
      upsertWorkflowRun({
        repo, run_id: run.id, run_attempt: run.attempt, pr_number: null, head_sha: String(run.id).repeat(20),
        head_branch: run.branch, workflow_name: run.workflow, event: "push", workflow_path: `${run.path}@refs/heads/${run.branch}`,
        status: run.status, conclusion: run.conclusion, event_at: run.at, html_url: null,
      });
    }
    upsertRunJob({
      repo, job_id: 802, run_id: 80, run_attempt: 2, head_sha: "80".repeat(20), head_branch: "staging", workflow_name: "Release",
      name: "deploy", status: "in_progress", conclusion: null, started_at: "2026-11-04T10:05:00Z", completed_at: null,
      html_url: null, runner_name: null, runner_group_name: null, labels_json: "[]", failed_step: null,
    });
    const fetchHandler = buildFetchHandler(4820);
    const read = (query: string) => fetchHandler(new Request(`http://127.0.0.1:4820/api/agent/repo/${repo}/runs?format=json&${query}`));
    const listed = async (query: string) => expect(await (await read(query)).json());
    const runRef = (id: number, attempt = 1) => ({ id, attempt });

    try {
      (await listed("branch=staging")).toMatchObject({ runs: [runRef(82), runRef(80, 2), runRef(81)] });
      (await listed("branch=staging&workflow=release")).toMatchObject({ runs: [runRef(80, 2), runRef(81)] });
      (await listed("branch=staging&workflow=.github/workflows/release.yml&status=succeeded")).toMatchObject({ runs: [runRef(81)] });
      (await listed("status=succeeded&workflow=Release")).toMatchObject({ runs: [runRef(83), runRef(81)] });
      const selected = await read("branch=staging&runId=80");
      expect(selected.status).toBe(200);
      expect(await selected.json()).toMatchObject({ selectedRun: { id: 80, attempt: 2 }, jobs: [{ id: 802, name: "deploy" }] });
      expect((await read("branch=staging&runId=83")).status).toBe(404);
      expect((await read("runId=0")).status).toBe(400);
    } finally {
      setSetting("repos", previousRepos);
      db.run("DELETE FROM run_jobs WHERE repo = ?", [repo]);
      db.run("DELETE FROM workflow_runs WHERE repo = ?", [repo]);
    }
  });

  test("agent repo routes reread runs the cache still shows active and cache any repository run", async () => {
    const repo = "http-actions/dispatched";
    const previousRepos = getSetting("repos") ?? "";
    setSetting("repos", [previousRepos, repo].filter(Boolean).join(","));
    const store = (id: number, status: string) => upsertWorkflowRun({
      repo, run_id: id, run_attempt: 1, pr_number: null, head_sha: "9".repeat(40), head_branch: "probe",
      workflow_name: "Probe", workflow_path: ".github/workflows/probe.yml", event: "workflow_dispatch",
      status, conclusion: status === "completed" ? "success" : null, event_at: `2026-11-13T06:0${id - 90}:00Z`, html_url: null,
    });
    store(90, "queued");
    store(91, "in_progress");
    db.run("UPDATE workflow_runs SET fetched_at = datetime('now', '-10 minutes') WHERE repo = ? AND run_id = 90", [repo]);
    const refreshed: number[] = [];
    const cached: unknown[] = [];
    const fetchHandler = buildFetchHandler(4820, {
      refreshRepoActionsRun: async (run) => {
        refreshed.push(run.run_id);
        store(run.run_id, "completed");
        return { ...run, status: "completed", conclusion: "success" };
      },
      cacheRepoActionsRun: async (...args) => {
        cached.push(args);
        store(95, "completed");
        return "fetched";
      },
    });
    const cacheRun = (headers: Record<string, string>) => fetchHandler(new Request(
      `http://127.0.0.1:4820/api/agent/repo/${repo}/runs/95/cache`, { method: "POST", headers },
    ));

    try {
      const listed = await fetchHandler(new Request(`http://127.0.0.1:4820/api/agent/repo/${repo}/runs?format=json&branch=probe`));
      expect(await listed.json()).toMatchObject({
        runs: [{ id: 91, status: "in_progress" }, { id: 90, status: "completed", conclusion: "success" }],
        refreshError: null,
      });
      expect(refreshed).toEqual([90]);
      expect((await cacheRun({})).status).toBe(403);
      const response = await cacheRun({ "X-PR-Cockpit-CLI": "1" });
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("Actions run 95: fetched");
      expect(cached).toEqual([[repo, 95]]);
    } finally {
      setSetting("repos", previousRepos);
      db.run("DELETE FROM workflow_runs WHERE repo = ?", [repo]);
    }
  });
});

describe("repository settings refresh", () => {
  test("polls immediately when tracked repositories change", async () => {
    const previousRepos = getSetting("repos") ?? "";
    const nextRepos = previousRepos.includes("test-owner/new-repo")
      ? "test-owner/other-repo"
      : "test-owner/new-repo";
    let polls = 0;
    const handler = buildFetchHandler(4820, {
      pollOnce: async () => {
        polls++;
        return { checked: 0, refreshed: 0 };
      },
    });
    const save = () => handler(new Request("http://127.0.0.1:4820/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repos: nextRepos }),
    }));

    try {
      expect((await save()).status).toBe(200);
      expect(polls).toBe(1);
      expect((await save()).status).toBe(200);
      expect(polls).toBe(1);
    } finally {
      setSetting("repos", previousRepos);
    }
  });
});

test("Kitchen history retains participation after label removal and pages only merged PRs", async () => {
  const repo = "fixture/kitchen-history";
  const previous = getSetting("cooking_section_enabled");
  setSetting("cooking_section_enabled", "true");
  try {
    for (const number of [1, 2, 3, 4]) {
      upsertCachedPrDetail({ repo, number, head_sha: "abc", fetched_at: "2026-10-20T00:00:00Z", detail_json: JSON.stringify({ labels: { nodes: number === 4 ? [] : [{ name: "kitchen: oven" }] } }) });
    }
    upsertCachedPrDetail({ repo, number: 1, head_sha: "abc", fetched_at: "2026-10-20T01:00:00Z", detail_json: JSON.stringify({ labels: { nodes: [] } }) });
    upsertPrIndex([1, 2, 3, 4].map((number) => ({ repo, number, title: `Completion ${number}`, state: number === 3 ? "CLOSED" : "MERGED", isDraft: false, author: "octocat", updatedAt: `2026-10-20T0${number}:00:00Z`, mergedAt: number === 3 ? null : `2026-10-20T0${number}:00:00Z`, closedAt: null, involvesMe: true })));
    const handler = buildFetchHandler(4820);
    const page = async (offset = 0) => (await handler(new Request(`http://127.0.0.1:4820/api/kitchen-history?limit=1&offset=${offset}`))).json();
    expect((await page()).prs.map((pr) => pr.number)).toEqual([2]);
    expect((await page()).hasMore).toBe(true);
    expect((await page(1)).prs.map((pr) => pr.number)).toEqual([1]);
    expect((await page(1)).hasMore).toBe(false);
    const attributionOfTwo = () => listKitchenHistory(10, 0, true).find((row) => row.repo === repo && row.number === 2)?.merge_attribution;
    expect(attributionOfTwo()).toBe('[null,null,null,0,0]');
    expect(attributionOfTwo()).toBe('[null,null,null,0,0]');
    // The merger is often backfilled after the PR first appears in the history.
    upsertCachedPrDetail({ repo, number: 2, head_sha: "abc", fetched_at: "2026-10-20T01:00:00Z", detail_json: JSON.stringify({ viewerLogin: "octocat", mergedBy: { login: "octocat" } }) });
    expect(attributionOfTwo()).toBe('["octocat",{"login":"octocat"},null,1,0]');
    setSetting("cooking_section_enabled", "false");
    expect((await page()).prs).toEqual([]);
  } finally {
    for (const table of ["pr_index", "pr_detail_cache", "kitchen_prs"]) db.query(`DELETE FROM ${table} WHERE repo = ?`).run(repo);
    if (previous === null) db.query("DELETE FROM settings WHERE key = 'cooking_section_enabled'").run();
    else setSetting("cooking_section_enabled", previous);
  }
});
