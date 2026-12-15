import { pages, projectPath, request } from "./gitlabClient.ts";
import type { RunJob, WorkflowRun } from "./review.ts";

export interface Pipeline {
  id: number;
  iid: number;
  project_id: number;
  ref: string;
  sha: string;
  name?: string | null;
  status: string;
  source: string;
  created_at: string;
  updated_at: string;
  web_url: string;
}

interface Job {
  id: number;
  name: string;
  stage: string;
  status: string;
  web_url: string;
  started_at: string | null;
  finished_at: string | null;
  pipeline: Pipeline;
}

export function pipelineState(status?: string): string {
  if (!status || status === "skipped") return "NONE";
  if (status === "success") return "SUCCESS";
  if (status === "failed" || status === "canceled") return "FAILURE";
  return "PENDING";
}

function runState(status: string) {
  switch (status) {
    case "success": case "failed": case "canceled": case "skipped": case "manual":
      return { status: "completed", conclusion: status === "failed" ? "failure" : status === "canceled" ? "cancelled" : status === "manual" ? "skipped" : status };
    default: return { status: status === "running" ? "in_progress" : "queued", conclusion: null };
  }
}

export function workflowRun(pipeline: Pipeline, head = pipeline.sha, branch = pipeline.ref): WorkflowRun {
  return {
    id: pipeline.id, run_attempt: 1, head_sha: head, head_branch: branch,
    name: pipeline.name || pipeline.source || "Pipeline", path: ".gitlab-ci.yml",
    display_title: `${branch} · #${pipeline.iid}`, event: pipeline.source, ...runState(pipeline.status),
    created_at: pipeline.created_at, updated_at: pipeline.updated_at, run_number: pipeline.iid, html_url: pipeline.web_url,
  };
}

export async function fetchWorkflowRuns(repo: string, headSha: string): Promise<WorkflowRun[]> {
  return (await pages<Pipeline>(`${projectPath(repo)}/pipelines`, { sha: headSha })).map((pipeline) => workflowRun(pipeline));
}

export async function fetchRecentWorkflowRuns(repo: string, maxPages = 2): Promise<WorkflowRun[]> {
  return (await pages<Pipeline>(`${projectPath(repo)}/pipelines`, {}, maxPages)).map((pipeline) => workflowRun(pipeline));
}

export async function fetchWorkflowRun(repo: string, runId: number): Promise<WorkflowRun> {
  return workflowRun(await request<Pipeline>(`${projectPath(repo)}/pipelines/${runId}`));
}

export async function fetchRunJobs(repo: string, runId: number): Promise<RunJob[]> {
  const jobs = await pages<Job>(`${projectPath(repo)}/pipelines/${runId}/jobs`);
  return jobs.reverse().map((job) => ({
    id: job.id, run_id: runId, run_attempt: 1, head_sha: job.pipeline.sha, head_branch: job.pipeline.ref,
    name: `${job.stage} / ${job.name}`, ...runState(job.status), started_at: job.started_at,
    completed_at: job.finished_at, html_url: job.web_url, steps: [],
  }));
}

export function fetchJobLog(repo: string, jobId: number): Promise<string> {
  return request(`${projectPath(repo)}/jobs/${jobId}/trace`, { text: true });
}

export async function rerunFailedJobs(repo: string, runId: number): Promise<void> {
  await request(`${projectPath(repo)}/pipelines/${runId}/retry`, { method: "POST" });
}
