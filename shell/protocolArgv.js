const PR_REF_PART_RE = /^[A-Za-z0-9_.-]+$/;
const PR_NUMBER_RE = /^[1-9][0-9]*$/;
// The renderer's comment-link grammar (ui/src/lib/commentTarget.js): `?comment=` names one comment.
const COMMENT_QUERY_RE = /^\?comment=(?:discussion_r|issuecomment-|pullrequestreview-)[1-9][0-9]*$/;
const COMMENT_TOKEN_RE = /^(?:discussion_r|issuecomment-|pullrequestreview-)[1-9][0-9]*$/;
// A GitHub pull request URL behind the scheme, with or without its own https://. The subpage picks the
// tab, a comment fragment becomes the target (Files names review comments `#r<id>`), and the rest is dropped.
const GITHUB_PR_RE = /^prcockpit:(?:\/\/)?(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)(?:\/([A-Za-z]*)[^?#]*)?(?:\?[^#]*)?(?:#(.*))?$/i;
const GITHUB_PAGE_TABS = { files: "files", changes: "files", checks: "actions" };

function githubPrAction(url) {
  const match = url.match(GITHUB_PR_RE);
  if (!match) return null;
  const [, owner, repo, number, page = "", fragment = ""] = match;
  const tab = GITHUB_PAGE_TABS[page.toLowerCase()] ?? null;
  const token = fragment.replace(/^r(?=[1-9])/, "discussion_r");
  return { type: "open-pr", owner, repo, number, comment: COMMENT_TOKEN_RE.test(token) ? token : null, tab };
}

function protocolAction(url) {
  if (typeof url !== "string") return null;
  const github = githubPrAction(url);
  if (github) return github;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== "prcockpit:"
    || parsed.username
    || parsed.password
    || parsed.port
    || parsed.hash
  ) {
    return null;
  }
  if (parsed.hostname === "main") return parsed.pathname === "" && !parsed.search ? { type: "focus-main" } : null;
  if (parsed.hostname !== "pr" || (parsed.search && !COMMENT_QUERY_RE.test(parsed.search))) return null;
  const match = parsed.pathname.match(/^\/([^/]+)\/(.+)\/([^/]+)$/);
  if (!match) return null;
  const [, owner, repo, number] = match;
  const parts = repo.split("/");
  if (parts.length > 1 && (!/^[a-z0-9.-]+\.[a-z0-9-]+$/.test(owner) || owner === "github.com")) return null;
  return PR_REF_PART_RE.test(owner) && parts.every((part) => PR_REF_PART_RE.test(part)) && PR_NUMBER_RE.test(number)
    ? { type: "open-pr", owner, repo, number, comment: parsed.search ? parsed.search.slice("?comment=".length) : null, tab: null }
    : null;
}

function deepLinkHash(url) {
  const action = protocolAction(url);
  if (action?.type !== "open-pr") return null;
  // The Actions route's query is its own run selector, so a comment target opens on Conversation.
  const tab = action.comment && action.tab === "actions" ? null : action.tab;
  return `#/pr/${action.owner}/${action.repo}/${action.number}${tab ? `/${tab}` : ""}${action.comment ? `?comment=${action.comment}` : ""}`;
}

function protocolArgFromArgv(argv) {
  return argv.find((arg) => typeof arg === "string" && arg.toLowerCase().startsWith("prcockpit:")) || null;
}

// Mark GitHub pull request URLs opened externally from Cockpit so the browser extension lets
// them stay on GitHub instead of redirecting back into the app.
function externalGithubUrl(rawUrl) {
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

module.exports = { deepLinkHash, externalGithubUrl, protocolAction, protocolArgFromArgv };
