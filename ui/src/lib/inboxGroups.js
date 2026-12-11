import { categoryForPr, orderQueueUnits } from "../../../shared/prGrouping.ts";
import { isApprovedForSafeMerge } from "./prRowActions.js";
import { prKey } from "./prKey.js";
import { sortPrs } from "./prTime.js";

const TRUNK_MIN_BASE_COUNT = 3;

// Maps each PR to the listed PR whose head is its base. A branch that's the base of many open PRs is trunk,
// even if a release PR's head equals it.
export function prStack(prs) {
  const counts = new Map();
  for (const pr of prs) {
    const key = `${pr.repo}:${pr.baseRef}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const trunk = new Set([...counts].filter(([, n]) => n >= TRUNK_MIN_BASE_COUNT).map(([key]) => key));
  const byHead = new Map(prs.map((pr) => [`${pr.repo}:${pr.headRef}`, pr]));
  const info = new Map();
  for (const pr of prs) {
    const base = `${pr.repo}:${pr.baseRef}`;
    info.set(prKey(pr), { parent: trunk.has(base) ? null : (byHead.get(base) ?? null) });
  }
  return info;
}

// Walks up to the topmost ancestor still in the list that `within` accepts; that PR places the whole stack.
function topUnit(stack, pr, within) {
  let cur = pr;
  const visited = new Set();
  for (;;) {
    visited.add(prKey(cur));
    const parent = stack.get(prKey(cur))?.parent;
    if (!parent || visited.has(prKey(parent)) || !within(parent)) return cur;
    cur = parent;
  }
}

function orderGroup(stack, rows, sortUnits = (units) => units) {
  const inGroup = new Set(rows.map(prKey));
  const childrenOf = new Map();
  const topUnits = [];
  for (const pr of rows) {
    const parent = stack.get(prKey(pr)).parent;
    if (parent && inGroup.has(prKey(parent))) {
      (childrenOf.get(prKey(parent)) ?? childrenOf.set(prKey(parent), []).get(prKey(parent))).push(pr);
    } else {
      topUnits.push(pr);
    }
  }
  // A row indents only beneath its parent; one whose parent sits in another section is a root here.
  const subtree = (pr, stacked = false) => {
    const out = [{ pr, stacked }];
    for (const child of childrenOf.get(prKey(pr)) ?? []) out.push(...subtree(child, true));
    return out;
  };
  const unranked = sortUnits(topUnits.filter((pr) => pr.rank == null));
  const ranked = topUnits.filter((pr) => pr.rank != null).sort((a, b) => a.rank - b.rank);
  const items = [];
  for (const pr of unranked) items.push(...subtree(pr));
  if (ranked.length > 0) items.push({ divider: true });
  for (const pr of ranked) items.push(...subtree(pr));
  return { units: [...unranked, ...ranked], unrankedCount: unranked.length, items };
}

const STATES = [["merging", "Merging"], ["ready", "Ready"], ["open", "Open"]];
const TITLE = "title:";

// The inbox's top level. Merging holds PRs approved for safe merge or with GitHub auto-merge on, Ready
// the marked-ready handoffs (`readyReview`), and Open everything else; Kitchen, CI, pins, and failed
// merges show on the row and never move a PR between states.
export function prState(pr, options) {
  if (isApprovedForSafeMerge(pr, options.safeMergeApproval) || pr.autoMergeEnabled === true) return "merging";
  if (options.readyReview && pr.readyForReview === true) return "ready";
  return "open";
}

// Every title path and its ancestors, depth-first: comparing segment by segment keeps a subtree
// contiguous, where a plain string sort would put `fix/send-x` between `fix/send` and `fix/send/ios`.
function titleCategories(categories) {
  const paths = new Map();
  for (const category of categories) {
    const segments = category.slice(TITLE.length).split("/");
    for (let end = 1; end <= segments.length; end++) paths.set(segments.slice(0, end).join("/"), segments.slice(0, end));
  }
  const compare = (a, b) => {
    for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
    return a.length - b.length;
  };
  return [...paths.values()].sort(compare).map((segments) => ({
    category: TITLE + segments.join("/"),
    title: segments.length > 1 ? `${segments[0]}(${segments.slice(1).join("/")})` : segments[0],
    label: segments.at(-1),
    parents: segments.slice(0, -1).map((_, i) => TITLE + segments.slice(0, i + 1).join("/")),
  }));
}

// The PR whose title and manual assignment place `pr`: its topmost ancestor in the same state, so a
// stack shares one group but never pulls a child into a state its own PR is not in. `options`: `stack`
// from prStack, `readyReview`, and `safeMergeApproval`.
export function groupRoot(pr, options) {
  const state = prState(pr, options);
  return topUnit(options.stack, pr, (parent) => prState(parent, options) === state);
}

// The inbox's section for one PR: its state, then `:` and its grouping category. Beyond groupRoot's
// options: `grouping` (normalized pr_grouping) and `assignments` (manual groups by root key).
export function inboxGroupId(pr, options) {
  const root = groupRoot(pr, options);
  return `${prState(pr, options)}:${categoryForPr(root.title, options.grouping, options.assignments[prKey(root)])}`;
}

// The inbox's ordered sections, each `{ id, title, label, depth, ancestors, total, units, unrankedCount, items }`
// with `items` holding `{ pr, stacked }` rows and a `{ divider: true }` before pinned roots. Merging,
// Ready, and Open head the list in that order; under each, title groups nest by type and then each scope
// segment (`fix(send/ios)` sits in `fix` › `send` › `ios`), or manual groups follow the configured order,
// with Other last. `label` is the last segment, `ancestors` the enclosing section ids outermost first,
// and `total` counts a section's rows plus every descendant's; an ancestor without rows of its own still
// heads its subtree. Beyond inboxGroupId's options: `listOrder` re-sorts unpinned roots by time, and
// `reveal(id)` also shows an empty section.
export function inboxGroups(prs, options) {
  const { stack, grouping, listOrder, reveal = () => false } = options;
  const buckets = new Map();
  for (const pr of prs) {
    const id = inboxGroupId(pr, options);
    if (!buckets.has(id)) buckets.set(id, []);
    buckets.get(id).push(pr);
  }
  // Every state offers the same groups, so a drag can reveal its destination in another state.
  const categories = [...(grouping.mode === "manual"
    ? grouping.groups.map((group) => ({ category: `group:${group.id}`, title: group.name, label: group.name, parents: [] }))
    : titleCategories(new Set([...buckets.keys()].map((id) => id.slice(id.indexOf(":") + 1)).filter((category) => category.startsWith(TITLE))))),
    { category: "other", title: grouping.mode === "manual" ? "Ungrouped" : "Other", label: grouping.mode === "manual" ? "Ungrouped" : "Other", parents: [] }];
  const sortUnits = (units) => sortPrs(orderQueueUnits(units), listOrder);
  const sections = [];
  for (const [state, stateTitle] of STATES) {
    const nested = categories.map(({ category, title, label, parents }) => ({
      id: `${state}:${category}`, title: `${stateTitle} · ${title}`, label, ancestors: [state, ...parents.map((parent) => `${state}:${parent}`)],
    }));
    const visible = new Set();
    for (const { id, ancestors } of nested) if (buckets.has(id) || reveal(id)) for (const shownId of [...ancestors, id]) visible.add(shownId);
    if (reveal(state)) visible.add(state);
    for (const { id, title, label = title, ancestors = [] } of [{ id: state, title: stateTitle }, ...nested]) {
      if (!visible.has(id)) continue;
      const rows = buckets.get(id) ?? [];
      sections.push({ id, title, label, depth: ancestors.length, ancestors, total: rows.length, ...orderGroup(stack, rows, sortUnits) });
    }
  }
  const byId = new Map(sections.map((section) => [section.id, section]));
  for (const section of sections) {
    const own = buckets.get(section.id)?.length ?? 0;
    for (const id of section.ancestors) byId.get(id).total += own;
  }
  return sections;
}
