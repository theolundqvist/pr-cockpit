import { normalizePrGrouping, type PrGrouping } from "../shared/prGrouping.ts";
import { isGitLab, repositoryKey } from "../shared/repository.ts";
import { gitlabHost } from "./gitlabClient.ts";
import { clearSafeMergeApprovals, getSetting, setSetting } from "./db.ts";
import { endGithubRestCoverage } from "./githubUsage.ts";
import { detectHarness, normalizeHarness, type Harness } from "./harness.ts";
import { notificationSettingsChanged, storedNotificationSettings } from "./notifications.ts";
import { defaultNotificationSettings, parseNotificationSettings, type NotificationSettings } from "../shared/notificationRules.ts";
import desktopShortcuts from "../shared/desktopShortcuts.json";
import { invalidateInbox, invalidatePr, invalidateSettings } from "./rendererInvalidation.ts";
import { isReviewPathPattern } from "../shared/reviewFiles.js";
import { ERROR_REPORTS_SETTING } from "../shared/sentry.ts";
import { normalizeReleaseStatusConfig, parseStoredReleaseStatusConfig, type ReleaseStatusConfig } from "../shared/releaseStatusConfig.ts";

const POLL_INTERVAL_FLOOR_S = 60;
const DEFAULT_POLL_INTERVAL_S = 180;
const envRepos = Bun.env.COCKPIT_REPOS ?? "";
const envRepoRoots = Bun.env.COCKPIT_REPO_ROOTS ?? "";
const envReviewBots = Bun.env.COCKPIT_REVIEW_BOTS ?? "[]";
const envReplicaSshHost = Bun.env.COCKPIT_REPLICA_SSH_HOST ?? Bun.env.COCKPIT_PROXY ?? "";
const ON_BY_DEFAULT = [
  "hide_tests_default",
  "pending_reviews_enabled",
  "description_unread_dots",
  "group_drag_enabled",
  "queue_time_controls_enabled",
  "review_file_menu_enabled",
  "agent_conversations_enabled",
  "ask_view_enabled",
] as const;

export interface ReviewHandoffRequirement {
  integrationBase: string;
  workflowPath: string;
  jobName: string;
}

// Repositories whose integration-base PRs need a successful agentic review before handoff.
// Stacked PRs intentionally bypass this requirement.
export const REVIEW_HANDOFF_REQUIREMENTS: Readonly<Record<string, ReviewHandoffRequirement>> = {
  "scape-app/scape": {
    integrationBase: "staging",
    workflowPath: ".github/workflows/omp-agentic-review.yml",
    jobName: "OMP agentic review",
  },
};

export type AgentTrigger = "keybind" | "activity";
export type AgentModel = "opus" | "sonnet";
export type ThemePreference = "system" | "dark" | "light";
export type FontPreference = "default" | "alacritty";
export type CodeTheme = "github" | "catppuccin";
export type DiffLayout = "unified" | "split";
export type InboxLabels = "off" | "dot" | "name";

export interface AgentSetting {
  id: string;
  name: string;
  enabled: boolean;
  trigger: AgentTrigger;
  keybind: string | null;
  model: AgentModel;
  prompt_template: string;
}

// model defaults match what each spawn hardcoded before it was configurable
export const AGENT_DEFAULTS: AgentSetting[] = [
  { id: "fixer", name: "Auto-merge fixer", enabled: true, trigger: "keybind", keybind: "a", model: "opus", prompt_template: "" },
  { id: "autofix", name: "Auto-fix", enabled: true, trigger: "keybind", keybind: "f", model: "opus", prompt_template: "" },
];

export const CUSTOM_AGENT_ID_PREFIX = "custom-";

// a single printable character, matched against KeyboardEvent.key in the UI handlers
function sanitizeKeybind(value: unknown): string | null {
  return typeof value === "string" && value.length === 1 && value.trim().length === 1 ? value : null;
}

function sanitizeTrigger(value: unknown, fallback: AgentTrigger): AgentTrigger {
  return value === "keybind" || value === "activity" ? value : fallback;
}

function sanitizeModel(value: unknown, fallback: AgentModel): AgentModel {
  return value === "opus" || value === "sonnet" ? value : fallback;
}

// every field is user-editable; invalid values fall back per field - to the built-in's default, or to a safe shape for customs
export function mergeAgents(overrides: unknown): AgentSetting[] {
  const list = Array.isArray(overrides) ? (overrides as Array<Record<string, unknown> | null>) : [];
  const sanitize = (o: Record<string, unknown>, def: AgentSetting): AgentSetting => ({
    id: def.id,
    name: typeof o.name === "string" && o.name.trim() ? o.name : def.name,
    enabled: o.enabled !== false,
    trigger: sanitizeTrigger(o.trigger, def.trigger),
    keybind: sanitizeKeybind(o.keybind) ?? def.keybind,
    model: sanitizeModel(o.model, def.model),
    prompt_template: typeof o.prompt_template === "string" ? o.prompt_template : "",
  });
  const builtins = AGENT_DEFAULTS.map((def) => {
    const o = list.find((a) => a?.id === def.id);
    return o ? sanitize(o, def) : def;
  });
  const customs = list.flatMap((o): AgentSetting[] => {
    if (!o || typeof o.id !== "string" || !o.id.startsWith(CUSTOM_AGENT_ID_PREFIX)) return [];
    return [sanitize(o, { id: o.id, name: "", enabled: true, trigger: "keybind", keybind: null, model: "opus", prompt_template: "" })];
  });
  return [...builtins, ...customs];
}

