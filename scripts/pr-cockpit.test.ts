import { expect, test } from "bun:test";
import { cpSync, chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("status identifies the process supervising the local port", async () => {
  const server = Bun.serve({
    port: 0,
    fetch() {
      return Response.json({ root: "/srv/pr-cockpit", supervisor: "systemd-system", pid: 421 });
    },
  });
  const child = Bun.spawn([join(import.meta.dir, "pr-cockpit"), "status"], {
    env: { ...Bun.env, COCKPIT_PORT: String(server.port) },
    stdout: "pipe",
    stderr: "pipe",
  });

  try {
    const [output, error, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(exitCode).toBe(0);
    expect(error).toBe("");
    expect(output).toBe(`pr-cockpit: port ${server.port} is served by systemd-system (pid 421) from /srv/pr-cockpit\n`);
  } finally {
    server.stop(true);
  }
});

test("an installed app's private Bun is required ahead of the caller's, which serves only uninstalled checkouts", async () => {
  const home = mkdtempSync(join(tmpdir(), "pr-cockpit-private-bun-"));
  const dataHome = join(home, "data");
  const callerBin = join(home, "caller-bin");
  const used = join(home, "used");
  const fakeBun = (dir: string, label: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "bun"), `#!/usr/bin/env bash\necho ${label} >> ${JSON.stringify(used)}\nexec ${JSON.stringify(process.execPath)} "$@"\n`);
    chmodSync(join(dir, "bun"), 0o755);
  };
  const server = Bun.serve({ port: 0, fetch: () => Response.json({ root: "/srv/pr-cockpit", supervisor: "systemd-system", pid: 421 }) });
  const status = async () => {
    const child = Bun.spawn([join(import.meta.dir, "pr-cockpit"), "status"], {
      env: { ...Bun.env, HOME: home, XDG_DATA_HOME: dataHome, COCKPIT_PORT: String(server.port), PATH: `${callerBin}:${Bun.env.PATH}` },
      stdout: "pipe",
      stderr: "pipe",
    });
    return [await child.exited, await new Response(child.stderr).text()];
  };
  const managed = process.platform === "darwin" ? join(home, "Library/Application Support/PR Cockpit") : join(dataHome, "pr-cockpit-tools");
  try {
    fakeBun(callerBin, "caller");
    expect(await status()).toEqual([0, ""]);
    fakeBun(process.platform === "darwin" ? join(managed, "bun") : join(managed, "bin"), "linked");
    expect(await status()).toEqual([0, ""]);
    if (process.platform !== "darwin") {
      // the exact pin wins over a tool link left on an older release, and needs no link for root-run services
      const pin = /^bun_version="([^"]+)"$/m.exec(readFileSync(join(import.meta.dir, "install-linux-tools"), "utf8"))?.[1];
      fakeBun(join(managed, `versions/bun-${pin}`), "pinned");
      expect(await status()).toEqual([0, ""]);
      rmSync(join(managed, "bin"), { recursive: true });
      expect(await status()).toEqual([0, ""]);
      rmSync(join(managed, "versions"), { recursive: true });
    } else {
      rmSync(join(managed, "bun/bun"));
    }
    const [exitCode, stderr] = await status();
    expect(exitCode).toBe(1);
    expect(stderr).toContain("the installed app's private Bun is missing at");
    const expected = process.platform === "darwin" ? ["caller", "linked"] : ["caller", "linked", "pinned", "pinned"];
    expect(readFileSync(used, "utf8")).toBe(`${expected.join("\n")}\n`);
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
});


test("listen ignores volatile metadata and transient failures, then exits on a cached PR update", async () => {
  let version = 1;
  let reads = 0;
  let resolveTransientRead!: () => void;
  const transientRead = new Promise<void>((resolve) => {
    resolveTransientRead = resolve;
  });
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.searchParams.get("format") === "json") {
        reads += 1;
        if (reads === 3) return new Response("temporary failure", { status: 503 });
        if (reads === 4) {
          resolveTransientRead();
          return new Response("malformed");
        }
        return Response.json({
          title: `version ${version}`,
          snapshot: { fetchedAt: String(reads), freshness: "recent" },
          quota: { fetchedAt: String(reads) },
          newCommentsSince: String(reads),
        });
      }
      return new Response(`version ${version}\n`);
    },
  });

  const process = Bun.spawn([join(import.meta.dir, "pr-cockpit"), "listen", "owner/repo#1"], {
    env: { ...Bun.env, COCKPIT_PORT: String(server.port), COCKPIT_LISTEN_INTERVAL: "0.01" },
    stdout: "pipe",
    stderr: "pipe",
  });

  try {
    await transientRead;
    expect(process.exitCode).toBeNull();
    version = 2;
    const [output, error, exitCode] = await Promise.all([
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
      process.exited,
    ]);
    expect(error).toBe("");
    expect(exitCode).toBe(0);
    expect(output).toBe("version 2\n");
  } finally {
    process.kill();
    server.stop(true);
  }
});

test("listen fails when its initial cached baseline is unavailable", async () => {
  const server = Bun.serve({
    port: 0,
    fetch() {
      return Response.json({ error: "unavailable" }, { status: 503 });
    },
  });
  const process = Bun.spawn([join(import.meta.dir, "pr-cockpit"), "listen", "owner/repo#1"], {
    env: { ...Bun.env, COCKPIT_PORT: String(server.port), COCKPIT_LISTEN_INTERVAL: "0.01" },
    stdout: "pipe",
    stderr: "pipe",
  });

  try {
    const [, , exitCode] = await Promise.all([
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
      process.exited,
    ]);
    expect(exitCode).not.toBe(0);
  } finally {
    process.kill();
    server.stop(true);
  }
});

test("listen without a ref watches live cached details for the current repository", async () => {
  const root = mkdtempSync(join(tmpdir(), "pr-cockpit-listen-"));
  const init = Bun.spawnSync(["git", "-C", root, "init", "-q"]);
  expect(init.success).toBe(true);
  const remote = Bun.spawnSync(["git", "-C", root, "remote", "add", "origin", "git@github.com:owner/repo.git"]);
  expect(remote.success).toBe(true);

  let version = 1;
  let detailReads = 0;
  let indexReads = 0;
  let resolveTransientIndex!: () => void;
  const transientIndex = new Promise<void>((resolve) => {
    resolveTransientIndex = resolve;
  });
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/api/events") return new Response(null, { status: 404 });
      if (url.pathname === "/api/pr-details") {
        detailReads += 1;
        return Response.json({ details: { "owner/repo#1": { reviewDecision: `version ${version}` } } });
      }
      indexReads += 1;
      if (indexReads === 3) {
        resolveTransientIndex();
        return Response.json({ error: "temporary failure" }, { status: 503 });
      }
      return Response.json({
        prs: [{ repo: "owner/repo", number: 1, state: "open", title: "stable", author: "theo", updatedAt: "1" }],
      });
    },
  });
  const process = Bun.spawn([join(import.meta.dir, "pr-cockpit"), "listen"], {
    cwd: root,
    env: { ...Bun.env, COCKPIT_PORT: String(server.port), COCKPIT_LISTEN_INTERVAL: "0.01" },
    stdout: "pipe",
    stderr: "pipe",
  });

  try {
    await transientIndex;
    expect(process.exitCode).toBeNull();
    version = 2;
    const [output, error, exitCode] = await Promise.all([
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
      process.exited,
    ]);
    expect(error).toBe("");
    expect(exitCode).toBe(0);
    expect(output).toContain("# Pull Requests in owner/repo");
    expect(output).toContain("stable");
    expect(detailReads).toBeGreaterThanOrEqual(3);
    expect(indexReads).toBeGreaterThanOrEqual(4);
  } finally {
    process.kill();
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
});

