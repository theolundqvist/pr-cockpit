const { test, expect, afterEach } = require("bun:test");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { githubRepo, inspectLocalRunProject, validateCheckoutProfile, createLocalRunProfileStore } = require("./localRunProfile");

const temporary = [];
afterEach(() => { for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cockpit-local-profile-"));
  temporary.push(dir);
  const source = path.join(dir, "developer-checkout");
  const root = path.join(dir, "machine-local");
  const files = {
    "package.json": JSON.stringify({ packageManager: "pnpm@10.0.0", scripts: { "desktop:staging": "pnpm --filter example-desktop dev:staging", "native:rebuild": "node scripts/rebuild-native.mjs" } }),
    "desktop/package.json": JSON.stringify({ name: "example-desktop", scripts: { "dev:staging": "EXAMPLE_DEV_BACKEND_URL_OVERRIDE=https://api.staging.example.test EXAMPLE_DEV_PUSH_URL_OVERRIDE=https://push.staging.example.test pnpm dev", dev: "bun scripts/start-desktop.ts" } }),
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    "desktop/src/main/boot/apply-app-identity.ts": 'const identity = { instance: process.env.EXAMPLE_DEV_INSTANCE_ID, data: process.env.EXAMPLE_DEV_USER_DATA_PATH }; app.setPath("userData", identity.data);',
    "desktop/electron.vite.config.ts": 'const port = Number(rawEnv.EXAMPLE_RENDERER_DEV_PORT); const server = {port, strictPort: true};',
    "desktop/src/main/lib/store/backend-url-override-store.ts": 'const target = process.env.EXAMPLE_DESKTOP_BACKEND_TARGET;',
  };
  for (const [file, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(source, file)), { recursive: true }); fs.writeFileSync(path.join(source, file), text); }
  return { source, root, inspect: (options = {}) => inspectLocalRunProject(source, { root, readOrigin: async () => "git@github.com:example/project.git", allocatePort: async () => 48765, ...options }) };
}

test("GitHub origin parser accepts only canonical credential-free repository sources", () => {
  for (const url of ["git@github.com:example/project.git", "ssh://git@github.com/example/project.git", "https://github.com/example/project", "https://github.com/example/project.git/"]) expect(githubRepo(url)).toBe("example/project");
  for (const url of ["https://token@github.com/example/project.git", "https://github.com.evil.test/example/project", "file:///tmp/project", "https://github.com/a/../", "https://github.com/a/b?token=secret", "git@other.test:example/project.git"]) expect(githubRepo(url)).toBeNull();
});

test("native setup derives supported script and isolation without copying project credentials", async () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.source, ".env"), "TOKEN=not-to-copy");
  const profile = await f.inspect();
  expect(profile).toEqual({ sourcePath: f.source, checkoutId: expect.stringMatching(/^[a-f0-9-]{36}$/), repo: "example/project", script: "desktop:staging", packageManager: "pnpm", backendHost: "api.staging.example.test", launchFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/), readinessUrl: "http://127.0.0.1:48765/", nativeRebuildScript: "native:rebuild", env: { EXAMPLE_DEV_USER_DATA_PATH: path.join(f.root, "app-data"), EXAMPLE_DEV_INSTANCE_ID: "cockpit-local-run", EXAMPLE_RENDERER_DEV_PORT: "48765", EXAMPLE_DESKTOP_BACKEND_TARGET: "real" } });
  expect(JSON.stringify(profile)).not.toContain("not-to-copy");
  expect(fs.existsSync(f.root)).toBe(false);
  expect(() => validateCheckoutProfile(profile, f.source)).not.toThrow();
});

test("unsupported dev-only projects fail instead of guessing that desktop:dev is online", async () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.source, "package.json"), JSON.stringify({ packageManager: "pnpm@10.0.0", scripts: { "desktop:dev": "vite" } }));
  await expect(f.inspect()).rejects.toThrow("desktop:staging");
});

test("setup refuses absent isolation, symlink escapes and changed checkout contracts", async () => {
  const f = fixture();
  const profile = await f.inspect();
  const config = path.join(f.source, "desktop/electron.vite.config.ts");
  fs.writeFileSync(config, "const server = {port: 5173}");
  await expect(f.inspect()).rejects.toThrow("isolated desktop");
  expect(() => validateCheckoutProfile(profile, f.source)).toThrow();
  fs.unlinkSync(config);
  fs.writeFileSync(path.join(path.dirname(f.root), "external.ts"), 'const port=rawEnv.EXAMPLE_RENDERER_DEV_PORT; const server={strictPort:true};');
  fs.symlinkSync(path.join(path.dirname(f.root), "external.ts"), config);
  await expect(f.inspect()).rejects.toThrow();
});

