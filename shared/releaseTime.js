const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (n) => String(n).padStart(2, "0");

/** @param {string | null | undefined} iso */
export function backendReleasedText(iso) {
  const at = iso ? new Date(iso) : null;
  if (!at || Number.isNaN(at.getTime())) return "backend release time unknown";
  return `backend released ${MONTHS[at.getMonth()]} ${at.getDate()} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/**
 * Only the staging and production lines carry a release time.
 * @param {{ kind: string, backendReleasedAt?: string | null }} row
 */
export function releaseRowTime(row) {
  return row.kind === "staging" || row.kind === "production" ? backendReleasedText(row.backendReleasedAt) : null;
}

/** @param {{ kind: string, label: string, backendReleasedAt?: string | null }} row */
export function releaseRowLabel(row) {
  const time = releaseRowTime(row);
  return time ? `${row.label} · ${time}` : row.label;
}
