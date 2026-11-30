import {
  BYPASS_PARAM,
  BYPASS_VALUE,
  DEFAULT_COCKPIT_URL,
  normalizeCockpitUrl,
  parseGithubPrUrl,
  shouldInterceptPr,
} from "./prLinks.js";

const DEFAULT_SETTINGS = {
  enabled: true,
  scope: "all", // "all" | "tracked"
  cockpitUrl: DEFAULT_COCKPIT_URL,
  autoCloseTab: false,
};

const TRACKED_TTL_MS = 30_000;
let trackedCache = { url: "", repos: [], fetchedAt: 0 };

// Per-tab bypass state: tabId -> "owner/repo#number"
const tabBypass = new Map();
// Tabs that have already committed a real page (so we know whether a tab was freshly opened for a PR link)
const tabsWithHistory = new Set();

async function getSettings() {
  const stored = await chrome.storage.sync.get(DEFAULT_SETTINGS);
  return {
    enabled: stored.enabled !== false,
    scope: stored.scope === "tracked" ? "tracked" : "all",
    cockpitUrl: normalizeCockpitUrl(stored.cockpitUrl),
    autoCloseTab: Boolean(stored.autoCloseTab),
  };
}

async function getTrackedRepos(cockpitUrl, force = false) {
  const now = Date.now();
  if (!force && trackedCache.url === cockpitUrl && now - trackedCache.fetchedAt < TRACKED_TTL_MS) {
    return trackedCache.repos;
  }
  try {
    const res = await fetch(`${cockpitUrl}/api/settings`, { cache: "no-store" });
    if (!res.ok) return trackedCache.repos;
    const data = await res.json();
    const repos = Array.isArray(data?.repos) ? data.repos.filter((r) => typeof r === "string") : [];
    trackedCache = { url: cockpitUrl, repos, fetchedAt: now };
    return repos;
  } catch {
    return trackedCache.repos;
  }
}

function webBypassUrl(rawUrl) {
  const url = new URL(rawUrl);
  url.searchParams.set(BYPASS_PARAM, BYPASS_VALUE);
  return url.toString();
}

function redirectPageUrl(parsed, rawUrl, isNewTab, autoCloseTab) {
  const params = new URLSearchParams({
    to: parsed.deepLink,
    web: webBypassUrl(rawUrl),
    label: `${parsed.repoFull}#${parsed.number}`,
    newTab: isNewTab ? "1" : "0",
    autoClose: autoCloseTab ? "1" : "0",
  });
  return chrome.runtime.getURL(`redirect.html?${params.toString()}`);
}

chrome.tabs.onRemoved.addListener((tabId) => {
  tabBypass.delete(tabId);
  tabsWithHistory.delete(tabId);
});

chrome.webNavigation.onCommitted.addListener((details) => {
  if (details.frameId !== 0) return;
  if (details.url && !details.url.startsWith("about:") && !details.url.startsWith("chrome://") && !details.url.startsWith(chrome.runtime.getURL(""))) {
    tabsWithHistory.add(details.tabId);
  }
});

chrome.webNavigation.onBeforeNavigate.addListener(
  async (details) => {
    if (details.frameId !== 0 || details.tabId < 0) return;
    const parsed = parseGithubPrUrl(details.url);
    if (!parsed) return;

    if (parsed.bypass) {
      tabBypass.set(details.tabId, parsed.key);
      return;
    }

    const currentBypass = tabBypass.get(details.tabId) ?? null;
    if (currentBypass && currentBypass !== parsed.key) {
      tabBypass.delete(details.tabId);
    }

    const settings = await getSettings();
    const trackedRepos = settings.scope === "tracked" ? await getTrackedRepos(settings.cockpitUrl) : [];
    if (!shouldInterceptPr(parsed, settings, trackedRepos, tabBypass.get(details.tabId) ?? null)) {
      return;
    }

    const isNewTab = !tabsWithHistory.has(details.tabId);
    const targetUrl = redirectPageUrl(parsed, details.url, isNewTab, settings.autoCloseTab);
    try {
      await chrome.tabs.update(details.tabId, { url: targetUrl });
    } catch {
      // Tab may have closed before redirect completed.
    }
  },
  {
    url: [
      { hostEquals: "github.com", pathContains: "/pull/" },
      { hostEquals: "www.github.com", pathContains: "/pull/" },
    ],
  },
);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== "object") return false;

  if (message.type === "should-intercept-click") {
    (async () => {
      const parsed = parseGithubPrUrl(message.url);
      if (!parsed) {
        sendResponse({ intercept: false });
        return;
      }
      const settings = await getSettings();
      const trackedRepos = settings.scope === "tracked" ? await getTrackedRepos(settings.cockpitUrl) : [];
      const tabId = sender.tab?.id;
      const bypassKey = tabId !== undefined ? (tabBypass.get(tabId) ?? null) : null;
      const intercept = shouldInterceptPr(parsed, settings, trackedRepos, bypassKey);
      sendResponse(intercept ? { intercept: true, deepLink: parsed.deepLink } : { intercept: false });
    })();
    return true;
  }

  if (message.type === "set-tab-bypass") {
    const tabId = message.tabId ?? sender.tab?.id;
    if (tabId !== undefined && typeof message.key === "string") {
      tabBypass.set(tabId, message.key);
    }
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === "get-tracked-status") {
    (async () => {
      const settings = await getSettings();
      const cockpitUrl = normalizeCockpitUrl(message.cockpitUrl ?? settings.cockpitUrl);
      try {
        const res = await fetch(`${cockpitUrl}/api/settings`, { cache: "no-store" });
        if (!res.ok) {
          sendResponse({ ok: false, repos: [] });
          return;
        }
        const data = await res.json();
        const repos = Array.isArray(data?.repos) ? data.repos.filter((r) => typeof r === "string") : [];
        trackedCache = { url: cockpitUrl, repos, fetchedAt: Date.now() };
        sendResponse({ ok: true, repos });
      } catch {
        sendResponse({ ok: false, repos: [] });
      }
    })();
    return true;
  }

  return false;
});