export function agentSettings(): AgentSetting[] {
  const raw = getSetting("agents");
  return raw === null ? AGENT_DEFAULTS : mergeAgents(JSON.parse(raw));
}

export function agentEnabled(id: string): boolean {
  return agentSettings().some((a) => a.id === id && a.enabled);
}

export function agentPromptTemplate(id: string): string {
  return agentSettings().find((a) => a.id === id)?.prompt_template ?? "";
}

export function agentModel(id: string): AgentModel {
  return agentSettings().find((a) => a.id === id)?.model ?? "opus";
}

const parseRepos = (raw: string): string[] => raw.split(",").map((r) => r.trim()).filter(Boolean);

function normalizeRepos(input: string): string {
  const keys = parseRepos(input).map(repositoryKey);
  for (const key of keys) {
    if (isGitLab(key) && !key.startsWith(`${gitlabHost}/`)) throw new Error(`GitLab projects must use ${gitlabHost}.`);
  }
  return [...new Set(keys)].join(",");
}

const clampInterval = (raw: number): number =>
  Number.isFinite(raw) ? Math.max(POLL_INTERVAL_FLOOR_S, Math.floor(raw)) : DEFAULT_POLL_INTERVAL_S;

export function normalizeScale(value: unknown): number {
  if (typeof value !== "number" && (typeof value !== "string" || value.trim() === "")) return 100;
  const scale = Number(value);
  return Number.isFinite(scale) ? Math.min(200, Math.max(50, Math.round(scale))) : 100;
}

export function normalizeThemePreference(value: unknown): ThemePreference {
  return value === "light" || value === "dark" || value === "system" ? value : "system";
}

export function normalizeFontPreference(value: unknown): FontPreference {
  return value === "alacritty" ? "alacritty" : "default";
}

export function normalizeCodeTheme(value: unknown): CodeTheme {
  return value === "catppuccin" ? "catppuccin" : "github";
}

export function normalizeDiffLayout(value: unknown): DiffLayout {
  return value === "unified" || value === "split" ? value : "split";
}

export function normalizeInboxLabels(value: unknown): InboxLabels {
  return value === "dot" || value === "name" ? value : "off";
}

