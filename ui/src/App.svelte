<script>
  import { validRepo } from "../../shared/repository.ts";
  import HistoryGesture from "./lib/HistoryGesture.svelte";
  import SetAsideTray from "./lib/SetAsideTray.svelte";
  import Inbox from "./lib/Inbox.svelte";
  import PrDetail from "./lib/PrDetail.svelte";
  import Palette from "./lib/Palette.svelte";
  import QuickGenerate from "./lib/QuickGenerate.svelte";
  import AskView from "./lib/AskView.svelte";
  import Settings from "./lib/Settings.svelte";
  import Usage from "./lib/Usage.svelte";
  import ActionsPage from "./lib/ActionsPage.svelte";
  import ActionsRunPage from "./lib/ActionsRunPage.svelte";
  import Onboarding from "./lib/Onboarding.svelte";
  import FindBar from "./lib/FindBar.svelte";
  import HistoryNav from "./lib/HistoryNav.svelte";
  import FlashBar from "./lib/FlashBar.svelte";
  import Cheatsheet from "./lib/Cheatsheet.svelte";
  import Lightbox from "./lib/Lightbox.svelte";
  import QuotaBanner from "./lib/QuotaBanner.svelte";
  import Kbd from "./lib/Kbd.svelte";
  import SystemIssueModal from "./lib/SystemIssueModal.svelte";
  import ReleaseStatus from "./lib/ReleaseStatus.svelte";
  import { fetchSettings, fetchSystemIssues, retrySystemIssue, sendUsage } from "./lib/api.js";
  import { showFlash } from "./lib/flash.svelte.js";
  import { burstGate } from "./lib/burstGate.js";
  import { connectEvents } from "./lib/events.js";
  import { prefs, setPrefs, whiteboardSession } from "./lib/prefs.svelte.js";
  import { NOTIFICATION_DRAIN_EVENT, canDeliverNotifications, drainNotifications } from "./lib/desktopNotifications.js";
  import { notificationDelivery } from "./lib/notificationDelivery.svelte.js";
  import { quota } from "./lib/quota.svelte.js";
  import { quotaImpact } from "./lib/quotaImpact.js";
  import { navigationForShortcut } from "./lib/navigationShortcuts.js";
  import { isRecordingShortcut } from "./lib/shortcutCapture.js";
  import { isPromptDialogOpen } from "./lib/dom.js";
  import { SETTINGS_SECTION_KEY, SETTINGS_SECTIONS, normalizeSettingsSection, settingsSectionHref } from "./lib/settingsSections.js";
  import { parseCommentTarget, prLinkHash } from "./lib/commentTarget.js";
  import { showScreen, startUsage } from "./lib/usage.js";
  import usageWords from "virtual:usage-words";

  window.cockpitFlash = showFlash;

  // One poll publishes an invalidation per refreshed PR; reload once per burst, not per event.
  const EVENT_BURST_WINDOW_MS = 250;

  const isShell = navigator.userAgent.includes("Electron");

  function parseRoute(hash) {
    const match = hash.match(/^#\/pr\/([^/]+)\/([A-Za-z0-9_./-]+?)\/([1-9]\d*)(?:\/(files|agents)|\/(actions)(?:\?([^#]+))?|\/history\/([^/?]+)(?:\?symbol=([^&]+))?)?(?:\?comment=([^&#]+))?$/i);
    if (match && validRepo(`${match[1]}/${match[2]}`)) {
      let historyPath = null;
      let historySymbol = null;
      const actionParams = new URLSearchParams(match[6] ?? "");
      const actionSha = actionParams.get("sha");
      const actionJobText = actionParams.get("job");
      if (actionSha !== null && !/^[0-9a-f]{40}$/i.test(actionSha)) return { name: "inbox" };
      if (actionJobText !== null && !/^\d+$/.test(actionJobText)) return { name: "inbox" };
      try {
        historyPath = match[7] ? decodeURIComponent(match[7]) : null;
        historySymbol = match[8] ? decodeURIComponent(match[8]) : null;
      } catch {
        return { name: "inbox" };
      }
      return {
        name: "detail",
        repo: `${match[1]}/${match[2]}`,
        number: Number(match[3]),
        tab: historyPath ? "files" : match[5] ?? match[4] ?? "conversation",
        actionSha,
        actionJob: actionJobText === null ? null : Number(actionJobText),
        historyPath,
        historySymbol,
        // A fresh object per parse: PrDetail reveals the comment once per navigation that names it.
        commentTarget: parseCommentTarget(match[9]),
      };
    }
    const actionsRunMatch = hash.match(/^#\/actions\/run\/([^/]+)\/([A-Za-z0-9_./-]+?)\/([1-9]\d*)$/);
    if (actionsRunMatch && validRepo(`${actionsRunMatch[1]}/${actionsRunMatch[2]}`)) {
      return {
        name: "actionsRun",
        repo: `${actionsRunMatch[1]}/${actionsRunMatch[2]}`,
        runId: Number(actionsRunMatch[3]),
      };
    }
    if (hash === "#/actions" || hash.startsWith("#/actions?")) {
      const params = new URLSearchParams(hash.split("?")[1] ?? "");
      return {
        name: "actions",
        repos: params.getAll("repo"),
        workflows: params.getAll("workflow"),
        status: params.get("status") ?? "all",
        repoProvided: params.has("repo"),
        workflowProvided: params.has("workflow"),
        statusProvided: params.has("status"),
      };
    }
    const settingsMatch = hash.match(/^#\/settings(?:\/([^/]+))?$/);
    if (settingsMatch) {
      const requestedSection = settingsMatch[1] ?? localStorage.getItem(SETTINGS_SECTION_KEY);
      return { name: "settings", section: normalizeSettingsSection(requestedSection) };
    }
    if (hash.startsWith("#/palette")) return { name: "palette" };
    if (hash.startsWith("#/quick-generate")) return { name: "quickGenerate" };
    if (hash.startsWith("#/release-status")) return { name: "releaseStatus" };
    return { name: "inbox" };
  }

  let route = $state(parseRoute(location.hash));
  let reposConfigured = $state(null);
  let setupOpen = $state(false);
  let inboxRevision = $state(0);
  let detailRevision = $state(0);
  let systemIssues = $state([]);
  let dismissedSystemIssueIds = $state(new Set());
  let currentSystemIssue = $derived(systemIssues.find((issue) => !dismissedSystemIssueIds.has(issue.id)) ?? null);

  function applySystemIssues(next) {
    systemIssues = Array.isArray(next) ? next : [];
    const activeIds = new Set(systemIssues.map((issue) => issue.id));
    dismissedSystemIssueIds = new Set([...dismissedSystemIssueIds].filter((id) => activeIds.has(id)));
  }

  function dismissSystemIssue() {
    if (!currentSystemIssue) return;
    dismissedSystemIssueIds = new Set([...dismissedSystemIssueIds, currentSystemIssue.id]);
  }

  async function retryCurrentSystemIssue() {
    if (!currentSystemIssue) return;
    const retriedId = currentSystemIssue.id;
    const result = await retrySystemIssue(retriedId);
    dismissedSystemIssueIds = new Set([...dismissedSystemIssueIds].filter((id) => id !== retriedId));
    applySystemIssues(result.issues);
  }

  $effect(() => {
    let active = true;
    const refresh = async () => {
      try {
        const result = await fetchSystemIssues();
        if (active) applySystemIssues(result.issues);
      } catch {}
    };
    void refresh();
    const timer = setInterval(refresh, 30_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  });

  $effect(() => {
    const navigate = (event) => {
      if (isRecordingShortcut() || isPromptDialogOpen()) return;
      const destination = navigationForShortcut(event);
      if (!destination) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      location.hash = destination.href;
    };
    window.addEventListener("keydown", navigate, { capture: true });
    return () => window.removeEventListener("keydown", navigate, { capture: true });
  });
  let pollCompletedAt = $state(null);
  let bannerHeight = $state(0);
  let impact = $derived(quotaImpact(quota.resources, { restFallback: prefs.restFallbackEnabled }));
  let quotaTone = $derived(
    impact.level === "out" ? "critical" : impact.level === "reserved" ? "warning" : "normal",
  );

  $effect(() => {
    const onHash = () => {
      const next = parseRoute(location.hash);
      if (next.name === "inbox" && route.name !== "inbox") inboxRevision++;
      route = next;
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  });

  $effect(() => {
    fetchSettings()
      .then((s) => (reposConfigured = s.repos.trim().length > 0))
      .catch(() => (reposConfigured = true));
  });

  // Usage stats count on the route's screen; onboarding and GitHub setup show theirs over it.
  let usageScreen = $derived(
    route.name === "detail"
      ? `detail/${route.tab.toLowerCase()}`
      : route.name === "settings"
        ? `settings/${route.section}`
        : route.name === "actionsRun"
          ? "actions-run"
          : route.name === "quickGenerate"
            ? "quick-generate"
            : route.name,
  );
  $effect(() => showScreen(usageScreen));
  // Only while settings allow them; turning them off drops whatever is queued.
  $effect(() => {
    if (!prefs.usageStats || prefs.usageStatsForcedOff) return;
    const usage = startUsage({ send: sendUsage, words: new Set(usageWords) });
    return () => usage.stop();
  });

  // Single delivery owner. Pending desktop notifications are claimed only while opted in with
  // permission granted, re-checked live per claim and per show: when the opt-in loads or flips on,
  // on every queue insert, after a (re)connect, and when Settings grants permission or retries.
  function drainPending() {
    drainNotifications({ eligible: () => canDeliverNotifications(prefs.notificationsEnabled || prefs.mergedByMeNotificationsEnabled) }).then(
      () => (notificationDelivery.error = null),
      (error) => (notificationDelivery.error = error instanceof Error ? error.message : String(error)),
    );
  }
  $effect(() => {
    if (prefs.notificationsEnabled || prefs.mergedByMeNotificationsEnabled) drainPending();
  });
  $effect(() => {
    window.addEventListener(NOTIFICATION_DRAIN_EVENT, drainPending);
    return () => window.removeEventListener(NOTIFICATION_DRAIN_EVENT, drainPending);
  });

  $effect(() => {
    let burstPrKey = null;
    const routePrKey = () => (route.name === "detail" ? `${route.repo}#${route.number}` : null);
    const inboxRefresh = burstGate(() => {
      if (route.name === "inbox") inboxRevision++;
    }, EVENT_BURST_WINDOW_MS);
    const detailRefresh = burstGate(() => {
      if (burstPrKey !== null && routePrKey() === burstPrKey) detailRevision++;
    }, EVENT_BURST_WINDOW_MS);
    function refreshDetailRoute() {
      burstPrKey = routePrKey();
      detailRefresh.trigger();
    }
    function refreshRoute() {
      fetchSettings().then(setPrefs).catch(() => {});
      if (route.name === "inbox") inboxRefresh.trigger();
      else if (route.name === "detail") refreshDetailRoute();
      drainPending();
    }

    const disconnect = connectEvents(refreshRoute, (invalidation) => {
      if (invalidation.type === "poll-complete") {
        pollCompletedAt = invalidation.lastPollAt;
      } else if (invalidation.type === "notifications") {
        drainPending();
      } else if (invalidation.type === "notification-settings" || invalidation.type === "settings") {
        fetchSettings().then(setPrefs).catch(() => {});
        // The shell's global shortcuts follow settings; older shells lack this hook.
        if (invalidation.type === "settings") window.cockpitShell?.refreshSettings?.();
      } else if (invalidation.type === "inbox" && route.name === "inbox") {
        inboxRefresh.trigger();
      } else if (
        invalidation.type === "pr" &&
        route.name === "detail" &&
        invalidation.repo === route.repo &&
        invalidation.number === route.number
      ) {
        refreshDetailRoute();
      }
    });
    return () => {
      inboxRefresh.cancel();
      detailRefresh.cancel();
      disconnect();
    };
  });
  // GitHub PR links in rendered markdown navigate in-app; modifier clicks keep the real href. A
  // comment link into the open PR leaves the URL and tab alone and lets PrDetail reveal it.
  $effect(() => {
    function onClick(e) {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = e.target.closest("a");
      if (!a || !a.closest(".md")) return;
      const href = a.getAttribute("href") ?? "";
      const hash = href.startsWith("#/pr/") ? (href.includes("?comment=") ? href : null) : prLinkHash(href);
      const next = hash ? parseRoute(hash) : null;
      if (next?.name !== "detail") return;
      e.preventDefault();
      if (next.commentTarget && route.name === "detail" && route.repo.toLowerCase() === next.repo.toLowerCase() && route.number === next.number) {
        route = { ...route, commentTarget: next.commentTarget };
      } else {
        location.hash = hash;
      }
    }
    document.addEventListener("click", onClick);
    return () => document.removeEventListener("click", onClick);
  });

  function openPalette() {
    window.dispatchEvent(new Event("cockpit:open-palette"));
  }
  function finishSetup() {
    reposConfigured = true;
    setupOpen = false;
    location.hash = "#/";
  }

</script>

{#if route.name === "palette"}
  <Palette standalone />
{:else if route.name === "quickGenerate"}
  <QuickGenerate standalone />
{:else if route.name === "releaseStatus"}
  <ReleaseStatus />
{:else}
  <div
    class="app-shell"
    class:shell={isShell}
    class:sidebar-hidden={prefs.hideSidebar && route.name !== "settings"}
    style="--app-banner-height: {bannerHeight}px"
  >
    <div class="app-banner" bind:clientHeight={bannerHeight}>
      <QuotaBanner />
      {#if !prefs.whiteboardEnabled && whiteboardSession.current?.board.dirty}
        <div class="whiteboard-recovery" role="alert">
          Whiteboard is off. Unsaved work is kept in this window; keep it open until you re-enable or export.
          <a href="#/settings/general">Re-enable in Settings</a>
          <button class="ui-control" onclick={() => whiteboardSession.current.exportBoard()}>Export unsaved whiteboard</button>
        </div>
      {/if}
    </div>
    <div class="app-drag-region" aria-hidden="true"></div>
    <aside class="app-sidebar" data-area="nav">
      <nav class="app-nav" aria-label={route.name === "settings" ? "Settings navigation" : "Cockpit navigation"}>
        {#if route.name === "settings"}
          <a class="nav-item settings-back" href="#/">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="m14.5 6-6 6 6 6" />
            </svg>
            <span>Back to inbox</span>
            <span class="nav-kbd"><Kbd keys="esc" /></span>
          </a>
          <span class="nav-label settings-nav-label">Settings</span>
          {#each SETTINGS_SECTIONS as section}
            <a
              class="nav-item"
              class:active={route.section === section.id}
              href={settingsSectionHref(section.id)}
              aria-current={route.section === section.id ? "page" : undefined}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                {#each section.iconPaths as path}
                  <path d={path} />
                {/each}
              </svg>
              <span>{section.label}</span>
            </a>
          {/each}
        {:else}
        <span class="nav-label">Workspace</span>
        <a
          class="nav-item"
          class:active={route.name === "inbox" || route.name === "detail"}
          href="#/"
          aria-current={route.name === "inbox" || route.name === "detail" ? "page" : undefined}
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M4.5 5.5h15v13h-15z" />
            <path d="M4.5 11.5h4l1.5 2h4l1.5-2h4" />
          </svg>
          <span>Inbox</span>
        </a>
        <button class="nav-item nav-command" type="button" onclick={openPalette}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true">
            <circle cx="10.5" cy="10.5" r="5.5" />
            <path d="m15 15 4 4" />
          </svg>
          <span>Find a PR</span>
          <span class="nav-kbd"><Kbd keys={["cmd", "k"]} /></span>
        </button>
        <a
          class="nav-item"
          class:active={route.name === "actions" || route.name === "actionsRun"}
          href="#/actions"
          aria-current={route.name === "actions" || route.name === "actionsRun" ? "page" : undefined}
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="8" />
            <path d="m10 8.7 5 3.3-5 3.3z" />
          </svg>
          <span>Actions</span>
        </a>


        <a
          class="nav-item"
          class:active={route.name === "settings"}
          href="#/settings"
          aria-current={route.name === "settings" ? "page" : undefined}
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="3" />
            <path transform="translate(-1.43 -0.5)" d="M19.4 15a1.7 1.7 0 0 0 .34 1.88l.06.06-2 2-.06-.06a1.7 1.7 0 0 0-1.88-.34 1.7 1.7 0 0 0-1.04 1.56V20.2h-2.8v-.1A1.7 1.7 0 0 0 11 18.54a1.7 1.7 0 0 0-1.88.34l-.06.06-2-2 .06-.06A1.7 1.7 0 0 0 7.46 15a1.7 1.7 0 0 0-1.56-1.04h-.1v-2.8h.1A1.7 1.7 0 0 0 7.46 10a1.7 1.7 0 0 0-.34-1.88l-.06-.06 2-2 .06.06A1.7 1.7 0 0 0 11 6.46a1.7 1.7 0 0 0 1.04-1.56v-.1h2.8v.1A1.7 1.7 0 0 0 15.88 6.46a1.7 1.7 0 0 0 1.88-.34l.06-.06 2 2-.06.06A1.7 1.7 0 0 0 19.4 10a1.7 1.7 0 0 0 1.56 1.04h.1v2.8h-.1A1.7 1.7 0 0 0 19.4 15Z" />
          </svg>
          <span>Settings</span>
          <span class="nav-kbd"><Kbd keys={["cmd", ","]} /></span>
        </a>
        {/if}
      </nav>

      {#if quota.resources}
        {@const graphql = quota.resources.graphql}
        {@const quotaPercent = Math.max(0, Math.min(100, (graphql.remaining / Math.max(1, graphql.limit)) * 100))}
        <div
          class="quota-status {quotaTone}"
          title={[["GraphQL", graphql], ["REST", quota.resources.rest], ["Search", quota.resources.search]]
            .filter(([, pool]) => pool)
            .map(([label, pool]) => `GitHub ${label}: ${pool.remaining.toLocaleString()} of ${pool.limit.toLocaleString()} remaining, resets ${new Date(pool.resetAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.`)
            .join("\n")}
          aria-label={impact.pools.length ? `GitHub quota limited: ${impact.pools.map((pool) => pool.label).join(", ")}` : `GitHub GraphQL quota: ${graphql.remaining} of ${graphql.limit} remaining`}
          role="status"
        >
          <span class="quota-dot" aria-hidden="true"></span>
          <span class="quota-copy">
            <strong>{quotaTone === "critical" ? "API exhausted" : quotaTone === "warning" ? "API limited" : "API healthy"}</strong>
            <small>{Math.round(quotaPercent)}% available</small>
            <span class="quota-meter" aria-hidden="true">
              <span class="quota-meter-fill" style={`width: ${quotaPercent}%`}></span>
            </span>
          </span>
        </div>
      {/if}

    </aside>

    <main class="app-main">
      <div class="app-history">
        <HistoryNav backFallback={route.name === "detail" ? "#/" : null} />
      </div>

      {#if setupOpen}
        <Onboarding onDone={finishSetup} onCancel={() => (setupOpen = false)} />
      {:else if route.name === "detail"}
        <PrDetail repo={route.repo} number={route.number} tab={route.tab} actionSha={route.actionSha} actionJob={route.actionJob} historyPath={route.historyPath} historySymbol={route.historySymbol} commentTarget={route.commentTarget} refreshRevision={detailRevision} />
      {:else if route.name === "settings"}
        {#if route.section === "usage"}
          <Usage />
        {:else}
          <Settings section={route.section} onRunSetup={() => (setupOpen = true)} />
        {/if}
      {:else if route.name === "actions"}
        <ActionsPage repos={route.repos} workflows={route.workflows} status={route.status} repoProvided={route.repoProvided} workflowProvided={route.workflowProvided} statusProvided={route.statusProvided} />
      {:else if route.name === "actionsRun"}
        <ActionsRunPage repo={route.repo} runId={route.runId} />
      {:else if reposConfigured === false}
        <Onboarding onDone={finishSetup} />
      {:else if !reposConfigured}
        <div class="app-loading" role="status" aria-live="polite">
          <span class="app-loading-mark" aria-hidden="true"></span>
          <span>Loading your review workspace…</span>
        </div>
      {/if}

      {#if reposConfigured && (route.name === "inbox" || route.name === "detail")}
        <div class="inbox-cache" hidden={route.name !== "inbox"}>
          <Inbox active={route.name === "inbox"} refreshRevision={inboxRevision} {pollCompletedAt} onFindPr={openPalette} />
        </div>
      {/if}
    </main>

    {#if route.name === "detail" || route.name === "settings" || route.name === "actions" || route.name === "actionsRun"}
      <FindBar />
    {/if}

    <SetAsideTray />
    <HistoryGesture />
    <Palette />
    {#if prefs.quickGenerateEnabled}<QuickGenerate />{/if}
    {#if prefs.askViewEnabled}<AskView {route} />{/if}
    <FlashBar />
    <Cheatsheet />
    <Lightbox />
  </div>
{/if}

{#if currentSystemIssue}
  <SystemIssueModal issue={currentSystemIssue} onRetry={retryCurrentSystemIssue} onClose={dismissSystemIssue} />
{/if}

<style>
  .whiteboard-recovery {
    position: relative;
    z-index: 5;
    -webkit-app-region: no-drag;
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 12px;
    padding: 8px 24px 8px calc(24px + var(--quota-shell-inset, 0px));
    color: var(--text);
    background: var(--panel);
    border-bottom: 1px solid var(--border);
  }
  .app-shell {
    --app-rail-width: 216px;
    --app-content-max-width: 1320px;
    --app-content-gutter: 32px;
    /* views size themselves to --general-height, so the banner takes its height out of it */
    --general-height: calc(var(--viewport-height) - var(--app-banner-height, 0px));
    display: grid;
    grid-template-columns: var(--app-rail-width) minmax(0, 1fr);
    grid-template-rows: auto minmax(0, 1fr);
    width: 100%;
    height: 100%;
    min-width: 0;
    overflow: hidden;
    background: var(--bg);
  }

  .app-banner {
    grid-column: 1 / -1;
  }

  /* the desktop banner covers the titlebar while its content clears the traffic lights */
  .app-shell.shell .app-banner {
    --quota-shell-inset: 62px;
    -webkit-app-region: drag;
  }

  .app-drag-region {
    position: fixed;
    top: 0;
    right: 0;
    left: 0;
    height: 42px;
    -webkit-app-region: drag;
    z-index: 4;
  }

  .app-shell.sidebar-hidden {
    --app-rail-width: 0px;
    grid-template-columns: minmax(0, 1fr);
  }

  .app-shell.sidebar-hidden .app-sidebar {
    display: none;
  }

  .app-sidebar {
    position: relative;
    z-index: 5;
    display: flex;
    min-width: 0;
    flex-direction: column;
    min-height: 0;
    padding: 54px 10px 18px;
    border-right: 1px solid var(--border-soft);
    background: color-mix(in srgb, var(--surface) 42%, var(--bg));
  }

  .app-nav {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .nav-label {
    padding: 0 10px 6px;
    color: var(--text-faint);
    font-size: 12px;
    font-weight: 400;
    line-height: 16px;
    letter-spacing: 0;
  }

  .nav-label-lower {
    margin-top: 20px;
  }

  .settings-back {
    margin-bottom: 22px;
    color: var(--text-dim);
  }

  .settings-nav-label {
    padding-top: 0;
  }

  .nav-item {
    display: flex;
    align-items: center;
    width: 100%;
    min-height: 34px;
    gap: 9px;
    padding: 0 10px;
    border: 0;
    border-radius: var(--radius-sm);
    background: none;
    color: var(--text-dim);
    font-family: var(--sans);
    font-size: 14px;
    font-weight: 400;
    line-height: 1;
    text-align: left;
    text-decoration: none;
  }

  .nav-item svg {
    flex: none;
    width: 18px;
    height: 18px;
    color: var(--text-faint);
  }

  .nav-kbd {
    display: inline-flex;
    margin-left: auto;
  }

  .nav-item.active {
    background: var(--surface-hover);
    color: var(--text);
    font-weight: 500;
    box-shadow: none;
  }

  .nav-item.active svg {
    color: var(--text);
  }

  @media (hover: hover) and (pointer: fine) {
    .nav-item:hover {
      background: color-mix(in srgb, var(--text) 5%, transparent);
    }

    .nav-item:hover {
      color: var(--text);
    }

    .nav-item:hover svg {
      color: var(--text-dim);
    }
  }

  .quota-status {
    display: flex;
    align-items: flex-start;
    gap: 9px;
    margin-top: auto;
    padding: 9px 10px;
    border-radius: var(--radius-sm);
    color: var(--text-faint);
    cursor: default;
  }

  .quota-dot {
    flex: none;
    width: 7px;
    height: 7px;
    margin-top: 4px;
    border-radius: 50%;
    background: var(--ready);
  }

  .quota-status.warning .quota-dot {
    background: var(--review);
  }

  .quota-status.critical .quota-dot {
    background: var(--fail);
    box-shadow: 0 0 0 3px var(--fail-bg);
  }

  .quota-copy {
    display: grid;
    flex: 1;
    gap: 3px;
    min-width: 0;
  }

  .quota-copy strong {
    color: var(--text-dim);
    font-size: 10.5px;
    font-weight: 600;
  }

  .quota-copy small {
    font-family: var(--mono);
    font-size: 9.5px;
  }

  .quota-meter {
    display: block;
    width: 100%;
    height: 3px;
    overflow: hidden;
    border-radius: 999px;
    background: var(--surface-hover);
  }

  .quota-meter-fill {
    display: block;
    height: 100%;
    border-radius: inherit;
    background: var(--ready);
  }

  .quota-status.warning .quota-meter-fill {
    background: var(--review);
  }

  .quota-status.critical .quota-meter-fill {
    background: var(--fail);
  }

  .app-main {
    position: relative;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
    padding-top: 42px;
  }

  .inbox-cache {
    width: 100%;
    height: 100%;
  }

  .app-history {
    position: absolute;
    top: 7px;
    left: 50%;
    z-index: 6;
    display: flex;
    width: min(
      var(--app-content-max-width),
      calc(100% - var(--app-content-gutter) - var(--app-content-gutter))
    );
    padding-inline: 2px;
    transform: translateX(-50%);
  }

  /* clears the macOS traffic lights */
  .app-shell.shell.sidebar-hidden .app-history {
    left: 84px;
    width: auto;
    transform: none;
  }

  .app-loading {
    display: inline-flex;
    width: 100%;
    height: 100%;
    align-items: center;
    justify-content: center;
    gap: 9px;
    color: var(--text-dim);
    font-size: 13px;
  }

  .app-loading-mark {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--link);
    box-shadow: 0 0 0 4px var(--link-bg);
  }

  @media (max-width: 980px) {
    .app-shell {
      --app-rail-width: 64px;
    }

    .app-sidebar {
      align-items: center;
      padding-inline: 8px;
    }

    .nav-item {
      justify-content: center;
      width: 40px;
      padding-inline: 0;
    }

    .nav-item > span,
    .nav-kbd,
    .nav-label {
      display: none;
    }

    .nav-label-lower {
      margin-top: 14px;
    }

    .quota-status {
      justify-content: center;
      width: 40px;
      padding-inline: 0;
    }

    .quota-copy {
      display: none;
    }

  }

  @media (prefers-reduced-transparency: reduce) {
    .app-sidebar {
      background: var(--surface);
      backdrop-filter: none;
    }
  }

  @media (max-width: 720px) {
    .app-shell {
      --app-content-gutter: 14px;
    }
  }

  /* Phone: the rail becomes a bottom tab bar so the queue keeps the full
     width, and the sidebar preference cannot strand a touch user without
     navigation. */
  @media (max-width: 700px), (pointer: coarse) and (max-height: 500px) {
    .app-shell,
    .app-shell.sidebar-hidden {
      --app-rail-width: 0px;
      --app-content-gutter: 16px;
      grid-template-columns: minmax(0, 1fr);
      grid-template-rows: auto minmax(0, 1fr) auto;
    }

    .app-shell.sidebar-hidden .app-sidebar {
      display: flex;
    }

    .app-sidebar {
      grid-row: 3;
      flex-direction: row;
      align-items: stretch;
      padding: 6px 8px calc(6px + env(safe-area-inset-bottom));
      border-top: 1px solid var(--border-soft);
      border-right: 0;
      overflow-x: auto;
      scrollbar-width: none;
    }

    .app-sidebar::-webkit-scrollbar {
      display: none;
    }

    .app-nav {
      flex: 1;
      flex-direction: row;
      justify-content: space-around;
      gap: 4px;
    }

    .nav-item {
      flex: 1 1 0;
      width: auto;
      min-width: 64px;
      min-height: 46px;
      flex-direction: column;
      justify-content: center;
      gap: 3px;
      padding-inline: 4px;
      font-size: 10.5px;
      line-height: 13px;
      text-align: center;
    }

    .nav-item > span {
      display: block;
      max-width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .nav-item > .nav-kbd,
    .nav-label,
    .quota-status {
      display: none;
    }

    /* the chevron alone reads as "back"; its label would crowd the section
       tabs it shares the bar with */
    .settings-back {
      flex: 0 0 48px;
      min-width: 48px;
      margin-bottom: 0;
    }

    .settings-back > span {
      display: none;
    }

    .app-main {
      grid-row: 2;
      padding-top: 34px;
    }

    .app-history {
      top: 4px;
    }

    .app-drag-region {
      display: none;
    }
  }
</style>
