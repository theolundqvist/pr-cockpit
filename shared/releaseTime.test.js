import { describe, expect, test } from "bun:test";
import { backendReleasedText, releaseRowLabel, releaseRowTime } from "./releaseTime.js";

function inZone(zone, run) {
  const previous = process.env.TZ;
  process.env.TZ = zone;
  try {
    run();
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
}

describe("release time", () => {
  test("shows the backend release in the system time zone as month, day and 24-hour time", () => {
    inZone("America/Los_Angeles", () => expect(backendReleasedText("2026-11-27T02:05:00.000Z")).toBe("backend released Nov 26 18:05"));
    inZone("Europe/Stockholm", () => expect(backendReleasedText("2026-11-27T02:05:00.000Z")).toBe("backend released Nov 27 03:05"));
  });

  test("says the release time is unknown instead of guessing", () => {
    expect(backendReleasedText(null)).toBe("backend release time unknown");
    expect(backendReleasedText(undefined)).toBe("backend release time unknown");
    expect(backendReleasedText("not a date")).toBe("backend release time unknown");
  });

  test("appends the release time only to staging and production lines", () => {
    inZone("UTC", () => {
      expect(releaseRowLabel({ kind: "staging", label: "Staging — green", backendReleasedAt: "2026-11-26T09:04:00Z" })).toBe(
        "Staging — green · backend released Nov 26 09:04",
      );
      expect(releaseRowLabel({ kind: "production", label: "Production — deployed abc1234", backendReleasedAt: null })).toBe(
        "Production — deployed abc1234 · backend release time unknown",
      );
      expect(releaseRowLabel({ kind: "signoff", label: "Your sign-off — 2 medium/high" })).toBe("Your sign-off — 2 medium/high");
      expect(releaseRowLabel({ kind: "item", label: "High · #12" })).toBe("High · #12");
      expect(releaseRowTime({ kind: "signoff" })).toBeNull();
    });
  });
});
