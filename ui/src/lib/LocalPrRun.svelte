<script>
  import { onMount } from "svelte";
  import { localRunError } from "./localRunError.js";

  let { repo, number, eligible = false } = $props();
  const localRun = window.cockpitShell?.localRun;
  const activeStates = new Set(["syncing", "installing", "starting", "running", "blocked"]);
  const labels = { stopped: "Stopped", syncing: "Syncing PR…", installing: "Installing dependencies…", starting: "Starting desktop…", running: "Running locally", blocked: "Needs attention", failed: "Could not run locally" };
  let settings = $state(null);
  let status = $state({ state: "stopped", followUpdates: false });
  let error = $state("");
  let pending = $state(false);
  let stopping = $state(false);
  let request = 0;
  let mounted = true;
  let eventVersion = 0;
  let samePr = $derived(status.repo === repo && status.number === number);
  let active = $derived(activeStates.has(status.state));
  let otherPr = $derived(active && !samePr && !!status.repo);
  let projectLaunch = $derived(settings?.launchMode === "project");
  let projectRun = $derived(status.checkoutMode === "project");
  let working = $derived(["syncing", "installing", "starting"].includes(status.state));

  $effect(() => {
    repo; number;
    error = "";
  });

  onMount(() => {
    let unsubscribe;
    let settingsRead = 0;
    async function refreshStoppedSettings() {
      const id = ++settingsRead;
      try {
        const next = await localRun.getSettings();
        if (!mounted || id !== settingsRead) return;
        settings = next;
        if (!next.enabled) { unsubscribe?.(); unsubscribe = undefined; }
      } catch (cause) {
        if (mounted && id === settingsRead) error = localRunError(cause, "Could not read local run settings. Reopen this PR to try again.");
      }
    }
    if (localRun) {
      (async () => {
        try {
          const next = await localRun.getSettings();
          if (!mounted) return;
          settings = next;
          // Disabled means no status subscription, polling, or runner work.
          if (!next.enabled) return;
          unsubscribe = localRun.onStatus((nextStatus) => {
            eventVersion += 1;
            if (!mounted) return;
            status = nextStatus;
            error = "";
            // Disabling or changing the project in another window emits stopped.
            // Re-read machine-local settings once, then detach if disabled.
            if (nextStatus.state === "stopped") refreshStoppedSettings();
          });
          const version = eventVersion;
          const initial = await localRun.status();
          if (mounted && version === eventVersion) status = initial;
        } catch (cause) {
          if (mounted) error = localRunError(cause, "Could not read the local run. Reopen this PR to try again.");
        }
      })();
    }
    return () => { mounted = false; request += 1; unsubscribe?.(); };
  });

  async function perform(action, isStop = false) {
    const id = ++request;
    const actionPr = `${repo}#${number}`;
    error = "";
    if (isStop) stopping = true;
    else pending = true;
    try {
      const next = await action();
      if (mounted && id === request) status = next;
    } catch (cause) {
      if (mounted && id === request && actionPr === `${repo}#${number}`) error = localRunError(cause, isStop ? "Could not stop the local run. Try Stop again." : "Could not update the local run. Try again.");
    } finally {
      if (mounted && id === request) { pending = false; stopping = false; }
    }
  }

  // Main owns the single native trust dialog, including the initially unchecked Follow option.
  function run() {
    perform(() => localRun.start({ repo, number, followUpdates: false, consent: true }));
  }
  function toggleFollow(event) {
    const next = event.currentTarget.checked;
    event.currentTarget.checked = status.followUpdates;
    perform(() => localRun.setFollow(next));
  }
</script>

