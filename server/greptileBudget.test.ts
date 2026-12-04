import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Attempt = { status: number; error?: string };
type Usage = { used: number; budget: number | null } | undefined;
type Result = {
  unset: Attempt;
  unsetUsage: Usage;
  firstOnPr: Attempt;
  secondOnPr: Attempt;
  teammate: Attempt;
  usedBeforeApp: number;
  app: Attempt;
  usedAfterApp: number;
  cap: number;
  underCap: Attempt;
  atCap: Attempt;
  noMention: Attempt;
  usedAfterNoMention: number;
  appAtCap: Attempt;
  usedAfterAppAtCap: number;
};

const dataDir = mkdtempSync(join(tmpdir(), "pr-cockpit-greptile-budget-"));
let result: Result;

// db.ts opens COCKPIT_DATA_DIR at import, so the scenario runs in a child with its own database,
// and a failing gh keeps the mutation worker from ever reaching GitHub.
beforeAll(async () => {
  const scenario = `
    const db = await import(${JSON.stringify(new URL("./db.ts", import.meta.url).href)});
    const { buildFetchHandler } = await import(${JSON.stringify(new URL("./http.ts", import.meta.url).href)});
    const repo = "example-org/webapp";
    const author = (login) => ({ login, avatarUrl: "" });
    const cache = (number, activity = {}) => db.upsertCachedPrDetail({
      repo,
      number,
      head_sha: "a".repeat(40),
      detail_json: JSON.stringify({
        number,
        title: "Fix the thing",
        body: "",
        headRefOid: "a".repeat(40),
        comments: { nodes: activity.comments ?? [] },
        reviews: { nodes: activity.reviews ?? [] },
        reviewThreads: { nodes: [] },
      }),
      fetched_at: new Date().toISOString(),
    });
    const greptileReview = { reviews: [{ id: "r1", author: author("greptile-apps"), state: "COMMENTED", body: "", submittedAt: "2026-01-01T00:00:00Z" }] };
    cache(1, greptileReview);
    for (const number of [2, 3, 6, 7]) cache(number);
    cache(4, { comments: [{ id: "c1", author: author("teammate"), body: "@greptileai review please", createdAt: "2026-01-01T00:00:00Z" }] });
    cache(5, greptileReview);

    const resource = { limit: 5000, used: 0, remaining: 5000, resetAt: new Date(Date.now() + 3600000).toISOString() };
    const handler = buildFetchHandler(4820, {
      cacheGithubActionsForCommit: async () => {},
      fetchGithubQuota: async () => ({ rest: resource, graphql: resource, fetchedAt: new Date().toISOString() }),
    });
    const attempt = async (response) => {
      const body = await response.json().catch(() => null);
      return { status: response.status, ...(body?.error ? { error: body.error } : {}) };
    };
    const cli = (number, body) => handler(new Request(\`http://127.0.0.1:4820/api/agent/pr/\${repo}/\${number}/mutations\`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-pr-cockpit-cli": "1" },
      body: JSON.stringify({ payload: { kind: "comment", body } }),
    })).then(attempt);
    const app = (number, body) => handler(new Request("http://127.0.0.1:4820/api/mutations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repo, number, payload: { kind: "comment", body } }),
    })).then(attempt);
    const usage = async () => (await (await handler(new Request("http://127.0.0.1:4820/api/github-usage"))).json()).greptile;
    const setCap = (budget) => handler(new Request("http://127.0.0.1:4820/api/github-usage/greptile", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ budget }),
    }));

    const out = {};
    out.unset = await cli(1, "@greptile review");
    out.unsetUsage = await usage();
    await setCap(250);
    out.firstOnPr = await cli(3, "@Greptile please review");
    out.secondOnPr = await cli(3, "@greptile one more pass");
    out.teammate = await cli(4, "@greptile review");
    out.usedBeforeApp = (await usage())?.used;
    out.app = await app(5, "@greptile review");
    out.usedAfterApp = (await usage())?.used;
    out.cap = out.usedAfterApp + 1;
    await setCap(out.cap);
    out.underCap = await cli(6, "@greptile review");
    out.atCap = await cli(7, "@greptile review");
    out.noMention = await cli(2, "Fixed in the latest push.");
    out.usedAfterNoMention = (await usage())?.used;
    out.appAtCap = await app(7, "@greptile review");
    out.usedAfterAppAtCap = (await usage())?.used;
    console.log("RESULT " + JSON.stringify(out));
    process.exit(0);
  `;
  const child = Bun.spawn([Bun.which("bun") ?? "bun", "-e", scenario], {
    env: { ...Bun.env, COCKPIT_DATA_DIR: dataDir, COCKPIT_GH_BIN: "/bin/false" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const line = stdout.split("\n").find((candidate) => candidate.startsWith("RESULT "));
  if (exitCode !== 0 || !line) throw new Error(stderr || stdout);
  result = JSON.parse(line.slice("RESULT ".length));
});

afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

test("refuses an agent's second Greptile request on the same PR", () => {
  expect(result.firstOnPr.status).toBe(201);
  expect(result.secondOnPr.status).toBe(403);
  expect(result.secondOnPr.error).toContain("already had a Greptile request or review");
  expect(result.secondOnPr.error).toContain("$1 per review against a shared monthly budget");
});

test("refuses a PR whose cache shows a teammate's earlier @greptile comment", () => {
  expect(result.teammate.status).toBe(403);
  expect(result.teammate.error).toContain("example-org/webapp#4 already had a Greptile request or review");
});

test("refuses agent requests once the 30-day cap is reached", () => {
  expect(result.underCap.status).toBe(201);
  expect(result.atCap.status).toBe(403);
  expect(result.atCap.error).toContain(`reaching its cap of ${result.cap}`);
});

test("passes a body without a Greptile mention and leaves the count alone", () => {
  expect(result.noMention.status).toBe(201);
  expect(result.usedAfterNoMention).toBe(result.cap);
});

test("never refuses an app request but counts it toward the cap", () => {
  expect(result.app.status).toBe(201);
  expect(result.usedAfterApp).toBe(result.usedBeforeApp + 1);
  expect(result.appAtCap.status).toBe(201);
  expect(result.usedAfterAppAtCap).toBe(result.cap + 1);
});

test("gates nothing while the cap is unset", () => {
  expect(result.unset.status).toBe(201);
  expect(result.unsetUsage).toEqual({ used: 1, budget: null });
});
