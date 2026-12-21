const fs = require("node:fs/promises");
const path = require("node:path");
const { LocalRunBlocked, validIdentity, validOid } = require("./localPrCheckout");
const { githubRepo } = require("./localRunProfile");

function changesLocalSetup(file) {
  const name = file.split("/").at(-1);
  return /^(?:package\.json|bun\.lockb?|pnpm-lock\.yaml|pnpm-workspace\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|\.npmrc|\.pnpmfile\.(?:c?js|mjs)|\.yarnrc(?:\.yml)?|\.node-version|\.nvmrc|\.tool-versions|mise\.toml|\.mise\.toml|rust-toolchain(?:\.toml)?|Cargo\.(?:toml|lock)|binding\.gyp|CMakeLists\.txt|Makefile)$/.test(name)
    || /(?:^|\/)(?:native|patches|\.yarn\/patches)(?:\/|$)/.test(file)
    || /(?:rebuild-native|native-rebuild)/.test(name)
    || /\.(?:c|cc|cpp|cxx|h|hpp|m|mm|swift|rs|gyp|gypi|cmake)$/.test(name);
}

// This is the user's working folder, not runner-owned storage. Never stash,
// reset, clean, force a branch, or try to repair its installed dependencies.
function createProjectCheckout({ sourcePath, run }) {
  let sourceIdentity;
  let active;
  const git = async (args, signal, allowedCodes) => {
    signal?.throwIfAborted();
    const result = await run("git", ["-c", "core.hooksPath=/dev/null", "-c", "protocol.file.allow=never", "-c", "submodule.recurse=false", "-C", sourcePath, ...args], {
      signal, allowedCodes, stage: args[0] === "fetch" ? "fetch" : "checkout",
    });
    signal?.throwIfAborted();
    return result;
  };
  const text = async (args, signal, allowedCodes) => (await git(args, signal, allowedCodes)).stdout.trim();

  async function validateTarget({ repo, number, headSha, headRef, signal }) {
    if (!validIdentity(repo, number) || !validOid(headSha) || typeof headRef !== "string" || !headRef || headRef.startsWith("-") || /[\x00-\x20\x7f]/.test(headRef)) {
      throw new LocalRunBlocked("The pull request's named branch could not be verified.");
    }
    const ref = await git(["check-ref-format", "--branch", headRef], signal, [0, 128]);
    if (ref.code !== 0 || ref.stdout.trim() !== headRef) throw new LocalRunBlocked("The pull request's named branch could not be verified.");
  }

  async function assertSource(repo, signal) {
    signal?.throwIfAborted();
    let root, stat;
    try { root = await fs.realpath(sourcePath); stat = await fs.stat(sourcePath); }
    catch { throw new LocalRunBlocked("The selected project folder is unavailable. Choose the existing project again in Settings."); }
    if (!stat.isDirectory() || root !== path.resolve(sourcePath)) throw new LocalRunBlocked("The selected project folder changed. Choose the existing project again in Settings.");
    const paths = (await text(["rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir", "--is-inside-work-tree"], signal)).split("\n");
    const roots = await Promise.all(paths.slice(0, 3).map((entry) => fs.realpath(entry).catch(() => null)));
    if (paths.length !== 4 || paths[3] !== "true" || roots[0] !== root || !roots[1] || !roots[2]) {
      throw new LocalRunBlocked("Choose the top-level Git project folder in Settings.");
    }
    const identity = JSON.stringify([root, stat.dev, stat.ino, roots[1], roots[2]]);
    if (sourceIdentity && sourceIdentity !== identity) throw new LocalRunBlocked("The selected project's Git checkout changed. Following is paused; choose the project again in Settings.");
    // Check both stored and effective URLs: Git's insteadOf rules can otherwise
    // send a verified origin to a different source. Never include URLs in errors.
    for (const args of [["config", "--get-all", "remote.origin.url"], ["remote", "get-url", "--all", "origin"]]) {
      const urls = (await text(args, signal)).split("\n");
      if (urls.length !== 1 || githubRepo(urls[0])?.toLowerCase() !== repo.toLowerCase()) {
        throw new LocalRunBlocked("The selected project's origin no longer matches this repository. Check the project source before running it.");
      }
    }
    sourceIdentity = identity;
    // A clean index does not mean a rebase/bisect has finished. Do not disturb
    // the user's in-progress Git operation even if it is paused on this head.
    for (const marker of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer", "BISECT_LOG"]) {
      if (await fs.lstat(path.join(roots[1], marker)).then(() => true, (error) => { if (error.code === "ENOENT") return false; throw error; })) {
        throw new LocalRunBlocked("The project has an unfinished Git operation. Finish it before running or following this pull request.");
      }
    }
    signal?.throwIfAborted();
  }

  async function current(signal) {
    const branch = await text(["symbolic-ref", "--quiet", "--short", "HEAD"], signal, [0, 1]);
    const sha = await text(["rev-parse", "--verify", "HEAD"], signal);
    const status = (await git(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"], signal)).stdout;
    return { branch, sha, includesLocalChanges: !!status };
  }

  async function assertUpstream(headRef, signal) {
    const mappings = (await text(["config", "--get-all", "remote.origin.fetch"], signal, [0, 1])).split("\n");
    const standard = "refs/heads/*:refs/remotes/origin/*";
    const named = `refs/heads/${headRef}:refs/remotes/origin/${headRef}`;
    if (!mappings.length || mappings.some((mapping) => ![standard, named].includes(mapping.replace(/^\+/, "")))) {
      throw new LocalRunBlocked("The project's origin uses a custom branch-tracking configuration. Configure normal origin tracking before running this pull request; Cockpit will not replace it.");
    }
    const remote = await text(["config", "--get-all", `branch.${headRef}.remote`], signal, [0, 1]);
    const merge = await text(["config", "--get-all", `branch.${headRef}.merge`], signal, [0, 1]);
    if ((remote || merge) && (remote !== "origin" || merge !== `refs/heads/${headRef}`)) {
      throw new LocalRunBlocked("The local branch tracks a different source. Check its upstream before running this pull request; Cockpit will not replace it.");
    }
    return !!remote;
  }

  async function assertBranchAvailable(headRef, signal) {
    const worktrees = (await git(["worktree", "list", "--porcelain", "-z"], signal)).stdout.split("\0");
    let folder;
    for (const field of worktrees) {
      if (field.startsWith("worktree ")) folder = field.slice(9);
      if (field === `branch refs/heads/${headRef}` && await fs.realpath(folder).catch(() => null) !== sourcePath) {
        throw new LocalRunBlocked("This branch is already checked out in another project folder. Choose that existing folder in Settings or switch its branch first; Cockpit will not take it over.");
      }
    }
  }

  async function assertActive(target) {
    await validateTarget(target);
    await assertSource(target.repo, target.signal);
    const now = await current(target.signal);
    if (now.branch !== target.headRef || now.sha !== target.headSha) {
      throw new LocalRunBlocked("The project branch or HEAD changed outside Cockpit. Following is paused; your checkout and commits are preserved.");
    }
    await assertUpstream(target.headRef, target.signal);
    return { includesLocalChanges: now.includesLocalChanges };
  }

  async function prepare(target) {
    const { repo, number, headSha, headRef, signal, follow = false } = target;
    await validateTarget(target);
    await assertSource(repo, signal);
    if (follow) {
      if (!active || active.repo !== repo || active.number !== number || active.headRef !== headRef) throw new LocalRunBlocked("The active project branch could not be verified. Run locally again before following updates.");
      await assertActive({ ...active, signal });
    }
    const before = await current(signal);
    const unchanged = before.branch === headRef && before.sha === headSha;
    if (!unchanged && before.includesLocalChanges) throw new LocalRunBlocked("The project has local edits or untracked files. Commit or move them before switching branches or following updates; Cockpit will preserve them.");
    const hasUpstream = await assertUpstream(headRef, signal);
    await assertBranchAvailable(headRef, signal);
    // An empty refmap avoids a custom remote fetch mapping changing local refs.
    // Only the verified named branch is fetched, through the existing origin.
    await git(["fetch", "--no-tags", "--no-recurse-submodules", "--refmap=", "origin", `refs/heads/${headRef}`], signal);
    const fetched = await text(["rev-parse", "--verify", "FETCH_HEAD^{commit}"], signal);
    if (fetched !== headSha) throw new LocalRunBlocked("The pull request changed during synchronization. Try Run locally again.");
    const local = await git(["rev-parse", "--verify", "--quiet", `refs/heads/${headRef}`], signal, [0, 1]);
    const localSha = local.code === 0 ? local.stdout.trim() : null;
    if (localSha && localSha !== headSha) {
      const ancestry = await git(["merge-base", "--is-ancestor", localSha, headSha], signal, [0, 1]);
      if (ancestry.code !== 0) throw new LocalRunBlocked("The local branch has commits that are not in this pull request, or its history changed. Only fast-forward updates are allowed; your commits are preserved.");
    }
    if (follow && active.headSha !== headSha) {
      const changed = (await git(["diff", "--no-ext-diff", "--name-only", "--no-renames", "-z", active.headSha, headSha, "--"], signal)).stdout;
      if (changed.split("\0").some(changesLocalSetup)) throw new LocalRunBlocked("The pull request changed dependencies, toolchain, or native setup. Following is paused before updating your folder. Prepare the project yourself, then Run locally again; Cockpit will not install or rebuild it.");
    }
    // Fetch can take minutes. Recheck mutable user state before touching files.
    await assertSource(repo, signal);
    const fresh = await current(signal);
    if (fresh.branch !== before.branch || fresh.sha !== before.sha) throw new LocalRunBlocked("The project branch or HEAD changed during synchronization. Your checkout is preserved; try Run locally again.");
    if (!unchanged && fresh.includesLocalChanges) throw new LocalRunBlocked("The project gained local edits during synchronization. Your files are preserved; finish your edits before switching or updating.");
    await assertUpstream(headRef, signal);
    const freshLocal = await git(["rev-parse", "--verify", "--quiet", `refs/heads/${headRef}`], signal, [0, 1]);
    if ((freshLocal.code === 0 ? freshLocal.stdout.trim() : null) !== localSha) throw new LocalRunBlocked("The local branch changed during synchronization. Your commits are preserved; try Run locally again.");
    await git(["update-ref", `refs/remotes/origin/${headRef}`, headSha], signal);
    if (before.branch !== headRef) {
      await git(localSha
        ? ["checkout", "--no-overwrite-ignore", headRef, "--"]
        : ["checkout", "--no-overwrite-ignore", "--no-track", "-b", headRef, headSha, "--"], signal);
    }
    if (localSha && localSha !== headSha) {
      // Both protections matter: Git otherwise overwrites ignored files on an
      // FF, and a developer's merge.autoStash setting could stash real edits.
      await git(["merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", "--no-edit", headSha], signal);
    }
    if (!hasUpstream) await git(["branch", `--set-upstream-to=refs/remotes/origin/${headRef}`, headRef], signal);
    const result = await assertActive({ repo, number, headSha, headRef, signal });
    active = { repo, number, headSha, headRef };
    return { path: sourcePath, branch: headRef, ...result, needsInstall: false, needsNativeRebuild: false };
  }
  return { prepare, assertActive };
}

module.exports = { createProjectCheckout };
