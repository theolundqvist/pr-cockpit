import { expect, test } from "bun:test";
import { categoryForPr, normalizePrGrouping, orderQueueUnits, parsePrTitle, planGroupDrop, retitleForCategory } from "./prGrouping.ts";

test("title groups key on the type, then each lowercased scope segment", () => {
  const config = normalizePrGrouping({ mode: "title" });
  expect(categoryForPr("workstream(feat/offline/desktop): Queue sends", config)).toBe("title:workstream/feat/offline/desktop");
  expect(categoryForPr("DRAFT fix( Send / iOS/ )!: Retry", config)).toBe("title:fix/send/ios");
  expect(categoryForPr("feat: No scope", config)).toBe("title:feat");
  expect(categoryForPr("FEAT(settings): Add shortcuts", config)).toBe("other");
  expect(categoryForPr("A fix for settings", config)).toBe("other");
});

test("title contract parses draft prefix, type, scope, and breaking marker", () => {
  expect(parsePrTitle("DRAFT feat( Settings )!: Add shortcuts"))
    .toEqual({ draft: true, type: "feat", scope: "settings", breaking: true, summary: "Add shortcuts" });
  expect(parsePrTitle("fix: Restore selection"))
    .toEqual({ draft: false, type: "fix", scope: null, breaking: false, summary: "Restore selection" });
  // Only the exact uppercase prefix marks a draft; the rest must still match the contract.
  expect(parsePrTitle("Draft feat(x): y")).toMatchObject({ draft: false, type: null, scope: null });
  expect(parsePrTitle("DRAFT Rework everything")).toEqual({ draft: true, type: null, scope: null, breaking: false, summary: "Rework everything" });
  expect(parsePrTitle("feat(x):missing space")).toMatchObject({ type: null, scope: null });
});

test("queue order puts drafts last, keeping incoming order otherwise", () => {
  const rows = [
    { title: "DRAFT feat(a): draft by title" },
    { title: "chore(a): waiting chore" },
    { title: "feat(a): github draft", isDraft: true },
    { title: "Untyped work" },
  ];
  expect(orderQueueUnits(rows).map((row) => row.title)).toEqual([
    "chore(a): waiting chore",
    "Untyped work",
    "DRAFT feat(a): draft by title",
    "feat(a): github draft",
  ]);
});

test("removed manual groups fall back without losing PRs", () => {
  const config = normalizePrGrouping({ mode: "manual" });
  expect(categoryForPr("Anything", config, "billing")).toBe("group:billing");
  expect(categoryForPr("Anything", { ...config, groups: [] }, "billing")).toBe("other");
});

test("retired and malformed modes fall back to title grouping", () => {
  for (const mode of [undefined, "status", "feature", "type", "unexpected"]) expect(normalizePrGrouping({ mode }).mode).toBe("title");
  expect(normalizePrGrouping(null).mode).toBe("title");
  // Stored keyword lists from the retired keyword grouping are dropped.
  expect(normalizePrGrouping({ groups: [null, { id: "one", name: " First ", keywords: "a, b" }, { id: "one", name: "Duplicate" }, { id: "bad/id", name: "Invalid" }] }).groups)
    .toEqual([{ id: "one", name: "First" }]);
});

test("title moves replace only the prefix, and give one to titles without it", () => {
  expect(retitleForCategory("DRAFT feat( Billing )!: Add settings", "title:fix/send/ios")).toBe("DRAFT fix(send/ios)!: Add settings");
  expect(retitleForCategory("workstream(feat/offline): Queue", "title:workstream")).toBe("workstream: Queue");
  expect(retitleForCategory("DRAFT Rework everything", "title:refactor")).toBe("DRAFT refactor: Rework everything");
  // A title already in the group keeps its own spelling.
  expect(retitleForCategory("fix( Send/iOS ): Keep casing", "title:fix/send/ios")).toBe("fix( Send/iOS ): Keep casing");
  // Other is where titles outside the contract land, not a prefix a title can be given.
  expect(retitleForCategory("fix: Anything", "other")).toBeNull();
});

test("every retitled drop lands in the group it was dropped on", () => {
  const config = normalizePrGrouping({ mode: "title" });
  for (const title of ["DRAFT feat( Billing )!: Add settings", "Rework everything", "docs!: Explain"]) {
    for (const target of ["title:fix", "title:workstream/feat/offline", "title:docs/a"]) {
      expect(categoryForPr(retitleForCategory(title, target)!, config)).toBe(target);
    }
  }
});

const base = { title: "fix(send): Retry", mode: "title" as const, approved: false, mergingHeld: false, approvalEnabled: true };

test("entering Merging approves, leaving it revokes, and a different group also retitles", () => {
  expect(planGroupDrop({ ...base, from: "open:title:fix/send", to: "merging" })).toEqual({ approve: true });
  expect(planGroupDrop({ ...base, from: "open:title:fix/send", to: "merging:title:fix/send" })).toEqual({ approve: true });
  expect(planGroupDrop({ ...base, from: "open:title:fix/send", to: "merging:title:feat" })).toEqual({ approve: true, title: "feat: Retry" });
  expect(planGroupDrop({ ...base, from: "merging:title:fix/send", to: "open", approved: true })).toEqual({ approve: false });
  expect(planGroupDrop({ ...base, from: "open:title:fix/send", to: "open:title:fix/send/ios" })).toEqual({ title: "fix(send/ios): Retry" });
});

test("drops never fake a handoff, auto-merge, or a disabled approval", () => {
  expect(planGroupDrop({ ...base, from: "open:title:fix/send", to: "ready:title:fix/send" })).toBeNull();
  expect(planGroupDrop({ ...base, from: "ready:title:fix/send", to: "open:title:fix/send" })).toBeNull();
  expect(planGroupDrop({ ...base, from: "merging:title:fix/send", to: "open:title:fix/send", mergingHeld: true, approved: true })).toBeNull();
  expect(planGroupDrop({ ...base, from: "open:title:fix/send", to: "merging", approvalEnabled: false })).toBeNull();
  expect(planGroupDrop({ ...base, from: "open:title:fix/send", to: "open:other" })).toBeNull();
  expect(planGroupDrop({ ...base, from: "open:title:fix/send", to: "open:title:fix/send" })).toBeNull();
  // Within Ready, a drop still retitles.
  expect(planGroupDrop({ ...base, from: "ready:title:fix/send", to: "ready:title:feat" })).toEqual({ title: "feat: Retry" });
});

test("manual drops reassign the stack's group", () => {
  expect(planGroupDrop({ ...base, mode: "manual", from: "open:other", to: "open:group:billing" })).toEqual({ assignment: "billing" });
  expect(planGroupDrop({ ...base, mode: "manual", from: "open:group:billing", to: "open:other" })).toEqual({ assignment: null });
  expect(planGroupDrop({ ...base, mode: "manual", from: "open:other", to: "open:title:fix" })).toBeNull();
});
