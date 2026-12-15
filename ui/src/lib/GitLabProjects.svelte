<script>
  import { repositoryKey, isGitLab } from "../../../shared/repository.ts";
  import { fetchOnboardingRepos, gitlabAccount } from "./api.js";

  let { selected, onAdd } = $props();
  let open = $state(false);
  let account = $state(null);
  let projects = $state([]);
  let token = $state("");
  let project = $state("");
  let busy = $state(false);
  let error = $state("");

  async function connect(action) {
    if (busy) return;
    busy = true;
    error = "";
    try {
      account = await gitlabAccount(action);
      projects = account.login ? await fetchOnboardingRepos("gitlab") : [];
    } catch (e) {
      error = e.message;
    } finally {
      token = "";
      busy = false;
    }
  }

  function add(value) {
    const host = account?.host ?? "gitlab.com";
    try {
      const path = value.trim().replace(/^https:\/\//i, "");
      if (value.includes("://") && !path.startsWith(`${host}/`)) throw new Error();
      const key = repositoryKey(path.startsWith(`${host}/`) ? path : `${host}/${path}`);
      if (!isGitLab(key) || !key.startsWith(`${host}/`)) throw new Error();
      if (!selected.includes(key)) onAdd(key);
      error = "";
      project = "";
    } catch {
      error = `Enter a project on ${host}, including its group.`;
    }
  }
</script>

<details bind:open ontoggle={() => { if (open && !account) connect(); if (!open) token = ""; }}>
  <summary>GitLab projects</summary>
  {#if account?.login}
    <div class="row"><span>{account.host} · @{account.login}</span>
      {#if !account.managed}<button type="button" disabled={busy} onclick={() => connect(null)}>Disconnect</button>{/if}
    </div>
  {:else if !account?.managed}
    <p>Browse public projects in All PRs, or connect for your inbox and private projects.</p>
    <div class="row">
      <input type="password" aria-label="GitLab access token" placeholder="GitLab access token" autocomplete="off" bind:value={token} onkeydown={(e) => { if (e.key === "Enter") { e.preventDefault(); if (token.trim()) connect(token.trim()); } }} />
      <button type="button" disabled={busy || !token.trim()} onclick={() => connect(token.trim())}>Connect</button>
    </div>
    <p>Use an <a href={`https://${account?.host ?? "gitlab.com"}/-/user_settings/personal_access_tokens`} target="_blank" rel="noreferrer">access token</a> with <code>api</code> for reviews or <code>read_api</code> for reading. Saved on the Cockpit server.</p>
  {/if}
  {#if projects.length}
    <select aria-label="Add a GitLab project" disabled={busy} onchange={(e) => { add(e.currentTarget.value); e.currentTarget.value = ""; }}>
      <option value="" disabled selected>Add a recent project…</option>
      {#each projects as item (item.nameWithOwner)}
        <option value={item.nameWithOwner} disabled={selected.includes(item.nameWithOwner)}>{item.nameWithOwner}</option>
      {/each}
    </select>
  {/if}
  <div class="row">
    <input aria-label="GitLab project path" placeholder="group/subgroup/project" bind:value={project} spellcheck="false" autocomplete="off" onkeydown={(e) => { if (e.key === "Enter") { e.preventDefault(); add(project); } }} />
    <button type="button" disabled={busy || !project.trim()} onclick={() => add(project)}>Add project</button>
  </div>
  {#if busy}<p role="status">Checking GitLab…</p>{/if}
  {#if error}<p role="alert">{error}</p>{/if}
</details>

<style>
  details { margin: 10px 0; min-width: 0; font-size: 13px; }
  summary, button { cursor: pointer; }
  summary { color: var(--link); font-weight: 500; }
  .row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: 10px 0; }
  input, select, button { color: inherit; background: var(--panel); font: inherit; border: 1px solid var(--border); padding: 7px 10px; border-radius: 6px; }
  select { width: 100%; }
  input { flex: 1; min-width: 150px; }
  button:hover:not(:disabled) { background: var(--hover); }
  button:disabled { opacity: 0.55; cursor: default; }
  p { color: var(--text-dim); margin: 6px 0; }
  [role=alert] { color: var(--red); }
</style>
