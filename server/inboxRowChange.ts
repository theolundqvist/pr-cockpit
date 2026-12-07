import type { PrRow } from "./db.ts";

// Whether a stored PR changed anything the inbox shows. The inbox reads every prs column and the detail except its
// check runs (lastCommit), which only the PR page lists; checks that move the inbox change ci_status. fetched_at advances
// on every refresh and is shown nowhere, so a refresh that found nothing new changes nothing.
export function inboxRowChanged(previous: PrRow, next: PrRow): boolean {
  for (const column of Object.keys(next) as Array<keyof PrRow>) {
    if (column !== "fetched_at" && column !== "detail_json" && previous[column] !== next[column]) return true;
  }
  if (previous.detail_json === next.detail_json) return false;
  const { lastCommit: _previousChecks, ...before } = JSON.parse(previous.detail_json);
  const { lastCommit: _nextChecks, ...after } = JSON.parse(next.detail_json);
  return JSON.stringify(before) !== JSON.stringify(after);
}
