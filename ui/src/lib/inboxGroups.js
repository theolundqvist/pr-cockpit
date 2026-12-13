import { categoryForPr, orderQueueUnits, PR_TYPES, TYPE_TITLES } from "../../../shared/prGrouping.ts";
import { cookingStage, isBurnt } from "../../../shared/cookingStage.js";
import { isApprovedForSafeMerge } from "./prRowActions.js";
import { prKey } from "./prKey.js";
import { sortPrs } from "./prTime.js";
import { classify, GROUP_ORDER, GROUP_TITLES } from "./whoseMove.js";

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

// Walks up to the topmost ancestor still in the list that `within` accepts; that PR's status places the
// whole stack.
export function topUnit(stack, pr, within = () => true) {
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

const FEATURE = "feature:";

// Every scope path and its ancestors, depth-first: comparing segment by segment keeps a subtree
// contiguous, where a plain string sort would put `outlook-x` between `outlook` and `outlook/send`.
function featureCategories(ids) {
  const paths = new Map();
  for (const id of ids) {
    const segments = id.slice(FEATURE.length).split("/");
    for (let end = 1; end <= segments.length; end++) paths.set(segments.slice(0, end).join("/"), segments.slice(0, end));
  }
  const compare = (a, b) => {
    for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
    return a.length - b.length;
  };
  return [...paths.values()].sort(compare).map((segments) => ({
    id: FEATURE + segments.join("/"),
    title: segments.join("/"),
    label: segments.at(-1),
    ancestors: segments.slice(0, -1).map((_, i) => FEATURE + segments.slice(0, i + 1).join("/")),
  }));
}

// The inbox's section for one PR. `options`: `stack` from prStack, `grouping` (normalized pr_grouping),
// `assignments` (manual groups by root key), `viewerLogin`, `cooking` (Kitchen sections active),
// `readyReview` (marked-ready handoffs get their own section), and `safeMergeApproval`.
// A burnt Kitchen order, active Kitchen stage, failed merge, approval, or pin outranks a marked-ready
// handoff, so Marked ready holds only PRs still awaiting a decision. All of these outrank grouping, and
// stacks never pull them under a healthy ancestor. Kitchen labels place only their own PR, so removing
// the order releases it to its remaining state.
// Pins and approvals retain their saved state; approval places only its own PR, never the stack beneath it.
export function inboxGroupId(pr, options) {
  if (options.grouping.mode === "states") return stateGroupId(pr, options);
  if (options.cooking && isBurnt(pr)) return "burnt";
  if (options.cooking && cookingStage(pr)) return "cooking";
  if (pr.mergeFailed === true) return "merge-failed";
  if (isApprovedForSafeMerge(pr, options.safeMergeApproval)) return "approved";
  if (pr.rank != null) return "pinned";
  if (options.readyReview && pr.readyForReview === true) return "ready-review";
  const root = topUnit(options.stack, pr);
  return options.grouping.mode === "status" ? classify(root, options.viewerLogin).group
    : categoryForPr(root.title, options.grouping, options.assignments[prKey(root)]);
}

// The inbox's ordered sections, each `{ id, title, label, depth, ancestors, total, units, unrankedCount, items }`
// with `items` holding `{ pr, stacked }` rows and a `{ divider: true }` before pinned roots. Feature scopes
// nest on `/`: `feat(outlook/send)` sits in an `outlook/send` section listed directly after its ancestors,
// whose `label` is the last segment, `ancestors` the enclosing section ids outermost first, and `total`
// counts its rows plus every descendant's. An ancestor without rows of its own still heads its subtree.
// Beyond inboxGroupId's options: `listOrder` re-sorts unpinned roots by time, and `reveal(id)` also shows
// an empty section.
export function inboxGroups(prs, options) {
  if (options.grouping.mode === "states") return stateGroups(prs, options);
  const { stack, grouping, viewerLogin, listOrder, reveal = () => false } = options;
  const burnt = [];
  const ready = [];
  const failed = [];
  const approved = [];
  const pinned = [];
  const buckets = new Map();
  for (const pr of prs) {
    const id = inboxGroupId(pr, options);
    if (id === "burnt") burnt.push(pr);
    else if (id === "ready-review") ready.push(pr);
    else if (id === "merge-failed") failed.push(pr);
    else if (id === "approved") approved.push(pr);
    else if (id === "pinned") pinned.push(pr);
    else {
      if (!buckets.has(id)) buckets.set(id, []);
      buckets.get(id).push(pr);
    }
  }
  const mode = grouping.mode;
  const categories = mode === "status" ? GROUP_ORDER.map((id) => ({ id, title: GROUP_TITLES[id] }))
    : [...(mode === "type" ? PR_TYPES.map((type) => ({ id: `type:${type}`, title: TYPE_TITLES[type] }))
      : mode === "feature" ? featureCategories([...buckets.keys()].filter((id) => id.startsWith(FEATURE)))
      : grouping.groups.map((group) => ({ id: `group:${group.id}`, title: group.name }))),
      { id: "other", title: mode === "manual" ? "Ungrouped" : "Other" }];
  if (options.cooking) categories.push({ id: "cooking", title: "Cooking" });
  // A stack sorts by its root row; feature groups also order by status, then type. A timestamp order
  // re-sorts only unpinned roots inside each section, with queue order breaking ties.
  const statusRank = mode === "feature" ? (pr) => GROUP_ORDER.indexOf(classify(pr, viewerLogin).group) : undefined;
  const sortUnits = (units) => sortPrs(orderQueueUnits(units, statusRank), listOrder);
  const shown = (id, rows) => rows.length > 0 || reveal(id);
  const visible = new Set();
  for (const { id, ancestors = [] } of categories) {
    if (shown(id, buckets.get(id) ?? [])) for (const shownId of [...ancestors, id]) visible.add(shownId);
  }
  const statusGroups = categories.filter(({ id }) => visible.has(id)).map(({ id, title, label = title, ancestors = [] }) => {
    const rows = buckets.get(id) ?? [];
    // Kitchen stages sort independently of review categories; hide/show never changes saved ranks.
    const { units, unrankedCount, items } = id === "cooking"
      ? { units: [], unrankedCount: 0, items: [...sortUnits(rows)].sort((a, b) => cookingStage(a).rank - cookingStage(b).rank).map((pr) => ({ pr })) }
      : orderGroup(stack, rows, sortUnits);
    return { id, title, label, depth: ancestors.length, ancestors, total: rows.length, units, unrankedCount, items };
  });
  const byId = new Map(statusGroups.map((group) => [group.id, group]));
  for (const group of statusGroups) {
    const own = buckets.get(group.id)?.length ?? 0;
    for (const id of group.ancestors) byId.get(id).total += own;
  }
  const section = (id, title, rows, sort) => ({ id, title, label: title, depth: 0, ancestors: [], total: rows.length, ...orderGroup(stack, rows, sort) });
  const leading = [];
  if (burnt.length) leading.push(section("burnt", "Burnt", burnt, sortUnits));
  if (ready.length) {
    // A handoff has no saved order of its own: pins keep their rank but draw no divider here.
    leading.push({ id: "ready-review", title: "Marked ready", label: "Marked ready", depth: 0, ancestors: [], total: ready.length, units: [], unrankedCount: 0, items: [...sortUnits(ready)].map((pr) => ({ pr })) });
  }
  if (failed.length) leading.push(section("merge-failed", "FAILED TO MERGE", failed, sortUnits));
  if (shown("approved", approved)) leading.push(section("approved", "Approved for safe merge", approved, sortUnits));
  if (shown("pinned", pinned)) leading.push(section("pinned", "Pinned", pinned));
  return [...leading, ...statusGroups];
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
    path: segments,
    title: segments.length > 1 ? `${segments[0]}(${segments.slice(1).join("/")})` : segments[0],
    label: segments.at(-1),
    parents: segments.slice(0, -1).map((_, i) => TITLE + segments.slice(0, i + 1).join("/")),
  }));
}

