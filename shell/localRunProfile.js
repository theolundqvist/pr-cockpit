const fs = require("fs");
const path = require("path");
const net = require("net");
const { createHash, randomUUID } = require("crypto");
const { execFile } = require("child_process");
const { promisify } = require("util");
const exec = promisify(execFile);

const SCRIPT = "desktop:staging";
const SETUP_HELP = "Choose an existing project checkout with a desktop:staging script, pnpm lockfile, and isolated desktop development settings.";

function setupError(message = SETUP_HELP) {
  const error = new Error(message);
  error.localRunSafe = true;
  return error;
}

function githubRepo(remote) {
  if (typeof remote !== "string") return null;
  // Extract only the repository identity; never persist the origin credentials.
  // Authentication remains in Git; profiles retain only this identity.
  const value = remote.trim();
  if (/[\x00-\x20\x7f\\]/.test(value)) return null;
  const source = value.match(/^https:\/\/(?:[^/@?#\s\\]+@)?github\.com(?::443)?\/(.+)$/i)
    || value.match(/^(?:git@github\.com:|ssh:\/\/git@github\.com(?::22)?\/|ssh:\/\/git@ssh\.github\.com:443\/)(.+)$/i);
  const match = source?.[1].match(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i);
  return match && !match[1].split("/").some((part) => part === "." || part === "..") ? match[1] : null;
}

function readSource(root, relative) {
  try {
    const target = fs.realpathSync(path.join(root, relative));
    const stat = fs.statSync(target);
    if (!target.startsWith(root + path.sep) || !stat.isFile() || stat.size > 2_000_000) throw new Error();
    return fs.readFileSync(target, "utf8");
  } catch {
    throw setupError();
  }
}

function discoverVariable(source, suffix) {
  const matches = [...source.matchAll(new RegExp(`\\b(?:process\\.env|rawEnv)\\.([A-Z][A-Z0-9_]*_${suffix})\\b`, "g"))].map((match) => match[1]);
  const unique = [...new Set(matches)];
  if (unique.length !== 1) throw setupError("This project does not expose supported isolated desktop settings. Choose a checkout with development user-data and renderer-port overrides.");
  return unique[0];
}

function onlineLaunchContract(root, pkg) {
  let desktop;
  try { desktop = JSON.parse(readSource(root, "desktop/package.json")); } catch { throw setupError(); }
  const launch = pkg.scripts[SCRIPT];
  const route = launch.trim().match(/^pnpm --filter ([a-zA-Z0-9_@/.-]+) dev:staging$/);
  const staging = desktop.scripts?.["dev:staging"];
  const dev = desktop.scripts?.dev;
  if (!route || route[1] !== desktop.name || typeof staging !== "string" || typeof dev !== "string" || !dev.trim()) {
    throw setupError("This staging script does not use a supported online desktop launch. Choose a project with an explicit staging backend and push-service configuration.");
  }
  const assignments = staging.trim().match(/^([A-Z][A-Z0-9_]*_DEV_BACKEND_URL_OVERRIDE)=(https:\/\/[^\s]+) ([A-Z][A-Z0-9_]*_DEV_PUSH_URL_OVERRIDE)=(https:\/\/[^\s]+) pnpm dev$/);
  if (!assignments) throw setupError("The staging script must explicitly select HTTPS online backend and push-service addresses.");
  let backend, push;
  try {
    backend = new URL(assignments[2]); push = new URL(assignments[4]);
    if ([backend, push].some((url) => url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/")) throw new Error();
  } catch { throw setupError("The staging script must use credential-free HTTPS service origins."); }
  return {
    backendHost: backend.host,
    launchFingerprint: createHash("sha256").update(JSON.stringify([launch, desktop.name, staging, dev, pkg.scripts["native:rebuild"] || null])).digest("hex"),
  };
}

function projectContract(sourcePath) {
  let root;
  let pkg;
  try {
    root = fs.realpathSync(sourcePath);
    pkg = JSON.parse(readSource(root, "package.json"));
  } catch (error) {
    if (error.localRunSafe) throw error;
    throw setupError();
  }
  if (typeof pkg.scripts?.[SCRIPT] !== "string" || !pkg.scripts[SCRIPT].trim()) throw setupError();
  if (!/^pnpm@\d/.test(pkg.packageManager || "")) throw setupError("This local runner currently supports projects using pnpm with an existing desktop:staging script.");
  readSource(root, "pnpm-lock.yaml");
  const online = onlineLaunchContract(root, pkg);
  const identity = readSource(root, "desktop/src/main/boot/apply-app-identity.ts");
  const vite = readSource(root, "desktop/electron.vite.config.ts");
  const backend = readSource(root, "desktop/src/main/lib/store/backend-url-override-store.ts");
  const variables = {
    userData: discoverVariable(identity, "DEV_USER_DATA_PATH"),
    instance: discoverVariable(identity, "DEV_INSTANCE_ID"),
    port: discoverVariable(vite, "RENDERER_DEV_PORT"),
    backend: discoverVariable(backend, "DESKTOP_BACKEND_TARGET"),
  };
  // An allocated port is only useful when the development server fails rather
  // than silently moving to a neighbour already used by another app.
  if (!/strictPort\s*:/.test(vite) || !/app\.setPath\(["']userData["']/.test(identity)) throw setupError();
  return { root, variables, ...online, nativeRebuildScript: typeof pkg.scripts?.["native:rebuild"] === "string" ? "native:rebuild" : undefined };
}

async function readOrigin(sourcePath) {
  const env = Object.fromEntries(["PATH", "HOME", "USERPROFILE", "SYSTEMROOT", "TMPDIR", "LANG"].filter((key) => process.env[key]).map((key) => [key, process.env[key]]));
  env.GIT_TERMINAL_PROMPT = "0";
  const options = { env, timeout: 10_000, maxBuffer: 64 * 1024, windowsHide: true };
  try {
    const top = await exec("git", ["-C", sourcePath, "rev-parse", "--show-toplevel"], options);
    if (fs.realpathSync(top.stdout.trim()) !== sourcePath) throw setupError("Choose the top-level project checkout folder.");
    return (await exec("git", ["-C", sourcePath, "config", "--get", "remote.origin.url"], options)).stdout.trim();
  } catch (error) {
    if (error.localRunSafe) throw error;
    throw setupError("Choose an existing Git checkout with a GitHub origin. Git must be installed locally.");
  }
}

function allocatePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", () => reject(setupError("Could not allocate a local development port. Try choosing the project again.")));
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

async function inspectLocalRunProject(sourcePath, options) {
  const contract = projectContract(sourcePath);
  const repo = githubRepo(await (options.readOrigin || readOrigin)(contract.root));
  if (!repo) throw setupError("This checkout's origin is not a recognized GitHub HTTPS or SSH address. Choose a checkout with a github.com origin; do not share passwords or tokens.");
  const root = path.resolve(options.root);
  if (root === contract.root || root.startsWith(contract.root + path.sep) || contract.root.startsWith(root + path.sep)) throw setupError("Choose your existing developer checkout, not Cockpit's local-run folder.");
  const port = await (options.allocatePort || allocatePort)();
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw setupError();
  const { variables } = contract;
  return {
    sourcePath: contract.root,
    checkoutId: randomUUID(),
    repo,
    script: SCRIPT,
    packageManager: "pnpm",
    backendHost: contract.backendHost,
    launchFingerprint: contract.launchFingerprint,
    readinessUrl: `http://127.0.0.1:${port}/`,
    env: {
      [variables.userData]: path.join(root, "app-data"),
      [variables.instance]: "cockpit-local-run",
      [variables.port]: String(port),
      [variables.backend]: "real",
    },
    ...(contract.nativeRebuildScript ? { nativeRebuildScript: contract.nativeRebuildScript } : {}),
  };
}

function validateCheckoutProfile(profile, checkoutPath) {
  const { variables, nativeRebuildScript, backendHost, launchFingerprint } = projectContract(checkoutPath);
  if (profile.packageManager !== "pnpm" || profile.script !== SCRIPT || profile.backendHost !== backendHost || profile.launchFingerprint !== launchFingerprint || nativeRebuildScript !== profile.nativeRebuildScript
    || Object.values(variables).some((key) => !(key in (profile.env || {})))) {
    throw setupError(profile.checkoutMode === "project"
      ? "The PR changed its local development setup. Stop and review the staging launch and isolation settings, then choose this same folder again in Local PR run settings."
      : "The PR changed its local development setup. Stop and choose the project folder again before running it.");
  }
}

function validStoredProfile(profile, root) {
  if (!profile || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(profile.checkoutId || "") || !path.isAbsolute(profile.sourcePath || "") || githubRepo(`https://github.com/${profile.repo}`) !== profile.repo
    || profile.script !== SCRIPT || profile.packageManager !== "pnpm"
    || typeof profile.backendHost !== "string" || !/^[a-z0-9.-]+(?::[0-9]+)?$/i.test(profile.backendHost) || !/^[a-f0-9]{64}$/.test(profile.launchFingerprint || "")
    || (profile.nativeRebuildScript !== undefined && profile.nativeRebuildScript !== "native:rebuild")
    || (profile.checkoutMode !== undefined && profile.checkoutMode !== "project")) return false;
  const entries = Object.entries(profile.env || {});
  if (entries.length !== 4) return false;
  let port;
  let found = 0;
  for (const [key, value] of entries) {
    if (!/^[A-Z][A-Z0-9_]+$/.test(key) || typeof value !== "string") return false;
    if (key.endsWith("_DEV_USER_DATA_PATH") && value === path.join(root, "app-data")) found |= 1;
    else if (key.endsWith("_DEV_INSTANCE_ID") && value === "cockpit-local-run") found |= 2;
    else if (key.endsWith("_DESKTOP_BACKEND_TARGET") && value === "real") found |= 4;
    else if (key.endsWith("_RENDERER_DEV_PORT") && /^\d+$/.test(value) && Number(value) >= 1024 && Number(value) <= 65535) { found |= 8; port = Number(value); }
    else return false;
  }
  return found === 15 && profile.readinessUrl === `http://127.0.0.1:${port}/`;
}

function createLocalRunProfileStore(root) {
  root = path.resolve(root);
  const file = path.join(root, "settings.json");
  let current = { enabled: false, profile: null };
  let error;
  try {
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    if (typeof saved.enabled !== "boolean" || (saved.profile !== null && !validStoredProfile(saved.profile, root))) throw new Error();
    current = { enabled: saved.enabled, profile: saved.profile };
  } catch (cause) {
    if (cause.code !== "ENOENT") error = "Local run settings could not be read. Choose the project folder again.";
  }
  return {
    read: () => current,
    settings: () => ({ enabled: current.enabled, configured: !!current.profile, ...(current.profile ? { projectName: current.profile.repo } : {}), ...(current.profile?.checkoutMode ? { checkoutMode: current.profile.checkoutMode } : {}), ...(error ? { error } : {}) }),
    save(next) {
      if (typeof next.enabled !== "boolean" || (next.profile !== null && !validStoredProfile(next.profile, root))) throw setupError("Invalid local run settings. Choose the project folder again.");
      try {
        fs.mkdirSync(root, { recursive: true, mode: 0o700 });
        fs.writeFileSync(file + ".tmp", JSON.stringify(next), { mode: 0o600 });
        fs.renameSync(file + ".tmp", file);
      } catch {
        throw setupError("Could not save local run settings on this computer. Check free space and folder permissions.");
      }
      current = next;
      error = undefined;
      return this.settings();
    },
  };
}

module.exports = { githubRepo, inspectLocalRunProject, validateCheckoutProfile, createLocalRunProfileStore, setupError };
