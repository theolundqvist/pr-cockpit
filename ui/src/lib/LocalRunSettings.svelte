<script>
  import { onMount } from "svelte";
  import { localRunError } from "./localRunError.js";

  // The running main process, not the installed preload version, grants this capability.
  const localRun = window.cockpitShell?.localRun;
  let settings = $state(null);
  let busy = $state(false);
  let error = $state("");
  let mounted = true;
  let projectLaunch = $derived(settings?.launchMode === "project");

  async function update(action) {
    busy = true;
    error = "";
    try {
      const next = await action();
      if (mounted) settings = next;
    } catch (cause) {
      if (mounted) error = localRunError(cause, "Could not update local run settings. Try again.");
    } finally {
      if (mounted) busy = false;
    }
  }

  onMount(() => {
    if (localRun) update(() => localRun.getSettings());
    return () => { mounted = false; };
  });
</script>

<svelte:window onfocus={() => { if (localRun && !busy) update(() => localRun.getSettings()); }} />

{#if localRun}
  <div class="local-settings">
    <label class="enable-row">
      <input class="check" type="checkbox" checked={settings?.enabled ?? false} disabled={busy || !settings}
        data-event="local-run-enable" onchange={(event) => update(() => localRun.setEnabled(event.currentTarget.checked))} />
      <span class="copy">
        <span class="title">Run PRs locally <span class="device">This device · saved immediately</span></span>
        <span class="hint">{projectLaunch ? "Use your chosen project folder on this computer and switch to the PR’s named branch. Local edits block switching or updating." : "Launch trusted PRs in a separate desktop development checkout. Your working folder stays untouched."}</span>
      </span>
    </label>
    {#if settings?.enabled}
      <div class="setup">
        <div class="project">
          <span>{settings.configured ? settings.projectName || "Project connected" : "Choose your project folder"}</span>
          <span class="hint">{settings.configured
            ? projectLaunch ? "Runs desktop:staging with your existing dependencies. Turning this off stops the local run." : "Ready for Run locally on same-repository PRs. Turning this off stops the local run."
            : projectLaunch ? "Choose the checkout you use in Terminal, with a desktop:staging script. Nothing runs until you confirm on a PR." : "Choose an existing checkout with a desktop:staging development script. Nothing runs until you confirm on a PR."}</span>
        </div>
        <button type="button" disabled={busy} data-event="local-run-configure" onclick={() => update(() => localRun.configure())}>
          {busy ? "Working…" : settings.configured ? "Change folder…" : "Choose folder…"}
        </button>
      </div>
    {/if}
    {#if error || settings?.error}
      <div class="error" role="alert">{error || settings.error}
        {#if !settings}<button type="button" disabled={busy} onclick={() => update(() => localRun.getSettings())}>Try again</button>{/if}
      </div>
    {/if}
  </div>
{/if}

<style>
  .local-settings { grid-column: 1 / -1; padding: 20px 0; border-top: 1px solid var(--border-soft); }
  .enable-row { display: flex; align-items: flex-start; gap: 10px; cursor: pointer; }
  .check { appearance: none; position: relative; width: 36px; height: 21px; margin: 0; flex: none; border: 0; border-radius: 999px; background: var(--switch-unchecked); cursor: pointer; }
  .check::after { content: ""; position: absolute; top: 2px; left: 2px; width: 17px; height: 17px; border-radius: 50%; background: var(--switch-thumb); box-shadow: var(--shadow-control-hairline); }
  .check:checked { background: var(--link); }
  .check:checked::after { transform: translateX(15px); }
  .check:disabled { opacity: .6; cursor: default; }
  .check:focus-visible { outline: 2px solid var(--link); outline-offset: 3px; }
  .copy, .project { display: grid; gap: 5px; min-width: 0; }
  .title { color: var(--text); font-size: 14px; line-height: 21px; font-weight: 400; }
  .device { margin-left: 6px; color: var(--text-faint); font-size: 11px; font-weight: 400; }
  .hint { color: var(--text-dim); font-size: 12px; line-height: 1.5; }
  .setup { display: flex; gap: 18px; align-items: center; justify-content: space-between; padding: 16px 0 0 46px; }
  .project > span:first-child { font-size: 12px; overflow-wrap: anywhere; }
  button { flex-shrink: 0; min-height: 30px; padding: 5px 10px; border: 1px solid var(--border); border-radius: 6px; background: var(--panel); color: var(--text); font-size: 12px; cursor: pointer; }
  button:hover:not(:disabled) { background: var(--surface-hover); }
  button:disabled { opacity: .5; cursor: default; }
  .error { margin: 10px 0 0 46px; color: var(--fail); font-size: 12px; line-height: 1.5; }
  .error button { margin-left: 8px; }
  @media (max-width: 600px) { .setup { align-items: flex-start; flex-direction: column; gap: 10px; } }
</style>