test("current-repository forms explain how to provide an explicit PR", async () => {
  const root = mkdtempSync(join(tmpdir(), "pr-cockpit-no-repo-"));
  try {
    for (const args of [["listen"], ["pr://1"]]) {
      const process = Bun.spawn([join(import.meta.dir, "pr-cockpit"), ...args], {
        cwd: root,
        env: { ...Bun.env, HOME: root, COCKPIT_DEFAULT_REPO: "" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [error, exitCode] = await Promise.all([
        new Response(process.stderr).text(),
        process.exited,
      ]);
      expect(exitCode).toBe(2);
      expect(error).toContain("current repository is unknown");
      expect(error).toContain("use pr://owner/repo/N");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("listen returns immediately for current review blockers", async () => {
  const blockers = [
    { ci: { state: "SUCCESS", failed: 0 }, openComments: [{ path: "src/a.ts", comments: [] }] },
    { ci: { state: "FAILURE", failed: 1 }, openComments: [] },
    { ci: { state: "SUCCESS", failed: 0, cancelled: 1 }, openComments: [] },
    { merge: "DIRTY", ci: { state: "SUCCESS", failed: 0 }, openComments: [] },
  ];

  for (const blocker of blockers) {
    let jsonReads = 0;
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        if (new URL(request.url).searchParams.get("format") === "json") {
          jsonReads += 1;
          return Response.json(blocker);
        }
        return new Response("blocked\n");
      },
    });
    const process = Bun.spawn([join(import.meta.dir, "pr-cockpit"), "listen", "owner/repo#1"], {
      env: { ...Bun.env, COCKPIT_PORT: String(server.port), COCKPIT_LISTEN_INTERVAL: "0.01" },
      stdout: "pipe",
      stderr: "pipe",
    });

    try {
      const [output, error, exitCode] = await Promise.all([
        new Response(process.stdout).text(),
        new Response(process.stderr).text(),
        process.exited,
      ]);
      expect(exitCode).toBe(0);
      expect(error).toBe("");
      expect(output).toBe("blocked\n");
      expect(jsonReads).toBe(1);
    } finally {
      process.kill();
      server.stop(true);
    }
  }
});

test("listen ignores known-outdated blockers and changes in every scope and retries a stale rendered response", async () => {
  for (const scope of [[], ["--ci-only"], ["--comments-only"], ["--conflicts-only"]]) {
    for (const initiallyStale of [true, false]) {
      let reads = 0;
      let renders = 0;
      const server = Bun.serve({
        port: 0,
        fetch(request) {
          const url = new URL(request.url);
          if (url.pathname === "/api/events") return new Response(null, { status: 404 });
          if (url.searchParams.get("format") === "json") {
            reads++;
            const outdated = initiallyStale ? reads < 3 : reads === 2;
            const blocked = initiallyStale || reads > 1;
            return Response.json({
              headSha: reads < 3 ? "old-head" : "new-head", state: "OPEN",
              snapshot: { freshness: outdated ? "outdated" : "recent", newerActivityAt: outdated ? "2026-10-18T10:00:00Z" : null },
              ci: { state: blocked ? "FAILURE" : "SUCCESS", failed: blocked ? 1 : 0 },
              openComments: blocked ? [{ path: "src/value.ts" }] : [], merge: blocked ? "DIRTY" : "CLEAN",
            });
          }
          if (request.method === "POST") return Response.json({});
          renders++;
          expect(reads).toBeGreaterThanOrEqual(3);
          expect(url.searchParams.get("fresh")).toBe("1");
          return renders === 1
            ? Response.json({ error: "new activity" }, { status: 409 })
            : new Response("new-head\n");
        },
      });
      const child = Bun.spawn([join(import.meta.dir, "pr-cockpit"), "listen", ...scope, "owner/repo#1"], {
        env: { ...Bun.env, COCKPIT_PORT: String(server.port), COCKPIT_LISTEN_INTERVAL: "0.01" },
        stdout: "pipe", stderr: "pipe",
      });
      try {
        const [output, error, code] = await Promise.all([
          new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
        ]);
        expect(code).toBe(0);
        expect(error).toBe("");
        expect(output).toBe("new-head\n");
        expect(reads).toBe(3);
        expect(renders).toBe(2);
      } finally {
        child.kill();
        server.stop(true);
      }
    }
  }
});

test("listen --ci-only ignores comments and unrelated changes, then exits on CI failure", async () => {
  let reads = 0;
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      if (new URL(request.url).searchParams.get("format") === "json") {
        reads += 1;
        const failed = reads >= 4 ? 1 : 0;
        return Response.json({
          title: reads === 1 ? "before" : "after",
          ci: { state: failed ? "FAILURE" : "SUCCESS", failed },
          openComments: [{ path: "src/a.ts", comments: [] }],
        });
      }
      return new Response("ci changed\n");
    },
  });
  const process = Bun.spawn([join(import.meta.dir, "pr-cockpit"), "listen", "--ci-only", "owner/repo#1"], {
    env: { ...Bun.env, COCKPIT_PORT: String(server.port), COCKPIT_LISTEN_INTERVAL: "0.01" },
    stdout: "pipe",
    stderr: "pipe",
  });

  try {
    const [output, error, exitCode] = await Promise.all([
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
      process.exited,
    ]);
    expect(exitCode).toBe(0);
    expect(error).toBe("");
    expect(output).toBe("ci changed\n");
    expect(reads).toBeGreaterThanOrEqual(4);
  } finally {
    process.kill();
    server.stop(true);
  }
});

test("listen --comments-only ignores failed CI and unrelated changes, then exits on comment changes", async () => {
  let reads = 0;
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      if (new URL(request.url).searchParams.get("format") === "json") {
        reads += 1;
        return Response.json({
          title: reads === 1 ? "before" : "after",
          ci: { state: "FAILURE", failed: 1 },
          openComments: reads >= 4 ? [{ path: "src/a.ts", comments: [] }] : [],
          openCommentsComplete: true,
        });
      }
      return new Response("comments changed\n");
    },
  });
  const process = Bun.spawn([join(import.meta.dir, "pr-cockpit"), "listen", "--comments-only", "owner/repo#1"], {
    env: { ...Bun.env, COCKPIT_PORT: String(server.port), COCKPIT_LISTEN_INTERVAL: "0.01" },
    stdout: "pipe",
    stderr: "pipe",
  });

  try {
    const [output, error, exitCode] = await Promise.all([
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
      process.exited,
    ]);
    expect(exitCode).toBe(0);
    expect(error).toBe("");
    expect(output).toBe("comments changed\n");
    expect(reads).toBeGreaterThanOrEqual(4);
  } finally {
    process.kill();
    server.stop(true);
  }
});

test("listen --conflicts-only ignores failed CI and open comments, then exits once the PR conflicts", async () => {
  let reads = 0;
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      if (new URL(request.url).searchParams.get("format") === "json") {
        reads += 1;
        return Response.json({
          title: reads === 1 ? "before" : "after",
          merge: reads >= 4 ? "DIRTY" : "CLEAN",
          ci: { state: "FAILURE", failed: 1 },
          openComments: [{ path: "src/a.ts", comments: [] }],
        });
      }
      return new Response("conflicting\n");
    },
  });
  const process = Bun.spawn([join(import.meta.dir, "pr-cockpit"), "listen", "--conflicts-only", "owner/repo#1"], {
    env: { ...Bun.env, COCKPIT_PORT: String(server.port), COCKPIT_LISTEN_INTERVAL: "0.01" },
    stdout: "pipe",
    stderr: "pipe",
  });

  try {
    const [output, error, exitCode] = await Promise.all([
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
      process.exited,
    ]);
    expect(exitCode).toBe(0);
    expect(error).toBe("");
    expect(output).toBe("conflicting\n");
    expect(reads).toBe(4);
  } finally {
    process.kill();
    server.stop(true);
  }
});

