import { expect, test } from "bun:test";
import type { PrRow } from "./db.ts";
import { inboxRowChanged } from "./inboxRowChange.ts";

function row(fetchedAt: string, detail: Record<string, unknown>, ciStatus = "PENDING"): PrRow {
  return {
    repo: "acme/app", number: 7, state: "OPEN", is_draft: 0, title: "t", author: "a", base_ref: "main", head_ref: "f",
    head_sha: "abc", updated_at: "2026-12-07T10:00:00Z", additions: 1, deletions: 1, changed_files: 1, commit_count: 1,
    mergeable: "MERGEABLE", merge_state_status: "BLOCKED", auto_merge_enabled: 0, viewer_is_author: 0,
    viewer_review_requested: 1, viewer_review_state: null, ci_status: ciStatus, review_decision: null, unresolved_count: 0,
    needs_me_rank: 2, greptile_confidence: null, greptile_reviewed_sha: null, greptile_unresolved_count: 0,
    detail_json: JSON.stringify(detail), fetched_at: fetchedAt,
  };
}

const checks = (completed: number) => ({ nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [{ completed }] } } } }] });

test("a refresh that only advanced its fetch time or a running check leaves the inbox alone", () => {
  const before = row("2026-12-07T10:00:00Z", { comments: { nodes: [] }, lastCommit: checks(3) });
  expect(inboxRowChanged(before, row("2026-12-07T10:00:05Z", { comments: { nodes: [] }, lastCommit: checks(3) }))).toBe(false);
  expect(inboxRowChanged(before, row("2026-12-07T10:00:05Z", { comments: { nodes: [] }, lastCommit: checks(4) }))).toBe(false);
});

test("a new comment, or checks that settle the CI status, reload the inbox", () => {
  const before = row("2026-12-07T10:00:00Z", { comments: { nodes: [] }, lastCommit: checks(3) });
  expect(inboxRowChanged(before, row("2026-12-07T10:00:05Z", { comments: { nodes: [{ body: "hi" }] }, lastCommit: checks(3) }))).toBe(true);
  expect(inboxRowChanged(before, row("2026-12-07T10:00:05Z", { comments: { nodes: [] }, lastCommit: checks(9) }, "FAILURE"))).toBe(true);
});
