import { normalizePrGrouping } from "../../../shared/prGrouping.ts";
import { fetchSettings } from "./api.js";

// Registered only after the opt-in board module loads; recovery outlives its canvas.
export const whiteboardSession = $state({ current: null });

// agents seeded with the built-in keybinds so handlers work before /api/settings resolves
export const prefs = $state({
  loaded: false,
  prGrouping: normalizePrGrouping(null),
  hideSidebar: false,
  hideExcludedDefault: true,
  newestCommentsFirst: false,
  testPathRegex: "",
  diffLayout: "split",
  notificationsEnabled: false,
  pendingReviewsEnabled: true,
  descriptionUnreadDots: true,
  inboxLabels: "off",
  whiteboardEnabled: false,
  githubStacksEnabled: false,
  commentLinksEnabled: false,
  conflictEditorEnabled: false,
  safeMergeApprovalEnabled: false,
  groupDragEnabled: true,
  queueTimeControlsEnabled: true,
  cookingSectionEnabled: false,
  mergedByMeNotificationsEnabled: false,
  reviewFileMenuEnabled: true,
  fileFinderEnabled: false,
  hiddenReviewPaths: {},
  restFallbackEnabled: true,
  quickGenerateEnabled: false,
  askViewEnabled: true,
  agentConversationsEnabled: true,
  quickGenerateEnvFile: "",
  personalQuickActions: "",
  // off until settings say otherwise, so nothing is counted before they load
  usageStats: false,
  usageStatsForcedOff: false,
  errorReports: false,
  errorReportsForcedOff: false,
  agents: [
    { id: "fixer", name: "Auto-merge fixer", enabled: true, trigger: "keybind", keybind: "a", model: "opus", prompt_template: "" },
    { id: "autofix", name: "Auto-fix", enabled: true, trigger: "keybind", keybind: "f", model: "opus", prompt_template: "" },
  ],
});

export function setPrefs(settings) {
  prefs.prGrouping = normalizePrGrouping(settings.pr_grouping);
  prefs.hideSidebar = settings.hide_sidebar === true;
  prefs.hideExcludedDefault = settings.hide_tests_default;
  prefs.newestCommentsFirst = settings.newest_comments_first === true;
  prefs.testPathRegex = settings.test_path_regex;
  prefs.diffLayout = settings.diff_layout === "unified" ? "unified" : "split";
  prefs.agents = settings.agents;
  prefs.notificationsEnabled = settings.notifications?.enabled === true;
  prefs.pendingReviewsEnabled = settings.pending_reviews_enabled === true;
  prefs.descriptionUnreadDots = settings.description_unread_dots === true;
  prefs.inboxLabels = settings.inbox_labels === "dot" || settings.inbox_labels === "name" ? settings.inbox_labels : "off";
  prefs.whiteboardEnabled = settings.whiteboard_enabled === true;
  prefs.githubStacksEnabled = settings.github_stacks_enabled === true;
  prefs.commentLinksEnabled = settings.comment_links_enabled === true;
  prefs.conflictEditorEnabled = settings.conflict_editor_enabled === true;
  prefs.safeMergeApprovalEnabled = settings.safe_merge_approval_enabled === true;
  prefs.groupDragEnabled = settings.group_drag_enabled === true;
  prefs.cookingSectionEnabled = settings.cooking_section_enabled === true;
  prefs.mergedByMeNotificationsEnabled = settings.merged_by_me_notifications_enabled === true;
  prefs.queueTimeControlsEnabled = settings.queue_time_controls_enabled === true;
  prefs.reviewFileMenuEnabled = settings.review_file_menu_enabled === true;
  prefs.fileFinderEnabled = settings.file_finder_enabled === true;
  prefs.hiddenReviewPaths = settings.hidden_review_paths ?? {};
  prefs.restFallbackEnabled = settings.rest_fallback_enabled !== false;
  prefs.quickGenerateEnabled = settings.quick_generate_enabled === true;
  prefs.askViewEnabled = settings.ask_view_enabled === true;
  prefs.agentConversationsEnabled = settings.agent_conversations_enabled === true;
  prefs.quickGenerateEnvFile = settings.quick_generate_env_file ?? "";
  prefs.personalQuickActions = settings.personal_quick_actions ?? "";
  prefs.usageStats = settings.usage_stats === true;
  prefs.usageStatsForcedOff = settings.usage_stats_forced_off === true;
  prefs.errorReports = settings.error_reports === true;
  prefs.errorReportsForcedOff = settings.error_reports_forced_off === true;
  whiteboardSession.current?.setEnabled(prefs.whiteboardEnabled);
  prefs.loaded = true;
}

export function initPrefs() {
  fetchSettings().then(setPrefs).catch(() => {});
}
