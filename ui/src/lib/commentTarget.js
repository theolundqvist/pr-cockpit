import { isGitLab, reviewRef, validRepo } from "../../../shared/repository.ts";
// GitHub names one comment on a pull request page by its URL fragment. The PR route carries the same
// token as `?comment=`, so permalinks, prcockpit:// deep links, and in-app links share one grammar.
const TARGET_RE = /^(discussion_r|issuecomment-|pullrequestreview-)([1-9][0-9]*)$/;
const KINDS = { "discussion_r": "review-comment", "issuecomment-": "issue-comment", "pullrequestreview-": "review" };
// A GitHub pull request page, also pasted without its scheme or behind prcockpit://.
const GITHUB_PR_RE = /^(?:prcockpit:(?:\/\/)?)?(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)(?:\/([A-Za-z]*)[^?#]*)?(?:\?[^#]*)?(?:#(.*))?$/i;
const COCKPIT_PR_RE = /^prcockpit:\/\/pr\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_./-]+)\/([1-9][0-9]*)(?:\?comment=([^&#]+))?$/i;
const PAGE_TABS = { files: "files", changes: "files", checks: "actions" };

/** @returns {{ kind: "review-comment" | "issue-comment" | "review", id: number, token: string } | null} */
export function parseCommentTarget(token) {
  const match = typeof token === "string" ? token.match(TARGET_RE) : null;
  return match ? { kind: KINDS[match[1]], id: Number(match[2]), token } : null;
}

// The Actions route's query is its own run selector, so a comment target opens on Conversation.
export function prHash(repo, number, target = null, tab = null) {
  const page = tab && !(target && tab === "actions") ? `/${tab}` : "";
  return `#/pr/${repo}/${number}${page}${target ? `?comment=${target.token}` : ""}`;
}

// The PR a pasted GitHub or prcockpit:// link names. `page` is GitHub's subpage (files, commits, checks);
// `tab` is the Cockpit tab it maps to, and a comment fragment (Files names one `#r<id>`) is the target.
export function parsePrLink(text) {
  const link = typeof text === "string" ? text.trim() : "";
  const gitlab = reviewRef(link);
  if (gitlab && isGitLab(gitlab.repo)) {
    const page = link.match(/\/-\/merge_requests\/\d+\/(diffs|pipelines)\b/)?.[1] ?? "";
    return { ...gitlab, page, tab: page === "diffs" ? "files" : page === "pipelines" ? "actions" : null, target: null };
  }
  const cockpit = link.match(COCKPIT_PR_RE);
  if (cockpit) {
    const [, owner, repo, number, token] = cockpit;
    if (!validRepo(`${owner}/${repo}`)) return null;
    return { repo: `${owner}/${repo}`, number: Number(number), page: "", tab: null, target: parseCommentTarget(token) };
  }
  const match = link.match(GITHUB_PR_RE);
  if (!match) return null;
  const [, owner, repo, number, page = "", fragment = ""] = match;
  const subpage = page.toLowerCase();
  return {
    repo: `${owner}/${repo}`,
    number: Number(number),
    page: subpage,
    tab: PAGE_TABS[subpage] ?? null,
    target: parseCommentTarget(fragment.replace(/^r(?=\d)/, "discussion_r")),
  };
}

export function prLinkRoute(link) {
  return prHash(link.repo, link.number, link.target, link.tab);
}

// In-app route for a github.com pull request link in rendered Markdown, keeping a comment fragment as
// its target. Other subpages, and a Files link without a comment, stay GitHub links.
export function prLinkHash(href) {
  const link = /^https?:\/\//i.test(href) ? parsePrLink(href) : null;
  if (!link || (link.page && !(link.tab === "files" && link.target))) return null;
  return prHash(link.repo, link.number, link.target);
}

// The review thread holding a review comment, or the issue comment or review a target names, in a
// loaded detail. Null when the detail does not carry it: deleted, not yet fetched, or still pending.
export function locateCommentTarget(detail, threads, target) {
  if (target.kind === "review-comment") {
    const thread = threads.find((item) => item.comments.nodes.some((comment) => comment.databaseId === target.id));
    return thread ? { thread } : null;
  }
  const nodes = target.kind === "issue-comment" ? detail.comments.nodes : detail.reviews.nodes;
  const node = nodes.find((item) => item.databaseId === target.id);
  return node ? { node } : null;
}

// Files shows a thread inline only on a current right-side line; the loaded diff has the final say.
export function threadOpensInFiles(thread) {
  return !thread.isOutdated && thread.line !== null && thread.diffSide === "RIGHT";
}

export function commentTargetSelector(target) {
  const attribute = { "review-comment": "data-comment-id", "issue-comment": "data-issue-comment-id", review: "data-review-id" }[target.kind];
  return `[${attribute}="${target.id}"]`;
}

// Mark GitHub pull request URLs intentionally opened on GitHub from Cockpit so the browser
// extension lets them stay on GitHub instead of redirecting back into the app.
export function externalGithubPrUrl(rawUrl) {
  if (typeof rawUrl !== "string") return rawUrl;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return rawUrl;
  }
  const host = parsed.hostname.toLowerCase();
  if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || (host !== "github.com" && host !== "www.github.com")) {
    return rawUrl;
  }
  if (!/^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9][0-9]*(?:\/|$)/.test(parsed.pathname)) {
    return rawUrl;
  }
  if (!parsed.searchParams.has("prcockpit")) {
    parsed.searchParams.set("prcockpit", "web");
  }
  return parsed.toString();
}
