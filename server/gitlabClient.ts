import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isGitLab, validRepo } from "../shared/repository.ts";
import { createConcurrencyLimit } from "./concurrency.ts";

export class GitLabError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "GitLabError";
  }
}

export interface GitLabUser {
  id: number;
  username: string;
  avatar_url?: string | null;
  bot?: boolean;
}

export const gitlabHost = Bun.env.COCKPIT_GITLAB_HOST?.trim().toLowerCase() || "gitlab.com";
const dataDir = Bun.env.COCKPIT_DATA_DIR ?? "data";
const tokenPath = join(dataDir, `gitlab-${gitlabHost}.token`);
const configuredToken = Bun.env.COCKPIT_GITLAB_TOKEN?.trim();
const limit = createConcurrencyLimit(6);
let cachedToken: Promise<string | null> | undefined;
let viewer: Promise<GitLabUser | null> | undefined;

function checkHost(): void {
  if (!validRepo(`${gitlabHost}/group/project`) || gitlabHost.includes("/")) throw new GitLabError("Invalid COCKPIT_GITLAB_HOST", 400);
  if (Bun.env.COCKPIT_MOCK === "1") throw new GitLabError("GitLab is unavailable in fixture mode", 403);
}

export function projectPath(repo: string): string {
  checkHost();
  if (!isGitLab(repo) || !validRepo(repo) || !repo.startsWith(`${gitlabHost}/`)) {
    throw new GitLabError(`Choose a GitLab project on ${gitlabHost}`, 400);
  }
  return `/projects/${encodeURIComponent(repo.slice(gitlabHost.length + 1))}`;
}

export async function gitlabToken(): Promise<string | null> {
  checkHost();
  if (configuredToken) return configuredToken;
  return cachedToken ??= readFile(tokenPath, "utf8").catch((err) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
}

export function gitlabViewer(): Promise<GitLabUser | null> {
  return viewer ??= gitlabToken().then((token) => token ? request<GitLabUser>("/user", { token }) : null)
    .catch((error) => { viewer = undefined; throw error; });
}

export async function connectGitLab(token: string | null): Promise<GitLabUser | null> {
  checkHost();
  if (configuredToken) throw new GitLabError("The GitLab account is managed by the server environment.", 409);
  let user: GitLabUser | null = null;
  if (token === null) {
    await rm(tokenPath, { force: true });
  } else {
    if (!token || /\s/.test(token)) throw new GitLabError("Enter a GitLab access token.", 400);
    user = await request<GitLabUser>("/user", { token });
    if (!user.username || !Number.isSafeInteger(user.id)) throw new GitLabError("GitLab did not return a user.", 502);
    await mkdir(dataDir, { recursive: true });
    const temp = `${tokenPath}.${crypto.randomUUID()}`;
    await writeFile(temp, token, { mode: 0o600, flag: "wx" });
    await rename(temp, tokenPath);
  }
  cachedToken = Promise.resolve(token);
  viewer = Promise.resolve(user);
  return user;
}

export async function gitlabAccount() {
  return { host: gitlabHost, login: (await gitlabViewer())?.username ?? null, managed: Boolean(configuredToken) };
}

type Query = Record<string, string | number>;
type RequestOptions = { query?: Query; method?: "POST" | "PUT" | "DELETE"; body?: object; token?: string; text?: boolean };

async function send(path: string, options: RequestOptions): Promise<Response> {
  checkHost();
  const token = options.token ?? await gitlabToken();
  if (options.method && !token) throw new GitLabError("Connect GitLab in Workspace settings to make changes.", 401);
  const url = new URL(`https://${gitlabHost}/api/v4${path}`);
  if (!url.pathname.startsWith("/api/v4/") || url.host !== gitlabHost) throw new GitLabError("Invalid GitLab API path", 400);
  for (const [key, value] of Object.entries(options.query ?? {})) url.searchParams.set(key, String(value));
  const headers = new Headers();
  if (token) headers.set("private-token", token);
  if (options.body) headers.set("content-type", "application/json");
  let response: Response;
  try {
    response = await fetch(url, { method: options.method, redirect: "error", headers, body: options.body && JSON.stringify(options.body), signal: AbortSignal.timeout(30_000) });
  } catch {
    throw new GitLabError(`Could not reach ${gitlabHost}. Check your network and GitLab host.`, 502);
  }
  if (!response.ok) {
    const messages: Record<number, string> = {
      401: "GitLab sign-in required. Check your access token in Workspace settings.",
      403: "GitLab denied access. Check your project role and token scope.",
      404: "GitLab project or resource not found or inaccessible.",
      409: "The merge request changed. Refresh and review it again.",
      429: "GitLab rate limit reached. Try again after the limit resets.",
    };
    await response.body?.cancel();
    throw new GitLabError(messages[response.status] ?? `GitLab request failed (HTTP ${response.status})`, response.status);
  }
  return response;
}

export function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  return limit(async () => {
    const response = await send(path, options);
    if (response.status === 204 || response.headers.get("content-length") === "0") return undefined as T;
    return (options.text ? await response.text() : await response.json()) as T;
  });
}

export async function pages<T>(path: string, query: Query = {}, maxPages = Infinity): Promise<T[]> {
  const items: T[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const { rows, next, link } = await limit(async () => {
      const response = await send(path, { query: { ...query, page, per_page: 100 } });
      return { rows: await response.json() as T[], next: response.headers.get("x-next-page"), link: response.headers.get("link") };
    });
    if (!Array.isArray(rows)) throw new GitLabError("Invalid GitLab collection response", 502);
    items.push(...rows);
    if (next !== null ? !next : link ? !link.includes('rel="next"') : rows.length < 100) break;
    if (!rows.length || (next && Number(next) !== page + 1)) throw new GitLabError("Incomplete GitLab pagination", 502);
  }
  return items;
}