test("every listen scope stops polling once the PR is merged or closed", async () => {
  const cases = [
    { scope: [], finishedAt: 1, state: "MERGED" },
    { scope: ["--ci-only"], finishedAt: 1, state: "CLOSED" },
    { scope: ["--comments-only"], finishedAt: 1, state: "MERGED" },
    { scope: ["--ci-only"], finishedAt: 3, state: "MERGED" },
    { scope: ["--comments-only"], finishedAt: 3, state: "CLOSED" },
    { scope: ["--conflicts-only"], finishedAt: 1, state: "CLOSED" },
    { scope: ["--conflicts-only"], finishedAt: 3, state: "MERGED" },
  ];
  for (const { scope, finishedAt, state } of cases) {
    let reads = 0;
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        if (new URL(request.url).searchParams.get("format") === "json") {
          reads += 1;
          return Response.json({
            state: reads >= finishedAt ? state : "OPEN",
            ci: { state: "SUCCESS", failed: 0 },
            openComments: [],
            openCommentsComplete: true,
          });
        }
        return new Response(`${state}\n`);
      },
    });
    const process = Bun.spawn([join(import.meta.dir, "pr-cockpit"), "listen", ...scope, "owner/repo#1"], {
      env: { ...Bun.env, COCKPIT_PORT: String(server.port), COCKPIT_LISTEN_INTERVAL: "0.01" },
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const [output, error, exitCode] = await Promise.all([
        new Response(process.stdout).text(),
        new Response(process.stderr).text(),
        process.exited,
      ]);
      expect(exitCode).toBe(0);
      expect(error).toBe("");
      expect(output).toBe(`${state}\n`);
      expect(reads).toBe(finishedAt);
    } finally {
      process.kill();
      server.stop(true);
    }
  }
});

test("every listen scope wakes when safe-merge approval is granted or revoked", async () => {
  for (const scope of [[], ["--ci-only"], ["--comments-only"], ["--conflicts-only"]]) {
    for (const initial of [false, true]) {
      let reads = 0;
      const server = Bun.serve({
        port: 0,
        fetch(request) {
          if (new URL(request.url).searchParams.get("format") === "json") {
            reads += 1;
            return Response.json({
              state: "OPEN",
              approvedForSafeMerge: reads >= 3 ? !initial : initial,
              ci: { state: "SUCCESS", failed: 0 },
              merge: "CLEAN",
              openComments: [],
              openCommentsComplete: true,
            });
          }
          return new Response("consent changed\n");
        },
      });
      const process = Bun.spawn([join(import.meta.dir, "pr-cockpit"), "listen", ...scope, "owner/repo#1"], {
        env: { ...Bun.env, COCKPIT_PORT: String(server.port), COCKPIT_LISTEN_INTERVAL: "0.01" },
        stdout: "pipe",
        stderr: "pipe",
      });
      try {
        const [output, error, exitCode] = await Promise.all([
          new Response(process.stdout).text(),
          new Response(process.stderr).text(),
          process.exited,
        ]);
        expect(exitCode).toBe(0);
        expect(error).toBe("");
        expect(output).toBe("consent changed\n");
        expect(reads).toBe(3);
      } finally {
        process.kill();
        server.stop(true);
      }
    }
  }
});

test("resolve posts the displayed thread handle", async () => {
  let requestPath = "";
  let requestMethod = "";
  let requestTrustHeader = "";
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      requestPath = url.pathname;
      requestMethod = request.method;
      requestTrustHeader = request.headers.get("x-pr-cockpit-cli") ?? "";
      return Response.json({ resolved: true, alreadyResolved: false });
    },
  });
  const process = Bun.spawn([join(import.meta.dir, "pr-cockpit"), "resolve", "owner/repo#17", "0123456789"], {
    env: { ...Bun.env, COCKPIT_PORT: String(server.port) },
    stdout: "pipe",
    stderr: "pipe",
  });

  try {
    const [output, error, exitCode] = await Promise.all([
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
      process.exited,
    ]);
    expect(exitCode).toBe(0);
    expect(error).toBe("");
    expect(output).toBe('{"resolved":true,"alreadyResolved":false}\n');
    expect(requestMethod).toBe("POST");
    expect(requestPath).toBe("/api/agent/pr/owner/repo/17/threads/0123456789");
    expect(requestTrustHeader).toBe("1");
  } finally {
    server.stop(true);
  }
});

test("resolve rejects PR resource query options", async () => {
  const process = Bun.spawn([
    join(import.meta.dir, "pr-cockpit"),
    "resolve",
    "pr://owner/repo/17?comments=0",
    "0123456789",
  ], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...Bun.env, COCKPIT_PORT: "1" },
  });
  const [, exitCode] = await Promise.all([
    new Response(process.stderr).text(),
    process.exited,
  ]);
  expect(exitCode).toBe(2);
});


test("jobs and logs activate the lease before their cache-only GET", async () => {
  const requests: Array<{ method: string; path: string }> = [];
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      requests.push({ method: request.method, path: url.pathname });
      return new Response(url.pathname.endsWith("actions-lease") ? "" : "cached\n");
    },
  });
  try {
    for (const args of [
      ["owner/repo#17", "--jobs"],
      ["owner/repo#17", "--logs"],
    ]) {
      const process = Bun.spawn([join(import.meta.dir, "pr-cockpit"), ...args], {
        env: { ...Bun.env, COCKPIT_PORT: String(server.port) },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(await process.exited).toBe(0);
    }
    expect(requests).toEqual([
      { method: "POST", path: "/api/agent/pr/owner/repo/17/actions-lease" },
      { method: "GET", path: "/api/agent/pr/owner/repo/17/jobs" },
      { method: "POST", path: "/api/agent/pr/owner/repo/17/actions-lease" },
      { method: "GET", path: "/api/agent/pr/owner/repo/17/logs" },
    ]);
  } finally {
    server.stop(true);
  }
});