test("setup rejects credential-bearing origins and Cockpit-managed runtime directories", async () => {
  const f = fixture();
  await expect(f.inspect({ readOrigin: async () => "https://secret@github.com/example/project" })).rejects.toThrow("without embedded credentials");
  await expect(f.inspect({ root: path.join(f.source, "local-run") })).rejects.toThrow("developer checkout");
});

test("machine-local settings are inert by default and do not expose paths or env to renderer", async () => {
  const f = fixture();
  const store = createLocalRunProfileStore(f.root);
  expect(store.settings()).toEqual({ enabled: false, configured: false });
  expect(fs.existsSync(f.root)).toBe(false);
  const profile = await f.inspect();
  expect(store.save({ enabled: true, profile })).toEqual({ enabled: true, configured: true, projectName: "example/project" });
  expect(fs.statSync(path.join(f.root, "settings.json")).mode & 0o777).toBe(0o600);
  expect(createLocalRunProfileStore(f.root).read()).toEqual({ enabled: true, profile });
  const other = createLocalRunProfileStore(path.join(f.root, "other-machine"));
  expect(other.settings().enabled).toBe(false);
});

test("persisted settings cannot smuggle arbitrary environment, command or reused app profiles", async () => {
  const f = fixture();
  const profile = await f.inspect();
  const store = createLocalRunProfileStore(f.root);
  expect(() => store.save({ enabled: true, profile: { ...profile, env: { ...profile.env, TOKEN: "secret" } } })).toThrow();
  expect(() => store.save({ enabled: true, profile: { ...profile, script: "arbitrary" } })).toThrow();
  expect(() => store.save({ enabled: true, profile: { ...profile, checkoutId: "../developer" } })).toThrow();
  expect(() => store.save({ enabled: true, profile: { ...profile, env: { ...profile.env, EXAMPLE_DEV_USER_DATA_PATH: f.source } } })).toThrow();
  fs.mkdirSync(f.root, { recursive: true });
  fs.writeFileSync(path.join(f.root, "settings.json"), "bad json");
  const invalid = createLocalRunProfileStore(f.root);
  expect(invalid.settings()).toMatchObject({ enabled: false, configured: false, error: expect.any(String) });
});


test("only an explicit HTTPS online launch is supported, and approved script chains are pinned", async () => {
  const f = fixture();
  const profile = await f.inspect();
  const desktopFile = path.join(f.source, "desktop/package.json");
  const desktop = JSON.parse(fs.readFileSync(desktopFile, "utf8"));
  desktop.scripts["dev:staging"] = "pnpm dev";
  fs.writeFileSync(desktopFile, JSON.stringify(desktop));
  await expect(f.inspect()).rejects.toThrow("HTTPS online");
  desktop.scripts["dev:staging"] = "EXAMPLE_DEV_BACKEND_URL_OVERRIDE=https://different.example.test EXAMPLE_DEV_PUSH_URL_OVERRIDE=https://push.staging.example.test pnpm dev";
  fs.writeFileSync(desktopFile, JSON.stringify(desktop));
  expect(() => validateCheckoutProfile(profile, f.source)).toThrow("changed its local development setup");
  desktop.scripts["dev:staging"] = "EXAMPLE_DEV_BACKEND_URL_OVERRIDE=https://token@api.staging.example.test EXAMPLE_DEV_PUSH_URL_OVERRIDE=https://push.staging.example.test pnpm dev";
  fs.writeFileSync(desktopFile, JSON.stringify(desktop));
  await expect(f.inspect()).rejects.toThrow("credential-free");
});


test("explicit reconfiguration allocates a fresh checkout generation while retaining isolated app data", async () => {
  const f = fixture();
  const first = await f.inspect();
  const oldCheckout = path.join(f.root, "sessions", first.checkoutId);
  fs.mkdirSync(oldCheckout, { recursive: true });
  fs.writeFileSync(path.join(oldCheckout, "local-edits.txt"), "preserve this work");
  const second = await f.inspect();
  expect(second.checkoutId).not.toBe(first.checkoutId);
  expect(second.env.EXAMPLE_DEV_USER_DATA_PATH).toBe(first.env.EXAMPLE_DEV_USER_DATA_PATH);
  expect(fs.readFileSync(path.join(oldCheckout, "local-edits.txt"), "utf8")).toBe("preserve this work");
  const store = createLocalRunProfileStore(f.root);
  store.save({ enabled: true, profile: second });
  expect(createLocalRunProfileStore(f.root).read().profile.checkoutId).toBe(second.checkoutId);
});