export function normalizeReplicaSshHost(value: unknown): string {
  if (typeof value !== "string") return "";
  const host = value.trim().replace(/^ssh:\/\//, "").replace(/\/$/, "");
  return /^([A-Za-z0-9._-]+@)?[A-Za-z0-9._-]+$/.test(host) ? host : "";
}

export function configuredReplicaSshHost(): string {
  if (Bun.env.COCKPIT_REPLICA_OVERRIDE === "1") return normalizeReplicaSshHost(envReplicaSshHost);
  const stored = getSetting("replica_ssh_host");
  return normalizeReplicaSshHost(stored === null ? envReplicaSshHost : stored);
}

export function seedSettings(): void {
  if (getSetting("repos") === null) setSetting("repos", normalizeRepos(envRepos));
  if (getSetting("poll_interval_s") === null) setSetting("poll_interval_s", String(DEFAULT_POLL_INTERVAL_S));
  if (getSetting("replica_ssh_host") === null) setSetting("replica_ssh_host", normalizeReplicaSshHost(envReplicaSshHost));
  if (getSetting("default_repo") === null) setSetting("default_repo", parseRepos(getSetting("repos") ?? "")[0] ?? "");
  if (getSetting("per_view_window_size") === null) setSetting("per_view_window_size", "false");
  if (getSetting("per_view_window_position") === null) setSetting("per_view_window_position", "false");
  if (getSetting("theme") === null) setSetting("theme", "system");
  if (getSetting("font_interface") === null) setSetting("font_interface", "default");
  // the single "font" preference became one toggle per surface; carry the old choice onto all three
  const legacyFont = normalizeFontPreference(getSetting("font"));
  for (const key of ["font_ui", "font_code", "font_comments"]) {
    if (getSetting(key) === null) setSetting(key, legacyFont);
  }
  if (getSetting("code_theme") === null) setSetting("code_theme", "github");
  if (getSetting("general_scale") === null) setSetting("general_scale", "100");
  if (getSetting("diff_scale") === null) setSetting("diff_scale", "100");
  if (getSetting("hide_sidebar") === null) setSetting("hide_sidebar", "false");
  if (getSetting("newest_comments_first") === null) setSetting("newest_comments_first", "false");
  if (getSetting("test_path_regex") === null) setSetting("test_path_regex", "");
  if (getSetting("diff_layout") === null) setSetting("diff_layout", "split");
  if (getSetting("force_merge_repos") === null) setSetting("force_merge_repos", "");
  if (getSetting("review_bots") === null) setSetting("review_bots", envReviewBots);
  // migrate legacy per-agent keys and remove the retired rescorer without rewriting the remaining entries
  const storedAgents = getSetting("agents");
  if (storedAgents === null) {
    const migrated = AGENT_DEFAULTS.map((def) => ({
      ...def,
      enabled: getSetting(`${def.id}_enabled`) !== "false",
      prompt_template: getSetting(`${def.id}_prompt_template`) ?? "",
    }));
    setSetting("agents", JSON.stringify(migrated));
  } else {
    try {
      const parsed: unknown = JSON.parse(storedAgents);
      if (Array.isArray(parsed) && parsed.some((agent) => agent && typeof agent === "object" && "id" in agent && agent.id === "rescorer")) {
        setSetting("agents", JSON.stringify(parsed.filter((agent) => !agent || typeof agent !== "object" || !("id" in agent) || agent.id !== "rescorer")));
      }
    } catch {}
  }
  if (getSetting("keybind_platform_defaults_migrated") !== "true") {
    const openApp = getSetting("keybind_open_app");
    const openPalette = getSetting("keybind_open_palette");
    if (openApp === null || openApp === desktopShortcuts.darwin.openApp) setSetting("keybind_open_app", "");
    if (openPalette === null || openPalette === desktopShortcuts.darwin.openPalette || openPalette === "Option+K") {
      setSetting("keybind_open_palette", "");
    }
    setSetting("keybind_platform_defaults_migrated", "true");
  }
  // Every Settings save stored each toggle, so older installs hold "false" for features that are now on by default.
  if (getSetting("feature_defaults_migrated") !== "true") {
    for (const key of ON_BY_DEFAULT) setSetting(key, "true");
    if (hasScapeRepos()) setSetting("cooking_section_enabled", "true");
    setSetting("feature_defaults_migrated", "true");
  }
  if (getSetting("saved_views") === null) setSetting("saved_views", "[]");
  if (getSetting("repo_roots") === null) setSetting("repo_roots", envRepoRoots);
  if (getSetting("cockpit_webhooks") === null) setSetting("cockpit_webhooks", "false");
  if (getSetting("notifications") === null) {
    setSetting("notifications", JSON.stringify(defaultNotificationSettings()));
  } else if (notificationSettings().enabled && getSetting("notifications_enabled_at") === null) {
    setSetting("notifications_enabled_at", new Date().toISOString());
  }
  if (getSetting("merged_by_me_notifications_enabled") === "true" && getSetting("merged_by_me_notifications_enabled_at") === null) {
    setSetting("merged_by_me_notifications_enabled_at", new Date().toISOString());
  }
  // first launch prefers omp when it is installed - see harness.ts
  if (getSetting("agent_harness") === null) setSetting("agent_harness", detectHarness());
}

export function cockpitWebhooksEnabled(): boolean {
  return getSetting("cockpit_webhooks") === "true";
}

export const DEFAULT_RELAY_URL = "https://relay.prcockpit.com";
const LEGACY_RELAY_URL = "https://pr-cockpit-relay.theodor-lundqvist.workers.dev";
export const RELAY_APP_SLUG = "pr-cockpit-webhook-relay";
export const RELAY_APP_INSTALL_URL = `https://github.com/apps/${RELAY_APP_SLUG}/installations/new`;

// explicit empty-string setting means relay off — only null falls through to env/default
export function relayConfig(): { url: string } {
  const url = (getSetting("relay_url") ?? Bun.env.COCKPIT_RELAY_URL ?? DEFAULT_RELAY_URL).replace(/\/+$/, "");
  return { url: url === LEGACY_RELAY_URL ? DEFAULT_RELAY_URL : url };
}

// The environment's opt-out wins over the stored choice.
export function usageStatsForcedOff(): boolean {
  const flag = Bun.env.COCKPIT_USAGE_STATS?.trim().toLowerCase();
  return flag === "0" || flag === "off" || flag === "false" || Bun.env.DO_NOT_TRACK === "1";
}

// Error reports are opt-in; an explicitly empty COCKPIT_SENTRY_DSN wins over the stored choice.
export function errorReportsForcedOff(): boolean {
  return Bun.env.COCKPIT_SENTRY_DSN === "";
}

export function errorReportsEnabled(): boolean {
  return !errorReportsForcedOff() && getSetting(ERROR_REPORTS_SETTING) === "on";
}

export function forceMergeEnabled(repo: string): boolean {
  return parseRepos(getSetting("force_merge_repos") ?? "").includes(repo);
}

export function settingsRepos(): string[] {
  return parseRepos(getSetting("repos") ?? envRepos);
}

export function settingsRepoRoots(): string[] {
  return parseRepos(getSetting("repo_roots") ?? envRepoRoots);
}

export function pollIntervalMs(): number {
  return clampInterval(Number(getSetting("poll_interval_s"))) * 1000;
}

export function notificationSettings(): NotificationSettings {
  return storedNotificationSettings();
}

function onUnlessOff(key: (typeof ON_BY_DEFAULT)[number]): boolean {
  return getSetting(key) !== "false";
}

function hasScapeRepos(): boolean {
  return parseRepos(getSetting("repos") ?? "").some((repo) => repo.toLowerCase().startsWith("scape-app/"));
}

// Kitchen labels only exist on Scape's repositories, so the section starts on only for installs that list one.
function cookingSectionEnabled(): boolean {
  const stored = getSetting("cooking_section_enabled");
  return stored === null ? hasScapeRepos() : stored === "true";
}

export function pendingReviewsEnabled(): boolean {
  return onUnlessOff("pending_reviews_enabled");
}

// On unless turned off: an exhausted GraphQL pool otherwise stops every PR refresh, which
// costs more than the thread resolution and per-commit CI that REST reads cannot see.
export function restFallbackEnabled(): boolean {
  return getSetting("rest_fallback_enabled") !== "false";
}

// Off unless enabled for this installation: every outbound REST request then writes a ledger row.
export function restUsageEnabled(): boolean {
  return getSetting("rest_usage_enabled") === "true";
}

export function greptileBudget(): number | null {
  const stored = getSetting("greptile_budget");
  return stored ? Number(stored) : null;
}

function normalizeGreptileBudget(value: unknown): string {
  if (value === null || value === "") return "";
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error("Greptile cap must be a whole number of reviews");
  return String(value);
}

export function safeMergeApprovalEnabled(): boolean {
  return getSetting("safe_merge_approval_enabled") === "true";
}

export function quickGenerateEnabled(): boolean {
  return getSetting("quick_generate_enabled") === "true";
}

export function askViewEnabled(): boolean {
  return onUnlessOff("ask_view_enabled");
}

function normalizeQuickGenerateKey(value: unknown): string {
  if (typeof value !== "string") throw new Error("invalid quick generate key");
  const key = value.trim();
  if (key !== "" && !/^[A-Z][A-Z0-9_]*$/.test(key)) throw new Error("invalid quick generate key");
  return key;
}

function normalizeQuickGenerateText(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== "string") throw new Error(`invalid quick generate ${field}`);
  const text = value.trim();
  if (text.length > maxLength || /[\u0000-\u001f\u007f]/.test(text)) throw new Error(`invalid quick generate ${field}`);
  return text;
}