test("GitHub pull request URLs name the same PR as owner/repo#N", async () => {
  const paths: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      paths.push(new URL(request.url).pathname);
      return new Response("cached\n");
    },
  });
  try {
    for (const ref of [
      "https://github.com/owner/repo/pull/17",
      "https://github.com/owner/repo/pull/17/files#r55",
      "github.com/owner/repo/pull/17/commits?w=1",
      "prcockpit://https://github.com/owner/repo/pull/17#issuecomment-7",
    ]) {
      const process = Bun.spawn([join(import.meta.dir, "pr-cockpit"), ref, "--diff"], {
        env: { ...Bun.env, COCKPIT_PORT: String(server.port) },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(await process.exited).toBe(0);
    }
    expect(new Set(paths)).toEqual(new Set(["/api/agent/pr/owner/repo/17/diff"]));
    expect(paths).toHaveLength(4);

    for (const ref of ["gitlab.com/team/tools/repo!17", "https://gitlab.com/team/tools/repo/-/merge_requests/17", "pr://gitlab.com/team/tools/repo/17"]) {
      const result = await runCli([ref, "--diff"], server.port!);
      expect(result.exitCode).toBe(0);
      expect(paths.at(-1)).toBe("/api/agent/pr/gitlab.com/team/tools/repo/17/diff");
    }
    for (const ref of ["https://github.com/owner/repo/issues/17", "https://example.com/owner/repo/pull/17"]) {
      const process = Bun.spawn([join(import.meta.dir, "pr-cockpit"), ref], {
        env: { ...Bun.env, COCKPIT_PORT: String(server.port) },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(await process.exited).toBe(2);
    }
  } finally {
    server.stop(true);
  }
});

test("open hands the desktop app a protocol link that keeps the GitHub tab and comment", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pr-cockpit-open-"));
  const opened = join(dir, "opened");
  for (const opener of ["open", "xdg-open"]) {
    writeFileSync(join(dir, opener), `#!/usr/bin/env bash\nprintf '%s\\n' "$@" >> ${JSON.stringify(opened)}\n`);
    chmodSync(join(dir, opener), 0o755);
  }
  try {
    for (const ref of ["https://github.com/owner/repo/pull/17/files#r55", "owner/repo#17", "https://github.com/owner/repo/issues/17"]) {
      const process = Bun.spawn([join(import.meta.dir, "pr-cockpit"), "open", ref], {
        env: { ...Bun.env, PATH: `${dir}:${Bun.env.PATH}` },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(await process.exited).toBe(ref.includes("issues") ? 2 : 0);
    }
    expect(readFileSync(opened, "utf8")).toBe("prcockpit://github.com/owner/repo/pull/17/files#r55\nprcockpit://pr/owner/repo/17\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cache-run requests one Actions run through the trusted local endpoint", async () => {
  const requests: Array<{ method: string; path: string; trusted: string | null }> = [];
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      requests.push({ method: request.method, path: url.pathname, trusted: request.headers.get("x-pr-cockpit-cli") });
      return new Response("Actions run 987: fetched\n");
    },
  });
  try {
    const process = Bun.spawn([
      join(import.meta.dir, "pr-cockpit"),
      "cache-run",
      "owner/repo#17",
      "987",
    ], {
      env: { ...Bun.env, COCKPIT_PORT: String(server.port) },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await process.exited).toBe(0);
    expect(await new Response(process.stdout).text()).toBe("Actions run 987: fetched\n");
    expect(requests).toEqual([{
      method: "POST",
      path: "/api/agent/pr/owner/repo/17/runs/987/cache",
      trusted: "1",
    }]);
  } finally {
    server.stop(true);
  }
});

test("--jobs --run forwards the exact run filter", async () => {
  const requests: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      requests.push(`${request.method} ${url.pathname}${url.search}`);
      if (url.pathname.endsWith("/actions-lease")) return Response.json({ ok: true });
      return new Response("selected run\n");
    },
  });
  try {
    const process = Bun.spawn([
      join(import.meta.dir, "pr-cockpit"),
      "owner/repo#17",
      "--jobs",
      "--run",
      "987",
    ], {
      env: { ...Bun.env, COCKPIT_PORT: String(server.port) },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [output, error, exitCode] = await Promise.all([
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
      process.exited,
    ]);
    expect(exitCode).toBe(0);
    expect(error).toBe("");
    expect(output).toBe("selected run\n");
    expect(requests).toEqual([
      "POST /api/agent/pr/owner/repo/17/actions-lease",
      "GET /api/agent/pr/owner/repo/17/jobs?runId=987",
    ]);
  } finally {
    server.stop(true);
  }
});

test("listen --run returns immediately when the cached latest attempt is complete", async () => {
  let statusReads = 0;
  const requests: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      requests.push(`${request.method} ${url.pathname}${url.search}`);
      if (url.searchParams.get("format") === "json") {
        statusReads++;
        return Response.json({ selectedRun: { id: 987, attempt: 2, status: "completed", reconciled: true }, jobs: [] });
      }
      return new Response("completed run\n");
    },
  });
  try {
    const process = Bun.spawn([
      join(import.meta.dir, "pr-cockpit"),
      "listen",
      "owner/repo#17",
      "--run",
      "987",
    ], {
      env: { ...Bun.env, COCKPIT_PORT: String(server.port), COCKPIT_LISTEN_INTERVAL: "0.01" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [output, error, exitCode] = await Promise.all([
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
      process.exited,
    ]);
    expect(exitCode).toBe(0);
    expect(error).toBe("");
    expect(output).toBe("completed run\n");
    expect(statusReads).toBe(1);
    expect(requests.filter((request) => request.includes("/runs/987/cache"))).toHaveLength(1);
  } finally {
    server.stop(true);
  }
});

test("listen --run ignores unrelated changes and follows the latest retry until completion", async () => {
  let statusReads = 0;
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.searchParams.get("format") === "json") {
        statusReads++;
        if (statusReads < 3) {
          return Response.json({
            selectedRun: { id: 987, attempt: 1, status: "in_progress" },
            jobs: [{ id: statusReads, status: "completed" }],
          });
        }
        if (statusReads === 3) {
          return Response.json({
            selectedRun: { id: 987, attempt: 2, status: "in_progress" },
            jobs: [{ id: 3, status: "in_progress" }],
          });
        }
        return Response.json({
          selectedRun: { id: 987, attempt: 2, status: "completed", reconciled: true },
          jobs: [{ id: 3, status: "completed" }],
        });
      }
      return new Response("retry completed\n");
    },
  });
  try {
    const process = Bun.spawn([
      join(import.meta.dir, "pr-cockpit"),
      "listen",
      "owner/repo#17",
      "--run",
      "987",
    ], {
      env: { ...Bun.env, COCKPIT_PORT: String(server.port), COCKPIT_LISTEN_INTERVAL: "0.01" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [output, error, exitCode] = await Promise.all([
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
      process.exited,
    ]);
    expect(exitCode).toBe(0);
    expect(error).toBe("");
    expect(output).toBe("retry completed\n");
    expect(statusReads).toBe(4);
  } finally {
    server.stop(true);
  }
});


test("listen --run reconciles completion when no webhook arrives", async () => {
  let cacheRequests = 0;
  let cachedComplete = false;
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname.endsWith("/cache")) {
        cachedComplete = ++cacheRequests > 1;
        return new Response("cached\n");
      }
      if (url.searchParams.get("format") === "json") {
        return Response.json({
          selectedRun: { id: 987, attempt: 1, status: cachedComplete ? "completed" : "in_progress", reconciled: cachedComplete },
          jobs: [],
        });
      }
      return new Response(cachedComplete ? "completed without webhook\n" : "still running\n");
    },
  });
  const child = Bun.spawn([join(import.meta.dir, "pr-cockpit"), "listen", "owner/repo#17", "--run", "987"], {
    env: { ...Bun.env, COCKPIT_PORT: String(server.port), COCKPIT_LISTEN_INTERVAL: "0.01", COCKPIT_RUN_REFRESH_POLLS: "3" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const deadline = setTimeout(() => child.kill(), 3_000);
  try {
    const [output, error, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(exitCode).toBe(0);
    expect(error).toBe("");
    expect(output).toBe("completed without webhook\n");
  } finally {
    clearTimeout(deadline);
    child.kill();
    server.stop(true);
  }
});

test("listen --run drives one final reconciliation for a terminal unreconciled attempt", async () => {
  let cacheRequests = 0;
  let statusReads = 0;
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname.endsWith("/cache")) {
        cacheRequests++;
        return new Response("cached\n");
      }
      if (url.searchParams.get("format") === "json") {
        statusReads++;
        return Response.json({
          selectedRun: {
            id: 987,
            attempt: 2,
            status: "completed",
            reconciled: cacheRequests >= 2,
          },
          jobs: [],
        });
      }
      return new Response("reconciled run\n");
    },
  });
  try {
    const process = Bun.spawn([
      join(import.meta.dir, "pr-cockpit"),
      "listen",
      "owner/repo#17",
      "--run",
      "987",
    ], {
      env: { ...Bun.env, COCKPIT_PORT: String(server.port), COCKPIT_LISTEN_INTERVAL: "0.01" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [output, error, exitCode] = await Promise.all([
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
      process.exited,
    ]);
    expect(exitCode).toBe(0);
    expect(error).toBe("");
    expect(output).toBe("reconciled run\n");
    expect(cacheRequests).toBe(2);
    expect(statusReads).toBe(2);
  } finally {
    server.stop(true);
  }
});

test("listen --run exits nonzero when ownership is lost after the initial lookup", async () => {
  let statusReads = 0;
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.searchParams.get("format") === "json") {
        statusReads++;
        if (statusReads === 1) {
          return Response.json({
            selectedRun: { id: 987, attempt: 1, status: "in_progress", reconciled: false },
            jobs: [],
          });
        }
        return Response.json({ error: "Actions run does not belong to this PR branch" }, { status: 404 });
      }
      return new Response("cached\n");
    },
  });
  try {
    const process = Bun.spawn([
      join(import.meta.dir, "pr-cockpit"),
      "listen",
      "owner/repo#17",
      "--run",
      "987",
    ], {
      env: { ...Bun.env, COCKPIT_PORT: String(server.port), COCKPIT_LISTEN_INTERVAL: "0.01" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [, , exitCode] = await Promise.all([
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
      process.exited,
    ]);
    expect(exitCode).not.toBe(0);
    expect(statusReads).toBe(2);
  } finally {
    server.stop(true);
  }
});

test("--run is rejected outside --jobs, --logs, or listen", async () => {
  const process = Bun.spawn([
    join(import.meta.dir, "pr-cockpit"),
    "owner/repo#17",
    "--run",
    "987",
  ], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [, exitCode] = await Promise.all([
    new Response(process.stderr).text(),
    process.exited,
  ]);
  expect(exitCode).toBe(2);
});

test("update delegates to the running server and waits for the new revision", async () => {
  const root = mkdtempSync(join(tmpdir(), "pr-cockpit-update-"));
  const scripts = join(root, "scripts");
  const bin = join(root, "bin");
  const command = join(bin, "pr-cockpit");
  const requests: string[] = [];
  mkdirSync(scripts);
  mkdirSync(bin);
  writeFileSync(join(root, "app.ts"), "seed\n");
  for (const args of [
    ["init", "-q"],
    ["config", "user.email", "t@t.t"],
    ["config", "user.name", "t"],
    ["add", "app.ts"],
    ["commit", "-q", "-m", "seed"],
  ]) {
    expect(Bun.spawnSync(["git", "-C", root, ...args]).success).toBe(true);
  }
  const targetRev = Bun.spawnSync(["git", "-C", root, "rev-parse", "HEAD"]).stdout.toString().trim();
  let updateStarted = false;
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      requests.push(`${request.method} ${url.pathname}`);
      if (url.pathname === "/api/version") {
        return Response.json({ updateAvailable: !updateStarted, rev: updateStarted ? targetRev : "old-revision" });
      }
      if (url.pathname === "/api/update" && request.method === "POST") {
        updateStarted = true;
        return Response.json({ ok: true });
      }
      return new Response("not found", { status: 404 });
    },
  });
  copyFileSync(join(import.meta.dir, "pr-cockpit"), join(scripts, "pr-cockpit"));
  copyFileSync(join(import.meta.dir, "private-bun.sh"), join(scripts, "private-bun.sh"));
  copyFileSync(join(import.meta.dir, "install-linux-tools"), join(scripts, "install-linux-tools"));
  chmodSync(join(scripts, "pr-cockpit"), 0o755);
  symlinkSync(join(scripts, "pr-cockpit"), command);

  try {
    const update = Bun.spawn([command, "update"], {
      env: { ...Bun.env, COCKPIT_PORT: String(server.port) },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [output, error, exitCode] = await Promise.all([
      new Response(update.stdout).text(),
      new Response(update.stderr).text(),
      update.exited,
    ]);
    expect(exitCode).toBe(0);
    expect(error).toBe("");
    expect(output).toBe(`pr-cockpit: updated to ${targetRev.slice(0, 7)}\n`);
    expect(requests).toEqual(["GET /api/version", "POST /api/update", "GET /api/version"]);

    const invalid = Bun.spawn([command, "update", "unexpected"], {
      env: { ...Bun.env, COCKPIT_PORT: String(server.port) },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [invalidError, invalidExitCode] = await Promise.all([
      new Response(invalid.stderr).text(),
      invalid.exited,
    ]);
    expect(invalidExitCode).toBe(2);
    expect(invalidError).toContain("pr-cockpit update");
  } finally {
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
});

test("mutation commands enqueue every PR operation under the system Bash and wait for completion", async () => {
  const root = mkdtempSync(join(tmpdir(), "pr-cockpit-mutations-"));
  const bodyPath = join(root, "body.txt");
  const body = "first paragraph\n\nsecond paragraph\n";
  writeFileSync(bodyPath, body);
  const received: unknown[] = [];
  let nextId = 1;
  let pinned = false;
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/healthz") return Response.json({ replica: { host: "build-server" } });
      if (request.method === "GET" && url.pathname === "/api/agent/pr/owner/repo/17") {
        return Response.json({ pinned });
      }
      if (request.method === "GET" && url.pathname === "/api/inbox") {
        expect(request.headers.get("x-pr-cockpit-cli")).toBe("1");
        return Response.json({ prs: [{ rank: null }, { rank: 0 }, { rank: 4.5 }] });
      }
      if (request.method === "POST" && url.pathname === "/api/inbox/reorder") {
        expect(request.headers.get("x-pr-cockpit-cli")).toBe("1");
        const payload = await request.json();
        received.push(payload);
        pinned = payload.position !== null;
        return Response.json({ ok: true });
      }
      if (request.method === "POST" && url.pathname.endsWith("/mutations")) {
        expect(request.headers.get("x-pr-cockpit-cli")).toBe("1");
        received.push(await request.json());
        return Response.json({ id: nextId++ }, { status: 201 });
      }
      if (request.method === "GET" && url.pathname === "/api/mutations") {
        expect(url.searchParams.get("repo")).toBe("owner/repo");
        expect(url.searchParams.get("number")).toBe("17");
        return Response.json({ mutations: [] });
      }
      return new Response("not found", { status: 404 });
    },
  });
  const cases: Array<{ args: string[]; payload?: { kind: string; [key: string]: unknown }; reorder?: { repo: string; number: number; position: number | null } }> = [
    { args: ["comment", "owner/repo#17", "--body-file", bodyPath], payload: { kind: "comment", body } },
    { args: ["reply", "owner/repo#17", "0123456789", "--body-file", bodyPath], payload: { kind: "reply-to-thread", threadHandle: "0123456789", body } },
    { args: ["unresolve", "owner/repo#17", "0123456789"], payload: { kind: "resolve-thread", threadHandle: "0123456789", resolved: false } },
    { args: ["review", "owner/repo#17", "approve"], payload: { kind: "review-verdict", event: "APPROVE", body: "" } },
    { args: ["review", "owner/repo#17", "request-changes", "--body-file", bodyPath], payload: { kind: "review-verdict", event: "REQUEST_CHANGES", body } },
    { args: ["merge", "owner/repo#17", "--method", "rebase", "--force"], payload: { kind: "merge", force: true, method: "rebase" } },
    { args: ["update-branch", "owner/repo#17"], payload: { kind: "update-branch" } },
    { args: ["ready-for-review", "owner/repo#17"], payload: { kind: "ready-for-review" } },
    { args: ["convert-to-draft", "owner/repo#17"], payload: { kind: "convert-to-draft" } },
    { args: ["close", "owner/repo#17"], payload: { kind: "close" } },
    { args: ["reopen", "owner/repo#17"], payload: { kind: "reopen" } },
    { args: ["pin", "owner/repo#17", "--use-as-proxy", "build-server"], reorder: { repo: "owner/repo", number: 17, position: 5.5 } },
    { args: ["pin", "owner/repo#17"] },
    { args: ["unpin", "owner/repo#17"], reorder: { repo: "owner/repo", number: 17, position: null } },
    { args: ["unpin", "owner/repo#17"], reorder: { repo: "owner/repo", number: 17, position: null } },
    { args: ["edit-body", "owner/repo#17", "--body-file", bodyPath], payload: { kind: "edit-body", body } },
    { args: ["edit-title", "owner/repo#17", "fix(ui): preserve width"], payload: { kind: "edit-title", title: "fix(ui): preserve width" } },
    { args: ["edit-base", "owner/repo#17", "feature/lower"], payload: { kind: "edit-base", base: "feature/lower" } },
    { args: ["auto-merge", "owner/repo#17", "enable", "--method", "squash"], payload: { kind: "github-auto-merge", enable: true, method: "squash" } },
    { args: ["auto-merge", "owner/repo#17", "disable"], payload: { kind: "github-auto-merge", enable: false } },
    { args: ["cockpit-auto-merge", "owner/repo#17", "enable"], payload: { kind: "auto-merge", enable: true } },
    {
      args: ["inline-comment", "owner/repo#17", "--path", "src/a.ts", "--line", "9", "--side", "right", "--start-line", "7", "--start-side", "right", "--body-file", bodyPath],
      payload: { kind: "inline-comment", path: "src/a.ts", line: 9, side: "RIGHT", body, startLine: 7, startSide: "RIGHT" },
    },
    { args: ["assign", "owner/repo#17", "theo", "bot-user"], payload: { kind: "assign", logins: ["theo", "bot-user"] } },
    { args: ["unassign", "owner/repo#17", "theo"], payload: { kind: "unassign", logins: ["theo"] } },
    { args: ["request-reviewers", "owner/repo#17", "reviewer"], payload: { kind: "request-reviewers", logins: ["reviewer"] } },
    { args: ["unrequest-reviewers", "owner/repo#17", "reviewer"], payload: { kind: "unrequest-reviewers", logins: ["reviewer"] } },
  ];

  try {
    for (const scenario of cases) {
      const process = Bun.spawn(["/bin/bash", join(import.meta.dir, "pr-cockpit"), ...scenario.args], {
        env: { ...Bun.env, COCKPIT_PORT: String(server.port) },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [output, error, exitCode] = await Promise.all([
        new Response(process.stdout).text(),
        new Response(process.stderr).text(),
        process.exited,
      ]);
      expect(exitCode).toBe(0);
      expect(error).toBe("");
      expect(JSON.parse(output)).toEqual(scenario.payload ? { ok: true, id: nextId - 1, kind: scenario.payload.kind } : { ok: true });
    }
    expect(received).toEqual(cases.flatMap((scenario) => scenario.payload ? [{ payload: scenario.payload }] : scenario.reorder ? [scenario.reorder] : []));
  } finally {
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
});

test("every request names its subcommand and run for usage statistics", async () => {
  const root = mkdtempSync(join(tmpdir(), "pr-cockpit-cli-usage-"));
  const bodyPath = join(root, "body.txt");
  writeFileSync(bodyPath, "looks good\n");
  const seen: Array<{ method: string; path: string; command: string | null; session: string | null }> = [];
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      seen.push({
        method: request.method,
        path: url.pathname,
        command: request.headers.get("x-pr-cockpit-command"),
        session: request.headers.get("x-pr-cockpit-session"),
      });
      if (url.pathname === "/healthz") return Response.json({ root: "/srv/pr-cockpit", supervisor: "systemd-system", pid: 421 });
      if (url.pathname === "/api/agent/pr/owner/repo/17/diff") return new Response("diff --git a/a b/a\n");
      if (request.method === "POST" && url.pathname === "/api/agent/pr/owner/repo/17/mutations") return Response.json({ id: 1 }, { status: 201 });
      if (url.pathname === "/api/mutations") return Response.json({ mutations: [] });
      return new Response("not found", { status: 404 });
    },
  });
  const run = async (...args: string[]) => {
    const child = Bun.spawn(["/bin/bash", join(import.meta.dir, "pr-cockpit"), ...args], {
      env: { ...Bun.env, COCKPIT_PORT: String(server.port) },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect(error).toBe("");
    expect(exitCode).toBe(0);
    return seen.splice(0);
  };
  try {
    const status = await run("status");
    const diff = await run("owner/repo#17", "--diff");
    const comment = await run("comment", "owner/repo#17", "--body-file", bodyPath);
    const session = expect.stringMatching(/^[0-9a-f]{16}$/);
    expect(status).toEqual([{ method: "GET", path: "/healthz", command: "status", session }]);
    expect(diff).toEqual([{ method: "GET", path: "/api/agent/pr/owner/repo/17/diff", command: "diff", session }]);
    expect(comment).toEqual([
      { method: "POST", path: "/api/agent/pr/owner/repo/17/mutations", command: "comment", session },
      { method: "GET", path: "/api/mutations", command: "comment", session },
    ]);
    expect(comment[0]!.session).toBe(comment[1]!.session);
    expect(new Set([status[0]!.session, diff[0]!.session, comment[0]!.session]).size).toBe(3);
  } finally {
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
});

test("mutation commands report queued GitHub failures", async () => {
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (request.method === "POST") return Response.json({ id: 91 }, { status: 201 });
      if (url.pathname === "/api/mutations") {
        return Response.json({ mutations: [{ id: 91, state: "failed", error: "branch protection rejected merge" }] });
      }
      return new Response("not found", { status: 404 });
    },
  });
  const process = Bun.spawn([join(import.meta.dir, "pr-cockpit"), "merge", "owner/repo#17"], {
    env: { ...Bun.env, COCKPIT_PORT: String(server.port) },
    stdout: "pipe",
    stderr: "pipe",
  });

  try {
    const [output, error, exitCode] = await Promise.all([
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
      process.exited,
    ]);
    expect(exitCode).toBe(1);
    expect(output).toBe("");
    expect(error).toBe("pr-cockpit: branch protection rejected merge\n");
  } finally {
    server.stop(true);
  }
});

test("mutation commands report accepted writes whose cache refresh failed", async () => {
  const root = mkdtempSync(join(tmpdir(), "pr-cockpit-refresh-failure-"));
  const bodyPath = join(root, "body.txt");
  writeFileSync(bodyPath, "accepted body\n");
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (request.method === "POST") return Response.json({ id: 92 }, { status: 201 });
      if (url.pathname === "/api/mutations") {
        return Response.json({ mutations: [{ id: 92, state: "pending", error: "GitHub accepted edit-body, but cache refresh failed" }] });
      }
      return new Response("not found", { status: 404 });
    },
  });
  const child = Bun.spawn([join(import.meta.dir, "pr-cockpit"), "edit-body", "owner/repo#17", "--body-file", bodyPath], {
    env: { ...Bun.env, COCKPIT_PORT: String(server.port) },
    stdout: "pipe",
    stderr: "pipe",
  });

  try {
    const [output, error, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(exitCode).toBe(1);
    expect(output).toBe("");
    expect(error).toBe("pr-cockpit: GitHub accepted edit-body, but cache refresh failed\n");
  } finally {
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
});

