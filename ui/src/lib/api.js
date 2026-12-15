// index.html starts the first screen's reads before this bundle evaluates. Each is adopted
// once, and only during startup, so a view mounted later never renders a stale boot response.
const BOOT_READ_WINDOW_MS = 10_000;

function bootRead(path) {
  const reads = globalThis.__cockpitBootReads;
  const read = reads?.[path];
  if (!read) return null;
  delete reads[path];
  return performance.now() < BOOT_READ_WINDOW_MS ? read : null;
}

export async function fetchInbox(archived = false, q = null) {
  const params = new URLSearchParams();
  if (archived) params.set("archived", "1");
  if (q) params.set("q", q);
  const qs = params.toString();
  const res = await (qs ? fetch(`/api/inbox?${qs}`) : bootRead("/api/inbox") ?? fetch("/api/inbox"));
  if (!res.ok) throw new Error(`inbox ${res.status}`);
  return res.json();
}

export async function fetchRecentClosed() {
  const res = await fetch("/api/closed");
  if (!res.ok) throw new Error(`closed ${res.status}`);
  return res.json();
}

export async function fetchAllPrs(repos = []) {
  const params = new URLSearchParams();
  for (const repo of repos) params.append("repo", repo);
  const query = params.toString();
  const res = await fetch(`/api/all-prs${query ? `?${query}` : ""}`);
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error || `all PRs ${res.status}`);
  if (!Array.isArray(body?.prs)) throw new Error("Invalid all PRs response");
  return body;
}

export async function setArchived(repo, number, archived) {
  const res = await fetch("/api/archive", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ repo, number, archived }),
  });
  if (!res.ok) throw new Error(`archive ${res.status}`);
}

export async function reorderPr(repo, number, position) {
  const res = await fetch("/api/inbox/reorder", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ repo, number, position }),
  });
  if (!res.ok) throw new Error(`reorder ${res.status}`);
}

export async function setMergeApproval(repo, number, approved) {
  const res = await fetch(`/api/pr/${repo}/${number}/merge-approval`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ approved }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error || `merge approval ${res.status}`);
  return body.approvedForSafeMerge;
}

// Agents mark a PR ready for review through the CLI; the app can only withdraw the mark.
export async function clearReviewHandoff(repo, number) {
  const res = await fetch(`/api/pr/${repo}/${number}/review-handoff`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ready: false }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error || `review handoff ${res.status}`);
}

// Agents mark a PR merging through the CLI once Theo approved it; the app can only clear the mark.
export async function clearMergingMark(repo, number) {
  const res = await fetch(`/api/pr/${repo}/${number}/merging`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ merging: false }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error || `merging mark ${res.status}`);
}

// A stale tracked snapshot comes back immediately and flagged; `fresh` waits for its refresh.
// `prefetch` reads only what the server already holds locally: 204 (null here) when it has nothing.
export async function fetchPrDetailSnapshot(repo, number, { fresh = false, prefetch = false, view = true } = {}) {
  const params = new URLSearchParams();
  if (prefetch) params.set("prefetch", "1");
  else if (fresh) params.set("fresh", "1");
  if (!view) params.set("view", "0");
  const query = params.size ? `?${params}` : "";
  const res = await fetch(`/api/pr/${repo}/${number}${query}`, requestInit(null, prefetch));
  if (prefetch && res.status === 204) return null;
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error || `detail ${res.status}`);
  }
  return { detail: await res.json(), revalidating: res.headers.get("x-cockpit-revalidating") === "1" };
}

export async function fetchPrDetail(repo, number, { fresh = false, view = true } = {}) {
  return (await fetchPrDetailSnapshot(repo, number, { fresh, view })).detail;
}

export async function fetchPendingReview(repo, number) {
  const res = await fetch(`/api/pr/${repo}/${number}/pending-review`);
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error || `pending review ${res.status}`);
  return body;
}
function actionCommitQuery(sha, prefetch = false) {
  const params = new URLSearchParams();
  if (sha) params.set("sha", sha);
  if (prefetch) params.set("prefetch", "1");
  const query = params.toString();
  return query ? `?${query}` : "";
}

function requestInit(signal, prefetch) {
  return prefetch ? { signal, priority: "low" } : { signal };
}

