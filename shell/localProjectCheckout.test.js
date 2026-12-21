const { test, expect } = require("bun:test");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { createProjectCheckout } = require("./localProjectCheckout");
const { LocalRunBlocked } = require("./localPrCheckout");
const exec = promisify(execFile);

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cockpit-project-checkout-"));
  const source = path.join(root, "project");
  const seed = path.join(root, "seed");
  const remote = path.join(root, "remote.git");
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
  const git = async (cwd, ...args) => (await exec("git", ["-C", cwd, ...args], { env })).stdout.trim();
  const write = async (cwd, file, content) => { await fs.mkdir(path.dirname(path.join(cwd, file)), { recursive: true }); await fs.writeFile(path.join(cwd, file), content); };
  const commit = async (cwd, message) => { await git(cwd, "add", "--all"); await git(cwd, "commit", "-m", message); return git(cwd, "rev-parse", "HEAD"); };
  await exec("git", ["init", "--bare", remote], { env });
  await exec("git", ["init", "-b", "main", seed], { env });
  await git(seed, "config", "user.name", "Fixture Developer");
  await git(seed, "config", "user.email", "developer@example.test");
  await write(seed, ".gitignore", "node_modules/\nout/\n.env.local\n");
  await write(seed, "app.js", "export const value = 'base';\n");
  await write(seed, "package.json", '{"name":"fixture","scripts":{"desktop:staging":"fixture"}}\n');
  await write(seed, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
  const baseSha = await commit(seed, "Initial project");
  await git(seed, "checkout", "-b", "feature/desktop");
  await write(seed, "app.js", "export const value = 'pull request';\n");
  const headSha = await commit(seed, "Update app");
  await git(seed, "remote", "add", "origin", remote);
  await git(seed, "push", "origin", "main", "feature/desktop");
  await exec("git", ["clone", "--branch", "main", remote, source], { env });
  await git(source, "remote", "set-url", "origin", "https://github.com/example/project.git");
  await git(source, "config", "user.name", "Fixture Developer");
  await git(source, "config", "user.email", "developer@example.test");
  await write(source, "node_modules/keep.txt", "existing dependencies\n");
  await write(source, ".env.local", "existing local config\n");
  const calls = [];
  const hooks = {};
  const run = async (command, args, options = {}) => {
    calls.push({ command, args: [...args], ...options });
    options.signal?.throwIfAborted();
    await hooks.before?.(args, options);
    // Real Git checks/switches/merges are untouched. Only the fixture's fetch
    // transport is redirected from its verified GitHub origin to a local bare
    // repository, keeping tests offline without accepting file origins in code.
    const actual = [...args];
    if (args.includes("fetch")) {
      actual[actual.indexOf("protocol.file.allow=never")] = "protocol.file.allow=always";
      actual[actual.indexOf("origin")] = remote;
    }
    let result;
    try { result = { code: 0, ...(await exec(command, actual, { env, signal: options.signal })) }; }
    catch (error) {
      if (!options.allowedCodes?.includes(error.code)) throw error;
      result = { code: error.code, stdout: error.stdout, stderr: error.stderr };
    }
    await hooks.after?.(args, options);
    options.signal?.throwIfAborted();
    return result;
  };
  const adapter = createProjectCheckout({ sourcePath: source, run });
  const target = { repo: "example/project", number: 7, headSha, headRef: "feature/desktop" };
  const advance = async (file = "app.js", value = "export const value = 'next';\n") => {
    await write(seed, file, value);
    const sha = await commit(seed, "Advance pull request");
    await git(seed, "push", "origin", "feature/desktop");
    return { ...target, headSha: sha };
  };
  return { root, source, seed, remote, git, write, commit, baseSha, headSha, target, adapter, advance, calls, hooks, cleanup: () => fs.rm(root, { recursive: true, force: true }) };
}

function realGitTest(name, body) {
  test(name, async () => {
    const f = await fixture();
    try { await body(f); }
    finally { await f.cleanup(); }
  }, 30_000);
}

