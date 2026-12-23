// 1.1.2: cleanup must be safe to run on a busy machine (kernel lock, signal relay, project scope, budgets).
// Each "finding N" test reproduces a finding of the 1.1.2 review (cd-scan-safety-review) and failed before its fix.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import nodeCrypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { NO_MAINTENANCE, cli, mk, runtime, sim } from "./helpers.mjs";
import { cleanup, cleanupText } from "../runtime/lib/cleanup.mjs";
import { applyCleanup } from "../runtime/lib/apply.mjs";
import { BudgetError, walk } from "../runtime/lib/fsutil.mjs";
import { stateDir } from "../runtime/lib/conf.mjs";

const DAY = 86400000;
const LOCKF = "/usr/bin/lockf";
const future = () => Date.now() + 40 * DAY;
const darwin = process.platform === "darwin" && fs.existsSync(LOCKF) ? {} : { skip: "needs macOS lockf" };
const BUSY = /^clean-development: busy: .*scan\.lock\n$/;
const lockFile = (s) => path.join(stateDir(s.env), "scan.lock");

function setup() {
  const s = sim({ mounted: true });
  fs.appendFileSync(s.config, `DEV_EXTERNAL=${s.vol}/no-dev-root\n`);
  s.work = path.join(s.home, "dev", "work");
  fs.mkdirSync(s.work, { recursive: true });
  for (const root of [s.ext, s.int]) fs.mkdirSync(root, { recursive: true });
  return s;
}
// CLI runs see a clock 40 days ahead, so fixtures are old enough without touching mtimes. With TEST_SLOW_MS set, the
// first directory read of the run (always after the lock is taken) records the pid in TEST_MARKER and then blocks.
function futureCli(s) {
  const loader = mk(path.join(s.root, "clock.mjs"), `import fs from "node:fs";
Date.now = () => ${future()};
if (process.env.TEST_SLOW_MS && (!process.env.TEST_CHILD_ONLY || process.env.CLEAN_DEV_BACKGROUND)) {
  const readdir = fs.readdirSync; let first = true;
  fs.readdirSync = (...args) => {
    if (first) {
      first = false;
      if (process.env.TEST_MARKER) fs.appendFileSync(process.env.TEST_MARKER, process.pid + "\\n");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.TEST_SLOW_MS));
    }
    return readdir(...args);
  };
}\n`);
  s.env.NODE_OPTIONS = `--import=${pathToFileURL(loader).href}`;
  return s;
}
function folder(p) { mk(path.join(p, "nested", "file"), "12345"); return p; }
// One item that every run offers: a finished job of a known repository.
function finishedJob(s) {
  fs.mkdirSync(path.join(s.home, "dev", "source", "app"), { recursive: true });
  const job = folder(path.join(s.work, "jobs", "app", "done"));
  mk(path.join(job, ".done"));
  return job;
}
const paths = (result, kind) => result.items.filter((r) => !kind || r.kind === kind).map((r) => r.path);
function declare(project, config) {
  let index = 0;
  for (const key of ["buildDirs", "depDirs"]) {
    if (!config[key]) continue;
    config[key] = config[key].map((target) => {
      if (!path.isAbsolute(target)) return target;
      const name = `claim-${index++}`;
      fs.symlinkSync(target, path.join(project, name));
      return name;
    });
  }
  mk(path.join(project, ".clean-development.json"), JSON.stringify({ schemaVersion: 2, ...config }));
}
function git(s, dir, ...args) {
  const run = spawnSync("git", ["-C", dir, ...NO_MAINTENANCE, ...args], { encoding: "utf8", env: {
    ...s.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid" } });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
}
function repo(s, name, dir = "source") {
  const p = path.join(s.home, "dev", dir, name);
  fs.mkdirSync(p, { recursive: true });
  git(s, p, "init", "-q", "-b", "main");
  mk(path.join(p, "tracked"), "original");
  git(s, p, "add", "tracked");
  git(s, p, "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
  return p;
}
function worktree(s, repoDir, group, name) {
  const p = path.join(s.work, "worktrees", group, name);
  git(s, repoDir, "worktree", "add", "-q", "-b", `${group}-${name}`, p);
  return p;
}
function cliAsync(s, args, env = s.env) {
  const child = spawn(process.execPath, [path.join(runtime, "bin", "clean-development.mjs"), ...args], { cwd: s.root, env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", (d) => { stdout += d; });
  child.stderr.on("data", (d) => { stderr += d; });
  const done = new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr })));
  return { child, done };
}
async function waitFor(check, ms = 10000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const held = (s) => spawnSync(LOCKF, ["-k", "-s", "-t", "0", lockFile(s), "/usr/bin/true"]).status === 75;
// An outside holder of the kernel lock (its own process group, so the test can kill it whole). It waits for the lock,
// so a probe by held() that briefly takes it cannot make it give up.
async function holdLock(s) {
  const holder = spawn(LOCKF, ["-k", "-s", "-t", "10", lockFile(s), "/bin/sleep", "60"], { detached: true, stdio: "ignore" });
  let exit = null;
  holder.on("exit", (code, signal) => { exit = `${code} ${signal}`; });
  await waitFor(() => { if (exit !== null) throw new Error(`lock holder exited early: ${exit}`); return held(s); });
  return () => { try { process.kill(-holder.pid, "SIGKILL"); } catch { /* gone */ } };
}
function fakeTaskpolicy(s, body) {
  const tool = path.join(s.root, "taskpolicy"), log = path.join(s.root, "taskpolicy.log");
  fs.writeFileSync(tool, `#!/bin/sh\necho "$@" >> ${JSON.stringify(log)}\n${body}\n`, { mode: 0o755 });
  const env = { ...s.env, CLEAN_DEV_TASKPOLICY: tool };
  delete env.CLEAN_DEV_BACKGROUND;
  return { env, log };
}
// The 1.1.1 list id: sha256 over path, bytes, count and newest of each row; 1.1.2 keeps it.
const listId = (items) => createHash("sha256").update(items.map((r) => `${r.path}\t${r.bytes}\t${r.count}\t${r.newest}`).join("\n")).digest("hex").slice(0, 12);
// Wraps fs.readdirSync for one call; cleanup.mjs and report.mjs read through the same fs object.
function patchReaddir(hook, fn) {
  const original = fs.readdirSync;
  fs.readdirSync = (p, ...rest) => { hook(p); return original(p, ...rest); };
  try { return fn(); } finally { fs.readdirSync = original; }
}

test("quiet chat output with unknown owner survives preview and apply in either mode", () => {
  for (const mounted of [true, false]) {
    const s = sim({ mounted }), root = mounted ? s.ext : s.int;
    const output = folder(path.join(root, "builds", "x-abcdef012345"));
    const scratch = folder(path.join(root, "scratch", "c-abcdef012345"));
    const now = future(), listed = cleanup(s.env, { now });
    assert.ok(!paths(listed).includes(output));
    assert.ok(!paths(listed).includes(scratch));
    const applied = applyCleanup(s.env, { id: listed.id, now });
    assert.equal(applied.moved.length, 0);
    assert.ok(fs.existsSync(path.join(output, "nested", "file")));
    assert.ok(fs.existsSync(path.join(scratch, "nested", "file")));
  }
});

// Lock (findings 1 and 2)

test("finding 1: the lock is a kernel lock: an outside holder makes every heavy command exit 75 busy, its death frees it, file content is irrelevant", darwin, async () => {
  const s = futureCli(setup());
  finishedJob(s);
  // An empty lock file held by lockf: the pid-file lock read this as half-written and reclaimed it.
  const release = await holdLock(s);
  try {
    for (const args of [["cleanup"], ["cleanup", "--json"], ["cleanup", "--apply", "0123456789ab"], ["report"], ["report", "--json"]]) {
      const run = cli(s, args);
      assert.equal(run.status, 75, `${args.join(" ")}: ${run.stderr}`);
      assert.match(run.stderr, BUSY);
      assert.equal(run.stdout, "");
    }
    assert.equal(cli({ ...s, env: { ...s.env, DEVCACHE: s.ext } }, ["report", "--check"]).status, 0, "report --check takes no lock");
  } finally { release(); }
  await waitFor(() => !held(s));
  assert.equal(cli(s, ["cleanup"]).status, 0, "a killed holder leaves nothing to reclaim");
  // A pid-file style body naming a live process means nothing: only the kernel lock counts.
  fs.writeFileSync(lockFile(s), JSON.stringify({ pid: process.pid, since: "2026-11-27T00:00:00.000Z" }));
  const run = cli(s, ["cleanup"]);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^list: [0-9a-f]{12}$/m);
  assert.equal(fs.existsSync(path.join(runtime, "lib", "lock.mjs")), false, "the pid-file lock module is gone");
});

test("finding 1: concurrent runs: exactly one gets the lock, the rest exit 75 at once", darwin, async () => {
  const s = futureCli(setup());
  finishedJob(s);
  const env = { ...s.env, TEST_SLOW_MS: "1500" };
  const runs = await Promise.all(Array.from({ length: 6 }, () => cliAsync(s, ["cleanup"], env).done));
  const ok = runs.filter((r) => r.code === 0), busy = runs.filter((r) => r.code === 75);
  assert.equal(ok.length, 1, JSON.stringify(runs));
  assert.equal(busy.length, 5, JSON.stringify(runs));
  for (const r of busy) assert.match(r.stderr, BUSY);
  assert.match(ok[0].stdout, /^list: [0-9a-f]{12}$/m);
});

test("decision 2: without lockf the heavy commands refuse with 2 and never run unlocked; without taskpolicy they run under the lock alone", darwin, async () => {
  const s = futureCli(setup());
  finishedJob(s);
  for (const args of [["cleanup"], ["report"]]) {
    const run = cli({ ...s, env: { ...s.env, CLEAN_DEV_LOCKF: path.join(s.root, "absent-lockf") } }, args);
    assert.equal(run.status, 2, run.stderr);
    assert.match(run.stderr, /^clean-development: cannot take the scan lock \(.*absent-lockf.*\); refusing to run unlocked\n$/);
    assert.equal(run.stdout, "");
  }
  const { env } = fakeTaskpolicy(s, "exit 99");
  const missing = { ...env, CLEAN_DEV_TASKPOLICY: path.join(s.root, "absent-taskpolicy") };
  const run = cli({ ...s, env: missing }, ["cleanup"]);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^list: [0-9a-f]{12}$/m);
  const release = await holdLock(s);
  try { assert.equal(cli({ ...s, env: missing }, ["cleanup"]).status, 75); } finally { release(); }
});

test("cleanup and report re-exec once under taskpolicy -b; exit codes and output pass through; report --check is not wrapped", darwin, async () => {
  const s = futureCli(setup());
  finishedJob(s);
  const { env, log } = fakeTaskpolicy(s, 'shift\nexec "$@"');
  for (const args of [["cleanup"], ["report"]]) {
    fs.rmSync(log, { force: true });
    const run = cli({ ...s, env }, args);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, args[0] === "cleanup" ? /^list: [0-9a-f]{12}$/m : /^mode: /);
    const calls = fs.readFileSync(log, "utf8").trim().split("\n");
    assert.equal(calls.length, 1, "the child does not re-exec again");
    assert.match(calls[0], /^-b \S*node\S* \S*clean-development\.mjs /);
  }
  const release = await holdLock(s);
  try {
    const busy = cli({ ...s, env }, ["cleanup"]);
    assert.equal(busy.status, 75);
    assert.match(busy.stderr, BUSY);
  } finally { release(); }
  fs.rmSync(log, { force: true });
  assert.equal(cli({ ...s, env: { ...env, DEVCACHE: s.ext } }, ["report", "--check"]).status, 0);
  assert.equal(fs.existsSync(log), false);
  // A taskpolicy that fails passes its status through; the operation is not run again in the foreground.
  const failing = fakeTaskpolicy(s, "echo 'taskpolicy: cannot set' >&2\nexit 1");
  const run = cli({ ...s, env: failing.env }, ["cleanup"]);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /taskpolicy: cannot set/);
  assert.doesNotMatch(run.stdout, /list:/);
});