export async function fetchActions(repo, number, sha = null, signal = null, prefetch = false) {
  const res = await fetch(`/api/pr/${repo}/${number}/actions${actionCommitQuery(sha, prefetch)}`, requestInit(signal, prefetch));
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error || `actions ${res.status}`);
  return body;
}
export async function fetchActionGraph(repo, number, sha = null, signal = null, prefetch = false) {
  const res = await fetch(`/api/pr/${repo}/${number}/actions/graph${actionCommitQuery(sha, prefetch)}`, requestInit(signal, prefetch));
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error || `action graph ${res.status}`);
  return body;
}

export async function fetchActionCommits(repo, number, signal = null, prefetch = false) {
  const res = await fetch(`/api/pr/${repo}/${number}/actions/commits${actionCommitQuery(null, prefetch)}`, requestInit(signal, prefetch));
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error || `action commits ${res.status}`);
  return body;
}


export async function fetchActionLog(repo, number, jobId, sha = null, signal = null, prefetch = false) {
  const res = await fetch(`/api/pr/${repo}/${number}/actions/jobs/${jobId}/log${actionCommitQuery(sha, prefetch)}`, requestInit(signal, prefetch));
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error || `action log ${res.status}`);
  return body;
}
export async function fetchRepoActions(filters = {}, signal = null) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== "") params.append(key, String(item));
      }
    } else if (value !== null && value !== undefined && value !== "") {
      params.set(key, String(value));
    }
  }
  const query = params.toString();
  const res = await fetch(`/api/actions/runs${query ? `?${query}` : ""}`, { signal });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const error = new Error(body?.error || `actions ${res.status}`);
    error.status = res.status;
    throw error;
  }
  return body;
}

export async function rerunFailedActionJobs(repo, runId) {
  const res = await fetch(`/api/actions/runs/${repo}/${runId}/rerun-failed-jobs`, { method: "POST" });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error || `re-run failed jobs ${res.status}`);
  return body;
}

export async function fetchRepoActionGraph(repo, headSha, signal = null) {
  const params = new URLSearchParams({ repo, headSha });
  const res = await fetch(`/api/actions/graph?${params}`, { signal });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error || `action graph ${res.status}`);
  return body;
}

export async function fetchRepoActionLog(repo, headSha, jobId, signal = null, prefetch = false) {
  const params = new URLSearchParams({ repo, headSha });
  if (prefetch) params.set("prefetch", "1");
  const res = await fetch(`/api/actions/jobs/${jobId}/log?${params}`, { signal });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error || `action log ${res.status}`);
  return body;
}



export async function fetchPrCommitStats(repo, number, testPattern, signal = null) {
  const params = new URLSearchParams({ testPattern: testPattern.source });
  const res = await fetch(`/api/pr/${repo}/${number}/commit-stats?${params}`, { signal });
  if (!res.ok) throw new Error(`commit-stats ${res.status}`);
  return res.json();
}

export async function fetchPrMedia(repo, number) {
  const res = await fetch(`/api/pr/${repo}/${number}/media`);
  if (!res.ok) throw new Error(`media ${res.status}`);
  return (await res.json()).media;
}

export async function fetchPrDetails(keys) {
  const res = await fetch(`/api/pr-details?keys=${encodeURIComponent(keys.join(","))}`);
  if (!res.ok) throw new Error(`pr-details ${res.status}`);
  return (await res.json()).details;
}

// Inbox rows for stored PRs only; keys the server holds nothing for are absent.
export async function fetchPrRows(keys) {
  const res = await fetch(`/api/pr-details?rows=1&keys=${encodeURIComponent(keys.join(","))}`);
  if (!res.ok) throw new Error(`pr-rows ${res.status}`);
  return res.json();
}

function diffRangeQuery(range, prefetch) {
  const params = new URLSearchParams();
  if (range?.base) params.set("base", range.base);
  if (range?.head) params.set("head", range.head);
  if (range?.mode) params.set("mode", range.mode);
  if (prefetch) params.set("prefetch", "1");
  return params.size ? `?${params}` : "";
}

function mirrorFailure(res, body, fallback) {
  const error = body?.error || `${fallback} (${res.status})`;
  if (res.status === 503 && body?.building === true) {
    return { ok: false, building: true, error, retryAfterMs: (Number(res.headers.get("retry-after")) || 5) * 1000 };
  }
  return { ok: false, building: false, status: res.status, error };
}

