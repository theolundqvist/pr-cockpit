<script>
  import { flushSync, tick, untrack } from "svelte";
  import { KeyedMap, KeyedSet } from "./keyedState.svelte.js";
  import Thread from "./Thread.svelte";
  import MutationBadge from "./MutationBadge.svelte";
  import PendingReviewComment from "./PendingReviewComment.svelte";
  import { langForPath } from "./highlight.js";
  import { cachedBlockTokens, tokenizeBlock } from "./offThreadHighlight.js";
  import { renderMarkdown } from "./markdown.js";
  import { presentMutationError } from "./mutationError.js";
  import { theme } from "./theme.svelte.js";
  import { buildGapPage, buildWholeFile, fileUsesSplitLayout, hunkOldOffset, revertChange, revertFile, splitDiffRows } from "./diff.js";
  import { fetchFileContents } from "./api.js";
  import { normalizeFileEndings } from "./fileEndings.js";
  import { whenIdle } from "./preload.js";
  import { shouldToggleHoveredViewed } from "./dom.js";
  import { columnWithin, createDefinitionHover, tokenAtPoint } from "./wordAtPoint.js";
  import Chevron from "./Chevron.svelte";
  import Kbd from "./Kbd.svelte";
  import { registerFindSource } from "./FindBar.svelte";
  import GithubSetupModal from "./GithubSetupModal.svelte";

  let {
    files,
    diffIdentity = "",
    onWarmFile = null,
    onReleaseFile = null,
    onReadFile = null,
    anchored,
    threadProps,
    collapsed,
    onToggleFile,
    viewed = new Set(),
    onToggleViewed = null,
    onHoverFile = null,
    repo,
    headSha,
    pendingInline,
    onInlineComment,
    onRetryMutation,
    onDiscardMutation,
    pendingReview = null,
    pendingReviewMutations = [],
    pendingReviewsEnabled = false,
    pendingReviewStale = false,
    onStageInlineComment = null,
    onEditPendingComment = null,
    onDeletePendingComment = null,
    commentable = true,
    editable = false,
    onCommitFileEdit = null,
    onGenerateCommitMessage = null,
    onFinishExternalEdit = null,
    base = null,
    onOpenHistory = null,
    onLookupDefinition = null,
    historyShortcutPath = null,
    layout = "split",
  } = $props();

  const compactQuery = "(max-width: 700px), (pointer: coarse) and (max-height: 500px)";
  let compactLayout = $state(typeof window !== "undefined" && window.matchMedia(compactQuery).matches);
  $effect(() => {
    if (typeof window === "undefined") return;
    const query = window.matchMedia(compactQuery);
    const update = () => (compactLayout = query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  });

  const definitionHover = createDefinitionHover(() => onLookupDefinition);
  $effect(() => () => definitionHover.destroy());

  let openKey = $state(null);
  let openCtx = $state(null);
  let draft = $state("");
  let submitting = $state(false);
  let submitError = $state("");
  let copiedPath = $state(null);
  let copiedTimer;
  let fileEditor = $state(null);
  let fileEditRequest;
  // revertChange finds the selected row by identity within the hunk.
  let editMenu = $state.raw(null);
  let editMenuRequest = 0;
  let githubSetup = $state(null);
  let editMenuNode;
  let commentDrag = $state(null);
  let fileEditSpan = $derived.by(() => {
    if (!fileEditor || fileEditor.phase === "loading" || fileEditor.phase === "error") return null;
    return changedLineSpan(fileEditor.original, fileEditor.content);
  });

  $effect(() => {
    if (!editMenu) return;
    const dismiss = () => (editMenu = null);
    const dismissOutside = (event) => {
      if (!editMenuNode?.contains(event.target)) dismiss();
    };
    const dismissKey = (event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      dismiss();
    };
    window.addEventListener("pointerdown", dismissOutside, true);
    window.addEventListener("scroll", dismiss, true);
    window.addEventListener("resize", dismiss);
    window.addEventListener("keydown", dismissKey);
    return () => {
      window.removeEventListener("pointerdown", dismissOutside, true);
      window.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("keydown", dismissKey);
    };
  });

  function copyPath(e, path) {
    e.stopPropagation();
    navigator.clipboard.writeText(path).then(() => {
      copiedPath = path;
      clearTimeout(copiedTimer);
      copiedTimer = setTimeout(() => (copiedPath = null), 1200);
    }, () => {});
  }

  // 1-based head-file line + 0-based column of a clicked token; null for
  // deleted rows (no head position) so lookup falls back to symbol-only.
  function linePosition(lineEl, token) {
    const newNum = Number(lineEl.dataset.newLine);
    const code = lineEl.querySelector(".code");
    if (!code || !Number.isInteger(newNum) || newNum <= 0) return null;
    const character = columnWithin(code, token);
    return character == null ? null : { line: newNum, character };
  }

  function onCodeMouseDown(e, file) {
    if (!onLookupDefinition || e.button !== 0 || !(e.ctrlKey || e.metaKey)) return;
    const token = tokenAtPoint(e.clientX, e.clientY);
    if (!token) return;
    const lineEl = token.node.parentElement?.closest(".line");
    if (!lineEl) return;
    e.preventDefault();
    onLookupDefinition(token.word, file.path, linePosition(lineEl, token));
  }

  function renderedFileBody(section) {
    return section.querySelector(".file-diff-content > .hunks, .file-diff-content > .binary, .file-diff-content > div");
  }

  function scrollParent(el) {
    // An IntersectionObserver root outside a fixed overlay's containing block never intersects it.
    for (let node = el.parentElement; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.overflowY === "auto" || style.overflowY === "scroll") return node;
      if (style.position === "fixed") return node;
    }
    return null;
  }

  let hoveredFilePath = null;
  let hoveredFileSection = null;

  function hoverFile(path, section = null) {
    hoveredFilePath = path;
    hoveredFileSection = section;
    onHoverFile?.(path);
  }

  // collapsing a file removes document height above the reader; hold its sticky header where it sat so the next files stay in place
  async function keepingHeaderPlace(head, file, run) {
    const scroller = collapsed.has(file.path) ? null : head && scrollParent(head);
    const target = scroller ? head.getBoundingClientRect().top : 0;
    run();
    if (!scroller) return;
    await tick();
    // estimated placeholder heights (content-visibility) settle over the next frames; re-align until they stop moving
    let frames = 8;
    const settle = () => {
      const delta = head.getBoundingClientRect().top - target;
      if (delta) scroller.scrollTop += delta / generalLayoutScale;
      if (--frames > 0) requestAnimationFrame(settle);
    };
    settle();
  }

  function onViewedKey(event) {
    if (!onToggleViewed || !shouldToggleHoveredViewed(event, "files", hoveredFilePath)) return;
    const file = files.find((candidate) => candidate.path === hoveredFilePath);
    const head = hoveredFileSection?.querySelector(".file-head-row");
    if (!file || !head) return;
    void keepingHeaderPlace(head, file, () => onToggleViewed(file));
    event.preventDefault();
  }

  $effect(() => {
    window.addEventListener("keydown", onViewedKey);
    return () => window.removeEventListener("keydown", onViewedKey);
  });

  function editPlacement(section, lineEl, column = 0) {
    const line = Number(lineEl?.dataset.newLine);
    if (!Number.isInteger(line) || line <= 0) return null;
    const body = renderedFileBody(section);
    const lineRect = lineEl.getBoundingClientRect();
    const bodyRect = body?.getBoundingClientRect();
    const bodyHeight = Math.max(bodyRect?.height ?? 0, LINE_H * diffLayoutScale);
    return {
      line,
      column,
      rowOffset: Math.max(0, lineRect.top - (bodyRect?.top ?? lineRect.top)),
      bodyHeight,
    };
  }

  function fallbackEditPlacement(section) {
    const bodyHeight = Math.max(renderedFileBody(section)?.getBoundingClientRect().height ?? 0, LINE_H * diffLayoutScale);
    return { line: 1, column: 0, rowOffset: 0, bodyHeight };
  }

  function toolbarEditPlacement(button) {
    const section = button.closest(".file");
    const rows = [...section.querySelectorAll(".file-diff-content .line[data-new-line]")].filter(
      (row) => Number(row.dataset.newLine) > 0,
    );
    const headerBottom = section.querySelector(".file-head-row")?.getBoundingClientRect().bottom ?? 0;
    const viewportTop = Math.max(0, headerBottom);
    const row =
      rows.find((candidate) => {
        const rect = candidate.getBoundingClientRect();
        return rect.bottom > viewportTop && rect.top < window.innerHeight;
      }) ?? rows[0];
    return row ? editPlacement(section, row) : fallbackEditPlacement(section);
  }

  function caretAtPoint(x, y) {
    const range = document.caretRangeFromPoint?.(x, y);
    if (range) return { node: range.startContainer, offset: range.startOffset };
    const position = document.caretPositionFromPoint?.(x, y);
    return position ? { node: position.offsetNode, offset: position.offset } : null;
  }

  function columnAtPoint(code, x, y) {
    const caret = caretAtPoint(x, y);
    if (caret && code.contains(caret.node)) {
      const range = document.createRange();
      range.setStart(code, 0);
      range.setEnd(caret.node, caret.offset);
      return range.toString().length;
    }
    const text = code.textContent ?? "";
    if (!text) return 0;
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    context.font = getComputedStyle(code).font;
    const characterWidth = context.measureText("M").width || 1;
    return Math.max(0, Math.min(text.length, Math.round((x - code.getBoundingClientRect().left) / characterWidth)));
  }
  function selectionEndpoint(section, node, offset) {
    const element = node.nodeType === 1 ? node : node.parentElement;
    const code = element?.closest(".code");
    const lineEl = code?.closest(".line");
    const line = Number(lineEl?.dataset.newLine);
    if (!code || lineEl?.closest(".file") !== section || !Number.isInteger(line) || line <= 0) return null;
    const range = document.createRange();
    range.setStart(code, 0);
    range.setEnd(node, offset);
    return { line, column: range.toString().length };
  }

  function selectedEditRange(section, event) {
    const selection = document.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount !== 1 || !event.target.closest(".code")) return null;
    const range = selection.getRangeAt(0);
    const start = selectionEndpoint(section, range.startContainer, range.startOffset);
    const end = selectionEndpoint(section, range.endContainer, range.endOffset);
    const caret = caretAtPoint(event.clientX, event.clientY);
    if (!start || !end || !caret || !range.isPointInRange(caret.node, caret.offset)) return null;
    return start.line < end.line || (start.line === end.line && start.column <= end.column)
      ? { from: start, to: end }
      : { from: end, to: start };
  }

  async function positionEditMenu(request, clientX, clientY) {
    await tick();
    if (editMenuRequest !== request || !editMenu || !editMenuNode) return;
    const rect = editMenuNode.getBoundingClientRect();
    const app = editMenuNode.closest("#app");
    const scale = Number.parseFloat(getComputedStyle(app).zoom);
    const viewportX = Math.max(8, Math.min(clientX, Math.max(8, window.innerWidth - rect.width - 8)));
    const viewportY = Math.max(8, Math.min(clientY, Math.max(8, window.innerHeight - rect.height - 8)));
    // Fixed descendants of a zoomed #app use pre-zoom coordinates while pointer and menu rects use viewport coordinates.
    editMenu = { ...editMenu, x: (viewportX - rect.left) / scale, y: (viewportY - rect.top) / scale };
  }

  function changedRowAt(hunk, lineEl) {
    if (!hunk || !lineEl) return null;
    const oldLine = Number(lineEl.dataset.oldLine);
    const newLine = Number(lineEl.dataset.newLine);
    const row = hunk.rows.find((candidate) =>
      (Number.isInteger(oldLine) ? candidate.oldNum === oldLine : candidate.oldNum === null) &&
      (Number.isInteger(newLine) ? candidate.newNum === newLine : candidate.newNum === null)
    );
    return row && (row.type !== "context" || row.wsOnly) ? row : null;
  }

  function onEditContextMenu(event, file) {
    if (!editable || file.isBinary || file.isDeleted || fileEditor) return;
    const hunkNode = event.target.closest("[data-hunk-index]");
    const hunkIndex = Number(hunkNode?.dataset.hunkIndex);
    const hunk = !file.isNew && Number.isInteger(hunkIndex) ? file.hunks[hunkIndex] : null;
    const lineEl = event.target.closest(".line");
    const changeRow = changedRowAt(hunk, lineEl);
    const canRevertFile = !file.isNew && file.hunks.length > 0;
    const line = Number(lineEl?.dataset.newLine);
    const section = event.currentTarget.closest(".file");
    let placement = null;
    if (lineEl && Number.isInteger(line) && line > 0) {
      const code = lineEl.querySelector(".code");
      const column = code && event.clientX >= code.getBoundingClientRect().left ? columnAtPoint(code, event.clientX, event.clientY) : 0;
      placement = editPlacement(section, lineEl, column);
    }
    if (!placement && !hunk && !canRevertFile) return;
    const selection = placement ? selectedEditRange(section, event) : null;
    const menu = {
      file,
      hunk,
      changeRow,
      canRevertFile,
      canEdit: !!placement,
      placement: placement
        ? selection
          ? { ...placement, selection }
          : placement
        : fallbackEditPlacement(section),
      x: 0,
      y: 0,
    };
    event.preventDefault();
    editMenu = menu;
    positionEditMenu(++editMenuRequest, event.clientX, event.clientY);
  }

  function startContextEdit() {
    if (!editMenu?.canEdit) return;
    const { file, placement } = editMenu;
    editMenu = null;
    startFileEdit(file, placement);
  }

  function startContextRevertChange() {
    if (!editMenu?.hunk || !editMenu.changeRow) return;
    const { file, hunk, changeRow, placement } = editMenu;
    editMenu = null;
    startFileEdit(file, placement, {
      apply: (content) => revertChange(content, hunk, changeRow),
      message: `Revert change in ${file.path.split("/").pop()}`,
    });
  }

  function startContextRevertFile() {
    if (!editMenu?.canRevertFile) return;
    const { file, placement } = editMenu;
    editMenu = null;
    startFileEdit(file, placement, {
      apply: (content) => revertFile(content, file),
      message: `Revert file ${file.path.split("/").pop()}`,
    });
  }

  let pendingByLine = $derived.by(() => {
    const map = new Map();
    for (const m of pendingInline) {
      const key = `${m.payload.path}:${m.payload.side}:${m.payload.line}`;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(m);
    }
    return map;
  });

  let pendingReviewByLine = $derived.by(() => {
    const map = new Map();
    if (pendingReview?.headSha !== headSha) return map;
    for (const comment of pendingReview.comments ?? []) {
      const key = `${comment.path}:${comment.side}:${comment.line}`;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(comment);
    }
    return map;
  });

  let stagedByLine = $derived.by(() => {
    const map = new Map();
    for (const mutation of pendingReviewMutations.filter(
      (item) => item.kind === "pending-inline-comment" && item.payload.headSha === headSha,
    )) {
      const key = `${mutation.payload.path}:${mutation.payload.side}:${mutation.payload.line}`;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(mutation);
    }
    return map;
  });

  function commentMutations(commentId) {
    return pendingReviewMutations
      .filter((mutation) => mutation.payload.commentId === commentId)
      .map((mutation) => ({
        ...mutation,
        onRetry: () => onRetryMutation(mutation.id),
        onDiscard: () => onDiscardMutation(mutation.id),
      }));
  }

  function rowTarget(row) {
    if (row.type === "del") return { side: "LEFT", line: row.oldNum };
    return { side: "RIGHT", line: row.newNum };
  }

  function commentRange() {
    const context = commentDrag
      ? { path: commentDrag.file.path, side: commentDrag.anchor.side, line: commentDrag.current.line, startLine: commentDrag.anchor.line }
      : openCtx;
    if (!context) return null;
    return {
      path: context.path,
      side: context.side,
      start: Math.min(context.startLine ?? context.line, context.line),
      end: Math.max(context.startLine ?? context.line, context.line),
    };
  }

  function isCommentSelected(file, row) {
    const range = commentRange();
    if (!range) return false;
    const target = rowTarget(row);
    return file.path === range.path && target.side === range.side && target.line >= range.start && target.line <= range.end;
  }

  function isCommentEndpoint(file, target) {
    return commentDrag?.file.path === file.path && commentDrag.current.side === target.side && commentDrag.current.line === target.line;
  }

  function commentTargetAt(x, y) {
    const line = document.elementFromPoint(x, y)?.closest(".line");
    const button = line?.querySelector(".add-comment:not(:disabled)");
    if (!button) return null;
    return {
      path: button.dataset.commentPath,
      side: button.dataset.commentSide,
      line: Number(button.dataset.commentLine),
      hunk: button.dataset.commentHunk,
    };
  }

  function startCommentDrag(event, file, target) {
    if (!commentable || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const hunk = event.currentTarget.dataset.commentHunk;
    commentDrag = { file, anchor: target, current: target };

    const move = (pointerEvent) => {
      if (pointerEvent.pointerId !== event.pointerId) return;
      const next = commentTargetAt(pointerEvent.clientX, pointerEvent.clientY);
      if (!next || next.path !== file.path || next.side !== target.side || next.hunk !== hunk || !Number.isInteger(next.line)) return;
      commentDrag = { file, anchor: target, current: next };
    };
    const finish = (pointerEvent) => {
      if (pointerEvent.pointerId !== event.pointerId) return;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      const selection = commentDrag;
      commentDrag = null;
      if (!selection) return;
      const startLine = Math.min(selection.anchor.line, selection.current.line);
      const line = Math.max(selection.anchor.line, selection.current.line);
      openComposer(
        file,
        { side: target.side, line },
        startLine === line ? null : { side: target.side, line: startLine },
      );
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
  }

  function openComposer(file, target, start = null) {
    openKey = `${file.path}:${target.side}:${target.line}`;
    openCtx = {
      path: file.path,
      side: target.side,
      line: target.line,
      ...(start ? { startLine: start.line, startSide: start.side } : {}),
    };
    submitError = "";
    draft = "";
  }

  function cancelInline() {
    openKey = null;
    openCtx = null;
    draft = "";
    submitError = "";
  }

  async function submitInline(staged = pendingReviewsEnabled) {
    if (!draft.trim() || submitting || (staged && pendingReviewStale)) return;
    submitting = true;
    submitError = "";
    try {
      const submit = staged ? onStageInlineComment : onInlineComment;
      await submit({ ...openCtx, body: draft });
      cancelInline();
    } catch (error) {
      submitError = presentMutationError(staged ? "stage review comment" : "comment", error).message;
    } finally {
      submitting = false;
    }
  }

  function composerKey(e) {
    if (e.key === "Escape") {
      e.stopPropagation();
      e.preventDefault();
      cancelInline();
    } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      submitInline();
    }
  }

  function focusOnMount(node) {
    node.focus();
  }

  $effect(() => {
    if (!commentable && openKey) cancelInline();
  });

  const rowTokens = new KeyedMap();
  const splitRowsCache = new WeakMap();
  function pairedRows(rows) {
    let pairs = splitRowsCache.get(rows);
    if (!pairs) {
      pairs = splitDiffRows(rows);
      splitRowsCache.set(rows, pairs);
    }
    return pairs;
  }
  const VIRTUAL_ROW_THRESHOLD = 150;
  const ROW_CHUNK_SIZE = 50;
  const FILE_MARGIN = 1.5;
  const ROW_MARGIN = 1.5;
  const rowChunksCache = new WeakMap();
  function rowChunks(rows) {
    let chunks = rowChunksCache.get(rows);
    if (!chunks) {
      chunks = [];
      for (let start = 0; start < rows.length; start += ROW_CHUNK_SIZE) {
        chunks.push({ rows: rows.slice(start, start + ROW_CHUNK_SIZE) });
      }
      rowChunksCache.set(rows, chunks);
    }
    return chunks;
  }
  // A long hunk, or every hunk of a long file, mounts chunk by chunk as it nears the viewport.
  function displayedChunks(file, displayed, split) {
    return displayed.length > ROW_CHUNK_SIZE || displayedRowCount(file, split) > VIRTUAL_ROW_THRESHOLD ? rowChunks(displayed) : null;
  }
  function displayedRowCount(file, split) {
    let rows = 0;
    for (const hunk of file.hunks) rows += split ? (hunk.splitRowCount ?? pairedRows(hunk.rows).length) : (hunk.rowCount ?? hunk.rows.length);
    return rows;
  }

  const hotRowChunks = new KeyedSet();
  let measuredRowChunks = new WeakMap();
  const observedRowChunks = new Map();
  const measuredFiles = new KeyedMap();
  const hydratedFiles = new KeyedMap();
  let filesIdentity = null;
  let rowObserver;
  let rowResizeObserver;

  function rowChunkHeight(chunk) {
    return measuredRowChunks.get(chunk) ?? chunk.rows.length * LINE_H * diffLayoutScale;
  }
  function visibleHighlightRows(file, rows, split, hotChunks) {
    const displayed = split ? pairedRows(rows) : rows;
    const chunks = displayedChunks(file, displayed, split);
    if (!chunks) return rows;
    const selected = new Set();
    for (const chunk of chunks) {
      if (!hotChunks.has(chunk)) continue;
      if (split) {
        for (const pair of chunk.rows) {
          if (pair.left) selected.add(pair.left);
          if (pair.right) selected.add(pair.right);
        }
      } else {
        for (const row of chunk.rows) selected.add(row);
      }
    }
    return selected;
  }
  // Each side reads as file text, so grammar state carries across its lines: context and
  // additions form the new file, context and deletions the old one, which colours only deletions.
  const highlightSidesCache = new WeakMap();
  function highlightSides(rows) {
    let sides = highlightSidesCache.get(rows);
    if (!sides) {
      sides = [{ rows: rows.filter((row) => row.type !== "del"), deletionsOnly: false }];
      if (rows.some((row) => row.type === "del")) sides.push({ rows: rows.filter((row) => row.type !== "add"), deletionsOnly: true });
      highlightSidesCache.set(rows, sides);
    }
    return sides;
  }
  function highlightText(row) {
    return row.text.length > MAX_HIGHLIGHT_LINE ? "" : row.text;
  }
  function usesSplitLayout(file) {
    return !compactLayout && fileUsesSplitLayout(file, layout);
  }
  let wholeFile = $state(new Map());
  let gapRows = $state(new Map());
  let gapFiles = $state(new Map());

  const HEAD_H = 37;
  const FILE_MESSAGE_H = 45;
  const LINE_H = 20;
  const HUNK_HEAD_TEXT_H = 20;
  const HUNK_HEAD_PADDING_H = 6;
  const HUNK_HEAD_BORDER_H = 2;
  const MAX_HIGHLIGHT_LINE = 1000;
  const GAP_PAGE_LINES = 70;
  const HIGHLIGHT_BATCH_ROWS = 100;
  let diffLayoutScale = $derived(theme.diffScale / theme.generalScale);
  let generalLayoutScale = $derived(theme.generalScale / 100);
  $effect(() => {
    diffLayoutScale;
    measuredFiles.clear();
    measuredRowChunks = new WeakMap();
  });

  function estimateHeight(file, isCollapsed, whole = null) {
    if (isCollapsed) return HEAD_H;
    if (file.isUnchangedRename) return HEAD_H + FILE_MESSAGE_H;
    if (file.isBinary) return HEAD_H;
    const split = usesSplitLayout(file);
    if (whole?.status === "ready") {
      return HEAD_H + (split ? pairedRows(whole.rows).length : whole.rows.length) * LINE_H * diffLayoutScale;
    }
    const rows = displayedRowCount(file, split);
    return (
      HEAD_H +
      rows * LINE_H * diffLayoutScale +
      file.hunks.length * (HUNK_HEAD_TEXT_H * diffLayoutScale + HUNK_HEAD_PADDING_H + HUNK_HEAD_BORDER_H / generalLayoutScale)
    );
  }
  function fileHeight(file, isCollapsed, whole = null) {
    if (isCollapsed) return HEAD_H;
    return measuredFiles.get(file.path) ?? estimateHeight(file, false, whole);
  }

  // Sections mount in idle batches after the first screen: files[0, head) grows from the top and
  // files[from, to) is a window around a far jump until the two meet. Spacers hold the height of
  // the rest. Anything that looks a section up by id reveals it first.
  const FILE_GAP = 24;
  const FIRST_FILE_BATCH = 60;
  const FILE_BATCH = 200;
  const NEAR_FILES = 100;
  let mounted = $derived({ head: Math.min(files.length, FIRST_FILE_BATCH), from: 0, to: 0 });
  let fileIndexes = $derived(new Map(files.map((file, index) => [file.path, index])));
  let renderedFiles = $derived.by(() => {
    const { head, from, to } = mounted;
    if (to > from) return files.slice(0, head).concat(files.slice(from, to));
    return head < files.length ? files.slice(0, head) : files;
  });
  let gapFile = $derived(mounted.to > mounted.from ? files[mounted.from] : null);
  let gapHeight = $derived(mounted.to > mounted.from ? spacerHeight(mounted.head, mounted.from) : 0);
  let tailStart = $derived(mounted.to > mounted.from ? mounted.to : mounted.head);
  let tailHeight = $derived(spacerHeight(tailStart, files.length));

  $effect(() => {
    const { head } = mounted;
    if (head >= files.length) return;
    return whenIdle(() => remount(headThrough(head + FILE_BATCH)));
  });

  $effect(() => {
    mounted;
    untrack(revealScrolledFiles);
  });

  function sectionHeight(file) {
    if (collapsed.has(file.path)) return HEAD_H + FILE_GAP;
    return (untrack(() => measuredFiles.get(file.path)) ?? estimateHeight(file, false, wholeFile.get(file.path))) + FILE_GAP;
  }

  function spacerHeight(from, to) {
    let height = 0;
    for (let index = from; index < to; index++) height += sectionHeight(files[index]);
    return height;
  }

  function mountedRanges() {
    const { head, from, to } = mounted;
    return to > from ? [[0, head], [from, to]] : [[0, head]];
  }

  function headThrough(end) {
    const { head, from, to } = mounted;
    if (end <= head) return null;
    if (to > from && end >= from) return { head: Math.max(end, to), from: 0, to: 0 };
    return { head: Math.min(end, files.length), from, to };
  }

  function windowAround(index) {
    const viewport = observerRoot?.clientHeight ?? innerHeight;
    let lo = index;
    for (let above = 0; lo > 0 && above < viewport; ) above += sectionHeight(files[--lo]);
    let hi = index + 1;
    for (let below = sectionHeight(files[index]); hi < files.length && below < 2 * viewport; ) below += sectionHeight(files[hi++]);
    const { head, from, to } = mounted;
    if (lo <= head + NEAR_FILES) return headThrough(hi);
    if (to > from && lo <= to + NEAR_FILES && hi >= from - NEAR_FILES) {
      return lo < from || hi > to ? { head, from: Math.min(from, lo), to: Math.max(to, hi) } : null;
    }
    return lo !== from || hi !== to ? { head, from: lo, to: hi } : null;
  }

  // The sticky file tree beside the diff wins native scroll anchoring, so sections mounting above
  // the reader, and rendering over their estimated heights in the frames after, would move the
  // page; the first visible section keeps its place instead, re-picked whenever the reader scrolls.
  const HOLD_FRAMES = 20;
  let heldSection = null;
  let heldFrames = 0;

  function remount(next) {
    if (!next) return;
    holdVisibleSection();
    mounted = next;
    void tick().then(keepHeldSection);
  }

  function anchorOf(node) {
    return node && { node, top: node.getBoundingClientRect().top / generalLayoutScale + observerRoot.scrollTop };
  }

  function holdVisibleSection() {
    heldSection = anchorOf(visibleSection());
    if (!heldSection) return;
    if (heldFrames === 0) requestAnimationFrame(countHeldFrames);
    heldFrames = HOLD_FRAMES;
  }

  function countHeldFrames() {
    if (--heldFrames > 0) requestAnimationFrame(countHeldFrames);
    else heldSection = null;
  }

  function keepHeldSection() {
    if (!heldSection?.node.isConnected) return;
    const top = heldSection.node.getBoundingClientRect().top / generalLayoutScale + observerRoot.scrollTop;
    if (top !== heldSection.top) observerRoot.scrollTop += top - heldSection.top;
    heldSection.top = top;
  }

  export function revealFile(index) {
    heldSection = null;
    const { head, from, to } = mounted;
    if (index < head || (index >= from && index < to) || !files[index]) return;
    const next = windowAround(index);
    if (!next) return;
    mounted = next;
    flushSync();
  }

  function firstSectionBelow(from, to, y) {
    let low = from;
    let high = to;
    while (low < high) {
      const middle = (low + high) >>> 1;
      const node = observedFileNodes[middle];
      if (node && node.getBoundingClientRect().bottom < y) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  function visibleSection() {
    if (!observerRoot) return null;
    const rootRect = observerRoot.getBoundingClientRect();
    for (const [from, to] of mountedRanges()) {
      const node = observedFileNodes[firstSectionBelow(from, to, rootRect.top)];
      if (node && node.getBoundingClientRect().top < rootRect.bottom) return node;
    }
    return null;
  }

  export function fileIndexAt(y) {
    let found = 0;
    for (const [from, to] of mountedRanges()) {
      let low = from;
      let high = to - 1;
      while (low <= high) {
        const middle = (low + high) >> 1;
        const node = observedFileNodes[middle];
        if (node && node.getBoundingClientRect().top <= y) {
          found = middle;
          low = middle + 1;
        } else {
          high = middle - 1;
        }
      }
    }
    return found;
  }

  function revealScrolledFiles() {
    if (!observerRoot) return;
    const rootRect = observerRoot.getBoundingClientRect();
    const { head, from, to } = mounted;
    const spans = to > from ? [[head, from, gapHeight], [to, files.length, tailHeight]] : [[head, files.length, tailHeight]];
    for (const [first, end, height] of spans) {
      const before = observedFileNodes[first - 1];
      if (first >= end || !before) continue;
      const top = before.getBoundingClientRect().bottom + FILE_GAP * generalLayoutScale;
      if (top >= rootRect.bottom + rootRect.height || top + height * generalLayoutScale <= rootRect.top - rootRect.height) continue;
      let index = first;
      for (let bottom = top + sectionHeight(files[index]) * generalLayoutScale; index < end - 1 && bottom <= rootRect.top; ) bottom += sectionHeight(files[++index]) * generalLayoutScale;
      remount(windowAround(index));
      return;
    }
  }

  function hunkNewBounds(hunk) {
    let first = null;
    let last = null;
    for (const row of hunk.rows) {
      if (row.newNum !== null) {
        if (first === null) first = row.newNum;
        last = row.newNum;
      }
    }
    return { first: first ?? 1, last: last ?? 0 };
  }

  function gapBounds(file, hi, lineCount = null) {
    const to = hi < file.hunks.length
      ? hunkNewBounds(file.hunks[hi]).first
      : lineCount === null ? null : lineCount + 1;
    const from = hi === 0 ? 0 : hunkNewBounds(file.hunks[hi - 1]).last;
    return { from, to };
  }

  function gapKey(file, hi) {
    return `${file.path}#${hi}`;
  }

  function gapHasMore(file, hi, rows, lineCount = null) {
    const { from, to } = gapBounds(file, hi, lineCount);
    if (to === null) return true;
    if (to - from <= 1) return false;
    if (!Array.isArray(rows) || rows.length === 0) return true;
    return hi === file.hunks.length
      ? rows.at(-1).newNum < to - 1
      : rows[0].newNum > from + 1;
  }

  async function loadGapFile(file) {
    const current = gapFiles.get(file.path);
    if (current?.status === "ready") return current;
    if (current?.status === "loading") return null;
    const loading = new Map(gapFiles);
    loading.set(file.path, { status: "loading" });
    gapFiles = loading;
    const requestIdentity = diffIdentity;
    const requestHeadSha = headSha;
    let entry = null;
    try {
      const result = await fetchFileContents(repo, file.path, requestHeadSha);
      if (!result.tooLarge) {
        entry = {
          status: "ready",
          content: result.content,
          lineCount: fileContentLines(result.content).lines.length,
        };
      }
    } catch {
      entry = null;
    }
    if (requestIdentity !== diffIdentity || requestHeadSha !== headSha) return null;
    const next = new Map(gapFiles);
    if (entry) next.set(file.path, entry);
    else next.delete(file.path);
    gapFiles = next;
    return entry;
  }

  async function expandGap(file, hi) {
    const loaded = await loadGapFile(file);
    if (!loaded) return;
    const key = gapKey(file, hi);
    const current = gapRows.get(key) ?? [];
    if (!gapHasMore(file, hi, current, loaded.lineCount)) return;
    const { from, to } = gapBounds(file, hi, loaded.lineCount);
    const trailing = hi === file.hunks.length;
    const oldOffset = trailing ? file.deletions - file.additions : hunkOldOffset(file.hunks[hi].range);
    const page = trailing
      ? buildGapPage(loaded.content, current.at(-1)?.newNum ?? from, to, oldOffset, "down", GAP_PAGE_LINES)
      : buildGapPage(loaded.content, from, current[0]?.newNum ?? to, oldOffset, "up", GAP_PAGE_LINES);
    const next = new Map(gapRows);
    next.set(key, trailing ? [...current, ...page] : [...page, ...current]);
    gapRows = next;
  }

  async function toggleWholeFile(file) {
    const current = wholeFile.get(file.path);
    if (current) {
      if (current.status === "loading") return;
      const next = new Map(wholeFile);
      next.delete(file.path);
      wholeFile = next;
      return;
    }
    const loading = new Map(wholeFile);
    loading.set(file.path, { status: "loading" });
    wholeFile = loading;
    let entry;
    try {
      const result = await fetchFileContents(repo, file.path, headSha);
      entry = result.tooLarge
        ? { status: "toolarge" }
        : { status: "ready", rows: buildWholeFile(file, result.content) };
    } catch {
      entry = null;
    }
    const next = new Map(wholeFile);
    if (entry) next.set(file.path, entry);
    else next.delete(file.path);
    wholeFile = next;
  }

  function fileContentLines(content) {
    const endsWithNewline = content.endsWith("\n");
    if (!content) return { lines: [], endsWithNewline };
    const lines = content.split("\n");
    if (endsWithNewline) lines.pop();
    return { lines, endsWithNewline };
  }

  function changedLineSpan(original, content) {
    const { lines: oldLines, endsWithNewline: oldEndsWithNewline } = fileContentLines(original);
    const { lines: newLines, endsWithNewline: newEndsWithNewline } = fileContentLines(content);
    const newlineChanged = oldEndsWithNewline !== newEndsWithNewline;
    let first = 0;
    const shared = Math.min(oldLines.length, newLines.length);
    while (first < shared && oldLines[first] === newLines[first]) first++;

    if (first === oldLines.length && first === newLines.length) {
      if (!newlineChanged) return null;
      const line = Math.max(oldLines.length, newLines.length);
      return {
        oldStart: line || 1,
        oldCount: line ? 1 : 0,
        newStart: line || 1,
        newCount: line ? 1 : 0,
        removed: [],
        added: [],
        beforeContext: line ? (oldLines[line - 1] ?? newLines[line - 1]) : null,
        afterContext: null,
        oldEndsWithNewline,
        newEndsWithNewline,
        newlineChanged,
      };
    }

    let oldEnd = oldLines.length - 1;
    let newEnd = newLines.length - 1;
    while (oldEnd >= first && newEnd >= first && oldLines[oldEnd] === newLines[newEnd]) {
      oldEnd--;
      newEnd--;
    }

    return {
      oldStart: first + 1,
      oldCount: Math.max(0, oldEnd - first + 1),
      newStart: first + 1,
      newCount: Math.max(0, newEnd - first + 1),
      removed: oldLines.slice(first, oldEnd + 1),
      added: newLines.slice(first, newEnd + 1),
      beforeContext: first > 0 ? oldLines[first - 1] : null,
      afterContext: oldEnd + 1 < oldLines.length ? oldLines[oldEnd + 1] : null,
      oldEndsWithNewline,
      newEndsWithNewline,
      newlineChanged,
    };
  }

  function fileEditError(error, fallback) {
    return error instanceof Error && error.message ? error.message : fallback;
  }
  function fileEditHunk(span) {
    return [
      `@@ -${span.oldStart},${span.oldCount} +${span.newStart},${span.newCount} @@`,
      ...(span.beforeContext === null ? [] : [` ${span.beforeContext}`]),
      ...span.removed.map((line) => `-${line}`),
      ...(span.newlineChanged ? [`- ${span.oldEndsWithNewline ? "ends with newline" : "no trailing newline"}`] : []),
      ...span.added.map((line) => `+${line}`),
      ...(span.newlineChanged ? [`+ ${span.newEndsWithNewline ? "ends with newline" : "no trailing newline"}`] : []),
      ...(span.afterContext === null ? [] : [` ${span.afterContext}`]),
    ].join("\n");
  }

  async function suggestCommitMessage() {
    if (!fileEditor || fileEditor.phase !== "review" || fileEditor.message.trim() || !onGenerateCommitMessage) return;
    const editor = fileEditor;
    const span = changedLineSpan(editor.original, editor.content);
    if (!span) return;
    editor.suggestionPhase = "generating";
    editor.suggestionError = null;
    editor.suggestionCode = null;
    try {
      const message = await onGenerateCommitMessage(editor.path, fileEditHunk(span));
      if (fileEditor !== editor) return;
      if (!editor.message.trim()) editor.message = message;
      editor.suggestionPhase = "ready";
    } catch (error) {
      if (fileEditor !== editor) return;
      editor.suggestionPhase = "error";
      editor.suggestionError = fileEditError(error, "Couldn't suggest a commit message.");
      editor.suggestionCode = error?.code ?? null;
    }
  }

  async function openSetup(action, fallbackCommand) {
    const result = window.cockpitShell?.openSetup
      ? await window.cockpitShell.openSetup(action)
      : await navigator.clipboard.writeText(fallbackCommand).then(() => ({ warning: "Command copied. Run it in a terminal." }));
    if (!fileEditor || !result?.error) return;
    fileEditor.error = result.error;
  }


  // CodeMirror is only needed once someone edits a file, so it loads beside the file contents
  // instead of weighing down the startup bundle.
  let CodeEditor = $state.raw(null);
  let codeEditorLoad = null;
  function loadCodeEditor() {
    codeEditorLoad ??= import("./CodeEditor.svelte").then(
      (module) => (CodeEditor = module.default),
      (error) => {
        codeEditorLoad = null;
        throw error;
      },
    );
    return codeEditorLoad;
  }

  async function startFileEdit(file, placement, change = null) {
    if (!editable || file.isBinary || file.isDeleted || fileEditor || !placement) return;
    const token = {};
    fileEditRequest = token;
    fileEditor = {
      path: file.path,
      expectedHeadOid: headSha,
      eol: "\n",
      original: "",
      content: "",
      message: change?.message ?? "",
      externalSessionId: change?.externalSessionId ?? null,
      phase: "loading",
      error: null,
      suggestionPhase: change?.message ? "ready" : "idle",
      suggestionError: null,
      suggestionCode: null,
      ...placement,
    };
    try {
      const [result] = await Promise.all([fetchFileContents(repo, file.path, headSha), loadCodeEditor()]);
      if (fileEditRequest !== token) return;
      const normalized = result.tooLarge ? null : normalizeFileEndings(result.content);
      if (result.tooLarge) {
        fileEditor = { ...fileEditor, phase: "error", error: "This file is too large to edit inline." };
      } else if (!normalized) {
        fileEditor = { ...fileEditor, phase: "error", error: "This file has mixed or bare CR line endings and can't be edited inline." };
      } else {
        fileEditor = {
          ...fileEditor,
          eol: change?.eol ?? normalized.eol,
          original: normalized.content,
          content: change ? change.apply(normalized.content) : normalized.content,
          phase: change ? "review" : "editing",
        };
        if (change) void suggestCommitMessage();
      }
      fileEditRequest = null;
    } catch (error) {
      if (fileEditRequest !== token) return;
      fileEditRequest = null;
      fileEditor = { ...fileEditor, phase: "error", error: fileEditError(error, "Couldn't load this file.") };
    }
  }

  async function discardFileEdit() {
    if (fileEditor?.phase === "committing") return;
    const editor = fileEditor;
    fileEditRequest = null;
    if (editor?.externalSessionId) await onFinishExternalEdit?.(editor.externalSessionId);
    if (fileEditor === editor) fileEditor = null;
  }

  export function finishFileEdit() {
    if (!fileEditor) return true;
    if (fileEditor.phase === "loading" || fileEditor.phase === "error") {
      discardFileEdit();
      return true;
    }
    if (fileEditor.phase === "editing" && !fileEditSpan) {
      discardFileEdit();
      return true;
    }
    if (fileEditor.phase === "editing") reviewFileEdit();
    return false;
  }

  export async function openEditor(target) {
    if (fileEditor) {
      finishFileEdit();
      return true;
    }
    if (!editable) return false;
    const index = Math.max(0, target ? files.findIndex((file) => file.path === target.path) : 0);
    const file = files[index];
    revealFile(index);
    const section = document.getElementById(`diff-file-${index}`);
    if (!file || !section || file.isBinary || file.isDeleted) return false;
    if (collapsed.has(file.path)) {
      onToggleFile(file);
      await tick();
    }
    const line = target?.line;
    const row = Number.isInteger(line) ? section.querySelector(`.file-diff-content .line[data-new-line="${line}"]`) : null;
    await startFileEdit(file, row ? editPlacement(section, row) : fallbackEditPlacement(section));
    return true;
  }

  export async function reviewExternalEdit(target, content, sessionId) {
    if (fileEditor || !editable || !target || typeof content !== "string" || !sessionId) return false;
    const normalized = normalizeFileEndings(content);
    if (!normalized) return false;
    const index = files.findIndex((file) => file.path === target.path);
    const file = files[index];
    revealFile(index);
    const section = document.getElementById(`diff-file-${index}`);
    if (!file || !section || file.isBinary || file.isDeleted) return false;
    if (collapsed.has(file.path)) {
      onToggleFile(file);
      await tick();
    }
    const line = target.line;
    const row = Number.isInteger(line) ? section.querySelector(`.file-diff-content .line[data-new-line="${line}"]`) : null;
    await startFileEdit(file, row ? editPlacement(section, row) : fallbackEditPlacement(section), {
      apply: () => normalized.content,
      eol: normalized.eol,
      externalSessionId: sessionId,
    });
    return true;
  }

  $effect(() => {
    if (!editable && fileEditor && fileEditor.phase !== "committing") finishFileEdit();
  });

  $effect(() => {
    if (!fileEditSpan) return;
    const guardNavigation = (event) => {
      const anchor = event.target.closest?.("a[href]");
      if (!anchor || anchor.target === "_blank") return;
      event.preventDefault();
      reviewFileEdit();
    };
    const guardBrowserNavigation = (event) => {
      if (!event.cancelable) return;
      event.preventDefault();
      reviewFileEdit();
    };
    const guardUnload = (event) => event.preventDefault();
    document.addEventListener("click", guardNavigation, true);
    window.addEventListener("beforeunload", guardUnload);
    window.navigation?.addEventListener("navigate", guardBrowserNavigation);
    return () => {
      document.removeEventListener("click", guardNavigation, true);
      window.removeEventListener("beforeunload", guardUnload);
      window.navigation?.removeEventListener("navigate", guardBrowserNavigation);
    };
  });

  function reviewFileEdit() {
    if (!fileEditor || fileEditor.phase !== "editing") return;
    if (!fileEditSpan) {
      fileEditor.error = "Make a change before reviewing.";
      return;
    }
    fileEditor.error = null;
    fileEditor.phase = "review";
    void suggestCommitMessage();
  }

  function returnToFileEdit() {
    if (!fileEditor || fileEditor.phase !== "review") return;
    fileEditor.error = null;
    fileEditor.phase = "editing";
  }

  async function commitFileEdit() {
    if (!fileEditor || fileEditor.phase !== "review") return;
    if (!editable) {
      fileEditor.error = "Editing is only available for the current open pull request.";
      return;
    }
    if (!fileEditSpan) {
      fileEditor.error = "Make a change before committing.";
      return;
    }
    const message = fileEditor.message.trim();
    if (!message) {
      fileEditor.error = "Enter a commit message.";
      return;
    }
    const editor = fileEditor;
    editor.phase = "committing";
    editor.error = null;
    try {
      const content = editor.eol === "\r\n" ? editor.content.replace(/\n/g, "\r\n") : editor.content;
      await onCommitFileEdit(editor.path, editor.expectedHeadOid, content, message);
      if (fileEditor === editor) fileEditor = null;
      if (editor.externalSessionId) await onFinishExternalEdit?.(editor.externalSessionId);
    } catch (error) {
      if (fileEditor?.path === editor.path) {
        fileEditor.phase = "review";
        fileEditor.error = fileEditError(error, "Couldn't commit this file.");
        if (error?.code === "github-setup" && error.auth) githubSetup = error.auth;
      }
    }
  }

  function finishGithubSetup() {
    githubSetup = null;
    if (fileEditor?.phase === "review") void commitFileEdit();
  }


  const hotPaths = new KeyedSet();
  const observedFiles = new Map();
  const observedFileNodes = [];
  let observer;
  let prefetchObserver;
  let fileResizeObserver;
  let observerSetup = false;
  let observerRoot;

  function retainFile(path, visible) {
    const file = onWarmFile?.(path, visible);
    if (file?.then) {
      file.then((hydrated) => {
        if (hydrated && hotPaths.has(path) && hydratedFiles.get(path) !== hydrated) hydratedFiles.set(path, hydrated);
      });
    } else if (file && hydratedFiles.get(path) !== file) {
      hydratedFiles.set(path, file);
    }
  }

  function releaseFile(path) {
    hydratedFiles.delete(path);
    onReleaseFile?.(path);
  }
  function viewportBounds() {
    const rootRect = observerRoot.getBoundingClientRect();
    return { top: Math.max(rootRect.top, 0), bottom: Math.min(rootRect.bottom, window.innerHeight) };
  }

  function warmVisibleFiles() {
    if (!observerRoot || observedFiles.size === 0) return;
    const { top, bottom } = viewportBounds();
    const visible = [];
    for (const [from, to] of mountedRanges()) {
      for (let index = firstSectionBelow(from, to, top); index < to && observedFileNodes[index]?.getBoundingClientRect().top < bottom; index++) visible.push(files[index].path);
    }
    if (visible.every((path) => hotPaths.has(path) && hydratedFiles.has(path))) return;
    for (const path of visible) {
      pendingPaths.delete(path);
      hotPaths.add(path);
      retainFile(path, true);
    }
  }

  function warmVisibleRowChunks() {
    if (!observerRoot || observedRowChunks.size === 0) return;
    const { top, bottom } = viewportBounds();
    for (const [from, to] of mountedRanges()) {
      for (let index = firstSectionBelow(from, to, top); index < to; index++) {
        const section = observedFileNodes[index];
        if (!section || section.getBoundingClientRect().top >= bottom) break;
        for (const node of section.getElementsByClassName("row-chunk")) {
          const chunk = observedRowChunks.get(node);
          if (!chunk || hotRowChunks.has(chunk)) continue;
          const rect = node.getBoundingClientRect();
          if (rect.top >= bottom) break;
          if (rect.bottom > top) {
            pendingRowChunks.delete(node);
            hotRowChunks.add(chunk);
          }
        }
      }
    }
  }

  // Rows entering the observer margins mount a bounded number per frame, nearest first, so a scroll
  // or a jump never builds screens of rows in one frame; rows in the viewport still mount at once.
  const MOUNT_ROWS_PER_FRAME = 100;
  const pendingPaths = new Set();
  const pendingRowChunks = new Map();
  const freshRowChunks = [];
  let mountFrame = 0;

  function queueMounts() {
    if (!mountFrame && (pendingPaths.size || pendingRowChunks.size)) mountFrame = requestAnimationFrame(mountPending);
  }

  function viewportDistance(node, rootRect) {
    const rect = node.getBoundingClientRect();
    return Math.max(rootRect.top - rect.bottom, rect.top - rootRect.bottom, 0);
  }

  function mountedRows(path) {
    const file = files[fileIndexes.get(path)];
    if (!file || collapsed.has(path)) return 1;
    const rows = displayedRowCount(file, usesSplitLayout(file));
    return rows > VIRTUAL_ROW_THRESHOLD ? file.hunks.length : rows;
  }

  function mountPending() {
    mountFrame = 0;
    if (!observerRoot) return;
    const rootRect = observerRoot.getBoundingClientRect();
    const queue = [];
    for (const path of pendingPaths) {
      const node = observedFileNodes[fileIndexes.get(path)];
      if (node && !hotPaths.has(path)) queue.push({ distance: viewportDistance(node, rootRect), path });
      else pendingPaths.delete(path);
    }
    for (const [node, chunk] of pendingRowChunks) {
      if (!hotRowChunks.has(chunk)) queue.push({ distance: viewportDistance(node, rootRect), node, chunk });
      else pendingRowChunks.delete(node);
    }
    queue.sort((a, b) => a.distance - b.distance);
    let rows = 0;
    for (const item of queue) {
      if (rows >= MOUNT_ROWS_PER_FRAME) break;
      if (item.chunk) {
        pendingRowChunks.delete(item.node);
        hotRowChunks.add(item.chunk);
        rows += item.chunk.rows.length;
      } else {
        pendingPaths.delete(item.path);
        hotPaths.add(item.path);
        retainFile(item.path, false);
        rows += mountedRows(item.path);
      }
    }
    queueMounts();
  }

  function updateHotRowChunks(entries) {
    for (const entry of entries) {
      const chunk = observedRowChunks.get(entry.target);
      if (!chunk) continue;
      if (entry.isIntersecting) {
        if (!hotRowChunks.has(chunk)) pendingRowChunks.set(entry.target, chunk);
      } else {
        pendingRowChunks.delete(entry.target);
        hotRowChunks.delete(chunk);
      }
    }
    queueMounts();
  }

  function measureRowChunks(entries) {
    for (const entry of entries) {
      const chunk = observedRowChunks.get(entry.target);
      if (chunk && hotRowChunks.has(chunk)) measuredRowChunks.set(chunk, entry.borderBoxSize[0]?.blockSize ?? entry.contentRect.height);
    }
  }

  function nearRowViewport(node, chunk) {
    observedRowChunks.set(node, chunk);
    rowObserver?.observe(node);
    rowResizeObserver?.observe(node);
    if (freshRowChunks.push(node) === 1) queueMicrotask(warmFreshRowChunks);
    return {
      destroy() {
        rowObserver?.unobserve(node);
        rowResizeObserver?.unobserve(node);
        hotRowChunks.delete(chunk);
        pendingRowChunks.delete(node);
        observedRowChunks.delete(node);
      },
    };
  }

  // The chunks of a file that just mounted in the viewport fill in before the frame paints.
  function warmFreshRowChunks() {
    const nodes = freshRowChunks.splice(0);
    if (!observerRoot) return;
    const { top, bottom } = viewportBounds();
    for (const node of nodes) {
      const chunk = observedRowChunks.get(node);
      if (!chunk || hotRowChunks.has(chunk)) continue;
      const rect = node.getBoundingClientRect();
      if (rect.bottom > top && rect.top < bottom) {
        pendingRowChunks.delete(node);
        hotRowChunks.add(chunk);
      }
    }
  }

  let scrollFrame = 0;
  function onDiffScroll() {
    if (!scrollFrame) scrollFrame = requestAnimationFrame(afterDiffScroll);
  }

  function afterDiffScroll() {
    scrollFrame = 0;
    if (heldSection) heldSection = anchorOf(visibleSection());
    revealScrolledFiles();
    warmVisibleFiles();
    warmVisibleRowChunks();
  }

  function measureFiles(entries) {
    for (const entry of entries) {
      const path = observedFiles.get(entry.target);
      if (path && hotPaths.has(path)) measuredFiles.set(path, entry.borderBoxSize[0]?.blockSize ?? entry.contentRect.height);
    }
    keepHeldSection();
  }

  function updateHotPaths(entries) {
    for (const entry of entries) {
      const path = observedFiles.get(entry.target);
      if (entry.isIntersecting) {
        if (!hotPaths.has(path)) pendingPaths.add(path);
      } else {
        pendingPaths.delete(path);
        hydratedFiles.delete(path);
        hotPaths.delete(path);
      }
    }
    queueMounts();
  }

  function updatePrefetchPaths(entries) {
    for (const entry of entries) {
      const path = observedFiles.get(entry.target);
      if (entry.isIntersecting) retainFile(path, false);
      else if (!hotPaths.has(path)) releaseFile(path);
    }
  }

  async function setupObserver() {
    if (observer || observerSetup || observedFiles.size === 0) return;
    observerSetup = true;
    await tick();
    observerSetup = false;
    if (observer || observedFiles.size === 0) return;
    observerRoot = scrollParent(observedFiles.keys().next().value);
    observer = new IntersectionObserver(updateHotPaths, { root: observerRoot, rootMargin: `${FILE_MARGIN * 100}% 0px` });
    prefetchObserver = new IntersectionObserver(updatePrefetchPaths, { root: observerRoot, rootMargin: "2000% 0px" });
    rowObserver = new IntersectionObserver(updateHotRowChunks, { root: observerRoot, rootMargin: `${ROW_MARGIN * 100}% 0px` });
    rowResizeObserver = new ResizeObserver(measureRowChunks);
    fileResizeObserver = new ResizeObserver(measureFiles);
    for (const node of observedFiles.keys()) {
      observer.observe(node);
      prefetchObserver.observe(node);
      fileResizeObserver.observe(node);
    }
    observerRoot?.addEventListener("scroll", onDiffScroll, { passive: true });
    revealScrolledFiles();
    warmVisibleFiles();
  }
  function nearViewport(node, path) {
    node.dataset.path = path;
    observedFiles.set(node, path);
    observer?.observe(node);
    observedFileNodes[Number(node.id.slice("diff-file-".length))] = node;
    prefetchObserver?.observe(node);
    fileResizeObserver?.observe(node);
    void setupObserver();
    return {
      update(nextPath) {
        observedFiles.set(node, nextPath);
        node.dataset.path = nextPath;
      },
      destroy() {
        observer?.unobserve(node);
        prefetchObserver?.unobserve(node);
        fileResizeObserver?.unobserve(node);
        pendingPaths.delete(observedFiles.get(node));
        hotPaths.delete(observedFiles.get(node));
        releaseFile(observedFiles.get(node));
        observedFileNodes[Number(node.id.slice("diff-file-".length))] = null;
        observedFiles.delete(node);
      },
    };
  }

  // Find covers every line the current mode would render, mounted or not: per file, one lowercased
  // text of its path, hunk labels and code cells joined by newlines, rebuilt when its mode changes.
  let diffEl;
  const findIndexes = new WeakMap();
  let findVersion = 0;
  let findMemo = null;
  const findSource = registerFindSource({ root: () => diffEl, search: searchFind, ranges: findRanges, reveal: revealFindMatch });
  $effect(() => findSource.remove);
  $effect(() => {
    files;
    collapsed;
    wholeFile;
    gapRows;
    gapFiles;
    layout;
    compactLayout;
    fileEditor?.path;
    findVersion++;
    findSource.changed();
  });

  function findRowKey(side, row) {
    return `${side}:${row.oldNum ?? ""}:${row.newNum ?? ""}`;
  }

  function findIndex(file) {
    const path = file.path;
    const whole = wholeFile.get(path);
    const wholeRows = whole?.status === "ready" ? whole.rows : null;
    const code = !collapsed.has(path) && fileEditor?.path !== path && !file.isBinary && !file.isUnchangedRename;
    const split = usesSplitLayout(file);
    const lineCount = gapFiles.get(path)?.lineCount;
    const deps = [code, split, wholeRows, lineCount];
    if (code && !wholeRows) for (let hi = 0; hi <= file.hunks.length; hi++) deps.push(gapRows.get(gapKey(file, hi)));
    const cached = findIndexes.get(file);
    if (cached?.deps.length === deps.length && cached.deps.every((dep, i) => dep === deps[i])) return cached;

    const texts = [];
    const units = [];
    const add = (text, unit) => {
      const lower = text.toLowerCase();
      texts.push(lower.length === text.length ? lower : text);
      units.push(unit);
    };
    const addRows = (rows, seg) => {
      if (!split) {
        rows.forEach((row, pos) => add(row.text, { key: findRowKey("", row), seg, pos }));
        return;
      }
      pairedRows(rows).forEach((pair, pos) => {
        if (pair.left) add(pair.left.text, { key: findRowKey("left", pair.left), seg, pos });
        if (pair.right) add(pair.right.text, { key: findRowKey("right", pair.right), seg, pos });
      });
    };
    if (file.previousPath) add(file.previousPath, { key: "path:0" });
    add(path, { key: file.previousPath ? "path:1" : "path:0" });
    if (code && wholeRows) addRows(wholeRows, { whole: true });
    else if (code) {
      const parsed = file.hunks.every((hunk) => hunk.rows) ? file : (hydratedFiles.get(path) ?? onReadFile?.(path));
      parsed?.hunks.forEach((hunk, hi) => {
        const gap = gapRows.get(gapKey(file, hi));
        if (!Array.isArray(gap) || (!file.isNew && gapHasMore(parsed, hi, gap, lineCount))) {
          add(hunk.range + (hunk.context ? " " + hunk.context : ""), { key: `hunk:${hi}` });
        }
        if (Array.isArray(gap)) addRows(gap, { gap: hi });
        addRows(hunk.rows, { hunk: hi });
      });
      const tail = gapRows.get(gapKey(file, file.hunks.length));
      if (parsed && !file.isNew && !file.isDeleted && Array.isArray(tail)) addRows(tail, { gap: file.hunks.length });
    }

    const starts = new Int32Array(texts.length);
    let offset = 0;
    texts.forEach((text, i) => {
      starts[i] = offset;
      offset += text.length + 1;
    });
    const index = { deps, text: texts.join("\n"), starts, units };
    findIndexes.set(file, index);
    return index;
  }

  function findUnitAt(starts, offset) {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >>> 1;
      if (starts[middle] <= offset) low = middle;
      else high = middle - 1;
    }
    return low;
  }

  function countBelow(values, value, inclusive = false) {
    let low = 0;
    let high = values.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (values[middle] < value || (inclusive && values[middle] === value)) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  function findData(q) {
    if (findMemo?.q === q && findMemo.version === findVersion) return findMemo;
    const hits = [];
    let count = 0;
    files.forEach((file, index) => {
      const data = findIndex(file);
      let at = data.text.indexOf(q);
      if (at === -1) return;
      const offsets = [];
      for (; at !== -1; at = data.text.indexOf(q, at + q.length)) offsets.push(at);
      hits.push({ index, path: file.path, data, offsets, before: count });
      count += offsets.length;
    });
    findMemo = { q, version: findVersion, hits, count, indexes: hits.map((hit) => hit.index), befores: hits.map((hit) => hit.before) };
    return findMemo;
  }

  // Data hits before a point in the diff: all hits of earlier files plus this file's through `unit`.
  function findDataBefore(data, fileIndex, unit) {
    const hit = data.hits[countBelow(data.indexes, fileIndex)];
    if (hit?.index !== fileIndex) return hit?.before ?? data.count;
    const end = unit + 1 < hit.data.starts.length ? hit.data.starts[unit + 1] : Infinity;
    return hit.before + countBelow(hit.offsets, end);
  }

  function findUnitByKey(data) {
    data.byKey ??= new Map(data.units.map((unit, i) => [unit.key, i]));
    return data.byKey;
  }

  // Mounted text the data leaves out, such as inline threads and file controls, sits after the
  // last data unit rendered before it.
  function findMountedText(q) {
    const matches = [];
    let fileIndex = -1;
    let data = null;
    let unit = -1;
    let paths = 0;
    const walker = document.createTreeWalker(diffEl, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (node.nodeType === Node.TEXT_NODE) return node.nodeValue.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
        if (node.hidden) return NodeFilter.FILTER_REJECT;
        const classes = node.classList;
        let key;
        if (node.tagName === "SECTION" && classes.contains("file")) {
          fileIndex = Number(node.id.slice("diff-file-".length));
          if (!hotPaths.has(files[fileIndex]?.path)) return NodeFilter.FILTER_REJECT;
          data = findIndex(files[fileIndex]);
          unit = -1;
          paths = 0;
          return NodeFilter.FILTER_SKIP;
        }
        if (classes.contains("line")) {
          const side = classes.contains("left") ? "left" : classes.contains("right") ? "right" : "";
          key = `${side}:${node.dataset.oldLine ?? ""}:${node.dataset.newLine ?? ""}`;
        } else if (classes.contains("file-path")) key = `path:${paths++}`;
        else if (classes.contains("hunk-label")) key = `hunk:${node.parentElement.dataset.hunkIndex}`;
        else return NodeFilter.FILTER_SKIP;
        unit = (data && findUnitByKey(data).get(key)) ?? unit;
        return NodeFilter.FILTER_REJECT;
      },
    });
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const text = node.nodeValue.toLowerCase();
      for (let i = text.indexOf(q); i !== -1; i = text.indexOf(q, i + q.length)) {
        const range = new Range();
        range.setStart(node, i);
        range.setEnd(node, i + q.length);
        matches.push({ fileIndex, unit, range });
      }
    }
    return matches;
  }

  function searchFind(q) {
    const data = findData(q);
    const mounted = diffEl ? findMountedText(q) : [];
    const mountedBefore = mounted.map((match) => findDataBefore(data, match.fileIndex, match.unit));
    const mountedAt = mountedBefore.map((before, i) => before + i);
    const position = (rank) => rank + countBelow(mountedBefore, rank, true);
    return {
      count: data.count + mounted.length,
      length: q.length,
      data,
      mounted,
      mountedAt,
      position,
      at(n) {
        const i = countBelow(mountedAt, n);
        if (mountedAt[i] === n) return { range: mounted[i].range };
        const rank = n - i;
        const hit = data.hits[countBelow(data.befores, rank, true) - 1];
        const offset = hit.offsets[rank - hit.before];
        const unit = findUnitAt(hit.data.starts, offset);
        return { index: hit.index, path: hit.path, offset, unit: hit.data.units[unit], start: offset - hit.data.starts[unit], length: q.length };
      },
      indexOf(match) {
        if (match.range) {
          const i = mounted.findIndex(({ range }) => range.startContainer === match.range.startContainer && range.startOffset === match.range.startOffset);
          return i < 0 ? -1 : mountedAt[i];
        }
        const hit = data.hits[countBelow(data.indexes, match.index)];
        if (hit?.index !== match.index) return -1;
        const i = countBelow(hit.offsets, match.offset);
        return hit.offsets[i] === match.offset ? position(hit.before + i) : -1;
      },
    };
  }

  function findCells(section) {
    const cells = new Map();
    section.querySelectorAll(".file-head .file-path").forEach((element, i) => cells.set(`path:${i}`, element));
    for (const element of section.querySelectorAll(".hunk-head .hunk-label")) cells.set(`hunk:${element.parentElement.dataset.hunkIndex}`, element);
    for (const line of section.querySelectorAll(".file-diff-content .line")) {
      const side = line.classList.contains("left") ? "left" : line.classList.contains("right") ? "right" : "";
      cells.set(`${side}:${line.dataset.oldLine ?? ""}:${line.dataset.newLine ?? ""}`, line.querySelector(".code"));
    }
    return cells;
  }

  function textRange(element, start, length) {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const range = new Range();
    let offset = 0;
    let started = false;
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const next = offset + node.length;
      if (!started && start < next) {
        range.setStart(node, start - offset);
        started = true;
      }
      if (started && start + length <= next) {
        range.setEnd(node, start + length - offset);
        return range;
      }
      offset = next;
    }
    return null;
  }

  function findRanges(result) {
    const ranges = [];
    for (const hit of result.data.hits) {
      const section = hotPaths.has(hit.path) && document.getElementById(`diff-file-${hit.index}`);
      if (!section) continue;
      const cells = findCells(section);
      hit.offsets.forEach((offset, i) => {
        const unit = findUnitAt(hit.data.starts, offset);
        const cell = cells.get(hit.data.units[unit].key);
        const range = cell && textRange(cell, offset - hit.data.starts[unit], result.length);
        if (range) ranges.push({ n: result.position(hit.before + i), range });
      });
    }
    result.mounted.forEach(({ range }, i) => {
      if (range.startContainer.isConnected) ranges.push({ n: result.mountedAt[i], range });
    });
    return ranges;
  }

  function revealFindMatch(match) {
    if (match.range) return match.range.startContainer.isConnected ? match.range : null;
    const file = files[match.index];
    if (file?.path !== match.path) return null;
    revealFile(match.index);
    if (!hotPaths.has(file.path) || (onWarmFile && !hydratedFiles.has(file.path))) {
      pendingPaths.delete(file.path);
      hotPaths.add(file.path);
      retainFile(file.path, true);
      flushSync();
    }
    const { seg, pos } = match.unit;
    if (seg) {
      const shown = hydratedFiles.get(file.path) ?? file;
      const rows = seg.whole ? wholeFile.get(file.path)?.rows : seg.gap !== undefined ? gapRows.get(gapKey(file, seg.gap)) : shown.hunks[seg.hunk]?.rows;
      const split = usesSplitLayout(shown);
      const displayed = rows && (split ? pairedRows(rows) : rows);
      const chunk = displayed && displayedChunks(shown, displayed, split)?.[Math.floor(pos / ROW_CHUNK_SIZE)];
      if (chunk && !hotRowChunks.has(chunk)) {
        hotRowChunks.add(chunk);
        flushSync();
      }
    }
    const section = document.getElementById(`diff-file-${match.index}`);
    const cell = section && findCells(section).get(match.unit.key);
    return cell ? textRange(cell, match.start, match.length) : null;
  }

  $effect(() => () => {
    hoverFile(null);
    observer?.disconnect();
    prefetchObserver?.disconnect();
    fileResizeObserver?.disconnect();
    rowObserver?.disconnect();
    rowResizeObserver?.disconnect();
    observerRoot?.removeEventListener("scroll", onDiffScroll);
    cancelAnimationFrame(mountFrame);
    cancelAnimationFrame(scrollFrame);
  });
  $effect(() => {
    const nextIdentity = diffIdentity;
    if (nextIdentity === filesIdentity) return;
    filesIdentity = nextIdentity;
    measuredFiles.clear();
    measuredRowChunks = new WeakMap();
    hydratedFiles.clear();
    gapRows = new Map();
    gapFiles = new Map();
    void tick().then(async () => {
      await setupObserver();
      observedFileNodes.length = 0;
      for (const node of observedFiles.keys()) {
        observedFileNodes[Number(node.id.slice("diff-file-".length))] = node;
      }
      warmVisibleFiles();
    });
  });

  $effect(() => {
    if (files.length !== 0) return;
    pendingPaths.clear();
    pendingRowChunks.clear();
    hotPaths.clear();
    hotRowChunks.clear();
    measuredFiles.clear();
    measuredRowChunks = new WeakMap();
  });

  $effect(() => {
    const snapshot = files;
    const hydratedSnapshot = new Map(hydratedFiles);
    const hotSnapshot = new Set(hotPaths);
    const chunkSnapshot = new Set(hotRowChunks);
    const layoutSnapshot = compactLayout ? "unified" : layout;
    const wholeSnapshot = wholeFile;
    const gapSnapshot = gapRows;
    const themeName = theme.shiki;
    let cancelled = false;
    untrack(async () => {
      const seen = new Set();
      const runs = [];
      const apply = (block, tokens, deletionsOnly) => {
        block.forEach((row, index) => {
          if (row.text.length > MAX_HIGHLIGHT_LINE || (deletionsOnly && row.type !== "del")) return;
          if (rowTokens.get(row) !== tokens[index]) rowTokens.set(row, tokens[index]);
        });
      };
      // Blocks run from the start of a side through its last visible row; cached blocks paint now.
      const collect = (file, rows, split, lang) => {
        const visible = visibleHighlightRows(file, rows, split, chunkSnapshot);
        for (const { rows: side, deletionsOnly } of highlightSides(rows)) {
          const last = visible === rows ? side.length - 1 : side.findLastIndex((row) => visible.has(row));
          if (last < 0) continue;
          for (const row of side.slice(0, Math.ceil((last + 1) / HIGHLIGHT_BATCH_ROWS) * HIGHLIGHT_BATCH_ROWS)) seen.add(row);
          let start = 0;
          let after = "";
          for (; start <= last; start += HIGHLIGHT_BATCH_ROWS) {
            const block = side.slice(start, start + HIGHLIGHT_BATCH_ROWS);
            const cached = cachedBlockTokens(block.map(highlightText), lang, themeName, after);
            if (!cached) break;
            apply(block, cached.tokens, deletionsOnly);
            after = cached.state;
          }
          if (start <= last) runs.push({ side, deletionsOnly, start, last, after, lang });
        }
      };
      for (const indexedFile of snapshot) {
        const file = hydratedSnapshot.get(indexedFile.path) ?? indexedFile;
        if (!hotSnapshot.has(file.path) || file.hydrated === false) continue;
        const lang = langForPath(file.path);
        if (!lang) continue;
        const split = fileUsesSplitLayout(file, layoutSnapshot);
        for (const hunk of file.hunks) collect(file, hunk.rows, split, lang);
        const whole = wholeSnapshot.get(file.path);
        if (whole?.status === "ready") collect(file, whole.rows, split, lang);
        for (let hi = 0; hi <= file.hunks.length; hi++) {
          const g = gapSnapshot.get(gapKey(file, hi));
          if (Array.isArray(g)) collect(file, g, split, lang);
        }
      }
      for (const row of [...rowTokens.keys()]) {
        if (!seen.has(row)) rowTokens.delete(row);
      }
      // One block in flight at a time, so a scroll or theme change abandons queued work quickly.
      for (const run of runs) {
        let after = run.after;
        for (let start = run.start; start <= run.last; start += HIGHLIGHT_BATCH_ROWS) {
          const block = run.side.slice(start, start + HIGHLIGHT_BATCH_ROWS);
          const result = await tokenizeBlock(block.map(highlightText), run.lang, themeName, after).catch(() => null);
          if (cancelled) return;
          if (!result) break;
          apply(block, result.tokens, run.deletionsOnly);
          after = result.state;
        }
      }
    });
    return () => {
      cancelled = true;
    };
  });

  function intraSegments(row) {
    const { start, end } = row.intra;
    const tokens = rowTokens.get(row);
    if (!tokens) {
      return [
        { content: row.text.slice(0, start), color: null, intra: false },
        { content: row.text.slice(start, end), color: null, intra: true },
        { content: row.text.slice(end), color: null, intra: false },
      ].filter((seg) => seg.content.length);
    }
    const out = [];
    let off = 0;
    for (const token of tokens) {
      const from = off;
      const to = off + token.content.length;
      off = to;
      const cs = Math.max(start, from);
      const ce = Math.min(end, to);
      if (cs >= ce) {
        out.push({ content: token.content, color: token.color, intra: false });
        continue;
      }
      if (cs > from) out.push({ content: token.content.slice(0, cs - from), color: token.color, intra: false });
      out.push({ content: token.content.slice(cs - from, ce - from), color: token.color, intra: true });
      if (ce < to) out.push({ content: token.content.slice(ce - from), color: token.color, intra: false });
    }
    return out;
  }
