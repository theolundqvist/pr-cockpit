import { isGitLab } from "../shared/repository.ts";
import { fetchPullRequestStacks, fetchStackMergeResult, GithubRequestError, linkPullRequestStack, submitStackMerge } from "./github.ts";
import type { GithubUsageSource } from "./githubUsage.ts";
import type { MergeMethod } from "./mergeMethod.ts";

export type StackLayer = {
  position: number;
  number: number;
  title: string;
  url: string;
  state: "OPEN" | "MERGED" | "CLOSED";
  draft: boolean;
  headRef: string;
  headSha: string;
  baseRef: string;
  mergeState: string;
  queued: boolean;
};

export type PullRequestStack = {
  number: number;
  url: string;
  baseRef: string;
  mergeQueue: boolean;
  layers: StackLayer[];
};

export type ReviewedStack = {
  bypassRules?: boolean;
  stack: number;
  baseRef: string;
  layers: Array<{ number: number; headSha: string }>;
  method: MergeMethod;
};

export class StackMergeError extends Error {}

const STACK_LOOKUP_TTL_MS = 60_000;
const STACK_MERGE_WAIT_MS = 10 * 60_000;
const lookups = new Map<string, { at: number; stack: Promise<PullRequestStack | null> }>();

export async function lookupStack(
  repo: string,
  number: number,
  source: GithubUsageSource,
  fresh = false,
): Promise<{ stack: PullRequestStack | null; fetchedAt: string }> {
  if (isGitLab(repo)) return { stack: null, fetchedAt: new Date().toISOString() };
  const key = `${repo}#${number}`;
  let lookup = lookups.get(key);
  if (!lookup || fresh || Date.now() - lookup.at > STACK_LOOKUP_TTL_MS) {
    for (const [stale, { at }] of lookups) if (Date.now() - at > STACK_LOOKUP_TTL_MS) lookups.delete(stale);
    const read = { at: Date.now(), stack: fetchPullRequestStacks(repo, [number], source).then(([stack]) => stack ?? null) };
    lookup = read;
    lookups.set(key, read);
    read.stack.then((stack) => {
      if (lookups.get(key) !== read) return;
      for (const layer of stack?.layers ?? []) {
        const member = `${repo}#${layer.number}`;
        if ((lookups.get(member)?.at ?? 0) < read.at) lookups.set(member, read);
      }
    }, () => {
      if (lookups.get(key) === read) lookups.delete(key);
    });
  }
  return { stack: await lookup.stack, fetchedAt: new Date(lookup.at).toISOString() };
}

function forgetStacks(repo: string): void {
  for (const key of lookups.keys()) if (key.startsWith(`${repo}#`)) lookups.delete(key);
}

export function planStackMerge(stack: PullRequestStack, through: number): { layers: StackLayer[]; blocker: string | null } {
  const top = stack.layers.findIndex((layer) => layer.number === through);
  if (top < 0) return { layers: [], blocker: `#${through} is not in stack #${stack.number}` };
  if (stack.layers[top]!.state === "MERGED") return { layers: [], blocker: `#${through} is already merged` };
  const layers = stack.layers.slice(0, top + 1).filter((layer) => layer.state !== "MERGED");
  const closed = layers.find((layer) => layer.state === "CLOSED");
  const draft = layers.find((layer) => layer.draft);
  return {
    layers,
    blocker: closed ? `#${closed.number} is closed` : draft ? `#${draft.number} is a draft` : null,
  };
}

export async function startStackMerge(repo: string, through: number, reviewed: ReviewedStack): Promise<string | null> {
  try {
    const [stack] = await fetchPullRequestStacks(repo, [through], "user action");
    if (!stack) throw new StackMergeError(`#${through} is not in a GitHub stack`);
    const { layers, blocker } = planStackMerge(stack, through);
    if (!layers.length) throw new StackMergeError(blocker!);
    if (stack.number !== reviewed.stack || stack.baseRef !== reviewed.baseRef
      || layers.length !== reviewed.layers.length || layers.some((layer, index) => layer.number !== reviewed.layers[index]!.number)) {
      throw new StackMergeError(`The stack below #${through} changed; review it again before merging`);
    }
    for (const [index, layer] of layers.entries()) {
      const head = reviewed.layers[index]!.headSha;
      if (layer.headSha !== head) {
        throw new StackMergeError(`#${layer.number} head moved from ${head.slice(0, 7)} to ${layer.headSha.slice(0, 7)}; review the new head before merging`);
      }
    }
    if (blocker) throw new StackMergeError(blocker);
    const head = reviewed.layers.at(-1)!.headSha;
    const method = stack.mergeQueue ? null : reviewed.method;
    if (stack.mergeQueue && reviewed.bypassRules) throw new StackMergeError("Cannot bypass a merge queue");
    const result = await submitStackMerge(repo, through, head, method, reviewed.bypassRules);
    if (result.status === "failed") throw new StackMergeError(`GitHub did not merge the stack: ${result.details.message}`);
    if (result.status !== "pending") return null;
    if (result.existing && (result.details.expected_head_sha !== head || (method !== null && result.details.merge_method !== method))) {
      throw new StackMergeError("GitHub is already running a merge request with other options for this stack");
    }
    return result.details.uuid;
  } finally {
    forgetStacks(repo);
  }
}

export async function awaitStackMerge(repo: string, through: number, uuid: string, wanted: () => boolean): Promise<void> {
  const deadline = Date.now() + STACK_MERGE_WAIT_MS;
  for (let delay = 1_000; ; delay = Math.min(delay * 2, 15_000)) {
    if (Date.now() + delay > deadline) throw new StackMergeError("GitHub is still merging this stack; retry to keep waiting for its result");
    await Bun.sleep(delay);
    if (!wanted()) return;
    const result = await fetchStackMergeResult(repo, through, uuid).catch((error) => {
      if (error instanceof GithubRequestError && error.status === 404) throw new StackMergeError("GitHub no longer has this stack merge request");
      throw error;
    });
    if (result.status === "failed") throw new StackMergeError(`GitHub did not merge the stack: ${result.details.message}`);
    if (result.status !== "pending") return forgetStacks(repo);
  }
}

export async function linkStack(repo: string, pullRequests: number[]): Promise<void> {
  const stacks = (await fetchPullRequestStacks(repo, pullRequests, "user action")).filter((stack) => stack !== null);
  const numbers = [...new Set(stacks.map((stack) => stack.number))];
  if (numbers.length > 1) throw new Error(`These pull requests are in stacks ${numbers.map((number) => `#${number}`).join(" and ")}; a link extends one stack`);
  const members = stacks[0]?.layers.map((layer) => layer.number) ?? [];
  if (members.some((number, index) => pullRequests[index] !== number)) {
    throw new Error(`Stack #${numbers[0]} is ${members.map((number) => `#${number}`).join(", ")}; list those first, then the pull requests to add on top`);
  }
  const added = pullRequests.slice(members.length);
  if (added.length) await linkPullRequestStack(repo, added, numbers[0] ?? null);
  forgetStacks(repo);
}