test("--use-as-proxy reads through an existing local replica", async () => {
  const home = mkdtempSync(join(tmpdir(), "pr-cockpit-proxy-cli-"));
  const dataDir = join(home, "data");
  mkdirSync(dataDir);
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname === "/healthz") {
        return Response.json({ root: "/local/pr-cockpit", replica: { host: "build-server", connected: true } });
      }
      return new Response("proxied\n");
    },
  });

  try {
    const child = Bun.spawn(
      [join(import.meta.dir, "pr-cockpit"), "--use-as-proxy", "ssh://build-server", "owner/repo#1"],
      {
        env: {
          ...Bun.env,
          HOME: home,
          COCKPIT_DATA_DIR: dataDir,
          COCKPIT_PORT: String(server.port),
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [output, error, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(exitCode).toBe(0);
    expect(error).toBe("");
    expect(output).toBe("proxied\n");
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
});

test("a running server's persisted replica source overrides the install seed", async () => {
  const home = mkdtempSync(join(tmpdir(), "pr-cockpit-replica-setting-"));
  const configDir = join(home, ".config", "pr-cockpit");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "config"), "COCKPIT_PROXY=build-server\n");
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname === "/healthz") {
        return Response.json({ root: "/local/pr-cockpit", replica: { host: "other-agent", connected: true } });
      }
      return new Response("persisted replica\n");
    },
  });

  try {
    const child = Bun.spawn([join(import.meta.dir, "pr-cockpit"), "owner/repo#1"], {
      env: { ...Bun.env, HOME: home, COCKPIT_PORT: String(server.port) },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [output, error, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(exitCode).toBe(0);
    expect(error).toBe("");
    expect(output).toBe("persisted replica\n");
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
});

test("an installed CLI symlink starts the repository launcher with a configured proxy under system Bash", async () => {
  const home = mkdtempSync(join(tmpdir(), "pr-cockpit-symlink-launcher-"));
  const root = join(home, "app");
  const scripts = join(root, "scripts");
  const bin = join(home, "bin");
  const dataDir = join(home, "data");
  const ready = join(home, "ready");
  mkdirSync(scripts, { recursive: true });
  mkdirSync(bin);
  copyFileSync(join(import.meta.dir, "pr-cockpit"), join(scripts, "pr-cockpit"));
  copyFileSync(join(import.meta.dir, "private-bun.sh"), join(scripts, "private-bun.sh"));
  copyFileSync(join(import.meta.dir, "install-linux-tools"), join(scripts, "install-linux-tools"));
  writeFileSync(join(scripts, "cockpit"), `#!/usr/bin/env bash\ntouch ${JSON.stringify(ready)}\n`);
  writeFileSync(join(bin, "curl"), `#!/usr/bin/env bash
if [[ "$*" == *"/healthz"* ]]; then
  [[ -f ${JSON.stringify(ready)} ]] || exit 22
  printf '{"replica":{"host":"build-server"}}'
else
  printf 'proxied\\n'
fi
`);
  chmodSync(join(scripts, "pr-cockpit"), 0o755);
  chmodSync(join(scripts, "cockpit"), 0o755);
  chmodSync(join(bin, "curl"), 0o755);
  symlinkSync(join(scripts, "pr-cockpit"), join(bin, "pr-cockpit"));

  try {
    const child = Bun.spawn(["/bin/bash", join(bin, "pr-cockpit"), "owner/repo#1"], {
      env: {
        ...Bun.env,
        HOME: home,
        PATH: `${bin}:${Bun.env.PATH}`,
        COCKPIT_DATA_DIR: dataDir,
        COCKPIT_PROXY: "build-server",
        COCKPIT_PORT: "4895",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [output, error, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(exitCode).toBe(0);
    expect(error).toBe("");
    expect(output).toBe("proxied\n");
    expect(readFileSync(ready, "utf8")).toBe("");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("proxy backend starts a local replica server", async () => {
  const home = mkdtempSync(join(tmpdir(), "pr-cockpit-proxy-launcher-"));
  const bin = join(home, "bin");
  const dataDir = join(home, "data");
  const argsFile = join(home, "replica-env");
  mkdirSync(bin);
  const bun = join(bin, "bun");
  writeFileSync(bun, '#!/usr/bin/env bash\nprintf \"%s\\n\" \"$COCKPIT_REPLICA_SSH_HOST\" \"$COCKPIT_PROXY_PORT\" \"$COCKPIT_PORT\" > \"$PROXY_ARGS\"\n');
  chmodSync(bun, 0o755);

  try {
    const child = Bun.spawn(
      [join(import.meta.dir, "cockpit"), "--server-only", "--use-as-proxy", "ssh://root@dev-vm"],
      {
        env: {
          ...Bun.env,
          HOME: home,
          XDG_DATA_HOME: join(home, ".local/share"),
          PATH: `${bin}:${Bun.env.PATH}`,
          COCKPIT_DATA_DIR: dataDir,
          COCKPIT_PORT: "4891",
          COCKPIT_PROXY_PORT: "4820",
          PROXY_ARGS: argsFile,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(await child.exited).toBe(0);
    expect(readFileSync(argsFile, "utf8").trim().split("\n")).toEqual([
      "root@dev-vm",
      "4820",
      "4891",
    ]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

async function runCli(args: string[], port: number, env: Record<string, string> = {}) {
  const child = Bun.spawn([join(import.meta.dir, "pr-cockpit"), ...args], {
    env: { ...Bun.env, COCKPIT_PORT: String(port), COCKPIT_LISTEN_INTERVAL: "0.01", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [output, error, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { output, error, exitCode };
}

test("cached Actions reads continue with the server's reason when GitHub refuses the lease refresh", async () => {
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname.endsWith("actions-lease")) {
        return Response.json({ error: "GitHub core quota exhausted until 2026-10-01T15:59:37Z", kind: "quota" }, { status: 403 });
      }
      return new Response("cached jobs\n");
    },
  });
  try {
    const result = await runCli(["owner/repo#17", "--jobs"], server.port!);
    expect(result.exitCode).toBe(0);
    expect(result.output).toBe("cached jobs\n");
    expect(result.error).toContain("HTTP 403");
    expect(result.error).toContain("GitHub core quota exhausted until 2026-10-01T15:59:37Z");
  } finally {
    server.stop(true);
  }
});

test("listen --run waits through GitHub failures and delivers a finished run whose reconciliation GitHub refused", async () => {
  let statusReads = 0;
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname.endsWith("/cache")) return Response.json({ error: "GitHub returned 502", cachedDataUsable: true }, { status: 502 });
      if (url.searchParams.get("format") === "json") {
        statusReads++;
        const completed = statusReads > 32;
        return Response.json({ selectedRun: { id: 987, attempt: 1, status: completed ? "completed" : "in_progress", reconciled: false }, jobs: [] });
      }
      return new Response("finished run\n");
    },
  });
  try {
    const result = await runCli(["listen", "owner/repo#17", "--run", "987"], server.port!, { COCKPIT_RUN_REFRESH_POLLS: "30" });
    expect(result.exitCode).toBe(0);
    expect(result.output).toBe("finished run\n");
    expect(result.error).toContain("GitHub returned 502");
    expect(statusReads).toBe(33);
  } finally {
    server.stop(true);
  }
});

test("listen --ci-only reads missing completed attempts once and waits for a verified verdict", async () => {
  const requests: string[] = [];
  let reads = 0;
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/api/agent/repo/owner/repo/runs") {
        requests.push(`${request.method} ${url.searchParams.get("runId")} at ${reads}`);
        return Response.json({ jobs: [] });
      }
      if (url.searchParams.get("format") !== "json") return new Response("settled\n");
      reads++;
      const done = requests.length === 3 && reads >= 6;
      const terminal = { attempt: 1, status: "completed", conclusion: "skipped", holds: "PENDING" };
      return Response.json({
        state: "OPEN", snapshot: { freshness: reads === 1 ? "outdated" : "recent" },
        ci: {
          state: done ? "SUCCESS" : "PENDING", complete: done, running: reads === 2 ? 1 : 0, skipped: 2,
          workflowRuns: done ? [] : [
            { ...terminal, id: 21, attempt: reads >= 5 ? 2 : 1 }, { ...terminal, id: 22 }, { ...terminal, id: 23, status: "queued" },
          ],
        },
      });
    },
  });
  try {
    const result = await runCli(["listen", "--ci-only", "--timeout", "3", "owner/repo#1"], server.port!);
    expect(requests).toEqual(["GET 21 at 3", "GET 22 at 3", "GET 21 at 5"]);
    expect(result.exitCode).toBe(0);
    expect(result.output).toBe("settled\n");
    expect(reads).toBeGreaterThanOrEqual(6);
  } finally {
    server.stop(true);
  }
});

test("listen --ci-only sleeps through pending progress and wakes once CI settles", async () => {
  let reads = 0;
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      if (new URL(request.url).searchParams.get("format") === "json") {
        reads++;
        return Response.json({ approvedForSafeMerge: false, ci: { state: reads < 4 ? "PENDING" : "SUCCESS", passed: reads, running: 4 - reads } });
      }
      return new Response("ci settled\n");
    },
  });
  try {
    const result = await runCli(["listen", "--ci-only", "owner/repo#1"], server.port!);
    expect(result.exitCode).toBe(0);
    expect(result.output).toBe("ci settled\n");
    expect(reads).toBeGreaterThanOrEqual(4);
  } finally {
    server.stop(true);
  }
});

test("listen --ci-only waits past a failure already present while checks run, then wakes on the next failure", async () => {
  let reads = 0;
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      if (new URL(request.url).searchParams.get("format") === "json") {
        reads++;
        return Response.json({ ci: { state: "PENDING", failed: reads < 5 ? 1 : 2, passed: reads, running: 3 } });
      }
      return new Response("second failure\n");
    },
  });
  try {
    const result = await runCli(["listen", "--ci-only", "owner/repo#1"], server.port!);
    expect(result).toEqual({ output: "second failure\n", error: "", exitCode: 0 });
    expect(reads).toBe(5);
  } finally {
    server.stop(true);
  }
});

test("listen gives up after --timeout with exit status 124", async () => {
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      if (request.method === "POST") return Response.json({});
      return Response.json({ ci: { state: "PENDING", failed: 0, running: 3 } });
    },
  });
  try {
    for (const args of [["listen", "--ci-only", "--timeout", "1", "owner/repo#1"], ["listen", "owner/repo", "--run", "987", "--timeout", "1"]]) {
      const result = await runCli(args, server.port!);
      expect(result.exitCode).toBe(124);
      expect(result.output).toBe("");
      expect(result.error).toContain("listen timed out after 1s");
    }
  } finally {
    server.stop(true);
  }
});

