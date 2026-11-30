import { parseGithubPrUrl } from "./prLinks.js";

const params = new URLSearchParams(window.location.search);
const deepLink = params.get("to") ?? "";
const webUrl = params.get("web") ?? "";
const label = params.get("label") ?? "";
const isNewTab = params.get("newTab") === "1";
const autoClose = params.get("autoClose") === "1";

const labelEl = document.getElementById("label");
const openCockpitBtn = document.getElementById("open-cockpit");
const openGithubLink = document.getElementById("open-github");
const autoCloseRow = document.getElementById("auto-close-row");
const autoCloseInput = document.getElementById("auto-close");

const validDeepLink = deepLink.startsWith("prcockpit://github.com/");
const parsedWeb = parseGithubPrUrl(webUrl);

if (labelEl) {
  labelEl.textContent = label || (parsedWeb ? `${parsedWeb.repoFull}#${parsedWeb.number}` : "GitHub pull request");
}

if (openGithubLink && parsedWeb) {
  openGithubLink.href = webUrl;
}

if (openCockpitBtn) {
  openCockpitBtn.addEventListener("click", () => {
    if (validDeepLink) window.location.href = deepLink;
  });
}

if (isNewTab && autoCloseRow && autoCloseInput) {
  autoCloseRow.hidden = false;
  autoCloseInput.checked = autoClose;
  autoCloseInput.addEventListener("change", () => {
    chrome.storage.sync.set({ autoCloseTab: autoCloseInput.checked });
  });
}

if (validDeepLink) {
  window.location.href = deepLink;
  if (isNewTab && autoClose) {
    setTimeout(() => {
      window.close();
    }, 1200);
  }
}
