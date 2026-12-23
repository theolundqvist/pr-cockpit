<script>
  import { isGitLab, reviewFeatures, reviewNumber, reviewUrl } from "../../../shared/repository.ts";
  import { isSetAside, putAside, bringBack } from "./setAside.svelte.js";
  import { flushSync, onDestroy, tick, untrack } from "svelte";
  import {
    fetchPrDetail,
    fetchPrRows,
    fetchPendingReview,
    fetchPrDiff,
    fetchGeneratedFiles,
    fetchPrDetailSnapshot,
    commitPrFileEdit,
    markPathGenerated,
    saveSettings,
    generateCommitMessage,
    fetchConflictFiles,
    fetchPrCommitStats,
    fetchMutations,
    enqueueMutation,
    retryMutation,
    discardMutation,
    fetchAgents,
    killAgent,
    fetchAgentLog,
    fetchAgentRuns,
    fetchAgentRunDetail,
    promptAgent,
    autofixAgent,
    customAgent,
    fetchRepoLabels,
    fetchRepoUsers,
    setMergeApproval,
    switchLocalBranch,
    repoQuickActions,
  } from "./api.js";
  import { isApprovedForSafeMerge } from "./prRowActions.js";
  import { QUICK_ACTIONS_PATH, committedQuickActionsCache, resolveQuickActions, quickActionMutation } from "./quickActions.js";
  import { labelsAfterMutations } from "./appliedLabels.js";
  import { cockpitActionsHref } from "./githubLinks.js";
  import { anchorThreads, fileDiffFingerprint } from "./diff.js";
  import { loadDiffDocument } from "./diffDocument.js";
  import { imageFallback, renderMarkdown } from "./markdown.js";
  import { botCommentLinks, previewCommentLinks } from "./commentLinks.js";
  import { commentTargetSelector, externalGithubPrUrl, locateCommentTarget, threadOpensInFiles } from "./commentTarget.js";
  import { setTasksByKey, taskMarkers } from "../../../shared/taskList.js";
  import { rememberScroll, rememberedScroll } from "./history.svelte.js";
  import { presentMutationError } from "./mutationError.js";
  import { mutationAffectsPendingReview } from "./pendingReviewRefresh.js";
  import { isCodeScanningThread } from "../../../shared/codeScanning.js";
  import { loadPrIndex, prSummary } from "./prIndex.svelte.js";
  import { prKeyOwner, shouldCopyPrCockpitUrl, shouldCopyPrUrl } from "./dom.js";
  import { readLastViewed, writeDescriptionViewed, writeLastViewed } from "./lastViewed.svelte.js";
  import { descriptionDigest } from "../../../shared/descriptionDigest.js";
  import { durationText, relativeTime } from "./time.js";
  import { mermaidDiagrams } from "./mermaid.js";
  import { theme } from "./theme.svelte.js";
  import { setViewerLogin } from "./viewer.svelte.js";
  import { scrollPage, scrollEdge, holdScrollStart, holdScrollRelease, cancelHoldScroll, scrollAnimating } from "./scroll.js";
  import { testMatcher } from "./testPath.js";
  import { excludedPath } from "../../../shared/reviewFiles.js";
  import { prefs, setPrefs } from "./prefs.svelte.js";
  import { timedFlag } from "./timedFlag.svelte.js";
  import { showFlash } from "./flash.svelte.js";
  import Chevron from "./Chevron.svelte";
  import { greptileReviewMeta, greptileStatus, KNOWN_BOT_LOGINS } from "./greptileStatus.js";
  import { prKeyOf } from "./prKey.js";
  import { getDetail, cacheDetail, cacheDiff, cacheDiffIndex, cachedDiff, cachedDiffIndex, cacheGeneratedPaths, cachedGeneratedPaths, diffCacheKey, prDiffRange } from "./detailCache.js";
  import { preloadPr, whenIdle } from "./preload.js";
  import { buildChecks, countChecks, summarizeChecks, sectionizeChecks, ciFixPrompt, promptDiffLink } from "./checks.js";
  import { mergeGate as evalMergeGate, forceMergeAvailable as evalForceMerge, forceMergeShortcutAction, mergeabilityPending } from "./mergeGate.js";
  import { quota } from "./quota.svelte.js";
  import { quotaImpact } from "./quotaImpact.js";
  import ActionsView from "./ActionsView.svelte";
  import ActionStatusIcon from "./ActionStatusIcon.svelte";
  import QuotaMergeModal from "./QuotaMergeModal.svelte";
  import MergeDecisionDialog from "./MergeDecisionDialog.svelte";
  import ConfirmDialog from "./ConfirmDialog.svelte";
  import SplitButton from "./SplitButton.svelte";
  import DiffView from "./DiffView.svelte";
  import FileHistory from "./FileHistory.svelte";
  import Telescope from "./Telescope.svelte";
  import ConflictEditor from "./ConflictEditor.svelte";
  import RangePicker from "./RangePicker.svelte";
  import FileTree from "./FileTree.svelte";
  import Kbd from "./Kbd.svelte";
  import Thread from "./Thread.svelte";
  import { shareSnapshot } from "./shareSnapshot.js";
  import MutationBadge from "./MutationBadge.svelte";
  import PendingReviewComment from "./PendingReviewComment.svelte";
  import MutationFailure from "./MutationFailure.svelte";
  import KeyBar from "./KeyBar.svelte";
  import Avatar from "./Avatar.svelte";
  import Reactions from "./Reactions.svelte";
  import UserPicker from "./UserPicker.svelte";
  import CurrentBranchBadge from "./CurrentBranchBadge.svelte";
  import AgentTranscript from "./AgentTranscript.svelte";
  import { runHealth, runStateLabel, runTone } from "./agentRuns.js";
  const VERDICT_OPTIONS = [
    { value: "APPROVE", label: "Approve", tone: "green" },
    { value: "COMMENT", label: "Comment", tone: "neutral" },
    { value: "REQUEST_CHANGES", label: "Request changes", tone: "red" },
  ];

  let { repo, number, tab, actionSha = null, actionJob = null, historyPath = null, historySymbol = null, commentTarget = null, refreshRevision = 0 } = $props();
  let features = $derived(reviewFeatures(repo));
  let pendingEnabled = $derived(features.pendingReviews && prefs.pendingReviewsEnabled);
  let handledRefreshRevision = refreshRevision;
  loadPrIndex();

  const copied = timedFlag(1200);
  const branchCopied = timedFlag(1200);
  const fixPromptCopied = timedFlag(1200);

  let pr = $state.raw(null);
  let actionsRunUrl = $state(null);
  let files = $state.raw([]);
  // Attribute-generated paths for the displayed diff's commits; always replaced together with `files`.
  let generatedPaths = $state.raw(new Set());
  // Patterns this visit committed as generated, hidden until the new head's attributes classify them.
  let markedGenerated = $state([]);
  let fileMenu = $state.raw(null);
  let fileMenuNode = $state();
  // The displayed diff's identity once attributes classified it; group folds reconcile once per key.
  let classifiedDiffKey = $state(null);
  let diffDocument = null;
  onDestroy(() => {
    diffDocument?.dispose();
    dropHeldDiff();
    diffController?.abort();
    clearTimeout(diffRetryTimer);
  });
  let error = $state(null);
  let showLoading = $state(false);
  let loadingSummary = $derived(prSummary(repo, number));
  let mutations = $state([]);
  let pendingReview = $state(null);
  let pendingReviewState = $state("idle");
  let pendingReviewError = $state(null);
  let pendingReviewActionError = $state("");
  let rangeKey = $state("all");
  let sinceAnchor = $state(null);
  let rewriteFallback = $state(false);
  let churnBaseRef = $state(null);
  let diffState = $state("idle");
  let diffNonce = $state(0);
  let pendingCommit = $state(null);
  let localBranchBusy = $state(false);
  let conflictFiles = $state([]);
  let conflictFilesState = $state("idle");
  let conflictFilesError = $state(null);
  let commitLineCounts = $state({});
  let loadedCommitStatsKey = "";
  let loadedConflictKey = "";
  let conflictEditorPath = $state(null);

  const TREE_WIDTH_KEY = "pr-cockpit:file-tree-width";
  const VIEWED_FILES_KEY_PREFIX = "pr-cockpit:viewed-files:";
  const TREE_MIN_WIDTH = 220;
  const TREE_DEFAULT_WIDTH = 250;
  const TREE_MAX_WIDTH = 900;
  let treeDesiredWidth = $state(Number(localStorage.getItem(TREE_WIDTH_KEY)) || TREE_DEFAULT_WIDTH);
  let treeWidth = $derived(Math.max(TREE_MIN_WIDTH, Math.min(treeDesiredWidth, TREE_MAX_WIDTH)));
  let lastG = 0;

  let activeFetch;
  let loadedKey = null;
  let detailLoadPromise = null;
  let detailRefreshPromise = null;
  let detailRefreshQueued = false;
  let detailRefreshFresh = false;
  let externalEditorBusy = $state(false);
  let preparedEditorKey = null;

  $effect(() => {
    const key = prKeyOf(repo, number);
    if (key === loadedKey) return;
    loadedKey = key;
    // The page element outlives a PR-to-PR navigation; a cached PR would open at the old offset.
    // Back/forward returns to where this history entry was left, re-applied while content loads.
    const scroller = document.querySelector(".page");
    if (scroller) scroller.scrollTop = 0;
    const savedTop = rememberedScroll();
    if (scroller && savedTop) restoreScroll(scroller, savedTop);
    else scrollRestore = null;
    const token = {};
    activeFetch = token;
    const cachedDetail = getDetail(key);
    pendingCommit = null;
    pr = cachedDetail;
    if (cachedDetail) setViewerLogin(cachedDetail.viewerLogin);
    showLoading = false;
    const loadingTimer = cachedDetail ? null : setTimeout(() => {
      if (activeFetch === token && !pr && !error) showLoading = true;
    }, 250);
    files = [];
    generatedPaths = new Set();
    classifiedDiffKey = null;
    excludedFoldAppliedFor = null;
    excludedChoice = null;
    groupFolds = new Set();
    diffDocument?.dispose();
    diffDocument = null;
    dropHeldDiff();
    diffController?.abort();
    diffFetch = null;
    clearTimeout(diffRetryTimer);
    diffWarm = false;
    error = null;
    mutations = [];
    unsentTasks = [];
    markedGenerated = [];
    fileMenu = null;
    pendingReview = null;
    pendingReviewState = "idle";
    pendingReviewError = null;
    pendingReviewActionError = "";
    verdictError = "";
    fileIndex = 0;
    collapsedFiles = new Set();
    viewedFiles = new Set();
    rangeKey = "all";
    diffState = "idle";
    rewriteFallback = false;
    churnBaseRef = null;
    mergeConfirm = false;
    quotaMergeModal = false;
    forceMergeConfirm = false;
    confirmAction = null;
    cancelOrderError = "";
    cancelOrderBusy = false;
    resolveError = "";
    mergeMenuOpen = false;
    reviewMenuOpen = false;
    editingTitle = false;
    editingBody = false;
    localBranchBusy = false;
    conflictFiles = [];
    conflictFilesState = "idle";
    conflictFilesError = null;
    loadedConflictKey = "";
    conflictEditorPath = null;
    commentRequest = null;
    sinceAnchor = readLastViewed(repo, number);
    if (untrack(() => pickerMode) === "labels") loadRepoLabels();
    fetchRepoUsers(repo)
      .then((u) => {
        if (activeFetch === token) repoUsers = u;
      })
      .catch(() => {});
    const detailPending = pendingCommit;
    const detailRequest = fetchPrDetailSnapshot(repo, number);
    // A replica holds this PR locally, so it paints before the source answers over the network.
    if (!cachedDetail) fetchPrDetailSnapshot(repo, number, { prefetch: true }).then((snapshot) => {
      if (activeFetch !== token || pr || !snapshot) return;
      clearTimeout(loadingTimer);
      showLoading = false;
      if (!applyAsyncPrDetail(snapshot.detail, detailPending)) return;
      cacheDetail(key, snapshot.detail);
      setViewerLogin(pr.viewerLogin);
    }).catch(() => {});
    detailLoadPromise = detailRequest;
    detailRequest.then(
      ({ detail, revalidating }) => {
        if (activeFetch !== token) return;
        if (loadingTimer) clearTimeout(loadingTimer);
        showLoading = false;
        if (revalidating) refreshDetail({ fresh: true });
        if (!applyAsyncPrDetail(detail, detailPending)) return;
        cacheDetail(key, detail);
        setViewerLogin(pr.viewerLogin);
      },
      (reason) => {
        if (activeFetch !== token) return;
        if (loadingTimer) clearTimeout(loadingTimer);
        showLoading = false;
        if (!pr) error = String(reason);
      },
    ).finally(() => {
      if (detailLoadPromise === detailRequest) detailLoadPromise = null;
    });
    fetchMutations(repo, number)
      .then((next) => {
        if (activeFetch === token) mutations = next;
      })
      .catch(() => {});
    return () => {
      if (loadingTimer) clearTimeout(loadingTimer);
    };
  });

  const SCROLL_RESTORE_MS = 10_000;
  let scrollRestore = null;

  function restoreScroll(page, top) {
    const restore = { top, until: performance.now() + SCROLL_RESTORE_MS };
    scrollRestore = restore;
    const step = () => {
      if (scrollRestore !== restore) return;
      page.scrollTop = top;
      if (Math.abs(page.scrollTop - top) <= 2 || performance.now() > restore.until) scrollRestore = null;
      else requestAnimationFrame(step);
    };
    step();
  }

  $effect(() => {
    const page = document.querySelector(".page");
    if (!page) return;
    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (!scrollRestore) rememberScroll(page.scrollTop);
      });
    };
    const stopRestore = () => (scrollRestore = null);
    page.addEventListener("scroll", onScroll, { passive: true });
    for (const type of ["wheel", "touchstart", "pointerdown"]) page.addEventListener(type, stopRestore, { passive: true });
    window.addEventListener("keydown", stopRestore, true);
    return () => {
      page.removeEventListener("scroll", onScroll);
      for (const type of ["wheel", "touchstart", "pointerdown"]) page.removeEventListener(type, stopRestore);
      window.removeEventListener("keydown", stopRestore, true);
      cancelAnimationFrame(frame);
    };
  });

  async function loadPendingReview(token = activeFetch) {
    if (!pendingEnabled) return;
    pendingReviewState = "loading";
    pendingReviewError = null;
    try {
      const result = await fetchPendingReview(repo, number);
      if (token !== activeFetch || !pendingEnabled) return;
      const previousId = pendingReview?.id;
      pendingReview = result.review;
      if (pendingReview?.body && pendingReview.id !== previousId && !verdictBody.trim()) verdictBody = pendingReview.body;
      pendingReviewState = "ready";
    } catch (reason) {
      if (token !== activeFetch || !pendingEnabled) return;
      pendingReviewError = String(reason);
      pendingReviewState = "error";
    }
  }

  $effect(() => {
    if (!pendingEnabled) {
      pendingReview = null;
      pendingReviewState = "idle";
      pendingReviewError = null;
      return;
    }
    const key = `${repo}#${number}`;
    void key;
    untrack(() => loadPendingReview());
  });

  let commits = $derived(
    (pr?.commitList.nodes ?? [])
      .map((n) => n.commit)
      .filter((c) => c.oid && c.parents?.nodes?.[0]?.oid),
  );

  let anchorDiffers = $derived(!!pr && !!sinceAnchor && sinceAnchor.headSha !== pr.headRefOid);
  let anchorInList = $derived(
    anchorDiffers && (pr.commitList.nodes ?? []).some((n) => n.commit.oid === sinceAnchor.headSha),
  );
  let anchorRewritten = $derived(anchorDiffers && !anchorInList);
  let sinceAvailable = $derived(anchorDiffers && !rewriteFallback);

  let range = $derived.by(() => {
    if (!pr) return null;
    if (rangeKey === "all") return pendingCommit ? { head: pendingCommit.committed } : null;
    if (rangeKey === "since") {
      return sinceAvailable ? { base: sinceAnchor.headSha, head: pr.headRefOid } : null;
    }
    if (rangeKey.startsWith("r")) {
      const [base, head] = rangeKey.slice(1).split(":");
      return base && head ? { base, head } : null;
    }
    const c = commits.find((x) => x.oid === rangeKey.slice(1));
    return c ? { base: c.parents.nodes[0].oid, head: c.oid } : null;
  });

  let signedOut = $derived(isGitLab(repo) && !!pr && !pr.viewerLogin);
  let commentable = $derived(!signedOut && rangeKey === "all");
  let fileEditable = $derived(!!pr && (!isGitLab(repo) || pr.headRepository?.nameWithOwner === repo) && !pendingCommit && rangeKey === "all" && commentable && pr.state.toUpperCase() === "OPEN");

  function applyAsyncPrDetail(detail, pending) {
    if (pending !== pendingCommit) return false;
    if (pending) {
      if (detail.headRefOid === pending.before) return false;
      pendingCommit = null;
      pr = detail;
      diffNonce++;
      return true;
    }
    pr = detail;
    return true;
  }

  let diffFetch;
  let diffController = null;
  let diffRetryTimer;
  let diffWarm = $state(false);
  let heldDiff = null;
  let loadedDiffKey = null;
  let displayedDiffKey = $state(null);
  let diffError = $state("");
  let buildingKey = "";
  let buildingDeadline = 0;
  const BUILD_CAP_MS = 120_000;

  function loadPrDiff(key, range, signal, background = false) {
    const bytes = cachedDiff(key);
    if (bytes) return Promise.resolve({ ok: true, bytes, key });
    return fetchPrDiff(repo, number, range, signal, background).then((res) => {
      if (res.ok) cacheDiff(key, res.bytes);
      return { ...res, key };
    });
  }

  function loadGeneratedPaths(key, range, signal, background) {
    const cached = cachedGeneratedPaths(key);
    if (cached) return Promise.resolve({ ok: true, paths: cached });
    return fetchGeneratedFiles(repo, number, range, signal, background).then((res) => {
      if (!res.ok) return res;
      const paths = new Set(res.paths);
      cacheGeneratedPaths(key, paths);
      return { ok: true, paths };
    });
  }

  // Keeps "Preparing diff…" up and retries while a cold mirror builds, until BUILD_CAP_MS passes for this diff.
  function waitForMirror(key, retryAfterMs) {
    if (buildingKey !== key) {
      buildingKey = key;
      buildingDeadline = Date.now() + BUILD_CAP_MS;
    }
    if (Date.now() >= buildingDeadline) {
      buildingKey = "";
      return false;
    }
    diffState = "building";
    diffRetryTimer = setTimeout(() => diffNonce++, retryAfterMs);
    return true;
  }

  async function openDiffDocument({ bytes, key }) {
    const document = await loadDiffDocument(bytes, cachedDiffIndex(key, bytes));
    cacheDiffIndex(key, bytes, document.files);
    return document;
  }

  function showDiff(diff) {
    churnBaseRef = diff.churnBase;
    diffDocument?.dispose();
    diffDocument = diff.document;
    syncViewedFiles(diff.files);
    displayedDiffKey = diff.dkey;
    files = [...diff.files].sort((left, right) => left.path.localeCompare(right.path));
    generatedPaths = diff.generated;
    classifiedDiffKey = diff.classifiedKey;
    fileIndex = 0;
    diffState = "ready";
    buildingKey = "";
  }

  // Reading scrollTop lays out the "Preparing diff…" state first, clamping the page scroll the
  // way it is when a diff arrives after the tab opens, so a held diff opens at the same place.
  function showHeldDiff() {
    void document.querySelector(".page")?.scrollTop;
    const diff = heldDiff;
    heldDiff = null;
    showDiff(diff);
  }

  function dropHeldDiff() {
    heldDiff?.document.dispose();
    heldDiff = null;
  }

  // A load started in the background keeps running when the Files tab opens, so switching tabs
  // never aborts it; only a new diff key, another PR, or unmounting does. Its result stays out of
  // the page until the Files tab shows it, so Conversation looks the same as before any diff loaded.
  $effect(() => {
    if (!pr || (tab !== "files" && !diffWarm)) return;
    const background = tab !== "files";
    const r = range;
    if (background && r) return;
    const rewrittenSince = rangeKey === "since" && anchorRewritten;
    const head = pr.headRefOid;
    // Explicit ranges compare two-dot. The PR's own diff, a pending commit's included, stays three-dot
    // from the detail's captured base, so bytes and generated paths share one pinned identity and a
    // retargeted base reloads both.
    const request = r?.base ? { base: r.base, head: r.head, mode: "two-dot" } : prDiffRange(pr, r?.head ?? head);
    const baseKey = diffCacheKey(repo, number, request);
    const dkey = `${baseKey}#${diffNonce}`;
    if (dkey === loadedDiffKey) {
      if (!background && heldDiff?.dkey === dkey) untrack(showHeldDiff);
      return;
    }
    loadedDiffKey = dkey;
    dropHeldDiff();
    diffState = "building";
    const token = {};
    diffFetch = token;
    diffController?.abort();
    clearTimeout(diffRetryTimer);
    const controller = new AbortController();
    diffController = controller;
    const isSince = rangeKey === "since" && r;
    const prRequest = prDiffRange(pr, head);
    Promise.all([
      loadPrDiff(baseKey, request, controller.signal, background),
      isSince ? loadPrDiff(diffCacheKey(repo, number, prRequest), prRequest, controller.signal) : Promise.resolve(null),
      loadGeneratedPaths(baseKey, request, controller.signal, background),
    ]).then(async ([res, prRes, generated]) => {
      if (diffFetch !== token) return;
      // A warm-up holds only a fully classified diff; the Files tab retries anything less itself.
      if (background && !(res.ok && generated.ok)) {
        missedBackgroundDiff();
        return;
      }
      if (res.ok && !generated.ok) {
        if (generated.building && waitForMirror(baseKey, generated.retryAfterMs)) return;
        diffState = "error";
        diffError = generated.building ? "Git mirror is still loading. Try again shortly." : generated.error;
        return;
      }
      if (res.ok) {
        const [document, prDocument] = await Promise.all([
          openDiffDocument(res),
          isSince && prRes?.ok ? openDiffDocument(prRes) : Promise.resolve(null),
        ]);
        if (diffFetch !== token) {
          document.dispose();
          prDocument?.dispose();
          return;
        }
        let parsed = document.files;
        let churnBase = null;
        if (prDocument) {
          const ownPaths = new Set(prDocument.files.map((file) => file.path));
          const own = parsed.filter((file) => ownPaths.has(file.path));
          churnBase = own.length < parsed.length ? pr.baseRefName : null;
          parsed = own;
          prDocument.dispose();
        }
        const diff = {
          dkey,
          document,
          files: parsed,
          churnBase,
          generated: generated.paths,
          classifiedKey: baseKey,
        };
        if (tab === "files") showDiff(diff);
        else heldDiff = diff;
      } else if (res.building) {
        if (!waitForMirror(baseKey, res.retryAfterMs)) {
          diffState = "error";
          diffError = "Git mirror is still loading. Try again shortly.";
        }
      } else if (rewrittenSince && res.status === 404) {
        rangeKey = "all";
        rewriteFallback = true;
      } else {
        files = [];
        generatedPaths = new Set();
        diffState = "error";
        diffError = res.error;
        buildingKey = "";
      }
    }).catch((error) => {
      if (diffFetch !== token) return;
      if (background) {
        missedBackgroundDiff();
        return;
      }
      diffState = "error";
      diffError = error instanceof Error ? error.message : "Couldn’t load this diff.";
      buildingKey = "";
    });
  });

  function missedBackgroundDiff() {
    loadedDiffKey = null;
    diffWarm = false;
    if (tab === "files") diffNonce++;
    else diffState = "idle";
  }

  let detailHead = $derived(pr?.headRefOid ?? null);
  $effect(() => {
    if (!detailHead) return;
    const headSha = detailHead;
    return whenIdle(() => {
      const { additions, deletions, changedFiles } = pr;
      preloadPr({ repo, number, headSha, additions, deletions, changedFiles }, { urgent: true, diff: false });
      diffWarm = true;
    });
  });

  function retryDiff() {
    diffState = "building";
    buildingKey = "";
    diffNonce++;
  }

  function warmDiffFile(path, visible) {
    if (visible) return diffDocument?.hydrate(path);
    const document = diffDocument;
    if (!document) return null;
    return document.prefetch(path).catch(() => {
      if (document === diffDocument) diffState = "error";
      return null;
    });
  }

  function releaseDiffFile(path) {
    return diffDocument?.release(path);
  }

  $effect(() => {
    if (!pr) return;
    const head = pr.headRefOid;
    const timer = setTimeout(() => writeLastViewed(repo, number, head), 4000);
    return () => clearTimeout(timer);
  });

  // Only the published description counts: an open editor or pending edit shows other text.
  let descriptionTarget = $derived(
    prefs.descriptionUnreadDots && typeof pr?.body === "string" && !editingBody && displayBody === pr.body
      ? { repo, number, digest: descriptionDigest(pr.body) }
      : null,
  );

  // A description counts as read only while its region is on screen in a foreground window;
  // switching tabs, PRs, or turning the preference off stops observing.
  function descriptionRead(node, initial) {
    let target = null;
    let observer = null;
    let intersecting = false;
    // Deferred a frame so a PR switch settles first: repo and number can reach a render before pr does.
    const record = () => requestAnimationFrame(() => {
      if (target && intersecting && document.visibilityState === "visible") writeDescriptionViewed(target.repo, target.number, target.digest);
    });
    const stop = () => {
      target = null;
      observer?.disconnect();
      observer = null;
      intersecting = false;
      document.removeEventListener("visibilitychange", record);
    };
    const update = (next) => {
      target = next;
      if (!next) return stop();
      if (!observer) {
        observer = new IntersectionObserver((entries) => {
          intersecting = entries.at(-1).isIntersecting;
          record();
        });
        observer.observe(node);
        document.addEventListener("visibilitychange", record);
      }
      record();
    };
    update(initial);
    return { update, destroy: stop };
  }

  let newCommitCount = $derived.by(() => {
    if (!anchorInList) return 0;
    const oids = (pr.commitList.nodes ?? []).map((n) => n.commit.oid);
    return oids.length - 1 - oids.indexOf(sinceAnchor.headSha);
  });

  function selectCommit(oid) {
    if (!finishFileEdit()) return;
    rangeKey = `c${oid}`;
    goToTab("files");
  }

  function viewSinceChanges() {
    if (!finishFileEdit()) return;
    rangeKey = "since";
    goToTab("files");
  }


  async function refreshMutations() {
    mutations = await fetchMutations(repo, number);
    return mutations;
  }

  async function waitForMutation(kind, detailSettled = null) {
    for (let attempt = 0; attempt < 40; attempt++) {
      const current = await refreshMutations();
      const mutation = current.find((item) => item.kind === kind);
      if (!mutation) {
        for (let detailAttempt = 0; detailAttempt < 20; detailAttempt++) {
          await reloadPr();
          if (!detailSettled || detailSettled()) return;
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
        showFlash("GitHub updated, but the refreshed PR state is delayed.");
        return;
      }
      if (mutation.state === "failed") return;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    await refreshMutations();
    showFlash("GitHub auto-merge is still queued; refresh the PR to check its state.");
  }

  async function reloadPr() {
    const token = activeFetch;
    const pending = pendingCommit;
    let detail;
    try {
      detail = await fetchPrDetail(repo, number, { fresh: true });
    } catch {
      if (token === activeFetch && pending === pendingCommit) location.hash = "#/";
      return;
    }
    if (token !== activeFetch) return;
    if (applyAsyncPrDetail(detail, pending)) cacheDetail(prKeyOf(repo, number), detail);
  }

  // Shows a commit Cockpit just pushed to the PR head without waiting for the next poll.
  function adoptHeadCommit(token, expectedHeadOid, commitOid) {
    const pending = { before: expectedHeadOid, committed: commitOid };
    pendingCommit = pending;
    pr = { ...pr, headRefOid: commitOid };
    diffNonce++;
    fetchPrDetail(repo, number, { fresh: true }).then(
      (detail) => {
        if (token !== activeFetch) return;
        applyAsyncPrDetail(detail, pending);
      },
      () => {
        if (token === activeFetch && pending === pendingCommit) showFlash("Committed, but the PR refresh failed.");
      },
    );
  }

  async function commitFileEdit(path, expectedHeadOid, content, message) {
    if (!pr) throw new Error("PR is unavailable.");
    const token = activeFetch;
    const result = await commitPrFileEdit(repo, number, path, expectedHeadOid, content, message.trim());
    if (token !== activeFetch || !pr) return result;
    adoptHeadCommit(token, expectedHeadOid, result.commitOid);
    return result;
  }

  function finishConflictMerge(expectedHeadOid, commitOid) {
    conflictEditorPath = null;
    if (!pr) return;
    adoptHeadCommit(activeFetch, expectedHeadOid, commitOid);
    // GitHub recomputes mergeability after a push; the conflicting verdict belongs to the old head.
    pr = { ...pr, mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" };
    showFlash(`Merged ${pr.baseRefName} into ${pr.headRefName}.`);
  }

  $effect(() => {
    if (!fileMenu) return;
    const dismiss = () => (fileMenu = null);
    const outside = (event) => { if (!fileMenuNode?.contains(event.target)) dismiss(); };
    const escape = (event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      dismiss();
    };
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("keydown", escape, true);
    window.addEventListener("scroll", dismiss, true);
    window.addEventListener("resize", dismiss);
    return () => {
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("keydown", escape, true);
      window.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("resize", dismiss);
    };
  });

  async function openFileMenu(event, pattern) {
    event.preventDefault();
    const menu = { pattern, x: 0, y: 0 };
    fileMenu = menu;
    await tick();
    if (!fileMenuNode || fileMenu !== menu) return;
    const rect = fileMenuNode.getBoundingClientRect();
    const scale = Number.parseFloat(getComputedStyle(fileMenuNode.closest("#app")).zoom) || 1;
    const x = Math.max(8, Math.min(event.clientX, window.innerWidth - rect.width - 8));
    const y = Math.max(8, Math.min(event.clientY, window.innerHeight - rect.height - 8));
    fileMenu = { pattern, x: (x - rect.left) / scale, y: (y - rect.top) / scale };
    fileMenuNode.querySelector("button")?.focus();
  }

  async function markGenerated(pattern) {
    fileMenu = null;
    const token = activeFetch;
    const expectedHeadOid = pr.headRefOid;
    markedGenerated = [...markedGenerated, pattern];
    try {
      const result = await markPathGenerated(repo, number, pattern);
      if (token !== activeFetch || !pr) return;
      if (result.commitOid) adoptHeadCommit(token, expectedHeadOid, result.commitOid);
      showFlash(result.commitOid ? `Marked ${pattern} as generated in .gitattributes.` : `${pattern} is already marked as generated.`);
    } catch (err) {
      if (token !== activeFetch) return;
      markedGenerated = markedGenerated.filter((candidate) => candidate !== pattern);
      showFlash(err instanceof Error ? err.message : "Couldn't update .gitattributes.");
    }
  }

  async function hideInCockpit(pattern) {
    fileMenu = null;
    const patterns = [...hiddenHere, pattern];
    try {
      setPrefs(await saveSettings({ hidden_review_paths: { ...prefs.hiddenReviewPaths, [repo]: patterns } }));
    } catch (err) {
      showFlash(err instanceof Error ? err.message : "Couldn't save the hidden path.");
    }
  }

  function refreshDetail({ fresh = false } = {}) {
    if (detailRefreshPromise) {
      detailRefreshQueued = true;
      detailRefreshFresh ||= fresh;
      return detailRefreshPromise;
    }
    detailRefreshFresh = fresh;
    const refreshPromise = (async () => {
      do {
        detailRefreshQueued = false;
        const freshOnce = detailRefreshFresh;
        detailRefreshFresh = false;
        await refreshDetailOnce(freshOnce);
      } while (detailRefreshQueued);
    })();
    detailRefreshPromise = refreshPromise;
    refreshPromise.finally(() => {
      if (detailRefreshPromise === refreshPromise) detailRefreshPromise = null;
    });
    return refreshPromise;
  }

  async function refreshDetailOnce(fresh) {
    const token = activeFetch;
    const initialLoad = detailLoadPromise;
    if (initialLoad) {
      try {
        await initialLoad;
      } catch {
        // The catch-up request is also the retry when the initial detail load failed.
      }
    }
    if (token !== activeFetch) return;
    const pending = pendingCommit;
    let next;
    try {
      next = await fetchPrDetail(repo, number, { fresh });
    } catch {
      return;
    }
    if (token !== activeFetch) return;
    if (pending !== pendingCommit) return;
    next = shareSnapshot(pr, next);
    if (!pending && next === pr) return;
    if (!applyAsyncPrDetail(next, pending)) return;
    cacheDetail(prKeyOf(repo, number), next);
  }

  $effect(() => {
    if (refreshRevision === handledRefreshRevision) return;
    handledRefreshRevision = refreshRevision;
    untrack(() => {
      refreshDetail();
    });
  });

  $effect(() => {
    if (!mergeabilityPending(pr)) return;
    const timer = setInterval(() => untrack(refreshDetail), 2_000);
    return () => clearInterval(timer);
  });

  $effect(() => {
    if (!mutations.some((m) => m.state === "pending")) return;
    const pendingBefore = mutations.filter((m) => m.state === "pending");
    const timer = setTimeout(async () => {
      const rows = await fetchMutations(repo, number);
      const stillPresent = new Set(rows.map((m) => m.id));
      const anyCompleted = pendingBefore.some((mutation) => !stillPresent.has(mutation.id));
      if (anyCompleted) {
        await reloadPr();
        if (pendingEnabled && pendingBefore.some((mutation) => !stillPresent.has(mutation.id) && mutationAffectsPendingReview(mutation.kind))) {
          await loadPendingReview();
        }
      }
      mutations = rows;
    }, 2000);
    return () => clearTimeout(timer);
  });

  async function handleRetry(id) {
    await retryMutation(id);
    await refreshMutations();
  }

  async function handleDiscard(id) {
    await discardMutation(id);
    await refreshMutations();
  }

  let commentDraft = $state("");
  let commentSubmitting = $state(false);
  let pendingComments = $derived(mutations.filter((m) => m.kind === "comment"));
  let pendingInline = $derived(mutations.filter((m) => m.kind === "inline-comment"));
  let pendingReviewMutations = $derived(
    mutations.filter((m) => ["pending-inline-comment", "edit-pending-comment", "delete-pending-comment", "discard-pending-review"].includes(m.kind)),
  );
  let pendingReviewStale = $derived(!!pendingReview && !!pr && pendingReview.headSha !== pr.headRefOid);
  let queuedReviewCommentCount = $derived(
    pendingReviewMutations.filter((mutation) => mutation.kind === "pending-inline-comment" && mutation.state !== "failed").length,
  );
  let stagedReviewCommentCount = $derived((pendingReview?.comments.length ?? 0) + queuedReviewCommentCount);
  let failedPendingReviewMutations = $derived(pendingReviewMutations.filter((mutation) => mutation.state === "failed"));
  let hasPendingReviewWork = $derived(!!pendingReview || pendingReviewMutations.length > 0);
  let pendingReviewMutationBusy = $derived(pendingReviewMutations.some((mutation) => mutation.state === "pending"));
  let pendingReviewStarting = $derived(!pendingReview && queuedReviewCommentCount > 0);

  async function submitInlineComment(comment) {
    await enqueueMutation(repo, number, { kind: "inline-comment", headSha: pr.headRefOid, ...comment });
    await refreshMutations();
  }

  async function stageInlineComment(comment) {
    await enqueueMutation(repo, number, { kind: "pending-inline-comment", headSha: pr.headRefOid, ...comment });
    await refreshMutations();
  }

  async function editPendingComment(commentId, body) {
    await enqueueMutation(repo, number, { kind: "edit-pending-comment", reviewId: pendingReview.id, commentId, body });
    await refreshMutations();
  }

  async function deletePendingComment(commentId) {
    await enqueueMutation(repo, number, { kind: "delete-pending-comment", reviewId: pendingReview.id, commentId });
    await refreshMutations();
  }

  async function discardPendingReview() {
    if (!pendingReview) return;
    pendingReviewActionError = "";
    try {
      await enqueueMutation(repo, number, { kind: "discard-pending-review", reviewId: pendingReview.id });
      await refreshMutations();
    } catch (error) {
      pendingReviewActionError = presentMutationError("discard pending review", error).message;
    }
  }

  function requestDiscardPendingReview() {
    pendingReviewActionError = "";
    confirmAction = {
      title: "Discard pending review?",
      message: `${pendingReview.comments.length} staged comment${pendingReview.comments.length === 1 ? "" : "s"} will be permanently removed from GitHub.`,
      confirmLabel: "Discard review",
      danger: true,
      run: discardPendingReview,
    };
  }

  async function submitComment() {
    if (signedOut || commentSubmitting || !commentDraft.trim()) return;
    commentSubmitting = true;
    try {
      await enqueueMutation(repo, number, { kind: "comment", body: commentDraft });
      commentDraft = "";
      await refreshMutations();
    } finally {
      commentSubmitting = false;
    }
  }

  function onCommentKeydown(e) {
    if (e.isComposing || e.shiftKey || e.altKey) return;
    if (!(e.metaKey || e.ctrlKey) || e.key !== "Enter") return;
    e.preventDefault();
    submitComment();
  }

  let quickActionBusy = $state(null);
  let quickActionError = $state("");
  // The repository's committed config text (null when it has none), shown from the per-repo cache while it refreshes.
  let committedQuickActions = $state({ repo: "", text: null });
  let quickActionsRepo = $derived(pr && liveState ? repo : "");
  $effect(() => {
    const forRepo = quickActionsRepo;
    if (!forRepo) return;
    committedQuickActions = { repo: forRepo, text: committedQuickActionsCache.get(forRepo) ?? null };
    let cancelled = false;
    const load = (attempt) =>
      repoQuickActions(forRepo).then(
        (res) => {
          if (cancelled) return;
          if (res.status === "fetching" && attempt < 10) {
            setTimeout(() => !cancelled && load(attempt + 1), 1500);
            return;
          }
          if (res.status === "ok") committedQuickActionsCache.set(forRepo, res.content);
          else if (res.status === "not-found") committedQuickActionsCache.delete(forRepo);
          else return;
          committedQuickActions = { repo: forRepo, text: res.status === "ok" ? res.content : null };
        },
        () => {},
      );
    load(0);
    return () => (cancelled = true);
  });
  let resolvedQuickActions = $derived(
    quickActionsRepo
      ? resolveQuickActions({
          committed: committedQuickActions.repo === quickActionsRepo ? committedQuickActions.text : null,
          personal: prefs.personalQuickActions,
          repo: quickActionsRepo,
          takenKeys: new Set(keybindAgents.map((a) => a.keybind)),
        })
      : { actions: [], errors: [] },
  );
  // Uppercase keybinds are typed with Shift, shown "⇧P" like the key bar's "⇧E". A label action is done once the PR has its label.
  let quickActions = $derived(
    resolvedQuickActions.actions.map((a) => ({
      ...a,
      keyLabel: a.keybind && a.keybind !== a.keybind.toLowerCase() ? `⇧${a.keybind}` : a.keybind,
      done: a.kind === "label" && appliedLabels.has(a.value),
    })),
  );

  async function runQuickAction(action) {
    if (quickActionBusy || action.done) return;
    if (action.kind === "label" && action.value === "order" && (cancelOrderBusy || cancelOrderPending)) return;
    quickActionBusy = action.id;
    quickActionError = "";
    try {
      await enqueueMutation(repo, number, quickActionMutation(action.kind, action.value));
      await refreshMutations();
    } catch (error) {
      quickActionError = presentMutationError(action.kind === "label" ? `add label ${action.value}` : `post ${action.label}`, error).message;
    } finally {
      quickActionBusy = null;
    }
  }

  async function submitReply(rootCommentId, body) {
    await enqueueMutation(repo, number, { kind: "reply-to-thread", rootCommentId, body });
    await refreshMutations();
  }

  let resolveError = $state("");
  let resolvingAll = $state(false);

  async function submitResolve(threadId, isResolved, codeScanningDismissal) {
    resolveError = "";
    try {
      await enqueueMutation(repo, number, { kind: "resolve-thread", threadId, resolved: !isResolved, ...(codeScanningDismissal ? { codeScanningDismissal } : {}) });
      await refreshMutations();
    } catch (error) {
      resolveError = presentMutationError("resolve comment", error).message;
      throw error;
    }
  }

  function requestResolveAll() {
    const targetRepo = repo;
    const targetNumber = number;
    const threads = bulkResolvableThreads;
    if (!threads.length) return;
    confirmAction = {
      title: `Resolve ${threads.length === 1 ? "1 comment" : `all ${threads.length} comments`}?`,
      message: "Resolves open review comments, excluding CodeQL alerts. Dismiss CodeQL alerts individually with a reason.",
      confirmLabel: "Resolve review comments",
      run: async () => {
        resolvingAll = true;
        try {
          for (const thread of threads) {
            await enqueueMutation(targetRepo, targetNumber, { kind: "resolve-thread", threadId: thread.id, resolved: true });
          }
        } catch (error) {
          if (repo === targetRepo && number === targetNumber) resolveError = presentMutationError("resolve all comments", error).message;
        } finally {
          resolvingAll = false;
          if (repo === targetRepo && number === targetNumber) {
            try { await refreshMutations(); }
            catch (error) { resolveError = presentMutationError("refresh comments", error).message; }
          }
        }
      },
    };
  }

  let pendingReviewCommentIds = $derived(new Set((pendingReview?.comments ?? []).map((comment) => comment.id)));
  const EMPTY_NODES = [];
  let reviewThreads = $derived(pr?.reviewThreads.nodes ?? EMPTY_NODES);
  let conversationComments = $derived(pr?.comments.nodes ?? EMPTY_NODES);
  let conversationReviews = $derived(pr?.reviews.nodes ?? EMPTY_NODES);
  let conversationCommits = $derived(pr?.commitList.nodes ?? EMPTY_NODES);
  // Detail responses already exclude unpublished review comments. Keep published cards mounted
  // while the separate draft-review request loads or retries, preserving scroll and reply drafts.
  let publishedThreads = $derived(
    reviewThreads.filter(
      (thread) => !thread.comments.nodes.some((comment) => pendingReviewCommentIds.has(comment.databaseId)),
    ),
  );

  let mutationsByThread = $derived.by(() => {
    const map = new Map();
    const commentIdToThreadId = new Map();
    for (const t of publishedThreads) {
      for (const c of t.comments.nodes) {
        if (c.databaseId) commentIdToThreadId.set(c.databaseId, t.id);
      }
    }
    const add = (threadId, m) => {
      if (!map.has(threadId)) map.set(threadId, []);
      map.get(threadId).push(m);
    };
    for (const m of mutations) {
      if (m.kind === "reply-to-thread") {
        const threadId = commentIdToThreadId.get(m.payload.rootCommentId);
        if (threadId) add(threadId, m);
      } else if (m.kind === "resolve-thread") {
        add(m.payload.threadId, m);
      }
    }
    return map;
  });

  let bulkResolvableThreads = $derived(publishedThreads.filter((thread) => !thread.isResolved &&
    !isCodeScanningThread(thread) &&
    !(mutationsByThread.get(thread.id) ?? []).some((mutation) => mutation.kind === "resolve-thread")));

  function threadProps(thread) {
    return {
      pending: mutationsByThread.get(thread.id) ?? [],
      onReply: (rootCommentId, body) => submitReply(rootCommentId, body),
      onToggleResolve: (codeScanningDismissal) => submitResolve(thread.id, thread.isResolved, codeScanningDismissal),
      onRetry: handleRetry,
      onDiscard: handleDiscard,
      reveal: threadReveal?.threadId === thread.id ? threadReveal.seq : 0,
    };
  }

  let editingBody = $state(false);
  let bodyDraft = $state("");
  let editBodyMutations = $derived(mutations.filter((m) => m.kind === "edit-body"));
  let editBodyMutation = $derived(editBodyMutations.find((m) => m.state === "failed") ?? editBodyMutations[0]);
  let bodyRewrite = $derived(editBodyMutations.find((m) => !m.payload.tasks));
  // Ticks clicked but not yet acknowledged by the server.
  let unsentTasks = $state([]);
  let displayBody = $derived(
    bodyRewrite
      ? bodyRewrite.payload.body
      : pr?.body && setTasksByKey(pr.body, [...editBodyMutations.flatMap((m) => m.payload.tasks), ...unsentTasks]).body,
  );

  function startEditBody() {
    bodyDraft = pr.body;
    editingBody = true;
  }

  async function saveBody() {
    if (!bodyDraft.trim()) return;
    if (bodyDraft === pr.body) {
      editingBody = false;
      return;
    }
    const body = bodyDraft;
    editingBody = false;
    await enqueueMutation(repo, number, { kind: "edit-body", body });
    await refreshMutations();
  }

  // Ticks only carry intents; the server applies every queued tick to GitHub's current copy in one write.
  let descriptionEl = $state(null);
  let descriptionHtml = $derived(renderMarkdown(displayBody));
  let tasksEnabled = $derived(features.taskEdits && !editingBody && !bodyRewrite);
  let displayTasks = $derived(tasksEnabled ? taskMarkers(displayBody) : []);
  let taskSends = Promise.resolve();

  $effect(() => {
    void descriptionHtml;
    if (!descriptionEl) return;
    for (const input of descriptionEl.querySelectorAll("input[data-task]")) input.disabled = !tasksEnabled;
  });

  function toggleTask(e) {
    const input = e.target;
    if (!input.matches?.("input[data-task]")) return;
    const checked = input.checked;
    const marker = displayTasks[Number(input.dataset.task)];
    if (marker?.checked !== !checked || displayTasks.filter((other) => other?.key === marker.key).length !== 1) {
      input.checked = !checked;
      showFlash("This checkbox no longer matches the description; reload the PR and try again.");
      return;
    }
    const task = { key: marker.key, checked };
    unsentTasks = [...unsentTasks, task];
    // Sent one at a time so the server queues ticks in click order.
    taskSends = taskSends.finally(() => sendTask(repo, number, task, input));
  }

  async function sendTask(taskRepo, taskNumber, task, input) {
    const sent = () => (unsentTasks = unsentTasks.filter((unsent) => unsent !== task));
    try {
      await enqueueMutation(taskRepo, taskNumber, { kind: "edit-body", body: displayBody, tasks: [task] });
    } catch (error) {
      sent();
      input.checked = !task.checked;
      const failure = presentMutationError("save checkbox", error);
      showFlash(`${failure.title}: ${failure.message}`);
      return;
    }
    try {
      await refreshMutations();
    } finally {
      sent();
    }
  }

  function onBodyEditKey(e) {
    if (e.key === "Escape") {
      e.stopPropagation();
      e.preventDefault();
      editingBody = false;
    } else if (e.metaKey && e.key === "Enter") {
      e.preventDefault();
      saveBody();
    }
  }

  let editingTitle = $state(false);
  let titleDraft = $state("");
  let editTitleMutation = $derived(mutations.find((m) => m.kind === "edit-title"));
  let displayTitle = $derived(editTitleMutation ? editTitleMutation.payload.title : pr?.title);

  function startEditTitle() {
    titleDraft = displayTitle;
    editingTitle = true;
  }

  function cancelEditTitle() {
    editingTitle = false;
    titleDraft = "";
  }

  async function saveTitle() {
    const title = titleDraft.trim();
    if (!title || editTitleMutation) return;
    if (title === displayTitle) {
      cancelEditTitle();
      return;
    }
    editingTitle = false;
    await enqueueMutation(repo, number, { kind: "edit-title", title });
    await refreshMutations();
  }

  function onTitleEditKey(e) {
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      cancelEditTitle();
    }
  }

  function focusAndSelect(node) {
    node.focus();
    node.select();
  }

  let verdictEvent = $state("APPROVE");
  let verdictBody = $state("");
  let verdictSubmitting = $state(false);
  let verdictError = $state("");
  let verdictBodyFocused = $state(false);
  let reviewMenuOpen = $state(false);
  let verdictMutation = $derived(mutations.find((m) => m.kind === "review-verdict"));
  let reviewOptions = $derived(VERDICT_OPTIONS.filter(({ value }) =>
    value === "COMMENT" || (!pr?.viewerIsAuthor && (features.requestChanges || value === "APPROVE"))));
  let selectedVerdict = $derived(reviewOptions.find((option) => option.value === verdictEvent) ?? reviewOptions[0]);

  async function submitVerdict() {
    if (
      verdictSubmitting ||
      pendingReviewStale ||
      pendingReviewMutationBusy ||
      (pendingEnabled && pendingReviewState !== "ready")
    ) return;
    reviewMenuOpen = false;
    if (isGitLab(repo) && selectedVerdict.value === "APPROVE" && verdictBody.trim()) {
      verdictError = "Choose Comment to post your message, then approve separately.";
      return;
    }
    verdictSubmitting = true;
    verdictError = "";
    try {
      await enqueueMutation(repo, number, {
        kind: "review-verdict",
        event: selectedVerdict.value,
        headSha: pr.headRefOid,
        body: verdictBody,
        ...(pendingReview ? { pendingReviewId: pendingReview.id } : {}),
      });
      verdictBody = "";
      await refreshMutations();
    } catch (error) {
      verdictError = presentMutationError("submit review", error).message;
    } finally {
      verdictSubmitting = false;
    }
  }

  function onVerdictKeydown(e) {
    if (e.isComposing || e.shiftKey || e.altKey) return;
    if (!(e.metaKey || e.ctrlKey) || e.key !== "Enter") return;
    e.preventDefault();
    submitVerdict();
  }

  let stackEnabled = $derived(prefs.githubStacksEnabled && liveState && !isGitLab(repo));
  let stack = $state(null);
  let stackError = $state("");
  let stackLoading = $state(false);
  let stackRefresh = $state(null);
  let stackMutation = $derived(mutations.find((m) => m.kind === "stack-merge"));
  let stackAction = $derived(stackEnabled && (stack || stackError || stackLoading));
  let stackBlocker = $derived(stack && (stack.layers.find((l) => l.number === number)?.headSha !== pr?.headRefOid
    ? "This pull request changed. Refresh before merging."
    : stack.mergeThrough.blocker));

  $effect(() => {
    stack = null;
    stackError = "";
    stackLoading = false;
    if (!stackEnabled || !pr?.headRefOid) return;
    const controller = new AbortController();
    const url = `/api/pr/${repo}/${number}/stack${stackRefresh?.number === number && stackRefresh.repo === repo ? "?fresh=1" : ""}`;
    stackLoading = true;
    fetch(url, { signal: controller.signal }).then(async (res) => {
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || "Couldn't load stack");
      if (!controller.signal.aborted) stack = body.stack;
    }).catch((err) => {
      if (!controller.signal.aborted) stackError = err.message;
    }).finally(() => {
      if (!controller.signal.aborted) stackLoading = false;
    });
    return () => controller.abort();
  });

  function requestStackMerge() {
    if (!stack || stackBlocker || stackMutation || mergeMutation) return;
    if (mergeBlockedByQuota) {
      quotaMergeModal = true;
      return;
    }
    const { layers, method } = stack.mergeThrough;
    const action = stack.mergeQueue ? "Queue" : "Merge";
    const target = { repo, number, stack: stack.number, baseRef: stack.baseRef };
    confirmAction = {
      title: `${action} ${layers.length} ${layers.length === 1 ? "pull request" : "pull requests"} into ${target.baseRef}?`,
      message: `${layers.map((l) => `#${l.number}`).join(" → ")} · ${stack.mergeQueue ? "Merge queue" : method}`,
      confirmLabel: `${action} through #${number}`,
      run: async () => {
        try {
          await enqueueMutation(target.repo, target.number, {
            kind: "stack-merge", stack: target.stack, baseRef: target.baseRef, layers, method,
          });
          await refreshMutations();
        } catch (error) {
          mergeFlash.show(error.message);
        }
      },
    };
  }

  let mergeMutation = $derived(mutations.find((m) => m.kind === "merge"));
  let mergeMethodLabel = $derived(pr.mergeMethod === "merge" ? "merge commit" : pr.mergeMethod ?? "squash");
  let mergeActionMethodLabel = $derived(pr.mergeMethod === "merge" ? "commit" : pr.mergeMethod ?? "squash");
  let mergeConfirm = $state(false);
  let forceMergeConfirm = $state(false);
  let mergeMenuOpen = $state(false);
  let mergeMethodBusy = $state(false);
  let quotaStatus = $derived(quotaImpact(quota.resources, { restFallback: prefs.restFallbackEnabled, repo }));
  let mergeBlockedByQuota = $derived(!isGitLab(repo) && quotaStatus.mergeBlocked);
  let quotaMergeModal = $state(false);

  // an empty GitHub pool makes the merge call fail, so ask for confirmation only when
  // Cockpit can actually carry it out and offer GitHub's own merge button otherwise
  function requestMerge(force = false) {
    if (stackAction) return;
    if (signedOut) return;
    if (mergeBlockedByQuota) {
      quotaMergeModal = true;
      return;
    }
    mergeMenuOpen = false;
    forceMergeConfirm = force;
    mergeConfirm = !force;
  }

  function requestForceMergeShortcut() {
    if (mergeMutation || isGitLab(repo)) return false;
    const action = forceMergeShortcutAction(pr, mergeGate);
    if (action === null) return false;
    requestMerge(action === "force");
    return true;
  }

  function cancelMergeDecision() {
    mergeConfirm = false;
    forceMergeConfirm = false;
  }

  async function confirmMergeDecision() {
    const force = forceMergeConfirm;
    cancelMergeDecision();
    await submitMerge(force);
  }

  let mergeMethods = $derived([
    { value: "squash", label: "Squash and merge" },
    { value: "merge", label: isGitLab(repo) ? "Use project merge strategy" : "Create a merge commit" },
    ...(features.rebaseMerge ? [{ value: "rebase", label: "Rebase and merge" }] : []),
  ]);

  async function chooseMergeMethod(method) {
    mergeMethodBusy = true;
    try {
      const res = await fetch(`/api/pr/${repo}/${number}/merge-method`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ method }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || "Couldn't save merge method.");
      pr = { ...pr, mergeMethod: body.method, mergeMethodSource: body.source };
      mergeMenuOpen = false;
    } catch (err) {
      mergeFlash.show(err instanceof Error ? err.message : "Couldn't save merge method.");
    } finally {
      mergeMethodBusy = false;
    }
  }

  async function submitMerge(force = false) {
    if (mergeBlockedByQuota) {
      quotaMergeModal = true;
      return;
    }
    await enqueueMutation(repo, number, {
      kind: "merge",
      force,
      baseRef: pr.baseRefName,
      headSha: pr.headRefOid,
      method: pr.mergeMethod ?? "squash",
      source: pr.mergeMethodSource ?? "default",
    });
    await refreshMutations();
  }

  let autoMergeMutation = $derived(mutations.find((m) => m.kind === "auto-merge"));
  let githubAutoMergeMutation = $derived(mutations.find((m) => m.kind === "github-auto-merge"));
  let githubAutoMergeEnabled = $derived(Boolean(pr.autoMergeRequest));
  // one modal serves every plain yes/no confirmation, each entry carrying its own copy and action
  let confirmAction = $state(null);

  function runConfirmAction() {
    const action = confirmAction;
    confirmAction = null;
    action.run();
  }

  function requestClose() {
    confirmAction = { title: `Close #${number}?`, confirmLabel: "Close pull request", danger: true, run: submitClose };
  }

  function requestAutoMerge() {
    const enable = !pr.autoMergeEnabled;
    confirmAction = {
      title: `${enable ? "Arm" : "Disarm"} the auto-merge bot for #${number}?`,
      confirmLabel: enable ? "Arm" : "Disarm",
      run: () => submitAutoMerge(enable),
    };
  }

  function requestAutofix() {
    confirmAction = { title: `Arm the auto-fix agent for #${number}?`, confirmLabel: "Arm agent", run: submitAutofix };
  }

  function requestCiFix() {
    confirmAction = {
      title: "Fix failing CI with an agent?",
      message: `${failingChecks.length} failing check${failingChecks.length === 1 ? "" : "s"} on ${pr.headRefName}`,
      confirmLabel: "Fix with agent",
      run: submitCiFix,
    };
  }

  function requestConflictResolution() {
    confirmAction = {
      title: "Resolve conflicts with an agent?",
      message: `Conflicts in ${conflictFiles.length} file${conflictFiles.length === 1 ? "" : "s"}, pushed to ${pr.headRefName}`,
      confirmLabel: "Resolve conflicts",
      run: submitConflictResolution,
    };
  }

  function requestCustomAgent(def) {
    confirmAction = {
      title: `Arm the "${def.name || "custom"}" agent for #${number}?`,
      confirmLabel: "Arm agent",
      run: () => submitCustom(def),
    };
  }

  let keybindAgents = $derived(prefs.agents.filter((a) => a.trigger === "keybind" && a.enabled && a.keybind));
  const runLabel = (run) => (run.agent_id && prefs.agents.find((a) => a.id === run.agent_id)?.name) || run.kind;

  async function submitAutoMerge(enable) {
    await enqueueMutation(repo, number, { kind: "auto-merge", enable });
    await refreshMutations();
    await reloadPr();
    await loadAgent();
  }

  async function submitGithubAutoMerge(enable) {
    const payload = enable
      ? { kind: "github-auto-merge", enable: true, method: pr.mergeMethod ?? "squash" }
      : { kind: "github-auto-merge", enable: false };
    await enqueueMutation(repo, number, payload);
    mergeMenuOpen = false;
    await refreshMutations();
    await waitForMutation("github-auto-merge", () => Boolean(pr.autoMergeRequest) === enable);
  }

  let agent = $state(null);
  let agentLog = $state(null);
  let showAgentLog = $state(false);

  async function loadAgent() {
    try {
      const agents = await fetchAgents();
      agent = agents.find((a) => a.repo === repo && a.number === number) ?? null;
    } catch {
      agent = null;
    }
  }

  async function toggleAgentLog() {
    showAgentLog = !showAgentLog;
    if (showAgentLog) agentLog = await fetchAgentLog(repo, number);
  }

  function requestKillAgent() {
    confirmAction = { title: "Kill the running agent?", confirmLabel: "Kill agent", danger: true, run: killRunningAgent };
  }

  async function killRunningAgent() {
    await killAgent(repo, number);
    await loadAgent();
    if (tab === "agents") await loadAgentRuns();
  }

  let agentRuns = $state([]);
  let selectedRunId = $state(null);
  let runDetail = $state(null);
  let runDetailLoading = $state(false);
  let showRawLog = $state(false);

  async function loadAgentRuns() {
    try {
      agentRuns = await fetchAgentRuns(repo, number);
    } catch {
      agentRuns = [];
    }
  }

  async function selectRun(id) {
    selectedRunId = id;
    runDetail = null;
    showRawLog = false;
    runDetailLoading = true;
    try {
      runDetail = await fetchAgentRunDetail(id);
    } finally {
      runDetailLoading = false;
    }
  }

  // refreshes the open run in place - keeps expanded turns and raw-log toggle, follows the tail only if the user is already there
  async function refreshRunDetail() {
    const id = selectedRunId;
    let detail;
    try {
      detail = await fetchAgentRunDetail(id);
    } catch {
      return;
    }
    if (id !== selectedRunId || tab !== "agents") return;
    const page = document.querySelector(".page");
    const atBottom = page.scrollHeight - page.scrollTop - page.clientHeight < 40;
    runDetail = detail;
    if (atBottom) {
      await tick();
      page.scrollTop = page.scrollHeight;
    }
  }

  function runTime(run) {
    if (run.state === "running") return relativeTime(run.started_at);
    return run.ended_at ? `${relativeTime(run.ended_at)} · ${durationText(run.started_at, run.ended_at)}` : relativeTime(run.started_at);
  }

  $effect(() => {
    if (tab !== "agents" || !pr) return;
    loadAgentRuns();
    const timer = setInterval(() => {
      loadAgentRuns();
      if (selectedRunId && runDetail?.run.state === "running") refreshRunDetail();
    }, 5000);
    return () => clearInterval(timer);
  });

  let promptOpen = $state(false);
  let promptText = $state("");
  let promptError = $state(null);
  let promptBusy = $state(false);

  async function submitPrompt() {
    const instruction = promptText.trim();
    if (!instruction || promptBusy) return;
    promptBusy = true;
    promptError = null;
    try {
      await promptAgent(repo, number, instruction);
      promptOpen = false;
      promptText = "";
      await loadAgent();
    } catch (e) {
      promptError = e instanceof Error ? e.message : String(e);
    } finally {
      promptBusy = false;
    }
  }

  let autofixBusy = $state(false);
  let autofixError = $state(null);
  let conflictResolveBusy = $state(false);
  let conflictResolveError = $state(null);
  let ciFixBusy = $state(false);
  let ciFixError = $state(null);

  async function submitAutofix() {
    if (autofixBusy || agent?.state === "running" || prIsGreen || mergedState) return;
    autofixBusy = true;
    autofixError = null;
    try {
      await autofixAgent(repo, number);
      await loadAgent();
    } catch (e) {
      autofixError = e instanceof Error ? e.message : String(e);
    } finally {
      autofixBusy = false;
    }
  }

  async function submitConflictResolution() {
    if (conflictResolveBusy || agent?.state === "running" || !hasConflicts) return;
    conflictResolveBusy = true;
    conflictResolveError = null;
    const instruction = conflictFixPrompt();
    try {
      await promptAgent(repo, number, instruction);
      await loadAgent();
      await loadAgentRuns();
    } catch (e) {
      conflictResolveError = e instanceof Error ? e.message : String(e);
    } finally {
      conflictResolveBusy = false;
    }
  }

  async function submitCiFix() {
    if (ciFixBusy || agent?.state === "running" || !pr || !failingChecks.length) return;
    ciFixBusy = true;
    ciFixError = null;
    const instruction = ciFixPrompt({ repo, number, branch: pr.headRefName, checks: failingChecks });
    try {
      await promptAgent(repo, number, instruction);
      await loadAgent();
      await loadAgentRuns();
    } catch (e) {
      ciFixError = e instanceof Error ? e.message : String(e);
    } finally {
      ciFixBusy = false;
    }
  }

  let customBusy = $state(false);
  let customError = $state(null);

  async function submitCustom(agentDef) {
    if (customBusy || agent?.state === "running") return;
    customBusy = true;
    customError = null;
    try {
      await customAgent(repo, number, agentDef.id);
      await loadAgent();
    } catch (e) {
      customError = e instanceof Error ? e.message : String(e);
    } finally {
      customBusy = false;
    }
  }

  function onPromptKey(e) {
    if (e.key === "Escape") {
      e.stopPropagation();
      e.preventDefault();
      promptOpen = false;
    } else if (e.key === "Enter" && !e.shiftKey) {
      e.stopPropagation();
      e.preventDefault();
      submitPrompt();
    }
  }

  const focusOnMount = (node) => node.focus();

  const sizeToTextOnMount = (node) => {
    node.focus();
    requestAnimationFrame(() => {
      const cap = Math.round(window.innerHeight * 0.7);
      node.style.height = "auto";
      node.style.height = Math.min(cap, Math.max(160, node.scrollHeight)) + "px";
    });
  };

  $effect(() => {
    if (!pr) return;
    loadAgent();
    loadAgentRuns();
  });

  $effect(() => {
    if (!pr?.autoMergeEnabled && agent?.state !== "running") return;
    const timer = setInterval(() => {
      loadAgent();
      if (tab !== "agents") loadAgentRuns();
    }, 5000);
    return () => clearInterval(timer);
  });

  let liveState = $derived(!!pr && pr.state.toUpperCase() === "OPEN");
  let approvedForMerge = $derived(!!pr && liveState && isApprovedForSafeMerge(pr, prefs.safeMergeApprovalEnabled));
  let mergeApprovalBusy = $state(false);

  async function toggleMergeApproval() {
    if (!pr || !liveState || !prefs.safeMergeApprovalEnabled || mergeApprovalBusy) return;
    const next = !approvedForMerge;
    mergeApprovalBusy = true;
    try {
      const confirmed = await setMergeApproval(repo, number, next);
      if (pr) pr = { ...pr, approvedForSafeMerge: confirmed };
    } catch (err) {
      mergeFlash.show(err instanceof Error ? err.message : `Couldn't ${next ? "approve" : "revoke approval for"} PR.`);
    } finally {
      mergeApprovalBusy = false;
    }
  }

  let stateChip = $derived.by(() => {
    if (!pr) return { label: "", tone: "wait" };
    const s = pr.state.toUpperCase();
    if (s === "MERGED") return { label: "merged", tone: "merged" };
    if (s === "CLOSED") return { label: "closed", tone: "closed" };
    if (appliedLabels.has("order")) return { label: "ordered", tone: "wait" };
    if (approvedForMerge) return { label: "approved", tone: "approved" };
    if (pr.isDraft) return { label: "draft", tone: "wait" };
    return { label: "open", tone: "ready" };
  });

  let mergedState = $derived(!!pr && pr.state.toUpperCase() === "MERGED");
  let canReview = $derived(!signedOut && !mergedState && !pr?.viewerIsAuthor);
  let onLocalBranch = $derived(!!pr && pr.localBranch === pr.headRefName);
  let hasConflicts = $derived(!!pr && (pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "DIRTY"));

  async function loadConflictFiles(key) {
    conflictFilesState = "loading";
    conflictFilesError = null;
    try {
      const next = await fetchConflictFiles(repo, number);
      if (key !== loadedConflictKey) return;
      conflictFiles = next;
      conflictFilesState = "ready";
    } catch (e) {
      if (key !== loadedConflictKey) return;
      conflictFiles = [];
      conflictFilesState = "error";
      conflictFilesError = e instanceof Error ? e.message : String(e);
    }
  }

  $effect(() => {
    const key = hasConflicts ? `${repo}#${number}#${pr.headRefOid}#${pr.baseRefOid ?? pr.baseRefName}` : "";
    if (!key) {
      loadedConflictKey = "";
      conflictFiles = [];
      conflictFilesState = "idle";
      conflictFilesError = null;
      return;
    }
    if (key === loadedConflictKey) return;
    loadedConflictKey = key;
    loadConflictFiles(key);
  });

  $effect(() => {
    const key = pr && tab === "conversation"
      ? `${repo}#${number}#${pr.headRefOid}#${pr.baseRefOid ?? ""}#${testPattern.source}`
      : "";
    if (!key || key === loadedCommitStatsKey) return;
    loadedCommitStatsKey = key;
    const controller = new AbortController();
    let finished = false;
    fetchPrCommitStats(repo, number, testPattern, controller.signal).then(
      (res) => {
        finished = true;
        if (key !== loadedCommitStatsKey) return;
        commitLineCounts = res.commits ?? {};
      },
      () => {
        finished = true;
      },
    );
    return () => {
      controller.abort();
      if (!finished && loadedCommitStatsKey === key) loadedCommitStatsKey = "";
    };
  });

  let rollup = $derived(pr?.lastCommit.nodes[0]?.commit.statusCheckRollup ?? null);

  let checks = $derived.by(() => buildChecks(rollup));
  let failingChecks = $derived(checks.filter((check) => check.bucket === "failing"));
  let checkCounts = $derived.by(() => countChecks(checks));
  let checkSummary = $derived(summarizeChecks(checkCounts));
  let checkSections = $derived.by(() => sectionizeChecks(checks));
  let promptDiff = $derived(promptDiffLink(rollup));

  let hasFailing = $derived((checkCounts.failing ?? 0) > 0);
  let showSuccessful = $state(false);
  let showSkipped = $state(false);

  let ci = $derived.by(() => {
    const s = rollup?.state;
    if (s === "SUCCESS") return { icon: "success", tone: "ready", text: "All checks passed" };
    if (s === "FAILURE" || s === "ERROR") return { icon: "failure", tone: "fail", text: "Checks failed" };
    if (s === "PENDING") return { icon: "pending", tone: "wait", text: "Checks running" };
    return { icon: "neutral", tone: "wait", text: "No checks" };
  });

  let ciDetail = $derived.by(() => {
    const total = checks.length;
    const passed = checkCounts.success ?? 0;
    const failing = checkCounts.failing ?? 0;
    const pending = (checkCounts.queued ?? 0) + (checkCounts.expected ?? 0) + (checkCounts.in_progress ?? 0);
    if (rollup?.state === "SUCCESS") return total ? `${total} check${total === 1 ? "" : "s"}` : "Complete";
    if (rollup?.state === "FAILURE" || rollup?.state === "ERROR") {
      const cancelled = checkCounts.cancelled ?? 0;
      const verdict = failing || !cancelled ? `${failing || 1} failing` : `${cancelled} cancelled`;
      return `${verdict}${passed ? ` · ${passed} passed` : ""}`;
    }
    if (rollup?.state === "PENDING") return `${pending || total} check${(pending || total) === 1 ? "" : "s"} remaining`;
    return "No checks have been reported";
  });

  function copyCiFixPrompt() {
    if (!pr || !failingChecks.length) return;
    const prompt = ciFixPrompt({ repo, number, branch: pr.headRefName, checks: failingChecks });
    navigator.clipboard.writeText(prompt).then(
      () => fixPromptCopied.show("ci"),
      () => showFlash("Couldn't copy the CI fix prompt."),
    );
  }

  function conflictFixPrompt() {
    if (!pr) return "";
    const paths = conflictFiles.map((path) => `- ${path}`).join("\n");
    return `Resolve the merge conflicts on ${repo} PR #${number}.\n\nPR: ${reviewUrl(repo, number)}\nBranch: ${pr.headRefName}\nBase: ${pr.baseRefName}\n\nConflicting files:\n${paths}\n\nFetch origin/${pr.baseRefName} and merge it into ${pr.headRefName}. Resolve every conflict faithfully, preserving the intent of both sides. Do not change unrelated code. Run the narrowest relevant validation, commit the merge resolution, and push only to ${pr.headRefName}.`;
  }

  function copyConflictFixPrompt() {
    if (!pr || conflictFilesState !== "ready" || !conflictFiles.length) return;
    navigator.clipboard.writeText(conflictFixPrompt()).then(
      () => fixPromptCopied.show("conflict"),
      () => showFlash("Couldn't copy the conflict fix prompt."),
    );
  }

  let mergeGate = $derived.by(() => evalMergeGate(pr, rollup?.state ?? null));

  let forceMergeAvailable = $derived(!isGitLab(repo) && evalForceMerge(pr, mergeGate));

  let updateMutation = $derived(mutations.find((m) => m.kind === "update-branch"));

  async function submitUpdateBranch() {
    if (stackAction) return;
    await enqueueMutation(repo, number, { kind: "update-branch" });
    await refreshMutations();
  }

  async function switchToLocalBranch() {
    if (!pr?.localCheckoutPath || localBranchBusy) return;
    localBranchBusy = true;
    try {
      const result = await switchLocalBranch(repo, pr.headRefName);
      pr = { ...pr, localBranch: result.branch };
      showFlash(result.alreadyOnBranch ? `Already on ${pr.headRefName}.` : `Switched ${result.checkoutPath} to ${pr.headRefName}.`);
    } catch (err) {
      showFlash(err instanceof Error ? err.message : "Couldn't switch branches.");
    } finally {
      localBranchBusy = false;
    }
  }

  function editorTargetFromDiff() {
    if (tab !== "files" || files.length === 0) return null;
    const pane = document.querySelector(".diff-pane");
    if (!pane) return null;
    const paneRect = pane.getBoundingClientRect();
    const centerY = paneRect.top + paneRect.height / 2;
    let section = document.querySelector('[id^="diff-file-"]:hover');
    let index = section ? Number(section.id.slice("diff-file-".length)) : -1;
    if (!files[index]) {
      let distance = Infinity;
      for (let i = 0; i < files.length; i++) {
        const candidate = document.getElementById(`diff-file-${i}`);
        if (!candidate) continue;
        const rect = candidate.getBoundingClientRect();
        const candidateDistance = centerY < rect.top ? rect.top - centerY : centerY > rect.bottom ? centerY - rect.bottom : 0;
        if (candidateDistance < distance) {
          section = candidate;
          index = i;
          distance = candidateDistance;
        }
      }
    }
    if (!section || !files[index]) return null;
    let lineElement = section.querySelector(".line[data-new-line]:hover");
    if (!lineElement) {
      let distance = Infinity;
      for (const candidate of section.querySelectorAll(".line[data-new-line]")) {
        const rect = candidate.getBoundingClientRect();
        const candidateDistance = Math.abs(rect.top + rect.height / 2 - centerY);
        if (candidateDistance < distance) {
          lineElement = candidate;
          distance = candidateDistance;
        }
      }
    }
    const line = Number(lineElement?.dataset.newLine);
    return { path: files[index].path, line: Number.isInteger(line) && line > 0 ? line : null };
  }

  function currentEditorTarget() {
    return editorTargetFromDiff() ?? (files[fileIndex] ? { path: files[fileIndex].path, line: null } : null);
  }

  async function openInlineEditor() {
    if (!pr || !fileEditable) {
      showFlash("Inline editing is only available for the current open pull request.");
      return;
    }
    if (tab !== "files") {
      goToTab("files");
      await tick();
    }
    for (let attempt = 0; attempt < 20 && !diffView; attempt++) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    if (!diffView || !(await diffView.openEditor(editorTargetFromDiff()))) {
      showFlash("Choose an editable file before opening the inline editor.");
    }
  }

  async function finishExternalEdit(sessionId) {
    const result = await window.cockpitShell?.finishEditor?.(sessionId);
    if (result?.error) showFlash(result.error);
  }

  async function openExternalEditor() {
    if (externalEditorBusy) return;
    if (!pr || !fileEditable) {
      showFlash("External editing is only available for the current open pull request.");
      return;
    }
    if (!window.cockpitShell?.openEditor) {
      showFlash("External editing is only available in the desktop app.");
      return;
    }
    const target = currentEditorTarget();
    if (!target) {
      showFlash("Choose an editable file before opening the external editor.");
      return;
    }
    externalEditorBusy = true;
    let result;
    try {
      result = await window.cockpitShell.openEditor(repo, number, target, pr.headRefOid);
    } catch (error) {
      showFlash(error instanceof Error ? error.message : "Couldn't open the external editor.");
      return;
    } finally {
      externalEditorBusy = false;
    }
    if (result?.error) {
      showFlash(result.error);
      return;
    }
    if (result?.warning && result.exitCode) showFlash(result.warning);
    if (!result?.changed) return;
    if (tab !== "files") {
      goToTab("files");
      await tick();
    }
    for (let attempt = 0; attempt < 20 && !diffView; attempt++) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    if (!diffView || !(await diffView.reviewExternalEdit(target, result.content, result.sessionId))) {
      await finishExternalEdit(result.sessionId);
      showFlash("Couldn't show the editor changes for this file.");
    }
  }

  // Materializing a checkout writes a full working tree; wait until the diff is on screen
  // so it never competes with loading, and skip PRs only read on other tabs.
  $effect(() => {
    if (!fileEditable || !pr?.headRefOid || !window.cockpitShell?.prepareEditor) return;
    if (tab !== "files" || files.length === 0) return;
    const key = `${repo}#${number}@${pr.headRefOid}`;
    if (key === preparedEditorKey) return;
    preparedEditorKey = key;
    void window.cockpitShell.prepareEditor(repo, number, pr.headRefOid);
  });

  function copyBranchName() {
    if (!pr?.headRefName) return;
    navigator.clipboard.writeText(pr.headRefName).then(
      () => branchCopied.show(),
      () => showFlash("Couldn't copy the branch name."),
    );
  }

  let readyMutation = $derived(mutations.find((m) => m.kind === "ready-for-review"));

  async function submitReadyForReview() {
    await enqueueMutation(repo, number, { kind: "ready-for-review" });
    await refreshMutations();
  }

  let draftMutation = $derived(mutations.find((m) => m.kind === "convert-to-draft"));

  async function submitConvertToDraft() {
    mergeMenuOpen = false;
    await enqueueMutation(repo, number, { kind: "convert-to-draft" });
    await refreshMutations();
  }

  let closeMutation = $derived(mutations.find((m) => m.kind === "close"));

  async function submitClose() {
    await enqueueMutation(repo, number, { kind: "close" });
    await refreshMutations();
  }

  const mergeFlash = timedFlag(2400);

  let reviewers = $derived.by(() => {
    if (!pr) return [];
    const latest = new Map();
    for (const r of pr.reviews.nodes) {
      if (!r.author) continue;
      if (r.state === "COMMENTED" && latest.has(r.author.login)) continue;
      latest.set(r.author.login, { state: r.state, avatarUrl: r.author.avatarUrl });
    }
    for (const c of pr.comments.nodes) {
      const who = c.author?.login;
      if (who && (KNOWN_BOT_LOGINS.has(who) || pr.reviewerScores?.[who]) && !latest.has(who)) latest.set(who, { state: "COMMENTED", avatarUrl: c.author.avatarUrl });
    }
    for (const req of pr.reviewRequests.nodes) {
      const who = req.requestedReviewer?.login ?? req.requestedReviewer?.name;
      if (who && !latest.has(who)) latest.set(who, { state: "PENDING", avatarUrl: req.requestedReviewer?.avatarUrl });
    }
    return [...latest.entries()].map(([login, v]) => ({ login, state: v.state, avatarUrl: v.avatarUrl }));
  });
  let approvedReviewers = $derived(reviewers.filter((reviewer) => reviewer.state === "APPROVED"));
  let primaryApprover = $derived(approvedReviewers[0] ?? null);

  function activateApprovalMarker() {
    if (canReview) {
      if (tab !== "conversation" && !goToTab("conversation")) return;
      requestAnimationFrame(() => focusWhenReady("#verdict-control"));
      return;
    }
    pickerMode = "review";
  }

  let greptileMeta = $derived(pr ? greptileReviewMeta(pr) : { confidence: null, reviewedSha: null, unresolvedCount: 0 });
  let greptileState = $derived(pr ? greptileStatus(greptileMeta, pr.headRefOid) : null);

  function greptileTitle(status) {
    if (status === "stale") return "reviewed before recent pushes - the score may no longer reflect the current state";
    if (status === "addressed") return "reviewed before recent pushes, but every thread that reviewer left is resolved";
    return "Greptile confidence";
  }

  let repoUsers = $state([]);
  let pickerMode = $state(null);
  let rangeOpen = $state(false);
  const peopleFlash = timedFlag(2000);

  let pendingAssign = $derived(mutations.filter((m) => m.kind === "assign"));
  let pendingUnassign = $derived(mutations.filter((m) => m.kind === "unassign"));
  let pendingReviewers = $derived(mutations.filter((m) => m.kind === "request-reviewers"));
  let pendingUnreviewers = $derived(mutations.filter((m) => m.kind === "unrequest-reviewers"));
  let assignedByServer = $derived(new Set((pr?.assignees.nodes ?? []).map((a) => a.login)));
  let requestedByServer = $derived(new Set(reviewers.map((r) => r.login)));
  let assignedLogins = $derived.by(() => {
    const s = new Set(assignedByServer);
    for (const m of pendingAssign) if (m.state !== "failed") for (const login of m.payload.logins) s.add(login);
    for (const m of pendingUnassign) if (m.state !== "failed") for (const login of m.payload.logins) s.delete(login);
    return s;
  });
  let requestedLogins = $derived.by(() => {
    const s = new Set(requestedByServer);
    for (const m of pendingReviewers) if (m.state !== "failed") for (const login of m.payload.logins) s.add(login);
    for (const m of pendingUnreviewers) if (m.state !== "failed") for (const login of m.payload.logins) s.delete(login);
    return s;
  });

  function avatarFor(login) {
    return repoUsers.find((u) => u.login === login)?.avatarUrl ?? null;
  }

  async function submitAssign(login) {
    const kind = assignedLogins.has(login) ? "unassign" : "assign";
    await enqueueMutation(repo, number, { kind, logins: [login] });
    await refreshMutations();
  }

  async function submitRequestReviewer(login) {
    if (!requestedLogins.has(login) && login === pr.author?.login) {
      peopleFlash.show("can't request review from the author");
      return;
    }
    const kind = requestedLogins.has(login) ? "unrequest-reviewers" : "request-reviewers";
    await enqueueMutation(repo, number, { kind, logins: [login] });
    await refreshMutations();
  }

  let repoLabels = $state([]);
  let labelsByServer = $derived(new Set((pr?.labels.nodes ?? []).map((l) => l.name)));
  let appliedLabels = $derived(labelsAfterMutations(labelsByServer, mutations));
  let cancelOrderBusy = $state(false);
  let cancelOrderError = $state("");
  let cancelOrderMutation = $derived(mutations.find((m) => m.kind === "remove-labels" && m.payload.labels.includes("order") && m.payload.labels.includes("rush")));
  let cancelOrderPending = $derived(cancelOrderMutation?.state === "pending" || cancelOrderMutation?.state === "refreshing");
  let kitchenOrder = $derived(liveState && (appliedLabels.has("order") || cancelOrderMutation) &&
    (prefs.cookingSectionEnabled || [...labelsByServer].some((name) => name.startsWith("kitchen:"))));
  let kitchenServing = $derived(labelsByServer.has("kitchen: serving"));

  function requestCancelOrder() {
    const targetRepo = repo;
    const targetNumber = number;
    confirmAction = {
      title: `Cancel Kitchen order for #${number}?`,
      message: "Removes order and rush from this PR. Kitchen picks up the cancellation on its next cycle; other ordered PRs in the stack may regroup.",
      confirmLabel: "Cancel order",
      danger: true,
      run: async () => {
        cancelOrderBusy = true;
        cancelOrderError = "";
        try {
          await enqueueMutation(targetRepo, targetNumber, { kind: "remove-labels", labels: ["order", "rush"] });
          if (repo === targetRepo && number === targetNumber) await refreshMutations();
        } catch (error) {
          if (repo === targetRepo && number === targetNumber) cancelOrderError = presentMutationError("cancel Kitchen order", error).message;
        } finally {
          if (repo === targetRepo && number === targetNumber) cancelOrderBusy = false;
        }
      },
    };
  }

  let repoLabelsState = $state("idle");
  let repoLabelsRequest = 0;

  // Every load starts from an empty catalog, so a late answer for an earlier request or repo never lands.
  function loadRepoLabels() {
    const request = ++repoLabelsRequest;
    const forRepo = repo;
    const current = () => request === repoLabelsRequest && repo === forRepo;
    repoLabels = [];
    repoLabelsState = "loading";
    fetchRepoLabels(forRepo).then(
      (labels) => {
        if (!current()) return;
        repoLabels = labels;
        repoLabelsState = "ready";
      },
      () => {
        if (current()) repoLabelsState = "failed";
      },
    );
  }

  function openLabelPicker() {
    pickerMode = "labels";
    loadRepoLabels();
  }

  async function submitLabel(name) {
    const kind = appliedLabels.has(name) ? "remove-labels" : "add-labels";
    await enqueueMutation(repo, number, { kind, labels: [name] });
    await refreshMutations();
  }

  let timeline = $derived.by(() => {
    const events = [];
    for (const c of conversationComments) {
      events.push({ kind: "comment", id: `comment-${c.id}`, databaseId: c.databaseId ?? null, author: c.author?.login, avatarUrl: c.author?.avatarUrl, body: c.body, at: c.createdAt, state: null, reactions: c.reactions });
    }
    for (const r of conversationReviews) {
      if (!r.submittedAt) continue;
      if (!r.body && r.state === "COMMENTED") continue;
      events.push({ kind: "review", id: `review-${r.id}`, databaseId: r.databaseId ?? null, author: r.author?.login, avatarUrl: r.author?.avatarUrl, body: r.body, at: r.submittedAt, state: r.state, reactions: r.reactions });
    }
    for (const t of publishedThreads) {
      const at = t.comments.nodes[0]?.createdAt;
      if (!at) continue;
      events.push({ kind: "thread", id: `thread-${t.id}`, thread: t, at });
    }
    for (const { commit } of conversationCommits) {
      events.push({
        kind: "commit",
        id: `commit-${commit.oid}`,
        author: commit.author?.user?.login ?? commit.author?.name ?? null,
        avatarUrl: commit.author?.user?.avatarUrl,
        headline: commit.messageHeadline,
        additions: commit.additions ?? null,
        deletions: commit.deletions ?? null,
        oid: commit.oid,
        parentOid: commit.parents?.nodes?.[0]?.oid ?? null,
        ciState: commit.statusCheckRollup?.state ?? null,
        at: commit.committedDate,
      });
    }
    const orderedEvents = events.sort((a, b) => new Date(a.at) - new Date(b.at));
    const pendingEvents = pendingComments.map((mutation) => ({ kind: "pending-comment", id: `pending-comment-${mutation.id}`, mutation }));
    return prefs.newestCommentsFirst ? [...pendingEvents, ...orderedEvents.reverse()] : [...orderedEvents, ...pendingEvents];
  });

  // The first screen of the timeline mounts with the tab; later events follow in idle batches.
  const TIMELINE_FIRST_BATCH = 30;
  const TIMELINE_BATCH = 40;
  let timelineShown = $derived.by(() => {
    tab;
    repo;
    number;
    return TIMELINE_FIRST_BATCH;
  });
  let shownTimeline = $derived(timeline.length > timelineShown ? timeline.slice(0, timelineShown) : timeline);
  $effect(() => {
    if (timelineShown >= timeline.length) return;
    return whenIdle(() => (timelineShown += TIMELINE_BATCH));
  });

  function showTimelineThrough(index) {
    if (index < timelineShown) return;
    timelineShown = index + 1;
    flushSync();
  }
  const FAILED_CI_STATES = new Set(["FAILURE", "ERROR"]);
  const RUNNING_CI_STATES = new Set(["PENDING", "EXPECTED"]);

  function commitCiLabel(state) {
    if (state === "SUCCESS") return "Checks passed";
    if (FAILED_CI_STATES.has(state)) return "Checks failed";
    if (RUNNING_CI_STATES.has(state)) return "Checks running";
    return "No workflow runs";
  }

  let threadSplit = $derived(anchorThreads(files, publishedThreads));
  let unresolvedTotal = $derived(publishedThreads.filter((t) => !t.isResolved).length);
  let prIsGreen = $derived(mergeGate.action === "merge" && unresolvedTotal === 0);
  let autofixDef = $derived(keybindAgents.find((a) => a.id === "autofix"));
  let commentLinks = $derived(botCommentLinks(pr?.comments.nodes ?? []));
  let previewLinks = $derived(previewCommentLinks(pr?.comments.nodes ?? []));
  let otherCommentLinks = $derived(commentLinks.filter((link) => !previewLinks.some((preview) => preview.url === link.url)));
  let fixShortcutTarget = $derived.by(() => {
    if (!autofixDef || agent?.state === "running" || mergedState) return null;
    if (failingChecks.length && !ciFixBusy) return "ci";
    if (hasConflicts && conflictFilesState === "ready" && conflictFiles.length && !conflictResolveBusy) return "conflict";
    if (!mergedState && !prIsGreen && !autofixBusy) return "autofix";
    return null;
  });

  const reviewTone = (state) =>
    state === "APPROVED"
      ? "ready"
      : state === "CHANGES_REQUESTED"
        ? "fail"
        : state === "PENDING"
          ? "wait"
          : "review";
  const stateLabel = (state) => state.toLowerCase().replace(/_/g, " ");

  let firstUnresolved = $derived(publishedThreads.find((t) => !t.isResolved) ?? null);
  let fileIndex = $state(0);
  let collapsedFiles = $state(new Set());
  let viewedFiles = $state(new Set());
  let hoveredDiffPath = $state(null);
  let selectedPath = $derived(files[fileIndex]?.path ?? null);

  let hiddenHere = $derived(prefs.hiddenReviewPaths[repo] ?? []);
  let testPattern = $derived(testMatcher(prefs.testPathRegex, [...hiddenHere, ...markedGenerated]));
  let excludedFiles = $derived(files.filter((f) => excludedPath(f.path, testPattern, generatedPaths)));
  let includedFiles = $derived(files.filter((f) => !excludedPath(f.path, testPattern, generatedPaths)));
  let headerChangeStats = $state(null);
  // Use the same cached row as the inbox, including generated-file classification. The PR-wide
  // summary must not depend on opening Files or on the commit range selected in that tab.
  $effect(() => {
    if (!pr) return;
    const key = prKeyOf(repo, number);
    const head = pr.headRefOid;
    const additions = pr.additions;
    const deletions = pr.deletions;
    void [refreshRevision, prefs.testPathRegex, hiddenHere, markedGenerated];
    let current = true;
    fetchPrRows([key]).then(({ rows }) => {
      const row = rows[key];
      if (current && row?.headSha === head && row.rawAdditions === additions && row.rawDeletions === deletions) {
        headerChangeStats = { key, head, additions: row.additions, deletions: row.deletions };
      }
    }).catch(() => {});
    return () => { current = false; };
  });
  let headerChanges = $derived.by(() => {
    if (!pr) return { additions: 0, deletions: 0 };
    if (headerChangeStats?.key === prKeyOf(repo, number) && headerChangeStats.head === pr.headRefOid) return headerChangeStats;
    // A direct link can render before its cached row is available. Use complete file metadata
    // without fetching the diff; incomplete file lists retain GitHub's totals.
    if (!pr.files?.nodes || pr.files.totalCount > pr.files.nodes.length) return pr;
    return pr.files.nodes.filter((file) => !excludedPath(file.path, testPattern, generatedPaths))
      .reduce((sum, file) => ({ additions: sum.additions + file.additions, deletions: sum.deletions + file.deletions }), { additions: 0, deletions: 0 });
  });
  const fileFilters = ["all", "hide", "only"];
  const fileFilterLabels = { all: "All files", hide: "Hide tests/generated", only: "Only tests/generated" };
  let fileFilter = $derived(excludedChoice ?? (prefs.hideExcludedDefault ? "hide" : "all"));
  let treeFiles = $derived(fileFilter === "hide" ? includedFiles : fileFilter === "only" ? excludedFiles : files);

  function startTreeResize(e) {
    e.preventDefault();
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startWidth = target.previousElementSibling?.getBoundingClientRect().width ?? treeWidth;
    const maxWidth = Math.min(TREE_MAX_WIDTH, target.parentElement.getBoundingClientRect().width * 0.6);
    function onMove(ev) {
      treeDesiredWidth = Math.max(TREE_MIN_WIDTH, Math.min(maxWidth, startWidth + (ev.clientX - startX)));
    }
    function onUp() {
      target.removeEventListener("pointermove", onMove);
      target.removeEventListener("pointerup", onUp);
      localStorage.setItem(TREE_WIDTH_KEY, String(treeDesiredWidth));
    }
    target.addEventListener("pointermove", onMove);
    target.addEventListener("pointerup", onUp);
  }

  // This PR's x choice; reopening the PR applies the default again.
  let excludedChoice = $state(null);
  // Folds the x group placed, kept apart from viewed files so each classified range and a later show
  // reconcile them without touching what the reviewer marked viewed.
  let groupFolds = new Set();
  let excludedFoldAppliedFor = null;

  function applyExcludedFolds(mode) {
    const next = new Set(collapsedFiles);
    for (const path of groupFolds) if (!viewedFiles.has(path)) next.delete(path);
    const hidden = mode === "hide" ? excludedFiles : mode === "only" ? includedFiles : [];
    groupFolds = new Set(hidden.map((f) => f.path).filter((path) => !viewedFiles.has(path)));
    for (const path of groupFolds) next.add(path);
    collapsedFiles = next;
  }

  $effect(() => {
    if (!prefs.loaded || !classifiedDiffKey || excludedFoldAppliedFor === classifiedDiffKey) return;
    excludedFoldAppliedFor = classifiedDiffKey;
    untrack(() => applyExcludedFolds(fileFilter));
  });

  function toggleExcludedFiles() {
    excludedChoice = fileFilters[(fileFilters.indexOf(fileFilter) + 1) % fileFilters.length];
    applyExcludedFolds(excludedChoice);
  }

  async function toggleDiffLayout() {
    const previous = prefs.diffLayout;
    prefs.diffLayout = previous === "split" ? "unified" : "split";
    try {
      await saveSettings({ diff_layout: prefs.diffLayout });
    } catch (err) {
      prefs.diffLayout = previous;
      showFlash(err instanceof Error ? err.message : "Couldn't save the diff layout.");
    }
  }

  function viewedFileStorageKey() {
    return `${VIEWED_FILES_KEY_PREFIX}${repo}#${number}${rangeKey === "all" ? "" : `:${rangeKey}`}`;
  }

  function loadViewedFileRecords() {
    try {
      const records = JSON.parse(localStorage.getItem(viewedFileStorageKey()) ?? "{}");
      return records && typeof records === "object" && !Array.isArray(records) ? records : {};
    } catch {
      return {};
    }
  }

  function saveViewedFileRecords(records) {
    try {
      const key = viewedFileStorageKey();
      if (Object.keys(records).length) localStorage.setItem(key, JSON.stringify(records));
      else localStorage.removeItem(key);
    } catch {
    }
  }

  function syncViewedFiles(nextFiles) {
    const nextCollapsed = new Set(collapsedFiles);
    for (const path of viewedFiles) nextCollapsed.delete(path);

    const records = loadViewedFileRecords();
    const nextViewed = new Set();
    const paths = new Set(nextFiles.map((file) => file.path));
    for (const path of Object.keys(records)) {
      if (!paths.has(path)) delete records[path];
    }
    for (const file of nextFiles) {
      const fingerprint = fileDiffFingerprint(file);
      if (records[file.path]?.fingerprint === fingerprint) {
        nextViewed.add(file.path);
        nextCollapsed.add(file.path);
      } else {
        delete records[file.path];
      }
    }
    viewedFiles = nextViewed;
    collapsedFiles = nextCollapsed;
    saveViewedFileRecords(records);
  }

  function updateViewedFiles(targetFiles, viewed) {
    const nextViewed = new Set(viewedFiles);
    const nextCollapsed = new Set(collapsedFiles);
    for (const file of targetFiles) {
      if (viewed) {
        nextViewed.add(file.path);
        nextCollapsed.add(file.path);
      } else {
        nextViewed.delete(file.path);
        nextCollapsed.delete(file.path);
      }
    }
    viewedFiles = nextViewed;
    collapsedFiles = nextCollapsed;

    const records = loadViewedFileRecords();
    for (const file of targetFiles) {
      if (viewed) records[file.path] = { fingerprint: fileDiffFingerprint(file) };
      else delete records[file.path];
    }
    saveViewedFileRecords(records);
  }

  function setFileViewed(file, viewed) {
    updateViewedFiles([file], viewed);
  }

  function toggleFileCollapse(file) {
    setFileViewed(file, !collapsedFiles.has(file.path));
  }

  function focusTarget(selector) {
    const el = document.querySelector(selector);
    if (!el) return;
    el.scrollIntoView({ block: "center" });
    el.focus();
  }

  function focusWhenReady(selector, tries = 20) {
    const el = document.querySelector(selector);
    if (el) {
      el.scrollIntoView({ block: "center" });
      el.focus();
    } else if (tries > 0) {
      requestAnimationFrame(() => focusWhenReady(selector, tries - 1));
    }
  }

  function fileSection(i) {
    diffView?.revealFile(i);
    return document.getElementById(`diff-file-${i}`);
  }

  function revealAnchoredReply(path, replyId, tries = 20) {
    const i = files.findIndex((f) => f.path === path);
    const el = i >= 0 ? fileSection(i) : null;
    if (el) {
      el.scrollIntoView({ block: "start" });
      focusWhenReady(`[data-reply-for="${replyId}"]`);
    } else if (tries > 0) {
      requestAnimationFrame(() => revealAnchoredReply(path, replyId, tries - 1));
    }
  }

  function revealReply() {
    if (!firstUnresolved) return;
    const anchored = !threadSplit.unanchored.some((t) => t.id === firstUnresolved.id);
    if (anchored) {
      if (tab !== "files") goToTab("files");
      if (collapsedFiles.has(firstUnresolved.path)) {
        const file = files.find((item) => item.path === firstUnresolved.path);
        if (file) setFileViewed(file, false);
      }
      revealAnchoredReply(firstUnresolved.path, firstUnresolved.id);
    } else {
      if (tab !== "conversation") goToTab("conversation");
      revealTimelineReply(firstUnresolved.id);
    }
  }

  function revealTimelineReply(threadId, tries = 20) {
    if (tab === "conversation") {
      showTimelineThrough(timeline.findIndex((event) => event.id === `thread-${threadId}`));
      focusWhenReady(`[data-reply-for="${threadId}"]`);
    } else if (tries > 0) {
      requestAnimationFrame(() => revealTimelineReply(threadId, tries - 1));
    }
  }

  // A comment link waits here until this PR's detail, and for an inline thread its diff, can place it.
  // `tab` is the tab the link switched to; once the page is there, leaving it abandons the link.
  let commentRequest = $state.raw(null);
  // Opens one resolved thread; the sequence lets a repeat link reopen a thread the reader collapsed.
  let threadReveal = $state.raw(null);
  let threadRevealSeq = 0;
  let spotlit = null;
  const COMMENT_SPOTLIGHT_MS = 1500;
  const COMMENT_RENDER_WAIT_MS = 4000;
  const MISSING_COMMENT = "Couldn’t find that comment on this pull request. It may have been deleted.";

  $effect(() => {
    const target = commentTarget;
    if (target) untrack(() => (commentRequest = commentLinkRequest(target)));
  });

  // `filesRequest` is the request Files handed back to Conversation. When that Files visit was the link's
  // own tab switch, the switch back replaces its history entry instead of stacking another.
  function commentLinkRequest(target, filesRequest = null) {
    return { target, viaConversation: !!filesRequest, replaceEntry: !!filesRequest?.tab, tab: null, arrived: false, settling: false };
  }

  $effect(() => {
    const request = commentRequest;
    if (!request || !pr || (pendingEnabled && pendingReviewState === "loading")) return;
    void [publishedThreads, tab, diffState];
    // Revealing flushes and scrolls the page, which waits until this effect's update has finished.
    queueMicrotask(() => {
      if (commentRequest === request) advanceCommentLink(request);
    });
  });

  function advanceCommentLink(request) {
    const place = locateCommentTarget(pr, publishedThreads, request.target);
    if (!place) {
      settleMissingComment(request);
      return;
    }
    const inFiles = !!place.thread && !request.viaConversation && threadOpensInFiles(place.thread);
    const wanted = inFiles ? "files" : "conversation";
    if (tab !== wanted) {
      if (request.arrived) commentRequest = null;
      else if (!request.tab) openCommentTab(request, wanted);
      return;
    }
    request.arrived = true;
    if (inFiles) {
      if (diffState === "error") commentRequest = commentLinkRequest(request.target, request);
      else if (diffState === "ready") revealCommentInFiles(request, place.thread);
      return;
    }
    commentRequest = null;
    const eventId = place.thread ? `thread-${place.thread.id}` : `${request.target.kind === "review" ? "review" : "comment"}-${place.node.id}`;
    const index = timeline.findIndex((event) => event.id === eventId);
    // A review without a body or verdict has no timeline entry of its own.
    if (index < 0) showFlash(MISSING_COMMENT);
    else revealCommentInConversation(request.target, index, place.thread);
  }

  // A cached detail can predate the comment, so a miss counts only once this visit's fetches settle.
  async function settleMissingComment(request) {
    if (request.settling) return;
    request.settling = true;
    await detailLoadPromise?.catch(() => {});
    await detailRefreshPromise?.catch(() => {});
    request.settling = false;
    if (commentRequest !== request || (pr && locateCommentTarget(pr, publishedThreads, request.target))) return;
    commentRequest = null;
    showFlash(MISSING_COMMENT);
  }

  function openCommentTab(request, next) {
    if (tab === "files" && !finishFileEdit()) {
      commentRequest = null;
      return;
    }
    request.tab = next;
    const hash = next === "files" ? `#/pr/${repo}/${number}/files` : `#/pr/${repo}/${number}`;
    // A history entry made for the link itself is replaced, so Back never lands on it and bounces here
    // again; a link followed within the open PR adds the tab as a new entry, like any tab switch.
    if (request.replaceEntry || location.hash.includes("?comment=")) location.replace(hash);
    else location.hash = hash;
  }

  function revealCommentInFiles(request, thread) {
    const i = files.findIndex((file) => file.path === thread.path);
    if (i < 0 || threadSplit.unanchored.some((item) => item.id === thread.id)) {
      commentRequest = commentLinkRequest(request.target, request);
      return;
    }
    commentRequest = null;
    if (collapsedFiles.has(thread.path)) {
      const next = new Set(collapsedFiles);
      next.delete(thread.path);
      collapsedFiles = next;
    }
    threadReveal = { threadId: thread.id, seq: ++threadRevealSeq };
    fileIndex = i;
    flushSync();
    fileSection(i)?.scrollIntoView({ block: "start" });
    // A file DiffView never renders inline, such as one too large to show, leaves the timeline.
    spotlightComment(request.target, () => (commentRequest = commentLinkRequest(request.target, request)));
  }

  function revealCommentInConversation(target, index, thread) {
    if (thread) threadReveal = { threadId: thread.id, seq: ++threadRevealSeq };
    showTimelineThrough(index);
    flushSync();
    spotlightComment(target, () => showFlash(MISSING_COMMENT));
  }

  // Centers the comment and outlines it briefly; focus stays where it was.
  function spotlightComment(target, onMissing, token = activeFetch, deadline = performance.now() + COMMENT_RENDER_WAIT_MS) {
    if (token !== activeFetch) return;
    const el = document.querySelector(commentTargetSelector(target));
    if (!el) {
      if (performance.now() < deadline) requestAnimationFrame(() => spotlightComment(target, onMissing, token, deadline));
      else onMissing();
      return;
    }
    scrollRestore = null;
    threadReveal = null;
    centerUntilSettled(el);
    if (spotlit) {
      clearTimeout(spotlit.timer);
      spotlit.el.classList.remove("comment-target-flash");
    }
    el.classList.add("comment-target-flash");
    const current = {
      el,
      timer: setTimeout(() => {
        el.classList.remove("comment-target-flash");
        if (spotlit === current) spotlit = null;
      }, COMMENT_SPOTLIGHT_MS),
    };
    spotlit = current;
  }

  // Images and lazily rendered neighbours above the comment change height as they load; keep it centered
  // while it is outlined unless the reader takes over the scroll.
  function centerUntilSettled(el) {
    const page = el.closest(".page");
    const takeover = ["wheel", "touchstart", "pointerdown", "keydown"];
    const until = performance.now() + COMMENT_SPOTLIGHT_MS;
    let stopped = false;
    let top = null;
    const stop = () => (stopped = true);
    for (const type of takeover) page?.addEventListener(type, stop, { passive: true });
    const step = () => {
      if (!stopped && el.isConnected && performance.now() < until) {
        const next = el.getBoundingClientRect().top;
        if (next !== top) {
          el.scrollIntoView({ block: "center" });
          top = el.getBoundingClientRect().top;
        }
        return void requestAnimationFrame(step);
      }
      for (const type of takeover) page?.removeEventListener(type, stop);
    };
    step();
  }

  function scrollToFile(i) {
    const el = fileSection(i);
    if (!el) return;
    spyHoldUntil = performance.now() + 400;
    el.scrollIntoView({ block: "start" });
    // estimated placeholder heights (content-visibility) shift as neighbors render; re-align for a few frames
    let frames = 12;
    const page = el.closest(".page");
    const started = performance.now();
    const settle = () => {
      if (scrollAnimating(page) || userScrollAt > started) {
        spyHoldUntil = 0;
        return;
      }
      const target = document.getElementById(`diff-file-${i}`);
      if (!target) return;
      target.scrollIntoView({ block: "start" });
      if (--frames > 0) requestAnimationFrame(settle);
    };
    requestAnimationFrame(settle);
  }

  let spyHoldUntil = 0;
  let userScrollAt = 0;

  function fileAtViewportTop(page) {
    return diffView?.fileIndexAt(page.getBoundingClientRect().top + 60) ?? -1;
  }

  $effect(() => {
    if (tab !== "files") return;
    const page = document.querySelector(".page");
    if (!page) return;
    let raf = 0;
    const onScroll = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        if (performance.now() < spyHoldUntil) return;
        const i = fileAtViewportTop(page);
        if (i >= 0 && i !== fileIndex) fileIndex = i;
      });
    };
    const onUserScroll = () => {
      userScrollAt = performance.now();
    };
    page.addEventListener("scroll", onScroll, { passive: true });
    for (const type of ["wheel", "touchstart", "pointerdown"]) page.addEventListener(type, onUserScroll, { passive: true });
    return () => {
      page.removeEventListener("scroll", onScroll);
      for (const type of ["wheel", "touchstart", "pointerdown"]) page.removeEventListener(type, onUserScroll);
      cancelAnimationFrame(raf);
    };
  });

  function selectFile(i) {
    fileIndex = i;
    scrollToFile(i);
  }

  function selectFileByPath(path) {
    const i = files.findIndex((f) => f.path === path);
    if (i >= 0) selectFile(i);
  }

  function openChangedFile(path) {
    const i = files.findIndex((f) => f.path === path);
    if (i < 0) return;
    fileIndex = i;
    if (tab !== "files") goToTab("files");
    let tries = 20;
    const reveal = () => {
      if (fileSection(i)) scrollToFile(i);
      else if (--tries > 0) requestAnimationFrame(reveal);
    };
    requestAnimationFrame(reveal);
  }

  function finishFileEdit() {
    return diffView?.finishFileEdit() ?? true;
  }

  function goToTab(next) {
    if (tab === "files" && next !== "files" && !finishFileEdit()) return false;
    location.hash = next === "conversation" ? `#/pr/${repo}/${number}` : `#/pr/${repo}/${number}/${next}`;
    return true;
  }

  function guardTabNavigation(event, next) {
    if (tab === "files" && next !== "files" && !finishFileEdit()) event.preventDefault();
  }

  function selectRange(key) {
    if (finishFileEdit()) rangeKey = key;
  }

  let telescope = $state(null);
  let diffView = $state(null);
  let telescopeOpen = $state(false);
  let historyOpen = $derived(historyPath !== null);
  let historyFile = $derived.by(() => {
    const file = historyPath ? files.find((candidate) => candidate.path === historyPath) : null;
    return file ? (diffDocument?.hydrate(file.path) ?? file) : null;
  });
  function openFileHistory(path, symbol = null) {
    if (!finishFileEdit()) return;
    if (rangeKey !== "all") {
      rangeKey = "all";
      files = [];
      generatedPaths = new Set();
    }
    const parent = `#/pr/${repo}/${number}/files`;
    const query = symbol ? `?symbol=${encodeURIComponent(symbol)}` : "";
    location.hash = `#/pr/${repo}/${number}/history/${encodeURIComponent(path)}${query}`;
    history.replaceState({ ...history.state, fileHistoryParent: parent }, "");
  }

  function closeFileHistory() {
    const parent = `#/pr/${repo}/${number}/files`;
    if (history.state?.fileHistoryParent === parent) history.back();
    else location.replace(parent);
  }

  $effect(() => {
    let downPressed = false;
    let upPressed = false;
    function onKey(e) {
      if (e.defaultPrevented) return;
      const keyOwner = prKeyOwner(e);
      if (keyOwner === "blur") {
        e.target.blur();
        e.preventDefault();
        return;
      }
      if (keyOwner === "typing") return;
      if (e.metaKey && e.key === ",") {
        if (finishFileEdit()) location.hash = "#/settings";
        e.preventDefault();
        return;
      }
      if (e.metaKey && ["1", "2", "3", "4"].includes(e.key)) {
        if (!rangeOpen && !pickerMode && !telescopeOpen) {
          goToTab(e.key === "1" ? "conversation" : e.key === "2" ? "files" : e.key === "3" ? "agents" : "actions");
        }
        e.preventDefault();
        return;
      }
      if (shouldCopyPrUrl(e)) {
        if (pr) {
          navigator.clipboard.writeText(reviewUrl(repo, number)).then(() => copied.show("copied review URL"), () => {});
        }
        e.preventDefault();
        return;
      }
      if (shouldCopyPrCockpitUrl(e)) {
        if (pr) {
          navigator.clipboard.writeText(`prcockpit://pr/${repo}/${number}`).then(() => copied.show("copied PR Cockpit deep link"), () => {});
        }
        e.preventDefault();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
        scrollPage(document.querySelector(".page"), e.key === "ArrowDown" ? 1 : -1);
        e.preventDefault();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (pickerMode) {
        if (e.key === "Escape") {
          pickerMode = null;
          e.preventDefault();
        }
        return;
      }
      if (quotaMergeModal) {
        if (e.key === "Escape" || e.key === "Enter") {
          quotaMergeModal = false;
          e.preventDefault();
        }
        return;
      }
      if (rangeOpen) return;
      if (historyOpen) return;
      if (reviewMenuOpen) {
        if (e.key === "Escape") {
          reviewMenuOpen = false;
          e.preventDefault();
        }
        return;
      }
      if (mergeMenuOpen) {
        if (e.key === "Escape") {
          mergeMenuOpen = false;
          e.preventDefault();
        } else if (e.key === "M" && liveState && requestForceMergeShortcut()) {
          e.preventDefault();
        }
        return;
      }
      if (mergeConfirm || forceMergeConfirm || confirmAction) return;
      if (e.key === "Escape") {
        if (tab === "files") goToTab("conversation");
        else if (finishFileEdit()) location.hash = "#/";
        e.preventDefault();
        return;
      }
      const page = document.querySelector(".page");
      if (e.key === "b" && !e.shiftKey) {
        e.preventDefault();
        if (e.repeat || !pr || !finishFileEdit()) return;
        const item = { ...pr, repo, number };
        if (isSetAside(item)) {
          if (bringBack(item)) showFlash("PR brought back to the main view");
        } else if (putAside(item)) location.hash = "#/";
        return;
      }
      if (e.key === "g" && !e.shiftKey) {
        const now = Date.now();
        if (now - lastG < 400) {
          scrollEdge(page, "top");
          lastG = 0;
        } else lastG = now;
        e.preventDefault();
        return;
      }
      if (e.key === "Home") {
        scrollEdge(page, "top");
        e.preventDefault();
        return;
      }
      if (e.key === "G") {
        scrollEdge(page, "bottom");
        e.preventDefault();
        return;
      }
      if (e.key === "d") {
        goToTab(tab === "files" ? "conversation" : "files");
      } else if (tab === "files" && e.key === "J") {
        selectFile(Math.min(files.length - 1, fileIndex + 1));
      } else if (tab === "files" && e.key === "K") {
        selectFile(Math.max(0, fileIndex - 1));
      } else if (e.key === "j" || e.key === "ArrowDown") {
        downPressed = true;
        holdScrollStart(page, 1);
      } else if (e.key === "k" || e.key === "ArrowUp") {
        upPressed = true;
        holdScrollStart(page, -1);
      } else if (tab === "files" && e.key === "x") {
        toggleExcludedFiles();
      } else if (tab === "files" && e.key === "h") {
        if (files[fileIndex]) openFileHistory(files[fileIndex].path);
      } else if (e.key === "x") {
        if (liveState && !mergeMutation && !closeMutation) requestClose();
      } else if (tab === "files" && e.key === "c") {
        rangeOpen = true;
      } else if (tab === "conversation" && e.key === "c") {
        if (!prefs.newestCommentsFirst) showTimelineThrough(timeline.length - 1);
        focusTarget("#composer-input");
      } else if (tab === "conversation" && e.key === "v" && canReview) {
        focusTarget("#verdict-control");
      } else if (e.key === "r") {
        revealReply();
      } else if (e.key === "e") {
        openInlineEditor();
      } else if (e.key === "E") {
        openExternalEditor();
      } else if (e.key === "m") {
        if (stackAction) requestStackMerge();
        else if (mergeGate.action === "merge" && !mergeMutation) requestMerge();
        else if (mergeGate.reason) mergeFlash.show(mergeGate.reason);
      } else if (e.key === "M") {
        requestForceMergeShortcut();
      } else if (e.key === "u" && liveState) {
        // mergeStateStatus reports BLOCKED over BEHIND, so an out-of-date branch can't be detected reliably.
        if (!updateMutation) submitUpdateBranch();
      } else if (e.key === "s") {
        pickerMode = "assign";
      } else if (e.key === "q") {
        pickerMode = "review";
      } else if (e.key === "l") {
        openLabelPicker();
      } else if (e.key === "o") {
        const url = tab === "actions" ? actionsRunUrl : pr?.url;
        if (url) window.open(externalGithubPrUrl(url), "_blank", "noopener");
      } else if (e.key === "t" && pr?.localCheckoutPath && !onLocalBranch) {
        if (!localBranchBusy) switchToLocalBranch();
      } else if (e.key === "p") {
        promptOpen = true;
      } else if (quickActions.some((a) => a.keybind === e.key)) {
        runQuickAction(quickActions.find((a) => a.keybind === e.key));
      } else if (autofixDef?.keybind === e.key && fixShortcutTarget) {
        if (fixShortcutTarget === "ci") requestCiFix();
        else if (fixShortcutTarget === "conflict") requestConflictResolution();
        else requestAutofix();
      } else if (keybindAgents.some((a) => a.keybind === e.key)) {
        const def = keybindAgents.find((a) => a.keybind === e.key);
        if (def.id === "fixer") {
          if (!autoMergeMutation) requestAutoMerge();
        } else if (def.id === "autofix") {
          if (!autofixBusy && agent?.state !== "running" && !prIsGreen && !mergedState) requestAutofix();
        } else if (!customBusy && agent?.state !== "running") {
          requestCustomAgent(def);
        }
      } else {
        return;
      }
      e.preventDefault();
    }
    function releaseHold() {
      downPressed = false;
      upPressed = false;
      holdScrollRelease(document.querySelector(".page"));
    }
    function onPointerDown(e) {
      if (!mergeMenuOpen && !reviewMenuOpen) return;
      if (e.target instanceof Element && e.target.closest("[data-split-action]")) return;
      mergeMenuOpen = false;
      reviewMenuOpen = false;
    }
    function onKeyUp(e) {
      if (e.code === "KeyJ" || e.code === "ArrowDown") {
        downPressed = false;
        if (upPressed) holdScrollStart(document.querySelector(".page"), -1);
        else holdScrollRelease(document.querySelector(".page"));
      } else if (e.code === "KeyK" || e.code === "ArrowUp") {
        upPressed = false;
        if (downPressed) holdScrollStart(document.querySelector(".page"), 1);
        else holdScrollRelease(document.querySelector(".page"));
      }
    }
    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", releaseHold);
    window.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", releaseHold);
      window.removeEventListener("pointerdown", onPointerDown);
      cancelHoldScroll(document.querySelector(".page"));
    };
  });

  let mergeKey = $derived(
    mergeGate.action === "update" ? { key: "u", label: "update branch" } : { key: "m", label: "merge" },
  );
  let fixerDef = $derived(features.nativeAutoMerge && keybindAgents.find((a) => a.id === "fixer"));
  let autoMergeKeys = $derived(fixerDef ? [{ key: fixerDef.keybind, label: pr?.autoMergeEnabled ? "disarm bot" : "auto-merge bot" }] : []);
  let agentActionKeys = $derived(
    keybindAgents.flatMap((a) => {
      if (a.id === "fixer") return [];
      if (a.id === "autofix") return agent?.state !== "running" && !prIsGreen && !mergedState ? [{ key: a.keybind, label: "auto-fix" }] : [];
      return agent?.state !== "running" ? [{ key: a.keybind, label: a.name || "custom agent" }] : [];
    }),
  );
  let localCheckoutKeys = $derived(pr?.localCheckoutPath && !onLocalBranch ? [{ key: "t", label: "switch branch" }] : []);
  let conversationKeys = $derived([
    { key: "d", label: "files" },
    { key: "c", label: "comment" },
    { key: "r", label: "reply" },
    { key: "e", label: "edit inline" },
    { key: "⇧E", label: "editor" },
    ...(canReview ? [{ key: "v", label: "review" }] : []),
    { key: "s", label: "assign" },
    { key: "l", label: "labels" },
    { key: "q", label: "request review" },
    { key: "p", label: "prompt agent" },
    ...agentActionKeys,
    ...quickActions.flatMap((a) => (a.keybind && !a.done ? [{ key: a.keyLabel, label: a.label.toLowerCase() }] : [])),
    mergeKey,
    { key: "x", label: "close" },
    ...autoMergeKeys,
    { key: "o", label: features.service.toLowerCase() },
    { key: "b", label: isSetAside({ repo, number }) ? "bring back" : "set aside" },
    ...localCheckoutKeys,
    { key: "esc", label: "back" },
  ]);
  let filesKeys = $derived([
    { key: "d", label: "conversation" },
    { key: "J / K", label: "file" },
    { key: "v", label: "toggle file viewed" },
    { key: "c", label: "changes range" },
    { key: "x", label: "cycle file filter" },
    { key: "h", label: "file history" },
    { key: "r", label: "reply" },
    { key: "e", label: "edit inline" },
    { key: "⇧E", label: "editor" },
    { key: "s", label: "assign" },
    { key: "l", label: "labels" },
    { key: "q", label: "request review" },
    mergeKey,
    ...autoMergeKeys,
    { key: "o", label: features.service.toLowerCase() },
    { key: "b", label: isSetAside({ repo, number }) ? "bring back" : "set aside" },
    ...localCheckoutKeys,
    { key: "esc", label: "back" },
  ]);
  let tabKeys = $derived([
    { key: "⌘1 / ⌘2 / ⌘3 / ⌘4", label: "switch tab" },
    { key: "x", label: "close" },
    { key: "o", label: tab === "actions" && actionsRunUrl ? (isGitLab(repo) ? "gitlab pipeline" : "github run") : features.service.toLowerCase() },
    { key: "b", label: isSetAside({ repo, number }) ? "bring back" : "set aside" },
    ...localCheckoutKeys,
    { key: "esc", label: "back" },
  ]);
