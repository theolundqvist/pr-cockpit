<script>
  import { reviewFeatures } from "../../../shared/repository.ts";
  import ActionStatusIcon from "./ActionStatusIcon.svelte";
  import ActionsView from "./ActionsView.svelte";
  import { actionsRunDestination, isMissingActionRunError } from "./githubLinks.js";
  import { prefetchRepoRun, rememberedActionRun, rememberActionRun } from "./actionPrefetch.js";
  import { fetchRepoActions, rerunFailedActionJobs } from "./api.js";
  import { isTypingTarget } from "./dom.js";

  let { repo, runId } = $props();

  let run = $state(null);
  let loading = $state(true);
  let error = $state("");
  let canRerunFailed = $state(false);
  let rerunPending = $state(false);
  let rerunError = $state("");
  let refreshRevision = $state(0);

  function runHref(nextRun) {
    return actionsRunDestination(nextRun.repo, nextRun.id, true);
  }

  async function rerunFailed(runToRerun) {
    if (rerunPending) return null;
    rerunPending = true;
    rerunError = "";
    try {
      const result = await rerunFailedActionJobs(runToRerun.repo, runToRerun.id);
      run = result.run;
      rememberActionRun(run);
      refreshRevision++;
      return result;
    } catch (nextError) {
      rerunError = nextError instanceof Error ? nextError.message : String(nextError);
      throw nextError;
    } finally {
      rerunPending = false;
    }
  }

  $effect(() => {
    const key = `${repo}:${runId}`;
    const controller = new AbortController();
    const remembered = rememberedActionRun(repo, runId);
    loading = !remembered;
    run = remembered;
    if (remembered) prefetchRepoRun(remembered);
    void fetchRepoActions({ repo: [repo], runId }, controller.signal).then(
      (snapshot) => {
        if (key !== `${repo}:${runId}`) return;
        run = snapshot.selectedRun ?? remembered;
        if (run) {
          rememberActionRun(run);
          prefetchRepoRun(run);
        } else {
          error = "Workflow run not found";
          window.open(actionsRunDestination(repo, runId, false), "_blank", "noopener,noreferrer");
        }
      },
      (nextError) => {
        if (controller.signal.aborted) return;
        error = nextError instanceof Error ? nextError.message : String(nextError);
        if (!run && isMissingActionRunError(nextError)) window.open(actionsRunDestination(repo, runId, false), "_blank", "noopener,noreferrer");
      },
    ).finally(() => {
      if (!controller.signal.aborted) loading = false;
    });
    return () => controller.abort();
  });

  $effect(() => {
    function onKey(event) {
      if (event.metaKey || event.ctrlKey || event.altKey || isTypingTarget(event.target)) return;
      if (event.key === "o" && run?.htmlUrl) {
        window.open(run.htmlUrl, "_blank", "noopener");
        event.preventDefault();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });
</script>

<div class="page">
  <a class="back-link" href="#/actions">
    <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m10 3-5 5 5 5"></path></svg>
    Back to Actions
  </a>

  {#if loading}
    <div class="state">Loading workflow run…</div>
  {:else if error || !run}
    <div class="state error">Couldn’t load workflow run: {error}</div>
  {:else}
    <header class="run-header">
      <ActionStatusIcon status={run.status} conclusion={run.conclusion} />
      <div class="run-heading">
        <span class="ui-eyebrow">
          {run.workflowName}{run.runNumber ? ` · #${run.runNumber}` : ""}{run.attempt > 1 ? ` · attempt ${run.attempt}` : ""}
        </span>
        <h1>{run.displayTitle}</h1>
        <div class="run-meta">
          {#if run.event}<span>{run.event.replaceAll("_", " ")}</span>{/if}
          {#if run.actorLogin}<span>{run.actorLogin}</span>{/if}
          {#if run.headBranch}<span class="branch">{run.headBranch}</span>{/if}
          <span class="sha">{run.headSha.slice(0, 7)}</span>
        </div>
      </div>
      <div class="run-links">
        {#if run.prNumber}<a href={`#/pr/${run.repo}/${run.prNumber}`}>Open PR #{run.prNumber}</a>{/if}
        {#if run.htmlUrl}<a href={run.htmlUrl} target="_blank" rel="noopener noreferrer">Open run on {reviewFeatures(repo).service}</a>{/if}
        {#if canRerunFailed && run.status === "completed"}
          <button class="rerun-button" type="button" disabled={rerunPending} onclick={() => rerunFailed(run)}>
            {rerunPending ? "Re-running…" : "Re-run failed jobs"}
          </button>
        {/if}
        {#if rerunError}<span class="rerun-error" role="alert">{rerunError}</span>{/if}
      </div>
    </header>

    <ActionsView
      repo={run.repo}
      headSha={run.headSha}
      preferredRunId={run.id}
      preferredRunAttempt={run.attempt}
      active={true}
      startInOverview={false}
      fullHeight={true}
      {refreshRevision}
      {rerunPending}
      {rerunError}
      bind:canRerunFailed
      onRerunFailed={rerunFailed}
      onSelectRun={(nextRun) => {
        if (nextRun.id !== run.id) location.hash = runHref(nextRun);
      }}
    />
  {/if}
</div>

<style>
  .page { min-width: 0; height: 100%; overflow-y: auto; padding: 18px 32px 44px; }
  .back-link { display: inline-flex; height: 32px; align-items: center; gap: 5px; color: var(--text-faint); font-size: 11px; text-decoration: none; }
  .back-link:hover { color: var(--text); }
  .back-link svg { width: 14px; height: 14px; fill: none; stroke: currentColor; stroke-linecap: round; stroke-linejoin: round; stroke-width: 1.5; }
  .run-header { display: grid; min-height: 94px; margin-bottom: 18px; padding: 16px 0; grid-template-columns: 18px minmax(0, 1fr) auto; align-items: start; gap: 10px; border-top: 1px solid var(--border); border-bottom: 1px solid var(--border); }
  .run-heading { display: flex; min-width: 0; flex-direction: column; gap: 4px; }
  .ui-eyebrow { color: var(--text-faint); font-size: 11px; font-weight: 600; letter-spacing: .02em; }
  h1 { margin: 0; overflow: hidden; color: var(--text); font-size: 19px; font-weight: 650; text-overflow: ellipsis; white-space: nowrap; }
  .run-meta, .run-links { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 12px; color: var(--text-faint); font-size: 11px; }
  .run-meta span + span::before { margin-right: 12px; color: var(--border-strong); content: "·"; }
  .branch, .sha { font-family: var(--mono); }
  .branch { color: var(--accent); }
  .run-links { justify-content: flex-end; }
  .run-links a { color: var(--accent); font-size: 12px; text-decoration: none; }
  .rerun-button { min-height: 28px; padding: 0 10px; border: 1px solid var(--border-strong); border-radius: 6px; color: var(--text-muted); background: var(--panel); font: 600 11px var(--sans); cursor: pointer; }
  .rerun-button:hover:not(:disabled) { color: var(--text); background: var(--panel-raised); }
  .rerun-button:disabled { opacity: .6; cursor: default; }
  .rerun-error { max-width: 300px; color: var(--fail); text-align: right; }
  .state { display: grid; min-height: 320px; place-items: center; color: var(--text-faint); font-size: 12px; }
  .state.error { color: var(--fail); }
  @media (max-width: 800px) {
    .run-header { grid-template-columns: 18px minmax(0, 1fr); }
    .run-links { grid-column: 2; justify-content: flex-start; }
  }
</style>