function readPrGrouping(): PrGrouping {
  try { return normalizePrGrouping(JSON.parse(getSetting("pr_grouping") ?? "null")); }
  catch { return normalizePrGrouping(null); }
}

export type HiddenReviewPaths = Record<string, string[]>;

function normalizeHiddenReviewPaths(value: unknown): HiddenReviewPaths {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const hidden: HiddenReviewPaths = {};
  for (const [repo, patterns] of Object.entries(value)) {
    if (!/^[^/\s]+\/[^/\s]+$/.test(repo) || !Array.isArray(patterns)) continue;
    const valid = [...new Set(patterns.filter(isReviewPathPattern))].sort();
    if (valid.length) hidden[repo] = valid;
  }
  return hidden;
}

function readHiddenReviewPaths(): HiddenReviewPaths {
  try { return normalizeHiddenReviewPaths(JSON.parse(getSetting("hidden_review_paths") ?? "null")); }
  catch { return {}; }
}

// The user's own quick actions, kept as the JSON text they wrote; empty means none.
export function normalizePersonalQuickActions(value: unknown): string {
  if (typeof value !== "string") throw new Error("invalid personal quick actions");
  const text = value.trim();
  if (!text) return "";
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("personal quick actions are not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || !("quickActions" in parsed) || !Array.isArray(parsed.quickActions)) {
    throw new Error('personal quick actions need a "quickActions" list');
  }
  return text;
}

export interface Settings {
  desktop_platform: string;
  repos: string;
  default_repo: string;
  poll_interval_s: number;
  replica_ssh_host: string;
  per_view_window_size: boolean;
  per_view_window_position: boolean;
  theme: ThemePreference;
  font_interface: FontPreference;
  font_ui: FontPreference;
  font_code: FontPreference;
  font_comments: FontPreference;
  code_theme: CodeTheme;
  general_scale: number;
  diff_scale: number;
  hide_sidebar: boolean;
  hide_tests_default: boolean;
  newest_comments_first: boolean;
  test_path_regex: string;
  diff_layout: DiffLayout;
  force_merge_repos: string;
  agents: AgentSetting[];
  review_bots: string;
  keybind_open_app: string;
  keybind_open_palette: string;
  saved_views: string;
  repo_roots: string;
  cockpit_webhooks: boolean;
  pending_reviews_enabled: boolean;
  description_unread_dots: boolean;
  inbox_labels: InboxLabels;
  whiteboard_enabled: boolean;
  github_stacks_enabled: boolean;
  comment_links_enabled: boolean;
  conflict_editor_enabled: boolean;
  safe_merge_approval_enabled: boolean;
  group_drag_enabled: boolean;
  queue_time_controls_enabled: boolean;
  cooking_section_enabled: boolean;
  merged_by_me_notifications_enabled: boolean;
  review_file_menu_enabled: boolean;
  file_finder_enabled: boolean;
  hidden_review_paths: HiddenReviewPaths;
  agent_conversations_enabled: boolean;
  rest_fallback_enabled: boolean;
  quick_generate_enabled: boolean;
  quick_generate_key: string;
  quick_generate_model: string;
  quick_generate_env_file: string;
  ask_view_enabled: boolean;
  personal_quick_actions: string;
  release_status: ReleaseStatusConfig | null;
  pr_grouping: PrGrouping;
  agent_harness: Harness;
  relay_url: string;
  usage_stats: boolean;
  usage_stats_forced_off: boolean;
  error_reports: boolean;
  error_reports_forced_off: boolean;
  notifications: NotificationSettings;
}