export async function fetchPrDiff(repo, number, range = null, signal = null, prefetch = false) {
  try {
    const res = await fetch(`/api/pr/${repo}/${number}/diff${diffRangeQuery(range, prefetch)}`, requestInit(signal, prefetch));
    if (prefetch && res.status === 204) return { ok: false, building: false, status: 204, error: "not available locally" };
    if (res.ok) return { ok: true, bytes: await res.arrayBuffer() };
    return mirrorFailure(res, await res.json().catch(() => null), "Diff request failed");
  } catch (error) {
    return { ok: false, building: false, error: error instanceof Error ? error.message : "Diff request failed" };
  }
}

// Paths the committed `linguist-generated` attributes mark generated for the same range and mode as
// the diff, pinned to its commits; answers a cold mirror the way the diff does.
export async function fetchGeneratedFiles(repo, number, range = null, signal = null, prefetch = false) {
  try {
    const res = await fetch(`/api/pr/${repo}/${number}/generated-files${diffRangeQuery(range, prefetch)}`, requestInit(signal, prefetch));
    if (prefetch && res.status === 204) return { ok: false, building: false, status: 204, error: "not available locally" };
    const body = await res.json().catch(() => null);
    if (res.ok && body?.status === "ok" && Array.isArray(body.paths)) return { ok: true, paths: body.paths };
    return mirrorFailure(res, body, "Generated files request failed");
  } catch (error) {
    return { ok: false, building: false, error: error instanceof Error ? error.message : "Generated files request failed" };
  }
}

export async function fetchConflictFiles(repo, number) {
  const res = await fetch(`/api/pr/${repo}/${number}/conflicts`);
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error || `conflict files ${res.status}`);
  return body.files;
}

export async function fetchConflictMerge(repo, number) {
  const res = await fetch(`/api/pr/${repo}/${number}/conflict-merge`);
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error || `conflict merge ${res.status}`);
  return body;
}

export async function fetchMutations(repo, number) {
  const res = await fetch(`/api/mutations?repo=${encodeURIComponent(repo)}&number=${number}`);
  if (!res.ok) throw new Error(`mutations ${res.status}`);
  return (await res.json()).mutations;
}

export async function enqueueMutation(repo, number, payload) {
  const res = await fetch("/api/mutations", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ repo, number, payload }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(body?.error || `enqueue mutation ${res.status}`);
  return body;
}

export async function retryMutation(id) {
  const res = await fetch(`/api/mutations/${id}/retry`, { method: "POST" });
  if (!res.ok) throw new Error(`retry mutation ${res.status}`);
}

export async function discardMutation(id) {
  const res = await fetch(`/api/mutations/${id}`, { method: "DELETE" });
  if (!res.ok) throw new Error(`discard mutation ${res.status}`);
}

export async function fetchFileContents(repo, path, sha) {
  const res = await fetch(`/api/file?repo=${encodeURIComponent(repo)}&path=${encodeURIComponent(path)}&sha=${sha}`);
  if (!res.ok) throw new Error(`file ${res.status}`);
  return res.json();
}

export async function commitPrFileEdit(repo, number, path, expectedHeadOid, content, message) {
  const res = await fetch("/api/pr-file-edit", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ repo, number, path, expectedHeadOid, content, message }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const error = new Error(body?.error || `pr-file-edit ${res.status}`);
    error.code = body?.code;
    error.auth = body?.auth;
    error.status = res.status;
    throw error;
  }
  return body;
}

export async function commitConflictMerge(repo, number, expectedHeadOid, baseOid, files) {
  const res = await fetch("/api/pr-conflict-merge", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ repo, number, expectedHeadOid, baseOid, files }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const error = new Error(body?.error || `pr-conflict-merge ${res.status}`);
    error.code = body?.code;
    error.auth = body?.auth;
    error.status = res.status;
    throw error;
  }
  return body;
}

export async function markPathGenerated(repo, number, pattern) {
  const res = await fetch("/api/pr-generated", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ repo, number, pattern }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const error = new Error(body?.error || `pr-generated ${res.status}`);
    error.code = body?.code;
    error.auth = body?.auth;
    error.status = res.status;
    throw error;
  }
  return body;
}

export async function generateCommitMessage(repo, number, path, hunk) {
  const res = await fetch("/api/commit-message", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ repo, number, path, hunk }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const error = new Error(body?.error || `commit-message ${res.status}`);
    error.code = body?.code;
    throw error;
  }
  return body.message;
}

