import { describe, expect, test } from "bun:test";
import { externalGithubPrUrl, locateCommentTarget, parseCommentTarget, parsePrLink, prLinkHash, prLinkRoute, threadOpensInFiles } from "./commentTarget.js";

describe("GitHub pull request links", () => {
  test("keep a comment permalink as the route's target", () => {
    expect(prLinkHash("https://github.com/acme/widgets/pull/12#discussion_r4348303060")).toBe("#/pr/acme/widgets/12?comment=discussion_r4348303060");
    expect(prLinkHash("https://github.com/acme/widgets/pull/12#issuecomment-77")).toBe("#/pr/acme/widgets/12?comment=issuecomment-77");
    expect(prLinkHash("https://github.com/acme/widgets/pull/12?w=1#pullrequestreview-9")).toBe("#/pr/acme/widgets/12?comment=pullrequestreview-9");
    expect(prLinkHash("https://github.com/acme/widgets/pull/12/files#r55")).toBe("#/pr/acme/widgets/12?comment=discussion_r55");
  });

  test("open the PR itself when the fragment names no comment", () => {
    expect(prLinkHash("https://github.com/acme/widgets/pull/12")).toBe("#/pr/acme/widgets/12");
    expect(prLinkHash("https://github.com/acme/widgets/pull/12#discussion_r")).toBe("#/pr/acme/widgets/12");
    expect(prLinkHash("https://github.com/acme/widgets/pull/12#issuecomment-1x")).toBe("#/pr/acme/widgets/12");
  });

  test("leave other GitHub pages as GitHub links", () => {
    expect(prLinkHash("https://github.com/acme/widgets/pull/12/files")).toBeNull();
    expect(prLinkHash("https://github.com/acme/widgets/pull/12/files#diff-abc")).toBeNull();
    expect(prLinkHash("https://github.com/acme/widgets/pull/12/commits")).toBeNull();
    expect(prLinkHash("https://github.com/acme/widgets/issues/12#issuecomment-77")).toBeNull();
    expect(prLinkHash("https://example.com/acme/widgets/pull/12#issuecomment-77")).toBeNull();
  });

  test("pasted links open the PR on the tab and comment they name", () => {
    const route = (text) => {
      const link = parsePrLink(text);
      return link && prLinkRoute(link);
    };
    expect(route("  https://github.com/acme/widgets/pull/12\n")).toBe("#/pr/acme/widgets/12");
    expect(route("github.com/acme/widgets/pull/12/files")).toBe("#/pr/acme/widgets/12/files");
    expect(route("https://github.com/acme/widgets/pull/12/files#r55")).toBe("#/pr/acme/widgets/12/files?comment=discussion_r55");
    expect(route("https://github.com/acme/widgets/pull/12/commits/0123abc")).toBe("#/pr/acme/widgets/12");
    expect(route("https://github.com/acme/widgets/pull/12/checks?check_run_id=9")).toBe("#/pr/acme/widgets/12/actions");
    expect(route("https://github.com/acme/widgets/pull/12/checks#issuecomment-7")).toBe("#/pr/acme/widgets/12?comment=issuecomment-7");
    expect(route("prcockpit://https://github.com/acme/widgets/pull/12#discussion_r4")).toBe("#/pr/acme/widgets/12?comment=discussion_r4");
    expect(route("prcockpit://github.com/acme/widgets/pull/12")).toBe("#/pr/acme/widgets/12");
    expect(route("prcockpit://pr/acme/widgets/12?comment=issuecomment-7")).toBe("#/pr/acme/widgets/12?comment=issuecomment-7");
    expect(parsePrLink("acme/widgets#12")).toBeNull();
    expect(parsePrLink("https://github.com/acme/widgets/pull/12 fix flaky test")).toBeNull();
    expect(parsePrLink("https://github.com.example.com/acme/widgets/pull/12")).toBeNull();
  });

  test("accept only positive decimal comment ids", () => {
    expect(parseCommentTarget("discussion_r0")).toBeNull();
    expect(parseCommentTarget("discussion_r12;x")).toBeNull();
    expect(parseCommentTarget(null)).toBeNull();
    expect(parseCommentTarget("pullrequestreview-31")).toEqual({ kind: "review", id: 31, token: "pullrequestreview-31" });
  });

  test("marks external GitHub PR URLs with prcockpit=web without altering other URLs", () => {
    expect(externalGithubPrUrl("https://github.com/acme/widgets/pull/12")).toBe("https://github.com/acme/widgets/pull/12?prcockpit=web");
    expect(externalGithubPrUrl("https://github.com/acme/widgets/pull/12/files?w=1#r55")).toBe("https://github.com/acme/widgets/pull/12/files?w=1&prcockpit=web#r55");
    expect(externalGithubPrUrl("https://github.com/acme/widgets/pull/12?prcockpit=web")).toBe("https://github.com/acme/widgets/pull/12?prcockpit=web");
    expect(externalGithubPrUrl("https://github.com/acme/widgets/actions/runs/99")).toBe("https://github.com/acme/widgets/actions/runs/99");
  });
});

describe("locating a target in a loaded detail", () => {
  const thread = { id: "T1", comments: { nodes: [{ databaseId: 10 }, { databaseId: 11 }] } };
  const detail = {
    comments: { nodes: [{ id: "IC_a", databaseId: 11 }, { id: "IC_cached" }] },
    reviews: { nodes: [{ id: "PRR_a", databaseId: 10 }] },
  };

  test("finds the thread that holds a reply, not only its root", () => {
    expect(locateCommentTarget(detail, [thread], parseCommentTarget("discussion_r11"))).toEqual({ thread });
  });

  test("keeps issue comment, review, and review comment ids apart", () => {
    expect(locateCommentTarget(detail, [thread], parseCommentTarget("issuecomment-11"))?.node.id).toBe("IC_a");
    expect(locateCommentTarget(detail, [thread], parseCommentTarget("pullrequestreview-10"))?.node.id).toBe("PRR_a");
    expect(locateCommentTarget(detail, [thread], parseCommentTarget("issuecomment-10"))).toBeNull();
  });

  test("reports a comment the detail does not carry as missing", () => {
    expect(locateCommentTarget(detail, [thread], parseCommentTarget("discussion_r12"))).toBeNull();
    expect(locateCommentTarget(detail, [], parseCommentTarget("discussion_r10"))).toBeNull();
  });
});

test("only current right-side threads open in Files", () => {
  const anchored = { isOutdated: false, line: 14, diffSide: "RIGHT" };
  expect(threadOpensInFiles(anchored)).toBe(true);
  expect(threadOpensInFiles({ ...anchored, isOutdated: true })).toBe(false);
  expect(threadOpensInFiles({ ...anchored, line: null })).toBe(false);
  expect(threadOpensInFiles({ ...anchored, diffSide: "LEFT" })).toBe(false);
});
