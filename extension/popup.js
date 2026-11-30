import { DEFAULT_COCKPIT_URL, normalizeCockpitUrl, parseGithubPrUrl } from "./prLinks.js";

const enabledEl = document.getElementById("enabled");
const autoCloseEl = document.getElementById("auto-close");
const scopeEls = Array.from(document.querySelectorAll('input[name="scope"]'));
const serverSection = document.getElementById("server-section");
const cockpitUrlEl = document.getElementById("cockpit-url");
const serverStatusEl = document.getElementById("server-status");
const currentPrSection = document.getElementById("current-pr-section");
const openCurrentPrBtn = document.getElementById("open-current-pr");

async function refreshTrackedStatus(url) {
  serverStatusEl.textContent = "Checking Cockpit…";
  serverStatusEl.className = "status";
  chrome.runtime.sendMessage({ type: "get-tracked-status", cockpitUrl: url }, (reply) => {
    if (chrome.runtime.lastError || !reply?.ok) {
      serverStatusEl.textContent = "Cockpit not reachable at this URL";
      serverStatusEl.className = "status err";
      return;
    }
    const count = reply.repos.length;
    serverStatusEl.textContent = count === 1 ? "Connected · 1 tracked repo" : `Connected · ${count} tracked repos`;
    serverStatusEl.className = "status ok";
  });
}

function updateScopeUi(scope, cockpitUrl) {
  serverSection.hidden = scope !== "tracked";
  if (scope === "tracked") refreshTrackedStatus(cockpitUrl);
}

async function init() {
  const stored = await chrome.storage.sync.get({
    enabled: true,
    scope: "all",
    cockpitUrl: DEFAULT_COCKPIT_URL,
    autoCloseTab: false,
  });

  const scope = stored.scope === "tracked" ? "tracked" : "all";
  const cockpitUrl = normalizeCockpitUrl(stored.cockpitUrl);

  enabledEl.checked = stored.enabled !== false;
  autoCloseEl.checked = Boolean(stored.autoCloseTab);
  cockpitUrlEl.value = cockpitUrl;
  for (const el of scopeEls) el.checked = el.value === scope;
  updateScopeUi(scope, cockpitUrl);

  enabledEl.addEventListener("change", () => {
    chrome.storage.sync.set({ enabled: enabledEl.checked });
  });

  autoCloseEl.addEventListener("change", () => {
    chrome.storage.sync.set({ autoCloseTab: autoCloseEl.checked });
  });

  for (const el of scopeEls) {
    el.addEventListener("change", () => {
      if (!el.checked) return;
      chrome.storage.sync.set({ scope: el.value });
      updateScopeUi(el.value, normalizeCockpitUrl(cockpitUrlEl.value));
    });
  }

  let urlTimer = null;
  cockpitUrlEl.addEventListener("input", () => {
    clearTimeout(urlTimer);
    urlTimer = setTimeout(() => {
      const normalized = normalizeCockpitUrl(cockpitUrlEl.value);
      chrome.storage.sync.set({ cockpitUrl: normalized });
      if (scopeEls.find((e) => e.checked)?.value === "tracked") {
        refreshTrackedStatus(normalized);
      }
    }, 400);
  });

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const parsed = tab?.url ? parseGithubPrUrl(tab.url) : null;
  if (parsed && tab?.id !== undefined) {
    currentPrSection.hidden = false;
    openCurrentPrBtn.textContent = `Open ${parsed.repoFull}#${parsed.number} in PR Cockpit`;
    openCurrentPrBtn.addEventListener("click", () => {
      chrome.tabs.update(tab.id, { url: parsed.deepLink });
      window.close();
    });
  }
}

init();
