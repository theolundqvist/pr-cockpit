const { describe, expect, test } = require("bun:test");
const { deepLinkHash, externalGithubUrl, protocolAction, protocolArgFromArgv } = require("./protocolArgv");

describe("prcockpit protocol argv", () => {
  test("keeps the raw desktop-entry URL and routes it through the canonical parser", () => {
    const url = "prcockpit://pr/scape-app/scape/123";
    expect(protocolArgFromArgv(["electron", "/runtime/shell", url])).toBe(url);
    expect(protocolAction(url)).toEqual({ type: "open-pr", owner: "scape-app", repo: "scape", number: "123", comment: null, tab: null });
    expect(deepLinkHash(url)).toBe("#/pr/scape-app/scape/123");
  });

  test("carries one comment target into the PR route", () => {
    expect(deepLinkHash("prcockpit://pr/acme/widgets/12?comment=discussion_r4348303060")).toBe("#/pr/acme/widgets/12?comment=discussion_r4348303060");
    expect(deepLinkHash("prcockpit://pr/acme/widgets/12?comment=issuecomment-7")).toBe("#/pr/acme/widgets/12?comment=issuecomment-7");
  });

  test.each([
    ["prcockpit://github.com/acme/widgets/pull/12", "#/pr/acme/widgets/12"],
    ["prcockpit://https://github.com/acme/widgets/pull/12", "#/pr/acme/widgets/12"],
    ["prcockpit:https://www.github.com/acme/widgets/pull/12/", "#/pr/acme/widgets/12"],
    ["prcockpit://github.com/acme/widgets/pull/12/files", "#/pr/acme/widgets/12/files"],
    ["prcockpit://github.com/acme/widgets/pull/12/changes/abc123..def456", "#/pr/acme/widgets/12/files"],
    ["prcockpit://github.com/acme/widgets/pull/12/checks?check_run_id=9", "#/pr/acme/widgets/12/actions"],
    ["prcockpit://github.com/acme/widgets/pull/12/commits/0123abc", "#/pr/acme/widgets/12"],
    ["prcockpit://github.com/acme/widgets/pull/12#discussion_r4348303060", "#/pr/acme/widgets/12?comment=discussion_r4348303060"],
    ["prcockpit://https://github.com/acme/widgets/pull/12?w=1#issuecomment-7", "#/pr/acme/widgets/12?comment=issuecomment-7"],
    ["prcockpit://github.com/acme/widgets/pull/12/files#r55", "#/pr/acme/widgets/12/files?comment=discussion_r55"],
    ["prcockpit://github.com/acme/widgets/pull/12/files#diff-0a1b", "#/pr/acme/widgets/12/files"],
    ["prcockpit://github.com/acme/widgets/pull/12/checks#pullrequestreview-3", "#/pr/acme/widgets/12?comment=pullrequestreview-3"],
  ])("opens the PR a GitHub URL names: %s", (url, hash) => {
    expect(protocolAction(url)?.type).toBe("open-pr");
    expect(deepLinkHash(url)).toBe(hash);
  });

  test("parses exact prcockpit://main as a focus action that never navigates", () => {
    expect(protocolAction("prcockpit://main")).toEqual({ type: "focus-main" });
    expect(deepLinkHash("prcockpit://main")).toBeNull();
    expect(protocolArgFromArgv(["electron", "/runtime/shell", "prcockpit://main"])).toBe("prcockpit://main");
  });

  test.each([
    "not a URL",
    "https://pr/scape-app/scape/123",
    "prcockpit://settings/scape-app/scape/123",
    "prcockpit://user@pr/scape-app/scape/123",
    "prcockpit://user:secret@pr/scape-app/scape/123",
    "prcockpit://pr:4820/scape-app/scape/123",
    "prcockpit://pr/scape-app/scape/123?tab=checks",
    "prcockpit://pr/scape-app/scape/123?comment=discussion_r0",
    "prcockpit://pr/scape-app/scape/123?comment=issuecomment-7&tab=files",
    "prcockpit://pr/scape-app/scape/123?comment=issuecomment-7#files",
    "prcockpit://pr/scape-app/scape/123#files",
    "prcockpit://pr/scape-app/scape",
    "prcockpit://pr/scape-app/scape/123/extra",
    "prcockpit://pr//scape/123",
    "prcockpit://pr/scape%20app/scape/123",
    "prcockpit://pr/scape-app/scape%2Freviews/123",
    "prcockpit://pr/scape-app/scape/0",
    "prcockpit://pr/scape-app/scape/-1",
    "prcockpit://pr/scape-app/scape/01",
    "prcockpit://pr/scape-app/scape/1.5",
    "prcockpit://github.com/acme/widgets/issues/12",
    "prcockpit://github.com/acme/widgets/pull/0",
    "prcockpit://github.com/acme/widgets/pull/12abc",
    "prcockpit://github.com/acme/pull/12",
    "prcockpit://github.com.example.com/acme/widgets/pull/12",
    "prcockpit://user@github.com/acme/widgets/pull/12",
    "prcockpit://https://user@github.com/acme/widgets/pull/12",
    "prcockpit://gist.github.com/acme/widgets/pull/12",
    "prcockpit://example.com/acme/widgets/pull/12",
    "https://github.com/acme/widgets/pull/12",
  ])("rejects invalid protocol input %s", (url) => {
    expect(protocolAction(url)).toBeNull();
    expect(deepLinkHash(url)).toBeNull();
    if (url.toLowerCase().startsWith("prcockpit:")) expect(protocolArgFromArgv(["electron", url])).toBe(url);
  });

  test.each([
    "prcockpit://main/",
    "prcockpit://main/extra",
    "prcockpit://main?focus=1",
    "prcockpit://main#top",
    "prcockpit://user@main",
    "prcockpit://user:secret@main",
    "prcockpit://main:4820",
    "prcockpit:main",
    "prcockpit://mainline",
  ])("rejects invalid main variant %s", (url) => {
    expect(protocolAction(url)).toBeNull();
    expect(deepLinkHash(url)).toBeNull();
  });

  test("finds a warm-launch URL without depending on Electron argv prefixes", () => {
    const url = "prcockpit://pr/owner/repo/42";
    expect(protocolArgFromArgv(["--cockpit-url=http://127.0.0.1:4820", url, "--flag"])).toBe(url);
    expect(protocolAction(url)?.type).toBe("open-pr");
  });

  test("distinguishes an invalid protocol argument from no protocol request", () => {
    expect(protocolArgFromArgv(["--cockpit-url=http://127.0.0.1:4820", "prcockpit://settings/owner/repo/42"])).toBe("prcockpit://settings/owner/repo/42");
    expect(protocolAction("prcockpit://settings/owner/repo/42")).toBeNull();
    expect(protocolArgFromArgv(["--cockpit-url=http://127.0.0.1:4820"])).toBeNull();
  });

  test("marks external GitHub PR URLs with prcockpit=web while leaving other URLs untouched", () => {
    expect(externalGithubUrl("https://github.com/acme/widgets/pull/12")).toBe("https://github.com/acme/widgets/pull/12?prcockpit=web");
    expect(externalGithubUrl("https://github.com/acme/widgets/pull/12/files?w=1#r55")).toBe("https://github.com/acme/widgets/pull/12/files?w=1&prcockpit=web#r55");
    expect(externalGithubUrl("https://github.com/acme/widgets/pull/12?prcockpit=web")).toBe("https://github.com/acme/widgets/pull/12?prcockpit=web");
    expect(externalGithubUrl("https://github.com/acme/widgets/issues/12")).toBe("https://github.com/acme/widgets/issues/12");
    expect(externalGithubUrl("https://example.com/acme/widgets/pull/12")).toBe("https://example.com/acme/widgets/pull/12");
  });
});
