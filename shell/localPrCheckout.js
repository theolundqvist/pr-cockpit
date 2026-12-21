const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");

class LocalRunBlocked extends Error {}

function validIdentity(repo, number) {
  return typeof repo === "string" && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)
    && !repo.split("/").some((part) => part === "." || part === "..")
    && Number.isSafeInteger(number) && number > 0;
}
function validOid(oid) { return typeof oid === "string" && /^[a-f0-9]{40}$/i.test(oid); }
function checkSignal(signal) { signal?.throwIfAborted(); }
async function readJson(file) {
  try { return JSON.parse(await fs.readFile(file, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}
async function saveJson(file, value) {
  await fs.writeFile(`${file}.tmp`, JSON.stringify(value), { mode: 0o600 });
  await fs.rename(`${file}.tmp`, file);
}

// A fresh clone, not a worktree: developer refs, hooks, index and working files
// must remain independent. Only the opaque runner-owned metadata authorizes reuse.
function createLocalPrCheckout({ root, run, cloneUrl = (repo) => `https://github.com/${repo}.git` }) {
  const git = (cwd, args, signal, allowedCodes) => run("git", ["-c", "core.hooksPath=/dev/null", "-c", "protocol.file.allow=never", "-C", cwd, ...args], { signal, allowedCodes, stage: args[0] === "fetch" ? "fetch" : "checkout" });
  async function prepare({ repo, number, headSha, signal }) {
    if (!validIdentity(repo, number) || !validOid(headSha)) throw new LocalRunBlocked("The pull request identity is invalid.");
    checkSignal(signal);
    const directory = path.join(root, "checkouts", ...repo.split("/"), String(number));
    const checkout = path.join(directory, "source");
    const metadataFile = path.join(directory, "checkout.json");
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    let metadata = await readJson(metadataFile);
    const exists = await fs.lstat(checkout).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
    if (exists && (!exists.isDirectory() || !metadata || metadata.repo !== repo || metadata.number !== number || !validOid(metadata.oid))) {
      throw new LocalRunBlocked("The local checkout is not recognized. Choose the project folder again in Settings to start fresh; the old checkout will be preserved.");
    }
    let workPath = checkout;
    let temporary = null;
    try {
      if (!exists) {
        temporary = await fs.mkdtemp(path.join(directory, ".clone-"));
        workPath = temporary;
        await run("git", ["-c", "core.hooksPath=/dev/null", "clone", "--filter=blob:none", "--single-branch", "--no-tags", "--no-checkout", "--no-local", "--", cloneUrl(repo), temporary], { signal, stage: "clone" });
        metadata = { repo, number, oid: null };
      } else {
        await assertIndependent(checkout, signal);
        // If Stop interrupted an already completed checkout, only its exact
        // recorded destination can be recovered; local commits still block.
        const current = (await git(checkout, ["rev-parse", "HEAD"], signal)).stdout.trim();
        if (validOid(metadata.pendingOid) && current === metadata.pendingOid) {
          await assertClean(checkout, current, signal);
          metadata.oid = current;
          delete metadata.pendingOid;
          await saveJson(metadataFile, metadata);
        }
        await assertClean(checkout, metadata.oid, signal);
        const remote = (await git(checkout, ["remote", "get-url", "origin"], signal)).stdout.trim();
        if (remote !== cloneUrl(repo)) throw new LocalRunBlocked("The local checkout's source changed. Choose the project folder again in Settings to start fresh; the old checkout will be preserved.");
      }
      checkSignal(signal);
      // Fetch the PR ref, not a renderer-provided ref or a mutable local branch.
      await git(workPath, ["fetch", "--no-tags", "origin", `refs/pull/${number}/head`], signal);
      const fetched = (await git(workPath, ["rev-parse", "FETCH_HEAD"], signal)).stdout.trim();
      if (fetched !== headSha) throw new LocalRunBlocked("The pull request changed during synchronization. Try Run locally again.");
      if (metadata.oid && metadata.oid !== headSha) {
        const ancestry = await git(workPath, ["merge-base", "--is-ancestor", metadata.oid, headSha], signal, [0, 1]);
        if (ancestry.code !== 0) throw new LocalRunBlocked("The pull request was force-pushed. Choose the project folder again in Settings to start fresh; the old checkout will be preserved.");
      }
      checkSignal(signal);
      if (metadata.oid) {
        await assertClean(workPath, metadata.oid, signal);
        metadata.pendingOid = headSha;
        await saveJson(metadataFile, metadata);
      }
      await git(workPath, ["-c", "advice.detachedHead=false", "checkout", "--no-overwrite-ignore", "--detach", headSha], signal);
      checkSignal(signal);
      metadata.oid = headSha;
      delete metadata.pendingOid;
      await saveJson(metadataFile, metadata);
      // Publish only a fully materialized checkout. Interrupted initial fetches
      // leave no final directory that would prevent a safe explicit retry.
      if (temporary) { await fs.rename(temporary, checkout); temporary = null; }
    } finally {
      if (temporary) await fs.rm(temporary, { recursive: true, force: true });
    }
    const tree = (await git(checkout, ["ls-tree", "-r", "HEAD"], signal)).stdout;
    const dependencyFiles = tree.split("\n").filter((line) => /\t(?:.*\/)?(?:package\.json|bun\.lockb?|pnpm-lock\.yaml|pnpm-workspace\.yaml|package-lock\.json|yarn\.lock|\.npmrc|\.pnpmfile\.cjs|\.node-version|\.nvmrc|\.tool-versions)$/.test(line));
    const dependencyKey = crypto.createHash("sha256").update(dependencyFiles.join("\n")).digest("hex");
    const nativeFiles = tree.split("\n").filter((line) => /\t(?:.*\/)?native\//.test(line) || /\t(?:.*\/)?[^/]*(?:rebuild-native|native-rebuild)[^/]*$/.test(line));
    const nativeKey = crypto.createHash("sha256").update(dependencyKey).update(nativeFiles.join("\n")).digest("hex");
    const modulesExist = await fs.stat(path.join(checkout, "node_modules")).then((stat) => stat.isDirectory(), () => false);
    return {
      path: checkout,
      needsInstall: metadata.dependencyKey !== dependencyKey || !modulesExist,
      needsNativeRebuild: metadata.nativeKey !== nativeKey || !modulesExist,
      async rebuilt() {
        checkSignal(signal);
        metadata.nativeKey = nativeKey;
        await saveJson(metadataFile, metadata);
      },
      async installed() {
        checkSignal(signal);
        metadata.dependencyKey = dependencyKey;
        await saveJson(metadataFile, metadata);
      },
    };
  }
  async function assertIndependent(checkout, signal) {
    const expectedGit = path.join(checkout, ".git");
    const dotGit = await fs.lstat(expectedGit).catch(() => null);
    if (!dotGit?.isDirectory() || dotGit.isSymbolicLink()) throw new LocalRunBlocked("The local checkout's Git directory changed. Choose the project folder again in Settings to start fresh; the old checkout will be preserved.");
    const expectedRoot = await fs.realpath(checkout);
    const expectedGitRoot = await fs.realpath(expectedGit);
    const paths = (await git(checkout, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"], signal)).stdout.trim().split("\n");
    const actual = await Promise.all(paths.map((entry) => fs.realpath(entry).catch(() => null)));
    if (actual.length !== 3 || actual[0] !== expectedRoot || actual[1] !== expectedGitRoot || actual[2] !== expectedGitRoot) {
      throw new LocalRunBlocked("The local checkout's Git paths were redirected. Choose the project folder again in Settings to start fresh; the old checkout will be preserved.");
    }
  }
  async function assertClean(checkout, oid, signal) {
    const status = (await git(checkout, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching"], signal)).stdout;
    // Only conventional generated directories are exempt. Ignored .env files
    // and personal files are still local edits, not permission to overwrite.
    let changedKind;
    const changed = status.split("\0").filter(Boolean).some((entry) => {
      if (!entry.startsWith("!! ")) {
        changedKind = entry.startsWith("?? ") ? "untracked files" : "tracked changes";
        return true;
      }
      const file = entry.slice(3);
      // Older dependency-install attempts may already have written Husky's
      // ignored hook shims. They are generated, never activated by our Git calls.
      const generated = /^\.husky\/_\//.test(file)
        || file.split("/").some((part) => ["node_modules", "out", "dist", ".vite", ".turbo"].includes(part))
        || /(?:^|\/)native\/(?:[^/]+\/)*build(?:\/|$)/.test(file)
        || /\.tsbuildinfo(?:\.[^/]*)?$/.test(file)
        || /\.config\.[^/]*\.timestamp-[^/]+$/.test(file)
        || /^desktop\/electron\.vite\.config\.[^/]+\.mjs$/.test(file)
        || file === "desktop/src/renderer/src/router.ts";
      if (!generated) changedKind = "unexpected ignored files";
      return !generated;
    });
    if (changed) throw new LocalRunBlocked(`The local checkout contains ${changedKind}. Choose the project folder again in Settings to start fresh; the old checkout will be preserved.`);
    const current = (await git(checkout, ["rev-parse", "HEAD"], signal)).stdout.trim();
    if (current !== oid) throw new LocalRunBlocked("The local checkout has local commits or a different HEAD. Choose the project folder again in Settings to start fresh; the old checkout will be preserved.");
  }
  return { prepare };
}
module.exports = { createLocalPrCheckout, LocalRunBlocked, validIdentity, validOid };