test("finding 2: the parent relays SIGINT, SIGTERM and SIGHUP to the child, exits 128+signo and never re-runs", darwin, async () => {
  for (const [signal, number] of [["SIGTERM", 15], ["SIGINT", 2], ["SIGHUP", 1]]) {
    const s = futureCli(setup());
    finishedJob(s);
    const marker = path.join(s.root, "started");
    const { env } = fakeTaskpolicy(s, 'shift\nexec "$@"');
    Object.assign(env, { TEST_SLOW_MS: "8000", TEST_CHILD_ONLY: "1", TEST_MARKER: marker });
    const run = cliAsync(s, ["cleanup"], env);
    await waitFor(() => fs.existsSync(marker));
    const child = Number(fs.readFileSync(marker, "utf8").trim());
    assert.notEqual(child, run.child.pid);
    run.child.kill(signal);
    const r = await run.done;
    assert.equal(r.signal, null, `${signal}: the parent exits, it is not killed`);
    assert.equal(r.code, 128 + number, `${signal}: ${r.stderr}`);
    assert.doesNotMatch(r.stdout, /list:/);
    assert.equal(fs.readFileSync(marker, "utf8").trim().split("\n").length, 1, "one run only");
    await waitFor(() => !alive(child));
    assert.equal(held(s), false, "the dead child's lock is gone");
  }
});