</script>
{#if githubSetup}
  <GithubSetupModal initialStatus={githubSetup} onReady={finishGithubSetup} onClose={() => (githubSetup = null)} />
{/if}


{#snippet codeContent(row)}
  {#if row.intra}
    {#each intraSegments(row) as seg}<span class:intra={seg.intra} style={seg.color ? `color:${seg.color}` : undefined}>{seg.content}</span>{/each}
  {:else if rowTokens.has(row)}
    {#each rowTokens.get(row) as token}<span style="color:{token.color}">{token.content}</span>{/each}
  {:else}
    {row.text}
  {/if}
{/snippet}

{#snippet lineExtras(file, row, includeThreads)}
  {@const target = rowTarget(row)}
  {@const key = target.line !== null ? `${file.path}:${target.side}:${target.line}` : null}
  {#if includeThreads && row.newNum !== null && anchored.has(`${file.path}:${row.newNum}`)}
    <div class="inline-threads">
      {#each anchored.get(`${file.path}:${row.newNum}`) as thread (thread.id)}
        <Thread {thread} {...threadProps(thread)} inline />
      {/each}
    </div>
  {/if}
  {#if key && (openKey === key || pendingByLine.has(key) || pendingReviewByLine.has(key) || stagedByLine.has(key))}
    <div class="inline-compose">
      {#each pendingReviewByLine.get(key) ?? [] as comment (comment.id)}
        <PendingReviewComment
          {comment}
          mutations={commentMutations(comment.id)}
          onEdit={onEditPendingComment}
          onDelete={onDeletePendingComment}
        />
      {/each}
      {#each stagedByLine.get(key) ?? [] as m (m.id)}
        <div class="ip pending-review-ip">
          <div class="ip-head">
            <span class="draft-label">Pending review comment</span>
            <MutationBadge state={m.state} accepted={m.accepted} onRetry={() => onRetryMutation(m.id)} onDiscard={() => onDiscardMutation(m.id)} />
          </div>
          {#if m.state === "failed" && m.error}<div class="ip-error">{m.error}</div>{/if}
          <div class="md">{@html renderMarkdown(m.payload.body)}</div>
        </div>
      {/each}
      {#each pendingByLine.get(key) ?? [] as m (m.id)}
        <div class="ip">
          <div class="ip-head">
            <span class="ip-author">you</span>
            <MutationBadge state={m.state} accepted={m.accepted} onRetry={() => onRetryMutation(m.id)} onDiscard={() => onDiscardMutation(m.id)} />
          </div>
          {#if m.state === "failed" && m.error}<div class="ip-error">{m.error}</div>{/if}
          <div class="md">{@html renderMarkdown(m.payload.body)}</div>
        </div>
      {/each}
      {#if openKey === key}
        <div class="compose">
          <textarea
            placeholder={openCtx?.startLine ? `Comment on lines ${openCtx.startLine}–${target.line}…` : `Comment on line ${target.line}…`}
            bind:value={draft}
            oninput={() => (submitError = "")}
            onkeydown={composerKey}
            use:focusOnMount
          ></textarea>
          {#if pendingReviewsEnabled && pendingReviewStale}
            <div class="stale-draft-note">This pending review targets an older revision. Comment now, or edit/discard the draft before starting another staged comment.</div>
          {/if}
          {#if submitError}<div class="ip-error" role="alert">{submitError}</div>{/if}
          <div class="compose-actions">
            <button class="cbtn primary shortcut-action" disabled={!draft.trim() || submitting || (pendingReviewsEnabled && pendingReviewStale)} onclick={() => submitInline()}>
              {submitting ? "Saving…" : pendingReviewsEnabled ? (pendingReview ? "Add review comment" : "Start a review") : "Comment"}
              {#if draft.trim() && !submitting}<Kbd keys={["cmd", "enter"]} />{/if}
            </button>
            {#if pendingReviewsEnabled}
              <button class="cbtn" disabled={!draft.trim() || submitting} onclick={() => submitInline(false)}>Comment now</button>
            {/if}
            <button class="cbtn ghost shortcut-action" onclick={cancelInline}>Cancel <Kbd keys="esc" /></button>
          </div>
        </div>
      {/if}
    </div>
  {/if}
{/snippet}

{#snippet lineRow(file, row, hunkIndex)}
  {@const target = rowTarget(row)}
  {@const key = target.line !== null ? `${file.path}:${target.side}:${target.line}` : null}
  <div
    class="line {row.type}"
    class:ws-only={row.wsOnly}
    class:comment-selected={isCommentSelected(file, row)}
    data-new-line={row.newNum ?? undefined}
    data-old-line={row.oldNum ?? undefined}
    data-hunk-index={hunkIndex ?? undefined}
    title={row.wsOnly ? "whitespace-only change" : undefined}
  >
    {#if key}
      <button
        class="add-comment"
        class:active={openKey === key || isCommentEndpoint(file, target)}
        class:disabled={!commentable}
        disabled={!commentable}
        data-comment-path={file.path}
        data-comment-side={target.side}
        data-comment-line={target.line}
        data-comment-hunk={hunkIndex ?? undefined}
        title={commentable ? "Comment on this line or drag to select a range" : "Comments anchor to the latest commit — switch to All changes to comment"}
        aria-label="Comment on this line"
        onpointerdown={(event) => startCommentDrag(event, file, target)}
        onclick={(event) => event.detail === 0 && openComposer(file, target)}
      >+</button>
    {/if}
    <span class="ln">{row.oldNum ?? ""}</span>
    <span class="ln">{row.newNum ?? ""}</span>
    <span class="sign">{row.type === "add" ? "+" : row.type === "del" ? "−" : " "}</span>
    <span class="code">{@render codeContent(row)}</span>
  </div>
  {@render lineExtras(file, row, true)}
{/snippet}

{#snippet splitCell(file, row, side, hunkIndex)}
  <div
    class="line split-cell {row?.type ?? "empty"} {side}"
    class:ws-only={row?.wsOnly}
    class:comment-selected={row && (side === "right" || row.type === "del") && isCommentSelected(file, row)}
    data-new-line={row?.newNum ?? undefined}
    data-old-line={row?.oldNum ?? undefined}
    data-hunk-index={hunkIndex ?? undefined}
    title={row?.wsOnly ? "whitespace-only change" : undefined}
  >
    {#if row}
      {@const target = rowTarget(row)}
      {@const key = target.line !== null ? `${file.path}:${target.side}:${target.line}` : null}
      {@const canComment = key && (side === "right" || row.type === "del")}
      {#if canComment}
        <button
          class="add-comment"
          class:active={openKey === key || isCommentEndpoint(file, target)}
          class:disabled={!commentable}
          disabled={!commentable}
          data-comment-path={file.path}
          data-comment-side={target.side}
          data-comment-line={target.line}
          data-comment-hunk={hunkIndex ?? undefined}
          title={commentable ? "Comment on this line or drag to select a range" : "Comments anchor to the latest commit — switch to All changes to comment"}
          aria-label="Comment on this line"
          onpointerdown={(event) => startCommentDrag(event, file, target)}
          onclick={(event) => event.detail === 0 && openComposer(file, target)}
        >+</button>
      {/if}
      <span class="ln">{side === "left" ? row.oldNum ?? "" : row.newNum ?? ""}</span>
      <span class="sign">{row.type === "add" ? "+" : row.type === "del" ? "−" : " "}</span>
      <span class="code">{@render codeContent(row)}</span>
    {:else}
      <span class="ln"></span><span class="sign"></span><span class="code"></span>
    {/if}
  </div>
{/snippet}

{#snippet splitPair(file, pair, hunkIndex)}
  <div class="split-row">
    {@render splitCell(file, pair.left, "left", hunkIndex)}
    {@render splitCell(file, pair.right, "right", hunkIndex)}
  </div>
  {#if pair.left && pair.left !== pair.right}
    {@render lineExtras(file, pair.left, false)}
  {/if}
  {#if pair.right}
    {@render lineExtras(file, pair.right, true)}
  {/if}
{/snippet}

{#snippet diffRows(file, rows, hunkIndex)}
  {@const split = usesSplitLayout(file)}
  {@const displayed = split ? pairedRows(rows) : rows}
  {@const chunks = displayedChunks(file, displayed, split)}
  {#if chunks}
    {#each chunks as chunk}
      <div
        class="row-chunk"
        class:cold={!hotRowChunks.has(chunk)}
        style:height={hotRowChunks.has(chunk) ? undefined : `${rowChunkHeight(chunk)}px`}
        use:nearRowViewport={chunk}
      >
        {#if hotRowChunks.has(chunk)}
          {#if split}
            {#each chunk.rows as pair}{@render splitPair(file, pair, hunkIndex)}{/each}
          {:else}
            {#each chunk.rows as row}{@render lineRow(file, row, hunkIndex)}{/each}
          {/if}
        {/if}
      </div>
    {/each}
  {:else if split}
    {#each displayed as pair}{@render splitPair(file, pair, hunkIndex)}{/each}
  {:else}
    {#each rows as row}{@render lineRow(file, row, hunkIndex)}{/each}
  {/if}
{/snippet}

<div class="diff" class:file-editing={!!fileEditor} bind:this={diffEl}>
  {#each renderedFiles as indexedFile (indexedFile.path)}
    {@const file = hydratedFiles.get(indexedFile.path) ?? indexedFile}
    {@const isCollapsed = collapsed.has(file.path)}
    {@const isViewed = viewed.has(file.path)}
    {@const whole = wholeFile.get(file.path)}
    {#if indexedFile === gapFile}
      <div style="height:{gapHeight}px"></div>
    {/if}
    <section
      class="file"
      class:collapsed={isCollapsed}
      id="diff-file-{fileIndexes.get(indexedFile.path)}"
      style:contain-intrinsic-size="auto {fileHeight(file, isCollapsed, whole)}px"
      use:nearViewport={file.path}
      onmouseenter={(event) => hoverFile(file.path, event.currentTarget)}
      onmouseleave={(event) => {
        if (hoveredFileSection === event.currentTarget) hoverFile(null);
      }}
    >
      {#if hotPaths.has(file.path)}
      <div class="file-head-row">
        <button
          class="file-head mono"
          data-event="file-head"
          onclick={(event) => (fileEditor?.path === file.path ? finishFileEdit() : keepingHeaderPlace(event.currentTarget.closest(".file-head-row"), file, () => onToggleFile(file)))}
        >
          <Chevron direction={isCollapsed ? "right" : "down"} />
          {#if file.previousPath}
            <span class="rename-paths">
              <span class="file-path" title={file.previousPath}><bdi>{file.previousPath}</bdi></span>
              <span class="rename-arrow" aria-hidden="true">→</span>
              <span class="file-path" title={file.path}><bdi>{file.path}</bdi></span>
            </span>
          {:else}
            <span class="file-path" title={file.path}><bdi>{file.path}</bdi></span>
          {/if}
          <span
            class="path-copy"
            role="button"
            tabindex="-1"
            title="Copy file path"
            aria-label="Copy file path"
            onclick={(e) => copyPath(e, file.path)}
          >
            {#if copiedPath === file.path}✓{:else}
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <rect x="9" y="9" width="10" height="10" rx="1.5" />
                <path d="M15 9V6.5A1.5 1.5 0 0 0 13.5 5h-7A1.5 1.5 0 0 0 5 6.5v7A1.5 1.5 0 0 0 6.5 15H9" />
              </svg>
            {/if}
          </span>
          <span class="file-stat">
            {#if file.isNew}<span class="new">new</span>{/if}
            {#if file.isDeleted}<span class="del">deleted</span>{/if}
            {#if file.previousPath}<span class="renamed">renamed</span>{/if}
            {#if !file.isUnchangedRename}
              <span class="add">+{file.additions}</span>
              <span class="del">−{file.deletions}</span>
            {/if}
          </span>
        </button>
        {#if fileEditor?.path === file.path}
          <div class="file-editor-actions file-editor-header-actions">
            {#if fileEditor.phase === "editing"}
              <button class="cbtn" onclick={finishFileEdit}>{fileEditSpan ? "Review changes" : "Close"}</button>
            {:else if fileEditor.phase === "loading" || fileEditor.phase === "error"}
              <button class="cbtn ghost" onclick={discardFileEdit}>Close</button>
            {/if}
          </div>
        {:else if !isCollapsed && editable && !file.isBinary && !file.isDeleted && !file.isUnchangedRename}
          <button class="whole-btn file-edit-btn" onclick={(event) => startFileEdit(file, toolbarEditPlacement(event.currentTarget))}>Edit</button>
        {/if}
        {#if onToggleViewed}
          <button
            class="viewed-btn"
            class:active={isViewed}
            aria-pressed={isViewed}
            aria-label={isViewed ? "Mark file unviewed" : "Mark file viewed"}
            onclick={(event) => keepingHeaderPlace(event.currentTarget.closest(".file-head-row"), file, () => onToggleViewed(file))}
          >
            <span class="viewed-check" aria-hidden="true">{isViewed ? "✓" : ""}</span>
            <span class="viewed-label">Viewed</span>
          </button>
        {/if}
        {#if !isCollapsed && !file.isBinary && !file.isDeleted && !file.isUnchangedRename}
          <button class="whole-btn" disabled={whole?.status === "loading"} onclick={() => toggleWholeFile(file)}>
            {whole?.status === "ready"
              ? "hunks"
              : whole?.status === "loading"
                ? "loading…"
                : whole?.status === "toolarge"
                  ? "too large"
                  : "whole file"}
          </button>
        {/if}
        {#if onOpenHistory && base}
          <button class="whole-btn shortcut-action" onclick={() => onOpenHistory(file.path)}>
            History {#if file.path === historyShortcutPath}<Kbd keys="h" />{/if}
          </button>
        {/if}
      </div>
      {:else}
        <div class="file-head-placeholder" style="height:{HEAD_H}px"></div>
      {/if}
      {#if !isCollapsed && fileEditor?.path === file.path}
        {#if fileEditor.phase === "loading"}
          <div class="file-editor-state" style="height:{fileEditor.bodyHeight}px">
            <span>loading full file…</span>
          </div>
        {:else if fileEditor.phase === "error"}
          <div class="file-editor-state" style="height:{fileEditor.bodyHeight}px">
            <div class="file-edit-error" role="alert">{fileEditor.error}</div>
          </div>
        {:else if fileEditor.phase === "editing"}
          <div class="file-editor" style="height:{fileEditor.bodyHeight}px">
            <div class="file-editor-body">
              <CodeEditor
                path={file.path}
                bind:content={fileEditor.content}
                initialLine={fileEditor.line}
                initialColumn={fileEditor.column}
                rowOffset={fileEditor.rowOffset}
                initialSelection={fileEditor.selection}
                layout={usesSplitLayout(file) ? "split" : "unified"}
                onFinish={finishFileEdit}
              />
            </div>
            {#if fileEditor.error}<div class="file-edit-error file-editor-overlay-error" role="alert">{fileEditor.error}</div>{/if}
          </div>
        {:else}
          <div class="file-editor file-edit-review">
            {#if fileEditSpan}
              <div class="file-edit-preview mono">
                <div class="file-edit-hunk">@@ -{fileEditSpan.oldStart},{fileEditSpan.oldCount} +{fileEditSpan.newStart},{fileEditSpan.newCount} @@</div>
                {#if fileEditSpan.beforeContext !== null}<div class="file-edit-context"> {fileEditSpan.beforeContext}</div>{/if}
                {#each fileEditSpan.removed as line}<div class="file-edit-removed">-{line}</div>{/each}
                {#if fileEditSpan.newlineChanged}<div class="file-edit-removed">- {fileEditSpan.oldEndsWithNewline ? "ends with newline" : "no trailing newline"}</div>{/if}
                {#each fileEditSpan.added as line}<div class="file-edit-added">+{line}</div>{/each}
                {#if fileEditSpan.newlineChanged}<div class="file-edit-added">+ {fileEditSpan.newEndsWithNewline ? "ends with newline" : "no trailing newline"}</div>{/if}
                {#if fileEditSpan.afterContext !== null}<div class="file-edit-context"> {fileEditSpan.afterContext}</div>{/if}
              </div>
            {/if}
            <label class="file-edit-message">
              <span>
                Commit message
                {#if fileEditor.suggestionPhase === "generating"}<span class="hint">Generating with Haiku…</span>{/if}
              </span>
              <input
                bind:value={fileEditor.message}
                maxlength="200"
                placeholder={fileEditor.suggestionPhase === "generating" ? "Generating…" : ""}
                disabled={fileEditor.phase === "committing"}
              />
              {#if fileEditor.suggestionError}
                <span class="file-edit-suggestion-error">
                  {fileEditor.suggestionError}
                  {#if fileEditor.suggestionCode === "omp-auth"}
                    <button class="reset-link" type="button" onclick={() => openSetup("omp-anthropic", "omp")}>Connect Anthropic</button>
                  {/if}
                  <button class="reset-link" type="button" onclick={suggestCommitMessage}>Retry</button>
                </span>
              {/if}
            </label>
            {#if fileEditor.error}
              <div class="file-edit-error" role="alert">{fileEditor.error}</div>
            {/if}
            <div class="file-editor-actions">
              <button class="cbtn ghost" disabled={fileEditor.phase === "committing"} onclick={returnToFileEdit}>Back</button>
              <button class="cbtn primary" disabled={fileEditor.phase === "committing" || !fileEditor.message.trim()} onclick={commitFileEdit}>
                {fileEditor.phase === "committing" ? "Committing…" : "Commit to PR"}
              </button>
              <button class="cbtn ghost" disabled={fileEditor.phase === "committing"} onclick={discardFileEdit}>Ignore changes</button>
            </div>
          </div>
        {/if}
      {/if}
      {#if !isCollapsed}
      <div class="file-diff-content" hidden={fileEditor?.path === file.path}>
        {#if !hotPaths.has(file.path) || file.hydrated === false}
        <div style="height:{fileHeight(file, false, whole) - HEAD_H}px"></div>
      {:else if file.isUnchangedRename}
        <div class="file-message">File renamed without changes.</div>
      {:else if file.isBinary}
        <div class="binary">Binary file not shown</div>
      {:else if whole?.status === "ready"}
        <div
          class="hunks mono"
          class:split={usesSplitLayout(file)}
          onmousemove={(e) => definitionHover.onMouseMove(e, e.target.closest(".hunks"))}
          onmouseleave={definitionHover.onMouseLeave}
          onmousedown={(e) => onCodeMouseDown(e, file)}
          oncontextmenu={(event) => onEditContextMenu(event, file)}
        >
          {@render diffRows(file, whole.rows, null)}
        </div>
      {:else}
        <div
          class="hunks mono"
          class:split={usesSplitLayout(file)}
          onmousemove={(e) => definitionHover.onMouseMove(e, e.target.closest(".hunks"))}
          onmouseleave={definitionHover.onMouseLeave}
          onmousedown={(e) => onCodeMouseDown(e, file)}
          oncontextmenu={(event) => onEditContextMenu(event, file)}
        >
          {#each file.hunks as hunk, hi}
            {@const key = gapKey(file, hi)}
            {@const gap = gapRows.get(key)}
            {@const gapFile = gapFiles.get(file.path)}
            {@const expandable = !file.isNew && gapHasMore(file, hi, gap, gapFile?.lineCount)}
            {@const loading = gapFile?.status === "loading"}
            {#if expandable || !Array.isArray(gap)}
              <button
                class="hunk-head"
                data-event="expand-hunk"
                class:expandable
                data-hunk-index={hi}
                disabled={!expandable || loading}
                aria-label={expandable ? "Expand up to 70 more lines above" : undefined}
                onclick={() => expandGap(file, hi)}
              >
                <span class="ln"></span><span class="ln"></span>
                <span class="hunk-label">{hunk.range}{hunk.context ? " " + hunk.context : ""}</span>
                {#if expandable}<span class="hunk-expand">{loading ? "loading…" : "expand more ↑"}</span>{/if}
              </button>
            {/if}
            {#if Array.isArray(gap)}
              {@render diffRows(file, gap, null)}
            {/if}
            {@render diffRows(file, hunk.rows, hi)}
          {/each}
          {#if !file.isNew && !file.isDeleted}
            {@const tailIndex = file.hunks.length}
            {@const tailGap = gapRows.get(gapKey(file, tailIndex))}
            {@const tailFile = gapFiles.get(file.path)}
            {@const tailExpandable = gapHasMore(file, tailIndex, tailGap, tailFile?.lineCount)}
            {#if Array.isArray(tailGap)}
              {@render diffRows(file, tailGap, null)}
            {/if}
            {#if tailExpandable}
              <button
                class="hunk-head expandable"
                data-hunk-index={tailIndex}
                disabled={tailFile?.status === "loading"}
                aria-label="Expand up to 70 more lines below"
                onclick={() => expandGap(file, tailIndex)}
              >
                <span class="ln"></span><span class="ln"></span>
                <span class="hunk-expand">{tailFile?.status === "loading" ? "loading…" : "expand more ↓"}</span>
              </button>
            {/if}
          {/if}
        </div>
      {/if}
      </div>
    {/if}
    </section>
  {/each}
  {#if tailStart < files.length}
    <div style="height:{tailHeight}px"></div>
  {/if}
  {#if editMenu}
    <div
      class="edit-context-menu"
      bind:this={editMenuNode}
      role="menu"
      aria-label="Diff actions"
      style="left:{editMenu.x}px;top:{editMenu.y}px"
      oncontextmenu={(event) => event.preventDefault()}
    >
      {#if editMenu.canEdit}
        <button role="menuitem" use:focusOnMount onclick={startContextEdit}>Edit here</button>
        {#if editMenu.changeRow}<button role="menuitem" onclick={startContextRevertChange}>Revert change</button>{/if}
        {#if editMenu.canRevertFile}<button role="menuitem" onclick={startContextRevertFile}>Revert file</button>{/if}
      {:else if editMenu.changeRow}
        <button role="menuitem" use:focusOnMount onclick={startContextRevertChange}>Revert change</button>
        {#if editMenu.canRevertFile}<button role="menuitem" onclick={startContextRevertFile}>Revert file</button>{/if}
      {:else if editMenu.canRevertFile}
        <button role="menuitem" use:focusOnMount onclick={startContextRevertFile}>Revert file</button>
      {/if}
    </div>
  {/if}
</div>

<style>
  .diff {
    min-width: 0;
    max-width: 100%;
  }
  .file {
    border: 0;
    border-radius: 8px;
    margin-bottom: 16px;
    background: var(--panel);
    min-width: 0;
    max-width: 100%;
    content-visibility: auto;
    contain-intrinsic-size: auto 400px;
  }
  .file-head-row {
    display: flex;
    align-items: stretch;
    background: var(--panel-raised);
    border-bottom: 1px solid var(--border);
    border-radius: 7px 7px 0 0;
    position: sticky;
    top: 0;
    z-index: 5;
  }
  .file-head {
    display: flex;
    align-items: center;
    gap: 10px;
    flex: 1;
    min-width: 0;
    padding: 8px 12px;
    background: none;
    border: none;
    font-size: 12.5px;
    color: inherit;
    text-align: left;
    cursor: pointer;
  }
  .file-head:hover {
    background: var(--hunk-hover);
  }
  .viewed-btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex: none;
    min-height: 26px;
    padding: 0 8px;
    border: none;
    border-left: 1px solid var(--border);
    border-radius: 0;
    color: var(--text-dim);
    font-size: 11px;
    cursor: pointer;
  }
  .viewed-check {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 14px;
    height: 14px;
    border: 1px solid var(--border-hover);
    border-radius: 3px;
    color: var(--ready);
    font-size: 10px;
    font-weight: 700;
  }
  .viewed-btn.active .viewed-check {
    border-color: color-mix(in srgb, var(--ready) 55%, var(--border));
    background: color-mix(in srgb, var(--ready) 12%, transparent);
  }
  .whole-btn {
    flex: none;
    background: none;
    border: none;
    border-left: 1px solid var(--border);
    color: var(--text-dim);
    font-size: 11.5px;
    padding: 0 12px;
    cursor: pointer;
  }
  .shortcut-action {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
  }
  .whole-btn:hover:not(:disabled) {
    background: var(--hunk-hover);
    color: var(--text);
  }
  .whole-btn:disabled {
    cursor: default;
    color: var(--text-faint);
  }
  .rename-paths {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .rename-paths .file-path {
    flex: 1 1 0;
  }
  .rename-arrow {
    flex: none;
    color: var(--text-faint);
  }
  .file-path {
    flex: 0 1 auto;
    min-width: 0;
    color: var(--text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    direction: rtl;
    text-align: left;
  }
  .path-copy {
    flex: none;
    display: inline-flex;
    align-items: center;
    font-size: 11px;
    color: var(--text-faint);
    cursor: pointer;
  }
  .path-copy:hover {
    color: var(--text);
  }
  .path-copy svg {
    width: 13px;
    height: 13px;
  }
  .file-stat {
    flex: none;
    margin-left: auto;
    display: flex;
    gap: 8px;
    align-items: center;
    font-size: 12px;
  }
  .file-stat .new {
    color: var(--ready);
  }
  .file-stat .renamed {
    color: var(--text-dim);
  }
  .file-stat .add {
    color: var(--ready);
  }
  .file-stat .del {
    color: var(--fail);
  }
  .binary,
  .file-message {
    padding: 14px 16px;
    color: var(--text-faint);
    font-size: 12.5px;
  }
  .file-edit-btn {
    color: var(--text-faint);
  }
  .file-editor {
    position: relative;
    min-width: 0;
    background: var(--panel);
  }
  .file-editor-state {
    box-sizing: border-box;
    padding: 12px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    background: var(--panel);
  }
  .file-editor-body {
    display: flex;
    width: 100%;
    height: 100%;
    min-width: 0;
    overflow: hidden;
    background: var(--panel);
  }
  .file-editor-actions {
    display: flex;
    gap: 8px;
  }
  .file-editor-header-actions {
    align-items: center;
    flex: none;
    padding: 0 8px;
    border-left: 1px solid var(--border);
  }
  .file-editor-overlay-error {
    position: absolute;
    right: 10px;
    bottom: 10px;
    z-index: 2;
    max-width: min(520px, calc(100% - 20px));
    padding: 6px 8px;
    border-radius: 6px;
    background: var(--panel-raised);
  }
  .file-edit-review {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 12px;
  }
  .file-edit-preview {
    max-height: 260px;
    overflow: auto;
    border: 1px solid var(--border);
    border-radius: 7px;
    background: var(--code-block-bg);
    font-size: 12px;
    line-height: 1.6;
    white-space: pre;
  }
  .file-edit-preview > div {
    padding: 1px 10px;
  }
  .file-edit-hunk,
  .file-edit-context {
    color: var(--text-faint);
  }
  .file-edit-hunk {
    border-bottom: 1px solid var(--border-soft);
  }
  .file-edit-removed {
    background: var(--del-bg);
    color: var(--code-fg);
  }
  .file-edit-added {
    background: var(--add-bg);
    color: var(--code-fg);
  }
  .file-edit-message {
    display: flex;
    flex-direction: column;
    gap: 5px;
    color: var(--text-dim);
    font-size: 12px;
  }
  .file-edit-message input {
    min-width: 0;
    padding: 7px 8px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--panel);
    color: var(--text);
    font: inherit;
  }
  .file-edit-message input:focus {
    outline: none;
    border-color: var(--link);
    box-shadow: 0 0 0 3px var(--focus-ring);
  }
  .file-edit-suggestion-error {
    color: var(--fail);
    font-size: 12px;
  }
  .file-edit-message > span:first-child {
    display: flex;
    justify-content: space-between;
    gap: 12px;
  }
  .file-edit-error {
    color: var(--fail);
    font-size: 12px;
  }
  .edit-context-menu {
    position: fixed;
    z-index: 100;
    min-width: 124px;
    padding: 4px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--panel-raised);
    box-shadow: var(--shadow-sm);
  }
  .edit-context-menu button {
    width: 100%;
    padding: 6px 9px;
    border: 0;
    border-radius: 5px;
    background: transparent;
    color: var(--text);
    font-size: 12px;
    text-align: left;
    cursor: pointer;
  }
  .edit-context-menu button:hover,
  .edit-context-menu button:focus-visible {
    outline: none;
    background: var(--hunk-hover);
  }
  .file-diff-content {
    display: contents;
  }
  .file-diff-content[hidden] {
    display: none;
  }
  .hunks {
    min-width: 0;
    max-width: 100%;
    font-family: var(--code-font);
    font-size: var(--diff-font-size);
    line-height: 1.6;
    /* horizontal only: a scroller that can also move vertically by a subpixel
       latches touch pans on iOS and the page stops scrolling */
    overflow: auto hidden;
    overscroll-behavior-x: contain;
  }
  .hunk-head {
    display: flex;
    align-items: center;
    width: 100%;
    background: var(--code-block-bg);
    color: var(--text-faint);
    border: none;
    border-top: 1px solid var(--border-soft);
    border-bottom: 1px solid var(--border-soft);
    font: inherit;
    text-align: left;
    cursor: default;
  }
  .hunk-head.expandable {
    cursor: pointer;
  }
  .hunks > .hunk-head:first-child {
    border-top: 0;
  }
  .hunk-head.expandable:hover {
    background: var(--hunk-hover);
    color: var(--text-dim);
  }
  .hunk-label {
    padding: 2px 8px;
    white-space: pre;
  }
  .hunk-expand {
    margin-left: auto;
    padding: 2px 10px;
    font-size: 10.5px;
    letter-spacing: 0.04em;
    color: var(--text-faint);
    opacity: 0;
  }
  .hunk-head.expandable:hover .hunk-expand {
    opacity: 1;
  }
  .line {
    display: flex;
    min-width: 100%;
    white-space: pre;
    position: relative;
  }
  .split-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    min-width: 900px;
  }
  .hunks.split .hunk-head,
  .hunks.split .inline-threads,
  .hunks.split .inline-compose {
    min-width: 900px;
  }
  .split-cell.line {
    min-width: 0;
  }
  .split-cell.left {
    border-right: 1px solid var(--border-soft);
  }
  .split-cell.empty {
    background: var(--code-block-bg);
  }
  .add-comment {
    position: absolute;
    left: 2px;
    top: 1px;
    width: 18px;
    height: 18px;
    display: none;
    align-items: center;
    justify-content: center;
    padding: 0;
    border: none;
    border-radius: 4px;
    background: var(--link);
    color: #fff;
    font-size: 14px;
    line-height: 1;
    cursor: pointer;
    z-index: 2;
  }
  .line:hover .add-comment,
  .add-comment.active {
    display: flex;
  }
  .add-comment:hover:not(.disabled) {
    filter: brightness(1.12);
  }
  .add-comment.disabled {
    background: var(--text-faint);
    cursor: default;
    opacity: 0.7;
  }
  .line.comment-selected {
    box-shadow: inset 3px 0 var(--link);
  }
  .line.add {
    background: var(--add-bg);
  }
  .line.del {
    background: var(--del-bg);
  }
  .line.ws-only {
    border-left: 2px solid var(--border);
  }
  .ln {
    flex: none;
    width: 46px;
    padding: 0 8px;
    text-align: right;
    color: var(--text-faint);
    user-select: none;
    background: var(--ln-tint);
  }
  .sign {
    flex: none;
    width: 20px;
    text-align: center;
    user-select: none;
  }
  .line.add .sign {
    color: var(--add-gutter);
  }
  .line.del .sign {
    color: var(--del-gutter);
  }
  .code {
    flex: 1;
    padding-right: 16px;
    color: var(--text);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    word-break: normal;
    min-width: 0;
  }
  .line.add .code,
  .line.del .code {
    color: var(--code-fg);
  }
  .line.add .code .intra {
    background: var(--add-bg-intra);
  }
  .line.del .code .intra {
    background: var(--del-bg-intra);
  }
  .inline-threads {
    min-width: 0;
    max-width: 100%;
    padding: 8px 16px 8px 66px;
    background: var(--inline-thread-bg);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .inline-compose {
    min-width: 0;
    max-width: 100%;
    padding: 8px 16px 8px 66px;
    background: var(--inline-thread-bg);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .compose {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .compose textarea {
    width: 100%;
    resize: vertical;
    min-height: 54px;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 6px;
    color: var(--text);
    font-size: 12.5px;
    padding: 8px;
  }
  .compose textarea:focus {
    outline: none;
    border-color: var(--text-faint);
  }
  .compose-actions {
    display: flex;
    gap: 8px;
  }
  .cbtn {
    background: var(--panel-raised);
    border: 1px solid var(--border);
    border-radius: 6px;
    color: var(--text);
    font-size: 12px;
    padding: 5px 12px;
    cursor: pointer;
  }
  .cbtn:hover:not(:disabled) {
    border-color: var(--text-faint);
  }
  .cbtn:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .cbtn.ghost {
    background: none;
    color: var(--text-dim);
  }
  .cbtn.primary {
    background: var(--link);
    box-shadow: var(--shadow-control-filled);
    color: var(--on-brand);
  }
  .ip {
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--panel);
    padding: 8px 10px;
  }
  .ip-head {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 12px;
    margin-bottom: 4px;
  }
  .ip-author {
    color: var(--text);
    font-weight: 600;
  }
  .ip-error {
    color: var(--fail);
    font-size: 11.5px;
    margin-bottom: 4px;
  }
  .draft-label {
    color: var(--link);
    font-weight: 600;
  }
  .stale-draft-note {
    color: var(--warn);
    font-size: 11.5px;
  }

  .file {
    border: 0;
    border-radius: 8px;
    margin-bottom: 24px;
    box-shadow: var(--shadow-surface);
    overflow: visible;
  }
  .file-head-row {
    min-height: 40px;
    align-items: center;
    padding: 3px 4px;
    background: color-mix(in srgb, var(--surface) 62%, transparent);
    border-color: var(--border-soft);
    border-radius: 7px 7px 0 0;
  }
  .file.collapsed .file-head-row {
    border-bottom: 0;
    border-radius: 8px;
  }
  .file-head {
    min-height: 32px;
    padding: 0 10px;
    border-radius: 8px;
    font-family: var(--sans);
    font-size: 13px;
    font-weight: 500;
    letter-spacing: 0;
  }
  .whole-btn,
  .viewed-btn {
    min-height: 28px;
    margin: 0 1px;
    padding: 0 10px;
    border: 0;
    border-radius: 999px;
    background: transparent;
    font-family: var(--sans);
    font-size: 12px;
    font-weight: 500;
  }
  @media (hover: hover) and (pointer: fine) {
    .file-head:hover,
    .whole-btn:hover:not(:disabled),
    .viewed-btn:hover {
      background: var(--ghost-hover);
      color: var(--text);
    }
  }
  .file-head:active,
  .whole-btn:active:not(:disabled),
  .viewed-btn:active {
    transform: none;
    background: var(--ghost-pressed);
  }
  @media (max-width: 700px), (pointer: coarse) and (max-height: 500px) {
    .file-head-row {
      position: static;
      flex-wrap: wrap;
      padding: 0;
      background: var(--panel);
    }
    .file-head {
      flex: 1 0 100%;
      min-height: 44px;
      padding-inline: 10px;
      border-bottom: 1px solid var(--border-soft);
      border-radius: 7px 7px 0 0;
    }
    .file-head-row > .whole-btn,
    .file-head-row > .viewed-btn {
      flex: 1 1 0;
      min-height: 44px;
      margin: 0;
      padding-inline: 8px;
      border-radius: 0;
    }
    .file-head-row > .whole-btn + .whole-btn,
    .file-head-row > .viewed-btn + .whole-btn,
    .file-head-row > .whole-btn + .viewed-btn {
      border-left: 1px solid var(--border-soft);
    }
    .file.collapsed .file-head {
      border-bottom: 0;
      border-radius: 7px;
    }
    .file.collapsed .file-head-row > :not(.file-head) {
      display: none;
    }
    .viewed-label {
      display: inline;
    }
    .file-head-row :global(.kbd) {
      display: none;
    }
    .hunks {
      font-size: var(--diff-font-size);
      line-height: 1.55;
      -webkit-overflow-scrolling: touch;
    }
    .hunk-head,
    .line {
      width: max-content;
      min-width: 100%;
    }
    .code {
      flex: none;
      min-width: 0;
      padding-right: 12px;
      white-space: pre;
      overflow-wrap: normal;
      word-break: normal;
    }
    .ln {
      position: sticky;
      left: 0;
      z-index: 3;
      box-sizing: border-box;
      width: 24px;
      padding-inline: 1px;
      background: var(--panel);
      font-size: 0.78em;
    }
    .ln + .ln {
      left: 24px;
    }
    .sign {
      position: sticky;
      left: 48px;
      z-index: 3;
      width: 14px;
      background: var(--panel);
    }
    .line.add .ln,
    .line.add .sign {
      background: var(--add-bg);
    }
    .line.del .ln,
    .line.del .sign {
      background: var(--del-bg);
    }
    .inline-threads,
    .inline-compose {
      width: calc(var(--general-width) - 16px);
      max-width: none;
      min-width: 0;
      padding: 8px;
    }
  }
  .hunk-head {
    background: var(--code-block-bg);
  }
  .compose textarea {
    background: var(--panel);
    border-color: var(--border);
    border-radius: 8px;
  }
  .compose textarea:focus {
    border-color: var(--link);
    box-shadow: 0 0 0 3px var(--focus-ring);
  }
  .cbtn {
    min-height: 32px;
    padding: 0 13px;
    border: 0;
    border-radius: 999px;
    background: var(--surface);
    box-shadow: var(--shadow-control-outlined);
    font-family: var(--sans);
    font-size: 14px;
    font-weight: 500;
  }
  .cbtn.ghost {
    background: transparent;
    box-shadow: none;
    color: var(--text);
  }
  .cbtn:disabled {
    background: var(--disabled-bg);
    box-shadow: none;
    color: var(--disabled-fg);
    opacity: 1;
  }
  .cbtn.primary:disabled {
    background: var(--brand-disabled);
    color: var(--on-brand);
  }
  @media (hover: hover) and (pointer: fine) {
    .cbtn:hover:not(:disabled) {
      background: var(--surface-hover);
      border-color: transparent;
    }
    .cbtn.ghost:hover:not(:disabled) {
      background: var(--ghost-hover);
    }
    .cbtn.primary:hover:not(:disabled) {
      background: var(--brand-hover);
    }
  }
  .cbtn:active:not(:disabled),
  .whole-btn:active:not(:disabled) {
    transform: scale(0.99);
  }
  .ip {
    border-color: var(--border-soft);
    border-radius: 8px;
    box-shadow: none;
  }
</style>
