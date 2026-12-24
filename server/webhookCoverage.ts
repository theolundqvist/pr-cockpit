// The relay client registers its coverage here, so Actions and poll code can ask without importing
// it (it imports them). Until it does, no repository counts as covered and everything polls.
let lookup: (repo: string) => number | null = () => null;

export function setWebhookCoverage(next: (repo: string) => number | null): void {
  lookup = next;
}

export function webhookCoverageSince(repo: string): number | null {
  return lookup(repo);
}

// Check events that name no PR and the merge state after a base push reach a stored PR only through
// the poll's comparison with GitHub, so a reader may trust coverage only while that keeps running.
const COMPARISON_VALID_MS = 5 * 60_000;
const comparedAt = new Map<string, number>();

export function noteReposCompared(repo: string, at: number): void {
  comparedAt.set(repo, at);
}

export function readerCoverageSince(repo: string): number | null {
  const compared = comparedAt.get(repo);
  return compared !== undefined && Date.now() - compared < COMPARISON_VALID_MS ? lookup(repo) : null;
}