test("finding 2: a child killed by a signal makes the parent exit 128+signo; nothing runs again", darwin, async () => {
  const s = futureCli(setup());
  finishedJob(s);
  const marker = path.join(s.root, "started");
  const { env } = fakeTaskpolicy(s, 'shift\nexec "$@"');
  Object.assign(env, { TEST_SLOW_MS: "8000", TEST_CHILD_ONLY: "1", TEST_MARKER: marker });
  const run = cliAsync(s, ["cleanup"], env);
  await waitFor(() => fs.existsSync(marker));
  process.kill(Number(fs.readFileSync(marker, "utf8").trim()), "SIGTERM");
  const r = await run.done;
  assert.equal(r.code, 143, r.stderr);
  assert.equal(r.stdout, "", "no foreground re-run");
  assert.equal(fs.readFileSync(marker, "utf8").trim().split("\n").length, 1);
  assert.equal(cli(s, ["cleanup"]).status, 0, "the lock died with the child");
});

test("finding 12: a signal that reaches the parent right after it spawns taskpolicy is delivered; the operation does not complete", darwin, async () => {
  const s = futureCli(setup());
  finishedJob(s);
  // Parent only: signal itself right after spawn returns, then hold the event loop for 300 ms, so the signal lands
  // before any handler registered after the spawn could exist. performance.now: Date.now is frozen by futureCli.
  const loader = mk(path.join(s.root, "race.mjs"), `import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
if (!process.env.CLEAN_DEV_BACKGROUND) {
  const real = cp.spawn;
  cp.spawn = (...args) => { const child = real(...args); process.kill(process.pid, "SIGTERM"); const end = performance.now() + 300; while (performance.now() < end); return child; };
  syncBuiltinESMExports();
}\n`);
  const { env } = fakeTaskpolicy(s, 'shift\nexec "$@"');
  env.NODE_OPTIONS = `${s.env.NODE_OPTIONS} --import=${pathToFileURL(loader).href}`;
  Object.assign(env, { TEST_SLOW_MS: "1500", TEST_CHILD_ONLY: "1" });
  const r = await cliAsync(s, ["cleanup"], env).done;
  assert.equal(r.code, 143, `${r.code} ${r.signal}: ${r.stderr}`);
  assert.doesNotMatch(r.stdout, /list:/, "the operation completed after the signal");
  assert.equal(cli(s, ["cleanup"]).status, 0);
});

