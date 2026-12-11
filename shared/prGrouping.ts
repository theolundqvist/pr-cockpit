export type GroupingMode = "title" | "manual";
export type PrGrouping = { mode: GroupingMode; groups: { id: string; name: string }[] };

// Retired modes (status, feature, type) fold into title nesting, which covers both the type and the scope.
export function normalizePrGrouping(value: unknown): PrGrouping {
  const raw = value as Partial<PrGrouping> | null;
  const mode = raw?.mode === "manual" ? "manual" : "title";
  const seen = new Set<string>();
  const groups = Array.isArray(raw?.groups) ? raw.groups.slice(0, 50).flatMap((group) => {
    if (!group || typeof group.id !== "string" || !/^[a-zA-Z0-9-]{1,80}$/.test(group.id)
      || seen.has(group.id) || typeof group.name !== "string" || !group.name.trim()) return [];
    seen.add(group.id);
    return [{ id: group.id, name: group.name.trim().slice(0, 80) }];
  }) : [
    { id: "settings", name: "Settings" },
    { id: "billing", name: "Billing" },
    { id: "inbox", name: "Inbox" },
  ];
  return { mode, groups };
}

// The PR title contract shared with title linting: `DRAFT ` marks work that is not ready for review yet.
const TITLE_RE = /^(DRAFT )?(?<type>[a-z]+)(\((?<scope>[^)]+)\))?(?<breaking>!)?: (?<summary>.+)$/;
export const DRAFT_PREFIX = "DRAFT ";

export type PrTitle = { draft: boolean; type: string | null; scope: string | null; breaking: boolean; summary: string };

// Scopes nest on `/` (`feat(outlook/send)`); segments are trimmed and empty ones dropped, so
// `outlook / send` and `outlook//send` name the same group.
export function parsePrTitle(title: string): PrTitle {
  const draft = title.startsWith(DRAFT_PREFIX);
  const groups = TITLE_RE.exec(title)?.groups;
  if (!groups) return { draft, type: null, scope: null, breaking: false, summary: draft ? title.slice(DRAFT_PREFIX.length) : title };
  const scope = groups.scope?.toLowerCase().split("/").map((segment) => segment.trim()).filter(Boolean).join("/") || null;
  return { draft, type: groups.type!, scope, breaking: groups.breaking === "!", summary: groups.summary! };
}

export function isDraftPr(pr: { title: string; isDraft?: boolean }): boolean {
  return pr.isDraft === true || pr.title.startsWith(DRAFT_PREFIX);
}

const TYPE_ORDER = ["feat", "fix", "perf", "refactor", "test", "ci", "build", "docs", "chore"];

export function typeRank(type: string | null): number {
  const index = TYPE_ORDER.indexOf(type ?? "");
  return index < 0 ? TYPE_ORDER.length : index;
}

// Drafts sink to the bottom; the sort is stable, so every other row keeps its incoming order.
export function orderQueueUnits<T extends { title: string; isDraft?: boolean }>(units: T[]): T[] {
  return units
    .map((unit) => ({ unit, draft: isDraftPr(unit) ? 1 : 0 }))
    .sort((a, b) => a.draft - b.draft)
    .map(({ unit }) => unit);
}

// Title groups key on the type, then each lowercased `/` segment of the scope: `fix(send/ios)` is
// `title:fix/send/ios`. Titles outside the contract fall into "other".
export function categoryForPr(title: string, config: PrGrouping, assignment?: string): string {
  if (config.mode === "manual") return config.groups.some((group) => group.id === assignment) ? `group:${assignment}` : "other";
  const parsed = parsePrTitle(title);
  if (!parsed.type) return "other";
  return `title:${parsed.scope ? `${parsed.type}/${parsed.scope}` : parsed.type}`;
}

// Rewrites only the prefix that places the title in `category`, keeping the draft marker, `!`, and the
// summary, and returns the title untouched when it already belongs there. A title without a prefix
// keeps its whole text as the summary. Returns null when no title can join that group.
export function retitleForCategory(title: string, category: string): string | null {
  if (!category.startsWith("title:")) return null;
  const [type, ...scope] = category.slice("title:".length).split("/");
  if (!type) return null;
  if (categoryForPr(title, { mode: "title", groups: [] }) === category) return title;
  const parsed = parsePrTitle(title);
  return `${parsed.draft ? DRAFT_PREFIX : ""}${type}${scope.length ? `(${scope.join("/")})` : ""}${parsed.breaking ? "!" : ""}: ${parsed.summary}`;
}

export type GroupDropPlan = { approve?: boolean; title?: string; assignment?: string | null };

// Inbox section ids are a state (`merging`, `ready`, `open`), optionally followed by `:` and the
// grouping category within it.
function splitSectionId(id: string): { state: string; category: string | null } {
  const at = id.indexOf(":");
  return at < 0 ? { state: id, category: null } : { state: id.slice(0, at), category: id.slice(at + 1) };
}

// A drop between inbox sections changes only what the destination stands for: entering Merging grants
// safe-merge approval and leaving it revokes one, while a different group retitles the PR or reassigns
// it. Marked ready and the merging mark are an agent's, and auto-merge lives on GitHub, so a drag never
// enters Ready or leaves a Merging they hold (`mergingHeld`).
export function planGroupDrop(input: {
  from: string;
  to: string;
  title: string;
  mode: GroupingMode;
  approved: boolean;
  mergingHeld: boolean;
  approvalEnabled: boolean;
}): GroupDropPlan | null {
  if (input.from === input.to) return null;
  const from = splitSectionId(input.from);
  const to = splitSectionId(input.to);
  const plan: GroupDropPlan = {};
  if (from.state !== to.state) {
    if (from.state === "ready" || to.state === "ready") return null;
    if (to.state === "merging") {
      if (!input.approvalEnabled || input.approved) return null;
      plan.approve = true;
    } else {
      if (!input.approved || input.mergingHeld) return null;
      plan.approve = false;
    }
  }
  if (to.category !== null && to.category !== from.category) {
    if (input.mode === "manual") {
      if (to.category !== "other" && !to.category.startsWith("group:")) return null;
      plan.assignment = to.category === "other" ? null : to.category.slice("group:".length);
    } else {
      const title = retitleForCategory(input.title, to.category);
      if (title === null) return null;
      if (title !== input.title) plan.title = title;
    }
  }
  return Object.keys(plan).length ? plan : null;
}
