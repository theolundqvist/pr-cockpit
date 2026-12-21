import { expect, test } from "bun:test";
import { localRunError } from "./localRunError.js";

test("local run preserves actionable main-process setup errors without Electron wrapping", () => {
  expect(localRunError(new Error("Error invoking remote method 'cockpit:local-run:configure': Error: Choose the top-level project checkout folder."), "Try again.")).toBe("Choose the top-level project checkout folder.");
  expect(localRunError(new Error("Choose an open PR."), "Try again.")).toBe("Choose an open PR.");
});

test("local run bounds message size and falls back on empty or unknown errors", () => {
  expect(localRunError(new Error("x".repeat(900)), "Try again.")).toHaveLength(500);
  expect(localRunError(new Error("\n\t"), "Try again.")).toBe("Try again.");
  expect(localRunError(null, "Try again.")).toBe("Try again.");
  expect(localRunError({ message: 42 }, "Try again.")).toBe("Try again.");
});