// Project scope (findings 3, 4, 10)

test("finding 3: a worktree belongs to a project only by git common dir, not by folder name", () => {
  const s = setup(), now = future();
  const a = repo(s, "alpha"), b = repo(s, "beta");
  const alphaTree = worktree(s, a, "alpha", "one");
  const alphaOther = worktree(s, a, "elsewhere", "two");
  // Beta's worktree filed under worktrees/alpha: the folder name used to select it for alpha.
  const misfiled = worktree(s, b, "alpha", "beta-in-alpha");
  const betaTree = worktree(s, b, "beta", "one");
  const alphaJob = folder(path.join(s.work, "jobs", "alpha", "done")); mk(path.join(alphaJob, ".done"));
  const betaJob = folder(path.join(s.work, "jobs", "beta", "done")); mk(path.join(betaJob, ".done"));
  const alphaBuild = folder(path.join(s.ext, "builds", "alpha"));
  const betaBuild = folder(path.join(s.ext, "builds", "beta-claimed"));
  declare(a, { buildDirs: [alphaBuild] });
  declare(b, { buildDirs: [betaBuild] });
  const stray = folder(path.join(s.ext, "builds", "stray"));
  const whole = cleanup(s.env, { now });
  for (const p of [alphaTree, misfiled, betaTree, betaJob]) assert.ok(paths(whole).includes(p), p);
  const scoped = cleanup(s.env, { project: a, now });
  assert.deepEqual(new Set(paths(scoped)), new Set([alphaTree, alphaOther, alphaJob, alphaBuild]));
  const other = cleanup(s.env, { project: b, now });
  assert.deepEqual(new Set(paths(other)), new Set([misfiled, betaTree, betaJob, betaBuild]));
});

test("finding 3: jobs/<name> is skipped when two repositories share the project's folder name", () => {
  const s = setup(), now = future();
  fs.appendFileSync(s.config, 'DEV_REPO_DIRS="source admin"\n');
  const app = repo(s, "app"), adminApp = repo(s, "app", "admin");
  const job = folder(path.join(s.work, "jobs", "app", "done")); mk(path.join(job, ".done"));
  assert.ok(!paths(cleanup(s.env, { now })).includes(job), "ambiguous job must not be listed without a scope");
  for (const project of [app, adminApp]) {
    const result = cleanup(s.env, { project, now });
    assert.deepEqual(paths(result), [], project);
    assert.ok(result.skipped.includes(`skipped: ${path.join(s.work, "jobs", "app")} (jobs of another repository named app)`), result.skipped.join("\n"));
  }
  // A unique name still gets its jobs.
  const solo = repo(s, "solo");
  const soloJob = folder(path.join(s.work, "jobs", "solo", "done")); mk(path.join(soloJob, ".done"));
  assert.deepEqual(paths(cleanup(s.env, { project: solo, now })), [soloJob]);
});

test("finding 4: in a scoped run every project's claims protect; only the selected project's claims are listed", () => {
  const s = setup(), now = future();
  const a = repo(s, "alpha"), b = repo(s, "beta"), c = repo(s, "gamma");
  const shared = folder(path.join(s.ext, "builds", "shared"));
  const disabled = folder(path.join(s.ext, "builds", "gamma-too"));
  const own = folder(path.join(s.ext, "builds", "alpha-only"));
  declare(a, { buildDirs: [shared, own, disabled] });
  declare(b, { buildDirs: [shared] });
  declare(c, { enabled: false, buildDirs: [disabled] });
  for (const project of [a, b]) {
    const result = cleanup(s.env, { project, now });
    assert.ok(!paths(result).includes(shared), `${project} lists a folder another project claims`);
    assert.ok(result.skipped.includes(`kept: ${shared} (claimed by another project)`), result.skipped.join("\n"));
  }
  assert.deepEqual(paths(cleanup(s.env, { project: a, now })), [own]);
});