</script>

<div class="page">
  {#if error}
    <div class="load">{error}</div>
  {:else if pr}
    <div class="detail-frame" class:conversation-tab={tab === "conversation"} class:files-tab={tab === "files"}>
    <div class="detail" style="--tree-width: {treeWidth}px">
      <header class="pr-head">
        <div class="pr-head-top">
          <div class="pr-title-copy">
            <span class="ui-eyebrow">{isGitLab(repo) ? "Merge request" : "Pull request"} {reviewNumber(repo, number)}</span>
            {#if editingTitle}
              <form class="pr-title-editor" onsubmit={(e) => { e.preventDefault(); saveTitle(); }}>
                <input
                  class="pr-title-input"
                  aria-label="Pull request title"
                  bind:value={titleDraft}
                  onkeydown={onTitleEditKey}
                  use:focusAndSelect
                />
                <button type="submit" class="title-editor-action title-save" disabled={!titleDraft.trim()} aria-label="Save pull request title" title="Save title">
                  {#if titleDraft.trim()}<Kbd keys="enter" />{/if}
                </button>
                <button type="button" class="title-editor-action" aria-label="Cancel renaming pull request" title="Cancel" onclick={cancelEditTitle}>
                  <Kbd keys="esc" />
                </button>
              </form>
            {:else}
              <div class="pr-title-row">
                <h1>{displayTitle}</h1>
                {#if editTitleMutation}
                  <div class="title-mutation">
                    <MutationBadge state={editTitleMutation.state} accepted={editTitleMutation.accepted} pendingLabel="SAVING…" acceptedLabel="SAVED" onRetry={() => handleRetry(editTitleMutation.id)} onDiscard={() => handleDiscard(editTitleMutation.id)} />
                    {#if editTitleMutation.error}<span class="mut-error">{editTitleMutation.error}</span>{/if}
                  </div>
                {:else}
                  <button type="button" class="title-rename" aria-label="Rename pull request" title="Rename pull request" onclick={startEditTitle}>
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M12 20h9" />
                      <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L8 18l-4 1 1-4Z" />
                    </svg>
                  </button>
                {/if}
              </div>
            {/if}
            <div class="sub">
              <span class="chip badge {stateChip.tone}">{stateChip.label}</span>
              <div class="branch-context" aria-label="{pr.headRefName} merges into {pr.baseRefName}">
                {#if pr.baseBranchPrNumber}
                  <a class="branch-name branch-target base-pr-link" href="#/pr/{repo}/{pr.baseBranchPrNumber}">
                    {pr.baseRefName} ({reviewNumber(repo, pr.baseBranchPrNumber)})
                  </a>
                {:else}
                  <span class="branch-name branch-target">{pr.baseRefName}</span>
                {/if}
                <span class="branch-arrow" aria-hidden="true">←</span>
                <span class="branch-name branch-source" title={pr.headRefName}>{pr.headRefName}</span>
                {#if onLocalBranch}
                  <CurrentBranchBadge label="checked out" />
                {:else if pr.localBranch}
                  <span class="local-branch-note" title="Branch currently checked out in your local repository">on {pr.localBranch}</span>
                {/if}
                <button
                  type="button"
                  class="branch-action branch-copy"
                  aria-label="Copy branch name"
                  title="Copy branch name"
                  onclick={copyBranchName}
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <rect x="9" y="9" width="10" height="10" rx="1.5" />
                    <path d="M15 9V6.5A1.5 1.5 0 0 0 13.5 5h-7A1.5 1.5 0 0 0 5 6.5v7A1.5 1.5 0 0 0 6.5 15H9" />
                  </svg>
                </button>
                {#if !onLocalBranch}
                  <button
                    type="button"
                    class="branch-action branch-switch"
                    disabled={!pr.localCheckoutPath || localBranchBusy}
                    aria-label={localBranchBusy ? "Switching branch" : "Switch branch"}
                    aria-busy={localBranchBusy}
                    title={pr.localCheckoutPath ? `Switch ${pr.localCheckoutPath} to ${pr.headRefName}` : "No local checkout found for this repository"}
                    onclick={switchToLocalBranch}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <circle cx="6" cy="5" r="2" />
                      <circle cx="18" cy="18" r="2" />
                      <path d="M6 7v3a4 4 0 0 0 4 4h4a4 4 0 0 1 4 4" />
                      <path d="M18 7v4a3 3 0 0 1-3 3h-1" />
                    </svg>
                  </button>
                {/if}
              </div>
              {#if unresolvedTotal > 0}
                <span class="sep">·</span>
                <span class="unres">{unresolvedTotal} unresolved</span>
              {/if}
              {#if liveState && pr.autoMergeEnabled}
                <span class="sep">·</span>
                <span class="chip badge ready">auto-merge bot armed</span>
              {/if}
              {#if liveState && githubAutoMergeEnabled}
                <span class="sep">·</span>
                <span class="chip badge ready">GitHub auto-merge armed</span>
              {/if}
              <span class="sep">·</span>
              <span>{relativeTime(pr.updatedAt)}</span>
              {#if liveState && mergeGate.reason && pr.reviewDecision !== "REVIEW_REQUIRED" && !pr.isDraft && pr.mergeable !== "CONFLICTING" && pr.mergeStateStatus !== "DIRTY"}
                <span class="sep">·</span>
                <span class="chip badge wait">{mergeGate.reason}</span>
              {/if}
              {#if liveState && mergeGate.note && !pr.isDraft}
                <span class="sep">·</span>
                <span class="chip badge wait">{mergeGate.note}</span>
              {/if}
            </div>
          </div>

          <div class="pr-metrics" aria-label="Pull request change summary">
            <div class="pr-metric">
              <span>Changed</span>
              <strong title="Changes excluding tests, generated files, and hidden paths"><b class="add">+{headerChanges.additions}</b> <b class="del">−{headerChanges.deletions}</b></strong>
              <em title="Total changes, including all files"><b class="add">+{pr.additions}</b> <b class="del">−{pr.deletions}</b></em>
            </div>
            <div class="pr-metric">
              <span>Files</span>
              <strong>{pr.changedFiles}</strong>
            </div>
            <div class="pr-metric">
              <span>Commits</span>
              <strong>{pr.commitCount.totalCount}</strong>
            </div>
          </div>
        </div>

        <div class="pr-head-foot">
          <div class="pr-owner">
            <Avatar login={pr.author?.login} url={pr.author?.avatarUrl} size={18} />
            <span>{pr.author?.login ?? "ghost"}</span>
          </div>
          {#if pr.labels.nodes.length}
            <div class="labels">
              {#each pr.labels.nodes as label}
                <span class="label">{label.name}</span>
              {/each}
            </div>
          {/if}
          {#if liveState || (pr.reviewDecision === "APPROVED" && primaryApprover)}
            <div class="pr-head-statuses">
              {#if liveState && prefs.safeMergeApprovalEnabled}
                <button
                  type="button"
                  class="approval-summary safe-merge-approve"
                  class:approved={approvedForMerge}
                  data-event="safe-merge-approval"
                  aria-pressed={approvedForMerge}
                  disabled={mergeApprovalBusy}
                  title={approvedForMerge ? "Approved for safe merge — click to revoke" : "Mark approved for safe merge"}
                  onclick={toggleMergeApproval}
                >
                  <span class="approval-summary-icon" aria-hidden="true">
                    {#if approvedForMerge}
                      <svg class="approval-check" viewBox="0 0 14 14"><circle cx="7" cy="7" r="6.5"></circle><path d="m3.9 7.1 2 2 4.25-4.25"></path></svg>
                    {:else}
                      <svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.25"></circle><path d="m5.25 8.1 1.9 1.9 3.6-3.7"></path></svg>
                    {/if}
                  </span>
                  <span>{mergeApprovalBusy ? "Saving…" : approvedForMerge ? "Approved" : "Approve"}</span>
                </button>
              {/if}
              {#if liveState && pr.reviewDecision === "REVIEW_REQUIRED"}
                <button
                  type="button"
                  class="approval-summary required"
                  data-event="approval-required"
                  aria-label={canReview ? "Approval required. Review this pull request" : "Approval required. Choose a reviewer"}
                  title={canReview ? "Review this pull request" : "Choose a reviewer"}
                  onclick={activateApprovalMarker}
                >
                  <span class="approval-summary-icon" aria-hidden="true">
                    <svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.25"></circle><path d="M8 4.5V8l2.4 1.5"></path></svg>
                  </span>
                  <span>Approval required</span>
                </button>
              {:else if pr.reviewDecision === "APPROVED" && primaryApprover}
                <div
                  class="approval-summary approved"
                  role="status"
                  aria-label={`Approved by ${approvedReviewers.map((reviewer) => reviewer.login).join(", ")}`}
                >
                  <span class="approval-summary-icon" aria-hidden="true">
                    <svg class="approval-check" viewBox="0 0 14 14"><circle cx="7" cy="7" r="6.5"></circle><path d="m3.9 7.1 2 2 4.25-4.25"></path></svg>
                  </span>
                  <Avatar login={primaryApprover.login} url={primaryApprover.avatarUrl} size={16} />
                  <span>Approved by <strong>{primaryApprover.login}</strong>{#if approvedReviewers.length > 1} +{approvedReviewers.length - 1}{/if}</span>
                </div>
              {/if}
              {#if liveState}
                <div class="ci-summary {ci.tone}" role="status" aria-label={`${ci.text}. ${ciDetail}`}>
                  <span class="ci-summary-icon" aria-hidden="true">
                    {#if ci.icon === "success"}
                      <svg class="status-success" viewBox="0 0 14 14">
                        <circle cx="7" cy="7" r="6.5"></circle>
                        <path d="m3.9 7.1 2 2 4.25-4.25"></path>
                      </svg>
                    {:else if ci.icon === "failure"}
                      <svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.25"></circle><path d="m5.5 5.5 5 5m0-5-5 5"></path></svg>
                    {:else if ci.icon === "pending"}
                      <svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.25"></circle><path d="M8 4.5V8l2.4 1.5"></path></svg>
                    {:else}
                      <svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.25"></circle><path d="M5.5 8h5"></path></svg>
                    {/if}
                  </span>
                  <span class="ci-summary-label">{ci.text}</span>
                  <span class="ci-summary-detail">{ciDetail}</span>
                </div>
              {/if}
            </div>
          {/if}
        </div>

        {#if liveState && failingChecks.length}
          <section class="ci-failure-alert" aria-label="Failing CI checks">
            <div class="ci-failure-head">
              <span class="ci-failure-icon" aria-hidden="true">
                <svg viewBox="0 0 16 16"><path d="m5.25 5.25 5.5 5.5m0-5.5-5.5 5.5"></path></svg>
              </span>
              <div class="ci-failure-copy">
                <div class="attention-title">
                  <strong>{failingChecks.length} failing check{failingChecks.length === 1 ? "" : "s"}</strong>
                  <span class="attention-chip attention-label">Action required</span>
                </div>
                <span class="attention-description">Open the exact logs below or send them to an agent.</span>
              </div>
              <div class="ci-failure-actions">
                <button
                  type="button"
                  class="fix-prompt-copy"
                  aria-label="Copy fix prompt"
                  title={fixPromptCopied.value === "ci" ? "Fix prompt copied" : "Copy fix prompt"}
                  onclick={copyCiFixPrompt}
                >
                  {#if fixPromptCopied.value === "ci"}
                    <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m3.5 8.25 2.75 2.75 6.25-6.25"></path></svg>
                  {:else}
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                      <rect x="9" y="9" width="10" height="10" rx="1.5"></rect>
                      <path d="M15 9V6.5A1.5 1.5 0 0 0 13.5 5h-7A1.5 1.5 0 0 0 5 6.5v7A1.5 1.5 0 0 0 6.5 15H9"></path>
                    </svg>
                  {/if}
                </button>
                <button
                  class="ci-agent-button shortcut-action"
                  disabled={ciFixBusy || agent?.state === "running"}
                  aria-label={ciFixBusy ? "Starting agent" : agent?.state === "running" ? "Agent running" : "Fix with agent"}
                  onclick={requestCiFix}
                >
                  {ciFixBusy ? "Starting…" : agent?.state === "running" ? "Agent running" : "Fix with agent"}
                  {#if fixShortcutTarget === "ci"}<Kbd keys={autofixDef.keybind} />{/if}
                </button>
              </div>
            </div>
            <ul class="ci-failure-list">
              {#each failingChecks as check}
                <li>
                  <a
                    class="ci-failure-row"
                    data-event="failing-check"
                    href={`#/pr/${repo}/${number}/actions?sha=${pr.checksHeadOid ?? pr.headRefOid}${check.jobId === null ? "" : `&job=${check.jobId}`}`}
                  >
                    <span class="ci-failure-check">
                      <strong title={check.name}>{check.name}</strong>
                      {#if check.required}<span class="attention-chip ci-required">Required</span>{/if}
                      <span>{check.status}</span>
                    </span>
                    <span class="ci-open-logs">Open logs</span>
                  </a>
                </li>
              {/each}
            </ul>
            {#if ciFixError}<div class="ci-failure-error">{ciFixError}</div>{/if}
          </section>
        {/if}

        {#if liveState && hasConflicts}
          <section class="conflict-alert" aria-label="Merge conflicts">
            <div class="conflict-alert-main">
              <span class="conflict-alert-icon" aria-hidden="true">
                <svg viewBox="0 0 16 16"><path d="M8 4.25v4.5M8 11.5h.01"></path></svg>
              </span>
              <div class="conflict-alert-copy">
                <div class="attention-title">
                  <strong>{conflictFilesState === "ready" && conflictFiles.length ? `Merge conflicts in ${conflictFiles.length} file${conflictFiles.length === 1 ? "" : "s"}` : "Merge conflicts"}</strong>
                  <span class="attention-chip attention-label">Action required</span>
                </div>
                <span class="attention-description">This PR cannot merge until they are resolved.</span>
              </div>
              {#if conflictFilesState === "ready" && conflictFiles.length}
                <div class="conflict-actions">
                  <button
                    type="button"
                    class="fix-prompt-copy"
                    aria-label="Copy fix prompt"
                    title={fixPromptCopied.value === "conflict" ? "Fix prompt copied" : "Copy fix prompt"}
                    onclick={copyConflictFixPrompt}
                  >
                    {#if fixPromptCopied.value === "conflict"}
                      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m3.5 8.25 2.75 2.75 6.25-6.25"></path></svg>
                    {:else}
                      <svg viewBox="0 0 24 24" aria-hidden="true">
                        <rect x="9" y="9" width="10" height="10" rx="1.5"></rect>
                        <path d="M15 9V6.5A1.5 1.5 0 0 0 13.5 5h-7A1.5 1.5 0 0 0 5 6.5v7A1.5 1.5 0 0 0 6.5 15H9"></path>
                      </svg>
                    {/if}
                  </button>
                  <button
                    class="conflict-primary shortcut-action"
                    disabled={conflictResolveBusy || agent?.state === "running"}
                    aria-label={conflictResolveBusy ? "Starting agent" : agent?.state === "running" ? "Agent running" : "Fix with agent"}
                    onclick={requestConflictResolution}
                  >
                    {conflictResolveBusy ? "Starting…" : agent?.state === "running" ? "Agent running" : "Fix with agent"}
                    {#if fixShortcutTarget === "conflict"}<Kbd keys={autofixDef.keybind} />{/if}
                  </button>
                </div>
              {/if}
            </div>

            {#if conflictFilesState === "loading"}
              <div class="conflict-alert-note">Finding conflicting files…</div>
            {:else if conflictFilesState === "error"}
              <div class="conflict-alert-error">
                <span>{conflictFilesError}</span>
                <button class="link" onclick={() => loadConflictFiles(loadedConflictKey)}>Retry</button>
              </div>
            {:else if conflictFilesState === "ready"}
              {#if conflictFiles.length}
                <ul class="conflict-file-list mono" aria-label="Conflicting files">
                  {#each conflictFiles as path (path)}
                    {#if features.conflictEditor && prefs.conflictEditorEnabled}
                      <li><button type="button" class="conflict-file-open" data-event="open-conflict-file" title={`Resolve conflicts in ${path}`} onclick={() => (conflictEditorPath = path)}>{path}</button></li>
                    {:else}
                      <li title={path}>{path}</li>
                    {/if}
                  {/each}
                </ul>
              {/if}
            {/if}
            {#if conflictResolveError}<div class="conflict-alert-error">{conflictResolveError}</div>{/if}
          </section>
        {/if}
      </header>

      {#if anchorInList}
        <button class="since-banner" onclick={viewSinceChanges}>
          {newCommitCount} new commit{newCommitCount === 1 ? "" : "s"} since your last visit — view changes
        </button>
      {:else if anchorRewritten}
        {#if rewriteFallback}
          <div class="since-banner rewritten note">
            branch was rewritten since your last visit — your last-seen commit is no longer available, showing all changes
          </div>
        {:else if rangeKey === "since"}
          <div class="since-banner rewritten note">
            branch was rewritten since your last visit — comparing against your last-seen commit
          </div>
        {:else}
          <button class="since-banner rewritten" onclick={viewSinceChanges}>
            branch was rewritten since your last visit — compare against your last-seen commit
          </button>
        {/if}
      {/if}
      <nav class="tabs">
        <a class="tab" class:active={tab === "conversation"} data-event="conversation-tab" href="#/pr/{repo}/{number}" onclick={(event) => guardTabNavigation(event, "conversation")}>
          Conversation {#if tab === "files"}<Kbd keys="d" />{/if}
        </a>
        <a class="tab" class:active={tab === "files"} data-event="files-tab" href="#/pr/{repo}/{number}/files">
          Files {#if pr.changedFiles > 0}<span class="tab-count">{diffState === "ready" ? treeFiles.length : pr.changedFiles}</span>{/if} {#if tab !== "files"}<Kbd keys="d" />{/if}
        </a>
        <a class="tab" class:active={tab === "agents"} data-event="agents-tab" href="#/pr/{repo}/{number}/agents" onclick={(event) => guardTabNavigation(event, "agents")}>
          Agents {#if agent?.state === "running"}<span class="tab-count">1</span>{/if} {#if tab !== "agents"}<Kbd keys="⌘3" />{/if}
        </a>
        <a class="tab" class:active={tab === "actions"} data-event="actions-tab" href="#/pr/{repo}/{number}/actions" onclick={(event) => guardTabNavigation(event, "actions")}>
          {features.checks} {#if tab !== "actions"}<Kbd keys="⌘4" />{/if}
        </a>
      </nav>

      {#if tab === "actions"}
        <ActionsView {repo} {number} headSha={pr.checksHeadOid ?? pr.headRefOid} selectedSha={actionSha} requestedJobId={actionJob} active bind:runUrl={actionsRunUrl} />
      {/if}

      {#if tab === "files"}
        <div class="files-layout">
          <div class="files-toolbar">
            <div class="toolbar-left">
              <RangePicker
                {commits}
                {rangeKey}
                showSince={sinceAvailable}
                sinceLabel="Changes since your last visit"
                onSelect={selectRange}
                bind:open={rangeOpen}
              />
              {#if rangeKey !== "all"}
                <button class="toolbar-btn" onclick={() => selectRange("all")}>All changes</button>
              {/if}
            </div>
            <div class="toolbar-left">
              {#if files.length && diffState === "ready"}
                <button class="toolbar-btn shortcut-action" onclick={toggleExcludedFiles}>
                  {fileFilterLabels[fileFilter]} <Kbd keys="x" />
                </button>
              {/if}
              <button class="toolbar-btn" onclick={toggleDiffLayout}>{prefs.diffLayout === "split" ? "unified" : "side by side"}</button>
            </div>
          </div>
          <aside class="tree-pane">
            <div class="file-nav-head">
              <span>Changed files</span>
              {#if pr.changedFiles > 0}<span class="fcount">{diffState === "ready" ? treeFiles.length : pr.changedFiles}</span>{/if}
            </div>
            <FileTree files={treeFiles} {selectedPath} hoveredPath={hoveredDiffPath} onSelect={selectFileByPath} onContextMenu={prefs.reviewFileMenuEnabled ? openFileMenu : null} />
          </aside>
          <div class="tree-resizer" role="separator" aria-orientation="vertical" onpointerdown={startTreeResize}></div>
          <div class="diff-pane">
            {#if churnBaseRef && rangeKey === "since" && diffState === "ready"}
              <div class="churn-note">Merged in <span class="mono">{churnBaseRef}</span> since your visit — its churn is hidden, showing only this PR's changes</div>
            {/if}
            {#if diffState === "error"}
              <div class="diff-status">
                {diffError}
                <button class="retry-btn" onclick={retryDiff}>Retry</button>
              </div>
            {:else if diffState === "building"}
              <div class="diff-status">Preparing diff…</div>
            {:else if files.length === 0}
              <div class="diff-status">No changes in this range.</div>
            {:else}
              <DiffView
                bind:this={diffView}
                {files}
                onWarmFile={warmDiffFile}
                onReleaseFile={releaseDiffFile}
                onReadFile={(path) => diffDocument?.read(path)}
                anchored={threadSplit.anchored}
                {threadProps}
                collapsed={collapsedFiles}
                onToggleFile={toggleFileCollapse}
                {repo}
                viewed={viewedFiles}
                onToggleViewed={(file) => setFileViewed(file, !viewedFiles.has(file.path))}
                onHoverFile={(path) => (hoveredDiffPath = path)}
                headSha={range?.head ?? pr.headRefOid}
                diffIdentity={displayedDiffKey}
                {pendingInline}
                {pendingReview}
                {pendingReviewMutations}
                pendingReviewsEnabled={pendingEnabled}
                {pendingReviewStale}
                {commentable}
                onInlineComment={submitInlineComment}
                onStageInlineComment={stageInlineComment}
                onEditPendingComment={editPendingComment}
                onDeletePendingComment={deletePendingComment}
                onRetryMutation={handleRetry}
                onDiscardMutation={handleDiscard}
                base={pr.baseRefName}
                onOpenHistory={openFileHistory}
                historyShortcutPath={files[fileIndex]?.path}
                onLookupDefinition={(symbol, fromPath, position) => telescope?.openDefinition(symbol, fromPath, position)}
                editable={fileEditable}
                onCommitFileEdit={commitFileEdit}
                onGenerateCommitMessage={(path, hunk) => generateCommitMessage(repo, number, path, hunk)}
                onFinishExternalEdit={finishExternalEdit}
                layout={prefs.diffLayout}
              />
            {/if}
          </div>
        </div>
      {:else if tab === "agents"}
        <div class="agents-layout">
          <aside class="runs-pane">
            {#each agentRuns as run (run.id)}
              <button class="run-row" class:active={selectedRunId === run.id} onclick={() => selectRun(run.id)}>
                <div class="run-row-top">
                  <span class="badge {runTone(run)}">{runLabel(run)} {run.state}</span>
                  <span class="run-time">{relativeTime(run.started_at)}</span>
                </div>
                <div class="run-brief">{run.brief}</div>
              </button>
            {:else}
              <div class="side-empty">No agent runs yet</div>
            {/each}
          </aside>
          <div class="run-detail">
            {#if !selectedRunId}
              <div class="side-empty">Select a run</div>
            {:else if runDetailLoading}
              <div class="side-empty">Loading…</div>
            {:else if runDetail}
              <div class="run-detail-head">
                <span class="badge {runTone(runDetail.run)}">{runLabel(runDetail.run)} {runDetail.run.state}</span>
                <span class="run-time">
                  {relativeTime(runDetail.run.started_at)}
                  {#if runDetail.run.ended_at} · ran {durationText(runDetail.run.started_at, runDetail.run.ended_at)}{/if}
                </span>
                {#if runDetail.run.exit_reason}<span class="run-exit">{runDetail.run.exit_reason}</span>{/if}
                {#if runDetail.run.state === "running"}
                  <button class="link" onclick={requestKillAgent}>kill agent</button>
                {/if}
                <button class="link" onclick={() => (showRawLog = !showRawLog)}>{showRawLog ? "hide raw log" : "raw log"}</button>
              </div>
              <div class="run-detail-brief">{runDetail.run.brief}</div>
              <AgentTranscript turns={runDetail.turns ?? []} rawLog={runDetail.rawLog} {showRawLog} />
            {:else}
              <div class="side-empty">Couldn’t load this run</div>
            {/if}
          </div>
        </div>
      {:else if tab !== "actions"}
        <div class="cols">
        <div class="left" use:descriptionRead={pr.body ? null : descriptionTarget}>
          {#if pr.body}
            <section class="card body-card" use:descriptionRead={descriptionTarget}>
              {#if editingBody}
                <div class="composer body-editor">
                  <textarea bind:value={bodyDraft} onkeydown={onBodyEditKey} use:sizeToTextOnMount></textarea>
                  <div class="body-editor-actions">
                    <span class="body-editor-hint">⌘⏎ to save</span>
                    <button class="link shortcut-action" disabled={!bodyDraft.trim()} onclick={saveBody}>
                      save {#if bodyDraft.trim()}<Kbd keys={["cmd", "enter"]} />{/if}
                    </button>
                    <span class="body-editor-dot">·</span>
                    <button class="link shortcut-action" onclick={() => (editingBody = false)}>cancel <Kbd keys="esc" /></button>
                  </div>
                </div>
              {:else}
                {#if !editBodyMutation}
                  <button class="link body-edit shortcut-action" onclick={startEditBody}>Edit <Kbd keys={["shift", "e"]} /></button>
                {/if}
                <div class="md" bind:this={descriptionEl} onchange={toggleTask} use:imageFallback use:mermaidDiagrams={theme.name + "" + displayBody}>{@html descriptionHtml}</div>
                {#if editBodyMutation}
                  <div class="body-mut">
                    <MutationBadge state={editBodyMutation.state} accepted={editBodyMutation.accepted} onRetry={() => handleRetry(editBodyMutation.id)} onDiscard={() => handleDiscard(editBodyMutation.id)} />
                    {#if editBodyMutation.error}<span class="mut-error">{editBodyMutation.error}</span>{/if}
                  </div>
                {/if}
                <Reactions reactions={pr.reactions} />
              {/if}
            </section>
          {/if}

          {#snippet commentComposer(atTop = false)}
            <div class="composer" class:composer-top={atTop}>
              <textarea id="composer-input" placeholder="Leave a comment…" bind:value={commentDraft} onkeydown={onCommentKeydown}></textarea>
              <button class="btn shortcut-action" disabled={!commentDraft.trim() || commentSubmitting} onclick={submitComment}>
                {commentSubmitting ? "Posting…" : "Comment"}
                {#if commentDraft.trim() && !commentSubmitting}<Kbd keys={["cmd", "enter"]} />{/if}
              </button>
            </div>
          {/snippet}

          <section class="block">
            <h2 class="block-title">Conversation</h2>
            {#if unresolvedTotal > 0}
              <button class="btn" title="Resolve open review comments, excluding CodeQL alerts" disabled={resolvingAll || !bulkResolvableThreads.length} onclick={requestResolveAll}>
                {resolvingAll ? "Resolving…" : "Resolve review comments"}
              </button>
            {/if}
            {#if resolveError}<p class="mut-error" role="alert">{resolveError}</p>{/if}
            {#if prefs.newestCommentsFirst}
              {#if !signedOut}{@render commentComposer(true)}{/if}
            {/if}
            {#each shownTimeline as event (event.id)}
              {#if event.kind === "commit"}
                {@const lines = commitLineCounts[event.oid] ?? (event.additions === null ? null : { additions: event.additions, deletions: event.deletions, skippedExcluded: false, excludedOnly: false })}
                {@const when = relativeTime(event.at)}
                <div class="commit-row" class:clickable={event.parentOid}>
                  <button
                    class="commit-row-main"
                    disabled={!event.parentOid}
                    title={event.parentOid ? "View this commit's changes" : ""}
                    onclick={() => selectCommit(event.oid)}
                  >
                    <span class="commit-glyph"></span>
                    <Avatar login={event.author} url={event.avatarUrl} size={16} />
                    <span class="commit-headline">{event.headline}</span>
                    <span
                      class="commit-lines"
                      class:excluded-only={lines?.excludedOnly}
                      title={lines?.excludedOnly ? "Only test or generated files changed" : lines?.skippedExcluded ? "Lines changed outside test and generated files" : "Lines changed"}
                    >
                      {#if lines}
                        <b class="add">+{lines.additions}</b><b class="del">−{lines.deletions}</b>
                      {/if}
                    </span>
                  </button>
                  <a
                    class="commit-ci"
                    class:pass={event.ciState === "SUCCESS"}
                    class:fail={FAILED_CI_STATES.has(event.ciState)}
                    class:running={RUNNING_CI_STATES.has(event.ciState)}
                    class:neutral={!event.ciState}
                    href="#/pr/{repo}/{number}/actions?sha={event.oid}"
                    data-event="commit-checks"
                    aria-label="{commitCiLabel(event.ciState)} for {event.oid.slice(0, 7)}. View workflow runs"
                    title="{commitCiLabel(event.ciState)} · View workflow runs for {event.oid.slice(0, 7)}"
                  >
                    {#if event.ciState === "SUCCESS"}
                      <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.5"></circle><path d="m4.8 8 2 2 4.4-4.4"></path></svg>
                    {:else if FAILED_CI_STATES.has(event.ciState)}
                      <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.5"></circle><path d="m5.5 5.5 5 5m0-5-5 5"></path></svg>
                    {:else if RUNNING_CI_STATES.has(event.ciState)}
                      <span class="commit-ci-dot" aria-hidden="true"></span>
                    {:else}
                      <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.5"></circle><path d="M5.5 8h5"></path></svg>
                    {/if}
                  </a>
                  <button
                    class="when commit-when"
                    disabled={!event.parentOid}
                    title={event.parentOid ? "View this commit's changes" : ""}
                    data-event="commit-changes"
                    aria-label="View changes from {when} ago"
                    onclick={() => selectCommit(event.oid)}
                  >
                    {when}
                  </button>
                </div>
              {:else if event.kind === "thread"}
                <Thread thread={event.thread} {...threadProps(event.thread)} />
              {:else if event.kind === "pending-comment"}
                <div class="event">
                  <div class="event-head">
                    <span class="author">you</span>
                    <MutationBadge state={event.mutation.state} accepted={event.mutation.accepted} onRetry={() => handleRetry(event.mutation.id)} onDiscard={() => handleDiscard(event.mutation.id)} />
                  </div>
                  <div class="event-body">
                    <div class="md">{@html renderMarkdown(event.mutation.payload.body)}</div>
                  </div>
                </div>
              {:else}
                <div
                  class="event"
                  data-issue-comment-id={event.kind === "comment" ? event.databaseId : null}
                  data-review-id={event.kind === "review" ? event.databaseId : null}
                  class:activity-event={event.kind === "review" && !event.body && !event.reactions?.length}
                  class:greptile-event={event.author === "greptile-apps"}
                >
                  <div class="event-head">
                    <Avatar login={event.author} url={event.avatarUrl} />
                    <span class="author">{event.author ?? "ghost"}</span>
                    {#if event.kind === "review"}
                      <span class="verdict badge {reviewTone(event.state)}">{stateLabel(event.state)}</span>
                    {/if}
                    <span class="when">{relativeTime(event.at)}</span>
                  </div>
                  {#if event.body || event.reactions?.length}
                    <div class="event-body">
                      {#if event.body}
                      <div class="md" use:imageFallback use:mermaidDiagrams={theme.name + " " + event.body}>{@html renderMarkdown(event.body)}</div>
                      {/if}
                      <Reactions reactions={event.reactions} />
                    </div>
                  {/if}
                </div>
              {/if}
            {/each}
            {#if !prefs.newestCommentsFirst}
              {#if !signedOut}{@render commentComposer()}{/if}
            {/if}
          </section>

        </div>

        <aside class="right">
          {#if signedOut}
            <div class="side-block"><a href="#/settings">Connect GitLab</a> to see discussions and review this merge request.</div>
          {:else if liveState}
            {#if stackEnabled && stack}
              <div class="side-block">
                <h3 class="side-title">Stack <span class="dim">{stack.position} of {stack.size}</span>
                  <button class="stack-refresh" onclick={() => (stackRefresh = { repo, number })}>Refresh</button>
                </h3>
                {#each stack.layers as layer (layer.number)}
                  {@const status = layer.state === "MERGED" ? "Merged" : layer.state === "CLOSED" ? "Closed" : layer.draft ? "Draft" : layer.queued ? "Queued" : layer.mergeState === "DIRTY" ? "Conflict" : layer.mergeState === "BLOCKED" ? "Blocked" : ""}
                  <a class="stack-layer" href={`#/pr/${repo}/${layer.number}`} aria-current={layer.number === number ? "page" : undefined} title={`${layer.title} · ${status || layer.mergeState}`}>
                    <span>#{layer.number}{#if layer.state === "MERGED"}<br /><strong class="badge merged">✓ Merged</strong>{:else if status}<br />{status}{/if}</span>
                    <span>{layer.title}</span>
                  </a>
                {/each}
              </div>
            {/if}
            <div class="side-block">
              <h3 class="side-title">Actions</h3>
              <div class="actions">
                {#snippet mergeControl(enabled)}
                  <SplitButton
                    tone={enabled && mergeBlockedByQuota ? "blocked" : "green"}
                    open={mergeMenuOpen}
                    mainDisabled={!enabled}
                    optionsLabel="Merge options"
                    usageEvent="merge"
                    onMain={() => requestMerge()}
                    onToggle={() => ((reviewMenuOpen = false), (mergeMenuOpen = !mergeMenuOpen))}
                  >
                    {#snippet main()}
                      <svg class="action-icon" viewBox="0 0 24 24" aria-hidden="true">
                        <circle cx="6" cy="6" r="2.5"></circle>
                        <circle cx="18" cy="18" r="2.5"></circle>
                        <path d="M6 8.5V13a5 5 0 0 0 5 5h4.5"></path>
                      </svg>
                      <span>Merge</span>
                      <span class="action-method">{mergeActionMethodLabel}</span>
                      {#if enabled}<Kbd keys="m" />{/if}
                    {/snippet}
                    {#snippet menu()}
                      <div class="merge-menu" role="menu">
                        {#each mergeMethods as method}
                          <button
                            role="menuitemradio"
                            aria-checked={pr.mergeMethod === method.value}
                            class:active={pr.mergeMethod === method.value}
                            disabled={mergeMethodBusy}
                            onclick={() => chooseMergeMethod(method.value)}
                          >
                            <span>{method.label}</span>
                            {#if pr.mergeMethod === method.value}
                              <svg class="menu-check" viewBox="0 0 16 16" aria-hidden="true"><path d="m3 8 3 3 7-7"></path></svg>
                            {/if}
                          </button>
                        {/each}
                        {#if features.nativeAutoMerge}<div class="merge-menu-separator"></div>{/if}
                        {#if githubAutoMergeMutation?.state === "pending"}
                          <button role="menuitem" disabled>
                            {githubAutoMergeEnabled ? "Disabling GitHub auto-merge…" : "Enabling GitHub auto-merge…"}
                          </button>
                        {:else if features.nativeAutoMerge && githubAutoMergeMutation?.state !== "failed"}
                          <button role="menuitem" onclick={() => submitGithubAutoMerge(!githubAutoMergeEnabled)}>
                            <span class="merge-menu-label">
                              <svg class="action-icon" viewBox="0 0 24 24" aria-hidden="true">
                                <path d="M20 7v5h-5"></path>
                                <path d="M4 17v-5h5"></path>
                                <path d="M6.1 8.5A7 7 0 0 1 18.8 10M17.9 15.5A7 7 0 0 1 5.2 14"></path>
                              </svg>
                              <span>{githubAutoMergeEnabled ? "Disable GitHub auto-merge" : "Enable GitHub auto-merge"}</span>
                            </span>
                          </button>
                        {/if}
                        <div class="merge-menu-separator"></div>
                        <button role="menuitem" disabled={draftMutation?.state === "pending"} onclick={submitConvertToDraft}>
                          {draftMutation?.state === "pending" ? "Converting to draft…" : "Convert to draft"}
                        </button>
                        {#if forceMergeAvailable && mergeGate.action !== "merge" && !mergeMutation}
                          <div class="merge-menu-separator"></div>
                          <button
                            role="menuitem"
                            class="danger"
                            onclick={() => {
                              mergeMenuOpen = false;
                              requestMerge(true);
                            }}
                          >
                            <span>Force merge now</span>
                            <Kbd keys="M" />
                          </button>
                        {/if}
                      </div>
                    {/snippet}
                  </SplitButton>
                {/snippet}
                {#if pr.isDraft}
                  {#if readyMutation?.state === "pending"}
                    <button class="merge-btn" disabled>marking ready…</button>
                  {:else if readyMutation?.state === "failed"}
                    <MutationFailure
                      action="mark ready for review"
                      error={readyMutation.error}
                      onRetry={() => handleRetry(readyMutation.id)}
                      onDiscard={() => handleDiscard(readyMutation.id)}
                    />
                  {:else}
                    <button class="merge-btn" onclick={submitReadyForReview}>ready for review</button>
                  {/if}
                {:else if stackAction && !mergeMutation}
                  {#if stackError}
                    <span class="stack-note">{stackError}</span>
                    <button class="merge-btn update-action" onclick={() => (stackRefresh = { repo, number })}>Retry stack lookup</button>
                  {:else if stack}
                    {#if stackMutation?.state === "failed"}
                      <span class="stack-note">{stackMutation.error}</span>
                      <button class="merge-btn update-action" onclick={() => handleDiscard(stackMutation.id)}>Dismiss</button>
                    {:else}
                      <button class="merge-btn" data-event="merge-stack" disabled={!!stackMutation || !!stackBlocker} onclick={requestStackMerge}>
                        {stackMutation ? "Submitting stack…" : `${stack.mergeQueue ? "Queue" : "Merge"} through #${number}`}
                      </button>
                      {#if stackBlocker}<span class="stack-note">{stackBlocker}</span>{/if}
                    {/if}
                  {:else}
                    <button class="merge-btn" disabled>Checking stack…</button>
                  {/if}
                {:else if mergeGate.action === "merge" || mergeMutation}
                  {#if mergeMutation?.state === "pending"}
                    <button class="merge-btn" disabled>merging…</button>
                  {:else if mergeMutation?.state === "failed"}
                    <MutationFailure
                      action="merge"
                      error={mergeMutation.error}
                      onRetry={() => handleRetry(mergeMutation.id)}
                      onDiscard={() => handleDiscard(mergeMutation.id)}
                    />
                  {:else}
                    {@render mergeControl(true)}
                  {/if}
                {:else if mergeGate.action === "update" || updateMutation}
                  {#if updateMutation?.state === "pending"}
                    <button class="merge-btn update-action" disabled>updating…</button>
                  {:else if updateMutation?.state === "failed"}
                    <MutationFailure
                      action="update branch"
                      error={updateMutation.error}
                      onRetry={() => handleRetry(updateMutation.id)}
                      onDiscard={() => handleDiscard(updateMutation.id)}
                    />
                  {:else}
                    <button class="merge-btn update-action shortcut-action" onclick={submitUpdateBranch}>update branch <Kbd keys="u" /></button>
                  {/if}
                {/if}
                {#if !stackAction && !pr.isDraft && mergeGate.action !== "merge" && !mergeMutation}
                  {@render mergeControl(false)}
                {/if}
                {#if !pr.isDraft && githubAutoMergeMutation?.state === "pending"}
                  <span class="action-note">{githubAutoMergeEnabled ? "Disabling GitHub auto-merge…" : "Enabling GitHub auto-merge…"}</span>
                {:else if !pr.isDraft && githubAutoMergeMutation?.state === "failed"}
                  <MutationFailure
                    action="GitHub auto-merge"
                    error={githubAutoMergeMutation.error}
                    onRetry={() => handleRetry(githubAutoMergeMutation.id)}
                    onDiscard={() => handleDiscard(githubAutoMergeMutation.id)}
                  />
                {/if}
                {#if !pr.isDraft && draftMutation?.state === "failed"}
                  <MutationFailure
                    action="convert to draft"
                    error={draftMutation.error}
                    onRetry={() => handleRetry(draftMutation.id)}
                    onDiscard={() => handleDiscard(draftMutation.id)}
                  />
                {/if}
                {#if !mergeMutation}
                  {#if closeMutation?.state === "pending"}
                    <button class="merge-btn" disabled>closing…</button>
                  {:else if closeMutation?.state === "failed"}
                    <MutationFailure
                      action="close pull request"
                      error={closeMutation.error}
                      onRetry={() => handleRetry(closeMutation.id)}
                      onDiscard={() => handleDiscard(closeMutation.id)}
                    />
                  {:else}
                    <button class="merge-btn fail close-action" onclick={requestClose}>
                      <svg class="action-icon" viewBox="0 0 24 24" aria-hidden="true">
                        <circle cx="12" cy="12" r="8.5"></circle>
                        <path d="m9 9 6 6m0-6-6 6"></path>
                      </svg>
                      <span>Close pull request</span>
                      {#if tab !== "files"}<Kbd keys="x" />{/if}
                    </button>
                  {/if}
                {/if}
              </div>
            </div>
          {/if}
          {#if quickActions.length || resolvedQuickActions.errors.length || kitchenOrder}
            <div class="side-block">
              <h3 class="side-title">Quick actions</h3>
              <div class="actions">
                {#each quickActions as action (action.id)}
                  <button
                    class="btn wide shortcut-action"
                    data-event="quick-action"
                    title={action.kind === "label" ? `Add label “${action.value}”` : `Comment “${action.value}”`}
                    disabled={quickActionBusy !== null || action.done || (action.kind === "label" && action.value === "order" && (cancelOrderBusy || cancelOrderPending))}
                    onclick={() => runQuickAction(action)}
                  >
                    {quickActionBusy === action.id ? "Applying…" : action.label}
                    {#if action.keybind && !action.done}<Kbd keys={action.keyLabel} />{/if}
                  </button>
                {/each}
                {#if kitchenOrder}
                  {#if cancelOrderMutation?.state === "failed"}
                    <MutationFailure
                      action="cancel Kitchen order"
                      error={cancelOrderMutation.error}
                      onRetry={() => handleRetry(cancelOrderMutation.id)}
                      onDiscard={() => handleDiscard(cancelOrderMutation.id)}
                    />
                  {:else}
                    <button
                      class="btn wide shortcut-action fail"
                      disabled={kitchenServing || cancelOrderBusy || cancelOrderPending}
                      title={kitchenServing ? "Kitchen is already merging this order." : "Remove this PR’s order and rush labels"}
                      onclick={requestCancelOrder}
                    >{cancelOrderBusy || cancelOrderPending ? "Cancelling order…" : "Cancel Kitchen order"}</button>
                  {/if}
                {/if}
              </div>
              {#if resolvedQuickActions.errors.includes("committed")}<span class="mut-error">{QUICK_ACTIONS_PATH} on the default branch is not valid JSON.</span>{/if}
              {#if quickActionError}<span class="mut-error">{quickActionError}</span>{/if}
              {#if cancelOrderError}<span class="mut-error">{cancelOrderError}</span>{/if}
            </div>
          {/if}
          {#if previewLinks.length || promptDiff}
            <div class="side-block preview-block">
              <h3 class="side-title">Preview</h3>
              <div class="actions">
                {#each previewLinks as link (link.url)}
                  <div class="preview-row">
                    <a class="btn shortcut-action preview-launch" data-event="open-preview" href={link.url} target="_blank" rel="noreferrer" title={link.url}>
                      <svg class="action-icon" viewBox="0 0 24 24" aria-hidden="true">
                        {#if link.kind === "desktop"}
                          <rect x="3" y="4" width="18" height="12" rx="2" />
                          <path d="M12 16v4m-4 0h8" />
                        {:else}
                          <rect x="3" y="4" width="18" height="16" rx="2" />
                          <path d="M3 9h18M6 6.5h1m2 0h1" />
                        {/if}
                      </svg>
                      <span>Open {link.kind === "desktop" ? "desktop app" : "web app"}</span>
                      <span aria-hidden="true">↗</span>
                    </a>
                    <button
                      type="button"
                      class="btn preview-copy"
                      data-event="copy-preview-link"
                      aria-label={`Copy ${link.kind === "desktop" ? "desktop app" : "web preview"} link`}
                      title={`Copy ${link.kind === "desktop" ? "desktop app" : "web preview"} link`}
                      onclick={() => navigator.clipboard.writeText(link.url).then(
                        () => copied.show(`Copied ${link.kind === "desktop" ? "desktop app" : "web preview"} link`),
                        () => showFlash("Couldn't copy the preview link."),
                      )}
                    >
                      <svg class="action-icon" viewBox="0 0 24 24" aria-hidden="true">
                        <rect x="9" y="9" width="10" height="10" rx="1.5" />
                        <path d="M15 9V6.5A1.5 1.5 0 0 0 13.5 5h-7A1.5 1.5 0 0 0 5 6.5v7A1.5 1.5 0 0 0 6.5 15H9" />
                      </svg>
                    </button>
                  </div>
                {/each}
                {#if promptDiff}
                  <div class="preview-row">
                    <a class="btn shortcut-action preview-launch" data-event="open-prompt-diff" href={promptDiff.url} target="_blank" rel="noreferrer" title={promptDiff.url}>
                      <svg class="action-icon" viewBox="0 0 24 24" aria-hidden="true">
                        <path d="M6 3h8l4 4v14H6z" />
                        <path d="M12 8v6m-3-3h6m-6 6h6" />
                      </svg>
                      <span>Open prompt diff</span>
                      <span aria-hidden="true">↗</span>
                    </a>
                    <button
                      type="button"
                      class="btn preview-copy"
                      aria-label="Copy prompt diff link"
                      title="Copy prompt diff link"
                      onclick={() => navigator.clipboard.writeText(promptDiff.url).then(
                        () => copied.show("Copied prompt diff link"),
                        () => showFlash("Couldn't copy the prompt diff link."),
                      )}
                    >
                      <svg class="action-icon" viewBox="0 0 24 24" aria-hidden="true">
                        <rect x="9" y="9" width="10" height="10" rx="1.5" />
                        <path d="M15 9V6.5A1.5 1.5 0 0 0 13.5 5h-7A1.5 1.5 0 0 0 5 6.5v7A1.5 1.5 0 0 0 6.5 15H9" />
                      </svg>
                    </button>
                  </div>
                  {#if promptDiff.hint}<span class="preview-hint">{promptDiff.hint}</span>{/if}
                {/if}
              </div>
            </div>
          {/if}
          {#if prefs.commentLinksEnabled && otherCommentLinks.length}
            <div class="side-block">
              <h3 class="side-title">Links</h3>
              {#each otherCommentLinks as link (link.url)}
                {@const internal = cockpitActionsHref(link.url)}
                <a class="check" data-event="comment-link" href={internal ?? link.url} target={internal ? undefined : "_blank"} rel={internal ? undefined : "noreferrer"} title={link.url}>
                  <span class="check-name">{link.label}</span>
                </a>
              {/each}
            </div>
          {/if}
          {#if agentRuns.length || autofixError || customError}
            <div class="side-block">
              <h3 class="side-title">Agents</h3>
              {#if autofixError}<span class="mut-error">{autofixError}</span>{/if}
              {#if customError}<span class="mut-error">{customError}</span>{/if}
              {#if agentRuns.length}
                <div class="agent-list">
                  {#each agentRuns as run (run.id)}
                    <a
                      class="agent-item {runHealth(run)}"
                      data-event="agent-run"
                      href="#/pr/{repo}/{number}/agents"
                      title={run.brief}
                      onclick={() => selectRun(run.id)}
                    >
                      <span class="agent-kind">{runLabel(run)}</span>
                      <span class="agent-state">{runStateLabel(run)}</span>
                      <span class="agent-time">{runTime(run)}</span>
                    </a>
                  {/each}
                </div>
              {/if}
            </div>
          {/if}
          {#if pr.autoMergeEnabled || agent?.kind === "fixer" || autoMergeMutation || githubAutoMergeEnabled || githubAutoMergeMutation}
            <div class="side-block">
              <h3 class="side-title">Auto-merge</h3>
              {#if githubAutoMergeEnabled || githubAutoMergeMutation}
                <div class="am-row">
                  <span class="badge {githubAutoMergeEnabled ? 'ready' : 'wait'}">GitHub {githubAutoMergeEnabled ? "armed" : "updating"}</span>
                  {#if pr.autoMergeRequest?.mergeMethod}<span class="am-time">{pr.autoMergeRequest.mergeMethod.toLowerCase()}</span>{/if}
                </div>
              {/if}
              {#if autoMergeMutation}
                <div class="am-mut">
                  <MutationBadge
                    state={autoMergeMutation.state}
                    accepted={autoMergeMutation.accepted}
                    onRetry={() => handleRetry(autoMergeMutation.id)}
                    onDiscard={() => handleDiscard(autoMergeMutation.id)}
                  />
                  {#if autoMergeMutation.error}<span class="mut-error">{autoMergeMutation.error}</span>{/if}
                </div>
              {/if}
              {#if pr.autoMergeEnabled || agent?.kind === "fixer"}
              <div class="am-row">
                <span class="badge {pr.autoMergeEnabled ? 'ready' : 'wait'}">bot {pr.autoMergeEnabled ? "armed" : "off"}</span>
                {#if agent?.kind === "fixer"}
                  <span class="badge {agent.state === 'running' ? 'review' : agent.state === 'killed' ? 'fail' : 'wait'}">
                    agent {agent.state}
                  </span>
                  <span class="am-time">{relativeTime(agent.started_at)}</span>
                {/if}
              </div>
              {#if agent?.kind === "fixer"}
                <div class="am-actions">
                  <button class="link" onclick={toggleAgentLog}>{showAgentLog ? "hide log" : "view log"}</button>
                  {#if agent.state === "running"}
                    <button class="link" onclick={requestKillAgent}>kill agent</button>
                  {/if}
                </div>
                {#if showAgentLog}
                  <pre class="am-log mono">{agentLog ?? "no log yet"}</pre>
                {/if}
              {:else}
                <div class="side-empty">No fixer agent</div>
              {/if}
              {/if}
            </div>
          {/if}
          {#if canReview || (pendingEnabled && hasPendingReviewWork)}
            <div class="side-block">
              <h3 class="side-title">
                {pendingEnabled && hasPendingReviewWork ? "Finish review" : "Review"}
                {#if pendingEnabled && stagedReviewCommentCount}<span class="review-count">{stagedReviewCommentCount}</span>{/if}
              </h3>
              {#if pendingReviewActionError}
                <div class="pending-review-notice error" role="alert">{pendingReviewActionError}</div>
              {/if}
              {#if pendingEnabled && pendingReviewState === "error"}
                <div class="pending-review-notice error">
                  <span>Couldn’t load your pending review. {pendingReviewError}</span>
                  <button class="link" onclick={() => loadPendingReview()}>Try again</button>
                </div>
              {:else if pendingEnabled && pendingReviewStale}
                <div class="pending-review-notice stale" role="alert">
                  <strong>The PR changed since this review started.</strong>
                  <span>Draft {pendingReview.headSha.slice(0, 7)} · current {pr.headRefOid.slice(0, 7)}. Edit, remove, or discard comments; submission stays blocked so line coordinates are not moved.</span>
                </div>
                <div class="pending-comment-list">
                  {#each pendingReview.comments as comment (comment.id)}
                    <div class="pending-comment-location mono">{comment.path}:{comment.line}</div>
                    <PendingReviewComment
                      {comment}
                      mutations={pendingReviewMutations
                        .filter((mutation) => mutation.payload.commentId === comment.id)
                        .map((mutation) => ({
                          ...mutation,
                          onRetry: () => handleRetry(mutation.id),
                          onDiscard: () => handleDiscard(mutation.id),
                        }))}
                      onEdit={editPendingComment}
                      onDelete={deletePendingComment}
                    />
                  {/each}
                </div>
                <button class="link danger-link" onclick={requestDiscardPendingReview}>Discard review</button>
              {:else if pendingEnabled && pendingReviewStarting}
                <div class="pending-review-notice"><span>Starting a GitHub pending review with the first staged comment…</span></div>
              {:else if pendingEnabled && pendingReview}
                <div class="pending-review-notice">
                  <span>{stagedReviewCommentCount} staged comment{stagedReviewCommentCount === 1 ? "" : "s"} will be published together.</span>
                  <button class="link danger-link" onclick={requestDiscardPendingReview}>Discard review</button>
                </div>
                <div class="pending-comment-list">
                  {#each pendingReview.comments as comment (comment.id)}
                    <div class="pending-comment-location mono">{comment.path}:{comment.line}</div>
                    <PendingReviewComment
                      {comment}
                      mutations={pendingReviewMutations
                        .filter((mutation) => mutation.payload.commentId === comment.id)
                        .map((mutation) => ({
                          ...mutation,
                          onRetry: () => handleRetry(mutation.id),
                          onDiscard: () => handleDiscard(mutation.id),
                        }))}
                      onEdit={editPendingComment}
                      onDelete={deletePendingComment}
                    />
                  {/each}
                </div>
              {/if}
              {#each failedPendingReviewMutations as mutation (mutation.id)}
                <MutationFailure
                  action="save pending review"
                  error={mutation.error}
                  onRetry={() => handleRetry(mutation.id)}
                  onDiscard={() => handleDiscard(mutation.id)}
                />
              {/each}
              {#if verdictMutation}
                <div class="verdict-badge">
                  <MutationBadge
                    state={verdictMutation.state}
                    accepted={verdictMutation.accepted}
                    onRetry={() => handleRetry(verdictMutation.id)}
                    onDiscard={() => handleDiscard(verdictMutation.id)}
                  />
                </div>
              {/if}
              {#if verdictError}
                <div class="pending-review-notice error" role="alert">{verdictError}</div>
              {/if}
              <div class="verdict-body-wrap">
                <textarea
                  id="verdict-control"
                  class="verdict-body"
                  placeholder="Optional body…"
                  bind:value={verdictBody}
                  oninput={() => (verdictError = "")}
                  onkeydown={onVerdictKeydown}
                  onfocus={() => (verdictBodyFocused = true)}
                  onblur={() => (verdictBodyFocused = false)}
                ></textarea>
                {#if tab === "conversation"}<span class="verdict-key"><Kbd keys="v" /></span>{/if}
              </div>
              <SplitButton
                tone={selectedVerdict.tone}
                open={reviewMenuOpen}
                mainDisabled={verdictSubmitting || pendingReviewStale || pendingReviewMutationBusy || (pendingEnabled && pendingReviewState !== "ready")}
                caretDisabled={verdictSubmitting || pendingReviewStale || pendingReviewMutationBusy || (pendingEnabled && pendingReviewState !== "ready")}
                optionsLabel="Review options"
                usageEvent="review"
                onMain={submitVerdict}
                onToggle={() => ((mergeMenuOpen = false), (reviewMenuOpen = !reviewMenuOpen))}
              >
                {#snippet main()}
                  <span>
                    {verdictSubmitting
                      ? "Submitting…"
                      : pendingEnabled && pendingReview
                        ? `Submit ${selectedVerdict.label.toLowerCase()}`
                        : selectedVerdict.label}
                  </span>
                  {#if !verdictSubmitting && verdictBodyFocused}<Kbd keys={["cmd", "enter"]} />{/if}
                {/snippet}
                {#snippet menu()}
                  <div class="merge-menu review-menu" role="menu">
                    {#each reviewOptions as option}
                      {#if option.value !== selectedVerdict.value}
                        <button
                          role="menuitem"
                          class:danger={option.tone === "red"}
                          onclick={() => ((verdictEvent = option.value), (reviewMenuOpen = false))}
                        >
                          {option.label}
                        </button>
                      {/if}
                    {/each}
                  </div>
                {/snippet}
              </SplitButton>
            </div>
          {/if}

          <div class="side-block">
            <h3 class="side-title">Reviewers <span class="side-key"><Kbd keys="q" /></span></h3>
            {#if reviewers.length || pendingReviewers.length}
              {#each reviewers as reviewer}
                <div class="reviewer">
                  <Avatar login={reviewer.login} url={reviewer.avatarUrl} size={16} />
                  <span class="badge {reviewTone(reviewer.state)}">{stateLabel(reviewer.state)}</span>
                  <span class="reviewer-login" title={reviewer.login}>{reviewer.login}</span>
                  {#if reviewer.login === "greptile-apps" && greptileMeta.confidence != null}
                    <span
                      class="greptile"
                      class:stale={greptileState === "stale"}
                      class:addressed={greptileState === "addressed"}
                      title={greptileTitle(greptileState)}
                    >
                      {greptileMeta.confidence}/5{#if greptileState} · {greptileState}{/if}
                    </span>
                  {:else if reviewer.login !== "greptile-apps" && pr.reviewerScores?.[reviewer.login]}
                    {@const rs = pr.reviewerScores[reviewer.login]}
                    <span
                      class="greptile"
                      class:stale={rs.stale}
                      title={rs.stale ? "reviewed before recent pushes - the score may no longer reflect the current state" : "parsed review score"}
                    >{rs.score}/5{#if rs.stale} · stale{/if}</span>
                  {/if}
                </div>
              {/each}
              {#each pendingReviewers as m}
                {#each m.payload.logins.filter((l) => !requestedByServer.has(l)) as login (login)}
                  <div class="reviewer pending-person">
                    <Avatar {login} url={avatarFor(login)} size={16} />
                    <span>{login}</span>
                    <MutationBadge state={m.state} accepted={m.accepted} onRetry={() => handleRetry(m.id)} onDiscard={() => handleDiscard(m.id)} />
                  </div>
                {/each}
              {/each}
            {:else}
              <div class="side-empty">None</div>
            {/if}
          </div>

          <div class="side-block">
            <h3 class="side-title">Assignees <span class="side-key"><Kbd keys="s" /></span></h3>
            {#if pr.assignees.nodes.length || pendingAssign.length}
              {#each pr.assignees.nodes as assignee}
                <div class="reviewer">
                  <Avatar login={assignee.login} url={avatarFor(assignee.login)} size={16} />
                  <span>{assignee.login}</span>
                </div>
              {/each}
              {#each pendingAssign as m}
                {#each m.payload.logins.filter((l) => !assignedByServer.has(l)) as login (login)}
                  <div class="reviewer pending-person">
                    <Avatar {login} url={avatarFor(login)} size={16} />
                    <span>{login}</span>
                    <MutationBadge state={m.state} onRetry={() => handleRetry(m.id)} onDiscard={() => handleDiscard(m.id)} />
                  </div>
                {/each}
              {/each}
            {:else}
              <div class="side-empty">None</div>
            {/if}
          </div>

          <div class="side-block">
            <h3 class="side-title">Labels <span class="side-key"><Kbd keys="l" /></span></h3>
            {#if appliedLabels.size}
              {#each [...appliedLabels] as name (name)}
                {@const color = repoLabels.find((l) => l.login === name)?.color}
                <div class="reviewer" class:pending-person={!labelsByServer.has(name)}>
                  <span class="label-swatch" style:background={color ? `#${color}` : null}></span>
                  <span>{name}</span>
                </div>
              {/each}
            {:else}
              <div class="side-empty">None</div>
            {/if}
          </div>

          <div class="side-block">
            <h3 class="side-title">Checks <span class="dim">{checks.length}</span></h3>
            {#if checks.length}
              {#if checkSummary}
                <div class="check-summary">{checkSummary}</div>
              {/if}
              {#each checkSections as { section, rows }}
                {@const collapsible = section === "skipped" || (section === "successful" && hasFailing)}
                {@const expanded = section === "skipped" ? showSkipped : showSuccessful}
                {@const collapsed = collapsible && !expanded}
                {#if collapsible}
                  <button class="check-sec-head" onclick={() => (section === "skipped" ? (showSkipped = !showSkipped) : (showSuccessful = !showSuccessful))}>
                    <Chevron direction={expanded ? "down" : "right"} size={12} />{rows.length} {section}
                  </button>
                {:else}
                  <div class="check-sec-head static">{rows.length} {section}</div>
                {/if}
                {#if !collapsed}
                  {#each rows as check}
                    {@const runHref = check.url && cockpitActionsHref(check.url)}
                    {@const internal = runHref && (check.jobId ? `#/pr/${repo}/${number}/actions?job=${check.jobId}` : runHref)}
                    <svelte:element
                      this={check.url ? "a" : "div"}
                      href={internal || check.url}
                      target={internal ? undefined : "_blank"}
                      rel={internal ? undefined : "noreferrer"}
                      class="check"
                    >
                      <span class="check-row">
                        <ActionStatusIcon status={check.icon.status} conclusion={check.icon.conclusion} />
                        <span class="check-name">{check.name}</span>
                        {#if check.required}<span class="check-req">required</span>{/if}
                      </span>
                      {#if check.status}<span class="check-status">{check.status}</span>{/if}
                    </svelte:element>
                  {/each}
                {/if}
              {/each}
            {:else}
              <div class="side-empty">None</div>
            {/if}
          </div>
        </aside>
        </div>
      {/if}
    </div>
    </div>

    {#if pickerMode}
      <UserPicker
        title={pickerMode === "assign" ? "Assign" : pickerMode === "labels" ? "Labels" : "Reviewers"}
        users={pickerMode === "labels" ? repoLabels : repoUsers}
        current={pickerMode === "assign" ? assignedLogins : pickerMode === "labels" ? appliedLabels : requestedLogins}
        onPick={pickerMode === "assign" ? submitAssign : pickerMode === "labels" ? submitLabel : submitRequestReviewer}
        onClose={() => (pickerMode = null)}
        loading={pickerMode === "labels" && repoLabelsState === "loading" ? "Loading labels…" : null}
        error={pickerMode === "labels" && repoLabelsState === "failed" ? "Couldn't load labels. Reopen to retry." : null}
      />
    {/if}

    {#if quotaMergeModal}
      <QuotaMergeModal url={pr.url} impact={quotaStatus} onClose={() => (quotaMergeModal = false)} />
    {/if}

    {#if promptOpen}
      <div class="prompt-overlay" role="presentation" onclick={() => (promptOpen = false)}>
        <div class="prompt-box" role="dialog" aria-modal="true" aria-label={`Agent prompt for pull request #${number}`} tabindex="-1" onclick={(e) => e.stopPropagation()} onkeydown={() => {}}>
          <div class="prompt-head">
            <span class="prompt-title">Agent prompt</span>
            <span class="prompt-pr">{reviewNumber(repo, number)}</span>
          </div>
          <textarea
            class="prompt-input"
            bind:value={promptText}
            onkeydown={onPromptKey}
            use:focusOnMount
            disabled={promptBusy}
            placeholder="What should change?"
            spellcheck="false"
          ></textarea>
          {#if promptError}<div class="prompt-error">{promptError}</div>{/if}
          <div class="prompt-footer">
            <span class="prompt-newline"><Kbd keys={["shift", "enter"]} /> newline</span>
            <div class="prompt-actions">
              <button class="prompt-button" type="button" onclick={() => (promptOpen = false)}>Cancel <Kbd keys="esc" /></button>
              <button class="prompt-button primary" type="button" disabled={!promptText.trim() || promptBusy} onclick={submitPrompt}>
                {promptBusy ? "Launching…" : "Launch"}
                {#if !promptBusy}<Kbd keys="enter" />{/if}
              </button>
            </div>
          </div>
        </div>
      </div>
    {/if}

    {#if mergeConfirm || forceMergeConfirm}
      <MergeDecisionDialog
        {number}
        headRef={pr.headRefName}
        baseRef={pr.baseRefName}
        methodLabel={mergeMethodLabel}
        force={forceMergeConfirm}
        onConfirm={confirmMergeDecision}
        onCancel={cancelMergeDecision}
      />
    {/if}

    {#if confirmAction}
      <ConfirmDialog
        title={confirmAction.title}
        confirmLabel={confirmAction.confirmLabel}
        danger={Boolean(confirmAction.danger)}
        detail={confirmAction.message ? confirmMessage : null}
        onConfirm={runConfirmAction}
        onCancel={() => (confirmAction = null)}
      />
      {#snippet confirmMessage()}{confirmAction.message}{/snippet}
    {/if}

    {#if peopleFlash.value}
      <div class="keybar merge-flash">{peopleFlash.value}</div>
    {:else if mergeFlash.value}
      <div class="keybar merge-flash">{mergeFlash.value}</div>
    {:else if branchCopied.value}
      <div class="keybar copied-flash">Copied branch name</div>
    {:else if fixPromptCopied.value}
      <div class="keybar copied-flash">Copied {fixPromptCopied.value === "ci" ? "failing CI" : "merge conflict"} fix prompt</div>
    {:else if copied.value}
      <div class="keybar copied-flash">{copied.value}</div>
    {:else}
      <KeyBar keys={tab === "files" ? filesKeys : tab === "agents" || tab === "actions" ? tabKeys : conversationKeys} />
    {/if}

    <Telescope bind:this={telescope} {repo} headSha={pr.headRefOid} headRef={pr.headRefName} {fileFilter} changedFiles={files} onOpenChangedFile={openChangedFile} onOpenHistory={openFileHistory} bind:open={telescopeOpen} />
    <FileHistory
      {repo}
      path={historyPath}
      symbol={historySymbol}
      base={pr.baseRefName}
      baseSha={pr.baseRefOid}
      open={historyOpen}
      currentFile={historyFile}
      currentPr={{ number, title: pr.title, author: pr.author?.login ?? "ghost", date: pr.updatedAt, sha: pr.headRefOid }}
      layout={prefs.diffLayout}
      onClose={closeFileHistory}
    />
    {#if conflictEditorPath && features.conflictEditor && prefs.conflictEditorEnabled}
      <ConflictEditor
        {repo}
        {number}
        initialPath={conflictEditorPath}
        headOid={pr.headRefOid}
        onClose={() => (conflictEditorPath = null)}
        onCommitted={finishConflictMerge}
      />
    {/if}
  {:else if showLoading}
    <div class="detail-frame loading-frame" class:conversation-tab={tab === "conversation"} class:files-tab={tab === "files"} aria-busy="true">
      <div class="detail loading-detail" style="--tree-width: {treeWidth}px">
        {#if loadingSummary}
          <header class="pr-head loading-head">
            <div class="pr-head-top">
              <div class="pr-title-copy">
                <span class="ui-eyebrow">{isGitLab(repo) ? "Merge request" : "Pull request"} {reviewNumber(repo, number)}</span>
                <div class="pr-title-row"><h1>{loadingSummary.title}</h1></div>
                <div class="sub loading-sub">
                  <span class="chip badge wait">{loadingSummary.isDraft ? "DRAFT" : loadingSummary.state}</span>
                </div>
              </div>
              <div class="pr-metrics loading-layout-reserve" aria-hidden="true">
                <div class="pr-metric"><span>Changed</span><strong>+0 −0</strong><em>+0 −0</em></div>
                <div class="pr-metric"><span>Files</span><strong>0</strong></div>
                <div class="pr-metric"><span>Commits</span><strong>0</strong></div>
              </div>
            </div>
            <div class="pr-head-foot">
              <div class="pr-owner">
                <Avatar login={loadingSummary.author} size={18} />
                <span>{loadingSummary.author}</span>
              </div>
              <div class="labels loading-layout-reserve" aria-hidden="true"><span class="label">label</span></div>
              <div class="ci-summary loading-layout-reserve" aria-hidden="true"><span>CI status</span></div>
            </div>
          </header>
        {/if}
        <div class="loading-status" role="status" aria-live="polite">
          <span class="loading-spinner" aria-hidden="true"></span>
          <span>Fetching live {features.service} details…</span>
        </div>
      </div>
    </div>
  {/if}
</div>
{#if fileMenu}
  {@const folder = fileMenu.pattern.endsWith("/**")}
  <div
    class="file-context-menu"
    bind:this={fileMenuNode}
    role="menu"
    tabindex="-1"
    aria-label={`Actions for ${fileMenu.pattern}`}
    style="left:{fileMenu.x}px;top:{fileMenu.y}px"
    oncontextmenu={(event) => event.preventDefault()}
  >
    {#if features.markGenerated}<button role="menuitem" disabled={!fileEditable || markedGenerated.includes(fileMenu.pattern)} onclick={() => markGenerated(fileMenu.pattern)}>{folder ? "Mark folder as generated" : "Mark as generated"}</button>{/if}
    <button role="menuitem" disabled={hiddenHere.includes(fileMenu.pattern)} onclick={() => hideInCockpit(fileMenu.pattern)}>{folder ? "Hide folder in Cockpit" : "Hide in Cockpit"}</button>
  </div>
{/if}

<style>
  .page {
    height: var(--general-height);
    overflow-y: auto;
    /* Native scrollbars stay composited instead of repainting on every scroll. */
    scrollbar-width: thin;
    scrollbar-color: var(--scroll) transparent;
    display: flex;
    justify-content: center;
    align-items: flex-start;
    padding: 0 24px 32px;
  }
  .detail-frame {
    width: 100%;
  }
  .detail-frame > .detail {
    margin-inline: auto;
  }
  .load {
    color: var(--text-dim);
    font-family: var(--sans);
    padding-top: 80px;
  }
  .detail {
    width: 100%;
    max-width: 1120px;
    padding: 32px 0 48px;
  }
  .prompt-overlay {
    position: fixed;
    inset: 0;
    z-index: 20;
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--overlay-bg);
  }
  .prompt-box {
    width: min(520px, calc(var(--general-width) - 48px));
    background: var(--panel-raised);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 16px;
    box-shadow: 0 16px 48px rgba(0, 0, 0, 0.4);
  }
  .prompt-head {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 12px;
  }
  .prompt-title {
    color: var(--text);
    font-size: 16px;
    font-weight: 650;
    letter-spacing: -0.01em;
  }
  .prompt-pr {
    color: var(--text-faint);
    font-family: var(--mono);
    font-size: 12px;
  }
  .prompt-input {
    width: 100%;
    box-sizing: border-box;
    min-height: 88px;
    resize: vertical;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 8px;
    color: var(--text);
    font-size: 13px;
    line-height: 1.5;
    padding: 10px 12px;
  }
  .prompt-input:focus {
    outline: none;
    border-color: var(--link);
    box-shadow: 0 0 0 3px var(--link-bg);
  }
  .prompt-input:disabled {
    opacity: 0.5;
  }
  .prompt-error {
    color: var(--fail);
    font-size: 12px;
    margin-top: 8px;
  }
  .prompt-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-top: 12px;
  }
  .prompt-newline {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: var(--text-faint);
    font-size: 11px;
  }
  .prompt-actions {
    display: flex;
    gap: 8px;
  }
  .prompt-button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    min-height: 32px;
    padding: 0 13px;
    border: 0;
    border-radius: 999px;
    background: var(--surface);
    box-shadow: var(--shadow-control-outlined);
    color: var(--text);
    font-family: var(--sans);
    font-size: 14px;
    font-weight: 500;
  }
  .prompt-button.primary {
    background: var(--link);
    box-shadow: var(--shadow-control-filled);
    color: var(--on-brand);
  }
  .prompt-button:disabled {
    opacity: 0.45;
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
  .merge-flash {
    position: fixed;
    left: 0;
    right: 0;
    bottom: 0;
    height: 38px;
    display: flex;
    align-items: center;
    padding: 0 24px;
    background: var(--overlay-bg);
    border-top: 2px solid var(--review);
    backdrop-filter: blur(8px);
    z-index: 20;
    font-size: 12.5px;
    color: var(--text);
  }
  .mut-error {
    color: var(--fail);
    font-size: 11.5px;
    margin-left: 6px;
  }
  .own-pr-note {
    font-size: 11.5px;
    color: var(--text-faint);
    margin-bottom: 10px;
    line-height: 1.4;
  }
  .pr-head {
    border-bottom: 1px solid var(--border);
    padding-bottom: 20px;
    margin-bottom: 24px;
  }
  h1 {
    font-size: 22px;
    font-weight: 600;
    margin: 0 0 12px;
    letter-spacing: -0.01em;
  }
  .sub {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    font-size: 12.5px;
    color: var(--text-dim);
  }
  .chip {
    text-transform: uppercase;
  }
  .sub .num {
    color: var(--text-dim);
  }
  .sub .sep {
    color: var(--meta-sep);
  }
  .branch-arrow {
    color: var(--text-faint);
  }
  .base-pr-link {
    color: inherit;
    text-decoration: none;
  }
  .base-pr-link:hover {
    text-decoration: underline;
  }
  .ci.ready {
    color: var(--ready);
  }
  .ci.fail {
    color: var(--fail);
  }
  .ci.wait {
    color: var(--text-faint);
  }
  .unres {
    color: var(--review);
  }
  .merge-btn {
    background: var(--ready-bg);
    border: 1px solid var(--ready);
    border-radius: 6px;
    color: var(--ready);
    font-family: var(--sans);
    font-size: 12px;
    padding: 3px 10px;
    cursor: pointer;
  }
  .merge-btn:hover:not(:disabled) {
    filter: brightness(1.15);
  }
  .merge-btn:disabled {
    opacity: 0.6;
    cursor: default;
  }
  .btn.fail,
  .merge-btn.fail {
    background: var(--fail-bg);
    border-color: var(--fail);
    color: var(--fail);
  }
  .merge-btn.blocked {
    background: var(--wait-bg);
    border-color: var(--fail);
    color: var(--fail);
  }
  .actions {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .actions .merge-btn {
    width: 100%;
    padding: 6px 12px;
  }
  .merge-menu {
    position: absolute;
    top: calc(100% + 4px);
    right: 0;
    z-index: 20;
    min-width: 220px;
    padding: 6px;
    border: 1px solid var(--border-soft);
    border-radius: var(--radius-md);
    background: var(--panel);
    box-shadow: var(--shadow-dialog);
  }
  .merge-menu button {
    display: flex;
    align-items: center;
    width: 100%;
    justify-content: space-between;
    gap: 10px;
    border: 0;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--text);
    font: inherit;
    padding: 8px 9px;
    cursor: pointer;
    text-align: left;
  }
  .merge-menu button:hover,
  .merge-menu button.active {
    background: var(--surface);
  }
  .merge-menu-label {
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }
  .menu-check {
    width: 14px;
    height: 14px;
    fill: none;
    stroke: currentColor;
    stroke-width: 2;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .merge-menu-separator {
    height: 1px;
    margin: 4px;
    background: var(--border);
  }
  .merge-menu button.danger {
    color: var(--fail);
  }
  .action-note {
    color: var(--text-dim);
    font-size: 11.5px;
  }
  .labels {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 12px;
  }
  .label {
    font-size: 11px;
    color: var(--text-dim);
    background: var(--panel-raised);
    border: 1px solid var(--border);
    border-radius: 20px;
    padding: 1px 9px;
  }
  .since-banner {
    display: block;
    width: 100%;
    text-align: left;
    background: var(--link-bg);
    border: 1px solid var(--link);
    border-radius: 8px;
    color: var(--link);
    font-size: 12.5px;
    padding: 8px 14px;
    margin-bottom: 20px;
    cursor: pointer;
  }
  .since-banner:hover {
    background: var(--link-bg-hover);
  }
  .since-banner.rewritten {
    background: var(--panel-raised);
    border-color: var(--border);
    color: var(--text-dim);
  }
  .since-banner.rewritten:hover {
    border-color: var(--text-faint);
    color: var(--text);
  }
  .since-banner.note {
    cursor: default;
  }
  .since-banner.note:hover {
    border-color: var(--border);
    color: var(--text-dim);
  }
  .churn-note {
    font-size: 11.5px;
    color: var(--text-faint);
    padding: 6px 2px 10px;
  }
  .tabs {
    display: flex;
    gap: 4px;
    border-bottom: 1px solid var(--border);
    margin-bottom: 24px;
  }
  .tab {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 12.5px;
    letter-spacing: 0.03em;
    text-transform: uppercase;
    color: var(--text-faint);
    text-decoration: none;
    padding: 8px 14px;
    border-bottom: 2px solid transparent;
    margin-bottom: -1px;
  }
  .tab:hover {
    color: var(--text-dim);
  }
  .tab.active {
    color: var(--text);
    border-bottom-color: var(--review);
  }
  .tab-count {
    color: var(--text-faint);
    margin-left: 2px;
  }
  .files-layout {
    display: grid;
    grid-template-columns: minmax(160px, min(var(--tree-width), 35%)) 6px minmax(0, 1fr);
    min-width: 0;
    gap: 0;
    align-items: start;
  }
  .tree-pane {
    grid-column: 1;
    grid-row: 2;
    position: sticky;
    top: 24px;
    align-self: start;
    min-width: 0;
    max-width: 100%;
    max-height: calc(var(--general-height) - 140px);
    overflow-y: auto;
    overflow-x: hidden;
    border: 1px solid var(--border);
    border-radius: 10px;
    background: var(--panel);
    padding: 8px;
  }
  .tree-resizer {
    grid-column: 2;
    grid-row: 2;
    align-self: stretch;
    min-width: 6px;
    width: 6px;
    cursor: col-resize;
  }
  .tree-resizer:hover {
    background: var(--panel-raised);
  }
  .diff-pane {
    grid-column: 3;
    grid-row: 2;
    min-width: 0;
    max-width: 100%;
    padding-left: 12px;
  }
  .agents-layout {
    display: grid;
    grid-template-columns: minmax(0, min(280px, 45%)) minmax(0, 1fr);
    gap: 20px;
    align-items: start;
  }
  .runs-pane {
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
  }
  .run-row {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
    text-align: left;
    padding: 8px 10px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--panel);
    cursor: pointer;
  }
  .run-row.active {
    border-color: var(--text-dim);
  }
  .run-row-top {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 11px;
  }
  .run-time {
    color: var(--text-faint);
    font-size: 11px;
  }
  .run-brief {
    width: 100%;
    min-width: 0;
    font-size: 11px;
    color: var(--text-dim);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .run-detail {
    min-width: 0;
  }
  .run-detail-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
    margin-bottom: 10px;
  }
  .run-exit {
    font-size: 11px;
    color: var(--text-faint);
  }
  .run-detail-brief {
    font-size: 12px;
    color: var(--text);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    margin-bottom: 12px;
  }
  .files-toolbar {
    grid-column: 3;
    grid-row: 1;
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin: 0 0 14px 12px;
  }
  .toolbar-left {
    display: flex;
    align-items: center;
    gap: 12px;
    min-width: 0;
  }
  .diff-status {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 20px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--panel);
    color: var(--text-dim);
    font-size: 12.5px;
  }
  .retry-btn {
    background: var(--panel-raised);
    border: 1px solid var(--border);
    border-radius: 6px;
    color: var(--text);
    font-family: var(--sans);
    font-size: 12px;
    padding: 4px 12px;
    cursor: pointer;
  }
  .retry-btn:hover {
    border-color: var(--text-faint);
  }
  .toolbar-btn {
    background: var(--panel-raised);
    border: 1px solid var(--border);
    border-radius: 6px;
    color: var(--text-dim);
    font-family: var(--sans);
    font-size: 12px;
    padding: 4px 10px;
    cursor: pointer;
  }
  .toolbar-btn:hover {
    color: var(--text);
    border-color: var(--text-faint);
  }
  .cols {
    display: grid;
    grid-template-columns: minmax(0, 816px) 260px;
    gap: 28px;
    align-items: start;
  }
  .left {
    min-width: 0;
  }
  .card {
    border: 1px solid var(--border);
    border-radius: 10px;
    background: var(--panel);
    padding: 16px 18px;
    margin-bottom: 28px;
  }
  .body-card {
    position: relative;
  }
  .body-card :global(input[data-task]:not(:disabled)) {
    cursor: pointer;
  }
  .body-mut {
    display: flex;
    justify-content: flex-end;
    align-items: center;
    gap: 8px;
    margin-top: 8px;
  }
  .body-card .body-edit {
    float: right;
    min-height: 28px;
    margin: -4px -4px 4px 10px;
    padding: 0 8px;
    border: 0;
    border-radius: 6px;
    background: var(--surface);
    color: var(--text-dim);
    font-family: var(--sans);
    font-size: 11px;
    text-decoration: none;
    cursor: pointer;
    opacity: 0;
    transition: opacity 0.12s ease;
  }
  .body-card:hover .body-edit,
  .body-edit:focus-visible {
    opacity: 1;
  }
  .body-editor .link {
    padding: 0;
    border: none;
    background: none;
    color: var(--text-dim);
    font-family: var(--sans);
    font-size: 11px;
    text-decoration: underline;
    cursor: pointer;
  }
  .body-card .body-edit:hover:not(:disabled) {
    background: var(--surface-hover);
    color: var(--text);
  }
  .body-editor .link:hover {
    color: var(--text);
  }
  .card .body-editor {
    margin-top: 0;
    flex-direction: column;
    gap: 0;
  }
  .card .body-editor textarea {
    flex: none;
    min-height: 160px;
  }
  .body-editor-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 8px;
  }
  .body-editor-hint {
    color: var(--text-faint);
    font-size: 11px;
    margin-right: auto;
  }
  .body-editor-dot {
    color: var(--text-faint);
    font-size: 11px;
  }
  .body-editor .link:disabled {
    opacity: 0.4;
    cursor: default;
    text-decoration: none;
  }
  .block {
    margin-bottom: 30px;
  }
  .block-title {
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.1em;
    text-transform: uppercase;
    color: var(--text-dim);
    margin: 0 0 14px;
  }
  .side-title .dim {
    color: var(--text-faint);
    font-weight: 400;
    margin-left: 4px;
  }
  .event {
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--panel);
    margin-bottom: 12px;
    overflow: hidden;
  }
  .event-head {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 12.5px;
    padding: 7px 14px;
    background: var(--panel-raised);
    border-bottom: 1px solid var(--border);
  }
  .event-body {
    padding: 12px 14px;
  }
  .commit-row {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    padding: 3px 14px;
    margin-bottom: 4px;
    font-size: 12px;
    color: var(--text-dim);
    background: none;
    border: none;
    text-align: left;
    cursor: default;
  }
  .commit-row-main {
    display: flex;
    align-items: center;
    gap: 8px;
    flex: 1;
    min-width: 0;
    padding: 0;
    color: inherit;
    font: inherit;
    background: none;
    border: 0;
    text-align: left;
    cursor: default;
  }
  .commit-row.clickable {
    cursor: pointer;
    border-radius: 6px;
  }
  .commit-row.clickable .commit-row-main {
    cursor: pointer;
  }
  .commit-row.clickable:hover {
    background: var(--hunk-hover);
  }
  .commit-glyph {
    flex: none;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    border: 2px solid var(--text-faint);
    background: var(--panel);
  }
  .commit-headline {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--text);
  }
  .commit-lines {
    flex: none;
    display: flex;
    gap: 6px;
    justify-content: flex-end;
    min-width: 92px;
    font-family: var(--mono);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
  }
  .commit-lines .add {
    color: var(--ready);
  }
  .commit-lines .del {
    color: var(--fail);
  }
  .commit-lines.excluded-only .add,
  .commit-lines.excluded-only .del {
    color: var(--text-faint);
  }
  .commit-ci {
    display: inline-flex;
    flex: none;
    width: 15px;
    height: 15px;
  }
  .commit-ci svg {
    width: 100%;
    height: 100%;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.6;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .commit-ci.pass {
    color: var(--ready);
  }
  .commit-ci.fail {
    color: var(--fail);
  }
  .commit-ci.running {
    color: var(--review);
  }
  .commit-ci.neutral {
    color: var(--text-faint);
  }
  .commit-ci-dot {
    width: 8px;
    height: 8px;
    margin: auto;
    border-radius: 50%;
    background: currentColor;
  }
  .commit-ci:hover {
    filter: brightness(1.15);
  }
  .commit-row .when {
    flex: none;
    min-width: 30px;
    padding: 0;
    color: var(--text-faint);
    font: inherit;
    font-size: 11px;
    text-align: right;
    background: none;
    border: 0;
    opacity: 1;
  }
  .commit-row.clickable .commit-when {
    cursor: pointer;
  }
  .event-head .author {
    color: var(--text);
    font-weight: 600;
  }
  .event-head .when {
    color: var(--text-faint);
  }
  .composer {
    display: flex;
    gap: 10px;
    margin-top: 20px;
  }
  .composer.composer-top {
    margin-top: 0;
    margin-bottom: 20px;
  }
  .composer textarea {
    flex: 1;
    min-width: 0;
    resize: vertical;
    height: 36px;
    min-height: 36px;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 8px;
    color: var(--text);
    font-size: 13px;
    padding: 7px 12px;
  }
  .composer textarea::-webkit-resizer {
    opacity: 0;
  }
  .composer textarea:focus {
    outline: none;
    border-color: var(--text-faint);
  }
  .btn {
    flex: none;
    align-self: flex-end;
    background: var(--panel-raised);
    border: 1px solid var(--border);
    border-radius: 6px;
    color: var(--text);
    font-size: 12.5px;
    padding: 8px 16px;
    cursor: pointer;
  }
  .btn:hover:not(:disabled) {
    border-color: var(--text-faint);
  }
  .btn:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .btn.wide {
    align-self: stretch;
    width: 100%;
  }
  .right {
    position: sticky;
    top: 32px;
    display: flex;
    flex-direction: column;
    gap: 24px;
  }
  .side-block {
    border: 1px solid var(--border);
    border-radius: 10px;
    background: var(--panel);
    padding: 14px;
  }
  .side-title {
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.1em;
    text-transform: uppercase;
    color: var(--text-dim);
    margin: 0 0 12px;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .side-key {
    margin-left: auto;
    display: inline-flex;
  }
  .agent-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin-top: 8px;
  }
  .agent-item {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    padding: 4px 8px;
    border: 1px solid var(--border);
    border-left: 3px solid var(--wait);
    border-radius: 6px;
    background: var(--panel-raised);
    font-size: 11px;
    color: var(--text-dim);
    text-decoration: none;
  }
  .agent-item:hover {
    background: var(--panel);
  }
  .agent-item.running {
    border-left-color: var(--review);
  }
  .agent-item.succeeded {
    border-left-color: var(--ready);
  }
  .agent-item.failed {
    border-left-color: var(--fail);
  }
  .agent-kind {
    flex: none;
    font-weight: 600;
    color: var(--text);
  }
  .agent-state {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .agent-item.running .agent-state {
    color: var(--review);
  }
  .agent-item.succeeded .agent-state {
    color: var(--ready);
  }
  .agent-item.failed .agent-state {
    color: var(--fail);
  }
  .agent-time {
    flex: none;
    margin-left: auto;
    color: var(--text-faint);
  }
  .reviewer {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 12.5px;
    color: var(--text-dim);
    padding: 3px 0;
    min-width: 0;
  }
  .reviewer.pending-person {
    opacity: 0.7;
  }
  .label-swatch {
    width: 10px;
    height: 10px;
    margin: 0 3px;
    border-radius: 50%;
    flex: none;
    background: var(--text-faint, #888);
  }
  .reviewer-login {
    min-width: 0;
    flex: 1 1 auto;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .greptile {
    flex: none;
    margin-left: auto;
    font-family: var(--mono);
    font-size: 11px;
    color: var(--text-dim);
    background: var(--panel-raised);
    border: 1px solid var(--border);
    border-radius: 4px;
    padding: 1px 6px;
  }
  .greptile.stale {
    color: var(--text-faint);
    opacity: 0.6;
  }
  .greptile.addressed {
    color: var(--ready);
    border-color: var(--ready);
    opacity: 0.85;
  }
  .check-summary {
    font-size: 11.5px;
    color: var(--text-dim);
    line-height: 1.5;
    margin-bottom: 8px;
  }
  .check-sec-head {
    display: flex;
    align-items: center;
    gap: 5px;
    width: 100%;
    font-family: var(--sans);
    font-size: 10px;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--text-faint);
    background: none;
    border: none;
    text-align: left;
    padding: 8px 0 3px;
    cursor: pointer;
  }
  .check-sec-head.static {
    cursor: default;
  }
  button.check-sec-head:hover {
    color: var(--text-dim);
  }
  .check {
    display: flex;
    flex-direction: column;
    gap: 1px;
    font-size: 12px;
    color: var(--text-dim);
    padding: 3px 0;
    text-decoration: none;
  }
  .check-row {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  a.check:hover .check-name {
    color: var(--text);
    text-decoration: underline;
  }
  .check-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .check-req {
    flex: none;
    font-size: 9px;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--review);
    background: var(--review-bg);
    border-radius: 3px;
    padding: 0 4px;
  }
  .check-status {
    margin-left: 24px;
    font-size: 11px;
    color: var(--text-faint);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .side-empty {
    color: var(--text-faint);
    font-size: 12px;
  }
  .am-mut {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    margin-bottom: 10px;
    font-size: 12px;
  }
  .am-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    font-size: 12px;
  }
  .am-time {
    color: var(--text-faint);
  }
  .am-actions {
    display: flex;
    gap: 12px;
    margin-top: 10px;
  }
  .am-actions .link {
    background: none;
    border: none;
    color: var(--text-dim);
    font-family: var(--sans);
    font-size: 11px;
    cursor: pointer;
    padding: 0;
    text-decoration: underline;
  }
  .am-actions .link:hover {
    color: var(--text);
  }
  .am-log {
    margin: 10px 0 0;
    padding: 8px;
    max-height: 220px;
    overflow: auto;
    background: var(--panel-raised);
    border: 1px solid var(--border);
    border-radius: 6px;
    font-size: 11px;
    line-height: 1.5;
    color: var(--text-dim);
    white-space: pre-wrap;
    word-break: break-word;
  }
  .verdict-badge {
    margin-bottom: 8px;
    font-family: var(--sans);
    font-size: 11px;
  }

  /* Shared detail primitives: one strong header surface, then calm working space. */
  .page {
    height: 100%;
    overflow-y: auto;
    padding: 0 32px 88px;
  }
  .detail {
    max-width: 1320px;
    padding: 24px 0 64px;
  }
  .load {
    padding-top: 104px;
  }
  .loading-detail {
    width: 100%;
  }
  .loading-head {
    min-height: 0;
  }
  .loading-sub {
    min-height: 28px;
  }
  .loading-layout-reserve {
    visibility: hidden;
    pointer-events: none;
  }
  .loading-status {
    display: flex;
    min-height: 96px;
    align-items: center;
    justify-content: center;
    gap: 10px;
    color: var(--text-dim);
    font-size: 12px;
  }
  .loading-spinner {
    width: 14px;
    height: 14px;
    flex: none;
    border: 2px solid var(--border);
    border-top-color: var(--link);
    border-radius: 50%;
    animation: loading-spin 700ms linear infinite;
  }
  @keyframes loading-spin {
    to { transform: rotate(360deg); }
  }
  @media (prefers-reduced-motion: reduce) {
    .loading-spinner {
      animation: none;
    }
  }
  .pr-head {
    padding: 22px;
    margin-bottom: 20px;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 14px;
    box-shadow: var(--shadow-xs);
  }
  .pr-head-top {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: start;
    gap: 24px;
  }
  .pr-title-copy {
    min-width: 0;
  }
  .pr-title-copy .ui-eyebrow {
    margin-bottom: 5px;
  }
  h1 {
    font-family: var(--sans);
    font-size: 28px;
    font-weight: 650;
    line-height: 1.15;
    letter-spacing: -0.037em;
    margin-bottom: 12px;
  }
  .pr-title-row {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    min-width: 0;
  }
  .pr-title-row h1 {
    min-width: 0;
  }
  .title-rename,
  .title-editor-action {
    flex: 0 0 auto;
    display: inline-grid;
    place-items: center;
    width: 28px;
    height: 28px;
    padding: 0;
    border: 0;
    border-radius: 7px;
    background: transparent;
    color: var(--text-faint);
  }
  .title-rename {
    margin-top: 1px;
    opacity: 0;
  }
  .title-rename svg,
  .title-editor-action svg {
    width: 15px;
    height: 15px;
  }
  .pr-title-row:hover .title-rename,
  .title-rename:focus-visible {
    opacity: 1;
  }
  .title-rename:hover,
  .title-editor-action:hover {
    background: var(--surface);
    color: var(--text);
  }
  .pr-title-editor {
    display: flex;
    align-items: center;
    gap: 4px;
    margin: -4px 0 8px;
  }
  .pr-title-input {
    min-width: 0;
    flex: 1 1 auto;
    height: 38px;
    box-sizing: border-box;
    padding: 5px 9px;
    border: 1px solid var(--link);
    border-radius: 8px;
    background: var(--bg);
    color: var(--text);
    font-family: var(--sans);
    font-size: 22px;
    font-weight: 650;
    line-height: 1.15;
    letter-spacing: -0.025em;
  }
  .pr-title-input:focus {
    outline: 2px solid color-mix(in srgb, var(--link) 24%, transparent);
    outline-offset: 1px;
  }
  .title-save {
    color: var(--ready);
  }
  .title-mutation {
    display: flex;
    align-items: center;
    gap: 6px;
    min-height: 28px;
  }
  .sub {
    font-size: 12px;
    column-gap: 8px;
    row-gap: 12px;
  }
  .branch-context {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    max-width: 100%;
    min-height: 28px;
    padding: 0;
    overflow: visible;
    border: 0;
    border-radius: 0;
    background: transparent;
    color: var(--text-dim);
  }
  .branch-target,
  .branch-source {
    min-width: 0;
    padding: 0;
  }
  .branch-target {
    flex: 0 0 auto;
    max-width: 20ch;
    color: var(--text-dim);
    font-weight: 500;
  }
  .branch-source {
    flex: 0 1 auto;
    max-width: 32ch;
  }
  .local-branch-note {
    flex: none;
    max-width: 24ch;
    overflow: hidden;
    padding: 3px 7px;
    border: 1px solid var(--border);
    border-radius: 999px;
    color: var(--text-faint);
    font-family: var(--mono);
    font-size: 9.5px;
    font-weight: 600;
    line-height: 1;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .branch-name {
    min-width: 0;
    overflow: hidden;
    color: var(--text);
    font-size: 11px;
    font-weight: 600;
    line-height: 1.2;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .branch-arrow {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    width: auto;
    padding: 0 2px;
    color: var(--text-faint);
  }
  .branch-action {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    width: 28px;
    height: 28px;
    padding: 0;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--text-dim);
    cursor: pointer;
    transition: background 120ms ease, color 120ms ease, transform 120ms ease;
  }
  .branch-action svg {
    width: 15px;
    height: 15px;
  }
  .branch-copy {
    margin-left: 2px;
  }
  .branch-switch:disabled {
    color: var(--text-faint);
    cursor: default;
  }
  @media (hover: hover) and (pointer: fine) {
    .branch-action:hover:not(:disabled) {
      background: color-mix(in srgb, var(--text) 6%, transparent);
      color: var(--text);
    }
  }
  .branch-action:active:not(:disabled) {
    transform: scale(0.99);
  }
  .pr-metrics {
    display: grid;
    grid-template-columns: repeat(3, minmax(72px, auto));
    gap: 7px;
  }
  .pr-metric {
    min-width: 76px;
    padding: 9px 10px;
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    background: color-mix(in srgb, var(--panel) 84%, transparent);
  }
  .pr-metric span {
    display: block;
    margin-bottom: 4px;
    color: var(--text-faint);
    font-size: 10px;
    line-height: 1;
  }
  .pr-metric strong {
    display: block;
    color: var(--text);
    font-family: var(--mono);
    font-size: 12px;
    font-weight: 600;
    line-height: 1.1;
    white-space: nowrap;
  }
  .pr-metric em {
    display: block;
    margin-top: 2px;
    color: var(--text-faint);
    font-family: var(--mono);
    font-size: 10px;
    font-style: normal;
    line-height: 1.2;
    white-space: nowrap;
    opacity: 0.5;
  }
  .pr-metric b {
    font-weight: inherit;
  }
  .pr-metric .add { color: var(--ready); }
  .pr-metric .del { color: var(--fail); }
  .pr-head-foot {
    display: flex;
    align-items: center;
    min-height: 28px;
    gap: 12px;
    margin-top: 16px;
    padding-top: 12px;
    border-top: 1px solid var(--border-soft);
  }
  .pr-head-statuses {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    margin-left: auto;
  }
  .approval-summary {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    min-height: 28px;
    padding: 0 10px 0 7px;
    border: 0;
    border-radius: 999px;
    background: var(--surface);
    box-shadow: var(--shadow-control-hairline);
    color: var(--text-dim);
    font-family: var(--sans);
    font-size: 12px;
    white-space: nowrap;
  }
  button.approval-summary {
    cursor: pointer;
    transition: background-color 120ms ease, color 120ms ease, transform 120ms var(--ease-out);
  }
  .approval-summary-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    width: 16px;
    height: 16px;
    color: var(--text-faint);
  }
  .approval-summary-icon svg {
    width: 16px;
    height: 16px;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.5;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .approval-summary.required .approval-summary-icon {
    color: var(--review);
  }
  .approval-summary.approved .approval-summary-icon {
    color: var(--ready);
  }
  .approval-summary.safe-merge-approve .approval-summary-icon {
    color: var(--approved);
  }
  .approval-summary.safe-merge-approve.approved {
    background: var(--approved-bg);
    color: var(--approved);
    box-shadow: 0 0 0 1px color-mix(in srgb, var(--native-blue) 35%, transparent);
    font-weight: 500;
  }
  .approval-summary.safe-merge-approve.approved .approval-summary-icon {
    color: var(--native-blue);
  }
  @media (hover: hover) and (pointer: fine) {
    button.approval-summary.safe-merge-approve:hover {
      background: var(--approved-bg);
      color: var(--approved);
    }
    button.approval-summary.safe-merge-approve.approved:hover {
      background: color-mix(in srgb, var(--native-blue) 18%, var(--bg));
      color: var(--approved);
    }
  }
  .approval-summary .approval-check circle {
    fill: currentColor;
    stroke: none;
  }
  .approval-summary .approval-check path {
    stroke: var(--native-on-accent);
    stroke-width: 1.4;
  }
  .approval-summary strong {
    color: var(--text);
    font-weight: 500;
  }
  @media (hover: hover) and (pointer: fine) {
    button.approval-summary:hover {
      background: color-mix(in srgb, var(--surface) 88%, var(--text) 12%);
      color: var(--text);
    }
  }
  button.approval-summary:active {
    transform: scale(0.99);
  }
  .ci-summary {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    min-height: 28px;
    margin-left: 0;
    padding: 0 10px 0 7px;
    border: 0;
    border-radius: 999px;
    background: var(--surface);
    color: var(--text-dim);
    box-shadow: var(--shadow-control-hairline);
    font-size: 12px;
    white-space: nowrap;
  }
  .ci-summary-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    width: 16px;
    height: 16px;
    color: var(--text-faint);
  }
  .ci-summary.ready .ci-summary-icon {
    color: var(--ready);
  }
  .ci-summary.fail .ci-summary-icon {
    color: var(--native-red);
  }
  .ci-summary-icon svg {
    width: 16px;
    height: 16px;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.5;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .ci-summary-icon .status-success circle {
    fill: currentColor;
    stroke: none;
  }
  .ci-summary-icon .status-success path {
    stroke: var(--native-on-accent);
    stroke-width: 1.4;
  }
  .ci-summary-label {
    color: var(--text);
    font-size: 12px;
    font-weight: 400;
  }
  .ci-summary-detail {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    color: var(--text-faint);
    font-size: 10.5px;
  }
  .ci-summary-detail::before {
    width: 2px;
    height: 2px;
    border-radius: 50%;
    background: currentColor;
    content: "";
  }
  .ci-failure-alert {
    margin-top: 12px;
    border: 0;
    border-radius: var(--radius-lg);
    background: var(--panel);
    box-shadow: var(--shadow-surface);
    overflow: hidden;
  }
  .ci-failure-head {
    display: flex;
    align-items: center;
    gap: 9px;
    min-height: 46px;
    padding: 8px 12px;
  }
  .ci-failure-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    width: 22px;
    height: 22px;
    border-radius: 50%;
    background: var(--fail-bg);
    color: color-mix(in srgb, var(--fail) 78%, var(--text-dim));
    box-shadow: none;
  }
  .ci-failure-icon svg,
  .conflict-alert-icon svg {
    width: 14px;
    height: 14px;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.8;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .ci-failure-copy {
    display: flex;
    align-items: baseline;
    flex: 1 1 auto;
    min-width: 0;
    gap: 7px;
  }
  .ci-failure-copy strong {
    flex: none;
    color: var(--text);
    font-size: 12.5px;
    font-weight: 650;
  }
  .ci-failure-copy span {
    color: var(--text-dim);
    font-size: 10.5px;
  }
  .attention-title {
    display: flex;
    align-items: center;
    flex: none;
    min-width: 0;
    gap: 6px;
  }
  .attention-title .attention-chip,
  .ci-failure-check .attention-chip {
    flex: none;
    padding: 2px 6px;
    border-radius: 999px;
    font-size: 9px;
    font-weight: 400;
    letter-spacing: 0;
    line-height: 1.25;
    text-transform: none;
  }
  .ci-failure-copy .attention-label,
  .conflict-alert-copy .attention-label {
    background: var(--fail-bg);
    color: var(--fail);
  }
  .fix-prompt-copy {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    width: 28px;
    height: 28px;
    padding: 0;
    border: 0;
    border-radius: 999px;
    background: var(--surface);
    color: var(--text-dim);
    box-shadow: var(--shadow-control-hairline);
    cursor: pointer;
    transition: transform 120ms var(--ease-out), background-color 120ms ease, color 120ms ease;
  }
  .fix-prompt-copy svg {
    width: 14px;
    height: 14px;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.8;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  @media (hover: hover) and (pointer: fine) {
    .fix-prompt-copy:hover {
      background: var(--surface-hover);
      color: var(--text);
    }
  }
  .fix-prompt-copy:active {
    transform: scale(0.97);
  }
  .ci-failure-actions {
    display: flex;
    flex: none;
    gap: 6px;
  }
  .ci-agent-button {
    min-height: 28px;
    padding: 0 10px;
    border: 0;
    border-radius: 7px;
    background: var(--native-accent);
    color: var(--on-brand);
    font-family: var(--sans);
    font-size: 11px;
    font-weight: 650;
    cursor: pointer;
    box-shadow: var(--shadow-control-filled);
    transition: transform 120ms var(--ease-out), background-color 120ms ease;
  }
  @media (hover: hover) and (pointer: fine) {
    .ci-agent-button:hover:not(:disabled) {
      background: var(--brand-hover);
    }
  }
  .ci-agent-button:active:not(:disabled) {
    transform: scale(0.99);
  }
  .ci-agent-button:disabled {
    cursor: default;
    opacity: 0.58;
  }
  .ci-failure-list {
    display: flex;
    flex-direction: column;
    list-style: none;
    margin: 0;
    padding: 0 12px 9px 43px;
  }
  .ci-failure-list li {
    min-width: 0;
    border-top: 1px solid var(--border-soft);
    font-size: 10px;
  }
  .ci-failure-row {
    display: flex;
    align-items: center;
    min-width: 0;
    min-height: 27px;
    margin: 0 -8px;
    padding: 0 8px;
    gap: 10px;
    border-radius: 4px;
    color: inherit;
    text-decoration: none;
  }
  .ci-failure-row:hover {
    background: var(--surface-hover);
  }
  .ci-failure-row:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }
  .ci-failure-check {
    display: flex;
    align-items: center;
    flex: 1 1 auto;
    min-width: 0;
    gap: 6px;
    color: var(--text-faint);
  }
  .ci-failure-check strong {
    min-width: 0;
    overflow: hidden;
    color: var(--text);
    font-size: 11px;
    font-weight: 600;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .ci-required {
    background: var(--review-bg);
    color: var(--review);
  }
  .ci-open-logs,
  .ci-location {
    flex: none;
    color: var(--link);
    font-size: 10px;
  }
  .ci-failure-row:hover .ci-open-logs {
    text-decoration: underline;
  }
  .ci-failure-error {
    padding: 0 12px 9px 43px;
    color: var(--fail);
    font-size: 10px;
  }
  .conflict-alert {
    margin-top: 12px;
    border: 0;
    border-radius: var(--radius-lg);
    background: var(--panel);
    box-shadow: var(--shadow-surface);
    overflow: hidden;
  }
  .conflict-alert-main {
    display: flex;
    align-items: center;
    gap: 9px;
    min-height: 46px;
    padding: 8px 12px;
  }
  .conflict-alert-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    width: 22px;
    height: 22px;
    border-radius: 50%;
    background: var(--fail-bg);
    color: color-mix(in srgb, var(--fail) 78%, var(--text-dim));
    box-shadow: none;
  }
  .conflict-alert-copy {
    display: flex;
    align-items: baseline;
    flex: 1 1 auto;
    min-width: 0;
    gap: 7px;
  }
  .conflict-alert-copy strong {
    flex: none;
    color: var(--text);
    font-size: 12.5px;
    font-weight: 650;
  }
  .conflict-alert-copy span {
    min-width: 0;
    color: var(--text-dim);
    font-size: 10.5px;
  }
  .conflict-actions {
    display: flex;
    flex: none;
    gap: 6px;
  }
  .conflict-primary {
    flex: none;
    min-height: 28px;
    padding: 0 11px;
    border: 0;
    border-radius: 7px;
    background: var(--native-accent);
    color: var(--on-brand);
    font-family: var(--sans);
    font-size: 11px;
    font-weight: 650;
    cursor: pointer;
    box-shadow: var(--shadow-control-filled);
    transition: transform 120ms var(--ease-out), background-color 120ms ease;
  }
  @media (hover: hover) and (pointer: fine) {
    .conflict-primary:hover:not(:disabled) {
      background: var(--brand-hover);
    }
  }
  .conflict-primary:active:not(:disabled) {
    transform: scale(0.99);
  }
  .conflict-primary:disabled {
    opacity: 0.58;
    cursor: default;
  }
  .conflict-file-list {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    max-height: 74px;
    overflow-y: auto;
    list-style: none;
    margin: 0;
    padding: 0 12px 9px 43px;
  }
  .conflict-file-list li {
    max-width: 100%;
    padding: 2px 6px;
    border: 1px solid var(--border-soft);
    border-radius: 5px;
    background: color-mix(in srgb, var(--panel) 82%, transparent);
    color: var(--text-dim);
    font-size: 9.5px;
    line-height: 1.2;
    overflow-wrap: anywhere;
  }
  .conflict-file-list li:has(> .conflict-file-open) {
    padding: 0;
  }
  .conflict-file-open {
    padding: 2px 6px;
    border: 0;
    border-radius: 4px;
    background: none;
    color: var(--link);
    font: inherit;
    line-height: inherit;
    text-align: left;
    overflow-wrap: anywhere;
    cursor: pointer;
  }
  @media (hover: hover) and (pointer: fine) {
    .conflict-file-open:hover {
      text-decoration: underline;
    }
  }
  .conflict-alert-note,
  .conflict-alert-error {
    margin: 0;
    padding: 0 12px 10px 43px;
    color: var(--text-dim);
    font-size: 9.5px;
    line-height: 1.4;
  }
  .conflict-alert-error {
    display: flex;
    align-items: center;
    gap: 8px;
    color: var(--fail);
  }
  .pr-owner {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    flex: none;
    color: var(--text-dim);
    font-size: 11px;
  }
  .label {
    padding: 3px 9px;
    border-radius: 999px;
    background: var(--surface);
  }
  .labels {
    margin-top: 0;
  }
  .merge-btn {
    min-height: 28px;
    padding: 4px 11px;
    background: var(--ready);
    border-color: var(--ready);
    border-radius: 7px;
    color: var(--on-ready);
    font-family: var(--sans);
    font-weight: 600;
    box-shadow: 0 1px 1px color-mix(in srgb, var(--ready) 22%, transparent);
  }
  .btn.fail,
  .merge-btn.fail {
    background: var(--fail-bg);
    border-color: color-mix(in srgb, var(--fail) 45%, var(--border));
    color: var(--fail);
    box-shadow: none;
  }
  .merge-btn.blocked {
    background: var(--fail-bg);
    border-color: var(--fail);
    color: var(--fail);
    box-shadow: none;
  }
  .since-banner {
    min-height: 40px;
    padding: 9px 14px;
    border-color: transparent;
    border-radius: 10px;
    color: var(--link);
    background: var(--link-bg);
  }
  .tabs {
    display: inline-flex;
    width: fit-content;
    gap: 2px;
    padding: 3px;
    margin: 0 0 26px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
  }
  .tab {
    display: inline-flex;
    align-items: center;
    min-height: 28px;
    margin: 0;
    padding: 0 10px;
    border: 1px solid transparent;
    border-radius: 7px;
    color: var(--text-dim);
    font-family: var(--sans);
    font-size: 12px;
    font-weight: 500;
    letter-spacing: -0.005em;
    text-transform: none;
  }
  @media (hover: hover) and (pointer: fine) {
    .tab:hover {
      color: var(--text);
      background: var(--panel);
    }
  }
  .tab.active {
    color: var(--text);
    background: var(--panel);
    border-color: var(--border);
    border-bottom-color: var(--border);
    box-shadow: var(--shadow-xs);
  }
  .cols {
    grid-template-columns: minmax(0, 1fr) minmax(248px, 278px);
    gap: 26px;
  }
  .right {
    top: 28px;
    gap: 16px;
  }
  .card,
  .side-block,
  .event,
  .run-row,
  .diff-status {
    background: var(--panel);
    border-radius: 12px;
    box-shadow: var(--shadow-xs);
  }
  .card {
    padding: 18px 20px;
    margin-bottom: 24px;
  }
  .side-block {
    padding: 16px;
  }
  .event {
    border-radius: 10px;
    margin-bottom: 10px;
  }
  .event-head {
    padding: 9px 14px;
    background: var(--surface);
  }
  .block {
    margin-bottom: 26px;
  }
  .block-title,
  .side-title {
    font-family: var(--sans);
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.01em;
    text-transform: none;
    color: var(--text-dim);
  }
  .composer textarea,
  .prompt-input,
  .verdict-body {
    background: var(--panel);
    border-color: var(--border);
    border-radius: 8px;
  }
  .composer textarea:focus,
  .prompt-input:focus,
  .verdict-body:focus,
  .verdict-select:focus {
    border-color: var(--link);
    box-shadow: 0 0 0 3px var(--focus-ring);
  }
  .btn,
  .retry-btn,
  .toolbar-btn,
  .cbtn,
  .resolve-btn {
    min-height: 28px;
    background: var(--panel);
    border-color: var(--border);
    border-radius: 7px;
    color: var(--text);
    box-shadow: var(--shadow-xs);
  }
  @media (hover: hover) and (pointer: fine) {
    .btn:hover:not(:disabled),
    .retry-btn:hover,
    .toolbar-btn:hover,
    .cbtn:hover:not(:disabled),
    .resolve-btn:hover:not(:disabled) {
      background: var(--surface);
      border-color: var(--border-hover);
    }
  }
  .tree-pane {
    background: var(--surface);
    border-radius: 12px;
  }
  .prompt-overlay {
    background: color-mix(in srgb, var(--text) 20%, transparent);
    backdrop-filter: blur(4px);
  }
  .prompt-box {
    background: var(--panel);
    border-radius: 14px;
    box-shadow: var(--shadow-dialog);
  }
  .copied-flash,
  .merge-flash {
    left: var(--app-rail-width, 0px);
    height: 44px;
    padding-inline: max(
      var(--app-content-gutter, 24px),
      calc((100% - var(--app-content-max-width, 1320px)) / 2)
    );
    background: var(--overlay-bg);
    border-top: 1px solid var(--border);
    backdrop-filter: blur(18px) saturate(160%);
  }
  .detail-frame.files-tab > .detail {
    max-width: none;
    --files-content-left: calc(max(160px, min(var(--tree-width), 35%)) + 18px);
  }
  .detail-frame.files-tab .pr-head,
  .detail-frame.files-tab .since-banner {
    width: calc(100% - var(--files-content-left));
    margin-left: var(--files-content-left);
  }
  .detail-frame.files-tab .tabs {
    margin-left: var(--files-content-left);
  }
  @media (max-width: 940px) {
    .detail-frame.files-tab > .detail {
      --files-content-left: 0px;
    }
    .files-layout {
      grid-template-columns: minmax(0, 1fr);
      gap: 12px;
    }
    .files-toolbar,
    .tree-pane,
    .diff-pane {
      grid-column: 1;
      grid-row: auto;
    }
    .files-toolbar {
      margin-left: 0;
    }
    .tree-pane {
      position: static;
      max-height: 220px;
    }
    .tree-resizer {
      display: none;
    }
    .diff-pane {
      padding-left: 0;
    }
  }
  @media (max-width: 940px) {
    .page {
      padding-inline: 22px;
    }
    .pr-head-top {
      grid-template-columns: minmax(0, 1fr);
    }
    .pr-metrics {
      grid-template-columns: repeat(3, minmax(0, 1fr));
      width: 100%;
    }
    /* minmax(0, …): a wide code span or table must scroll inside its own box
       instead of stretching the stacked column past the viewport */
    .cols {
      grid-template-columns: minmax(0, 1fr);
    }
    .right {
      position: static;
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }
  @media (max-width: 660px) {
    .page {
      padding-inline: 14px;
    }
    .detail {
      padding-top: 16px;
    }
    .pr-head {
      padding: 18px;
    }
    h1 {
      font-size: 24px;
    }
    .pr-head-foot {
      align-items: flex-start;
      flex-direction: column;
    }
    .pr-head-statuses {
      align-items: flex-start;
      flex-direction: column;
      margin-left: 0;
    }
    .branch-context {
      width: 100%;
    }
    .branch-source {
      flex: 1 1 auto;
    }
    .branch-name {
      max-width: none;
    }
    .branch-switch {
      flex: none;
    }
    .ci-summary {
      margin-left: 0;
    }
    .ci-summary-detail {
      display: none;
    }
    .ci-failure-head {
      display: grid;
      grid-template-columns: 22px minmax(0, 1fr);
      align-items: flex-start;
      column-gap: 9px;
      row-gap: 7px;
      padding: 9px 10px;
    }
    .ci-failure-copy {
      align-items: flex-start;
      flex-direction: column;
      grid-column: 2;
      gap: 1px;
    }
    .ci-failure-actions {
      grid-column: 2;
      width: 100%;
      margin-left: 0;
    }
    .ci-agent-button {
      flex: 1 1 0;
    }
    .ci-failure-list {
      padding: 0 10px 8px 39px;
    }
    .ci-failure-error {
      padding: 0 10px 8px 39px;
    }
    .ci-failure-row {
      align-items: flex-start;
      flex-direction: column;
      gap: 2px;
      margin: 0;
      padding: 6px 0;
    }
    .ci-failure-check {
      width: 100%;
    }
    .conflict-alert-main {
      display: grid;
      grid-template-columns: 22px minmax(0, 1fr);
      align-items: flex-start;
      column-gap: 9px;
      row-gap: 7px;
      padding: 9px 10px;
    }
    .conflict-alert-copy {
      align-items: flex-start;
      flex-direction: column;
      grid-column: 2;
      gap: 1px;
    }
    .conflict-actions {
      grid-column: 2;
      width: 100%;
      margin-left: 0;
    }
    .conflict-primary {
      flex: 1 1 0;
    }
    .conflict-file-list,
    .conflict-alert-note,
    .conflict-alert-error {
      margin-left: 0;
      padding-right: 10px;
      padding-left: 39px;
    }
    .right {
      grid-template-columns: minmax(0, 1fr);
    }
  }

  .page {
    padding: 0 32px 88px;
  }
  .detail {
    padding-top: 18px;
  }
  .pr-head {
    padding: 10px 0 22px;
    margin-bottom: 14px;
    border: 0;
    border-bottom: 1px solid var(--border-soft);
    border-radius: 0;
    background: transparent;
    box-shadow: none;
  }
  .pr-head-top {
    gap: 32px;
  }
  h1,
  .pr-title-row h1 {
    margin-bottom: 10px;
    font-size: 24px;
    font-weight: 500;
    line-height: 30px;
    letter-spacing: -0.025em;
  }
  .sub {
    font-family: var(--sans);
    font-size: 12px;
    line-height: 16px;
  }
  .branch-name {
    font-family: var(--mono);
    font-size: 11px;
    font-weight: 500;
  }
  .pr-metrics {
    display: flex;
    gap: 0;
    padding: 12px 0;
    border-radius: var(--radius-lg);
    background: var(--panel);
    box-shadow: var(--shadow-surface);
  }
  .pr-metric {
    min-width: 76px;
    padding: 2px 14px;
    border: 0;
    border-left: 1px solid var(--border-soft);
    border-radius: 0;
    background: transparent;
  }
  .pr-metric span {
    margin-bottom: 3px;
    font-size: 12px;
    line-height: 16px;
  }
  .pr-metric strong {
    font-size: 12px;
    line-height: 16px;
  }
  .pr-head-foot {
    margin-top: 14px;
    padding-top: 12px;
    border-top-color: var(--border-soft);
  }
  .ci-summary {
    gap: 8px;
    min-height: 32px;
    padding-inline: 11px;
    border: 0;
    border-radius: 999px;
    font-size: 13px;
    box-shadow: var(--shadow-xs);
  }
  .ci-summary-icon {
    width: 14px;
    height: 14px;
  }
  .ci-summary-icon svg {
    display: block;
    width: 14px;
    height: 14px;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.6;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .ci-summary-label {
    font-size: 13px;
    font-weight: 400;
    letter-spacing: 0;
  }
  .ci-summary-detail {
    margin-left: 1px;
    color: var(--text-faint);
    font-size: 12px;
    font-weight: 400;
    letter-spacing: -0.003em;
  }
  .ci-summary.fail .ci-summary-icon {
    color: color-mix(in srgb, var(--fail) 72%, var(--text-dim));
  }
  .ci-summary.fail {
    box-shadow: 0 0 0 0.5px color-mix(in srgb, var(--fail) 34%, transparent), var(--shadow-control-filled);
  }
  .ci-summary.fail .ci-summary-detail {
    color: color-mix(in srgb, var(--fail) 78%, var(--text-dim));
  }
  .tabs {
    display: inline-flex;
    width: fit-content;
    gap: 4px;
    margin: 0 0 26px;
    padding: 0;
    border: 0;
    border-radius: 0;
    background: transparent;
  }
  .tab {
    display: inline-flex;
    min-height: 32px;
    align-items: center;
    gap: 6px;
    padding: 0 12px;
    border: 0;
    border-radius: 999px;
    background: var(--panel);
    box-shadow: var(--shadow-control-outlined);
    color: var(--text);
    font-size: 14px;
    font-weight: 500;
    line-height: 20px;
    transition: background-color 140ms ease, box-shadow 140ms ease, transform 140ms var(--ease-out);
  }
  .tab.active {
    border: 0;
    background: var(--surface);
    box-shadow: var(--shadow-control-selected);
  }
  .tab:active {
    transform: scale(0.99);
  }
  .tab-count {
    display: inline-flex;
    min-width: 20px;
    height: 20px;
    align-items: center;
    justify-content: center;
    margin: 0;
    padding: 0 6px;
    border-radius: var(--radius-sm);
    box-shadow: var(--shadow-control-hairline);
    color: var(--text-dim);
    font-size: 11px;
    line-height: 1;
  }
  @media (hover: hover) and (pointer: fine) {
    .tab:hover {
      background: var(--surface);
    }
  }
  .cols {
    grid-template-columns: minmax(0, 816px) minmax(240px, 264px);
    gap: 32px;
    justify-content: center;
  }
  .right {
    gap: 0;
  }
  .card {
    margin-bottom: 24px;
    padding: 18px;
    border: 0;
    border-radius: var(--radius-lg);
    background: color-mix(in srgb, var(--panel) 88%, var(--surface));
    box-shadow: var(--shadow-surface);
  }
  .side-block {
    margin: 0 0 12px;
    padding: 14px;
    border: 0;
    border-radius: var(--radius-lg);
    background: color-mix(in srgb, var(--panel) 88%, var(--surface));
    box-shadow: var(--shadow-surface);
  }
  .side-block + .side-block {
    padding-top: 14px;
  }
  .preview-row {
    display: flex;
    gap: 8px;
  }
  .preview-launch {
    flex: 1;
    min-width: 0;
    text-decoration: none;
  }
  .preview-copy {
    align-self: stretch;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 8px;
  }
  .preview-hint {
    margin: -2px 0 0 4px;
    color: var(--text-faint);
    font-size: 12px;
  }
  .block-title,
  .side-title {
    font-size: 14px;
    font-weight: 500;
    line-height: 20px;
    letter-spacing: 0;
  }
  .event,
  .run-row,
  .diff-status {
    border-color: var(--border);
    border-radius: var(--radius-md);
    background: color-mix(in srgb, var(--panel) 88%, var(--surface));
  }
  .event:not(.activity-event),
  .run-row,
  .diff-status {
    box-shadow: var(--shadow-surface);
  }
  .event-head {
    background: color-mix(in srgb, var(--surface) 56%, transparent);
  }
  .event {
    margin-bottom: 8px;
    overflow: hidden;
    border-color: var(--border);
    border-radius: 10px;
    background: color-mix(in srgb, var(--panel) 88%, var(--surface));
  }
  .event-head {
    min-height: 40px;
    padding: 8px 12px;
    border-bottom: 0;
    background: transparent;
    font-family: var(--sans);
  }
  .event-head .author {
    font-size: 13px;
    font-weight: 600;
  }
  .event-head .when {
    font-size: 12px;
  }
  .event-body {
    padding: 0 14px 14px 38px;
  }
  .event.activity-event {
    margin-bottom: 2px;
    overflow: visible;
    border: 0;
    border-radius: 0;
    background: transparent;
  }
  .activity-event .event-head {
    min-height: 34px;
    padding: 5px 4px;
  }
  .activity-event .verdict {
    margin-left: 2px;
  }
  .event.greptile-event {
    border-color: color-mix(in srgb, var(--ready) 14%, var(--border-soft));
    background: color-mix(in srgb, var(--ready-bg) 34%, var(--panel));
  }
  .greptile-event .event-head {
    padding-bottom: 6px;
  }
  .greptile-event .event-body {
    padding-top: 0;
    padding-bottom: 16px;
  }
  .greptile-event :global(.md) {
    color: var(--text-dim);
    font-size: 13.5px;
    line-height: 1.65;
  }
  .greptile-event :global(.md h1),
  .greptile-event :global(.md h2),
  .greptile-event :global(.md h3) {
    margin: 12px 0 7px;
    padding: 0;
    border: 0;
    font-size: 14px;
    font-weight: 600;
    letter-spacing: -0.01em;
  }
  .greptile-event :global(.md h1:first-child),
  .greptile-event :global(.md h2:first-child),
  .greptile-event :global(.md h3:first-child) {
    margin-top: 0;
  }
  .greptile-event :global(.md p) {
    margin-bottom: 8px;
  }
  .greptile-event :global(.md ul),
  .greptile-event :global(.md ol) {
    margin: 7px 0 10px;
    padding-left: 19px;
  }
  .greptile-event :global(.md li) {
    margin: 2px 0;
  }
  .label {
    border-radius: var(--radius-sm);
  }
  .btn,
  .retry-btn,
  .cbtn,
  .resolve-btn,
  .merge-btn {
    min-height: 32px;
    padding-inline: 13px;
    border: 0;
    border-radius: 999px;
    background: var(--panel);
    box-shadow: var(--shadow-control-outlined);
    font-family: var(--sans);
    font-size: 14px;
    font-weight: 500;
  }
  .shortcut-action {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 7px;
  }
  .btn:disabled,
  .retry-btn:disabled,
  .cbtn:disabled,
  .resolve-btn:disabled,
  .merge-btn:disabled {
    background: var(--disabled-bg);
    box-shadow: none;
    color: var(--disabled-fg);
    opacity: 1;
  }
  .toolbar-btn {
    min-height: 28px;
    padding: 0 10px;
    border: 0;
    border-radius: 999px;
    background: transparent;
    box-shadow: none;
    color: var(--text-dim);
    font-family: var(--sans);
    font-size: 12px;
    font-weight: 500;
  }
  .merge-btn {
    background: var(--link);
    color: var(--on-brand);
    box-shadow: var(--shadow-control-filled);
  }
  .merge-btn:disabled {
    background: var(--brand-disabled);
    color: var(--on-brand);
  }
  .composer .btn {
    height: 36px;
    background: var(--link);
    box-shadow: var(--shadow-control-filled);
    color: var(--on-brand);
  }
  .composer .btn:disabled {
    background: var(--brand-disabled);
    box-shadow: none;
    color: var(--on-brand);
  }
  .close-action {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 7px;
  }
  .action-icon {
    width: 14px;
    height: 14px;
    flex: none;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.8;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .action-method {
    font-size: 12px;
    font-weight: 450;
    opacity: 0.78;
    text-transform: capitalize;
  }
  .btn.fail,
  .merge-btn.fail {
    border: 0;
    background: var(--panel);
    box-shadow: var(--shadow-control-outlined);
    color: var(--fail);
  }
  .merge-btn.update-action {
    background: var(--panel);
    box-shadow: var(--shadow-control-outlined);
    color: var(--text);
  }
  .merge-btn.update-action:disabled {
    background: var(--disabled-bg);
    box-shadow: none;
    color: var(--disabled-fg);
  }
  .merge-btn.blocked {
    border: 0;
    background: var(--fail-bg);
    box-shadow: none;
    color: var(--fail);
  }
  .link {
    min-height: 28px;
    padding: 0 10px;
    border: 0;
    border-radius: 999px;
    background: transparent;
    color: var(--text);
    font-family: var(--sans);
    font-size: 12px;
    font-weight: 500;
  }
  .link.danger {
    color: var(--fail);
  }
  @media (hover: hover) and (pointer: fine) {
    .btn:hover:not(:disabled),
    .retry-btn:hover:not(:disabled),
    .cbtn:hover:not(:disabled),
    .resolve-btn:hover:not(:disabled) {
      background: var(--surface);
      border-color: transparent;
    }
    .merge-btn:hover:not(:disabled) {
      background: var(--brand-hover);
      filter: none;
    }
    .composer .btn:hover:not(:disabled) {
      background: var(--brand-hover);
    }
    .btn.fail:hover:not(:disabled),
    .merge-btn.fail:hover:not(:disabled) {
      background: color-mix(in srgb, var(--fail-bg) 38%, var(--panel));
    }
    .merge-btn.update-action:hover:not(:disabled) {
      background: var(--surface);
    }
    .merge-btn.blocked:hover:not(:disabled) {
      background: color-mix(in srgb, var(--fail-bg) 72%, var(--fail) 12%);
    }
    .toolbar-btn:hover,
    .link:hover:not(:disabled) {
      background: var(--ghost-hover);
      border-color: transparent;
      color: var(--text);
    }
    .link.danger:hover:not(:disabled) {
      background: var(--fail-bg);
      color: var(--fail);
    }
  }
  .btn:active:not(:disabled),
  .retry-btn:active:not(:disabled),
  .cbtn:active:not(:disabled),
  .resolve-btn:active:not(:disabled),
  .merge-btn:active:not(:disabled) {
    transform: scale(0.99);
  }
  .ci-agent-button,
  .conflict-primary {
    min-height: 28px;
    padding: 0 10px;
    border: 0;
    border-radius: 999px;
    font-family: var(--sans);
    font-size: 12px;
    font-weight: 500;
  }
  .ci-agent-button {
    background: var(--fail);
    box-shadow: var(--shadow-control-filled);
    color: var(--on-brand);
  }
  .conflict-primary {
    background: var(--native-accent);
    box-shadow: var(--shadow-control-filled);
    color: var(--on-brand);
  }
  @media (hover: hover) and (pointer: fine) {
    .ci-agent-button:hover:not(:disabled) {
      background: color-mix(in srgb, var(--fail) 88%, black);
    }
    .conflict-primary:hover:not(:disabled) {
      background: var(--brand-hover);
    }
  }
  .verdict-body,
  .composer textarea,
  .prompt-input {
    border-color: transparent;
    border-radius: var(--radius-sm);
    background: var(--surface);
    font-family: var(--sans);
    font-size: 14px;
  }
  .verdict-body-wrap {
    position: relative;
    margin-bottom: 8px;
  }
  .verdict-body {
    width: 100%;
    resize: vertical;
    color: var(--text);
    height: 58px;
    min-height: 58px;
    margin: 0;
    padding: 8px 42px 8px 12px;
    border: 0;
    border-radius: var(--radius-md);
    background: var(--panel);
    box-shadow: var(--shadow-control-outlined);
  }
  .verdict-body::-webkit-resizer {
    opacity: 0;
  }
  .verdict-key {
    position: absolute;
    top: 10px;
    right: 10px;
    display: inline-flex;
    pointer-events: none;
  }
  .review-count {
    min-width: 18px;
    margin-left: 6px;
    padding: 1px 6px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--link) 14%, transparent);
    color: var(--link);
    font-size: 11px;
    text-align: center;
  }
  .pending-review-notice {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 6px;
    margin-bottom: 10px;
    color: var(--text-dim);
    font-size: 12px;
    line-height: 1.4;
  }
  .pending-review-notice.stale {
    padding: 8px;
    border: 1px solid color-mix(in srgb, var(--warn) 45%, var(--border));
    border-radius: var(--radius-sm);
    color: var(--text);
  }
  .pending-review-notice.error {
    color: var(--fail);
  }
  .danger-link {
    color: var(--fail);
  }
  .pending-comment-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin-bottom: 10px;
  }
  .pending-comment-location {
    margin-top: 4px;
    color: var(--text-faint);
    font-size: 11px;
    overflow-wrap: anywhere;
  }
  .review-menu {
    min-width: 180px;
  }
  .detail-frame.files-tab > .detail {
    --files-content-left: 0px;
  }
  .detail-frame.files-tab .pr-head,
  .detail-frame.files-tab .since-banner,
  .detail-frame.files-tab .tabs {
    width: 100%;
    margin-left: 0;
  }
  .files-layout {
    grid-template-columns: min(var(--tree-width), 60%) 6px minmax(0, 1fr);
  }
  .files-toolbar {
    grid-column: 1 / -1;
    min-height: 41px;
    margin: 0 0 18px;
    padding: 0 0 12px;
    border-bottom: 1px solid var(--border-soft);
  }
  .toolbar-left {
    gap: 10px;
  }
  .toolbar-label {
    color: var(--text-dim);
    font-size: 12px;
    font-weight: 500;
    line-height: 16px;
  }
  .tree-pane {
    padding: 0 18px 0 0;
    border: 0;
    border-radius: 0;
    background: transparent;
    box-shadow: none;
  }
  .file-nav-head {
    display: flex;
    min-height: 32px;
    align-items: center;
    justify-content: space-between;
    padding: 0 8px 8px;
    color: var(--text);
    font-family: var(--sans);
    font-size: 14px;
    font-weight: 500;
    line-height: 20px;
  }
  .file-nav-head .fcount {
    display: inline-flex;
    min-width: 20px;
    height: 20px;
    align-items: center;
    justify-content: center;
    padding: 0 6px;
    border-radius: 6px;
    background: color-mix(in srgb, var(--surface-hover) 50%, transparent);
    color: var(--text-dim);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
    line-height: 1;
  }
  .tree-resizer {
    position: relative;
    background: linear-gradient(to right, transparent 2px, var(--border-soft) 2px, var(--border-soft) 3px, transparent 3px);
  }
  .diff-pane {
    padding-left: 20px;
  }
  .detail-frame.files-tab .pr-head,
  .detail-frame.files-tab .since-banner,
  .detail-frame.files-tab .tabs {
    width: calc(100% - var(--files-content-left));
  }
  @media (max-width: 940px) {
    .files-layout {
      grid-template-columns: minmax(0, 1fr);
    }
    .files-toolbar,
    .tree-pane,
    .diff-pane {
      grid-column: 1;
    }
    .tree-pane {
      max-height: 240px;
      padding: 0 0 18px;
      border-bottom: 1px solid var(--border-soft);
    }
    .diff-pane {
      padding-left: 0;
    }
    .cols {
      grid-template-columns: minmax(0, 1fr);
    }
    .pr-metrics {
      width: 100%;
    }
    .right {
      position: static;
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 24px 32px;
    }
  }
  @media (max-width: 660px) {
    .page {
      padding-inline: 14px;
    }
    .pr-head {
      padding: 8px 0 18px;
    }
    .pr-metric {
      padding-inline: 10px;
    }
    .right {
      grid-template-columns: minmax(0, 1fr);
    }
  }
  /* Phone: bigger tap targets, and shortcut chips drop out because there is no
     keyboard to press. */
  @media (max-width: 700px), (pointer: coarse) and (max-height: 500px) {
    .tab {
      min-height: 44px;
    }
    .toolbar-btn,
    .btn,
    .retry-btn,
    .merge-btn,
    .ci-copy-button,
    .ci-agent-button,
    .conflict-copy-button,
    .conflict-primary {
      min-height: 44px;
    }
    .tab :global(.kbd),
    .toolbar-btn :global(.kbd) {
      display: none;
    }
    .tree-pane {
      max-height: 220px;
    }
    .detail-frame.files-tab .diff-pane {
      width: auto;
      max-width: none;
      margin-inline: -14px;
    }
    .detail-frame.files-tab .diff-pane :global(.file),
    .detail-frame.files-tab .diff-pane :global(.file-head-row),
    .detail-frame.files-tab .diff-pane :global(.file-head) {
      border-radius: 0;
    }
  }

  .file-context-menu {
    position: fixed;
    z-index: 100;
    min-width: 174px;
    padding: 4px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--panel-raised);
    box-shadow: var(--shadow-sm);
  }
  .file-context-menu button {
    display: block;
    width: 100%;
    padding: 7px 9px;
    border: 0;
    border-radius: 5px;
    background: transparent;
    color: var(--text);
    font: 12px var(--sans);
    text-align: left;
    cursor: pointer;
  }
  .file-context-menu button:hover:not(:disabled), .file-context-menu button:focus-visible {
    outline: none;
    background: var(--hunk-hover);
  }
  .file-context-menu button:disabled {
    color: var(--text-dim);
    cursor: default;
  }
  .stack-layer {
    display: flex;
    gap: 8px;
    align-items: baseline;
    padding: 5px 6px;
    margin-inline: -6px;
    border-radius: var(--radius-md);
    color: inherit;
    font-size: 13px;
    text-decoration: none;
  }
  .stack-layer span:first-child { min-width: 62px; }
  .stack-layer strong { font-weight: 600; padding: 0 3px; }
  .stack-layer span:last-child { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
  .stack-layer[aria-current], .stack-layer:hover { background: var(--surface); }
  .stack-layer[aria-current] { font-weight: 600; }
  .stack-refresh { margin-left: auto; border: 0; background: none; font: inherit; cursor: pointer; }
  .stack-refresh:hover { text-decoration: underline; }
  .actions .merge-btn[data-event="merge-stack"] { background: light-dark(#1f883d, #238636); }
  .actions .merge-btn[data-event="merge-stack"]:disabled { background: color-mix(in srgb, light-dark(#1f883d, #238636) 38%, var(--bg)); cursor: default; }
  .stack-layer span:first-child, .stack-note, .stack-refresh { color: var(--muted); font-size: 12px; }
  .stack-note { overflow-wrap: anywhere; }
</style>