export function readSettings(): Settings {
  return {
    desktop_platform: process.platform,
    repos: getSetting("repos") ?? envRepos,
    default_repo: getSetting("default_repo") ?? "",
    poll_interval_s: clampInterval(Number(getSetting("poll_interval_s"))),
    replica_ssh_host: configuredReplicaSshHost(),
    per_view_window_size: getSetting("per_view_window_size") === "true",
    per_view_window_position: getSetting("per_view_window_position") === "true",
    theme: normalizeThemePreference(getSetting("theme")),
    font_interface: normalizeFontPreference(getSetting("font_interface")),
    font_ui: normalizeFontPreference(getSetting("font_ui")),
    font_code: normalizeFontPreference(getSetting("font_code")),
    font_comments: normalizeFontPreference(getSetting("font_comments")),
    code_theme: normalizeCodeTheme(getSetting("code_theme")),
    general_scale: normalizeScale(getSetting("general_scale")),
    diff_scale: normalizeScale(getSetting("diff_scale")),
    hide_sidebar: getSetting("hide_sidebar") === "true",
    hide_tests_default: onUnlessOff("hide_tests_default"),
    newest_comments_first: getSetting("newest_comments_first") === "true",
    test_path_regex: getSetting("test_path_regex") ?? "",
    diff_layout: normalizeDiffLayout(getSetting("diff_layout")),
    force_merge_repos: getSetting("force_merge_repos") ?? "",
    review_bots: getSetting("review_bots") ?? envReviewBots,
    agents: agentSettings(),
    keybind_open_app: getSetting("keybind_open_app") ?? "",
    keybind_open_palette: getSetting("keybind_open_palette") ?? "",
    saved_views: getSetting("saved_views") ?? "[]",
    repo_roots: getSetting("repo_roots") ?? envRepoRoots,
    cockpit_webhooks: getSetting("cockpit_webhooks") === "true",
    pending_reviews_enabled: pendingReviewsEnabled(),
    description_unread_dots: onUnlessOff("description_unread_dots"),
    inbox_labels: normalizeInboxLabels(getSetting("inbox_labels")),
    whiteboard_enabled: getSetting("whiteboard_enabled") === "true",
    github_stacks_enabled: getSetting("github_stacks_enabled") === "true",
    comment_links_enabled: getSetting("comment_links_enabled") === "true",
    conflict_editor_enabled: getSetting("conflict_editor_enabled") === "true",
    safe_merge_approval_enabled: safeMergeApprovalEnabled(),
    group_drag_enabled: onUnlessOff("group_drag_enabled"),
    cooking_section_enabled: cookingSectionEnabled(),
    merged_by_me_notifications_enabled: getSetting("merged_by_me_notifications_enabled") === "true",
    queue_time_controls_enabled: onUnlessOff("queue_time_controls_enabled"),
    review_file_menu_enabled: onUnlessOff("review_file_menu_enabled"),
    file_finder_enabled: getSetting("file_finder_enabled") === "true",
    hidden_review_paths: readHiddenReviewPaths(),
    agent_conversations_enabled: onUnlessOff("agent_conversations_enabled"),
    rest_fallback_enabled: restFallbackEnabled(),
    quick_generate_enabled: quickGenerateEnabled(),
    quick_generate_key: getSetting("quick_generate_key") ?? "",
    quick_generate_model: getSetting("quick_generate_model") ?? "",
    quick_generate_env_file: getSetting("quick_generate_env_file") ?? "",
    ask_view_enabled: askViewEnabled(),
    personal_quick_actions: getSetting("personal_quick_actions") ?? "",
    release_status: parseStoredReleaseStatusConfig(getSetting("release_status")),
    pr_grouping: readPrGrouping(),
    agent_harness: normalizeHarness(getSetting("agent_harness")),
    relay_url: relayConfig().url,
    usage_stats: getSetting("usage_stats") !== "off",
    usage_stats_forced_off: usageStatsForcedOff(),
    error_reports: getSetting(ERROR_REPORTS_SETTING) === "on",
    error_reports_forced_off: errorReportsForcedOff(),
    notifications: notificationSettings(),
  };
}