test("finding 4: a claim made after the preview stops the apply (rescan), and nothing moves", () => {
  const s = setup(), now = future();
  const item = folder(path.join(s.ext, "builds", "item"));
  const a = repo(s, "alpha");
  declare(a, { buildDirs: [item] });
  const list = cleanup(s.env, { project: a, now });
  assert.deepEqual(paths(list), [item]);
  const b = repo(s, "beta");
  declare(b, { buildDirs: [item] });
  const result = applyCleanup(s.env, { id: list.id, project: a, now });
  assert.equal(result.status, 3);
  assert.match(result.error, /list changed or id does not match/);
  assert.ok(fs.existsSync(item));
});

// A checkout reached through a symlink (source/app -> elsewhere/app) is still a repository: it makes jobs/<name>
// ambiguous and its claims, enabled or not, protect.
function symlinkedApp(s) {
  fs.appendFileSync(s.config, 'DEV_REPO_DIRS="source admin"\n');
  const real = repo(s, "app", "elsewhere-src");
  fs.mkdirSync(path.join(s.home, "dev", "source"), { recursive: true });
  fs.symlinkSync(real, path.join(s.home, "dev", "source", "app"));
  const adminApp = repo(s, "app", "admin");
  return { real, linked: path.join(s.home, "dev", "source", "app"), adminApp };
}

test("finding 3: a symlinked checkout in a repository folder makes jobs/<name> ambiguous", () => {
  const s = setup(), now = future();
  const { real, adminApp } = symlinkedApp(s);
  const job = folder(path.join(s.work, "jobs", "app", "done")); mk(path.join(job, ".done"));
  for (const project of [real, adminApp]) {
    const result = cleanup(s.env, { project, now });
    assert.deepEqual(paths(result), [], project);
    assert.ok(result.skipped.includes(`skipped: ${path.join(s.work, "jobs", "app")} (jobs of another repository named app)`), result.skipped.join("\n"));
  }
});

test("finding 3: the same checkout reached through two links is one repository, not an ambiguity", () => {
  const s = setup(), now = future();
  fs.appendFileSync(s.config, 'DEV_REPO_DIRS="source admin"\n');
  const real = repo(s, "app", "elsewhere-src");
  for (const dir of ["source", "admin"]) { fs.mkdirSync(path.join(s.home, "dev", dir), { recursive: true }); fs.symlinkSync(real, path.join(s.home, "dev", dir, "app")); }
  const job = folder(path.join(s.work, "jobs", "app", "done")); mk(path.join(job, ".done"));
  assert.deepEqual(paths(cleanup(s.env, { project: real, now })), [job]);
});

test("finding 4: a symlinked checkout's claims protect in a scoped run, even with enabled:false", () => {
  const s = setup(), now = future();
  const { real, adminApp } = symlinkedApp(s);
  const shared = folder(path.join(s.ext, "builds", "shared"));
  declare(real, { enabled: false, buildDirs: [shared] });
  declare(adminApp, { buildDirs: [shared] });
  const list = cleanup(s.env, { project: adminApp, now });
  assert.ok(!paths(list).includes(shared), "listed a folder another repository claims");
  assert.ok(list.skipped.includes(`kept: ${shared} (claimed by another project)`), list.skipped.join("\n"));
  const applied = applyCleanup(s.env, { id: list.id, project: adminApp, now });
  assert.equal(applied.status, 0, JSON.stringify(applied));
  assert.ok(fs.existsSync(shared), "the shared build was moved");
});

test("finding 10: a FIFO at another worktree's .git is never read, with a zero or a normal budget", async () => {
  const s = setup(), now = future();
  const a = repo(s, "alpha"), b = repo(s, "beta");
  const alphaTree = worktree(s, a, "alpha", "one");
  const betaTree = worktree(s, b, "beta", "one");
  fs.rmSync(path.join(betaTree, ".git"));
  assert.equal(spawnSync("/usr/bin/mkfifo", [path.join(betaTree, ".git")]).status, 0);
  const script = `import { cleanup } from ${JSON.stringify(pathToFileURL(path.join(runtime, "lib", "cleanup.mjs")).href)};
const [budget] = process.argv.slice(1);
console.log(JSON.stringify(cleanup(JSON.parse(process.env.FIXTURE_ENV), { project: ${JSON.stringify(a)}, now: ${now}, budgetMs: Number(budget) })));`;
  for (const budget of ["0", "60000"]) {
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", script, budget], {
      env: { ...s.env, FIXTURE_ENV: JSON.stringify(s.env) }, encoding: "utf8", timeout: 10000 });
    assert.equal(run.error, undefined, `budget ${budget}: blocked on the FIFO`);
    assert.equal(run.status, 0, run.stderr);
    const result = JSON.parse(run.stdout);
    if (budget === "0") { assert.equal(result.incomplete, true); assert.equal(result.id, null); }
    else assert.deepEqual(paths(result), [alphaTree]);
  }
});

