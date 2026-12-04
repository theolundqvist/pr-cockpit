import { countGreptileRequestsSince, prHasGreptileRequest } from "./db.ts";
import type { PrDetail } from "./github.ts";
import type { MutationPayload } from "./mutations.ts";
import { GREPTILE_MENTION_RE, greptileRequested } from "./poller.ts";
import { greptileBudget } from "./settings.ts";

const GREPTILE_WINDOW_MS = 30 * 24 * 60 * 60_000;
const GREPTILE_COST = "Greptile costs $1 per review against a shared monthly budget; settle later findings with the other reviewer and your own read of the diff.";

// A checkbox tick sends the description only as the client's preview; GitHub never receives that text.
export function requestsGreptile(payload: MutationPayload): boolean {
  if (!("body" in payload) || !GREPTILE_MENTION_RE.test(payload.body)) return false;
  return payload.kind !== "edit-body" || payload.tasks === undefined;
}

export function greptileUsage(now = Date.now()): { used: number; budget: number | null } {
  return { used: countGreptileRequestsSince(new Date(now - GREPTILE_WINDOW_MS).toISOString()), budget: greptileBudget() };
}

export function greptileRefusal(repo: string, number: number, detail: PrDetail, payload: MutationPayload): string | null {
  const budget = greptileBudget();
  if (budget === null || !requestsGreptile(payload)) return null;
  if (greptileRequested(detail) || prHasGreptileRequest(repo, number)) {
    return `Greptile request refused: ${repo}#${number} already had a Greptile request or review, and agents get one per PR. ${GREPTILE_COST}`;
  }
  const { used } = greptileUsage();
  if (used >= budget) {
    return `Greptile request refused: Cockpit sent ${used} Greptile requests in the last 30 days, reaching its cap of ${budget}. ${GREPTILE_COST}`;
  }
  return null;
}