export async function fetchFileHistory(repo, path, base, symbol = null, baseSha = null) {
  const p = new URLSearchParams({ repo, path, base });
  if (symbol) {
    p.set("symbol", symbol);
    p.set("baseSha", baseSha);
  }
  const res = await fetch(`/api/file-history?${p}`);
  const data = await res.json();
  if (!res.ok) {
    const error = new Error(`file-history ${res.status}`);
    error.code = data.error;
    throw error;
  }
  return data.commits;
}

export async function fetchFileHistoryDiff(repo, sha, path, local = false) {
  const p = new URLSearchParams({ repo, sha, path, ...(local ? { local: "1" } : {}) });
  const res = await fetch(`/api/file-history/diff?${p}`);
  if (!res.ok) throw new Error(`file-history diff ${res.status}`);
  return res.json();
}

export async function repoSearch(repo, sha, headRef, q, signal) {
  const p = new URLSearchParams({ repo, sha, headRef, q });
  const res = await fetch(`/api/repo-search?${p}`, { signal });
  if (!res.ok) throw new Error(`repo-search ${res.status}`);
  return res.json();
}
export async function repoDefinition(repo, sha, headRef, path, symbol, position = null, signal) {
  const p = new URLSearchParams({ repo, sha, headRef, path, symbol });
  if (position) {
    p.set("line", String(position.line));
    p.set("col", String(position.character));
  }
  const res = await fetch(`/api/repo-definition?${p}`, { signal });
  if (!res.ok) throw new Error(`repo-definition ${res.status}`);
  return res.json();
}


export async function repoFiles(repo, sha, headRef) {
  const p = new URLSearchParams({ repo, sha, headRef });
  const res = await fetch(`/api/repo-files?${p}`);
  if (!res.ok) throw new Error(`repo-files ${res.status}`);
  return res.json();
}

export async function repoFile(repo, sha, headRef, path) {
  const p = new URLSearchParams({ repo, sha, headRef, path });
  const res = await fetch(`/api/repo-file?${p}`);
  if (!res.ok) throw new Error(`repo-file ${res.status}`);
  return res.json();
}

export async function repoBranches(repo, signal) {
  const res = await fetch(`/api/repo-branches?${new URLSearchParams({ repo })}`, { signal });
  if (!res.ok) throw new Error(`repo-branches ${res.status}`);
  return res.json();
}

export async function repoQuickActions(repo) {
  const res = await fetch(`/api/repo-quick-actions?${new URLSearchParams({ repo })}`);
  if (!res.ok) throw new Error(`repo-quick-actions ${res.status}`);
  return res.json();
}

export async function fetchPrIndex() {
  const res = await fetch("/api/pr-index");
  if (!res.ok) throw new Error(`pr-index ${res.status}`);
  return (await res.json()).prs;
}

export async function searchPrs(q) {
  const res = await fetch(`/api/search-prs?q=${encodeURIComponent(q)}`);
  if (!res.ok) throw new Error(`search ${res.status}`);
  return (await res.json()).results;
}
export async function fetchAuthStatus(scopes = ["repo", "workflow"]) {
  const params = new URLSearchParams({ scopes: scopes.join(",") });
  const res = await fetch(`/api/auth/status?${params}`);
  if (!res.ok) throw new Error(`auth status ${res.status}`);
  return res.json();
}

export async function startGithubSetup(scopes) {
  const res = await fetch("/api/auth/setup", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scopes }),
  });
  if (!res.ok) throw new Error(`auth setup ${res.status}`);
  return res.json();
}


export async function fetchMergedPrAnalytics(repo, base = "staging", days = 180, signal) {
  const params = new URLSearchParams({ repo, base, days: String(days) });
  const res = await fetch(`/api/merged-pr-analytics?${params}`, { signal });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error || `merged-pr-analytics ${res.status}`);
  return body;
}

// startup has several independent settings readers; identical concurrent GETs
// serialize on chromium's cache lock, so one in-flight request serves them all
let settingsInFlight = null;

export async function fetchSettings() {
  if (!settingsInFlight) {
    settingsInFlight = (bootRead("/api/settings") ?? fetch("/api/settings"))
      .then((res) => {
        if (!res.ok) throw new Error(`settings ${res.status}`);
        return res.json();
      })
      .finally(() => {
        settingsInFlight = null;
      });
  }
  return settingsInFlight;
}

export async function saveSettings(patch) {
  const res = await fetch("/api/settings", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error || `settings ${res.status}`);
  return body;
}