export function writeSettings(
  patch: Partial<{
    repos: string;
    default_repo: string;
    poll_interval_s: number;
    replica_ssh_host: string;
    per_view_window_size: boolean;
    per_view_window_position: boolean;
    theme: string;
    font_interface: string;
    font_ui: string;
    font_code: string;
    font_comments: string;
    code_theme: string;
    general_scale: number;
    diff_scale: number;
    hide_sidebar: boolean;
    hide_tests_default: boolean;
    newest_comments_first: boolean;
    test_path_regex: string;
    diff_layout: string;
    force_merge_repos: string;
    agents: AgentSetting[];
    review_bots: string;
    keybind_open_app: string;
    keybind_open_palette: string;
    saved_views: string;
    repo_roots: string;
    cockpit_webhooks: boolean;
    pending_reviews_enabled: boolean;
    description_unread_dots: boolean;
    inbox_labels: string;
    whiteboard_enabled: boolean;
    github_stacks_enabled: boolean;
    comment_links_enabled: boolean;
    conflict_editor_enabled: boolean;
    safe_merge_approval_enabled: boolean;
    group_drag_enabled: boolean;
    queue_time_controls_enabled: boolean;
    cooking_section_enabled: boolean;
    merged_by_me_notifications_enabled: boolean;
    review_file_menu_enabled: boolean;
    file_finder_enabled: boolean;
    hidden_review_paths: HiddenReviewPaths;
    agent_conversations_enabled: boolean;
    rest_fallback_enabled: boolean;
    rest_usage_enabled: boolean;
    greptile_budget: unknown;
    quick_generate_enabled: boolean;
    quick_generate_key: string;
    quick_generate_model: string;
    quick_generate_env_file: string;
    ask_view_enabled: boolean;
    personal_quick_actions: string;
    release_status: unknown;
    pr_grouping: PrGrouping;
    agent_harness: string;
    relay_url: string;
    usage_stats: boolean;
    error_reports: boolean;
    notifications: NotificationSettings;
  }>,
): Settings {
  const notifications = patch.notifications === undefined
    ? undefined
    : parseNotificationSettings(patch.notifications);
  const replicaSshHost = patch.replica_ssh_host === undefined
    ? undefined
    : normalizeReplicaSshHost(patch.replica_ssh_host);
  if (replicaSshHost === "" && (typeof patch.replica_ssh_host !== "string" || patch.replica_ssh_host.trim() !== "")) {
    throw new Error("invalid replica SSH host");
  }
  const repos = patch.repos === undefined ? undefined : normalizeRepos(patch.repos);
  const defaultRepo = patch.default_repo === undefined ? undefined : normalizeRepos(patch.default_repo);
  const quickGenerateKey = patch.quick_generate_key === undefined ? undefined : normalizeQuickGenerateKey(patch.quick_generate_key);
  const quickGenerateModel = patch.quick_generate_model === undefined
    ? undefined
    : normalizeQuickGenerateText(patch.quick_generate_model, "model", 200);
  const quickGenerateEnvFile = patch.quick_generate_env_file === undefined
    ? undefined
    : normalizeQuickGenerateText(patch.quick_generate_env_file, "env file", 4096);
  const personalQuickActions = patch.personal_quick_actions === undefined
    ? undefined
    : normalizePersonalQuickActions(patch.personal_quick_actions);
  const releaseStatus = patch.release_status === undefined ? undefined : normalizeReleaseStatusConfig(patch.release_status);
  const greptileBudgetValue = patch.greptile_budget === undefined ? undefined : normalizeGreptileBudget(patch.greptile_budget);
  if (personalQuickActions !== undefined) setSetting("personal_quick_actions", personalQuickActions);
  if (releaseStatus !== undefined) {
    const value = releaseStatus ? JSON.stringify(releaseStatus) : "";
    if ((getSetting("release_status") ?? "") !== value) {
      setSetting("release_status", value);
      invalidateSettings();
    }
  }
  if (patch.pr_grouping !== undefined) setSetting("pr_grouping", JSON.stringify(normalizePrGrouping(patch.pr_grouping)));
  if (repos !== undefined) setSetting("repos", repos);
  if (defaultRepo !== undefined) setSetting("default_repo", defaultRepo);
  if (patch.poll_interval_s !== undefined) setSetting("poll_interval_s", String(clampInterval(Number(patch.poll_interval_s))));
  if (replicaSshHost !== undefined) setSetting("replica_ssh_host", replicaSshHost);
  if (patch.per_view_window_size !== undefined) setSetting("per_view_window_size", patch.per_view_window_size ? "true" : "false");
  if (patch.per_view_window_position !== undefined) setSetting("per_view_window_position", patch.per_view_window_position ? "true" : "false");
  if (patch.theme !== undefined) setSetting("theme", normalizeThemePreference(patch.theme));
  if (patch.font_interface !== undefined) setSetting("font_interface", normalizeFontPreference(patch.font_interface));
  if (patch.font_ui !== undefined) setSetting("font_ui", normalizeFontPreference(patch.font_ui));
  if (patch.font_code !== undefined) setSetting("font_code", normalizeFontPreference(patch.font_code));
  if (patch.font_comments !== undefined) setSetting("font_comments", normalizeFontPreference(patch.font_comments));
  if (patch.code_theme !== undefined) setSetting("code_theme", normalizeCodeTheme(patch.code_theme));
  if (patch.general_scale !== undefined) setSetting("general_scale", String(normalizeScale(patch.general_scale)));
  if (patch.diff_scale !== undefined) setSetting("diff_scale", String(normalizeScale(patch.diff_scale)));
  if (patch.hide_sidebar !== undefined) setSetting("hide_sidebar", patch.hide_sidebar ? "true" : "false");
  if (patch.hide_tests_default !== undefined) setSetting("hide_tests_default", patch.hide_tests_default ? "true" : "false");
  if (patch.newest_comments_first !== undefined) setSetting("newest_comments_first", patch.newest_comments_first ? "true" : "false");
  if (patch.test_path_regex !== undefined) setSetting("test_path_regex", patch.test_path_regex);
  if (patch.diff_layout !== undefined) setSetting("diff_layout", normalizeDiffLayout(patch.diff_layout));
  if (patch.force_merge_repos !== undefined) setSetting("force_merge_repos", patch.force_merge_repos);
  if (patch.agents !== undefined) setSetting("agents", JSON.stringify(mergeAgents(patch.agents)));
  if (patch.review_bots !== undefined) setSetting("review_bots", patch.review_bots);
  if (patch.keybind_open_app !== undefined) setSetting("keybind_open_app", patch.keybind_open_app);
  if (patch.keybind_open_palette !== undefined) setSetting("keybind_open_palette", patch.keybind_open_palette);
  if (patch.saved_views !== undefined) setSetting("saved_views", patch.saved_views);
  if (patch.repo_roots !== undefined) setSetting("repo_roots", patch.repo_roots);
  if (patch.cockpit_webhooks !== undefined) setSetting("cockpit_webhooks", patch.cockpit_webhooks ? "true" : "false");
  if (patch.pending_reviews_enabled !== undefined) setSetting("pending_reviews_enabled", patch.pending_reviews_enabled ? "true" : "false");
  if (patch.description_unread_dots !== undefined) setSetting("description_unread_dots", patch.description_unread_dots ? "true" : "false");
  if (patch.inbox_labels !== undefined) setSetting("inbox_labels", normalizeInboxLabels(patch.inbox_labels));
  if (patch.whiteboard_enabled !== undefined) {
    const enabled = patch.whiteboard_enabled === true ? "true" : "false";
    if (getSetting("whiteboard_enabled") !== enabled) {
      setSetting("whiteboard_enabled", enabled);
      invalidateSettings();
    }
  }
  if (patch.github_stacks_enabled !== undefined) {
    const enabled = patch.github_stacks_enabled === true ? "true" : "false";
    if (getSetting("github_stacks_enabled") !== enabled) {
      setSetting("github_stacks_enabled", enabled);
      invalidateSettings();
    }
  }
  if (patch.comment_links_enabled !== undefined) {
    const enabled = patch.comment_links_enabled === true ? "true" : "false";
    if (getSetting("comment_links_enabled") !== enabled) {
      setSetting("comment_links_enabled", enabled);
      invalidateSettings();
    }
  }
  if (patch.conflict_editor_enabled !== undefined) {
    const enabled = patch.conflict_editor_enabled === true ? "true" : "false";
    if (getSetting("conflict_editor_enabled") !== enabled) {
      setSetting("conflict_editor_enabled", enabled);
      invalidateSettings();
    }
  }
  if (patch.safe_merge_approval_enabled !== undefined) {
    const enabled = patch.safe_merge_approval_enabled === true;
    if (safeMergeApprovalEnabled() !== enabled) {
      setSetting("safe_merge_approval_enabled", enabled ? "true" : "false");
      // Consent never survives the feature being off, so re-enabling cannot resurrect it.
      if (!enabled) for (const pr of clearSafeMergeApprovals()) invalidatePr(pr.repo, pr.number);
      invalidateSettings();
      invalidateInbox();
    }
  }
  if (patch.group_drag_enabled !== undefined) {
    const enabled = patch.group_drag_enabled === true ? "true" : "false";
    if (getSetting("group_drag_enabled") !== enabled) {
      setSetting("group_drag_enabled", enabled);
      invalidateSettings();
    }
  }
  if (patch.cooking_section_enabled !== undefined) {
    const enabled = patch.cooking_section_enabled === true ? "true" : "false";
    if (getSetting("cooking_section_enabled") !== enabled) {
      setSetting("cooking_section_enabled", enabled);
      if (enabled === "false") setSetting("kitchen_history_seeded", "false");
      invalidateSettings();
    }
  }
  if (patch.merged_by_me_notifications_enabled !== undefined) {
    const enabled = patch.merged_by_me_notifications_enabled === true ? "true" : "false";
    if (getSetting("merged_by_me_notifications_enabled") !== enabled) {
      setSetting("merged_by_me_notifications_enabled", enabled);
      if (enabled === "true") setSetting("merged_by_me_notifications_enabled_at", new Date().toISOString());
      invalidateSettings();
    }
  }
  if (patch.queue_time_controls_enabled !== undefined) {
    const enabled = patch.queue_time_controls_enabled === true ? "true" : "false";
    if (getSetting("queue_time_controls_enabled") !== enabled) {
      setSetting("queue_time_controls_enabled", enabled);
      invalidateSettings();
    }
  }
  if (patch.review_file_menu_enabled !== undefined) {
    const enabled = patch.review_file_menu_enabled === true ? "true" : "false";
    if (getSetting("review_file_menu_enabled") !== enabled) {
      setSetting("review_file_menu_enabled", enabled);
      invalidateSettings();
    }
  }
  if (patch.file_finder_enabled !== undefined) {
    const enabled = patch.file_finder_enabled === true ? "true" : "false";
    if (getSetting("file_finder_enabled") !== enabled) {
      setSetting("file_finder_enabled", enabled);
      invalidateSettings();
    }
  }
  if (patch.hidden_review_paths !== undefined) {
    const hidden = JSON.stringify(normalizeHiddenReviewPaths(patch.hidden_review_paths));
    if (JSON.stringify(readHiddenReviewPaths()) !== hidden) {
      setSetting("hidden_review_paths", hidden);
      invalidateSettings();
      invalidateInbox();
    }
  }
  if (patch.agent_conversations_enabled !== undefined) {
    const enabled = patch.agent_conversations_enabled === true ? "true" : "false";
    if (getSetting("agent_conversations_enabled") !== enabled) {
      setSetting("agent_conversations_enabled", enabled);
      invalidateSettings();
    }
  }
  if (patch.rest_fallback_enabled !== undefined) {
    const enabled = patch.rest_fallback_enabled === true;
    if (restFallbackEnabled() !== enabled) {
      setSetting("rest_fallback_enabled", enabled ? "true" : "false");
      invalidateSettings();
    }
  }
  if (patch.rest_usage_enabled !== undefined) {
    const enabled = patch.rest_usage_enabled === true;
    if (restUsageEnabled() !== enabled) {
      setSetting("rest_usage_enabled", enabled ? "true" : "false");
      // Either way the coverage span ends: requests made while recording was off were never
      // recorded, and one sent before the switch must not count in the span after it.
      endGithubRestCoverage();
      invalidateSettings();
    }
  }
  if (greptileBudgetValue !== undefined) setSetting("greptile_budget", greptileBudgetValue);
  if (patch.quick_generate_enabled !== undefined) {
    const enabled = patch.quick_generate_enabled === true;
    if (quickGenerateEnabled() !== enabled) {
      setSetting("quick_generate_enabled", enabled ? "true" : "false");
      invalidateSettings();
    }
  }
  if (patch.ask_view_enabled !== undefined) {
    const enabled = patch.ask_view_enabled === true;
    if (askViewEnabled() !== enabled) {
      setSetting("ask_view_enabled", enabled ? "true" : "false");
      invalidateSettings();
    }
  }
  if (quickGenerateKey !== undefined) setSetting("quick_generate_key", quickGenerateKey);
  if (quickGenerateModel !== undefined) setSetting("quick_generate_model", quickGenerateModel);
  if (quickGenerateEnvFile !== undefined && quickGenerateEnvFile !== (getSetting("quick_generate_env_file") ?? "")) {
    setSetting("quick_generate_env_file", quickGenerateEnvFile);
    invalidateSettings();
  }
  if (patch.agent_harness !== undefined) setSetting("agent_harness", normalizeHarness(patch.agent_harness));
  if (patch.relay_url !== undefined) setSetting("relay_url", patch.relay_url.trim());
  if (patch.usage_stats !== undefined) {
    const value = patch.usage_stats === true ? "on" : "off";
    if ((getSetting("usage_stats") ?? "on") !== value) {
      setSetting("usage_stats", value);
      invalidateSettings();
    }
  }
  if (patch.error_reports !== undefined) {
    const value = patch.error_reports === true ? "on" : "off";
    if ((getSetting(ERROR_REPORTS_SETTING) ?? "off") !== value) {
      setSetting(ERROR_REPORTS_SETTING, value);
      invalidateSettings();
    }
  }
  if (notifications !== undefined) {
    const previous = notificationSettings();
    const changed = JSON.stringify(previous) !== JSON.stringify(notifications);
    if (changed) {
      setSetting("notifications", JSON.stringify(notifications));
      if (!previous.enabled && notifications.enabled) setSetting("notifications_enabled_at", new Date().toISOString());
      notificationSettingsChanged();
    }
  }
  return readSettings();
}