{#if localRun && settings?.enabled && (eligible || samePr || otherPr)}
  <section class="local-run" aria-label="Local PR run">
    <div class="run-row">
      <svg class="desktop" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><rect x="2.5" y="3" width="15" height="10.5" rx="1.5" /><path d="M7 17h6M10 13.5V17" /></svg>
      {#if otherPr}
        <span class="run-copy">Local run: <a href={`#/pr/${status.repo}/${status.number}`} data-event="local-run-active-pr">{status.repo} #{status.number}</a><span class="muted">· {labels[status.state] || "On this device"}</span></span>
        <button type="button" class="stop" disabled={stopping} onclick={() => perform(() => localRun.stop(), true)}>{stopping ? "Stopping…" : "Stop"}</button>
      {:else if samePr && status.state !== "stopped"}
        <span class="run-copy" role="status">
          <span class="state" class:running={status.state === "running"} class:attention={status.state === "blocked" || status.state === "failed"}>
            <span class="dot" class:working aria-hidden="true"></span>{labels[status.state] || "Local run"}
          </span>
          {#if projectRun && status.branch}<span class="branch" title="Project branch">{status.branch}</span>{/if}
          {#if status.runningOid}<span class="revision" title="Running commit">{status.runningOid.slice(0, 7)}</span>{/if}
        </span>
        {#if status.state === "running"}
          <label class="follow"><input type="checkbox" checked={status.followUpdates} disabled={pending || stopping} data-event="local-run-follow" onchange={toggleFollow} />Follow updates</label>
        {/if}
        {#if (status.state === "blocked" || status.state === "failed") && eligible}
          <button type="button" disabled={pending || stopping} onclick={run}>Try again</button>
        {/if}
        <button type="button" class="stop" disabled={stopping} onclick={() => perform(() => localRun.stop(), true)}>{stopping ? "Stopping…" : "Stop"}</button>
      {:else if !settings.configured}
        <span class="run-copy">Run this PR on your device</span>
        <a class="setup-link" href="#/settings/general">Set up local runs</a>
      {:else}
        <span class="run-copy muted">{projectLaunch ? "Your project folder · this device" : "Desktop development · this device"}</span>
        <button type="button" disabled={pending || stopping || !eligible} onclick={run}>{pending ? "Starting…" : "Run locally"}</button>
        {#if pending}<button type="button" class="stop" disabled={stopping} onclick={() => perform(() => localRun.stop(), true)}>Stop</button>{/if}
      {/if}
    </div>
    {#if samePr && projectRun && status.state === "running" && status.includesLocalChanges}
      <p class="run-note">Local edits detected in your project folder.</p>
    {/if}
    {#if samePr && status.state !== "stopped" && (status.message || working)}
      <p class="run-note" class:failure={status.state === "blocked" || status.state === "failed"} role="status">{status.message || (projectRun ? "Using your chosen project folder. Local edits block branch changes." : status.state === "installing" ? "The first run can take a few minutes. You can keep reviewing while dependencies install." : "Preparing a separate checkout. Your working folder stays untouched.")}</p>
    {/if}
    {#if samePr && status.state === "blocked" && !projectRun}
      <p class="run-note">Choose your project again in <a href="#/settings/general" data-event="local-run-recovery-settings">Settings</a> to start fresh; existing files are kept.</p>
    {/if}
    {#if error}<p class="run-note failure" role="alert">{error}</p>{/if}
  </section>
{/if}

<style>
  .local-run { margin-top: 16px; padding-top: 12px; border-top: 1px solid var(--border-soft); }
  .run-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; font-size: 12px; }
  .desktop { width: 18px; height: 18px; flex-shrink: 0; color: var(--text-dim); }
  .run-copy { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; flex: 1; min-width: 160px; }
  .muted { color: var(--text-dim); }
  .state { display: inline-flex; gap: 6px; align-items: center; }
  .dot { width: 6px; height: 6px; border-radius: 50%; background: var(--text-faint); }
  .running .dot { background: var(--ready); }
  .attention { color: var(--review); }
  .attention .dot { background: currentColor; }
  .working { background: var(--review); }
  .branch { color: var(--text-dim); font-family: var(--mono); font-size: 11px; overflow-wrap: anywhere; min-width: 0; }
  .revision { color: var(--text-faint); font-family: var(--mono); font-size: 11px; }
  button { min-height: 28px; padding: 4px 10px; border: 1px solid var(--border); border-radius: 6px; color: var(--text); background: var(--panel); font-size: 12px; white-space: nowrap; cursor: pointer; }
  button:hover:not(:disabled) { background: var(--surface-hover); }
  button:disabled { opacity: .5; cursor: default; }
  .stop { color: var(--fail); }
  .follow { display: inline-flex; align-items: center; gap: 6px; color: var(--text-dim); cursor: pointer; }
  input { accent-color: var(--native-accent); margin: 0; }
  a { color: var(--link); text-decoration: none; }
  a:hover { text-decoration: underline; }
  .setup-link { padding-block: 5px; }
  .run-note { margin: 7px 0 0 28px; font-size: 12px; line-height: 1.5; color: var(--text-dim); overflow-wrap: anywhere; }
  .failure { color: var(--fail); }
</style>
