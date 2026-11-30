const { describe, expect, test } = require("bun:test");
const { releaseLinkTarget, releaseMenuRows, releaseTrayTitle, releaseTrayTooltip } = require("./releaseTray");

const status = (staging, stale, production, items = 0) => ({
  configured: true,
  staging: { light: "green", stale: false },
  production: { light: "green" },
  rows: [
    { kind: "staging", light: staging, stale, label: "", url: null },
    { kind: "production", light: production, stale: false, label: "", url: null },
  ],
  release: { items: Array.from({ length: items }, () => ({})) },
});

describe("release tray", () => {
  test("stays plain until release status is configured, hollow grey while it cannot be read", () => {
    expect(releaseTrayTitle({ configured: false })).toBe("");
    expect(releaseTrayTitle(null)).toBe("\x1b[90m○\x1b[0m\x1b[90m○\x1b[0m");
    expect(releaseTrayTooltip(null)).toBe("Release status unavailable");
  });

  test("colours the dots by the rows' effective lights, not the source gate state", () => {
    expect(releaseTrayTitle(status("red", true, "green"))).toBe("\x1b[31m○\x1b[0m\x1b[32m●\x1b[0m");
    expect(releaseTrayTooltip(status("red", true, "green"))).toBe("Staging red (stale) · Prod green");
    expect(releaseTrayTitle(status("red", false, "red"))).toBe("\x1b[31m●\x1b[0m\x1b[31m●\x1b[0m");
    expect(releaseTrayTooltip(status("red", false, "red"))).toBe("Staging red · Prod red");
  });

  test("adds a count only when sign-offs wait on the viewer", () => {
    expect(releaseTrayTitle(status("green", false, "running", 2))).toBe("\x1b[32m●\x1b[0m\x1b[33m●\x1b[0m \x1b[33m2\x1b[0m");
    expect(releaseTrayTooltip(status("green", false, "running", 2))).toBe("Staging green · Prod running · 2 to sign off");
  });

  test("opens runs in the browser, a valid PR in Cockpit, and nothing else", () => {
    expect(releaseLinkTarget("https://github.com/owner/repo/actions/runs/1")).toBe("external");
    expect(releaseLinkTarget("prcockpit://pr/owner/repo/42")).toBe("pr");
    expect(releaseLinkTarget(null)).toBeNull();
    expect(releaseLinkTarget("prcockpit://main")).toBeNull();
    expect(releaseLinkTarget("prcockpit://pr/owner/repo/0")).toBeNull();
    expect(releaseLinkTarget("http://example.test")).toBeNull();
  });

  test("menu lines are the server's rows with client labels, items indented under the sign-off line", () => {
    const row = (kind, label, url) => ({ kind, light: null, stale: false, label, url });
    const label = (r) => `${r.label}!`;
    expect(releaseMenuRows({
      configured: true,
      rows: [
        row("staging", "Staging — green", "https://a"),
        row("production", "Production — deployed abc1234", "prcockpit://pr/owner/repo/7"),
        row("signoff", "Your sign-off — 2 medium/high", "https://b"),
        row("item", "Medium · #1", null),
      ],
    }, label)).toEqual([
      { label: "Staging — green!", url: "https://a", target: "external" },
      { label: "Production — deployed abc1234!", url: "prcockpit://pr/owner/repo/7", target: "pr" },
      { label: "Your sign-off — 2 medium/high!", url: "https://b", target: "external" },
      { label: "    Medium · #1!", url: null, target: null },
    ]);
    expect(releaseMenuRows(null, label)).toEqual([{ label: "Release status unavailable", url: null, target: null }]);
    expect(releaseMenuRows({ configured: false }, label)).toEqual([]);
  });
});