test("--project runs git only in its own worktrees", () => {
  const s = futureCli(setup());
  const a = repo(s, "alpha"), b = repo(s, "beta");
  const alphaTree = worktree(s, a, "alpha", "one");
  const betaTree = worktree(s, b, "beta", "one");
  const log = path.join(s.root, "git-args.log"), shim = path.join(s.root, "shim");
  fs.mkdirSync(shim);
  const real = spawnSync("/usr/bin/which", ["git"], { env: s.env, encoding: "utf8" }).stdout.trim();
  fs.writeFileSync(path.join(shim, "git"), `#!/bin/sh\necho "$@" >> ${JSON.stringify(log)}\nexec ${JSON.stringify(real)} "$@"\n`, { mode: 0o755 });
  const run = cli({ ...s, env: { ...s.env, PATH: `${shim}:${s.env.PATH}` } }, ["cleanup", "--project", a, "--json"]);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(paths(JSON.parse(run.stdout)), [alphaTree]);
  const calls = fs.readFileSync(log, "utf8");
  assert.ok(calls.includes(alphaTree));
  assert.ok(!calls.includes(betaTree), calls);
});

// Apply rescans (findings 4, 5, 6, 7, 11)

test("finding 5: a worktree whose HEAD advanced after the preview is not moved", () => {
  const s = setup(), now = future();
  const a = repo(s, "alpha");
  const tree = worktree(s, a, "alpha", "one");
  const list = cleanup(s.env, { project: a, now });
  assert.deepEqual(paths(list), [tree]);
  git(s, tree, "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "unmerged");
  const result = applyCleanup(s.env, { id: list.id, project: a, now });
  assert.equal(result.status, 3);
  assert.ok(fs.existsSync(tree));
  assert.match(git(s, a, "worktree", "list"), /alpha-one/);
});

test("finding 6: a name ignored after the preview, or a policy made invalid, stops the apply", () => {
  const s = setup(), now = future();
  const item = folder(path.join(s.ext, "builds", "item"));
  const a = repo(s, "alpha");
  declare(a, { buildDirs: [item] });
  let list = cleanup(s.env, { project: a, now });
  assert.deepEqual(paths(list), [item]);
  const original = fs.readFileSync(s.config, "utf8");
  fs.appendFileSync(s.config, 'DEV_IGNORE="item"\n');
  assert.equal(applyCleanup(s.env, { id: list.id, project: a, now }).status, 3);
  assert.ok(fs.existsSync(item));
  fs.writeFileSync(s.config, original + "UNKNOWN_KEY=1\n");
  assert.throws(() => applyCleanup(s.env, { id: list.id, project: a, now }), /invalid storage policy/);
  assert.ok(fs.existsSync(item));
  fs.writeFileSync(s.config, original);
  list = cleanup(s.env, { project: a, now });
  assert.equal(applyCleanup(s.env, { id: list.id, project: a, now }).status, 0);
});

test("finding 7: there are no saved lists: a preview writes none and a crafted one is not honoured", () => {
  const s = setup(), now = future();
  finishedJob(s);
  // Inside a cache root, but no project declares it, so it is no candidate.
  const fresh = folder(path.join(s.ext, "builds", "fresh"));
  cleanup(s.env, { now });
  assert.deepEqual(fs.readdirSync(stateDir(s.env)).filter((n) => n !== "scan.lock"), [], "the preview writes nothing to the state folder");
  const { bytes, count, newest } = walk(fresh);
  const items = [{ path: fresh, kind: "c", reason: "crafted", bytes, count, newest }];
  const id = listId(items);
  mk(path.join(stateDir(s.env), "cleanup-lists", `${id}.json`), JSON.stringify({ version: 1, id, created: now, items }));
  const result = applyCleanup(s.env, { id, now });
  assert.equal(result.status, 3);
  assert.ok(fs.existsSync(fresh));
});

test("finding 11: a list id from a 1.1.1 preview still applies after upgrade (same id, rescan)", () => {
  const s = setup(), now = future();
  const item = folder(path.join(s.ext, "builds", "item"));
  const a = repo(s, "alpha");
  declare(a, { buildDirs: [item] });
  const preview = cleanup(s.env, { project: a, now });
  // What 1.1.1 printed for this selection; no file of any kind records it.
  const id = listId(preview.items.map(({ path: p, bytes, count, newest }) => ({ path: p, bytes, count, newest })));
  assert.equal(preview.id, id);
  const result = applyCleanup(s.env, { id, project: a, now });
  assert.equal(result.status, 0, JSON.stringify(result));
  assert.deepEqual(fs.readdirSync(item), [], "an empty folder keeps the project's link working");
  const contract = fs.readFileSync(path.join(runtime, "..", "CONTRACT.md"), "utf8");
  assert.match(contract, /^\| 3 \| Cleanup apply refused .*rescan.*no moves/m);
  assert.doesNotMatch(contract, /cleanup-lists|saved list/);
});

test("finding 11: a scoped 1.1.1 preview is refused after the upgrade, and the docs say to re-run it", () => {
  const s = setup(), now = future();
  const a = repo(s, "alpha");
  const own = folder(path.join(s.ext, "builds", "alpha-only"));
  declare(a, { buildDirs: [own] });
  const unrelated = folder(path.join(s.ext, "builds", "unrelated"));
  // 1.1.1 with --project also listed every unknown-owner build.
  const old111 = listId([own, unrelated].sort().map((p) => ({ path: p, ...walk(p) })));
  const result = applyCleanup(s.env, { id: old111, project: a, now });
  assert.equal(result.status, 3);
  assert.ok(fs.existsSync(own) && fs.existsSync(unrelated));
  const contract = fs.readFileSync(path.join(runtime, "..", "CONTRACT.md"), "utf8");
  assert.match(contract, /Run a new preview after upgrading\./);
  const changelog = fs.readFileSync(path.join(runtime, "..", "CHANGELOG.md"), "utf8");
  assert.match(changelog, /Create a fresh preview after upgrading\./);
});

test("an incomplete rescan refuses the apply", () => {
  const s = setup(), now = future(), item = finishedJob(s);
  const list = cleanup(s.env, { now });
  assert.deepEqual(paths(list), [item]);
  const result = applyCleanup({ ...s.env, CLEAN_DEV_CLEANUP_BUDGET_S: "0" }, { id: list.id, now });
  assert.equal(result.status, 3);
  assert.match(result.error, /incomplete/);
  assert.ok(fs.existsSync(item));
});

// Budgets (findings 8, 9)

test("finding 8: a run that passes its deadline inside the last candidate is incomplete, with no id", () => {
  const s = setup(), now = future();
  const item = folder(path.join(s.ext, "builds", "item"));
  const a = repo(s, "alpha");
  declare(a, { buildDirs: [item] });
  // Few entries, so the walk itself never reads the clock: only a final check can catch the overrun.
  const realNow = performance.now.bind(performance);
  let offset = 0, result;
  performance.now = () => realNow() + offset;
  try { result = patchReaddir((p) => { if (p === item) offset = 10000; }, () => cleanup(s.env, { project: a, now, budgetMs: 5000 })); }
  finally { performance.now = realNow; }
  assert.equal(result.incomplete, true);
  assert.equal(result.id, null);
  assert.deepEqual(result.items, []);
  // What was measured is shown, but nothing in the text can approve it.
  assert.deepEqual(result.measured.map((row) => row.path), [item]);
  const text = cleanupText(result, { project: a });
  assert.ok(text.includes(`\nmeasured: ${item} (`));
  assert.match(text, /\nincomplete: time budget reached\n.*--project.*CLEAN_DEV_CLEANUP_BUDGET_S/);
  assert.doesNotMatch(text, /^(?:list: |\d+\. )|--apply/m);
});

test("finding 9: a candidate containing a path skipped for an error or budget in the same run is never listed", () => {
  const s = setup(), now = future();
  const a = repo(s, "alpha");
  const parent = folder(path.join(s.ext, "builds", "parent"));
  const child = folder(path.join(parent, "child"));
  declare(a, { buildDirs: [child, parent] });
  // The child's first read fails (a transient I/O stall); by the parent's walk it reads fine.
  let failed = false;
  const result = patchReaddir((p) => {
    if (p === child && !failed) { failed = true; throw Object.assign(new Error("stall"), { code: "EIO" }); }
  }, () => cleanup(s.env, { project: a, now }));
  assert.ok(failed);
  assert.deepEqual(paths(result), []);
  assert.ok(result.skipped.includes(`skipped: ${child} (EIO)`), result.skipped.join("\n"));
  assert.ok(result.skipped.includes(`skipped: ${parent} (contains ${child}, skipped in this run)`), result.skipped.join("\n"));
});

test("a candidate over the entry budget is skipped, not selected; the list stays valid", () => {
  const s = setup(), now = future();
  const big = path.join(s.ext, "builds", "big");
  for (let i = 0; i < 20; i++) mk(path.join(big, "dir", `f${i}`));
  const small = folder(path.join(s.ext, "builds", "small"));
  const a = repo(s, "alpha");
  declare(a, { buildDirs: [big, small] });
  const env = { ...s.env, CLEAN_DEV_CLEANUP_MAX_ENTRIES: "10" };
  const result = cleanup(env, { project: a, now });
  assert.deepEqual(paths(result), [small]);
  const skipped = `skipped: ${big} (more than 10 entries; CLEAN_DEV_CLEANUP_MAX_ENTRIES raises this limit)`;
  assert.ok(result.skipped.includes(skipped), result.skipped.join("\n"));
  const lines = cleanupText(result).split("\n");
  assert.ok(lines.indexOf(`1. ${small}`) < lines.indexOf(skipped) && lines.indexOf(skipped) < lines.indexOf(`list: ${result.id}`), lines.join("\n"));
  assert.throws(() => walk(big, { maxEntries: 10 }), BudgetError);
  assert.equal(walk(small, { maxEntries: 10 }).count, 3);
});

test("a walk past its deadline throws", () => {
  const s = setup();
  const big = path.join(s.ext, "builds", "many");
  for (let i = 0; i < 600; i++) mk(path.join(big, `f${i}`));
  assert.throws(() => walk(big, { deadline: performance.now() - 1 }), (e) => e instanceof BudgetError && e.reason === "time");
});

test("the run deadline gives `incomplete` and no list id", () => {
  const s = futureCli(setup());
  finishedJob(s);
  s.env.CLEAN_DEV_CLEANUP_BUDGET_S = "0";
  const run = cli(s, ["cleanup"]);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^incomplete: time budget reached$/m);
  assert.doesNotMatch(run.stdout, /list:/);
  const json = JSON.parse(cli(s, ["cleanup", "--json"]).stdout);
  assert.equal(json.incomplete, true);
  assert.equal(json.id, null);
  delete s.env.CLEAN_DEV_CLEANUP_BUDGET_S;
  assert.match(cli(s, ["cleanup"]).stdout, /^list: [0-9a-f]{12}$/m);
  s.env.CLEAN_DEV_CLEANUP_BUDGET_S = "not-a-number";
  assert.match(cli(s, ["cleanup"]).stdout, /^list: [0-9a-f]{12}$/m);
});