test("listen --next-change waits past acknowledged blockers for the next change", async () => {
  let reads = 0;
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      if (new URL(request.url).searchParams.get("format") === "json") {
        reads++;
        return Response.json({ title: reads < 4 ? "before" : "after", openComments: [{ path: "src/a.ts", comments: [] }] });
      }
      return new Response("changed\n");
    },
  });
  try {
    const result = await runCli(["listen", "--next-change", "owner/repo#1"], server.port!);
    expect(result.exitCode).toBe(0);
    expect(result.output).toBe("changed\n");
    expect(reads).toBeGreaterThanOrEqual(4);
  } finally {
    server.stop(true);
  }
});

test("runs outside any PR are cached, followed, and read by repository and run ID", async () => {
  const requests: string[] = [];
  let statusReads = 0;
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/api/events") return new Response(null, { status: 404 });
      requests.push(`${request.method} ${url.pathname}${url.search}`);
      if (url.searchParams.get("format") === "json") {
        statusReads++;
        return Response.json({ selectedRun: { id: 987, attempt: 1, status: statusReads > 1 ? "completed" : "queued", reconciled: statusReads > 1 }, jobs: [] });
      }
      return new Response("ok\n");
    },
  });
  try {
    for (const args of [
      ["cache-run", "owner/repo", "987"],
      ["listen", "owner/repo", "--run", "987"],
      ["runs", "owner/repo", "--run", "987", "--logs", "lint"],
    ]) {
      expect(await runCli(args, server.port!, { COCKPIT_RUN_REFRESH_POLLS: "30" })).toEqual({ output: "ok\n", error: "", exitCode: 0 });
    }
    expect(requests).toEqual([
      "POST /api/agent/repo/owner/repo/runs/987/cache",
      "POST /api/agent/repo/owner/repo/runs/987/cache",
      "GET /api/agent/repo/owner/repo/runs?runId=987&format=json",
      "GET /api/agent/repo/owner/repo/runs?runId=987&format=json",
      "GET /api/agent/repo/owner/repo/runs?runId=987",
      "GET /api/agent/repo/owner/repo/logs?runId=987&check=lint",
    ]);
  } finally {
    server.stop(true);
  }
});

