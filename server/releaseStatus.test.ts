import { describe, expect, test } from "bun:test";
import { normalizeReleaseStatusConfig } from "../shared/releaseStatusConfig.ts";
import { assessedReleaseHead, backendDeliveredAt, latestBackendReceiptAt, parseReleaseChecklist, releaseRows, verdictReason } from "./releaseStatus.ts";

const PR = "https://github.com/example-org/example/pull/7";
const BODY = `> [!CAUTION]
> **Hold: 1 of 4 commits could not be assessed.** Review them manually.

Assessed snapshot, release head [\`a1b2c3d4\`](https://github.com/example-org/example/commit/a1b2c3d4e5)

## Backend + Desktop

### Medium risk
- [x] **[FIX]** #11 (@octo), *checked already*

## Backend

### High risk
- [ ] **[FIX]** #12 (@octo-two), *someone else's*

### Medium risk
- [ ] **[FEAT]** #13 (@octo), *watch the [queue](https://example.com) after deploy*

<details>
<summary>Low risk (1)</summary>

- [ ] **[CHORE]** #14 (@octo)

</details>
`;

describe("release checklist", () => {
  test("lists only the viewer's unchecked High and Medium items with a link to their section", () => {
    expect(parseReleaseChecklist(BODY, "octo", PR)).toEqual({
      hold: "Hold: 1 of 4 commits could not be assessed. Review them manually.",
      items: [{ level: "Medium", section: "Backend", text: "[FEAT] #13 (@octo), watch the queue after deploy", pr: 13, url: `${PR}#medium-risk-1` }],
      checked: 1,
    });
    expect(parseReleaseChecklist(BODY, "octo-two", PR).items.map((item) => [item.level, item.pr])).toEqual([["High", 12]]);
  });

  test("the assessed head comes only from the explicit release head marker", () => {
    expect(assessedReleaseHead(BODY)).toBe("a1b2c3d4");
    expect(assessedReleaseHead("Assessed staging snapshot [`a1b2c3d4`]; commit a1b2c3d4e5 listed")).toBeNull();
  });

  test("a verdict's reason is its first clause without a state label", () => {
    expect(verdictReason("Red: E2E · desktop-app · shard 1/3 (+2), new; 122 commits since last green")).toBe("E2E · desktop-app · shard 1/3 (+2)");
    expect(verdictReason("Regression failed")).toBe("Regression failed");
  });

  test("a dashboard receipt or a superseded backend attempt doesn't reset the staging release clock", () => {
    const workflow = ".github/workflows/receipt.yml";
    const sender = "release[bot]";
    const receipt = {
      workflow_path: workflow, event: "repository_dispatch", actor_login: sender, status: "completed", conclusion: "success",
      display_title: `staging-release/backend/100/1/${"a".repeat(40)}/success/1.2.3`, created_at: "2026-11-26T15:29:48Z",
    };
    const later = { ...receipt, created_at: "2026-11-26T16:59:00Z" };
    const ignored = [
      { ...later, display_title: later.display_title.replace("/backend/", "/dashboard/") },
      { ...later, display_title: later.display_title.replace("/success/1.2.3", "/failure/none") },
      { ...later, actor_login: "other[bot]" },
    ];
    expect(latestBackendReceiptAt(ignored, workflow, sender)).toBeNull();
    expect(latestBackendReceiptAt([...ignored, receipt], workflow, sender)).toBe(receipt.created_at);
  });

  test("a desktop status or a different deploy run cannot advance the production backend release clock", () => {
    const url = "https://github.com/o/r/actions/runs/17";
    const runs = [{ html_url: url }];
    const context = "release-cd/backend";
    const delivered = { context, state: "success", description: null, target_url: `${url}/attempts/2`, creator: { login: "github-actions[bot]", type: "Bot" }, created_at: "2026-11-26T15:17:44Z" };
    const ignored = [{ ...delivered, context: "release-cd/desktop" }, { ...delivered, target_url: `${url}1` }];
    expect(backendDeliveredAt(ignored, context, runs)).toBeNull();
    expect(backendDeliveredAt([...ignored, delivered], context, runs)).toBe(delivered.created_at);
  });

  test("production opens the current cut, not the deploy run, even before risk assessment", () => {
    const run = "https://github.com/o/r/actions/runs/1";
    const verdict = (reason: string, url: string) => ({ sha: "s", state: "failure", description: reason, reason, url, at: "" });
    const deployRun = { id: 1, name: "Release CD", headSha: "85e55f4aa437", status: "completed", conclusion: "success", at: null, url: run };
    const base = {
      configured: true as const, repo: "o/r", checkedAt: "2026-11-26T17:10:00Z",
      staging: { backendReleasedAt: "2026-11-26T16:10:00Z", light: "red" as const, stale: true, branch: "staging", context: "rc", head: null, verdict: null, previous: { ...verdict("E2E · shard 1/3", run), behind: 1 }, error: null },
      production: { backendReleasedAt: null, light: "green" as const, branch: "production", workflow: "w", latest: deployRun, deployed: deployRun, error: null },
      release: { branch: "release", viewer: "octo", pr: null, fresh: null, hold: null, items: [], checked: 0, error: null },
    };
    expect(releaseRows(base).map((row) => [row.label, row.url])).toEqual([
      ["Staging — checking · last failed: E2E · shard 1/3", run],
      ["Production — deployed 85e55f4", null],
    ]);
    const item = (pr: number) => ({ level: "Medium" as const, section: "Backend", text: "", pr, url: `${PR}#medium-risk-${pr}` });
    expect(releaseRows({
      ...base,
      staging: { ...base.staging, stale: false, verdict: verdict("Regression", "javascript:alert(1)"), previous: null },
      production: { ...base.production, light: "red", latest: { ...deployRun, conclusion: "failure" } },
      release: { ...base.release, pr: { number: 7, title: "Cut", url: "https://github.com/o/r/pull/7", headSha: "a", updatedAt: "" }, items: [item(1), item(2)] },
    }).map((row) => [row.label, row.url])).toEqual([
      ["Staging — failed: Regression", null],
      ["Production — deploy failed", "prcockpit://pr/o/r/7"],
      ["Your sign-off — 2 medium/high", `${PR}#medium-risk-1`],
      ["Medium · #1", `${PR}#medium-risk-1`],
      ["Medium · #2", `${PR}#medium-risk-2`],
    ]);
    const lights = (releasedAt: string | null) => releaseRows({
      ...base,
      staging: { ...base.staging, light: "running", backendReleasedAt: releasedAt },
      production: { ...base.production, backendReleasedAt: releasedAt },
    }).map(({ light }) => light);
    expect(lights(null)).toEqual(["running", "green"]);
    expect(lights("2026-11-26T16:10:00.000Z")).toEqual(["running", "green"]);
    expect(lights("2026-11-26T16:09:59.999Z")).toEqual(["red", "red"]);
  });

  test("settings accept only bounded refs, a tracked-repo shape, and a workflow file", () => {
    const config = {
      repo: "example-org/example", staging_branch: "staging", staging_status_context: "release-candidate",
      production_branch: "production", deploy_workflow: ".github/workflows/deploy.yml", release_branch: "release/production",
      release_review_check: "Assess risk",
    };
    expect(normalizeReleaseStatusConfig(config)).toEqual(config);
    expect(normalizeReleaseStatusConfig(null)).toBeNull();
    expect(() => normalizeReleaseStatusConfig({ ...config, deploy_workflow: "../deploy.sh" })).toThrow("deploy workflow");
    expect(() => normalizeReleaseStatusConfig({ ...config, staging_branch: "a b" })).toThrow("staging branch");
  });
});
