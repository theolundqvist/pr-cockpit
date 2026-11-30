export const BYPASS_PARAM = "prcockpit";
export const BYPASS_VALUE = "web";
export const DEFAULT_COCKPIT_URL = "http://127.0.0.1:4820";

const GITHUB_HOSTS = new Set(["github.com", "www.github.com"]);
const PR_PATH_RE = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)(?:\/([A-Za-z]+)(?:\/.*)?)?\/?$/;
const SUPPORTED_PAGES = new Set(["", "files", "changes", "checks", "commits"]);

/**
 * Parse a GitHub pull request URL into the parts needed to route it to PR Cockpit.
 * Returns null for non-PR GitHub URLs, raw .patch/.diff URLs, or unsupported subpages.
 */
export function parseGithubPrUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl) return null;
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (!GITHUB_HOSTS.has(url.hostname.toLowerCase())) return null;
  if (url.username || url.password || url.port) return null;

  const match = url.pathname.match(PR_PATH_RE);
  if (!match) return null;
  const [, owner, repo, numStr, rawPage = ""] = match;
  const page = rawPage.toLowerCase();
  if (!SUPPORTED_PAGES.has(page)) return null;

  const number = Number(numStr);
  const repoFull = `${owner}/${repo}`;
  const hash = url.hash ? url.hash.slice(1) : "";
  const deepLink = `prcockpit://github.com/${repoFull}/pull/${number}${page ? `/${page}` : ""}${hash ? `#${hash}` : ""}`;

  return {
    owner,
    repo,
    repoFull,
    number,
    key: `${repoFull.toLowerCase()}#${number}`,
    page,
    hash,
    bypass: url.searchParams.get(BYPASS_PARAM) === BYPASS_VALUE,
    deepLink,
  };
}

/**
 * Return the URL with `?prcockpit=web` removed, or null if the parameter was not present.
 */
export function stripBypassParam(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl) return null;
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (!url.searchParams.has(BYPASS_PARAM)) return null;
  url.searchParams.delete(BYPASS_PARAM);
  return url.toString();
}

/**
 * Decide whether a parsed GitHub PR navigation should be sent to PR Cockpit.
 */
export function shouldInterceptPr(parsed, settings, trackedRepos = [], tabBypassKey = null) {
  if (!parsed || !settings?.enabled) return false;
  if (parsed.bypass) return false;
  if (tabBypassKey && tabBypassKey === parsed.key) return false;
  if (settings.scope === "tracked") {
    const target = parsed.repoFull.toLowerCase();
    return Array.isArray(trackedRepos) && trackedRepos.some((repo) => typeof repo === "string" && repo.toLowerCase() === target);
  }
  return true;
}

/**
 * Normalize a user-supplied Cockpit server URL, falling back to DEFAULT_COCKPIT_URL.
 */
export function normalizeCockpitUrl(value) {
  if (typeof value !== "string") return DEFAULT_COCKPIT_URL;
  const trimmed = value.trim();
  if (!trimmed) return DEFAULT_COCKPIT_URL;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return DEFAULT_COCKPIT_URL;
    return url.origin;
  } catch {
    return DEFAULT_COCKPIT_URL;
  }
}
