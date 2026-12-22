import { expect, test } from "bun:test";
import { startCockpitServer } from "./cockpitServer.ts";
import { db, markWorkflowRunReconciled, recordPrWebhookActivity, takeChangedScopes, upsertWorkflowRun } from "./db.ts";
import { invalidatePr, publishChange } from "./rendererInvalidation.ts";

const repo = "cockpit-test/change-events";
const head = "c".repeat(40);
const run = (pr_number: number | null) => upsertWorkflowRun({
  repo, run_id: 71, run_attempt: 1, pr_number, head_sha: head, head_branch: "feature", workflow_name: "CI", workflow_path: "ci.yml",
  status: "in_progress", conclusion: null, event_at: "2026-12-22T10:00:00Z", html_url: null,
});

test("stored run and webhook writes reach only the listeners of that PR or run, also through a replica", async () => {
  let sourcePort = 0;
  const replica = startCockpitServer(0, () => new Response(), "", (scope) => `ws://127.0.0.1:${sourcePort}/api/events?scope=${encodeURIComponent(scope)}`);
  // Started last, so it owns the process-wide publisher.
  const source = startCockpitServer(0, () => new Response(), "");
  sourcePort = source.port!;
  const received: Record<string, string[]> = {};
  const sockets: WebSocket[] = [];
  const follow = async (name: string, port: number, scope: string | null) => {
    const events: string[] = received[name] = [];
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/events${scope ? `?scope=${encodeURIComponent(scope)}` : ""}`);
    sockets.push(socket);
    await new Promise<void>((resolve) => {
      if (!scope) socket.onopen = () => resolve();
      socket.onmessage = ({ data }) => {
        const { type } = JSON.parse(data);
        if (type === "subscribed") resolve();
        else events.push(type);
      };
    });
  };
  const publish = async () => {
    takeChangedScopes().forEach(publishChange);
    await Bun.sleep(100);
    const seen = structuredClone(received);
    for (const events of Object.values(received)) events.length = 0;
    return seen;
  };
  try {
    takeChangedScopes();
    await follow("pr", source.port!, `${repo}#1`);
    await follow("otherPr", source.port!, `${repo}#2`);
    await follow("run", source.port!, `${repo}@71`);
    await follow("replicaRun", replica.port!, `${repo}@71`);
    await follow("renderer", source.port!, null);
    const quiet = { pr: [], otherPr: [], run: [], replicaRun: [], renderer: [] };

    expect(await publish()).toEqual(quiet);
    run(null);
    expect(await publish()).toEqual({ ...quiet, run: ["change"], replicaRun: ["change"] });
    run(1);
    expect(await publish()).toEqual({ ...quiet, pr: ["change"], run: ["change"], replicaRun: ["change"] });
    markWorkflowRunReconciled(repo, 71, 1);
    expect(await publish()).toEqual({ ...quiet, pr: ["change"], run: ["change"], replicaRun: ["change"] });
    recordPrWebhookActivity(repo, 2, new Date().toISOString());
    expect(await publish()).toEqual({ ...quiet, otherPr: ["change"] });
    invalidatePr(repo, 1);
    expect(await publish()).toEqual({ ...quiet, pr: ["pr"], renderer: ["pr"] });
    expect(await publish()).toEqual(quiet);
  } finally {
    for (const socket of sockets) socket.close();
    source.stop(true);
    replica.stop(true);
    for (const table of ["workflow_runs", "pr_webhook_activity"]) db.query(`DELETE FROM ${table} WHERE repo = ?`).run(repo);
  }
});
