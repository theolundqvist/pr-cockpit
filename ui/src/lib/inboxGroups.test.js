import { expect, test } from "bun:test";
import { normalizePrGrouping } from "../../../shared/prGrouping.ts";
import { inboxGroups, prStack } from "./inboxGroups.js";

const pr = (number, title, extra = {}) => ({
  repo: "owner/repo",
  number,
  title,
  state: "OPEN",
  baseRef: "main",
  headRef: `branch-${number}`,
  labels: [],
  rank: null,
  ...extra,
});

const groupsOf = (prs, options = {}) => inboxGroups(prs, {
  stack: prStack(prs),
  grouping: normalizePrGrouping({ mode: "type" }),
  assignments: {},
  viewerLogin: "me",
  cooking: true,
  readyReview: true,
  safeMergeApproval: true,
  listOrder: "queue",
  ...options,
}).map((group) => [group.id, group.title, group.items.filter((item) => item.pr).map((item) => item.pr.number)]);

test("Kitchen and handoff sections lead the user's type sections, with Cooking last", () => {
  const prs = [
    pr(1, "fix: crash"),
    pr(2, "feat: overlay", { labels: [{ name: "kitchen: oven" }] }),
    pr(3, "feat: grouping"),
    pr(4, "chore: bump", { labels: [{ name: "kitchen: burnt" }] }),
    pr(5, "feat: handoff", { readyForReview: true }),
    pr(6, "feat: pinned", { rank: 0 }),
    pr(7, "untyped title", { labels: [{ name: "order" }] }),
  ];
  expect(groupsOf(prs)).toEqual([
    ["burnt", "Burnt", [4]],
    ["ready-review", "Marked ready", [5]],
    ["pinned", "Pinned", [6]],
    ["type:feat", "Features", [3]],
    ["type:fix", "Fixes", [1]],
    ["cooking", "Cooking", [2, 7]],
  ]);
});

test("Kitchen takes precedence over approval, pinning, and marked-ready", () => {
  const ordered = pr(8, "feat: ordered handoff", {
    readyForReview: true,
    approvedForSafeMerge: true,
    rank: 0,
    labels: [{ name: "kitchen: chef" }],
  });
  expect(groupsOf([ordered])).toEqual([["cooking", "Cooking", [8]]]);
  expect(groupsOf([{ ...ordered, labels: [] }])).toEqual([["approved", "Approved for safe merge", [8]]]);
  expect(groupsOf([{ ...ordered, labels: [], approvedForSafeMerge: false }])).toEqual([["pinned", "Pinned", [8]]]);
  expect(groupsOf([{ ...ordered, labels: [], approvedForSafeMerge: false, rank: null }])).toEqual([["ready-review", "Marked ready", [8]]]);
});

test("a marked-ready PR whose merge failed leaves Marked ready for the failure section", () => {
  expect(groupsOf([pr(9, "feat: handoff", { readyForReview: true, mergeFailed: true })])).toEqual([["merge-failed", "FAILED TO MERGE", [9]]]);
});

test("without the Kitchen section, labelled PRs fall back to their grouping", () => {
  const prs = [pr(2, "feat: overlay", { labels: [{ name: "kitchen: oven" }] }), pr(4, "chore: bump", { labels: [{ name: "kitchen: burnt" }] })];
  expect(groupsOf(prs, { cooking: false })).toEqual([
    ["type:feat", "Features", [2]],
    ["type:chore", "Chores", [4]],
  ]);
});

test("a stacked child follows its root's section", () => {
  const prs = [pr(1, "feat: base"), pr(2, "fix: on top", { baseRef: "branch-1" })];
  expect(groupsOf(prs)).toEqual([["type:feat", "Features", [1, 2]]]);
});

test("feature scopes nest on slashes, with ancestors heading their subtree and counting it", () => {
  const prs = [
    pr(1, "feat(outlook/send): retry"),
    pr(2, "fix(outlook-x): typo"),
    pr(3, "feat(outlook/send/queue): drain"),
    pr(4, "feat(outlook): sync"),
    pr(5, "feat(gmail/labels): map"),
  ];
  const groups = inboxGroups(prs, {
    stack: prStack(prs),
    grouping: normalizePrGrouping({ mode: "feature" }),
    assignments: {},
    viewerLogin: "me",
    listOrder: "queue",
  });
  expect(groups.map((group) => [group.id, group.label, group.depth, group.total, group.items.map((item) => item.pr.number)])).toEqual([
    ["feature:gmail", "gmail", 0, 1, []],
    ["feature:gmail/labels", "labels", 1, 1, [5]],
    ["feature:outlook", "outlook", 0, 3, [4]],
    ["feature:outlook/send", "send", 1, 2, [1]],
    ["feature:outlook/send/queue", "queue", 2, 1, [3]],
    ["feature:outlook-x", "outlook-x", 0, 1, [2]],
  ]);
  expect(groups.find((group) => group.id === "feature:outlook/send/queue").ancestors).toEqual(["feature:outlook", "feature:outlook/send"]);
});

// The opt-in states layout (`pr_grouping.mode === "states"`).
const stateSectionsOf = (prs, options = {}) => inboxGroups(prs, {
  stack: prStack(prs),
  grouping: normalizePrGrouping({ mode: "states" }),
  cooking: true,
  assignments: {},
  readyReview: true,
  safeMergeApproval: true,
  listOrder: "queue",
  ...options,
});
const stateGroupsOf = (prs, options) => stateSectionsOf(prs, options)
  .map((group) => [group.id, group.items.filter((item) => item.pr).map((item) => item.pr.number)]);

