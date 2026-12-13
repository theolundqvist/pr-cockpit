<script module>
  // survives the inbox unmounting into a PR view: esc back restores the cursor to that PR
  let restoreKey = null;
  // Title changes from group drops stay in the edit-title queue; tracking outlives a trip into a PR view.
  const retitles = $state({});
  const undoneRetitles = $state({});
</script>

<script>
  import KitchenNotifications from "./KitchenNotifications.svelte";
  import { cookingStage, isBurnt } from "../../../shared/cookingStage.js";
  import { inboxGroupId, inboxGroups, prStack, prState, topUnit as topUnitOf } from "./inboxGroups.js";
  import { coalescedRefresh } from "./coalescedRefresh.js";
  import { normalizePrGrouping, orderQueueUnits, planGroupDrop } from "../../../shared/prGrouping.ts";
  import { assignments, assignPr, syncAssignments, onAssignmentStorage } from "./prAssignments.svelte.js";
  import { isSetAside, putAside, remindLater, reconcileReminders } from "./setAside.svelte.js";
  import RemindPicker from "./RemindPicker.svelte";
  import { isRecordingShortcut } from "./shortcutCapture.js";
  import { lastViewed } from "./lastViewed.svelte.js";
  import { tick, untrack } from "svelte";
  import { fetchInbox, fetchRecentClosed, fetchAllPrs, fetchPrDetails, setArchived, saveSettings, reorderPr, setMergeApproval, clearReviewHandoff, clearMergingMark, enqueueMutation, fetchMutations, retryMutation, discardMutation, fetchSettings, fetchRelayStatus, fetchRelayCoverage, autofixAgent, customAgent } from "./api.js";
  import { cacheDetail, cachedHeadSha, cachedView, cacheView } from "./detailCache.js";
  import { preloadPr } from "./preload.js";
  import { filterPrs, countMatches, wantsHistory, queryDecidesDrafts } from "./prFilter.js";
  import { customOpenedRange, filterByOpened, isRollingRange, OPENED_RANGES, openedBounds, sortPrs, PR_ORDERS } from "./prTime.js";
  import { classify } from "./whoseMove.js";
  import { mergeGate } from "./mergeGate.js";
  import { prefs } from "./prefs.svelte.js";
  import { isTypingTarget, shouldCopyPrUrl } from "./dom.js";
  import { externalGithubPrUrl } from "./commentTarget.js";
  import { scrollEdge } from "./scroll.js";
  import KeyBar from "./KeyBar.svelte";
  import PrRow from "./PrRow.svelte";
  import { lazyThumbnail } from "./rowMedia.js";
  import RowMediaOverlay from "./RowMediaOverlay.svelte";
  import UpdateButton from "./UpdateButton.svelte";
  import { timedFlag } from "./timedFlag.svelte.js";
  import { prKey } from "./prKey.js";
  import { availableRepositories, filterByRepositories } from "./repoFilter.js";
  import { availableAuthors, filterByAuthorAndDraft } from "./authorFilter.js";
  import { showFlash } from "./flash.svelte.js";
  import Kbd from "./Kbd.svelte";
  import ConfirmDialog from "./ConfirmDialog.svelte";
  import MutationBadge from "./MutationBadge.svelte";
  import { presentMutationError } from "./mutationError.js";
  import { recordUndo } from "./undo.js";
  import MultiSelectDropdown from "./MultiSelectDropdown.svelte";
  import InboxFinder from "./InboxFinder.svelte";
  import PrRowMenu from "./PrRowMenu.svelte";
  import { isApprovedForSafeMerge, isOpenPr, prRowActions } from "./prRowActions.js";
  import { listedPrs } from "./listedPrs.svelte.js";

  let { active = true, refreshRevision = 0, pollCompletedAt = null, onFindPr = () => {} } = $props();

  const inboxSnapshot = cachedView("inbox");
  let prs = $state(inboxSnapshot?.prs ?? []);
  let viewerLogin = $state(inboxSnapshot?.viewerLogin ?? null);
  let error = $state(null);
  let loaded = $state(inboxSnapshot !== null);
  let lastPollAt = $state(inboxSnapshot?.lastPollAt ?? null);
  let selected = $state(0);
  let multiAnchor = $state(null);
  const bulkAutofixFlash = timedFlag(3000);
  // one modal serves every plain yes/no confirmation, each entry carrying its own copy and action
  let confirmAction = $state(null);

  function runConfirmAction() {
    const action = confirmAction;
    confirmAction = null;
    action.run();
  }

  let keybindAgents = $derived(prefs.agents.filter((a) => a.trigger === "keybind" && a.enabled && a.keybind));
  // Collapsed section ids; Cooking's former Show/Hide preference carries over once.
  function storedCollapsedGroups() {
    const ids = new Set();
    try {
      for (const id of JSON.parse(localStorage.getItem("cockpit:collapsed-groups") ?? "[]")) if (typeof id === "string") ids.add(id);
    } catch {}
    if (localStorage.getItem("cockpit:cooking-hidden") === "true") {
      ids.add("cooking");
      localStorage.setItem("cockpit:collapsed-groups", JSON.stringify([...ids]));
    }
    localStorage.removeItem("cockpit:cooking-hidden");
    return ids;
  }
  let collapsedGroups = $state(storedCollapsedGroups());
  let cookingActive = $derived(prefs.cookingSectionEnabled && view === "open");
  // The opt-in Merging / Ready / Open layout: Kitchen, failed merges, and pins show on the row there.
  let statesLayout = $derived(prefs.prGrouping.mode === "states" && view === "open");
  let subgroupVariant = $derived(statesLayout && prefs.prGrouping.variant !== "current" ? prefs.prGrouping.variant : null);

  async function chooseSubgroupVariant(variant) {
    try {
      const settings = await saveSettings({ pr_grouping: { ...prefs.prGrouping, variant } });
      prefs.prGrouping = normalizePrGrouping(settings.pr_grouping);
    } catch (error) {
      showFlash(`Couldn't change subgroup style: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // Collapsing hides a section's rows and every nested subsection; the cursor stays on its row when
  // that row remains listed, else moves to the nearest row after it.
  function toggleGroup(id) {
    const before = ordered;
    const at = selected;
    const next = new Set(collapsedGroups);
    if (!next.delete(id)) next.add(id);
    collapsedGroups = next;
    localStorage.setItem("cockpit:collapsed-groups", JSON.stringify([...next]));
    const index = new Map(ordered.map((pr, i) => [prKey(pr), i]));
    const survivor = [...before.slice(at), ...before.slice(0, at).reverse()].find((pr) => index.has(prKey(pr)));
    selected = survivor ? index.get(prKey(survivor)) : 0;
    multiAnchor = null;
  }
  const groupCollapsed = (group) => collapsedGroups.has(group.id);
  const groupUnderCollapsed = (group) => group.ancestors.some((id) => collapsedGroups.has(id));
  let filterOpen = $state(false);
  let groupingSaving = $state(false);
  let filterQuery = $state("");
  let filterInput;
  function storedTimeControls() {
    try {
      const stored = JSON.parse(localStorage.getItem("cockpit:queue-time") ?? "{}");
      const custom = typeof stored?.custom?.from === "string" && typeof stored?.custom?.to === "string" ? stored.custom : null;
      const range = custom && customOpenedRange(custom.from, custom.to).range;
      const opened = OPENED_RANGES.some((option) => option.value === stored?.opened) && (stored.opened !== "custom" || range) ? stored.opened : "all";
      const order = PR_ORDERS.some((option) => option.value === stored?.order) ? stored.order : "queue";
      return { opened, range: opened === "custom" ? range : opened, order, custom: range ? custom : null };
    } catch {
      return { opened: "all", range: "all", order: "queue", custom: null };
    }
  }

  const timeSnapshot = storedTimeControls();
  // Custom edits do not change the applied or saved range until Apply.
  let openedChoice = $state(timeSnapshot.opened);
  let openedRange = $state(timeSnapshot.range);
  let timeOrder = $state(timeSnapshot.order);
  let customFrom = $state(timeSnapshot.custom?.from ?? "");
  let customTo = $state(timeSnapshot.custom?.to ?? "");
  let appliedCustom = $state(timeSnapshot.custom);
  let clock = $state(Date.now());
  const copied = timedFlag(1200);
  let archivedSeq = 0;
  let lastMouseX = -1;
  let lastMouseY = -1;
  function trackMouse(e) {
    lastMouseX = e.screenX;
    lastMouseY = e.screenY;
  }
  function onRowHover(e, index) {
    if (titleEditor) return;
    if (e.screenX === lastMouseX && e.screenY === lastMouseY) return;
    selected = index;
    if (ordered[index]) preloadPr(ordered[index], { urgent: true });
  }
  let showArchived = $state(false);
  let archivedPrs = $state([]);
  let view = $state(location.hash === "#/whiteboard" && prefs.whiteboardEnabled ? "whiteboard" : "open");
  let Whiteboard = $state(null);
  let whiteboardLoadError = $state(null);
  let Agents = $state(null);
  let agentsLoadError = $state(null);
  $effect(() => {
    if (!prefs.agentConversationsEnabled) {
      if (view === "agents") view = "open";
      return;
    }
    const onHash = () => {
      const path = location.hash.split("?")[0];
      if (path === "#/agents") view = "agents";
      else if (view === "agents" && (path === "#/" || path === "" || path === "#/whiteboard")) view = "open";
    };
    onHash();
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  });
  $effect(() => {
    if (!prefs.agentConversationsEnabled || view !== "agents" || Agents) return;
    import("./Agents.svelte").then((module) => { Agents = module.default; }).catch((error) => { agentsLoadError = String(error); });
  });
  $effect(() => {
    if (!prefs.whiteboardEnabled) {
      if (view === "whiteboard") view = "open";
      return;
    }
    if (location.hash === "#/whiteboard" || ((location.hash === "" || location.hash === "#/") && localStorage.getItem("cockpit:list-view") === "whiteboard")) view = "whiteboard";
    const onHash = () => {
      if (location.hash === "#/whiteboard") view = "whiteboard";
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  });
  $effect(() => {
    if (!prefs.whiteboardEnabled || view !== "whiteboard" || Whiteboard) return;
    import("./Whiteboard.svelte").then((module) => { Whiteboard = module.default; }).catch((error) => { whiteboardLoadError = String(error); });
  });
  $effect(() => {
    if (prefs.whiteboardEnabled && view === "whiteboard") localStorage.setItem("cockpit:list-view", "whiteboard");
  });
  let closedPrs = $state([]);
  let closedLoaded = $state(false);
  let closedSeq = 0;
  let allPrs = $state([]);
  let allPrsLoading = $state(false);
  let allPrsError = $state(null);
  let allPrsSeq = 0;
  let allPrsScope = null;
  let allPrsSelectedKey = null;
  let allPrsRepos = $state([]);
  let undo = $state(null);
  const archiveFlash = timedFlag(4000, () => (undo = null));
  let contextMenu = $state(null);
  let reminder = $state(null);

  function openReminder(pr) {
    const href = `#/pr/${pr.repo}/${pr.number}`;
    const row = [...document.querySelectorAll(".inbox a.row")].find((node) => node.getAttribute("href") === href);
    contextMenu = null;
    reminder = { pr, anchor: row ?? { left: 24, bottom: 120 } };
  }

  function closeReminder() {
    reminder = null;
    scrollSelectedIntoView(true);
  }

  function chooseReminder(remindAt) {
    if (!reminder || !remindLater(reminder.pr, remindAt)) return false;
    multiAnchor = null;
    closeReminder();
    return true;
  }
  let contextMenuRequest = 0;
  let titleEditor = $state(null);
  $effect(() => {
    if (!prefs.groupDragEnabled) titleEditor = null;
  });
  let lastG = 0;
  // Row thumbnails mount one task after the list's first paint, so opening the queue never waits on them;
  // each row reserves the deck's width up front, so nothing shifts when they arrive. A cold open has no
  // rows until the inbox answers, so the wait starts with the first rows.
  let mediaReady = $state(false);
  $effect(() => {
    if (mediaReady || !ordered.length) return;
    let timer;
    const frame = requestAnimationFrame(() => (timer = setTimeout(() => (mediaReady = true))));
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  });

  let queueList = $state();
  // Media stacks share one delegated overlay, so a row's link href is what names its PR.
  function prForMedia(stack) {
    const match = stack.closest("a.row")?.getAttribute("href")?.match(/^#\/pr\/([^/]+\/[^/]+)\/(\d+)$/);
    return match ? (ordered.find((pr) => pr.repo === match[1] && pr.number === Number(match[2])) ?? null) : null;
  }

  function openContextMenu(event, pr) {
    event.preventDefault();
    contextMenu = { pr, anchor: event.currentTarget, pointer: { x: event.clientX, y: event.clientY }, request: ++contextMenuRequest };
  }

  function inboxRowActions(pr) {
    return prRowActions(pr, {
      view,
      archived: isArchived(pr),
      approvalEnabled: prefs.safeMergeApprovalEnabled,
      renameDisabled: !!titleEditor?.saving || !!retitles[prKey(pr)],
      open: (target) => { location.hash = `#/pr/${target.repo}/${target.number}`; },
      github: openGithub,
      rename: prefs.groupDragEnabled ? startRename : null,
      pin: togglePinned,
      clearReady,
      clearMerging,
      approve: (target) => applyGroupMove(target, { approve: !isApproved(target) }),
      archive: archiveFromMenu,
      setAside: putAside,
      remind: openReminder,
      quickActions: true,
      close: closeFromMenu,
    });
  }

  async function clearMerging(pr) {
    try {
      await clearMergingMark(pr.repo, pr.number);
      showFlash(`Cleared the merging mark on #${pr.number}.`);
    } catch (error) {
      showFlash(`Couldn't clear the merging mark on #${pr.number}: ${error instanceof Error ? error.message : String(error)}`);
    }
    await loadInbox();
  }

  async function clearReady(pr) {
    try {
      await clearReviewHandoff(pr.repo, pr.number);
      showFlash(`Cleared marked ready on #${pr.number}.`);
    } catch (error) {
      showFlash(`Couldn't clear marked ready on #${pr.number}: ${error instanceof Error ? error.message : String(error)}`);
    }
    await loadInbox();
  }

  function closeFromMenu(pr) {
    contextMenu = null;
    confirmAction = {
      title: `Close #${pr.number}?`,
      confirmLabel: "Close pull request",
      danger: true,
      run: async () => {
        try {
          await enqueueMutation(pr.repo, pr.number, { kind: "close" });
          showFlash(`Queued closing #${pr.number}.`);
        } catch (error) {
          showFlash(presentMutationError("close pull request", error).message);
        }
      },
    };
  }

  function archiveFromMenu(pr) {
    const archived = isArchived(pr);
    contextMenu = null;
    archive(pr, !archived);
    if (!archived) {
      undo = { repo: pr.repo, number: pr.number };
      archiveFlash.show();
    }
  }
  function storedRepositories() {
    try {
      const parsed = JSON.parse(localStorage.getItem("cockpit:repository-scope") ?? "[]");
      return Array.isArray(parsed) ? parsed.filter((repo) => typeof repo === "string" && repo) : [];
    } catch {
      return [];
    }
  }

  const settingsSnapshot = cachedView("settings");
  let savedViews = $state(settingsSnapshot ? cachedSavedViews(settingsSnapshot) : []);
  let configuredRepos = $state(settingsSnapshot ? repoList(settingsSnapshot) : []);
  let finder = $state(null);
  const repositoryActions = [
    { mode: "files", label: "Find file", keys: ["cmd", "p"], icon: "M5 2.5h6l4 4V17.5H5zM11 2.5v4h4" },
    { mode: "search", label: "Search code", keys: ["cmd", "shift", "f"], icon: "m6 5-4 5 4 5m8-10 4 5-4 5m-3-12-2 14" },
    { mode: "explore", label: "Explore files", keys: ["cmd", "shift", "e"], icon: "M2.5 5V3.5h5l2 2h8v11h-15z" },
  ];
  let selectedRepos = $state(storedRepositories());
  const peopleSnapshot = storedPeopleFilter();
  let authorFilter = $state(peopleSnapshot.author);
  let hideDrafts = $state(peopleSnapshot.hideDrafts);
  // The Whiteboard hides the Filters panel, so it keeps every author and draft. A draft qualifier in the query overrides the toggle.
  let effectiveHideDrafts = $derived(hideDrafts && !queryDecidesDrafts(filterQuery));
  let peopleFilter = $derived(view === "whiteboard" ? { author: "all", hideDrafts: false } : { author: authorFilter, hideDrafts: effectiveHideDrafts });
  let peopleFilterActive = $derived(authorFilter !== "all" || effectiveHideDrafts);
  let repoPickerOpen = $state(false);
  let viewOptionsOpen = $state(false);
  let viewOptionsButton;
  let activeViewOptions = $derived(Number(selectedRepos.length > 0) + Number(authorFilter !== "all") + Number(hideDrafts));
  let changedViewOptions = $derived(activeViewOptions + (prefs.queueTimeControlsEnabled ? Number(openedRange !== "all") + Number(timeOrder !== "queue") + Number(view === "open" && prefs.prGrouping.mode !== "status") : 0));
  function storedPeopleFilter() {
    try {
      const stored = JSON.parse(localStorage.getItem("cockpit:queue-people") ?? "{}");
      return { author: typeof stored?.author === "string" && stored.author ? stored.author : "all", hideDrafts: stored?.hideDrafts === true };
    } catch {
      return { author: "all", hideDrafts: false };
    }
  }
  function setPeopleFilter(next) {
    if (next.author !== undefined) authorFilter = next.author;
    if (next.hideDrafts !== undefined) hideDrafts = next.hideDrafts;
    if (authorFilter === "all" && !hideDrafts) localStorage.removeItem("cockpit:queue-people");
    else localStorage.setItem("cockpit:queue-people", JSON.stringify({ author: authorFilter, hideDrafts }));
    selected = 0;
    multiAnchor = null;
  }
  function toggleViewOptions() {
    viewOptionsOpen = !viewOptionsOpen;
    if (!viewOptionsOpen) repoPickerOpen = false;
  }
  let pollIntervalS = $state(Number.isFinite(settingsSnapshot?.poll_interval_s) ? settingsSnapshot.poll_interval_s : 180);
  const inboxMountedAt = Date.now();

  function repoList(settings) {
    return settings.repos.split(",").map((repo) => repo.trim()).filter(Boolean);
  }

  function cachedSavedViews(settings) {
    try {
      return JSON.parse(settings.saved_views || "[]");
    } catch {
      return [];
    }
  }

  async function loadViews() {
    try {
      const settings = await fetchSettings();
      cacheView("settings", settings);
      savedViews = JSON.parse(settings.saved_views || "[]");
      configuredRepos = repoList(settings);
      pollIntervalS = Number.isFinite(settings.poll_interval_s) ? settings.poll_interval_s : 180;
    } catch {
      savedViews = [];
      configuredRepos = [];
    }
  }

  function selectRepositories(repos) {
    selectedRepos = [...repos];
    if (repos.length) localStorage.setItem("cockpit:repository-scope", JSON.stringify(repos));
    else localStorage.removeItem("cockpit:repository-scope");
    selected = 0;
  }

  async function persistViews(views) {
    savedViews = views;
    await saveSettings({ saved_views: JSON.stringify(views) }).catch(() => {});
  }

  function applyView(query) {
    filterQuery = query;
    filterOpen = true;
    selected = 0;
  }

  function saveCurrentView() {
    const query = filterQuery.trim();
    if (!query) return;
    const name = window.prompt("Name this view", query)?.trim();
    if (!name) return;
    persistViews([...savedViews.filter((v) => v.name !== name), { name, query }]);
  }

  function deleteView(name) {
    persistViews(savedViews.filter((v) => v.name !== name));
  }

  function openFilter() {
    filterOpen = true;
    queueMicrotask(() => {
      filterInput?.focus();
      filterInput?.select();
    });
  }

  function closeFilter() {
    filterOpen = false;
    filterQuery = "";
    selected = 0;
    filterInput?.blur();
  }

  let syncing = $derived(loaded && prs.length === 0 && lastPollAt === null);

  // relay pushes bump the server row's head sha, so a mismatch re-warms the cache and the instant paint on open is fresh
  function warmDetails(rows) {
    const keys = rows.filter((pr) => cachedHeadSha(prKey(pr)) !== pr.headSha).map(prKey);
    if (!keys.length) return;
    fetchPrDetails(keys)
      .then((details) => {
        for (const [key, detail] of Object.entries(details)) cacheDetail(key, detail);
      })
      .catch(console.error);
  }

  const loadInbox = coalescedRefresh(async () => {
    try {
      const res = await fetchInbox();
      cacheView("inbox", res);
      const selectedKey = ordered[selected] ? prKey(ordered[selected]) : null;
      prs = res.prs;
      viewerLogin = res.viewerLogin ?? null;
      lastPollAt = res.lastPollAt;
      loaded = true;
      error = null;
      // a background poll can reorder the list mid-navigation; keep the same PR selected, not the same index
      if (view !== "all" && restoreKey !== null) {
        const idx = ordered.findIndex((pr) => prKey(pr) === restoreKey);
        restoreKey = null;
        if (idx >= 0) {
          selected = idx;
          scrollSelectedIntoView();
        }
      } else if (view !== "all" && selectedKey !== null) {
        const idx = ordered.findIndex((pr) => prKey(pr) === selectedKey);
        if (idx >= 0) selected = idx;
      }
      warmDetails(res.prs);
    } catch (e) {
      error = String(e);
    }
  });

  const relayStatusSnapshot = cachedView("relayStatus");
  let relayOkAt = $state(relayStatusSnapshot?.url ? relayStatusSnapshot.lastOkAt : null);
  let relayCovered = $state(Boolean(relayStatusSnapshot?.url) && relayCoverageLive(cachedView("relayCoverage")));

  function relayCoverageLive(coverage) {
    return coverage?.repos != null && Object.values(coverage.repos).some(Boolean);
  }

  async function loadRelayLive() {
    try {
      const status = await fetchRelayStatus();
      cacheView("relayStatus", status);
      if (!status.url) {
        relayOkAt = null;
        relayCovered = false;
        return;
      }
      const coverage = await fetchRelayCoverage();
      cacheView("relayCoverage", coverage);
      relayOkAt = status.lastOkAt;
      relayCovered = relayCoverageLive(coverage);
    } catch {
      relayOkAt = null;
      relayCovered = false;
    }
  }

  $effect(() => {
    loadViews();
  });

  $effect(() => {
    // The inbox stays mounted behind a PR. A direct PR open shouldn't also
    // build the hidden queue and warm all its details while the reader scrolls.
    // Returning to the inbox paints the retained rows and catches up once.
    if (!active) return;
    refreshRevision;
    untrack(() => {
      loadInbox();
      loadRelayLive();
      if (view === "closed") loadClosed();
    });
  });
  $effect(() => {
    if (pollCompletedAt) lastPollAt = pollCompletedAt;
  });

  let now = $state(Date.now());
  $effect(() => {
    if (!active) return;
    now = Date.now();
    const timer = setInterval(() => (now = Date.now()), 1000);
    return () => clearInterval(timer);
  });

  let relayLive = $derived(relayOkAt !== null && now - relayOkAt < 30000 && relayCovered);

  let syncDelayed = $derived.by(() => {
    const lastSync = lastPollAt === null ? inboxMountedAt : new Date(lastPollAt).getTime();
    return loaded && now - lastSync > Math.max(120000, pollIntervalS * 2000);
  });

  let syncAge = $derived.by(() => {
    if (lastPollAt === null) return "not completed yet";
    const secs = Math.max(0, Math.round((now - new Date(lastPollAt).getTime()) / 1000));
    if (secs < 10) return "just now";
    if (secs < 60) return `${secs} seconds ago`;
    if (secs < 3600) return `${Math.floor(secs / 60)} minutes ago`;
    return `${Math.floor(secs / 3600)} hours ago`;
  });

  let pollCadence = $derived(pollIntervalS < 120 ? `${pollIntervalS} seconds` : `${Math.round(pollIntervalS / 60)} minutes`);

  let syncLabel = $derived(lastPollAt === null && !syncDelayed ? "Syncing" : syncDelayed ? "Sync delayed" : relayLive ? "Online" : "Queue synced");

  let syncTitle = $derived.by(() => {
    if (lastPollAt === null) return syncDelayed ? "The first review-queue sync is taking longer than expected." : "Completing the first review-queue sync…";
    if (syncDelayed) return `Review queue last synced ${syncAge}. Expected about every ${pollCadence}.`;
    if (relayLive) return `Live review-queue updates are online. Last full sync completed ${syncAge}. All PRs includes every open pull request in tracked repositories.`;
    return `Review queue synced ${syncAge}. All PRs includes every open pull request in tracked repositories.`;
  });

  async function loadArchived() {
    const seq = ++archivedSeq;
    if (!archivedPrs.length) archivedPrs = cachedView("inbox:archived") ?? [];
    try {
      const res = await fetchInbox(true);
      if (seq === archivedSeq) {
        cacheView("inbox:archived", res.prs);
        archivedPrs = res.prs;
        warmDetails(res.prs);
      }
    } catch {
      if (seq === archivedSeq) archivedPrs = [];
    }
  }


  async function archive(pr, archived) {
    await setArchived(pr.repo, pr.number, archived);
    await loadInbox();
    if (showArchived) await loadArchived();
  }

  function toggleArchived() {
    showArchived = !showArchived;
    if (showArchived) loadArchived();
  }

  async function loadClosed() {
    const seq = ++closedSeq;
    const closedSnapshot = closedLoaded ? null : cachedView("inbox:closed");
    if (closedSnapshot) {
      closedPrs = closedSnapshot;
      closedLoaded = true;
    }
    try {
      const res = await fetchRecentClosed();
      if (seq !== closedSeq) return;
      cacheView("inbox:closed", res.prs);
      // a merge landing mid-navigation prepends a row; keep the same PR selected, not the same index
      const selectedKey = view === "closed" && ordered[selected] ? prKey(ordered[selected]) : null;
      closedPrs = res.prs;
      if (selectedKey !== null) {
        const idx = filteredClosedPrs.findIndex((pr) => prKey(pr) === selectedKey);
        if (idx >= 0) selected = idx;
      }
    } catch {
      if (seq === closedSeq) closedPrs = [];
    } finally {
      if (seq === closedSeq) closedLoaded = true;
    }
  }

  async function loadAllPrs() {
    if (!active || view !== "all") return;
    const repos = [...selectedRepos];
    const scope = JSON.stringify(repos);
    const selectedKey = scope === allPrsScope
      ? restoreKey ?? (visibleAllPrs[selected] ? prKey(visibleAllPrs[selected]) : allPrsSelectedKey)
      : null;
    const seq = ++allPrsSeq;
    const previousScope = allPrsScope;
    allPrsScope = scope;
    allPrsSelectedKey = selectedKey;
    allPrsLoading = true;
    allPrsError = null;
    // A same-scope reload (poll, refresh) keeps the current rows until GitHub answers.
    if (scope !== previousScope) allPrs = cachedView(`allPrs:${scope}`) ?? [];
    try {
      const res = await fetchAllPrs(repos);
      if (seq !== allPrsSeq || !active || view !== "all" || scope !== JSON.stringify(selectedRepos)) return;
      cacheView(`allPrs:${scope}`, res.prs);
      allPrs = res.prs;
      allPrsRepos = [...new Set([...allPrsRepos, ...res.prs.map((pr) => pr.repo)])];
      restoreKey = null;
      const index = selectedKey === null ? -1 : visibleAllPrs.findIndex((pr) => prKey(pr) === selectedKey);
      selected = Math.max(0, index);
      allPrsSelectedKey = visibleAllPrs[selected] ? prKey(visibleAllPrs[selected]) : null;
      scrollSelectedIntoView();
    } catch (e) {
      if (seq === allPrsSeq && active && view === "all" && scope === JSON.stringify(selectedRepos)) {
        allPrsError = e instanceof Error ? e.message : String(e);
      }
    } finally {
      if (seq === allPrsSeq) allPrsLoading = false;
    }
  }

  $effect(() => {
    if (!active || view !== "all") return;
    selectedRepos;
    refreshRevision;
    pollCompletedAt;
    untrack(loadAllPrs);
    return () => { allPrsSeq++; };
  });

  function showView(next) {
    if (view === next) return;
    titleEditor = null;
    view = next;
    if (prefs.whiteboardEnabled) localStorage.setItem("cockpit:list-view", next);
    if (next === "whiteboard") location.hash = "#/whiteboard";
    else if (next === "agents") location.hash = "#/agents";
    else if (location.hash === "#/whiteboard" || location.hash.split("?")[0] === "#/agents") location.hash = "#/";
    selected = 0;
    restoreKey = null;
    allPrsSelectedKey = null;
    multiAnchor = null;
    if (next === "closed") loadClosed();
  }


  // state:closed / state:merged queries reach pr_index history, which only the server can merge — fetch (debounced) instead of filtering the open inbox locally
  let historyPrs = $state([]);
  let historyQuery = $state("");
  let historyLoading = $state(false);
  let historySeq = 0;
  let historyRevision = $state(0);

  $effect(() => {
    const q = filterQuery.trim();
    historyRevision;
    if (!wantsHistory(q)) {
      historyLoading = false;
      return;
    }
    historyLoading = true;
    const seq = ++historySeq;
    const timer = setTimeout(async () => {
      try {
        const res = await fetchInbox(false, q);
        if (seq !== historySeq) return;
        historyPrs = res.prs;
        historyQuery = q;
      } catch {
        if (seq === historySeq) historyPrs = [];
      } finally {
        if (seq === historySeq) historyLoading = false;
      }
    }, 250);
    return () => clearTimeout(timer);
  });

  // The Whiteboard reads `groups` too, so it never sees the date filter or timestamp order.
  let timeControlsActive = $derived(prefs.queueTimeControlsEnabled && view !== "whiteboard");
  let openedFilter = $derived(timeControlsActive ? openedBounds(openedRange, clock) : null);
  let listOrder = $derived(timeControlsActive ? timeOrder : "queue");
  let customDraft = $derived(customOpenedRange(customFrom, customTo));
  let customApplied = $derived(appliedCustom !== null && typeof openedRange === "object" && appliedCustom.from === customFrom && appliedCustom.to === customTo);
  let appliedRangeLabel = $derived(typeof openedRange === "object"
    ? `${appliedCustom.from ? new Date(appliedCustom.from).toLocaleString() : "Any time"} – ${appliedCustom.to ? new Date(appliedCustom.to).toLocaleString() : "Any time"}`
    : OPENED_RANGES.find((option) => option.value === openedRange).label);

  $effect(() => {
    localStorage.setItem("cockpit:queue-time", JSON.stringify({
      opened: typeof openedRange === "object" ? "custom" : openedRange,
      order: timeOrder,
      custom: appliedCustom,
    }));
  });

  // Rolling presets re-evaluate once a minute; the clock runs only while one is applied.
  $effect(() => {
    if (!active || !timeControlsActive || !isRollingRange(openedRange)) return;
    clock = Date.now();
    const timer = setInterval(() => { clock = Date.now(); }, 60_000);
    return () => clearInterval(timer);
  });

  function chooseOpened(value) {
    openedChoice = value;
    if (value === "custom") return;
    clock = Date.now();
    openedRange = value;
    selected = 0;
    multiAnchor = null;
  }

  function chooseOrder(value) {
    timeOrder = value;
    selected = 0;
    multiAnchor = null;
  }

  async function chooseGrouping(mode, select) {
    groupingSaving = true;
    try {
      const settings = await saveSettings({ pr_grouping: { ...prefs.prGrouping, mode } });
      prefs.prGrouping = normalizePrGrouping(settings.pr_grouping);
      selected = 0;
      multiAnchor = null;
    } catch (error) {
      select.value = prefs.prGrouping.mode;
      showFlash(`Couldn't change grouping: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      groupingSaving = false;
    }
  }

  function applyCustomRange(event) {
    event.preventDefault();
    const { range } = customDraft;
    if (!range) return;
    appliedCustom = { from: customFrom, to: customTo };
    openedRange = range;
    selected = 0;
    multiAnchor = null;
  }

  let historyActive = $derived(wantsHistory(filterQuery) && historyQuery === filterQuery.trim() && !historyLoading);
  let queryFilteredPrs = $derived(wantsHistory(filterQuery) ? (historyQuery === filterQuery.trim() ? historyPrs : []) : filterPrs(prs, filterQuery, { archived: showArchived, viewer: viewerLogin }));
  let availableRepos = $derived(availableRepositories(view === "all" ? [...configuredRepos, ...allPrsRepos, ...selectedRepos] : configuredRepos, prs, archivedPrs, closedPrs));
  let scopedPrs = $derived(filterByAuthorAndDraft(filterByRepositories(queryFilteredPrs.filter((pr) => !isSetAside(pr)), selectedRepos), peopleFilter, viewerLogin));
  let filteredPrs = $derived(filterByOpened(scopedPrs, openedFilter));
  let scopedClosedPrs = $derived(filterByAuthorAndDraft(filterByRepositories(closedPrs.filter((pr) => !isSetAside(pr)), selectedRepos), peopleFilter, viewerLogin));
  let authorOptions = $derived(availableAuthors(view === "all" ? allPrs : view === "closed" ? closedPrs : prs, authorFilter === "all" || authorFilter === "me" ? [] : [{ author: authorFilter }]));
  let filteredClosedPrs = $derived(sortPrs(orderQueueUnits(filterByOpened(scopedClosedPrs, openedFilter)), listOrder));
  let actionsHref = $derived.by(() => {
    const params = new URLSearchParams();
    if (selectedRepos.length === 0) params.append("repo", "");
    else for (const repo of selectedRepos) params.append("repo", repo);
    return `#/actions?${params}`;
  });
  let activeView = $derived(savedViews.find((v) => v.query === filterQuery.trim())?.name ?? null);

  // history views can't be counted from the open inbox; show the live count only while applied, else a placeholder
  function viewCount(v) {
    if (wantsHistory(v.query)) return activeView === v.name && historyActive ? historyPrs.filter((pr) => !isSetAside(pr)).length : "–";
    return countMatches(prs.filter((pr) => !isSetAside(pr)), v.query, { archived: showArchived, viewer: viewerLogin });
  }


  let stack = $derived(prStack(filteredPrs));

  // In the states layout a stack follows its root only within the root's own state.
  function topUnit(pr) {
    if (!statesLayout) return topUnitOf(stack, pr);
    const state = prState(pr, groupOptions);
    return topUnitOf(stack, pr, (parent) => prState(parent, groupOptions) === state);
  }

  $effect(() => {
    if (prefs.prGrouping.mode !== "manual") return;
    syncAssignments();
    window.addEventListener("storage", onAssignmentStorage);
    return () => window.removeEventListener("storage", onAssignmentStorage);
  });

  let groupOptions = $derived({
    stack,
    grouping: prefs.prGrouping,
    assignments: assignments.values,
    viewerLogin,
    cooking: cookingActive,
    readyReview: view === "open",
    safeMergeApproval: prefs.safeMergeApprovalEnabled,
  });

  // A PR's section as listed: the states layout may list a lone PR in its parent group, so membership
  // comes from the sections. `groupId` reads the layout without drag reveals, which depend on it.
  const sectionIds = (list) => new Map(list.flatMap((group) => group.items.flatMap((item) => item.pr ? [[prKey(item.pr), group.id]] : [])));
  function groupId(pr) {
    return baseSectionOf.get(prKey(pr)) ?? inboxGroupId(pr, groupOptions);
  }
  function listedGroupId(pr) {
    return sectionOf.get(prKey(pr)) ?? groupId(pr);
  }

  function moveToGroup(pr, value, select) {
    const key = prKey(pr);
    if (assignPr(prKey(topUnit(pr)), value)) {
      selected = Math.max(0, ordered.findIndex((item) => prKey(item) === key));
      scrollSelectedIntoView();
    } else select.value = assignments.values[prKey(topUnit(pr))] ?? "";
  }

  // An active drag also shows the empty sections it could land in; feature mode offers only scopes that
  // already exist, plus Other.
  let baseGroups = $derived(inboxGroups(filteredPrs, { ...groupOptions, listOrder }));
  let baseSectionOf = $derived(sectionIds(baseGroups));
  let groups = $derived(revealKey !== null && revealKey === dragKey ? inboxGroups(filteredPrs, {
    ...groupOptions,
    listOrder,
    reveal: (id) => dropPlan(dragKey, id) !== null,
  }) : baseGroups);
  let sectionOf = $derived(sectionIds(groups));
  let groupTree = $derived(subgroupVariant === "c3" ? Map.groupBy(groups, (group) => group.ancestors.at(-1)) : null);

  let openOrdered = $derived(groups.filter((g) => !groupCollapsed(g) && !groupUnderCollapsed(g)).flatMap((g) => g.items.filter((i) => i.pr).map((i) => i.pr)));

  // Warm the first rows in idle time; hover or j/k prioritizes any other PR immediately.
  $effect(() => {
    if (!active || view !== "open") return;
    const rows = openOrdered.slice(0, 8);
    untrack(() => {
      for (const pr of rows) preloadPr(pr);
    });
  });
  let initialCursor = true;
  $effect(() => {
    const index = selected;
    if (initialCursor) {
      initialCursor = false;
      return;
    }
    untrack(() => {
      if (active && ordered[index]) preloadPr(ordered[index], { urgent: true });
    });
  });

  let dragKey = $state(null);
  // Chromium cancels a native drag whose source moves during dragstart, so empty destinations
  // appear only once the drag is under way.
  let revealKey = $state(null);
  let dropHint = $state(null);
  let rankBusy = new Set();

  async function applyRank(pr, position) {
    const key = prKey(pr);
    if (rankBusy.has(key)) return;
    rankBusy.add(key);
    const target = prs.find((p) => prKey(p) === prKey(pr));
    if (target) {
      target.rank = position;
      prs = [...prs];
      queueMicrotask(() => {
        const index = ordered.findIndex((candidate) => prKey(candidate) === key);
        if (index >= 0) selected = index;
      });
    }
    try {
      await reorderPr(pr.repo, pr.number, position);
    } catch {
      showFlash(`Couldn't ${position === null ? "unpin" : "pin"} #${pr.number}.`);
    } finally {
      await loadInbox();
      rankBusy.delete(key);
    }
  }

  function nextPinRank() {
    return Math.max(-1, ...prs.map((item) => item.rank).filter((rank) => rank != null)) + 1;
  }

  function togglePinned(pr) {
    applyRank(pr, pr.rank != null ? null : nextPinRank());
  }

  function isApproved(pr) {
    return isApprovedForSafeMerge(pr, prefs.safeMergeApprovalEnabled);
  }

  // Section moves change only authoritative state: nothing is drawn in the destination until the
  // server confirms it, and a queued rename reaches the new group only once GitHub accepts the title.
  async function applyGroupMove(pr, plan, position = null) {
    const key = prKey(pr);
    if (rankBusy.has(key)) return;
    rankBusy.add(key);
    try {
      // Revocation lands first: if it fails, nothing else about the PR changes while consent stays live.
      if (plan.title) await queueRetitle(pr, plan.title, plan.approve === false);
      else if (plan.approve === false) await setMergeApproval(pr.repo, pr.number, false);
      if (plan.assignment !== undefined && !assignPr(prKey(topUnit(pr)), plan.assignment)) return;
      if (plan.approve === true) await setMergeApproval(pr.repo, pr.number, true);
      if (plan.pin !== undefined) await reorderPr(pr.repo, pr.number, plan.pin ? (position ?? nextPinRank()) : null);
    } catch (error) {
      showFlash(`Couldn't update #${pr.number}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      restoreKey = key;
      await loadInbox();
      rankBusy.delete(key);
    }
  }

  function startRename(pr) {
    contextMenu = null;
    const index = ordered.findIndex((item) => prKey(item) === prKey(pr));
    if (index !== -1) selected = index;
    titleEditor = { pr, draft: pr.title, saving: false };
  }

  function focusTitleInput(node) {
    node.focus();
    node.select();
  }

  async function saveRename(event) {
    event.preventDefault();
    const editor = titleEditor;
    const title = editor.draft.trim();
    const key = prKey(editor.pr);
    if (!title || editor.saving || rankBusy.has(key)) return;
    if (title === editor.pr.title) {
      titleEditor = null;
      return;
    }
    editor.saving = true;
    rankBusy.add(key);
    try {
      await queueRetitle(editor.pr, title, false);
      if (titleEditor === editor) titleEditor = null;
      await loadInbox();
    } catch (error) {
      showFlash(`Couldn't rename #${editor.pr.number}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      editor.saving = false;
      rankBusy.delete(key);
    }
  }

  async function queueRetitle(pr, title, revokeApproval) {
    const key = prKey(pr);
    const previousTitle = pr.title;
    let submitted;
    const forget = recordUndo(key, async () => {
      const { id } = await submitted;
      // FIFO puts the inverse after the forward write, even while its cache refresh is recovering.
      const restored = await enqueueMutation(pr.repo, pr.number, { kind: "edit-title", title: previousTitle });
      undoneRetitles[id] = { repo: pr.repo, number: pr.number };
      retitles[key] = { id: restored.id, repo: pr.repo, number: pr.number, title: previousTitle, state: "pending", error: null };
    });
    submitted = (async () => {
      if (revokeApproval) await setMergeApproval(pr.repo, pr.number, false);
      if ((await fetchMutations(pr.repo, pr.number)).some((mutation) => mutation.kind === "edit-title")) {
        throw new Error("a title change is already queued");
      }
      const result = await enqueueMutation(pr.repo, pr.number, { kind: "edit-title", title });
      retitles[key] = { id: result.id, repo: pr.repo, number: pr.number, title, state: "pending", error: null };
      return result;
    })();
    try {
      await submitted;
    } catch (error) {
      forget();
      throw error;
    }
  }

  let retitlePolling = false;
  async function pollRetitles() {
    if (retitlePolling) return;
    retitlePolling = true;
    let landed = false;
    try {
      for (const [id, pr] of Object.entries(undoneRetitles)) {
        const rows = await fetchMutations(pr.repo, pr.number).catch(() => null);
        if (!rows) continue;
        const original = rows.find((mutation) => mutation.id === Number(id));
        if (original?.state === "failed") {
          const discarded = await discardMutation(Number(id)).then(() => true, () => false);
          if (!discarded) continue;
        } else if (original) continue;
        delete undoneRetitles[id];
      }
      for (const [key, retitle] of Object.entries(retitles)) {
        if (retitle.state === "failed") continue;
        // An unreachable queue is asked again next tick; only a listed absence means the rename landed.
        const rows = await fetchMutations(retitle.repo, retitle.number).catch(() => null);
        if (!rows || retitles[key]?.id !== retitle.id) continue;
        const row = rows.find((mutation) => mutation.id === retitle.id);
        if (row === undefined) {
          delete retitles[key];
          landed = true;
        } else if (row.state === "failed") retitles[key] = { ...retitle, state: "failed", error: presentMutationError("rename", row.error).message };
      }
    } finally {
      retitlePolling = false;
    }
    if (landed) {
      await loadInbox();
      if (showArchived) await loadArchived();
      if (view === "all") await loadAllPrs();
      else if (view === "closed") await loadClosed();
      else if (wantsHistory(filterQuery)) historyRevision++;
    }
  }

  $effect(() => {
    if (!Object.keys(undoneRetitles).length && !Object.values(retitles).some((retitle) => retitle.state !== "failed")) return;
    const timer = setInterval(pollRetitles, 2000);
    return () => clearInterval(timer);
  });

  async function retryRetitle(key) {
    const retitle = retitles[key];
    try {
      await retryMutation(retitle.id);
      retitles[key] = { ...retitle, state: "pending", error: null };
    } catch (error) {
      showFlash(`Couldn't retry renaming #${retitle.number}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function discardRetitle(key) {
    const retitle = retitles[key];
    try {
      await discardMutation(retitle.id);
      delete retitles[key];
    } catch (error) {
      showFlash(`Couldn't discard renaming #${retitle.number}: ${error instanceof Error ? error.message : String(error)}`);
    }
    await loadInbox();
  }

  // Cross-section drops exist only while group dragging is on, for the dragged row's own section.
  function dropPlan(key, target) {
    const pr = prefs.groupDragEnabled && key ? prs.find((p) => prKey(p) === key) : null;
    if (!pr || [target, groupId(pr)].some((id) => id === "cooking" || id === "burnt" || id === "ready-review")) return null;
    const plan = planGroupDrop({
      from: groupId(pr),
      to: target,
      title: pr.title,
      mode: prefs.prGrouping.mode,
      pinned: pr.rank != null,
      approved: isApproved(pr),
      mergingHeld: pr.autoMergeEnabled === true || pr.markedMerging === true,
      approvalEnabled: prefs.safeMergeApprovalEnabled,
    });
    if (!plan || (plan.approve && !isOpenPr(pr)) || (plan.title && retitles[key])) return null;
    return plan;
  }

  // Drag feedback names every consequence, above all a GitHub rename, before the drop commits it.
  function describeDrop(plan) {
    const parts = [];
    if (plan.approve !== undefined) parts.push(plan.approve ? "Approve for safe merge" : "Revoke safe-merge approval");
    if (plan.pin !== undefined) parts.push(plan.pin ? "Pin" : "Unpin");
    if (plan.assignment !== undefined) parts.push(plan.assignment === null ? "Ungroup" : "Assign group");
    if (plan.title) parts.push(`Rename on GitHub to “${plan.title}”`);
    return parts.join(" · ");
  }

  function onDragStart(e, pr) {
    const key = prKey(pr);
    dragKey = key;
    revealKey = null;
    setTimeout(() => {
      if (dragKey === key) revealKey = key;
    });
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", dragKey);
  }

  function onDragEnd() {
    dragKey = null;
    revealKey = null;
    dropHint = null;
  }

  function onDragOverRow(e, pr) {
    if (!dragKey || prKey(pr) === dragKey) return;
    const target = listedGroupId(pr);
    // Approved and ready-for-review rows have no order of their own, and ranking one there would silently pin it.
    const plan = target === dragGroupId ? null : dropPlan(dragKey, target);
    if (target === dragGroupId ? target === "approved" || target === "ready-review" : prefs.groupDragEnabled && !plan) return;
    e.preventDefault();
    const r = e.currentTarget.getBoundingClientRect();
    const before = e.clientY - r.top < r.height / 2;
    dropHint = { key: prKey(pr), before, target, plan };
  }

  function rankAt(group, dragged, insertIndex) {
    const rest = group.units.filter((p) => prKey(p) !== prKey(dragged));
    const u = rest.filter((p) => p.rank == null).length;
    if (insertIndex < u) return null;
    const ranked = rest.filter((p) => p.rank != null);
    const k = insertIndex - u;
    const L = ranked[k - 1];
    const R = ranked[k];
    if (L && R) return (L.rank + R.rank) / 2;
    if (R) return R.rank - 1;
    if (L) return L.rank + 1;
    return 0;
  }

  function dropAt(dragged, group, insertIndex) {
    applyRank(dragged, rankAt(group, dragged, insertIndex));
  }

  function onDropRow(e, overPr) {
    e.preventDefault();
    const draggedKey = dragKey;
    dragKey = null;
    dropHint = null;
    if (!draggedKey) return;
    const r = e.currentTarget.getBoundingClientRect();
    const before = e.clientY - r.top < r.height / 2;
    const group = groups.find((g) => g.id === listedGroupId(overPr));
    if (!group) return;
    const dragged = group.units.find((p) => prKey(p) === draggedKey);
    const overUnit = topUnit(overPr);
    const rest = group.units.filter((p) => prKey(p) !== draggedKey);
    const j = rest.findIndex((p) => prKey(p) === prKey(overUnit));
    if (!dragged) {
      const plan = dropPlan(draggedKey, group.id);
      const pr = prs.find((p) => prKey(p) === draggedKey);
      if (plan && pr) applyGroupMove(pr, plan, plan.pin && j >= 0 ? rankAt(group, pr, before ? j : j + 1) : null);
      return;
    }
    if (j < 0 || group.id === "approved" || group.id === "ready-review") return;
    dropAt(dragged, group, before ? j : j + 1);
  }

  function onDragOverGroup(e, group) {
    const plan = dropPlan(dragKey, group.id);
    if (!plan) return;
    e.preventDefault();
    dropHint = { key: "header:" + group.id, target: group.id, plan };
  }

  function onDropGroup(e, group) {
    e.preventDefault();
    const draggedKey = dragKey;
    dragKey = null;
    dropHint = null;
    const plan = dropPlan(draggedKey, group.id);
    const pr = prs.find((p) => prKey(p) === draggedKey);
    if (plan && pr) applyGroupMove(pr, plan);
  }

  function onDropDivider(e, group) {
    e.preventDefault();
    const draggedKey = dragKey;
    dragKey = null;
    dropHint = null;
    const dragged = group.units.find((p) => prKey(p) === draggedKey);
    if (!dragged) return;
    const rest = group.units.filter((p) => prKey(p) !== draggedKey);
    dropAt(dragged, group, rest.filter((p) => p.rank == null).length);
  }

  function onDropUnrank(e, group) {
    e.preventDefault();
    const draggedKey = dragKey;
    dragKey = null;
    dropHint = null;
    const dragged = group.units.find((p) => prKey(p) === draggedKey);
    if (dragged) applyRank(dragged, null);
  }

  let dragGroupId = $derived.by(() => {
    if (!dragKey) return null;
    const pr = prs.find((p) => prKey(p) === dragKey);
    return pr ? groupId(pr) : null;
  });
  let scopedAllPrs = $derived(filterByAuthorAndDraft(allPrs.filter((pr) => !isSetAside(pr)), peopleFilter, viewerLogin));
  let visibleAllPrs = $derived(sortPrs(orderQueueUnits(filterByOpened(scopedAllPrs, openedFilter)), listOrder));
  let scopedArchivedPrs = $derived(filterByAuthorAndDraft(archivedPrs.filter((pr) => !isSetAside(pr)), peopleFilter, viewerLogin));
  let visibleArchivedPrs = $derived(sortPrs(filterByOpened(scopedArchivedPrs, openedFilter), listOrder));
  let ordered = $derived(view === "all" ? visibleAllPrs : view === "closed" ? filteredClosedPrs : showArchived ? [...openOrdered, ...visibleArchivedPrs] : openOrdered);
  let archivedSet = $derived(new Set(archivedPrs.map((pr) => prKey(pr))));
  const isArchived = (pr) => archivedSet.has(prKey(pr));
  $effect(() => {
    const snapshots = [...prs, ...allPrs, ...closedPrs, ...archivedPrs];
    untrack(() => reconcileReminders(snapshots));
  });
  $effect(() => {
    if (!active || view === "whiteboard" || view === "agents") reminder = null;
  });
  $effect(() => {
    if (!active || view === "agents" || !loaded) return;
    const sections = new Map(groups.flatMap((group) => group.items.filter((item) => item.pr).map((item) => [prKey(item.pr), group.title])));
    listedPrs.title = activeView ?? (view === "all" ? "All PRs" : view === "closed" ? "Recently merged" : view === "whiteboard" ? "Whiteboard" : "Your queue");
    listedPrs.rows = ordered.map((pr) => ({ pr, section: view === "open" || view === "whiteboard" ? (sections.get(prKey(pr)) ?? (isArchived(pr) ? "Archived" : null)) : null }));
    return () => {
      listedPrs.rows = null;
    };
  });
  $effect(() => {
    if (titleEditor && (!active || !ordered.some((pr) => prKey(pr) === prKey(titleEditor.pr)))) titleEditor = null;
  });

  $effect(() => {
    if (selected > ordered.length - 1) selected = Math.max(0, ordered.length - 1);
  });

  let keyBarKeys = $derived.by(() => {
    if (titleEditor) return [{ key: "enter", label: "save title" }, { key: "esc", label: "cancel" }];
    const pr = ordered[selected];
    const keys = [
      { key: "j / k", label: "move" },
      { key: "⏎", label: "open" },
    ];
    if (pr) keys.push({ key: "b", label: "set aside" });
    if (pr) keys.push({ key: "h", label: "remind me" });
    if (view === "all" || view === "closed") {
      keys.push({ key: "o", label: "github" });
      keys.push({ key: "Tab", label: view === "all" ? "recently merged" : "back to open" });
      return keys;
    }
    if (pr) keys.push({ key: "s", label: pr.rank == null ? "pin" : "unpin" });
    if (pr?.readyForReview === true) keys.push({ key: "n", label: "clear marked ready" });
    if (pr) keys.push({ key: "e", label: isArchived(pr) ? "unarchive" : "archive" });
    keys.push({ key: "A", label: showArchived ? "hide archived" : "archived" });
    keys.push({ key: "Tab", label: "all PRs" });
    if (pr) {
      for (const a of keybindAgents) {
        if (a.id === "fixer") continue;
        if (a.id === "autofix") keys.push({ key: a.keybind, label: multiRange ? "autofix selected" : "autofix" });
        else if (pr.fixerAgentState !== "running") keys.push({ key: a.keybind, label: a.name || "custom agent" });
      }
    }
    keys.push({ key: "⇧J / ⇧K", label: "select range" });
    keys.push({ key: "o", label: "github" });
    return keys;
  });

  function scrollSelectedIntoView(focusRow = false) {
    requestAnimationFrame(() => {
      const row = document.querySelector(".inbox .row.selected");
      if (focusRow && !repoPickerOpen && !reminder) row?.focus({ preventScroll: true });
      row?.scrollIntoView({ block: "nearest" });
    });
  }

  function openGithub(pr) {
    window.open(externalGithubPrUrl(`https://github.com/${pr.repo}/pull/${pr.number}`), "_blank", "noopener");
  }

  let multiRange = $derived(multiAnchor === null ? null : { lo: Math.min(multiAnchor, selected), hi: Math.max(multiAnchor, selected) });

  function autofixIneligible(pr) {
    if (pr.fixerAgentState === "running") return true;
    const gate = mergeGate(pr, pr.ciStatus);
    return gate.action === "merge" && pr.unresolvedCount === 0;
  }

  function openAutofixConfirm() {
    const range = multiRange ?? { lo: selected, hi: selected };
    const targets = ordered.slice(range.lo, range.hi + 1);
    if (!targets.length) return;
    const eligible = targets.filter((pr) => !autofixIneligible(pr));
    if (!eligible.length) {
      multiAnchor = null;
      bulkAutofixFlash.show(targets.length === 1 ? "already green or running — nothing to autofix" : `all ${targets.length} selected already green or running — nothing to autofix`);
      return;
    }
    confirmAction = {
      title: `Arm auto-fix on ${eligible.length} PR${eligible.length > 1 ? "s" : ""}?`,
      confirmLabel: "Arm agent",
      run: submitBulkAutofix,
    };
  }

  async function submitBulkAutofix() {
    const range = multiRange ?? { lo: selected, hi: selected };
    const targets = ordered.slice(range.lo, range.hi + 1);
    multiAnchor = null;
    if (!targets.length) return;
    const eligible = targets.filter((pr) => !autofixIneligible(pr));
    const skipped = targets.length - eligible.length;
    if (!eligible.length) {
      bulkAutofixFlash.show(targets.length === 1 ? "already green or running — nothing to autofix" : `all ${targets.length} selected already green or running — nothing to autofix`);
      return;
    }
    await Promise.allSettled(eligible.map((pr) => autofixAgent(pr.repo, pr.number)));
    bulkAutofixFlash.show(eligible.length === 1 && skipped === 0 ? "autofix armed" : `autofix armed on ${eligible.length}${skipped ? ` · ${skipped} skipped` : ""}`);
    loadInbox();
  }

  function requestCustomAgent(def) {
    confirmAction = {
      title: `Arm the "${def.name || "custom"}" agent on this PR?`,
      confirmLabel: "Arm agent",
      run: () => submitCustom(def),
    };
  }

  async function submitCustom(def) {
    const pr = ordered[selected];
    if (!pr) return;
    try {
      await customAgent(pr.repo, pr.number, def.id);
      bulkAutofixFlash.show(`${def.name || "custom agent"} armed`);
    } catch (e) {
      bulkAutofixFlash.show(e instanceof Error ? e.message : String(e));
    }
    loadInbox();
  }

  $effect(() => {
    if (!active) return;
    function onKey(e) {
      if (e.defaultPrevented || isRecordingShortcut() || reminder) return;
      if (view === "whiteboard" || view === "agents") return;
      if (contextMenu) {
        if (e.key === "Escape") {
          contextMenu = null;
          e.preventDefault();
        }
        return;
      }
      if (titleEditor) {
        if (e.key === "Escape" && !titleEditor.saving) {
          titleEditor = null;
          e.preventDefault();
        }
        return;
      }
      if (repoPickerOpen && e.key !== "r") return;
      if (viewOptionsOpen && e.key === "Escape") {
        viewOptionsOpen = false;
        viewOptionsButton?.focus();
        e.preventDefault();
        return;
      }
      if (e.metaKey && e.key === ",") {
        location.hash = "#/settings";
        e.preventDefault();
        return;
      }
      if (shouldCopyPrUrl(e)) {
        const pr = ordered[selected];
        if (pr) {
          navigator.clipboard.writeText(`https://github.com/${pr.repo}/pull/${pr.number}`).then(() => copied.show("copied GitHub PR URL"), () => {});
        }
        e.preventDefault();
        return;
      }
      if (view !== "all" && e.metaKey && e.key.toLowerCase() === "f") {
        openFilter();
        e.preventDefault();
        return;
      }
      if (e.key === "Escape" && filterOpen) {
        closeFilter();
        e.preventDefault();
        return;
      }
      if (e.key === "Escape" && multiAnchor !== null) {
        multiAnchor = null;
        e.preventDefault();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isTypingTarget(e.target)) return;
      if (e.key === "d" && view !== "whiteboard" && view !== "agents") {
        setPeopleFilter({ hideDrafts: !hideDrafts });
        showFlash(hideDrafts ? "Hiding drafts." : "Showing drafts.");
        e.preventDefault();
        return;
      }
      if (e.key === "r") {
        viewOptionsOpen = true;
        repoPickerOpen = !repoPickerOpen;
        e.preventDefault();
        return;
      }
      if (e.key === "Enter" && e.target.closest?.("button, a")) return;
      if (view !== "all" && e.key === "/") {
        openFilter();
        e.preventDefault();
        return;
      }
      if (view !== "all" && e.key >= "1" && e.key <= "9" && savedViews[Number(e.key) - 1]) {
        applyView(savedViews[Number(e.key) - 1].query);
        e.preventDefault();
        return;
      }
      if (confirmAction) return;
      const pr = ordered[selected];
      if (e.key === "b" && !e.shiftKey) {
        e.preventDefault();
        if (!e.repeat && pr && putAside(pr)) {
          multiAnchor = null;
          scrollSelectedIntoView();
        }
        return;
      }
      if (e.key === "h" && !e.shiftKey) {
        e.preventDefault();
        if (!e.repeat && pr) openReminder(pr);
        return;
      }
      if (e.key === "g" && !e.shiftKey) {
        const now = Date.now();
        if (now - lastG < 400) {
          selected = 0;
          scrollEdge(document.querySelector(".page"), "top");
          lastG = 0;
        } else lastG = now;
        e.preventDefault();
        return;
      }
      if (e.key === "G") {
        selected = ordered.length - 1;
        scrollEdge(document.querySelector(".page"), "bottom");
        e.preventDefault();
        return;
      }
      if (view !== "all" && (e.key === "J" || (e.shiftKey && e.key === "ArrowDown"))) {
        if (multiAnchor === null) multiAnchor = selected;
        selected = Math.min(ordered.length - 1, selected + 1);
        scrollSelectedIntoView(true);
      } else if (view !== "all" && (e.key === "K" || (e.shiftKey && e.key === "ArrowUp"))) {
        if (multiAnchor === null) multiAnchor = selected;
        selected = Math.max(0, selected - 1);
        scrollSelectedIntoView(true);
      } else if (e.key === "j" || e.key === "ArrowDown") {
        multiAnchor = null;
        selected = Math.min(ordered.length - 1, selected + 1);
        scrollSelectedIntoView(true);
      } else if (e.key === "k" || e.key === "ArrowUp") {
        multiAnchor = null;
        selected = Math.max(0, selected - 1);
        scrollSelectedIntoView(true);
      } else if (e.key === "Enter") {
        if (pr) {
          restoreKey = prKey(pr);
          location.hash = `#/pr/${pr.repo}/${pr.number}`;
        }
      } else if (e.key === "o") {
        if (pr) openGithub(pr);
      } else if (view === "open" && e.key === "s") {
        if (pr && !isArchived(pr) && isOpenPr(pr)) togglePinned(pr);
      } else if (view === "open" && e.key === "n") {
        if (pr?.readyForReview === true) clearReady(pr);
      } else if (view === "open" && keybindAgents.some((a) => a.id !== "fixer" && a.keybind === e.key)) {
        const def = keybindAgents.find((a) => a.id !== "fixer" && a.keybind === e.key);
        if (def.id === "autofix") openAutofixConfirm();
        else if (pr && pr.fixerAgentState !== "running") requestCustomAgent(def);
      } else if (view === "open" && e.key === "e") {
        if (pr && isArchived(pr)) {
          archive(pr, false);
        } else if (pr) {
          archive(pr, true);
          undo = { repo: pr.repo, number: pr.number };
          archiveFlash.show();
        }
      } else if (view === "open" && e.key === "z") {
        if (undo) {
          archive(undo, false);
          undo = null;
          archiveFlash.clear();
        }
      } else if (view === "open" && e.key === "A") {
        toggleArchived();
      } else if (e.key === "Tab") {
        const tabs = ["open", "all", "closed"];
        showView(tabs[(tabs.indexOf(view) + (e.shiftKey ? tabs.length - 1 : 1)) % tabs.length]);
      } else {
        return;
      }
      e.preventDefault();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const repoTail = (repo) => repo.split("/")[1] ?? repo;

</script>

<div class="page" class:board-page={view === "whiteboard"} class:agents-page={view === "agents"}>
  <div class="inbox" onmousemove={trackMouse}>
    <header class="head">
      <span class="head-title">{view === "agents" ? "Agents" : "Review queue"}</span>
      <span class="head-right">
        {#if prefs.cookingSectionEnabled}
          <KitchenNotifications {active} {refreshRevision} {pollCompletedAt} />
        {/if}
        <UpdateButton />
        <span
          class="sync-status"
          class:healthy={!syncDelayed && lastPollAt !== null}
          class:delayed={syncDelayed}
          title={syncTitle}
        >
          <span class="sync-dot" aria-hidden="true"></span>
          <strong>{syncLabel}</strong>
        </span>
      </span>
    </header>


    <div class="queue-toolbar">
      <div class="view-tabs" role="tablist" aria-label="List view">
        <button class="view-tab" role="tab" data-event="your-queue" title="Pull requests involving you" aria-selected={view === "open"} class:active={view === "open"} onclick={() => showView("open")}>
          Your queue
          <span class="view-tab-count">{filterByAuthorAndDraft(filterByRepositories(prs.filter((pr) => !isSetAside(pr)), selectedRepos), peopleFilter, viewerLogin).length}</span>
          {#if view === "closed"}<Kbd keys="tab" />{/if}
        </button>
        <button class="view-tab" role="tab" data-event="all-prs" title="Every open pull request in tracked repositories" aria-selected={view === "all"} class:active={view === "all"} onclick={() => showView("all")}>
          All PRs {#if view === "open"}<Kbd keys="tab" />{/if}
        </button>
        <button class="view-tab" role="tab" data-event="recently-merged" aria-selected={view === "closed"} class:active={view === "closed"} onclick={() => showView("closed")}>
          Recently merged {#if view === "all"}<Kbd keys="tab" />{/if}
        </button>
        <a class="view-tab" role="tab" data-event="actions-view" aria-selected="false" href={actionsHref}>Actions</a>
        {#if prefs.agentConversationsEnabled}
          <button class="view-tab" role="tab" data-event="agents-view" aria-selected={view === "agents"} class:active={view === "agents"} onclick={() => showView("agents")}>Agents</button>
        {/if}
        {#if prefs.whiteboardEnabled}
          <button class="view-tab" role="tab" data-event="whiteboard-view" aria-selected={view === "whiteboard"} class:active={view === "whiteboard"} onclick={() => showView("whiteboard")}>Whiteboard</button>
        {/if}
      </div>
      {#if statesLayout && prefs.prGrouping.variant}
        <label class="subgroup-variant">
          <span>Subgroups</span>
          <select class="time-select" aria-label="Subgroup style" data-event="inbox.subgroup-variant" value={prefs.prGrouping.variant} onchange={(event) => chooseSubgroupVariant(event.currentTarget.value)}>
            <option value="current">Current</option>
            <option value="c1">C1 · Lift</option>
            <option value="c2">C2 · Outline</option>
            <option value="c3">C3 · Inset</option>
          </select>
        </label>
      {/if}
      {#if view !== "whiteboard" && view !== "agents"}
      <button class="view-options-toggle" bind:this={viewOptionsButton} aria-expanded={viewOptionsOpen} aria-controls="queue-view-options" title="Filters and view options" onclick={toggleViewOptions}>
        <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M3 5h14M5 10h10M8 15h4" /></svg>
        Filters{#if changedViewOptions}<span class="view-tab-count">{changedViewOptions}</span>{/if}
      </button>
      <div class="queue-filters" id="queue-view-options" hidden={!viewOptionsOpen} role="region" aria-label="Filters and view options">
      {#if prefs.queueTimeControlsEnabled}
        <div class="time-controls">
          <label class="time-field">
            <span class="time-field-label">Opened</span>
            <select aria-label="Opened" class="time-select" value={openedChoice} onchange={(event) => chooseOpened(event.currentTarget.value)}>
              {#each OPENED_RANGES as option (option.value)}<option value={option.value}>{option.label}</option>{/each}
            </select>
          </label>
          <label class="time-field">
            <span class="time-field-label">Order</span>
            <select aria-label="Order" class="time-select" value={timeOrder} onchange={(event) => chooseOrder(event.currentTarget.value)}>
              {#each PR_ORDERS as option (option.value)}<option value={option.value}>{option.label}</option>{/each}
            </select>
          </label>
          {#if view === "open"}
            <label class="time-field">
              <span class="time-field-label">Grouping</span>
              <select aria-label="Grouping" class="time-select" value={prefs.prGrouping.mode} disabled={groupingSaving} onchange={(event) => chooseGrouping(event.currentTarget.value, event.currentTarget)}>
                <option value="status">Status</option>
                <option value="feature">Feature area</option>
                <option value="type">PR type</option>
                <option value="manual">Manual</option>
                <option value="states">Merging / Ready / Open by title</option>
              </select>
            </label>
          {/if}
        </div>
      {/if}
      <div class="time-controls people-controls">
        <label class="time-field">
          <span class="time-field-label">Author</span>
          <select aria-label="Author" class="time-select" value={authorFilter} onchange={(event) => setPeopleFilter({ author: event.currentTarget.value })}>
            <option value="all">All authors</option>
            <option value="me">Only me</option>
            <optgroup label="Person">
              {#each authorOptions as login (login)}<option value={login}>{login}</option>{/each}
            </optgroup>
          </select>
        </label>
        <button class="time-apply drafts-toggle" type="button" aria-pressed={hideDrafts} title="Show or hide draft pull requests" onclick={() => setPeopleFilter({ hideDrafts: !hideDrafts })}>
          {hideDrafts ? "Drafts hidden" : "Drafts shown"}<Kbd keys="d" />
        </button>
      </div>
      <div class="repo-filter">
        <MultiSelectDropdown
          label="Repository"
          options={availableRepos}
          selected={selectedRepos}
          plural="repositories"
          keybind="r"
          bind:open={repoPickerOpen}
          onchange={selectRepositories}
        />
      </div>
    {#if prefs.queueTimeControlsEnabled && openedChoice === "custom"}
      <form class="time-range-row" aria-label="Custom opened range" onsubmit={applyCustomRange}>
        <label class="time-field">
          <span class="time-field-label">From</span>
          <input class="time-input" type="datetime-local" bind:value={customFrom} max={customTo || undefined} />
        </label>
        <label class="time-field">
          <span class="time-field-label">To</span>
          <input class="time-input" type="datetime-local" bind:value={customTo} min={customFrom || undefined} />
        </label>
        <button class="time-apply" type="submit" disabled={!customDraft.range}>Apply</button>
        <span class="time-range-state" role="status">
          {#if customApplied}Applied{:else}{customDraft.error && (customFrom || customTo) ? `${customDraft.error} ` : ""}Using {appliedRangeLabel}.{/if}
        </span>
      </form>
    {/if}
      </div>
      {/if}
    </div>

    {#if view === "agents" && prefs.agentConversationsEnabled}
      {#if Agents}
        <Agents {active} {refreshRevision} />
      {:else if agentsLoadError}
        <div role="alert">Agents could not load: {agentsLoadError} <button onclick={() => location.reload()}>Reload</button></div>
      {:else}<div role="status">Loading agents…</div>{/if}
    {:else if view === "whiteboard" && prefs.whiteboardEnabled}
      {#if Whiteboard}
        <Whiteboard {prs} groups={groups.map((group) => ({ id: group.id, title: group.title, prs: group.items.filter((item) => item.pr).map((item) => item.pr) }))} {viewerLogin} {active} {refreshRevision} />
      {:else if whiteboardLoadError}
        <div role="alert">Whiteboard could not load: {whiteboardLoadError} <button onclick={() => location.reload()}>Reload</button></div>
      {:else}<div role="status">Loading whiteboard…</div>{/if}
    {:else}
    {#if view === "open" && (prefs.prGrouping.mode === "manual" || (!prefs.queueTimeControlsEnabled && prefs.prGrouping.mode !== "status"))}
      <div class="grouping-toolbar">
        {#if !prefs.queueTimeControlsEnabled}
          <a href="#/settings/general">Grouping: {prefs.prGrouping.mode === "manual" ? "Manual" : prefs.prGrouping.mode === "feature" ? "Feature area" : "PR type"}</a>
        {/if}
        {#if prefs.prGrouping.mode === "manual" && ordered[selected] && !isArchived(ordered[selected])}
          {@const target = ordered[selected]}
          {@const root = topUnit(target)}
          {@const assignment = assignments.values[prKey(root)]}
          <label>
            <span>Group #{target.number}{root !== target ? ` (stack #${root.number})` : ""}</span>
            <select aria-label={`Group PR #${target.number}`} value={prefs.prGrouping.groups.some((group) => group.id === assignment) ? assignment : ""} onchange={(event) => moveToGroup(target, event.currentTarget.value, event.currentTarget)}>
              <option value="">Ungrouped</option>
              {#each prefs.prGrouping.groups as group (group.id)}<option value={group.id}>{group.name}</option>{/each}
            </select>
          </label>
        {/if}
      </div>
    {/if}

    {#if filterOpen && view === "open"}
      <div class="filter-row">
        <span class="filter-icon">/</span>
        <input
          bind:this={filterInput}
          bind:value={filterQuery}
          oninput={() => (selected = 0)}
          onkeydown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              const pr = ordered[selected];
              if (pr) {
                restoreKey = prKey(pr);
                location.hash = `#/pr/${pr.repo}/${pr.number}`;
              }
            }
          }}
          placeholder="filter — text, -text, &quot;phrase&quot;, or label: is: author: state: repo: base: head: review:"
          spellcheck="false"
          autocomplete="off"
        />
        <span class="filter-hint">esc to clear</span>
      </div>
    {/if}

    {#snippet rowMedia(pr)}
      {#if pr.media?.length}
        <!-- No title: its native tooltip would cover the hover peek, and "+N" already counts the rest. -->
        <span class="row-media" style:--cards={pr.media.length}>
          {#if mediaReady}
            {#each pr.media as url (url)}<img alt="" width="52" height="32" decoding="async" draggable="false" use:lazyThumbnail={`/api/image?as=tile&url=${encodeURIComponent(url)}`} />{/each}
          {/if}
          {#if pr.mediaCount > pr.media.length}<span class="media-more mono">+{pr.mediaCount - pr.media.length}</span>{/if}
        </span>
      {/if}
    {/snippet}

    {#snippet renameEditor()}
      <form class="row-title-editor" onsubmit={saveRename}>
        <input aria-label="Pull request title" bind:value={titleEditor.draft} disabled={titleEditor.saving} use:focusTitleInput />
        <button type="submit" disabled={!titleEditor.draft.trim() || titleEditor.saving} aria-label="Save pull request title">Save <Kbd keys="enter" /></button>
        <button type="button" disabled={titleEditor.saving} onclick={() => titleEditor = null} aria-label="Cancel renaming pull request">Cancel <Kbd keys="esc" /></button>
      </form>
    {/snippet}

    {#snippet renameStatus(pr)}
      {#if retitles[prKey(pr)]}
        {@const retitle = retitles[prKey(pr)]}
        <div class="row-retitle" role="status">
          <span class="row-retitle-title">Renaming to “{retitle.title}”</span>
          <MutationBadge state={retitle.state} pendingLabel="SAVING…" onRetry={() => retryRetitle(prKey(pr))} onDiscard={() => discardRetitle(prKey(pr))} />
          {#if retitle.error}<span class="row-retitle-error">{retitle.error}</span>{/if}
        </div>
      {/if}
    {/snippet}

    {#snippet row(pr, stacked = false)}
      {@const index = ordered.indexOf(pr)}
      {@const viewedDescription = prefs.descriptionUnreadDots && pr.descriptionDigest ? lastViewed.all[prKey(pr)]?.descriptionDigest : undefined}
      {@const editing = titleEditor && prKey(titleEditor.pr) === prKey(pr)}
      <PrRow
        {pr}
        cooking={cookingActive ? cookingStage(pr) : null}
        burnt={statesLayout && cookingActive && isBurnt(pr)}
        mergeFailedChip={statesLayout && pr.mergeFailed === true}
        mergingChip={!statesLayout && pr.markedMerging === true}
        status={classify(pr, viewerLogin)}
        href={`#/pr/${pr.repo}/${pr.number}`}
        {editing}
        editor={renameEditor}
        media={rowMedia}
        selected={index === selected}
        multiSelected={multiRange && index >= multiRange.lo && index <= multiRange.hi}
        archived={isArchived(pr)}
        {stacked}
        dragging={dragKey === prKey(pr)}
        dropBefore={dropHint?.key === prKey(pr) && dropHint.before}
        dropAfter={dropHint?.key === prKey(pr) && !dropHint.before}
        descriptionChanged={viewedDescription && viewedDescription !== pr.descriptionDigest}
        oncontextmenu={(event) => openContextMenu(event, pr)}
        draggable={!titleEditor && !stacked && !isArchived(pr) && !(cookingActive && !statesLayout && cookingStage(pr))}
        ondragstart={(e) => onDragStart(e, pr)}
        ondragend={onDragEnd}
        ondragover={(e) => onDragOverRow(e, pr)}
        ondrop={(e) => onDropRow(e, pr)}
        onmouseenter={(e) => onRowHover(e, index)}
        onclick={() => (restoreKey = prKey(pr))}
      >
        {#snippet keys()}{#if index === selected && !editing}<Kbd keys="s" label={pr.rank == null ? "Pin" : "Unpin"} /><Kbd keys="enter" />{/if}{/snippet}
      </PrRow>
      {@render renameStatus(pr)}
    {/snippet}

    {#snippet groupBody(group)}
      {#if dragGroupId === group.id && group.unrankedCount === 0 && group.id !== "approved"}
        <div
          class="unrank-zone"
          class:drop-active={dropHint?.key === "unrank:" + group.id}
          role="button"
          tabindex="-1"
          ondragover={(e) => {
            e.preventDefault();
            dropHint = { key: "unrank:" + group.id };
          }}
          ondrop={(e) => onDropUnrank(e, group)}
        >
          Drop here to unpin
        </div>
      {/if}
      {#each group.items as item (item.divider ? group.id + ":div" : prKey(item.pr))}
        {#if item.divider}
          {#if group.id !== "pinned" && group.id !== "merge-failed" && group.id !== "approved" && group.id !== "burnt"}
            <div
              class="rank-divider"
              class:drop-active={dropHint?.key === "div:" + group.id}
              role="separator"
              ondragover={(e) => {
                if (dragKey) {
                  e.preventDefault();
                  dropHint = { key: "div:" + group.id, before: false };
                }
              }}
              ondrop={(e) => onDropDivider(e, group)}
            >
              <span class="rank-divider-label">Pinned</span>
            </div>
          {/if}
        {:else}
          {@render row(item.pr, item.stacked)}
        {/if}
      {/each}
    {/snippet}

    {#snippet closedRow(pr)}
      {@const index = ordered.indexOf(pr)}
      {@const editing = titleEditor && prKey(titleEditor.pr) === prKey(pr)}
      <PrRow
        {pr}
        status={classify(pr, viewerLogin)}
        href={`#/pr/${pr.repo}/${pr.number}`}
        age={pr.terminalAt}
        ageTitle={pr.terminalAt}
        {editing}
        editor={renameEditor}
        media={rowMedia}
        selected={index === selected}
        onmouseenter={(e) => onRowHover(e, index)}
        oncontextmenu={(event) => openContextMenu(event, pr)}
      >
        {#snippet meta()}
          <span class="num">#{pr.number}</span>
          <span class="sep">·</span>
          <span>{repoTail(pr.repo)}</span>
          <span class="sep">·</span>
          <span>{pr.author}</span>
        {/snippet}
        {#snippet keys()}{#if index === selected && !editing}<Kbd keys="enter" />{/if}{/snippet}
      </PrRow>
      {@render renameStatus(pr)}
    {/snippet}

    {#snippet allPrRow(pr, index)}
      {@const editing = titleEditor && prKey(titleEditor.pr) === prKey(pr)}
      <PrRow
        {pr}
        status={{ tone: "wait" }}
        href={`#/pr/${pr.repo}/${pr.number}`}
        ageTitle={pr.updatedAt}
        {editing}
        editor={renameEditor}
        media={rowMedia}
        selected={index === selected}
        onmouseenter={(e) => onRowHover(e, index)}
        onclick={() => (restoreKey = prKey(pr))}
        oncontextmenu={(event) => openContextMenu(event, pr)}
      >
        {#snippet badge()}<span class="cow-badge-slot"><span class="cow-badge wait">Open</span></span>{/snippet}
        {#snippet meta()}
          <span class="num">#{pr.number}</span>
          <span class="sep">·</span>
          <span title={pr.repo}>{repoTail(pr.repo)}</span>
          <span class="sep">·</span>
          <span>{pr.author}</span>
        {/snippet}
        {#snippet keys()}{#if index === selected && !editing}<Kbd keys="enter" />{/if}{/snippet}
      </PrRow>
      {@render renameStatus(pr)}
    {/snippet}

    <div class="inbox-layout">
      <div class="queue-list" data-cards={subgroupVariant} bind:this={queueList}>
        {#if view === "all"}
          {#if allPrsError}
            <div class="empty" role="alert">
              <div>Couldn't load all PRs: {allPrsError}</div>
              <button class="view-save" type="button" onclick={loadAllPrs}>Retry</button>
            </div>
          {:else if allPrsLoading && allPrs.length === 0}
            <div class="empty" role="status">Loading all PRs…</div>
          {:else if visibleAllPrs.length === 0 && openedFilter && scopedAllPrs.length > 0}
            <div class="empty">No PRs match this time range</div>
          {:else if visibleAllPrs.length === 0 && peopleFilterActive}
            <div class="empty">No pull requests match the author and draft filters.</div>
          {:else if visibleAllPrs.length === 0}
            <div class="empty">No open pull requests in {selectedRepos.length ? "the selected" : "tracked"} repositories</div>
          {:else}
            <section class="queue-group" aria-label="All open pull requests">
              <div class="group-body">
                {#each visibleAllPrs as pr, index (prKey(pr))}{@render allPrRow(pr, index)}{/each}
              </div>
            </section>
          {/if}
        {:else if view === "closed"}
          {#if !closedLoaded}
            <div class="empty">Loading recent merges…</div>
          {:else if closedPrs.length === 0}
            <div class="empty">Nothing merged or closed yet</div>
          {:else if scopedClosedPrs.length === 0}
            <div class="empty">{peopleFilterActive ? "Nothing merged or closed matches the current filters" : "Nothing merged or closed in the selected repositories"}</div>
          {:else if filteredClosedPrs.length === 0}
            <div class="empty">No PRs match this time range</div>
          {/if}
          <section class="queue-group">
            <div class="group-body">
              {#each filteredClosedPrs as pr (prKey(pr))}{@render closedRow(pr)}{/each}
            </div>
          </section>
        {:else}
          {#if error}
            <div class="empty">{error}</div>
          {:else if syncing}
            <div class="empty">Syncing with GitHub…</div>
          {:else if loaded && prs.length === 0}
            <div class="empty">No open pull requests involving you. Use All PRs to see every tracked repository.</div>
          {:else if !filterQuery && scopedPrs.length === 0 && prs.some(isSetAside)}
            <div class="empty">You’re all caught up here. Your set-aside PRs are in the tray.</div>
          {:else if selectedRepos.length && scopedPrs.length === 0 && (!filterQuery.trim() || queryFilteredPrs.length > 0)}
            <div class="empty">No pull requests involving you in the selected repositories. Use All PRs to see every open pull request.</div>
          {:else if peopleFilterActive && scopedPrs.length === 0 && (!filterQuery.trim() || queryFilteredPrs.length > 0)}
            <div class="empty">No pull requests match the author and draft filters.</div>
          {:else if wantsHistory(filterQuery) && !historyActive}
            <div class="empty">Searching history…</div>
          {:else if filterQuery && scopedPrs.length === 0}
            <div class="empty">No matches for “{filterQuery}”</div>
          {:else if openedFilter && filteredPrs.length === 0}
            <div class="empty">No PRs match this time range</div>
          {/if}

          {#snippet queueGroup(group)}
            {@const collapsed = groupCollapsed(group)}
            {@const bodyId = group.id === "cooking" ? "cooking-prs" : `group-prs-${group.id}`}
            {#if !groupUnderCollapsed(group)}
              <section class="queue-group" class:subgroup={group.depth > 0} class:state-section={statesLayout && group.depth === 0} data-state={statesLayout && group.depth === 0 ? group.id : undefined} data-kind={subgroupVariant ? group.path?.[0] : undefined} class:collapsed style:--depth={group.depth}>
                <div
                  class="group-label"
                  class:drop-active={dropHint?.key === "header:" + group.id}
                  role="presentation"
                  ondragover={(e) => onDragOverGroup(e, group)}
                  ondrop={(e) => onDropGroup(e, group)}
                >
                  {#if group.id === "cooking"}
                    <button class="cooking-toggle" aria-expanded={!collapsed} aria-controls={bodyId} onclick={() => toggleGroup(group.id)}>
                      <span class="cooking-indicator" aria-hidden="true"></span>
                      <span>{group.title}</span>
                      <span class="group-count">{group.total}</span>
                      <span class="cooking-description">Kitchen labels</span>
                      <span class="cooking-action">{collapsed ? "Show" : "Hide"} <span aria-hidden="true">{collapsed ? "▸" : "▾"}</span></span>
                    </button>
                  {:else}
                    <button class="group-toggle" type="button" aria-expanded={!collapsed} aria-controls={collapsed ? undefined : bodyId} aria-label={subgroupVariant ? `${group.title}, ${group.total} pull request${group.total === 1 ? "" : "s"}` : undefined} title={group.title} data-event="inbox.group-collapse" onclick={() => toggleGroup(group.id)}>
                      <span class="group-chevron" aria-hidden="true"></span>
                      {#if subgroupVariant && group.path}
                        <span class="group-name">
                          {#if group.path.length > 1}
                            <span class="path-parents">
                              {#each group.path as segment, i}
                                {#if i === 0}<span class="group-kind">{segment}</span>{:else if i < group.path.length - 1}<span class="path-separator"></span>{segment}{/if}
                              {/each}
                            </span>
                            <span class="path-separator"></span>
                          {/if}
                          <span class="path-leaf" class:group-kind={group.path.length === 1}>{group.path.at(-1)}</span>
                        </span>
                      {:else}
                        <span>{group.label}</span>
                      {/if}
                      {#if subgroupVariant}<span class="group-count">{group.total}</span>{/if}
                    </button>
                  {/if}
                  {#if dropHint?.plan && dropHint.target === group.id}<span class="drop-preview">{describeDrop(dropHint.plan)}</span>{/if}
                  {#if group.id !== "cooking" && !subgroupVariant}<span class="group-count">{group.total}</span>{/if}
                </div>
                {#if !collapsed}
                  <div class="group-body" id={bodyId}>
                    {@render groupBody(group)}
                    {#if groupTree?.has(group.id)}
                      {#each groupTree.get(group.id) as child (child.id)}{@render queueGroup(child)}{/each}
                    {/if}
                  </div>
                {/if}
              </section>
            {/if}
          {/snippet}
          {#each groupTree?.get(undefined) ?? groups as group (group.id)}
            {@render queueGroup(group)}
          {/each}

          {#if showArchived}
            <section class="queue-group archived-group">
              <div class="group-label archived-label"><span>Archived</span><span class="group-count">{visibleArchivedPrs.length}</span></div>
              <div class="group-body">
                {#if visibleArchivedPrs.length === 0 && openedFilter && scopedArchivedPrs.length > 0}
                  <div class="empty">No PRs match this time range</div>
                {:else if visibleArchivedPrs.length === 0}
                  <div class="empty">Nothing archived</div>
                {/if}
                {#each visibleArchivedPrs as pr (prKey(pr))}{@render row(pr)}{/each}
              </div>
            </section>
          {/if}
        {/if}
      </div>

      <aside class="queue-sidecar">
        <section class="side-panel quick-actions-panel">
          <div class="side-panel-head"><span>Quick actions</span></div>
          <button class="quick-action" type="button" onclick={onFindPr}>
            <span class="quick-action-icon" aria-hidden="true">
              <svg viewBox="0 0 20 20" fill="none">
                <circle cx="8.75" cy="8.75" r="4.75"></circle>
                <path d="m12.25 12.25 3.5 3.5"></path>
              </svg>
            </span>
            <span class="quick-action-label">Find a pull request</span>
            <span class="quick-action-shortcut"><Kbd keys={["cmd", "k"]} label="Command K" /></span>
          </button>
          {#if prefs.fileFinderEnabled}
            {#each repositoryActions as action}
              <button class="quick-action" type="button" onclick={() => finder?.start(action.mode)}>
                <span class="quick-action-icon" aria-hidden="true"><svg viewBox="0 0 20 20" fill="none"><path d={action.icon}></path></svg></span>
                <span class="quick-action-label">{action.label}</span>
                <span class="quick-action-shortcut"><Kbd keys={action.keys} /></span>
              </button>
            {/each}
          {/if}
          {#if view === "open"}
            <button class="quick-action" type="button" onclick={openFilter}>
              <span class="quick-action-icon" aria-hidden="true">
                <svg viewBox="0 0 20 20" fill="none">
                  <path d="M3.25 5.25h13.5M5.75 10h8.5M8.25 14.75h3.5"></path>
                </svg>
              </span>
              <span class="quick-action-label">Filter this queue</span>
              <span class="quick-action-shortcut">{#if !filterOpen}<Kbd keys={["/"]} label="Slash" />{/if}</span>
            </button>
            <button class="quick-action" type="button" onclick={toggleArchived}>
              <span class="quick-action-icon" aria-hidden="true">
                <svg viewBox="0 0 20 20" fill="none">
                  <path d="M4.25 7.25v8.5h11.5v-8.5M3.5 4.25h13v3h-13zM8 10.25h4"></path>
                </svg>
              </span>
              <span class="quick-action-label">{showArchived ? "Hide archived" : "Show archived"}</span>
              <span class="quick-action-shortcut">{#if !filterOpen}<Kbd keys="a" label="A" />{/if}</span>
            </button>
          {/if}
        </section>

        {#if view !== "all" && loaded && prs.length > 0 && savedViews.length > 0}
          <section class="side-panel saved-views">
            <div class="side-panel-head"><span>Saved views</span></div>
            <div class="view-item" class:active={!filterQuery.trim()}>
              <button class="view-apply" onclick={() => (filterQuery = "")}>
                <span class="view-name">All</span>
                <span class="view-count">{prs.filter((pr) => !isSetAside(pr)).length}</span>
              </button>
            </div>
            {#each savedViews as v, i (v.name)}
              <div class="view-item" class:active={activeView === v.name}>
                <button class="view-apply" data-event="apply-view" onclick={() => applyView(v.query)}>
                  {#if !filterOpen && i < 9 && activeView !== v.name}<Kbd keys={`${i + 1}`} />{/if}
                  <span class="view-name" title={v.query}>{v.name}</span>
                  <span class="view-count">{viewCount(v)}</span>
                </button>
                <button class="view-del" title="Delete view" aria-label="Delete view" onclick={() => deleteView(v.name)}>×</button>
              </div>
            {/each}
            {#if filterQuery.trim() && !activeView}
              <button class="view-save" onclick={saveCurrentView}>+ Save current filter</button>
            {/if}
          </section>
        {/if}
      </aside>
    </div>
    {/if}
  </div>
</div>
<RowMediaOverlay list={queueList} prFor={prForMedia} />
{#if prefs.fileFinderEnabled}<InboxFinder bind:this={finder} repos={configuredRepos} preferredRepo={ordered[selected]?.repo ?? (selectedRepos.length === 1 ? selectedRepos[0] : null)} {active} />{/if}
{#if reminder}
  <RemindPicker anchor={reminder.anchor} onSelect={chooseReminder} onClose={closeReminder} />
{/if}
{#if contextMenu}
  {#key contextMenu.request}
    <PrRowMenu
      pr={contextMenu.pr}
      actions={inboxRowActions(contextMenu.pr)}
      anchor={contextMenu.anchor}
      pointer={contextMenu.pointer}
      takenKeys={new Set(keybindAgents.map((agent) => agent.keybind))}
      onClose={() => (contextMenu = null)}
    />
  {/key}
{/if}


{#if confirmAction}
  <ConfirmDialog
    title={confirmAction.title}
    confirmLabel={confirmAction.confirmLabel}
    danger={confirmAction.danger}
    onConfirm={runConfirmAction}
    onCancel={() => (confirmAction = null)}
  />
{/if}

{#if copied.value}
  <div class="copied-flash">{copied.value}</div>
{:else if archiveFlash.value}
  <div class="copied-flash">Archived — <kbd>z</kbd> to undo</div>
{:else if bulkAutofixFlash.value}
  <div class="copied-flash">{bulkAutofixFlash.value}</div>
{:else if view !== "whiteboard" && view !== "agents"}
  <KeyBar keys={keyBarKeys} />
{/if}

<style>
  .cooking-toggle { display: flex; align-items: center; gap: 9px; width: 100%; padding: 8px 0; border: 0; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; }
  .cooking-toggle:focus-visible { outline: 2px solid var(--accent); outline-offset: 4px; border-radius: 4px; }
  .cooking-indicator { width: 7px; height: 7px; border-radius: 50%; background: #d99a39; flex-shrink: 0; }
  .cooking-description { font-weight: 400; text-transform: none; letter-spacing: normal; opacity: .65; }
  .cooking-action { margin-left: auto; text-transform: none; letter-spacing: normal; }
  @media (max-width: 700px) { .cooking-description { display: none; } }
  /* The chevron sits in the header's left padding so an expanded section keeps its usual look. */
  .group-toggle { display: flex; align-items: center; gap: 4px; min-width: 0; margin-left: -14px; padding: 0; border: 0; background: transparent; color: inherit; font: inherit; letter-spacing: inherit; text-transform: inherit; text-align: left; cursor: pointer; }
  .group-toggle:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; border-radius: 4px; }
  .group-chevron { width: 5px; height: 5px; flex-shrink: 0; margin: 0 3px 2px 2px; border: solid var(--text-faint); border-width: 0 1.5px 1.5px 0; opacity: 0; transform: rotate(45deg); transition: opacity 120ms, transform 120ms; }
  .collapsed .group-chevron { margin-bottom: 0; transform: rotate(-45deg); }
  .group-label:hover .group-chevron, .group-toggle:focus-visible .group-chevron, .collapsed .group-chevron { opacity: 1; }
  .subgroup { margin-top: 8px; margin-left: calc(var(--depth) * 20px); }
  .queue-group:has(+ .subgroup) { margin-bottom: 0; }

  .row-title-editor {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
  }
  .row-title-editor input {
    flex: 1;
    min-width: 0;
    padding: 4px 6px;
    border: 1px solid var(--border);
    background: var(--panel);
    color: var(--text);
    font: inherit;
  }
  .row-title-editor button {
    display: flex;
    align-items: center;
    gap: 4px;
    white-space: nowrap;
    padding: 4px 6px;
    border: 0;
    border-radius: 4px;
    background: transparent;
    color: var(--text-dim);
    font: inherit;
    cursor: pointer;
  }
  .row-title-editor button:hover {
    background: var(--surface);
    color: var(--text);
  }
  .row-title-editor button:disabled {
    opacity: 0.45;
    cursor: default;
  }

  .grouping-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; padding: 10px 0; font-size: 12px; color: var(--muted); }
  .grouping-toolbar a { color: inherit; }
  .grouping-toolbar label { display: flex; align-items: center; gap: 8px; margin-left: auto; }
  .grouping-toolbar select { max-width: 200px; border: 1px solid var(--border); border-radius: 5px; background: var(--panel); color: var(--text); padding: 4px 8px; font: inherit; }

  .page {
    height: var(--general-height);
    overflow-y: auto;
    padding: 40px 24px 0;
    display: flex;
    align-items: flex-start;
    gap: 24px;
  }
  .inbox {
    flex: 1;
    min-width: 0;
    max-width: 820px;
    margin: 0 auto;
    padding-bottom: 96px;
  }
  .views-rail {
    position: sticky;
    top: 0;
    flex: 0 0 176px;
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding-bottom: 40px;
  }
  .rail-head {
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: var(--text-faint);
    padding: 2px 8px 8px;
  }
  .view-item {
    display: flex;
    align-items: center;
    border-radius: 7px;
  }
  .view-item.active {
    background: var(--panel);
  }
  .view-item:hover {
    background: var(--panel);
  }
  .view-apply {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 7px;
    padding: 6px 8px;
    background: none;
    border: none;
    cursor: pointer;
    color: var(--text-dim);
    font: inherit;
    font-size: 13px;
    text-align: left;
  }
  .view-item.active .view-apply {
    color: var(--text);
  }
  .view-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .view-count {
    flex: 0 0 auto;
    font-size: 11px;
    color: var(--text-faint);
  }
  .view-del {
    flex: 0 0 auto;
    padding: 0 8px;
    background: none;
    border: none;
    cursor: pointer;
    color: var(--text-faint);
    font-size: 15px;
    line-height: 1;
    opacity: 0;
  }
  .view-item:hover .view-del {
    opacity: 1;
  }
  .view-del:hover {
    color: var(--fail);
  }
  .view-save {
    margin-top: 6px;
    padding: 6px 8px;
    background: none;
    border: 1px dashed var(--border);
    border-radius: 7px;
    cursor: pointer;
    color: var(--text-faint);
    font-size: 11px;
    text-align: left;
  }
  .view-save:hover {
    color: var(--text-dim);
    border-color: var(--text-faint);
  }
  .head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    padding: 0 4px 14px;
    border-bottom: 1px solid var(--border);
    margin-bottom: 6px;
  }
  .head-title {
    font-family: var(--sans);
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: var(--text-dim);
  }
  .head-title .dot {
    color: var(--text-faint);
    margin: 0 4px;
  }
  .head-right {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .sync-status {
    display: inline-flex;
    align-items: center;
    min-height: 32px;
    gap: 6px;
    padding: 0 10px;
    border-radius: 999px;
    background: var(--surface);
    box-shadow: var(--shadow-control-hairline);
    color: var(--text-dim);
    font: 12px/16px var(--sans);
  }
  .sync-status strong {
    color: var(--text);
    font-weight: 500;
  }
  .sync-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--wait);
  }
  .sync-status.healthy .sync-dot {
    background: var(--ready);
  }
  .sync-status.delayed .sync-dot {
    background: var(--review);
  }
  .head-count {
    font-family: var(--sans);
    font-size: 12px;
    letter-spacing: 0.1em;
    text-transform: uppercase;
    color: var(--text-faint);
  }
  .empty {
    padding: 48px 4px;
    text-align: center;
    color: var(--text-faint);
    font-size: 13px;
  }
  .filter-row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 10px;
    margin: 4px 0 2px;
    background: var(--panel-raised);
    border: 1px solid var(--border);
    border-radius: 7px;
  }
  .filter-icon {
    color: var(--text-faint);
    font-size: 13px;
  }
  .filter-row input {
    flex: 1;
    background: none;
    border: none;
    outline: none;
    color: var(--text);
    font-family: var(--mono);
    font-size: 13px;
  }
  .filter-hint {
    color: var(--text-faint);
    font-size: 11px;
  }
  .copied-flash {
    position: fixed;
    left: 0;
    right: 0;
    bottom: 0;
    height: 38px;
    display: flex;
    align-items: center;
    padding: 0 24px;
    background: var(--overlay-bg);
    border-top: 2px solid var(--link);
    backdrop-filter: blur(8px);
    z-index: 20;
    font-size: 12.5px;
    color: var(--text);
  }
  .group-label {
    font-family: var(--sans);
    font-size: 10.5px;
    font-weight: 600;
    letter-spacing: 0.16em;
    text-transform: uppercase;
    color: var(--text-faint);
    padding: 18px 4px 6px;
  }
  .archived-label {
    color: var(--text-faint);
    opacity: 0.7;
  }
  .copied-flash kbd {
    font-family: var(--sans);
    font-size: 11px;
    font-weight: 500;
    padding: 0 6px;
    margin: 0 2px;
    background: color-mix(in srgb, var(--surface-hover) 50%, transparent);
    border: 0;
    border-radius: 6px;
    color: color-mix(in srgb, var(--text-dim) 80%, transparent);
  }
  .rank-divider {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 6px 6px;
  }
  .rank-divider::after {
    content: "";
    flex: 1;
    height: 1px;
    background: var(--border);
  }
  .rank-divider-label {
    font-size: 9.5px;
    font-weight: 600;
    letter-spacing: 0.16em;
    text-transform: uppercase;
    color: var(--text-faint);
  }
  .rank-divider.drop-active::after {
    background: var(--link);
  }
  .rank-divider.drop-active .rank-divider-label {
    color: var(--link);
  }
  .unrank-zone {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 12px;
    margin: 2px 0;
    font-size: 10.5px;
    letter-spacing: 0.1em;
    text-transform: uppercase;
    color: var(--text-faint);
    border: 1px dashed var(--border);
    border-radius: 8px;
  }
  .unrank-zone.drop-active {
    border-color: var(--link);
    color: var(--link);
    background: var(--link-bg);
  }
  .group-label.drop-active {
    color: var(--link);
    background: var(--link-bg);
  }
  .drop-preview {
    min-width: 0;
    margin: 0 10px 0 auto;
    overflow: hidden;
    color: var(--link);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .row-retitle {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    padding: 4px 14px 8px;
    font-size: 11.5px;
    color: var(--text-dim);
  }
  .row-retitle-error {
    color: var(--fail);
  }
  /* A fixed-size deck: later cards sit behind the first, fanned out to the right. Hovering peeks at the
     front card and clicking browses every attachment (RowMediaOverlay). */
  .row-media {
    position: relative;
    flex: none;
    align-self: center;
    display: flex;
    align-items: center;
    height: 32px;
    padding-left: calc(58px + (var(--cards) - 1) * 8px);
    contain: layout;
    cursor: zoom-in;
  }
  .row-media img {
    position: absolute;
    top: 0;
    left: 0;
    z-index: 3;
    width: 52px;
    height: 32px;
    object-fit: cover;
    border-radius: 5px;
    background: var(--panel-raised);
    box-shadow: 0 0 0 1px var(--border), -2px 0 5px rgb(0 0 0 / 0.22);
    transform-origin: right center;
  }
  .row-media img:nth-child(2) {
    left: 8px;
    z-index: 2;
    transform: rotate(5deg) scale(0.9);
  }
  .row-media img:nth-child(3) {
    left: 16px;
    z-index: 1;
    transform: rotate(10deg) scale(0.8);
  }
  /* lazyThumbnail sets data-failed and data-kind, which the compiler cannot see, so those selectors are global. */
  .row-media img:not([src]),
  .row-media :global(img[data-failed]) {
    visibility: hidden;
  }
  /* Cards are stills; a GIF or video in the stack gets a play glyph on the front card and moves only in the viewer. */
  .row-media:has(> :global(img[data-kind][src]:not([data-failed])))::after {
    content: "";
    position: absolute;
    top: 9px;
    left: 19px;
    z-index: 4;
    width: 14px;
    height: 14px;
    border-radius: 50%;
    background: rgb(0 0 0 / 0.6) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 14 14'%3E%3Cpath d='M5.2 3.8v6.4L10.4 7z' fill='white'/%3E%3C/svg%3E") center / 14px no-repeat;
    box-shadow: 0 0 0 1px rgb(255 255 255 / 0.35);
    pointer-events: none;
  }
  .media-more {
    min-width: 22px;
    font-size: 11px;
    color: var(--text-faint);
  }

  /* Workspace composition: the queue becomes a clear working surface instead
     of a single narrow column floating in an empty desktop window. */
  .page {
    height: 100%;
    overflow-y: auto;
    /* Keep the Inbox on Chromium's accelerated native scroll path. */
    scrollbar-width: thin;
    scrollbar-color: var(--scroll) transparent;
    display: block;
    padding: 20px 32px 76px;
  }
  .inbox {
    width: 100%;
    max-width: 1320px;
    margin: 0 auto;
    padding-bottom: 20px;
  }
  .head {
    position: sticky;
    top: -20px;
    z-index: 4;
    align-items: center;
    min-height: 70px;
    padding: 20px 2px 14px;
    margin: -20px 0 18px;
    background: var(--bg);
    border-bottom: 1px solid var(--border-soft);
  }
  .head-title {
    font-family: var(--sans);
    font-size: 19px;
    font-weight: 650;
    letter-spacing: -0.025em;
    text-transform: none;
    color: var(--text);
  }
  .head-right {
    gap: 8px;
  }
  .view-tabs {
    display: flex;
    gap: 4px;
    margin: 0;
    padding: 3px;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-xs);
  }
  .queue-toolbar {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 12px;
    margin-bottom: 16px;
  }
  .view-options-toggle { margin-left: auto; display: inline-flex; align-items: center; gap: 7px; padding: 7px 10px; border: 1px solid var(--border); border-radius: 7px; background: transparent; color: var(--text-dim); font: 12px var(--sans); cursor: pointer; }
  .view-options-toggle:hover, .view-options-toggle[aria-expanded="true"] { background: var(--surface); color: var(--text); }
  .view-options-toggle:focus-visible { outline: 2px solid var(--native-focus); outline-offset: 2px; }
  .queue-filters[hidden] { display: none; }
  .queue-filters {
    width: 100%;
    box-sizing: border-box;
    padding: 12px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--panel);
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
  }
  .repo-filter {
    margin-left: auto;
  }
  .time-controls {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }
  .time-controls + .repo-filter {
    margin-left: 0;
  }
  .time-field {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .time-field-label {
    color: var(--text-faint);
    font-size: 11px;
  }
  .time-select,
  .time-input,
  .time-apply {
    height: 30px;
    padding: 0 8px;
    border: 1px solid var(--border);
    border-radius: 6px;
    color: var(--text);
    background: var(--panel);
    font: 500 12px var(--sans);
  }
  .time-select:hover,
  .time-input:hover,
  .time-apply:hover:not(:disabled) {
    border-color: var(--border-hover);
  }
  .time-select:focus-visible,
  .time-input:focus-visible,
  .time-apply:focus-visible {
    outline: none;
    border-color: var(--link);
    box-shadow: 0 0 0 2px var(--focus-ring);
  }
  .time-input:invalid {
    border-color: var(--fail);
  }
  .drafts-toggle { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; }
  .drafts-toggle[aria-pressed="true"] { border-color: var(--link); }
  .queue-filters .time-range-row { flex-basis: 100%; }
  .time-range-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: 10px;
    margin: -6px 0 16px;
  }
  .time-apply {
    padding: 0 12px;
    cursor: pointer;
  }
  .time-apply:disabled {
    color: var(--text-faint);
    cursor: default;
  }
  .time-range-state {
    min-width: 0;
    color: var(--text-faint);
    font-size: 11px;
  }
  .view-tab {
    display: flex;
    align-items: center;
    gap: 7px;
    min-height: 28px;
    padding: 0 11px;
    border: none;
    border-radius: var(--radius-sm);
    background: none;
    color: var(--text-dim);
    font-family: var(--sans);
    font-size: 12px;
    font-weight: 600;
  }
  .view-tab.active {
    background: var(--surface);
    color: var(--text);
  }
  .view-tab :global(.kbd),
  .view-tab-count {
    color: color-mix(in srgb, var(--text-dim) 80%, transparent);
    font-family: var(--sans);
    font-size: 11px;
    font-weight: 500;
  }
  @media (hover: hover) and (pointer: fine) {
    .view-tab:hover {
      color: var(--text);
    }
  }
  .filter-row {
    min-height: 40px;
    padding: 7px 12px;
    margin: 0 0 16px;
    background: var(--panel);
    border-color: var(--border);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-xs);
  }
  .filter-row:focus-within {
    background: var(--panel);
    border-color: var(--link);
    box-shadow: 0 0 0 3px var(--focus-ring);
  }
  .inbox-layout {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 236px;
    align-items: start;
    gap: 20px;
  }
  .queue-list {
    min-width: 0;
  }
  .queue-sidecar {
    position: sticky;
    top: 78px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .side-panel {
    padding: 12px;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-xs);
  }
  .side-panel-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    min-height: 20px;
    padding: 0 3px 8px;
    color: var(--text-dim);
    font-size: 11px;
    font-weight: 650;
    letter-spacing: -0.005em;
  }
  .quick-action {
    display: flex;
    align-items: center;
    width: 100%;
    min-height: 31px;
    gap: 8px;
    padding: 4px;
    border: none;
    border-radius: var(--radius-sm);
    background: none;
    color: var(--text-dim);
    font-family: var(--sans);
    font-size: 11.5px;
    text-align: left;
  }
  .quick-action-icon {
    display: grid;
    flex: none;
    width: 20px;
    height: 20px;
    place-items: center;
    border-radius: 5px;
    background: var(--surface);
    color: var(--text-faint);
    font-family: var(--sans);
    font-size: 10px;
  }
  @media (hover: hover) and (pointer: fine) {
    .quick-action:hover {
      background: var(--surface);
      color: var(--text);
    }
  }
  .saved-views {
    padding-bottom: 10px;
  }
  .view-item {
    display: flex;
    align-items: center;
    border-radius: var(--radius-sm);
  }
  .view-item.active {
    background: var(--surface);
  }
  .view-item:hover {
    background: var(--surface);
  }
  .view-apply {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 6px;
    min-height: 29px;
    padding: 0 7px;
    border: none;
    background: none;
    color: var(--text-dim);
    font-family: var(--sans);
    font-size: 11.5px;
    text-align: left;
  }
  .view-item.active .view-apply {
    color: var(--text);
    font-weight: 600;
  }
  .view-count {
    color: var(--text-faint);
    font-size: 9.5px;
  }
  .view-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .view-del {
    width: 24px;
    height: 24px;
    padding: 0;
    border: none;
    border-radius: 5px;
    background: none;
    color: var(--text-faint);
    font-size: 15px;
    line-height: 1;
    opacity: 0;
  }
  .view-item:hover .view-del,
  .view-del:focus-visible {
    opacity: 1;
  }
  .view-del:hover { color: var(--fail); }
  .view-save {
    width: 100%;
    min-height: 28px;
    margin-top: 7px;
    padding: 0 7px;
    border: 1px dashed var(--border-hover);
    border-radius: var(--radius-sm);
    background: none;
    color: var(--text-faint);
    font-size: 10px;
    text-align: left;
  }
  .queue-group {
    margin-bottom: 14px;
    overflow: hidden;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    box-shadow: var(--shadow-xs);
  }
  .group-label {
    display: flex;
    align-items: center;
    justify-content: space-between;
    min-height: 38px;
    padding: 0 14px;
    border-bottom: 1px solid var(--border-soft);
    background: var(--surface);
    color: var(--text-dim);
    font-family: var(--sans);
    font-size: 11.5px;
    font-weight: 650;
    letter-spacing: -0.005em;
    text-transform: none;
  }
  .group-count {
    display: inline-grid;
    min-width: 20px;
    height: 20px;
    place-items: center;
    border-radius: 999px;
    background: var(--panel);
    color: var(--text-faint);
    font-family: var(--sans);
    font-size: 10px;
    font-weight: 500;
  }
  .archived-group { opacity: 0.8; }
  .archived-label { color: var(--text-faint); }
  .group-body > :global(.row:last-child) { border-bottom: none; }
  .rank-divider {
    margin: 0;
    padding: 9px 14px;
    background: var(--panel);
  }
  .unrank-zone {
    margin: 10px 12px;
  }
  .empty {
    margin-bottom: 14px;
    padding: 36px 18px;
    background: var(--panel);
    border: 1px dashed var(--border-hover);
    border-radius: var(--radius-lg);
  }
  .copied-flash {
    left: var(--app-rail-width, 0px);
    height: 44px;
    padding-inline: max(
      var(--app-content-gutter, 24px),
      calc((100% - var(--app-content-max-width, 1320px)) / 2)
    );
    background: var(--overlay-bg);
    border-top: 1px solid var(--border);
    box-shadow: 0 -1px 0 rgb(0 0 0 / 0.02);
    backdrop-filter: blur(18px) saturate(160%);
  }
  @media (max-width: 1120px) {
    .inbox-layout {
      grid-template-columns: 1fr;
    }
    .queue-sidecar {
      position: static;
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      align-items: start;
    }
    .saved-views {
      grid-column: 1 / -1;
    }
  }
  @media (max-width: 720px) {
    .page {
      padding: 16px 14px 70px;
    }
    .head {
      top: -16px;
      min-height: 62px;
      padding-top: 16px;
      margin-top: -16px;
    }
    .queue-sidecar {
      grid-template-columns: 1fr;
    }
    .saved-views {
      grid-column: auto;
    }
  }

  .page {
    padding: 18px 32px 76px;
  }
  .head {
    top: -18px;
    min-height: 70px;
    padding: 18px 0 14px;
    margin: -18px 0 8px;
    border-bottom-color: var(--border-soft);
    background: var(--bg);
  }
  .head-title {
    font-size: 24px;
    font-weight: 500;
    line-height: 30px;
    letter-spacing: -0.025em;
  }
  .view-tabs {
    display: inline-flex;
    width: fit-content;
    gap: 4px;
    margin: 0 0 20px;
    padding: 0;
    border: 0;
    border-radius: 0;
    background: transparent;
    box-shadow: none;
  }
  .queue-toolbar .view-tabs {
    margin: 0;
  }
  .queue-toolbar {
    gap: 10px;
    margin-bottom: 20px;
  }
  .view-tab {
    min-height: 32px;
    padding: 0 12px;
    border: 0;
    border-radius: 999px;
    background: var(--panel);
    box-shadow: var(--shadow-control-outlined);
    color: var(--text);
    font-size: 14px;
    font-weight: 500;
    text-decoration: none;
    transition: background-color 140ms ease, box-shadow 140ms ease, transform 140ms var(--ease-out);
  }
  .view-tab.active {
    background: var(--surface);
    box-shadow: var(--shadow-control-selected);
    color: var(--text);
  }
  .view-tab:active {
    transform: scale(0.99);
  }
  .view-tab-count {
    display: inline-flex;
    min-width: 20px;
    height: 20px;
    align-items: center;
    justify-content: center;
    padding: 0 6px;
    border-radius: var(--radius-sm);
    box-shadow: var(--shadow-control-hairline);
    color: var(--text-dim);
    font-size: 11px;
    line-height: 1;
  }
  .filter-row {
    min-height: 36px;
    margin-bottom: 18px;
    background: var(--surface);
    border-color: transparent;
    border-radius: var(--radius-sm);
    box-shadow: var(--shadow-control-outlined);
  }
  @media (hover: hover) and (pointer: fine) {
    .view-tab:hover {
      background: var(--surface);
      color: var(--text);
    }
  }
  .inbox-layout {
    grid-template-columns: minmax(0, 1fr) 220px;
    gap: 28px;
  }
  .queue-group {
    margin-bottom: 24px;
    overflow: visible;
    border: 0;
    border-radius: 0;
    background: transparent;
    box-shadow: none;
  }
  .group-label {
    min-height: 32px;
    padding: 0 12px;
    border-bottom: 1px solid var(--border-soft);
    background: transparent;
    color: var(--text-dim);
    font-size: 12px;
    font-weight: 500;
    line-height: 16px;
  }
  .group-count {
    display: inline;
    min-width: 0;
    height: auto;
    border-radius: 0;
    background: transparent;
    color: var(--text-faint);
    font-size: 12px;
  }
  .rank-divider {
    padding: 8px 12px;
    background: transparent;
  }
  .queue-sidecar {
    top: 72px;
    gap: 24px;
    margin-top: -4px;
  }
  .side-panel {
    padding: 0 0 16px;
    border: 0;
    border-bottom: 1px solid var(--border-soft);
    border-radius: 0;
    background: transparent;
    box-shadow: none;
  }
  .quick-actions-panel {
    border-bottom: 0;
  }
  .side-panel-head {
    min-height: 28px;
    padding: 0 10px 8px;
    font-size: 12px;
    font-weight: 600;
    line-height: 16px;
  }
  .quick-action {
    min-height: 36px;
    gap: 8px;
    padding: 0 6px;
    border-radius: 8px;
    font-size: 14px;
    font-weight: 500;
    color: var(--text);
  }
  .quick-action-icon {
    width: 20px;
    height: 20px;
    background: transparent;
    color: var(--text-dim);
  }
  .quick-action-icon svg {
    width: 18px;
    height: 18px;
    overflow: visible;
    stroke: currentColor;
    stroke-width: 1.5;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .quick-action-label {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .quick-action-shortcut {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    min-width: 44px;
    margin-left: auto;
    opacity: 0.72;
    transition: opacity 140ms ease;
  }
  @media (hover: hover) and (pointer: fine) {
    .quick-action:hover {
      background: var(--surface-hover);
    }
    .quick-action:hover .quick-action-shortcut {
      opacity: 1;
    }
  }
  .empty {
    padding: 36px 18px;
    border: 0;
    border-bottom: 1px solid var(--border-soft);
    border-radius: 0;
    background: transparent;
  }
  @media (max-width: 1120px) {
    .inbox-layout {
      grid-template-columns: 1fr;
    }
    .queue-sidecar {
      position: static;
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      align-items: start;
    }
    .quick-actions-panel {
      grid-column: 1 / -1;
      justify-self: center;
      width: min(100%, 480px);
    }
    .saved-views {
      grid-column: 1 / -1;
    }
  }
  @media (max-width: 720px) {
    .page {
      padding: 14px 14px 70px;
    }
    .head {
      top: -14px;
      margin-top: -14px;
      padding-top: 14px;
    }
    .queue-sidecar {
      grid-template-columns: 1fr;
    }
    .saved-views {
      grid-column: auto;
    }
  }

  /* Phone: rows stack instead of holding desktop columns, and keyboard
     affordances give way to touch targets. */
  @media (max-width: 700px), (pointer: coarse) and (max-height: 500px) {
    .page {
      padding: 12px 16px 20px;
    }
    .head {
      top: -12px;
      margin-top: -12px;
      padding-top: 12px;
      min-height: 56px;
    }
    .queue-overview {
      gap: 12px;
      margin-bottom: 14px;
    }
    .queue-copy h1 {
      font-size: 22px;
    }
    /* the standing description is desktop breathing room; a phone needs the
       list above the fold instead */
    .queue-copy p {
      display: none;
    }
    .queue-metric {
      min-width: 0;
      flex: 1;
      padding-inline: 0;
    }
    .queue-metric + .queue-metric {
      padding-left: 14px;
    }
    .queue-metric span {
      white-space: nowrap;
    }
    .view-tab {
      min-height: 44px;
    }
    .view-tab :global(.kbd) {
      display: none;
    }
    .queue-toolbar {
      align-items: stretch;
      flex-direction: column;
    }
    .repo-filter {
      width: 100%;
      margin-left: 0;
    }
    .time-controls {
      width: 100%;
      margin-left: 0;
      flex-wrap: wrap;
    }
    .time-field {
      flex: 1;
    }
    .time-select {
      flex: 1;
      min-width: 0;
    }
    .time-range-row {
      justify-content: flex-start;
      margin-top: 0;
    }
    .quick-action {
      min-height: 44px;
    }
    .quick-action-shortcut {
      display: none;
    }
  }
  .page.board-page { padding: 18px 24px 12px; overflow: hidden; }
  .board-page .inbox { max-width: none; height: 100%; padding-bottom: 0; display: flex; flex-direction: column; }
  .page.agents-page { padding-bottom: 20px; overflow: hidden; }
  .agents-page .inbox { height: 100%; padding-bottom: 0; display: flex; flex-direction: column; }
  .agents-page .head, .agents-page .queue-toolbar { flex-shrink: 0; }
  /* Merging, Ready, and Open are the list's states, not title groups: a heavy header in the state's colour,
     with a pill count, so the three are unmistakable in either theme. */
  .state-section { --state: var(--text-dim); --state-bg: var(--surface); margin-top: 18px; }
  .state-section:first-child { margin-top: 0; }
  .state-section[data-state="merging"] { --state: var(--merged); --state-bg: var(--merged-bg); }
  .state-section[data-state="ready"] { --state: var(--ready); --state-bg: var(--ready-bg); }
  .state-section > .group-label {
    min-height: 40px;
    padding: 0 12px;
    border-bottom: 2px solid var(--state);
    border-radius: var(--radius-sm) var(--radius-sm) 0 0;
    background: var(--state-bg);
    color: var(--text);
    font-size: 15px;
    font-weight: 700;
    letter-spacing: 0.01em;
  }
  .state-section > .group-label .group-toggle { margin-left: 0; }
  .state-section > .group-label .group-count {
    display: inline-grid;
    min-width: 26px;
    height: 22px;
    padding: 0 8px;
    place-items: center;
    border-radius: 999px;
    background: var(--state);
    color: var(--bg);
    font-size: 12px;
    font-weight: 700;
  }
  .subgroup-variant {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    margin-left: auto;
    color: var(--text-dim);
    font-size: 12px;
  }
  .subgroup-variant + .view-options-toggle { margin-left: 0; }
  [data-cards] {
    --card-gap: 12px;
    --step: 24px;
    --card-bg: var(--panel);
    --card-rule: color-mix(in srgb, var(--border) 68%, var(--card-bg));
  }
  [data-cards] .state-section { margin: 20px 0 0; }
  [data-cards] .state-section:first-child { margin-top: 0; }
  [data-cards] .state-section > .group-label {
    min-height: 0;
    padding: 0;
    border: 0;
    border-radius: var(--radius-md);
    background: transparent;
    font-size: 16px;
    letter-spacing: -0.02em;
  }
  [data-cards] .group-toggle {
    flex: 1;
    gap: 10px;
    min-height: 38px;
    margin: 0;
    padding: 0 14px;
    border-radius: inherit;
  }
  [data-cards] .group-toggle:focus-visible {
    outline: 2px solid var(--native-focus);
    outline-offset: -2px;
  }
  [data-cards] .group-toggle:hover { background: var(--ghost-hover); }
  [data-cards] .group-toggle:active { background: var(--ghost-pressed); }
  [data-cards] .group-chevron {
    width: 7px;
    height: 7px;
    margin: -3px 2px 0;
    border-width: 0 1.5px 1.5px 0;
    opacity: 1;
  }
  [data-cards] .collapsed > .group-label .group-chevron { margin-top: 0; }
  [data-cards] .group-toggle:hover .group-chevron { border-color: var(--text); }
  [data-cards] .group-count {
    display: inline-grid;
    flex: none;
    place-items: center;
    height: 19px;
    min-width: 21px;
    padding: 0 6px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--text) 7%, transparent);
    color: var(--text-dim);
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0;
    font-variant-numeric: tabular-nums;
  }
  [data-cards] .state-section > .group-label .group-toggle { padding-inline: 5px; }
  [data-cards] .state-section > .group-label .group-chevron { border-color: var(--state); }
  [data-cards] .state-section > .group-label .group-count {
    background: var(--state-bg);
    color: color-mix(in srgb, var(--state) 76%, var(--text));
    font-size: 12px;
  }
  [data-cards] .subgroup {
    margin: var(--card-gap) 0 0 min(calc((var(--depth) - 1) * var(--step)), 12%);
    overflow: hidden;
    border-radius: var(--radius-lg);
    background: var(--card-bg);
  }
  [data-cards] .subgroup > .group-label {
    min-height: 0;
    padding: 0;
    border: 0;
    color: var(--text);
    font-size: 13px;
    font-weight: 650;
    letter-spacing: -0.01em;
  }
  [data-cards] .group-label.drop-active {
    background: var(--link-bg);
    box-shadow: inset 0 0 0 2px var(--link);
  }
  [data-cards] .drop-preview { flex: 0 1 auto; max-width: 50%; }
  .group-name {
    display: flex;
    min-width: 0;
    align-items: center;
    line-height: 18px;
    white-space: nowrap;
  }
  .path-parents, .path-leaf {
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .path-parents { color: var(--text-dim); font-weight: 500; }
  .path-parents ~ .path-leaf { flex-shrink: 0; max-width: 75%; }
  .path-separator {
    display: inline-block;
    width: 5px;
    height: 5px;
    margin: 0 9px 0 7px;
    vertical-align: 0.15em;
    flex: none;
    border: solid var(--text-faint);
    border-width: 1px 1px 0 0;
    transform: rotate(45deg);
  }
  [data-cards] .subgroup :global(.row) { border-bottom-color: var(--card-rule); }
  [data-cards] .subgroup :global(.row.selected::before) {
    background: var(--link);
    top: 8px;
    bottom: 8px;
    width: 3px;
    border-radius: 0 3px 3px 0;
  }
  [data-cards] .subgroup :global(.row.selected) { background: color-mix(in srgb, var(--native-accent) 14%, var(--card-bg)); }
  [data-cards] .subgroup :global(.row.multi-selected) { background: var(--link-bg-hover); }
  [data-cards] .subgroup :global(.row-title-text) {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    white-space: normal;
    text-wrap: pretty;
    overflow-wrap: anywhere;
  }
  [data-cards] .subgroup :global(.row-title) { align-items: flex-start; }
  [data-cards] .subgroup :global(.row-age) { min-width: 3ch; text-align: right; }
  [data-cards] .subgroup :global(.row-keys) { width: 46px; }

  [data-cards="c1"] {
    --card-bg: color-mix(in srgb, var(--surface) 44%, var(--panel));
    --card-gap: 14px;
  }
  :global([data-theme="light"]) [data-cards="c1"] { --card-bg: var(--panel); }
  [data-cards="c1"] .state-section + .subgroup { margin-top: 8px; }
  [data-cards="c1"] .state-section > .group-label .group-toggle::after {
    content: "";
    flex: 1;
    height: 1px;
    margin-left: 6px;
    background: color-mix(in srgb, var(--state) 24%, var(--border-soft));
  }
  [data-cards="c1"] .subgroup {
    padding: 5px;
    box-shadow: var(--shadow-surface), inset 0 0 0 1px color-mix(in srgb, var(--border) 60%, transparent);
  }
  [data-cards="c1"] .subgroup > .group-label { border-radius: var(--radius-md); }
  [data-cards="c1"] .subgroup .group-toggle { padding-inline: 10px; min-height: 34px; }
  [data-cards="c1"] .subgroup .group-chevron { order: 1; margin-left: auto; }
  [data-cards="c1"] .subgroup :global(.row) {
    border-radius: var(--radius-md);
    padding-inline: 10px;
    border-bottom: 0;
  }
  [data-cards="c1"] .subgroup :global(.row + .row)::after {
    content: "";
    position: absolute;
    top: 0;
    left: 53px;
    right: 12px;
    height: 1px;
    background: var(--card-rule);
  }
  [data-cards="c1"] .subgroup :global(.row.selected::before) { left: 0; border-radius: 3px; }

  [data-cards="c2"] .state-section > .group-label {
    background: var(--state-bg);
    border: 1px solid color-mix(in srgb, var(--state) 22%, transparent);
  }
  [data-cards="c2"] .state-section > .group-label .group-toggle {
    min-height: 42px;
    padding-inline: 14px;
  }
  [data-cards="c2"] .state-section > .group-label .group-count {
    margin-left: auto;
    color: var(--bg);
    background: var(--state);
  }
  [data-cards="c2"] .subgroup {
    --kind: var(--native-gray);
    --kind-ink: color-mix(in srgb, var(--kind) 50%, var(--text));
    --outline: color-mix(in srgb, var(--kind) 17%, var(--border));
    border: 1px solid var(--outline);
    border-radius: var(--radius-md);
  }
  [data-cards="c2"] [data-kind="feat"] { --kind: var(--native-blue); }
  [data-cards="c2"] [data-kind="fix"] { --kind: var(--native-orange); }
  [data-cards="c2"] [data-kind="prototype"] { --kind: var(--native-purple); }
  [data-cards="c2"] [data-kind="workstream"] { --kind: var(--native-green); }
  [data-cards="c2"] [data-kind="perf"], [data-cards="c2"] [data-kind="ops"] { --kind: var(--native-red); }
  [data-cards="c2"] .subgroup > .group-label {
    background: color-mix(in srgb, var(--kind) 7%, var(--panel));
  }
  [data-cards="c2"] .subgroup:not(.collapsed) > .group-label { border-bottom: 1px solid var(--outline); }
  [data-cards="c2"] .subgroup .group-toggle { min-height: 35px; }
  [data-cards="c2"] .subgroup .group-count { margin-left: auto; color: var(--kind-ink); background: var(--panel); }
  [data-cards="c2"] .group-name::before {
    content: "";
    width: 3px;
    height: 14px;
    margin-right: 8px;
    flex: none;
    border-radius: 2px;
    background: var(--kind);
  }
  [data-cards="c2"] .group-kind { color: var(--kind-ink); font-weight: 700; }

  [data-cards="c3"] {
    --card-gap: 8px;
    --step: 18px;
  }
  [data-cards="c3"] .state-section { margin-top: 16px; }
  [data-cards="c3"] .state-section > .group-label {
    border-radius: 0;
    border-bottom: 2px solid var(--state);
  }
  [data-cards="c3"] .state-section > .group-label .group-toggle { min-height: 34px; }
  [data-cards="c3"] .subgroup {
    margin-left: 0;
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    background: var(--surface);
  }
  [data-cards="c3"] .subgroup .group-toggle { min-height: 29px; gap: 8px; padding-inline: 10px; }
  [data-cards="c3"] .subgroup .group-count { font-size: 11px; height: 17px; background: var(--panel); }
  [data-cards="c3"] .subgroup .group-name { font: 600 12px/16px var(--mono); }
  [data-cards="c3"] .subgroup .group-body { background: var(--panel); }
  [data-cards="c3"] .subgroup :global(.row) { padding: 6px 10px; gap: 10px; min-height: 51px; }
  [data-cards="c3"] .subgroup .subgroup {
    margin: 6px 6px 6px var(--step);
    border-radius: var(--radius-sm);
    background: color-mix(in srgb, var(--surface) 65%, var(--panel));
  }
  [data-cards="c3"] .subgroup > .group-body:has(> .subgroup) {
    display: flow-root;
    background: color-mix(in srgb, var(--surface) 36%, var(--panel));
  }
  [data-cards="c3"] .subgroup .group-body > :global(.row:not(:hover, .selected, .multi-selected)) { background: var(--panel); }

  @media (max-width: 900px) {
    [data-cards] .subgroup :global(.row-keys) { display: none; }
    [data-cards] .subgroup :global(.row) { column-gap: 9px; }
    [data-cards] .subgroup :global(.row-meta .branch),
    [data-cards] .subgroup :global(.row-meta .sep:has(+ .branch)) { display: none; }
  }
  @media (max-width: 700px), (pointer: coarse) and (max-height: 500px) {
    .queue-toolbar:has(.subgroup-variant) { flex-direction: row; align-items: center; }
    .queue-toolbar:has(.subgroup-variant) .view-tabs {
      width: 100%;
      overflow-x: auto;
      scrollbar-width: none;
      scroll-snap-type: x proximity;
      padding: 2px;
    }
    .queue-toolbar:has(.subgroup-variant) .view-tab {
      flex: none;
      scroll-margin-inline: 8px;
      scroll-snap-align: start;
    }
    .subgroup-variant { flex: 1; min-width: 0; margin-left: 0; }
    .subgroup-variant .time-select { flex: 0 1 auto; }
    .subgroup-variant + .view-options-toggle { min-height: 44px; }
    [data-cards] { --step: 10px; }
    [data-cards] .subgroup .group-toggle { min-height: 42px; padding-inline: 9px; gap: 7px; }
    .group-name { font-size: 12px; }
    .path-separator { margin-inline: 4px 6px; }
    [data-cards] .subgroup :global(.row) {
      grid-template-columns: 30px minmax(0, 1fr) auto auto;
      padding: 10px 8px;
      row-gap: 6px;
    }
    [data-cards] .subgroup :global(.row-avatar) { grid-row: 1; }
    [data-cards] .subgroup :global(.row-main) { grid-column: 2 / 4; }
    [data-cards] .subgroup :global(.row-age),
    [data-cards] .subgroup :global(.greptile) { grid-column: 4; }
    [data-cards] .subgroup :global(.row .row-badge-slot) { display: flex !important; align-self: center; margin: 0; }
    [data-cards] .subgroup :global(.row-title) { display: flex; }
    [data-cards] .subgroup :global(.row-title-text) { -webkit-line-clamp: 3; }
    [data-cards] .row-media { grid-column: 3; grid-row: 2; justify-self: end; }
  }
  @media (max-width: 440px) {
    .subgroup-variant > span { display: none; }
    .subgroup-variant .time-select { flex: 1; }
  }
  @media (max-width: 380px) {
    [data-cards] .subgroup :global(.row-badge-slot) { grid-column: 1 / 3; }
  }
</style>