// The opt-in states layout (`grouping.mode === "states"`). The PR whose title places `pr` is its
// topmost ancestor in the same state, so a stack shares one group but never pulls a child into a state
// its own PR is not in.
function stateRoot(pr, options) {
  const state = prState(pr, options);
  return topUnit(options.stack, pr, (parent) => prState(parent, options) === state);
}

// A PR's states-layout section: its state, then `:` and its title category.
function stateGroupId(pr, options) {
  const root = stateRoot(pr, options);
  return `${prState(pr, options)}:${categoryForPr(root.title, options.grouping)}`;
}

// The states layout's sections, shaped like inboxGroups'. Merging, Ready, and Open head the list in that
// order at depth 0; under each, title groups nest by type and then each scope segment, with Other last.
// Burnt, Cooking, failed merges, and pins show on the row instead of splitting the list. To spend as few
// rows as possible while staying grouped, a group whose only content is one subgroup merges with it into
// one header (`prototype(feat/meetings/live-assistant)` at the top, `send/ios` below a type), and then a
// nested group holding a single PR and nothing else hands the PR to its parent group, whose rows' own
// titles still name the scope. `label` is the header text, and a revealed empty section is never folded
// or merged away so a drag can land on it.
function stateGroups(prs, options) {
  const { stack, listOrder, reveal = () => false } = options;
  const buckets = new Map();
  for (const pr of prs) {
    const id = stateGroupId(pr, options);
    if (!buckets.has(id)) buckets.set(id, []);
    buckets.get(id).push(pr);
  }
  // Every state offers the same groups, so a drag can reveal its destination in another state.
  const categories = [
    ...titleCategories(new Set([...buckets.keys()].map((id) => id.slice(id.indexOf(":") + 1)).filter((category) => category.startsWith(TITLE)))),
    { category: "other", title: "Other", label: "Other", path: ["Other"], parents: [] },
  ];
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
    sections.push({ id: node.id, title: node.title, label, path: node.path, depth: ancestors.length, ancestors, total: total(node), ...orderGroup(stack, node.rows, sortUnits) });
    for (const child of node.children) emit(child, [...ancestors, node.id]);
  };
  for (const [state, stateTitle] of STATES) {
    const root = { id: state, title: stateTitle, segments: [stateTitle], rows: [], children: [], revealed: reveal(state) };
    const nodes = new Map();
    for (const { category, title, label, path, parents } of categories) {
      const id = `${state}:${category}`;
      const node = { id, title: `${stateTitle} · ${title}`, path, segments: [label], rows: [...(buckets.get(id) ?? [])], children: [], revealed: reveal(id) };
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
