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

const sectionsOf = (prs, options = {}) => inboxGroups(prs, {
  stack: prStack(prs),
  grouping: normalizePrGrouping({ mode: "title" }),
  assignments: {},
  readyReview: true,
  safeMergeApproval: true,
  listOrder: "queue",
  ...options,
});
const groupsOf = (prs, options) => sectionsOf(prs, options)
  .map((group) => [group.id, group.items.filter((item) => item.pr).map((item) => item.pr.number)]);

test("Merging, Ready, and Open head the list, and title groups nest inside each", () => {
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
  expect(groupsOf(prs)).toEqual([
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

test("Kitchen labels, pins, and failed merges stay in the PR's own state", () => {
  const prs = [
    pr(1, "fix: Burnt", { labels: [{ name: "kitchen: burnt" }] }),
    pr(2, "fix: Cooking", { labels: [{ name: "kitchen: oven" }], readyForReview: true }),
    pr(3, "fix: Failed", { mergeFailed: true, approvedForSafeMerge: true }),
    pr(4, "fix: Pinned", { rank: 0 }),
  ];
  expect(groupsOf(prs)).toEqual([
    ["merging", []], ["merging:title:fix", [3]],
    ["ready", []], ["ready:title:fix", [2]],
    ["open", []], ["open:title:fix", [1, 4]],
  ]);
  // Approval counts only while safe-merge approval is on; an agent's merging mark does not depend on it.
  expect(groupsOf([prs[2]], { safeMergeApproval: false })).toEqual([["open", []], ["open:title:fix", [3]]]);
  expect(groupsOf([{ ...prs[2], markedMerging: true }], { safeMergeApproval: false })).toEqual([["merging", []], ["merging:title:fix", [3]]]);
});

test("one-child chains merge into a title-syntax header, and lone PRs below the top join their parent", () => {
  const prs = [
    pr(1, "prototype(feat/meetings/live-assistant): Listen"),
    pr(2, "feat(outlook/send): Retry"),
    pr(3, "feat(outlook/send/queue): Drain"),
    pr(4, "feat(outlook/send/queue): Order"),
    pr(5, "feat(gmail): Map"),
    pr(6, "feat(gmail/labels): Sync"),
  ];
  const sections = sectionsOf(prs);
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

test("a stacked child shares its root's group only within one state", () => {
  const prs = [pr(1, "feat(a): base"), pr(2, "fix(b): on top", { baseRef: "branch-1" }), pr(3, "fix(c): ready on top", { baseRef: "branch-1", readyForReview: true })];
  expect(groupsOf(prs)).toEqual([
    ["ready", []], ["ready:title:fix/c", [3]],
    ["open", []], ["open:title:feat/a", [1, 2]],
  ]);
});

test("manual groups sit under each state in their configured order", () => {
  const prs = [pr(1, "fix: one"), pr(2, "fix: two", { readyForReview: true }), pr(3, "fix: three")];
  const grouping = normalizePrGrouping({ mode: "manual", groups: [{ id: "a", name: "Alpha" }, { id: "b", name: "Beta" }] });
  expect(groupsOf(prs, { grouping, assignments: { "owner/repo#1": "b", "owner/repo#2": "a" } })).toEqual([
    ["ready", []], ["ready:group:a", [2]],
    ["open", []], ["open:group:b", [1]], ["open:other", [3]],
  ]);
});

test("a drag reveals an empty destination and its ancestors, which never merge or fold away", () => {
  const prs = [pr(1, "fix(send): Retry"), pr(2, "fix(spam): Filter")];
  const sections = sectionsOf(prs, { reveal: (id) => id === "merging:title:fix" || id === "merging:title:fix/send" || id === "open:title:fix/spam" });
  expect(sections.map((group) => [group.id, group.items.filter((item) => item.pr).map((item) => item.pr.number)])).toEqual([
    ["merging", []], ["merging:title:fix", []], ["merging:title:fix/send", []],
    ["open", []], ["open:title:fix", [1]], ["open:title:fix/spam", [2]],
  ]);
});