// A batch of usage stats (startUsage in usage.js). The last ones, as the page hides, go by beacon, which outlives the page.
export function sendUsage(events, last = false) {
  const client = navigator.userAgent.includes("Electron") ? "electron" : "browser";
  const body = JSON.stringify({ session: events[0].session, client, events });
  if (last && navigator.sendBeacon?.("/api/usage", new Blob([body], { type: "application/json" }))) return;
  fetch("/api/usage", { method: "POST", headers: { "content-type": "application/json" }, body, keepalive: true }).catch(() => {});
}

async function quickGenerateJson(res, label) {
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error || `${label} ${res.status}`);
  return body;
}

export async function fetchQuickGenerateConfig(signal = null) {
  return quickGenerateJson(await fetch("/api/quick-generate/config", { signal }), "quick-generate config");
}

export async function fetchQuickGenerateModels(key, signal = null) {
  const body = await quickGenerateJson(
    await fetch(`/api/quick-generate/models?key=${encodeURIComponent(key)}`, { signal }),
    "quick-generate models",
  );
  return body.models;
}

async function* streamEvents(res) {
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    buffer += value ?? "";
    const lines = buffer.split("\n");
    buffer = done ? "" : lines.pop();
    for (const line of lines) if (line) yield JSON.parse(line);
    if (done) return;
  }
}

// Raw base64 of the file's bytes, without the data: URL prefix.
function base64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(",") + 1));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

// attachments: [{ name, mimeType, blob }], already validated against shared/quickGenerateAttachments.js.
export async function quickGenerate({ key, model, prompt, attachments = [] }, onText, signal = null) {
  const body = { key, model, prompt };
  if (attachments.length) {
    body.attachments = await Promise.all(
      attachments.map(async ({ name, mimeType, blob }) => ({ name, mimeType, data: await base64(blob) })),
    );
  }
  const res = await fetch("/api/quick-generate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) await quickGenerateJson(res, "quick-generate");
  for await (const event of streamEvents(res)) {
    if (event.type === "done") return event.text;
    if (event.type === "error") throw new Error(event.message);
    onText(event.text);
  }
  throw new Error("Quick generate ended without a result.");
}

// Resolves with the final answer; steps and answer text arrive through onEvent while the server works.
export async function askView({ question, view }, onEvent, signal = null) {
  const res = await fetch("/api/ask", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ question, view }),
    signal,
  });
  if (!res.ok) await quickGenerateJson(res, "ask");
  for await (const event of streamEvents(res)) {
    if (event.type === "answer") return event;
    if (event.type === "error") throw new Error(event.message);
    onEvent(event);
  }
  throw new Error("Ask ended without an answer.");
}

export async function claimNotifications() {
  const res = await fetch("/api/notifications/claim", { method: "POST" });
  if (!res.ok) throw new Error(`notifications ${res.status}`);
  return res.json();
}
export async function refreshInbox() {
  const res = await fetch("/api/refresh", { method: "POST" });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error || `refresh ${res.status}`);
  return body;
}


export async function fetchRelayStatus() {
  const res = await fetch("/api/relay/status");
  if (!res.ok) throw new Error(`relay status ${res.status}`);
  return res.json();
}

export async function fetchRelayCoverage(repos) {
  const query = repos ? `?repos=${encodeURIComponent(repos.join(","))}` : "";
  const res = await fetch(`/api/relay/coverage${query}`);
  if (!res.ok) throw new Error(`relay coverage ${res.status}`);
  return res.json();
}

export async function fetchReleaseStatus() {
  const res = await fetch("/api/release-status");
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error || `release status ${res.status}`);
  return body;
}

export async function fetchSystemIssues() {
  const res = await fetch("/api/system-issues");
  if (!res.ok) throw new Error(`system issues ${res.status}`);
  return res.json();
}

export async function retrySystemIssue(id) {
  const res = await fetch("/api/system-issues/retry", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error || `system issue retry ${res.status}`);
  return body;
}

export async function fetchVersion() {
  const res = await fetch("/api/version");
  if (!res.ok) throw new Error(`version ${res.status}`);
  return res.json();
}

export async function checkForUpdates() {
  const res = await fetch("/api/version", { method: "POST" });
  const body = await res.json();
  if (!res.ok) throw new Error(body?.error || `update check ${res.status}`);
  return body;
}

