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

// The inbox's top level. Merging holds PRs Theo approved: an agent's merging mark, safe-merge approval, or
// GitHub auto-merge. Ready holds the marked-ready handoffs (`readyReview`), and Open everything else;
// Kitchen, CI, pins, and failed merges show on the row and never move a PR between states.
export function prState(pr, options) {
  if (pr.markedMerging === true || isApprovedForSafeMerge(pr, options.safeMergeApproval) || pr.autoMergeEnabled === true) return "merging";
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
// Ready, and Open head the list in that order at depth 0; under each, title groups nest by type and then
// each scope segment, or manual groups follow the configured order, with Other last. To spend as few
// rows as possible while staying grouped, a group whose only content is one subgroup merges with it into
// one header (`prototype(feat/meetings/live-assistant)` at the top, `send/ios` below a type), and then a
// nested group holding a single PR and nothing else hands the PR to its parent group, whose rows' own
// titles still name the scope. `label` is the header text, `ancestors` the enclosing section ids outermost first, and `total`
// counts a section's rows plus every descendant's. Beyond inboxGroupId's options: `listOrder` re-sorts
// unpinned roots by time, and `reveal(id)` also shows an empty section, which is never folded or merged
// away so a drag can land on it.
export function inboxGroups(prs, options) {
  const { stack, grouping, listOrder, reveal = () => false } = options;
  const buckets = new Map();
  for (const pr of prs) {
    const id = inboxGroupId(pr, options);
    if (!buckets.has(id)) buckets.set(id, []);
    buckets.get(id).push(pr);
  }
  // Every state offers the same groups, so a drag can reveal its destination in another state.
  const other = grouping.mode === "manual" ? "Ungrouped" : "Other";
  const categories = [...(grouping.mode === "manual"
    ? grouping.groups.map((group) => ({ category: `group:${group.id}`, title: group.name, label: group.name, parents: [] }))
    : titleCategories(new Set([...buckets.keys()].map((id) => id.slice(id.indexOf(":") + 1)).filter((category) => category.startsWith(TITLE))))),
    { category: "other", title: other, label: other, parents: [] }];
  const sortUnits = (units) => sortPrs(orderQueueUnits(units), listOrder);
  const prune = (node) => {
    node.children = node.children.filter(prune);
    return node.rows.length > 0 || node.children.length > 0 || node.revealed;
  };
  // Runs after compress, so a lone PR's chain is already one group: below the top it joins its parent,
  // and at the top it keeps its full-path header.
  const fold = (node, nested) => {
    for (const child of node.children) fold(child, true);
    if (!nested) return;
    node.children = node.children.filter((child) => {
      if (child.children.length > 0 || child.rows.length !== 1 || child.revealed) return true;
      node.rows.push(child.rows[0]);
      return false;
    });
  };
  const compress = (node) => {
    node.children = node.children.map((child) => {
      while (child.rows.length === 0 && child.children.length === 1 && !child.revealed) {
        const [only] = child.children;
        only.segments = [...child.segments, ...only.segments];
        child = only;
      }
      compress(child);
      return child;
    });
  };
  const total = (node) => node.rows.length + node.children.reduce((sum, child) => sum + total(child), 0);
  const sections = [];
  const emit = (node, ancestors) => {
    const { segments } = node;
    const label = segments.length === 1 ? segments[0]
      : ancestors.length === 1 ? `${segments[0]}(${segments.slice(1).join("/")})`
      : segments.join("/");
    sections.push({ id: node.id, title: node.title, label, depth: ancestors.length, ancestors, total: total(node), ...orderGroup(stack, node.rows, sortUnits) });
    for (const child of node.children) emit(child, [...ancestors, node.id]);
  };
  for (const [state, stateTitle] of STATES) {
    const root = { id: state, title: stateTitle, segments: [stateTitle], rows: [], children: [], revealed: reveal(state) };
    const nodes = new Map();
    for (const { category, title, label, parents } of categories) {
      const id = `${state}:${category}`;
      const node = { id, title: `${stateTitle} · ${title}`, segments: [label], rows: [...(buckets.get(id) ?? [])], children: [], revealed: reveal(id) };
      nodes.set(category, node);
      (parents.length ? nodes.get(parents.at(-1)) : root).children.push(node);
    }
    if (!prune(root)) continue;
    compress(root);
    fold(root, false);
    emit(root, []);
  }
  return sections;
}