test("listeners read once per event or reconnect and stay silent while nothing changes", async () => {
  for (const [args, scope] of [
    [["owner/repo#1", "--next-change"], "owner/repo#1"],
    [["owner/repo", "--run", "987"], "owner/repo@987"],
  ] as const) {
    for (const missedWhileDisconnected of [false, true]) {
      let changed = false;
      let reads = 0;
      const subscribed = Promise.withResolvers<{ send(message: string): unknown; close(): void }>();
      const server = Bun.serve<{ scope: string | null }>({
        port: 0,
        fetch(request, bunServer) {
          const url = new URL(request.url);
          if (url.pathname === "/api/events") {
            bunServer.upgrade(request, { data: { scope: url.searchParams.get("scope") } });
            return;
          }
          if (url.searchParams.get("format") !== "json") return new Response("changed\n");
          reads++;
          return Response.json({
            state: "OPEN", title: String(changed), snapshot: { freshness: "recent" },
            selectedRun: { id: 987, attempt: 1, status: changed ? "completed" : "in_progress", reconciled: changed },
          });
        },
        websocket: {
          open(socket) {
            expect(socket.data.scope).toBe(scope);
            socket.send(JSON.stringify({ type: "subscribed" }));
            subscribed.resolve(socket);
          },
          message() {},
        },
      });
      try {
        // An empty interval keeps the defaults: five minutes between unprompted reads.
        const result = runCli(["listen", ...args], server.port!, { COCKPIT_LISTEN_INTERVAL: "" });
        const socket = await subscribed.promise;
        await Bun.sleep(1_500);
        const settled = reads;
        expect(settled).toBeLessThanOrEqual(2);
        await Bun.sleep(1_000);
        expect(reads).toBe(settled);
        changed = true;
        if (missedWhileDisconnected) socket.close();
        else socket.send(JSON.stringify({ type: "change", scope }));
        expect(await result).toEqual({ output: "changed\n", error: "", exitCode: 0 });
        expect(reads).toBe(settled + 1);
      } finally {
        server.stop(true);
      }
    }
  }
}, 60_000);

test("a running listener survives an in-place edit of its script", async () => {
  const root = mkdtempSync(join(tmpdir(), "pr-cockpit-edited-"));
  const script = join(root, "scripts/pr-cockpit");
  cpSync(import.meta.dir, join(root, "scripts"), { recursive: true });
  let edited = false;
  const read = Promise.withResolvers<void>();
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/api/events") return new Response(null, { status: 404 });
      if (url.searchParams.get("format") !== "json") return new Response("changed\n");
      read.resolve();
      return Response.json({ state: "OPEN", title: String(edited), snapshot: { freshness: "recent" } });
    },
  });
  try {
    const child = Bun.spawn([script, "listen", "owner/repo#1", "--next-change"], {
      env: { ...Bun.env, COCKPIT_PORT: String(server.port), COCKPIT_LISTEN_INTERVAL: "0.1" }, stdout: "pipe", stderr: "pipe",
    });
    await read.promise;
    writeFileSync(script, "((\n".repeat(50_000));
    edited = true;
    expect({ output: await new Response(child.stdout).text(), error: await new Response(child.stderr).text(), code: await child.exited })
      .toEqual({ output: "changed\n", error: "", code: 0 });
  } finally {
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
});
