<script>
  import { fetchReleaseStatus } from "./api.js";
  import { releaseRowLabel, releaseRowTime } from "../../../shared/releaseTime.js";

  let status = $state(null);
  let failed = $state(false);

  async function refresh() {
    try {
      const next = await fetchReleaseStatus();
      status = next.configured ? next : null;
      failed = false;
    } catch {
      failed = true;
    }
  }

  $effect(() => {
    document.documentElement.classList.add("release-overlay-page");
    document.body.classList.add("release-overlay-page");
    void refresh();
    const onOpen = () => void refresh();
    const onKeydown = (event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      location.hash = "#/release-status/close";
    };
    window.addEventListener("cockpit:open-release-status", onOpen);
    window.addEventListener("keydown", onKeydown);
    return () => {
      window.removeEventListener("cockpit:open-release-status", onOpen);
      window.removeEventListener("keydown", onKeydown);
      document.documentElement.classList.remove("release-overlay-page");
      document.body.classList.remove("release-overlay-page");
    };
  });
</script>

<div class="release-overlay" role="dialog" aria-label="Release status">
  {#if status}
    {#each status.rows.filter((row) => row.kind !== "item") as row}
      <svelte:element
        this={row.url ? "a" : "div"}
        class="row {row.kind}"
        href={row.url ? `#/release-status/open/${encodeURIComponent(row.url)}` : undefined}
        data-event="release-status-{row.kind}"
      >
        {#if row.light}<span class="dot {row.light}" class:stale={row.stale} aria-hidden="true"></span>{/if}
        <span class="label" title={releaseRowLabel(row)}>{row.label}</span>
        {#if releaseRowTime(row)}<span class="time">· {releaseRowTime(row)}</span>{/if}
      </svelte:element>
    {/each}
  {:else}
    <div class="row"><span class="dot unknown stale" aria-hidden="true"></span><span class="label">{failed ? "Release status unavailable" : "…"}</span></div>
  {/if}
</div>

<style>
  :global(html.release-overlay-page),
  :global(body.release-overlay-page) {
    overflow: hidden;
    background: transparent;
  }

  .release-overlay {
    display: grid;
    gap: 8px;
    box-sizing: border-box;
    width: calc(100vw - 16px);
    margin: 8px;
    padding: 12px 14px;
    border: 1px solid var(--border);
    border-radius: 12px;
    background: var(--panel);
    box-shadow: 0 12px 28px rgb(0 0 0 / 0.16), 0 2px 6px rgb(0 0 0 / 0.1);
    color: var(--text);
    font-family: var(--sans);
    font-size: 13px;
  }

  .row {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }

  .label {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .time {
    flex: none;
    margin-left: -4px;
    white-space: nowrap;
  }

  a.row {
    color: inherit;
    text-decoration: none;
  }

  a.row:hover .label,
  a.row:focus-visible .label {
    text-decoration: underline;
  }

  .row.signoff {
    padding-left: 16px;
    color: var(--review);
    font-weight: 600;
  }

  .dot {
    flex: none;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--text-faint);
  }

  .dot.green {
    background: var(--ready);
  }

  .dot.red {
    background: var(--fail);
  }

  .dot.running {
    background: var(--review);
  }

  .dot.stale {
    background: none;
    box-shadow: inset 0 0 0 1.5px var(--text-faint);
  }

  .dot.stale.green {
    box-shadow: inset 0 0 0 1.5px var(--ready);
  }

  .dot.stale.red {
    box-shadow: inset 0 0 0 1.5px var(--fail);
  }

  .dot.stale.running {
    box-shadow: inset 0 0 0 1.5px var(--review);
  }
</style>