export async function triggerUpdate() {
  const res = await fetch("/api/update", { method: "POST" });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error || `update ${res.status}`);
}

export async function gitlabAccount(token) {
  const res = await fetch("/api/gitlab/account", token === undefined ? {} : token === null
    ? { method: "DELETE" }
    : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) });
  const result = await res.json();
  if (!res.ok) throw new Error(result.error);
  return result;
}

export async function fetchOnboardingRepos(provider = "github") {
  const res = await fetch(provider === "gitlab" ? "/api/onboarding/repos?provider=gitlab" : "/api/onboarding/repos");
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error || `onboarding repos ${res.status}`);
  return body;
}

const repoUsersCache = new Map();

export function fetchRepoUsers(repo) {
  if (!repoUsersCache.has(repo)) {
    const p = fetch(`/api/repo-users?repo=${encodeURIComponent(repo)}`)
      .then((res) => {
        if (!res.ok) throw new Error(`repo-users ${res.status}`);
        return res.json();
      })
      .catch((err) => {
        repoUsersCache.delete(repo);
        throw err;
      });
    p.catch(() => {});
    repoUsersCache.set(repo, p);
  }
  return repoUsersCache.get(repo);
}

// Picker rows reuse the user picker's `login` key for the label name.
export async function fetchRepoLabels(repo) {
  const res = await fetch(`/api/repo-labels?repo=${encodeURIComponent(repo)}`);
  if (!res.ok) throw new Error(`repo-labels ${res.status}`);
  return (await res.json()).map((label) => ({ login: label.name, color: label.color }));
}

export async function switchLocalBranch(repo, headRef) {
  const res = await fetch("/api/switch-branch", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ repo, headRef }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error || `switch branch ${res.status}`);
  return body;
}

export async function fetchAgents() {
  const res = await fetch("/api/agents");
  if (!res.ok) throw new Error(`agents ${res.status}`);
  return (await res.json()).agents;
}

export async function fetchAgentConversations() {
  const res = await fetch("/api/agents/conversations");
  if (!res.ok) throw new Error(`agent conversations ${res.status}`);
  return (await res.json()).conversations;
}

export async function killAgent(repo, number) {
  const res = await fetch("/api/agents/kill", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ repo, number }),
  });
  if (!res.ok) throw new Error(`kill agent ${res.status}`);
}

export async function promptAgent(repo, number, instruction) {
  const res = await fetch("/api/agents/prompt", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ repo, number, instruction }),
  });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? `prompt agent ${res.status}`);
}

export async function autofixAgent(repo, number) {
  const res = await fetch("/api/agents/autofix", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ repo, number }),
  });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? `autofix agent ${res.status}`);
}

export async function customAgent(repo, number, agentId) {
  const res = await fetch("/api/agents/custom", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ repo, number, agentId }),
  });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? `custom agent ${res.status}`);
}


export async function fetchAgentLog(repo, number) {
  const res = await fetch(`/api/agents/log?repo=${encodeURIComponent(repo)}&number=${number}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`agent log ${res.status}`);
  return (await res.json()).log;
}

export async function fetchAgentRuns(repo, number) {
  const res = await fetch(`/api/agents/runs?repo=${encodeURIComponent(repo)}&number=${number}`);
  if (!res.ok) throw new Error(`agent runs ${res.status}`);
  return (await res.json()).runs;
}

export async function fetchAgentRunDetail(id) {
  const res = await fetch(`/api/agents/runs/detail?id=${id}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`agent run detail ${res.status}`);
  return await res.json();
}

export async function fetchQuota() {
  const res = await fetch("/api/quota");
  if (!res.ok) throw new Error(`quota ${res.status}`);
  return await res.json();
}

export async function fetchNotificationWorkflows() {
  const res = await fetch("/api/notifications/workflows");
  if (!res.ok) throw new Error(`notification workflows ${res.status}`);
  return (await res.json()).workflows;
}

export async function fetchGithubUsage() {
  const res = await fetch("/api/github-usage");
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? `github usage ${res.status}`);
  return await res.json();
}

export async function saveRestRecording(enabled) {
  const res = await fetch("/api/github-usage/recording", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled }),
  });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? `REST recording ${res.status}`);
}

export async function saveGreptileBudget(budget) {
  const res = await fetch("/api/github-usage/greptile", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ budget }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error ?? `Greptile cap ${res.status}`);
  return body;
}
