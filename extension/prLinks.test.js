import { describe, expect, test } from "bun:test";
import {
  DEFAULT_COCKPIT_URL,
  normalizeCockpitUrl,
  parseGithubPrUrl,
  shouldInterceptPr,
  stripBypassParam,
} from "./prLinks.js";

describe("parseGithubPrUrl", () => {
  test("parses PR URLs, subpages, and comment fragments into prcockpit:// links", () => {
    expect(parseGithubPrUrl("https://github.com/acme/widgets/pull/12")).toEqual({
      owner: "acme",
      repo: "widgets",
      repoFull: "acme/widgets",
      number: 12,
      key: "acme/widgets#12",
      page: "",
      hash: "",
      bypass: false,
      deepLink: "prcockpit://github.com/acme/widgets/pull/12",
    });

    expect(parseGithubPrUrl("https://www.github.com/Acme/Widgets/pull/42/files#r55")?.deepLink)
      .toBe("prcockpit://github.com/Acme/Widgets/pull/42/files#r55");
    expect(parseGithubPrUrl("https://github.com/acme/widgets/pull/42/changes/abc..def")?.deepLink)
      .toBe("prcockpit://github.com/acme/widgets/pull/42/changes");
    expect(parseGithubPrUrl("https://github.com/acme/widgets/pull/42/checks?check_run_id=9")?.deepLink)
      .toBe("prcockpit://github.com/acme/widgets/pull/42/checks");
    expect(parseGithubPrUrl("https://github.com/acme/widgets/pull/42/commits/0123abc")?.deepLink)
      .toBe("prcockpit://github.com/acme/widgets/pull/42/commits");
    expect(parseGithubPrUrl("https://github.com/acme/widgets/pull/42#discussion_r987654")?.deepLink)
      .toBe("prcockpit://github.com/acme/widgets/pull/42#discussion_r987654");
  });

  test("detects the prcockpit=web bypass parameter", () => {
    const parsed = parseGithubPrUrl("https://github.com/acme/widgets/pull/12?w=1&prcockpit=web#issuecomment-7");
    expect(parsed?.bypass).toBe(true);
    expect(parsed?.deepLink).toBe("prcockpit://github.com/acme/widgets/pull/12#issuecomment-7");
  });

  test("ignores non-PR URLs, patches, and unsupported subpages", () => {
    for (const url of [
      "https://github.com/acme/widgets/issues/12",
      "https://github.com/acme/widgets/pulls",
      "https://github.com/acme/widgets/pull/0",
      "https://github.com/acme/widgets/pull/12.patch",
      "https://github.com/acme/widgets/pull/12.diff",
      "https://github.com/acme/widgets/pull/12/conflicts",
      "https://gist.github.com/acme/widgets/pull/12",
      "https://github.com.example.com/acme/widgets/pull/12",
      "https://user@github.com/acme/widgets/pull/12",
      "https://github.com:8443/acme/widgets/pull/12",
      "not-a-url",
    ]) {
      expect(parseGithubPrUrl(url)).toBeNull();
    }
  });
});

describe("stripBypassParam", () => {
  test("removes only prcockpit while keeping other query params and fragment", () => {
    expect(stripBypassParam("https://github.com/acme/widgets/pull/12?prcockpit=web"))
      .toBe("https://github.com/acme/widgets/pull/12");
    expect(stripBypassParam("https://github.com/acme/widgets/pull/12?w=1&prcockpit=web#discussion_r5"))
      .toBe("https://github.com/acme/widgets/pull/12?w=1#discussion_r5");
    expect(stripBypassParam("https://github.com/acme/widgets/pull/12?w=1")).toBeNull();
  });
});

describe("shouldInterceptPr", () => {
  const pr = parseGithubPrUrl("https://github.com/Acme/Widgets/pull/12");

  test("respects enabled flag, bypass param, and per-tab bypass", () => {
    expect(shouldInterceptPr(pr, { enabled: true, scope: "all" })).toBe(true);
    expect(shouldInterceptPr(pr, { enabled: false, scope: "all" })).toBe(false);
    expect(shouldInterceptPr(parseGithubPrUrl("https://github.com/Acme/Widgets/pull/12?prcockpit=web"), { enabled: true, scope: "all" })).toBe(false);
    expect(shouldInterceptPr(pr, { enabled: true, scope: "all" }, [], "acme/widgets#12")).toBe(false);
    expect(shouldInterceptPr(pr, { enabled: true, scope: "all" }, [], "acme/widgets#99")).toBe(true);
  });

  test("matches tracked repositories case-insensitively", () => {
    expect(shouldInterceptPr(pr, { enabled: true, scope: "tracked" }, ["acme/widgets"])).toBe(true);
    expect(shouldInterceptPr(pr, { enabled: true, scope: "tracked" }, ["acme/other"])).toBe(false);
    expect(shouldInterceptPr(pr, { enabled: true, scope: "tracked" }, [])).toBe(false);
  });
});

describe("normalizeCockpitUrl", () => {
  test("returns origin for valid http/https URLs and default otherwise", () => {
    expect(normalizeCockpitUrl("http://127.0.0.1:4820/")).toBe("http://127.0.0.1:4820");
    expect(normalizeCockpitUrl("  http://localhost:4899/foo  ")).toBe("http://localhost:4899");
    expect(normalizeCockpitUrl("")).toBe(DEFAULT_COCKPIT_URL);
    expect(normalizeCockpitUrl("javascript:alert(1)")).toBe(DEFAULT_COCKPIT_URL);
  });
});