test("states layout: Merging, Ready, and Open head the list, and title groups nest inside each", () => {
  const prs = [
    pr(1, "fix(send/ios): Retry", { readyForReview: true }),
    pr(2, "workstream(feat/offline): Queue", { approvedForSafeMerge: true }),
    pr(3, "fix(send): Keep draft", { autoMergeEnabled: true }),
    pr(4, "Untyped title"),
    pr(5, "fix(send/ios): Badge"),
    pr(6, "fix(send/ios): Sound"),
    pr(7, "fix(spam): Filter", { markedMerging: true }),
    pr(8, "fix(send/android): Retry"),
    pr(9, "fix(send/android): Badge"),
  ];
  expect(stateGroupsOf(prs)).toEqual([
    ["merging", []],
    ["merging:title:fix", [3, 7]],
    ["merging:title:workstream/feat/offline", [2]],
    ["ready", []],
    ["ready:title:fix/send/ios", [1]],
    ["open", []],
    ["open:title:fix/send", []],
    ["open:title:fix/send/android", [8, 9]],
    ["open:title:fix/send/ios", [5, 6]],
    ["open:other", [4]],
  ]);
});

test("states layout: Kitchen labels, pins, and failed merges stay in the PR's own state", () => {
  const prs = [
    pr(1, "fix: Burnt", { labels: [{ name: "kitchen: burnt" }] }),
    pr(2, "fix: Cooking", { labels: [{ name: "kitchen: oven" }], readyForReview: true }),
    pr(3, "fix: Failed", { mergeFailed: true, approvedForSafeMerge: true }),
    pr(4, "fix: Pinned", { rank: 0 }),
  ];
  expect(stateGroupsOf(prs)).toEqual([
    ["merging", []], ["merging:title:fix", [3]],
    ["ready", []], ["ready:title:fix", [2]],
    ["open", []], ["open:title:fix", [1, 4]],
  ]);
  // Approval counts only while safe-merge approval is on; an agent's merging mark does not depend on it.
  expect(stateGroupsOf([prs[2]], { safeMergeApproval: false })).toEqual([["open", []], ["open:title:fix", [3]]]);
  expect(stateGroupsOf([{ ...prs[2], markedMerging: true }], { safeMergeApproval: false })).toEqual([["merging", []], ["merging:title:fix", [3]]]);
});

test("states layout: one-child chains merge into a title-syntax header, and lone PRs below the top join their parent", () => {
  const prs = [
    pr(1, "prototype(feat/meetings/live-assistant): Listen"),
    pr(2, "feat(outlook/send): Retry"),
    pr(3, "feat(outlook/send/queue): Drain"),
    pr(4, "feat(outlook/send/queue): Order"),
    pr(5, "feat(gmail): Map"),
    pr(6, "feat(gmail/labels): Sync"),
  ];
  const sections = stateSectionsOf(prs);
  expect(sections.find((group) => group.label === "queue").path).toEqual(["feat", "outlook", "send", "queue"]);
  expect(sections.find((group) => group.label.startsWith("prototype(")).path).toEqual(["prototype", "feat", "meetings", "live-assistant"]);
  expect(sections.map((group) => [group.id, group.label, group.depth, group.total, group.items.filter((item) => item.pr).map((item) => item.pr.number)])).toEqual([
    ["open", "Open", 0, 6, []],
    ["open:title:feat", "feat", 1, 5, []],
    ["open:title:feat/gmail", "gmail", 2, 2, [5, 6]],
    ["open:title:feat/outlook/send", "outlook/send", 2, 3, [2]],
    ["open:title:feat/outlook/send/queue", "queue", 3, 2, [3, 4]],
    ["open:title:prototype/feat/meetings/live-assistant", "prototype(feat/meetings/live-assistant)", 1, 1, [1]],
  ]);
  const queue = sections.find((group) => group.id === "open:title:feat/outlook/send/queue");
  expect(queue.title).toBe("Open · feat(outlook/send/queue)");
  expect(queue.ancestors).toEqual(["open", "open:title:feat", "open:title:feat/outlook/send"]);
});

test("states layout: a stacked child shares its root's group only within one state", () => {
  const prs = [pr(1, "feat(a): base"), pr(2, "fix(b): on top", { baseRef: "branch-1" }), pr(3, "fix(c): ready on top", { baseRef: "branch-1", readyForReview: true })];
  expect(stateGroupsOf(prs)).toEqual([
    ["ready", []], ["ready:title:fix/c", [3]],
    ["open", []], ["open:title:feat/a", [1, 2]],
  ]);
});

test("states layout: a drag reveals an empty destination and its ancestors, which never merge or fold away", () => {
  const prs = [pr(1, "fix(send): Retry"), pr(2, "fix(spam): Filter")];
  const sections = stateSectionsOf(prs, { reveal: (id) => id === "merging:title:fix" || id === "merging:title:fix/send" || id === "open:title:fix/spam" });
  expect(sections.map((group) => [group.id, group.items.filter((item) => item.pr).map((item) => item.pr.number)])).toEqual([
    ["merging", []], ["merging:title:fix", []], ["merging:title:fix/send", []],
    ["open", []], ["open:title:fix", [1]], ["open:title:fix/spam", [2]],
  ]);
});
