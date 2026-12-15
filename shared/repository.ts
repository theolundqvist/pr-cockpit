// Existing owner/name keys stay byte-for-byte identical. GitLab projects include their host and full namespace.
const projectPart = /^(?!\.{1,2}$)[a-zA-Z0-9_.-]+$/;
const gitlabHost = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]+$/;

export function isGitLab(repo: string): boolean {
  return repo.indexOf("/", repo.indexOf("/") + 1) !== -1;
}

export function validRepo(repo: unknown): repo is string {
  if (typeof repo !== "string") return false;
  const parts = repo.split("/");
  return parts.length >= 2 && parts.every((part) => projectPart.test(part)) &&
    (parts.length === 2 ? !parts[0]!.includes(".") : gitlabHost.test(parts[0]!) && parts[0] !== "github.com");
}

export function repositoryKey(input: string): string {
  const key = input.trim().replace(/^https:\/\//i, "").replace(/\/$/, "").replace(/^github\.com\//i, "");
  if (!validRepo(key)) throw new Error("Use owner/repo or a GitLab project path with its host.");
  return key;
}

export function repositoryUrl(repo: string): string {
  return `https://${isGitLab(repo) ? repo : `github.com/${repo}`}`;
}

export function reviewUrl(repo: string, number: number): string {
  return `${repositoryUrl(repo)}/${isGitLab(repo) ? "-/merge_requests" : "pull"}/${number}`;
}

export function reviewNumber(repo: string, number: number): string {
  return `${isGitLab(repo) ? "!" : "#"}${number}`;
}

export function reviewRef(input: string): { repo: string; number: number } | null {
  const match = /^(?:https:\/\/)?(.+?)(#|!|\/pull\/|\/-\/merge_requests\/)([1-9]\d*)(?:[/?#].*)?$/.exec(input);
  if (!match) return null;
  const repo = match[1]!.replace(/^github\.com\//, "");
  const number = Number(match[3]);
  if (!validRepo(repo) || !Number.isSafeInteger(number)) return null;
  if (match[2] !== "#" && (match[2] === "/pull/") === isGitLab(repo)) return null;
  return { repo, number };
}

export function projectName(repo: string): string {
  return repo.slice(repo.lastIndexOf("/") + 1);
}

export function reviewFeatures(repo: string) {
  return isGitLab(repo) ? gitlabFeatures : githubFeatures;
}

const githubFeatures = {
  service: "GitHub", request: "PR", checks: "Actions", pendingReviews: true, requestChanges: true,
  nativeAutoMerge: true, conflictEditor: true, taskEdits: true, markGenerated: true, rebaseMerge: true,
};
const gitlabFeatures = {
  service: "GitLab", request: "MR", checks: "Pipelines", pendingReviews: false, requestChanges: false,
  nativeAutoMerge: false, conflictEditor: false, taskEdits: false, markGenerated: false, rebaseMerge: false,
};