test("finding 8: the deadline is checked after sorting, filtering and hashing, just before the id is returned", () => {
  const s = setup(), now = future(), project = repo(s, "alpha");
  const targets = [0, 1, 2].map((i) => folder(path.join(s.ext, "builds", `item${i}`)));
  declare(project, { buildDirs: [...targets] });
  assert.deepEqual(paths(cleanup(s.env, { project, now })), targets);
  // Injected clock: real time until the id is hashed, then ten seconds later.
  const realNow = performance.now.bind(performance), realHash = nodeCrypto.createHash;
  let offset = 0;
  performance.now = () => realNow() + offset;
  nodeCrypto.createHash = (...args) => { offset = 10000; return realHash(...args); };
  syncBuiltinESMExports();
  try {
    const result = cleanup(s.env, { project, now, budgetMs: 5000 });
    assert.equal(result.incomplete, true);
    assert.equal(result.id, null);
    assert.deepEqual(result.items, []);
  } finally {
    performance.now = realNow.bind(performance); nodeCrypto.createHash = realHash; syncBuiltinESMExports();
  }
  assert.match(cleanup(s.env, { now }).id, /^[0-9a-f]{12}$/);
});

test("worktree safety check does not recurse into untracked directories but still refuses untracked content", () => {
  const s = futureCli(setup());
  const a = repo(s, "alpha");
  const clean = worktree(s, a, "alpha", "clean"), untracked = worktree(s, a, "alpha", "untracked");
  mk(path.join(untracked, "newdir", "deep", "file"));
  const log = path.join(s.root, "git-args.log"), shim = path.join(s.root, "shim");
  fs.mkdirSync(shim);
  const real = spawnSync("/usr/bin/which", ["git"], { env: s.env, encoding: "utf8" }).stdout.trim();
  fs.writeFileSync(path.join(shim, "git"), `#!/bin/sh\necho "$@" >> ${JSON.stringify(log)}\nexec ${JSON.stringify(real)} "$@"\n`, { mode: 0o755 });
  const run = cli({ ...s, env: { ...s.env, PATH: `${shim}:${s.env.PATH}` } }, ["cleanup", "--project", a, "--json"]);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(paths(JSON.parse(run.stdout)), [clean]);
  const calls = fs.readFileSync(log, "utf8");
  assert.match(calls, /status --porcelain --untracked-files=normal/);
  assert.doesNotMatch(calls, /untracked-files=all/);
});

test("SessionStart text no longer offers cleanup, whatever the free space", async () => {
  const { contextText } = await import("../runtime/lib/hook.mjs");
  const s = sim({ mounted: true });
  fs.appendFileSync(s.config, "INTERNAL_MIN_FREE_GB=1000000000\n");
  const text = contextText(s.env, () => 1024 ** 3);
  assert.match(text, /^clean-development: mode=external; root=.*; free=1\.0 GiB/);
  assert.doesNotMatch(text, /cleanup available/);
});