realGitTest("uses the existing folder and named branch/upstream without install, clone, or hooks", async (f) => {
  const hooks = path.join(f.root, "hooks");
  for (const name of ["post-checkout", "post-merge", "reference-transaction"]) {
    await f.write(hooks, name, `#!/bin/sh\nprintf invoked >> '${f.root}/hook-ran'\n`);
    await fs.chmod(path.join(hooks, name), 0o700);
  }
  await f.git(f.source, "config", "core.hooksPath", hooks);
  const result = await f.adapter.prepare(f.target);
  expect(result).toEqual({ path: f.source, branch: "feature/desktop", includesLocalChanges: false, needsInstall: false, needsNativeRebuild: false });
  expect(await f.git(f.source, "branch", "--show-current")).toBe("feature/desktop");
  expect(await f.git(f.source, "rev-parse", "@{upstream}")).toBe(f.headSha);
  expect(await f.git(f.source, "config", "branch.feature/desktop.remote")).toBe("origin");
  expect(await f.git(f.source, "config", "branch.feature/desktop.merge")).toBe("refs/heads/feature/desktop");
  expect(await fs.readFile(path.join(f.source, "node_modules/keep.txt"), "utf8")).toBe("existing dependencies\n");
  expect(await fs.readFile(path.join(f.source, ".env.local"), "utf8")).toBe("existing local config\n");
  await expect(fs.stat(path.join(f.root, "hook-ran"))).rejects.toMatchObject({ code: "ENOENT" });
  const next = await f.advance();
  await f.adapter.prepare({ ...next, follow: true });
  await expect(fs.stat(path.join(f.root, "hook-ran"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(f.calls.every(({ command, args }) => command === "git" && args.includes("core.hooksPath=/dev/null"))).toBe(true);
  expect(f.calls.some(({ args }) => args.some((arg) => ["clone", "reset", "stash", "clean", "--force"].includes(arg)))).toBe(false);
});

for (const kind of ["tracked", "staged", "untracked"]) {
  realGitTest(`${kind} local edits block switching and remain untouched`, async (f) => {
    const file = kind === "untracked" ? "personal.txt" : "app.js";
    await f.write(f.source, file, "personal work\n");
    if (kind === "staged") await f.git(f.source, "add", file);
    const before = await f.git(f.source, "status", "--porcelain=v1");
    await expect(f.adapter.prepare(f.target)).rejects.toThrow("local edits");
    expect(await f.git(f.source, "rev-parse", "HEAD")).toBe(f.baseSha);
    expect(await f.git(f.source, "status", "--porcelain=v1")).toBe(before);
    expect(await fs.readFile(path.join(f.source, file), "utf8")).toBe("personal work\n");
    expect(f.calls.some(({ args }) => args.includes("fetch"))).toBe(false);
  });
}

realGitTest("already on exact named head can launch and follow-check with real edits intact", async (f) => {
  await f.git(f.source, "checkout", "--track", "origin/feature/desktop");
  await f.write(f.source, "app.js", "in-progress work\n");
  await f.write(f.source, "notes.txt", "local notes\n");
  expect((await f.adapter.prepare(f.target)).includesLocalChanges).toBe(true);
  expect((await f.adapter.assertActive(f.target)).includesLocalChanges).toBe(true);
  const next = await f.advance();
  await expect(f.adapter.prepare({ ...next, follow: true })).rejects.toThrow("local edits");
  expect(await f.git(f.source, "rev-parse", "HEAD")).toBe(f.headSha);
  expect(await fs.readFile(path.join(f.source, "app.js"), "utf8")).toBe("in-progress work\n");
});

realGitTest("matching SHA on a different branch still blocks switching dirty files", async (f) => {
  await f.git(f.source, "checkout", "-b", "personal", f.headSha);
  await f.write(f.source, "notes.txt", "personal work\n");
  await expect(f.adapter.prepare(f.target)).rejects.toThrow("local edits");
  expect(await f.git(f.source, "branch", "--show-current")).toBe("personal");
});

realGitTest("existing target branch fast-forwards and retains normal upstream", async (f) => {
  await f.git(f.source, "branch", "feature/desktop", f.baseSha);
  await f.git(f.source, "branch", "--set-upstream-to=origin/feature/desktop", "feature/desktop");
  await f.adapter.prepare(f.target);
  expect(await f.git(f.source, "rev-parse", "HEAD")).toBe(f.headSha);
  const next = await f.advance();
  await f.adapter.prepare({ ...next, follow: true });
  expect(await f.git(f.source, "rev-parse", "HEAD")).toBe(next.headSha);
  expect(await f.git(f.source, "rev-parse", "@{upstream}")).toBe(next.headSha);
});

for (const kind of ["ahead", "diverged"]) {
  realGitTest(`${kind} target branch preserves local commits and blocks`, async (f) => {
    await f.git(f.source, "checkout", "-b", "feature/desktop", kind === "ahead" ? f.headSha : f.baseSha);
    await f.write(f.source, "personal.txt", "local committed work\n");
    const localSha = await f.commit(f.source, "Personal commit");
    await f.git(f.source, "checkout", "main");
    await expect(f.adapter.prepare(f.target)).rejects.toThrow("Only fast-forward");
    expect(await f.git(f.source, "rev-parse", "feature/desktop")).toBe(localSha);
    expect(await f.git(f.source, "branch", "--show-current")).toBe("main");
  });
}

realGitTest("a conflicting upstream is never replaced", async (f) => {
  await f.git(f.source, "branch", "feature/desktop", f.headSha);
  await f.git(f.source, "branch", "--set-upstream-to=origin/main", "feature/desktop");
  await expect(f.adapter.prepare(f.target)).rejects.toThrow("tracks a different source");
  expect(await f.git(f.source, "config", "branch.feature/desktop.merge")).toBe("refs/heads/main");
  expect(await f.git(f.source, "branch", "--show-current")).toBe("main");
});

realGitTest("a branch checked out in another worktree is not taken over", async (f) => {
  await f.git(f.source, "branch", "feature/desktop", f.headSha);
  const other = path.join(f.root, "other-worktree");
  await f.git(f.source, "worktree", "add", other, "feature/desktop");
  await expect(f.adapter.prepare(f.target)).rejects.toThrow("already checked out in another project folder");
  expect(await f.git(f.source, "branch", "--show-current")).toBe("main");
  expect(await f.git(other, "branch", "--show-current")).toBe("feature/desktop");
});

for (const operation of ["switch", "fast-forward"]) {
  realGitTest(`ignored local files cannot be overwritten by ${operation}`, async (f) => {
    if (operation === "fast-forward") await f.adapter.prepare(f.target);
    await f.write(f.seed, ".env.local", "remote config\n");
    await f.git(f.seed, "add", "-f", ".env.local");
    const headSha = await f.commit(f.seed, "Track formerly ignored config");
    await f.git(f.seed, "push", "origin", "feature/desktop");
    await expect(f.adapter.prepare({ ...f.target, headSha, follow: operation === "fast-forward" })).rejects.toThrow();
    expect(await fs.readFile(path.join(f.source, ".env.local"), "utf8")).toBe("existing local config\n");
    expect(await f.git(f.source, "rev-parse", "HEAD")).toBe(operation === "switch" ? f.baseSha : f.headSha);
  });
}

realGitTest("unrelated ignored config and build artifacts do not block normal use", async (f) => {
  await f.write(f.source, "out/artifact.bin", "personal build\n");
  await f.write(f.source, "scratch-private.txt", "local ignored config\n");
  await fs.appendFile(path.join(f.source, ".git/info/exclude"), "\nscratch-private.txt\n");
  expect((await f.adapter.prepare(f.target)).includesLocalChanges).toBe(false);
  expect(await fs.readFile(path.join(f.source, "scratch-private.txt"), "utf8")).toBe("local ignored config\n");
});

realGitTest("changed origin fails without exposing its credentials or fetching", async (f) => {
  await f.git(f.source, "remote", "set-url", "origin", "https://private-token@github.com/other/project.git");
  let error;
  try { await f.adapter.prepare(f.target); } catch (caught) { error = caught; }
  expect(error).toBeInstanceOf(LocalRunBlocked);
  expect(error.message).toContain("origin no longer matches");
  expect(error.message).not.toContain("private-token");
  expect(error.message).not.toContain("other/project");
  expect(f.calls.some(({ args }) => args.includes("fetch"))).toBe(false);
});

realGitTest("an origin rewrite to another source is rejected", async (f) => {
  await f.git(f.source, "config", "url.https://github.com/other/.insteadOf", "https://github.com/example/");
  await expect(f.adapter.prepare(f.target)).rejects.toThrow("origin no longer matches");
  expect(f.calls.some(({ args }) => args.includes("fetch"))).toBe(false);
});

realGitTest("fetched SHA mismatch leaves local branch and checkout unchanged", async (f) => {
  const tracking = await f.git(f.source, "rev-parse", "origin/feature/desktop");
  await f.advance();
  await expect(f.adapter.prepare(f.target)).rejects.toThrow("changed during synchronization");
  expect(await f.git(f.source, "branch", "--show-current")).toBe("main");
  expect(await f.git(f.source, "rev-parse", "origin/feature/desktop")).toBe(tracking);
});

realGitTest("custom origin fetch mappings cannot mutate unrelated local branches", async (f) => {
  await f.git(f.source, "config", "remote.origin.fetch", "+refs/heads/feature/desktop:refs/heads/main");
  await expect(f.adapter.prepare(f.target)).rejects.toThrow("custom branch-tracking configuration");
  expect(await f.git(f.source, "rev-parse", "main")).toBe(f.baseSha);
  expect(await f.git(f.source, "branch", "--show-current")).toBe("main");
  expect(f.calls.some(({ args }) => args.includes("fetch"))).toBe(false);
});

for (const changed of ["branch", "HEAD", "origin"]) {
  realGitTest(`external ${changed} changes stop follow even before a new remote head`, async (f) => {
    await f.adapter.prepare(f.target);
    if (changed === "branch") await f.git(f.source, "checkout", "main");
    if (changed === "HEAD") { await f.write(f.source, "personal.txt", "local commit\n"); await f.commit(f.source, "Personal change"); }
    if (changed === "origin") await f.git(f.source, "remote", "set-url", "origin", "https://github.com/other/project.git");
    const before = await f.git(f.source, "rev-parse", "HEAD");
    await expect(f.adapter.assertActive(f.target)).rejects.toBeInstanceOf(LocalRunBlocked);
    const next = await f.advance();
    await expect(f.adapter.prepare({ ...next, follow: true })).rejects.toBeInstanceOf(LocalRunBlocked);
    expect(await f.git(f.source, "rev-parse", "HEAD")).toBe(before);
  });
}

for (const file of ["pnpm-lock.yaml", "desktop/package.json", ".node-version", "native/addon.cc", "patches/dependency.patch", "scripts/rebuild-native.sh"]) {
  realGitTest(`follow pauses before updating changed local setup: ${file}`, async (f) => {
    await f.adapter.prepare(f.target);
    const next = await f.advance(file, "updated setup input\n");
    await expect(f.adapter.prepare({ ...next, follow: true })).rejects.toThrow("changed dependencies, toolchain, or native setup");
    expect(await f.git(f.source, "rev-parse", "HEAD")).toBe(f.headSha);
    const explicit = await f.adapter.prepare(next);
    expect(explicit.needsInstall).toBe(false);
    expect(explicit.needsNativeRebuild).toBe(false);
    expect(await f.git(f.source, "rev-parse", "HEAD")).toBe(next.headSha);
  });
}

realGitTest("force-pushed history pauses without rewriting the existing branch", async (f) => {
  await f.adapter.prepare(f.target);
  await f.git(f.seed, "checkout", "-B", "feature/desktop", f.baseSha);
  const next = await f.advance().catch(async () => {
    await f.git(f.seed, "push", "--force", "origin", "feature/desktop");
    return { ...f.target, headSha: await f.git(f.seed, "rev-parse", "HEAD") };
  });
  await expect(f.adapter.prepare({ ...next, follow: true })).rejects.toThrow("Only fast-forward");
  expect(await f.git(f.source, "rev-parse", "HEAD")).toBe(f.headSha);
});

realGitTest("an unfinished Git operation is preserved and blocks launch", async (f) => {
  await f.write(f.source, ".git/MERGE_HEAD", f.headSha + "\n");
  await expect(f.adapter.prepare(f.target)).rejects.toThrow("unfinished Git operation");
  expect(await fs.readFile(path.join(f.source, ".git/MERGE_HEAD"), "utf8")).toBe(f.headSha + "\n");
});

realGitTest("subdirectories are not accepted as the chosen root", async (f) => {
  const sub = path.join(f.source, "desktop");
  await fs.mkdir(sub);
  const run = async (_command, args) => ({ code: 0, stdout: await f.git(sub, ...args.slice(args.indexOf("-C") + 2)) });
  const adapter = createProjectCheckout({ sourcePath: sub, run });
  await expect(adapter.prepare(f.target)).rejects.toThrow("top-level Git project folder");
});

realGitTest("cancellation after real fetch leaves working files and branch untouched", async (f) => {
  const controller = new AbortController();
  f.hooks.after = async (args) => { if (args.includes("fetch")) controller.abort(new Error("Stopped by user")); };
  await expect(f.adapter.prepare({ ...f.target, signal: controller.signal })).rejects.toThrow("Stopped by user");
  expect(await f.git(f.source, "branch", "--show-current")).toBe("main");
  expect(await f.git(f.source, "rev-parse", "HEAD")).toBe(f.baseSha);
  expect(await fs.readFile(path.join(f.source, "node_modules/keep.txt"), "utf8")).toBe("existing dependencies\n");
  expect(f.calls.some(({ args }) => args.includes("checkout"))).toBe(false);
});

realGitTest("pre-aborted preparation runs no commands", async (f) => {
  const controller = new AbortController(); controller.abort(new Error("Stopped by user"));
  await expect(f.adapter.prepare({ ...f.target, signal: controller.signal })).rejects.toThrow("Stopped by user");
  expect(f.calls).toHaveLength(0);
});

realGitTest("edits appearing during fetch are preserved even with merge.autoStash enabled", async (f) => {
  await f.adapter.prepare(f.target);
  const next = await f.advance();
  await f.git(f.source, "config", "merge.autoStash", "true");
  f.hooks.after = async (args) => { if (args.includes("fetch")) await f.write(f.source, "personal.txt", "new work\n"); };
  await expect(f.adapter.prepare({ ...next, follow: true })).rejects.toThrow("gained local edits");
  expect(await f.git(f.source, "rev-parse", "HEAD")).toBe(f.headSha);
  expect(await fs.readFile(path.join(f.source, "personal.txt"), "utf8")).toBe("new work\n");
  expect(await f.git(f.source, "stash", "list")).toBe("");
});

for (const headRef of ["-option", "HEAD", "@{-1}", "feature/../main", "feature\nmain"]) {
  realGitTest(`invalid or contextual branch name is rejected: ${JSON.stringify(headRef)}`, async (f) => {
    await expect(f.adapter.prepare({ ...f.target, headRef })).rejects.toBeInstanceOf(LocalRunBlocked);
    expect(await f.git(f.source, "branch", "--show-current")).toBe("main");
    expect(f.calls.some(({ args }) => args.includes("fetch"))).toBe(false);
  });
}

realGitTest("cancellation after checkout preserves the completed switch and supports explicit retry", async (f) => {
  const controller = new AbortController();
  f.hooks.after = async (args) => { if (args.includes("checkout")) controller.abort(new Error("Stopped by user")); };
  await expect(f.adapter.prepare({ ...f.target, signal: controller.signal })).rejects.toThrow("Stopped by user");
  expect(await f.git(f.source, "branch", "--show-current")).toBe("feature/desktop");
  expect(await f.git(f.source, "rev-parse", "HEAD")).toBe(f.headSha);
  f.hooks.after = undefined;
  expect((await f.adapter.prepare(f.target)).needsInstall).toBe(false);
  expect(await f.git(f.source, "rev-parse", "@{upstream}")).toBe(f.headSha);
});

realGitTest("replacing the chosen source path pauses follow rather than adopting it", async (f) => {
  await f.adapter.prepare(f.target);
  const preserved = path.join(f.root, "preserved-project");
  await fs.rename(f.source, preserved);
  await fs.symlink(preserved, f.source);
  await expect(f.adapter.assertActive(f.target)).rejects.toThrow("selected project folder changed");
  expect(await f.git(preserved, "rev-parse", "HEAD")).toBe(f.headSha);
});

realGitTest("a source change during fetch blocks before switching", async (f) => {
  f.hooks.after = async (args) => {
    if (args.includes("fetch")) await f.git(f.source, "remote", "set-url", "origin", "https://github.com/other/project.git");
  };
  await expect(f.adapter.prepare(f.target)).rejects.toThrow("origin no longer matches");
  expect(await f.git(f.source, "branch", "--show-current")).toBe("main");
});

realGitTest("branch changes during fetch are preserved instead of switched back", async (f) => {
  f.hooks.after = async (args) => {
    if (args.includes("fetch")) await f.git(f.source, "checkout", "-b", "personal", f.baseSha);
  };
  await expect(f.adapter.prepare(f.target)).rejects.toThrow("branch or HEAD changed during synchronization");
  expect(await f.git(f.source, "branch", "--show-current")).toBe("personal");
});
