const { test, expect } = require("bun:test");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createLocalPrCheckout } = require("./localPrCheckout");

for (const failingStage of ["clone", "fetch", "checkout"]) {
  test(`checkout failure identifies ${failingStage} without exposing command arguments`, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cockpit-checkout-diagnostic-"));
    const failure = new Error("fixture failure");
    const calls = [];
    try {
      const checkout = createLocalPrCheckout({ root, run: async (tool, args, options) => {
        calls.push({ tool, stage: options.stage });
        if (options.stage === failingStage) throw failure;
        return { code: 0, stdout: "" };
      } });
      let caught;
      try { await checkout.prepare({ repo: "example/project", number: 7, headSha: "a".repeat(40) }); }
      catch (error) { caught = error; }
      expect(caught).toBe(failure);
      expect(calls.at(-1)).toEqual({ tool: "git", stage: failingStage });
      expect(calls.every(({ stage }) => ["clone", "fetch", "checkout"].includes(stage))).toBe(true);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });
}
