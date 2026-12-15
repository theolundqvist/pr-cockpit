import { validRepo } from "../shared/repository.ts";

// Parse from the resource end: any namespace segment, including the project name, can be numeric.
const review = /^\/api\/(agent\/)?pr\/(.+?)\/([1-9]\d*)(?:\/(actions\/jobs\/[^/]+\/log|actions\/(?:commits|graph)|runs\/[^/]+\/cache|threads\/[^/]+|[a-z-]+))?$/;
const repository = /^\/api\/agent\/repo\/(.+)\/(runs|logs|runs\/[^/]+\/cache)$/;
const retry = /^\/api\/actions\/runs\/(.+)\/([1-9]\d*)\/rerun-failed-jobs$/;

export function reviewRoute(path: string) {
  const match = review.exec(path);
  if (match) {
    const [, agent, repo, id, resource = ""] = match;
    if (!validRepo(repo) || !Number.isSafeInteger(Number(id))) return null;
    return { repo, num: Number(id), resource, agent: !!agent };
  }
  return null;
}

export function repositoryRoute(path: string) {
  const match = repository.exec(path) ?? retry.exec(path);
  if (!match || !validRepo(match[1])) return null;
  return { repo: match[1], resource: match[2]! };
}

export function trustedCli(req: Request, url: URL) {
  return /^(?:127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(req.headers.get("host") ?? url.host)
    && req.headers.get("x-pr-cockpit-cli") === "1";
}
