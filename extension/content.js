(() => {
  const BYPASS_PARAM = "prcockpit";
  const BYPASS_VALUE = "web";
  const PR_PATH_RE = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)(?:\/([A-Za-z]+)(?:\/.*)?)?\/?$/;
  const SUPPORTED_PAGES = new Set(["", "files", "changes", "checks", "commits"]);

  // If this tab was intentionally opened on GitHub via Cockpit's "Open on GitHub",
  // strip `?prcockpit=web` from the address bar so copied URLs stay clean.
  try {
    const current = new URL(window.location.href);
    if (current.searchParams.get(BYPASS_PARAM) === BYPASS_VALUE) {
      current.searchParams.delete(BYPASS_PARAM);
      window.history.replaceState(window.history.state, "", current.toString());
    }
  } catch {
    // Ignore malformed URLs.
  }

  function isGithubPrHref(rawHref) {
    try {
      const url = new URL(rawHref, window.location.origin);
      if (url.protocol !== "https:" && url.protocol !== "http:") return false;
      const host = url.hostname.toLowerCase();
      if (host !== "github.com" && host !== "www.github.com") return false;
      if (url.searchParams.get(BYPASS_PARAM) === BYPASS_VALUE) return false;
      const match = url.pathname.match(PR_PATH_RE);
      if (!match) return false;
      return SUPPORTED_PAGES.has((match[4] || "").toLowerCase());
    } catch {
      return false;
    }
  }

  // Intercept plain left-clicks on PR links while browsing GitHub (e.g. PR lists or notifications)
  // so PR Cockpit opens the PR without navigating away from the current GitHub page.
  document.addEventListener(
    "click",
    (event) => {
      if (event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = event.target instanceof Element ? event.target.closest("a[href]") : null;
      if (!target) return;
      if (target.target && target.target !== "_self") return;
      const href = target.href;
      if (!isGithubPrHref(href)) return;

      // Ask the background script whether this click should open in PR Cockpit.
      // Because sendMessage is async, we only prevent default for same-PR-safe links after checking?
      // No: for links that aren't intercepted (disabled or untracked), we replay the navigation.
      event.preventDefault();
      event.stopPropagation();

      chrome.runtime.sendMessage({ type: "should-intercept-click", url: href }, (reply) => {
        if (chrome.runtime.lastError || !reply?.intercept || !reply.deepLink) {
          window.location.assign(href);
          return;
        }
        window.location.href = reply.deepLink;
      });
    },
    true,
  );
})();
