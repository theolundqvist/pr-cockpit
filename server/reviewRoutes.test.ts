import { expect, test } from "bun:test";
import { repositoryKey, reviewNumber, reviewRef, reviewUrl, validRepo } from "../shared/repository.ts";
import { repositoryRoute, reviewRoute } from "./reviewRoutes.ts";

const project = "gitlab.com/group/2024/service";

test("review links preserve GitHub keys and every GitLab group, including numeric segments", () => {
  for (const repo of ["group/service", project, "code.example.org/group/service", "gitlab.com/42/7"]) {
    const expected = { repo, number: 17 };
    expect(reviewRef(reviewUrl(repo, 17))).toEqual(expected);
    expect(reviewRef(`${repo}${reviewNumber(repo, 17)}`)).toEqual(expected);
    expect(reviewRoute(`/api/agent/pr/${repo}/17/runs/99/cache`)).toEqual({ repo, num: 17, resource: "runs/99/cache", agent: true });
    expect(reviewRoute(`/api/pr/${repo}/17/actions/jobs/8/log`)).toEqual({ repo, num: 17, resource: "actions/jobs/8/log", agent: false });
    expect(repositoryRoute(`/api/actions/runs/${repo}/123/rerun-failed-jobs`)).toEqual({ repo, resource: "123" });
  }
  expect(repositoryKey("https://github.com/group/service/")).toBe("group/service");
  expect(repositoryKey(`https://${project}`)).toBe(project);
  expect(reviewRef(`${project}#17`)).toEqual({ repo: project, number: 17 });
  expect(reviewUrl(project, 17)).toBe(`https://${project}/-/merge_requests/17`);
});

test("malformed host, path and number cannot change a request's provider or target", () => {
  for (const repo of ["gitlab.com/user", "owner/repo/extra", "github.com/user/repo", "user/..", "gitlab.com/a/../b", "gitlab.com/a%2fb/c", "gitlab.com//b", "gitlab.com@other.example/a/b"]) {
    expect(validRepo(repo)).toBe(false);
    expect(reviewRoute(`/api/pr/${repo}/17`)).toBeNull();
  }
  for (const input of ["org/project!5", `${project}/pull/17`, `${project}!0`, `${project}!9007199254740992`]) expect(reviewRef(input)).toBeNull();
});
