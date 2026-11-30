export interface ReleaseStatusConfig {
  repo: string;
  staging_branch: string;
  staging_status_context: string;
  production_branch: string;
  deploy_workflow: string;
  release_branch: string;
  release_review_check: string;
  staging_receipt_workflow?: string;
  staging_receipt_sender?: string;
  production_backend_status?: string;
}

const REF_RE = /^[A-Za-z0-9._/-]{1,200}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const WORKFLOW_RE = /^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/;
const BOT_RE = /^[A-Za-z0-9-]{1,100}\[bot\]$/;

export function normalizeReleaseStatusConfig(value: unknown): ReleaseStatusConfig | null {
  if (value === null || value === "") return null;
  if (!value || typeof value !== "object") throw new Error("invalid release status settings");
  const input = value as Record<string, unknown>;
  const field = (key: keyof ReleaseStatusConfig, pattern: RegExp): string => {
    const text = typeof input[key] === "string" ? (input[key] as string).trim() : "";
    if (!pattern.test(text)) throw new Error(`invalid release status ${key.replaceAll("_", " ")}`);
    return text;
  };
  const optional = (key: keyof ReleaseStatusConfig, pattern: RegExp): Partial<ReleaseStatusConfig> => {
    const text = typeof input[key] === "string" ? (input[key] as string).trim() : "";
    if (!text) return {};
    if (!pattern.test(text)) throw new Error(`invalid release status ${key.replaceAll("_", " ")}`);
    return { [key]: text };
  };
  return {
    repo: field("repo", REPO_RE),
    staging_branch: field("staging_branch", REF_RE),
    staging_status_context: field("staging_status_context", /^[^\n]{1,200}$/),
    production_branch: field("production_branch", REF_RE),
    deploy_workflow: field("deploy_workflow", WORKFLOW_RE),
    release_branch: field("release_branch", REF_RE),
    release_review_check: field("release_review_check", /^[^\n]{1,200}$/),
    ...optional("staging_receipt_workflow", WORKFLOW_RE),
    ...optional("staging_receipt_sender", BOT_RE),
    ...optional("production_backend_status", /^[^\n]{1,200}$/),
  };
}

export function parseStoredReleaseStatusConfig(stored: string | null): ReleaseStatusConfig | null {
  if (!stored) return null;
  try {
    return normalizeReleaseStatusConfig(JSON.parse(stored));
  } catch {
    return null;
  }
}
