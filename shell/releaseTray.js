const { protocolAction } = require("./protocolArgv");

const LIGHT_COLORS = { green: 32, red: 31, running: 33, unknown: 90 };
const NO_ROW = { light: "unknown", stale: true };

function dot(light, stale) {
  return `\x1b[${LIGHT_COLORS[light] ?? LIGHT_COLORS.unknown}m${stale ? "○" : "●"}\x1b[0m`;
}

function lightRows(status) {
  const row = (kind) => status.rows.find((candidate) => candidate.kind === kind) ?? NO_ROW;
  return { staging: row("staging"), production: row("production") };
}

function releaseTrayTitle(status) {
  if (!status) return `${dot("unknown", true)}${dot("unknown", true)}`;
  if (!status.configured) return "";
  const { staging, production } = lightRows(status);
  const pending = status.release.items.length;
  return `${dot(staging.light, staging.stale)}${dot(production.light, production.stale)}${pending ? ` \x1b[33m${pending}\x1b[0m` : ""}`;
}

function releaseTrayTooltip(status) {
  if (!status) return "Release status unavailable";
  if (!status.configured) return "PR Cockpit";
  const { staging, production } = lightRows(status);
  const pending = status.release.items.length;
  return `Staging ${staging.light}${staging.stale ? " (stale)" : ""} · Prod ${production.light}${pending ? ` · ${pending} to sign off` : ""}`;
}

function releaseLinkTarget(url) {
  if (typeof url !== "string") return null;
  if (url.startsWith("https://")) return "external";
  return protocolAction(url)?.type === "open-pr" ? "pr" : null;
}

function releaseMenuRows(status, rowLabel) {
  if (!status) return [{ label: "Release status unavailable", url: null, target: null }];
  if (!status.configured) return [];
  return status.rows.map((row) => ({
    label: row.kind === "item" ? `    ${rowLabel(row)}` : rowLabel(row),
    url: row.url,
    target: releaseLinkTarget(row.url),
  }));
}

module.exports = { releaseLinkTarget, releaseMenuRows, releaseTrayTitle, releaseTrayTooltip };
