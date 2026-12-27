// Cleanup says what it left out and why, shows names safely, and never offers more than it did.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { NO_MAINTENANCE, cli, mk, sim } from "./helpers.mjs";
import { afterFirstMove } from "./support/cleanup-fixtures.mjs";
import { candidateBudgetMs, cleanup, cleanupText, protection } from "../runtime/lib/cleanup.mjs";
import { applyCleanup, applyText } from "../runtime/lib/apply.mjs";

// Cleanup passes this process's environment to Git, so it must not name the real home folder.
process.env.HOME = sim().home;

const future = () => Date.now() + 40 * 86400000;
const paths = (result) => result.items.map((item) => item.path);
function setup(policy = "") {
  const s = sim();
  fs.appendFileSync(s.config, `DEV_EXTERNAL=${s.vol}/no-dev-root\n${policy}`);
  s.work = path.join(s.home, "dev", "work");
  for (const dir of [s.work, s.ext, s.int]) fs.mkdirSync(dir, { recursive: true });
  return s;
}
function folder(p) { mk(path.join(p, "nested", "file"), "12345"); return p; }
// Jobs belong to a known repository, so each group gets a folder in ~/dev/source.
function doneJob(s, ...names) {
  fs.mkdirSync(path.join(s.home, "dev", "source", names[0]), { recursive: true });
  const p = path.join(s.work, "jobs", ...names);
  mk(path.join(p, "file")); mk(path.join(p, ".done"), "");
  return p;
}
// Declares each target through a link, because a declaration holds only relative paths.
function declare(s, name, targets, rest = {}) {
  const project = path.join(s.home, "dev", "source", name);
  fs.mkdirSync(project, { recursive: true });
  const buildDirs = targets.map((target, index) => {
    if (!path.isAbsolute(target)) return target;
    fs.symlinkSync(target, path.join(project, `claim-${index}`));
    return `claim-${index}`;
  });
  mk(path.join(project, ".clean-development.json"), JSON.stringify({ schemaVersion: 2, ...rest, buildDirs }));
  return project;
}
function git(s, dir, ...args) {
  const run = spawnSync("git", ["-C", dir, ...NO_MAINTENANCE, "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", env: {
    ...s.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid" } });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
}
function repo(s, dir = path.join(s.home, "dev", "source", "repo"), branch = "main") {
  fs.mkdirSync(dir, { recursive: true });
  git(s, dir, "init", "-q", "-b", branch);
  mk(path.join(dir, "tracked"), "original");
  git(s, dir, "add", "tracked");
  git(s, dir, "commit", "-qm", "fixture");
  return dir;
}
function worktree(s, primary, name) {
  const p = path.join(s.work, "worktrees", "repo", name);
  git(s, primary, "worktree", "add", "-q", "-b", name, p);
  return p;
}
// Runs fn with a git that executes body when its arguments match pattern, and the real git otherwise.
function withGit(s, pattern, body, fn) {
  const real = spawnSync("/usr/bin/which", ["git"], { env: s.env, encoding: "utf8" }).stdout.trim();
  const bin = fs.mkdtempSync(path.join(s.root, "bin-"));
  fs.chmodSync(mk(path.join(bin, "git"), `#!/bin/sh\ncase " $* " in *${JSON.stringify(pattern)}*) ${body};; esac\nexec ${JSON.stringify(real)} "$@"\n`), 0o755);
  return withPath(`${bin}:${s.env.PATH}`, fn);
}
function withPath(value, fn) {
  const previous = process.env.PATH;
  process.env.PATH = value;
  try { return fn(); } finally { process.env.PATH = previous; }
}
const has = (result, line) => assert.ok(result.skipped.includes(line), `${line}\nnot in:\n${result.skipped.join("\n")}`);

test("a repeated value option is refused and nothing moves", () => {
  const s = setup();
  s.env.NODE_OPTIONS = `--import=${pathToFileURL(mk(path.join(s.root, "clock.mjs"), `Date.now = () => ${future()};\n`)).href}`;
  const jobs = ["one", "two", "three"].map((name) => doneJob(s, "app", name));
  const { id } = JSON.parse(cli(s, ["cleanup", "--json"]).stdout);
  for (const [option, args] of [["--skip", ["--apply", id, "--skip", "1", "--skip", "3"]], ["--apply", ["--apply", id, "--apply", id]],
    ["--project", ["--apply", id, "--project", s.home, "--project", s.home]]]) {
    const run = cli(s, ["cleanup", ...args]);
    assert.equal(run.status, 2, run.stderr);
    assert.ok(run.stderr.includes(`${option} given more than once`), run.stderr);
    for (const job of jobs) assert.ok(fs.existsSync(job));
  }
});

test("control and bidirectional characters in names are visible in text and unchanged in the result", () => {
  const s = setup(), now = future();
  const job = doneJob(s, "app", "a\n2. fake\u001b[31m");
  const literal = doneJob(s, "app", "a\\u000a2");
  const build = folder(path.join(s.ext, "builds", "x\u202etxt"));
  const outside = folder(path.join(s.home, "dev", "source", "app", "y\u202etxt"));
  const project = declare(s, "app", [build, outside]);
  const list = cleanup(s.env, { project, now });
  assert.deepEqual(new Set(paths(list)), new Set([job, literal, build]));
  const text = cleanupText(list, { project });
  assert.doesNotMatch(text, /[\u001b\u202e]/);
  assert.equal(text.split("\n").filter((line) => /^\d+\. /.test(line)).length, 3);
  for (const shown of ["a\\u000a2. fake\\u001b[31m", "a\\u005cu000a2", "x\\u202etxt", "y\\u202etxt (outside"]) assert.ok(text.includes(shown), shown);
  const applied = applyCleanup(s.env, { id: list.id, project, now });
  assert.equal(applied.moved.length, 3, JSON.stringify(applied.failed));
  applied.failed.push({ path: job, error: "bad\nlist: 0123456789ab" });
  const report = applyText(applied);
  assert.doesNotMatch(report, /[\u001b\u202e]/);
  assert.doesNotMatch(report, /^(?:2\. |list: )/m);
});

test("a list ends with its total, its id and the command that approves it; an empty list has no id", () => {
  const s = setup(), now = future(), project = path.join(s.home, "dev", "source", "it's here");
  fs.mkdirSync(project, { recursive: true });
  const empty = cleanupText(cleanup(s.env, { project, now }), { project });
  assert.match(empty, /^scope: .*\nmode: external\nwork folder: /);
  assert.match(empty, /\nNo eligible cleanup candidates in this scope\.$/);
  assert.doesNotMatch(empty, /^(?:list|total): /m);
  doneJob(s, "it's here", "one"); doneJob(s, "it's here", "two");
  const list = cleanup(s.env, { project, now }), text = cleanupText(list, { project });
  assert.match(text, /\ntotal: 2 items, \d[\d.,]* [KM]?i?B; nothing has been moved\nlist: [0-9a-f]{12}\n/);
  const command = text.match(/clean-development cleanup --apply .*/)[0];
  assert.match(text, /--skip/);
  // The shell reads the command back as exactly the arguments that approve this list.
  const read = spawnSync("/bin/sh", ["-s"], { input: `clean() { printf '%s\\n' "$@"; }; clean ${command}\n`, encoding: "utf8" });
  assert.deepEqual(read.stdout.split("\n"), ["clean-development", "cleanup", "--apply", list.id, "--project", project, ""]);
});

test("each worktree that is not offered has a reason", () => {
  const s = setup(), now = future(), primary = repo(s);
  const clean = worktree(s, primary, "clean"), dirty = worktree(s, primary, "dirty"), ahead = worktree(s, primary, "ahead");
  const locked = worktree(s, primary, "locked"), modules = worktree(s, primary, "modules");
  mk(path.join(dirty, "untracked"));
  git(s, ahead, "commit", "-q", "--allow-empty", "-m", "ahead");
  git(s, primary, "worktree", "lock", locked);
  mk(path.join(modules, ".gitmodules"), "");
  const result = cleanup(s.env, { now });
  assert.deepEqual(paths(result), [clean]);
  assert.deepEqual(new Set(result.skipped), new Set([
    `skipped: ${dirty} (uncommitted or untracked files)`,
    `skipped: ${ahead} (has commits that are not in main; a squash or rebase merge looks like this)`,
    `skipped: ${locked} (locked worktree)`,
    `skipped: ${modules} (contains submodules)`]));
  git(s, primary, "branch", "master");
  has(cleanup(s.env, { now }), `skipped: ${clean} (no clear default branch)`);
});

test("a failed Git call is an error and not an answer", () => {
  const s = setup("DEV_IGNORE=\"hidden-*\"\n"), now = future(), primary = repo(s), tree = worktree(s, primary, "tree");
  assert.deepEqual(paths(cleanup(s.env, { now })), [tree]);
  withPath(path.join(s.root, "no-git"), () => {
    const result = cleanup(s.env, { now });
    assert.deepEqual(paths(result), []);
    has(result, `skipped: ${tree} (git symbolic-ref failed: ENOENT)`);
  });
  for (const command of ["status", "symbolic-ref", "show-ref", "merge-base"]) withGit(s, ` ${command} `, "echo 'fatal: fixture' >&2; exit 128", () => {
    const result = cleanup(s.env, { now });
    assert.deepEqual(paths(result), [], command);
    has(result, `skipped: ${tree} (git ${command} failed: fatal: fixture)`);
  });
  withGit(s, " status ", "echo 'fatal: cannot open hidden-name/file' >&2; exit 128",
    () => has(cleanup(s.env, { now }), `skipped: ${tree} (git status failed: exit 128)`));
});

test("a clone's own default branch decides what is merged, not the local main", () => {
  const s = setup(), now = future(), primary = repo(s);
  const pushed = worktree(s, primary, "pushed"), local = worktree(s, primary, "local");
  for (const tree of [pushed, local]) git(s, tree, "commit", "-q", "--allow-empty", "-m", path.basename(tree));
  git(s, primary, "merge", "-q", "--ff-only", "local");
  git(s, primary, "update-ref", "refs/remotes/origin/main", "pushed");
  git(s, primary, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const result = cleanup(s.env, { now });
  assert.deepEqual(paths(result), [pushed]);
  has(result, `skipped: ${local} (has commits that are not in origin/main; a squash or rebase merge looks like this)`);
});

test("the caller's GIT_ variables and the repository's file monitor have no say in the preview", (t) => {
  const s = setup(), now = future(), primary = repo(s), tree = worktree(s, primary, "tree"), ahead = worktree(s, primary, "ahead");
  git(s, ahead, "commit", "-q", "--allow-empty", "-m", "same files, new commit");
  const marker = path.join(s.root, "monitor-ran"), monitor = mk(path.join(s.root, "monitor"), `#!/bin/sh\n: > ${JSON.stringify(marker)}\nexit 1\n`);
  fs.chmodSync(monitor, 0o755);
  git(s, primary, "config", "core.fsmonitor", monitor);
  process.env.GIT_DIR = path.join(primary, ".git");
  t.after(() => { delete process.env.GIT_DIR; });
  assert.deepEqual(paths(cleanup(s.env, { now })), [tree]);
  assert.equal(fs.existsSync(marker), false);
});

test("a worktree's reason says whether it has commits of its own and names ignored files", () => {
  const s = setup(), now = future(), primary = repo(s);
  mk(path.join(primary, ".gitignore"), "*.local\nnode_modules/\nout\n");
  mk(path.join(primary, ".clean-development.json"), '{"schemaVersion":2,"buildDirs":["out"],"depDirs":["node_modules"]}');
  git(s, primary, "add", ".");
  git(s, primary, "commit", "-qm", "ignore");
  const reason = (tree) => cleanup(s.env, { now }).items.find((item) => item.path === tree)?.reason;
  const fresh = worktree(s, primary, "fresh"), merged = worktree(s, primary, "merged");
  git(s, merged, "commit", "-q", "--allow-empty", "-m", "work");
  git(s, primary, "merge", "-q", "--ff-only", "merged");
  mk(path.join(merged, "node_modules", "file")); mk(path.join(merged, "out", "file"));
  assert.equal(reason(fresh), "clean worktree, no commits of its own");
  assert.equal(reason(merged), "merged clean worktree", "declared folders need no mention");
  mk(path.join(merged, "a\nb.local"));
  assert.equal(reason(merged), "merged clean worktree; ignored files that are not in Git: a\\u000ab.local");
  for (const name of ["c", "d", "e"]) mk(path.join(merged, `${name}.local`));
  assert.equal(reason(merged), "merged clean worktree; ignored files that are not in Git: a\\u000ab.local, c.local, d.local and 1 more");
});

test("a worktree in use is left out: by this process, or by a change that shows only in Git's own files", (t) => {
  const s = setup(), now = future(), primary = repo(s), tree = worktree(s, primary, "tree"), below = path.join(tree, "folder");
  mk(path.join(primary, ".git", "info", "exclude"), "folder\n");
  fs.mkdirSync(below);
  assert.deepEqual(paths(cleanup(s.env, { now })), [tree]);
  const directory = process.cwd();
  t.after(() => process.chdir(directory));
  process.chdir(below);
  has(cleanup(s.env, { now }), `skipped: ${tree} (in use by this shell)`);
  // The folder above a candidate is not inside it.
  process.chdir(path.dirname(tree));
  assert.deepEqual(paths(cleanup(s.env, { now })), [tree]);
  const recent = new Date(now - 1000);
  for (const name of ["HEAD", "index", "logs/HEAD"]) {
    const file = path.join(primary, ".git", "worktrees", "tree", name), { atime, mtime } = fs.statSync(file);
    fs.utimesSync(file, recent, recent);
    has(cleanup(s.env, { now }), `skipped: ${tree} (changed less than 24 hours ago)`);
    fs.utimesSync(file, atime, mtime);
  }
  assert.deepEqual(paths(cleanup(s.env, { now })), [tree]);
});

test("a linked worktree inside a candidate keeps the candidate in place", () => {
  const s = setup(), now = future(), primary = repo(s);
  mk(path.join(primary, ".gitignore"), "inner/\n");
  git(s, primary, "add", ".gitignore");
  git(s, primary, "commit", "-qm", "ignore");
  const outer = worktree(s, primary, "outer"), job = doneJob(s, "app", "job"), whole = path.join(s.work, "jobs", "app", "whole");
  for (const [name, dir] of [["one", path.join(outer, "inner", "one")], ["two", path.join(job, "two")], ["three", whole]])
    git(s, primary, "worktree", "add", "-q", "-b", name, dir);
  mk(path.join(whole, ".done"), "");
  const result = cleanup(s.env, { now });
  assert.deepEqual(paths(result), []);
  has(result, `skipped: ${outer} (contains the linked Git worktree inner/one)`);
  has(result, `skipped: ${job} (contains the linked Git worktree two)`);
  has(result, `skipped: ${whole} (is a linked Git worktree)`);
});

test("unmerged and recent folders are rejected before anything reads them in full", (t) => {
  const s = setup(), primary = repo(s), ahead = worktree(s, primary, "ahead"), log = path.join(s.root, "status-ran");
  git(s, ahead, "commit", "-q", "--allow-empty", "-m", "ahead");
  withGit(s, " status ", `: > ${JSON.stringify(log)}; exit 1`, () => assert.deepEqual(paths(cleanup(s.env, { now: future() })), []));
  assert.equal(fs.existsSync(log), false);
  const recent = doneJob(s, "app", "recent"), { readdirSync } = fs, read = [];
  t.mock.method(fs, "readdirSync", (p, ...rest) => { read.push(p); return readdirSync(p, ...rest); });
  has(cleanup(s.env), `skipped: ${recent} (changed less than 24 hours ago)`);
  assert.ok(!read.includes(recent));
});

// Runs fn with a clock on which reading each entry below a folder called slow-* takes `ms` milliseconds.
function withSlowFolders(t, ms, fn) {
  const { lstatSync } = fs, now = performance.now.bind(performance);
  let passed = 0;
  t.mock.method(performance, "now", () => now() + passed);
  t.mock.method(fs, "lstatSync", (p, ...rest) => { if (/\/slow-\d\//.test(p)) passed += ms; return lstatSync(p, ...rest); });
  try { return fn(); } finally { t.mock.restoreAll(); }
}

test("slow folders neither empty the list nor lose work that fits the run, and each limit names the variable that raises it", (t) => {
  const s = setup(), now = future(), builds = path.join(s.ext, "builds"), slow = ["slow-1", "slow-2", "slow-3"].map((name) => path.join(builds, name));
  for (const dir of slow) for (let i = 0; i < 600; i++) mk(path.join(dir, `f${i}`), "");
  const small = ["small-1", "small-2"].map((name) => folder(path.join(builds, name)));
  const project = declare(s, "app", [...slow, ...small]), run = (env, budgetMs) => withSlowFolders(t, 15, () => cleanup(env, { project, now, budgetMs }));
  // 600 entries at 15 ms take 9 s. All three fit a run of 40 s, whatever the first short look costs.
  assert.deepEqual(paths(run(s.env, 40000)), [...slow, ...small]);
  // In 20 s there is time for one. The rest is named, and the small ones are never the price.
  const short = run(s.env, 20000);
  assert.deepEqual(paths(short), [slow[0], ...small]);
  assert.match(short.id, /^[0-9a-f]{12}$/);
  for (const dir of slow.slice(1)) has(short, `skipped: ${dir} (not measured in the time that was left; select one project with --project or raise CLEAN_DEV_CLEANUP_BUDGET_S)`);
  const env = { ...s.env, CLEAN_DEV_CLEANUP_ITEM_BUDGET_S: "4" };
  has(run(env, 40000), `skipped: ${slow[0]} (not measured within 4 s; CLEAN_DEV_CLEANUP_ITEM_BUDGET_S raises this limit)`);
  assert.equal(candidateBudgetMs(env), 4000);
  for (const value of [undefined, "", "0", "-1", "soon"]) assert.equal(candidateBudgetMs({ CLEAN_DEV_CLEANUP_ITEM_BUDGET_S: value }), 60000);
});

test("the limit for one folder holds for a folder with few entries that is slow to list", (t) => {
  const s = setup(), now = future(), builds = path.join(s.ext, "builds");
  const [late, quick] = ["late", "quick"].map((name) => folder(path.join(builds, name)));
  const project = declare(s, "app", [late, quick]), env = { ...s.env, CLEAN_DEV_CLEANUP_ITEM_BUDGET_S: "1" };
  // The clock stands still, except that listing `late` takes two seconds and listing `quick` almost one.
  const timed = (fn) => {
    const { readdirSync } = fs;
    let clock = 0;
    t.mock.method(performance, "now", () => clock);
    t.mock.method(fs, "readdirSync", (p, ...rest) => { clock += { [late]: 2000, [quick]: 900 }[p] ?? 0; return readdirSync(p, ...rest); });
    try { return fn(); } finally { t.mock.restoreAll(); }
  };
  const look = (dir, deadline) => timed(() => protection(dir, { keep: [], ignored: () => null, kind: "c", budget: { deadline } }));
  assert.deepEqual(look(late, 1000), { over: "time", skipped: "not measured within 1 s; CLEAN_DEV_CLEANUP_ITEM_BUDGET_S raises this limit" });
  assert.equal(look(late, 2000).fingerprint.count, 3);
  assert.equal(look(quick, 1000).fingerprint.count, 3);
  const result = timed(() => cleanup(env, { project, now, budgetMs: 40000 }));
  assert.deepEqual(paths(result), [quick]);
  has(result, `skipped: ${late} (not measured within 1 s; CLEAN_DEV_CLEANUP_ITEM_BUDGET_S raises this limit)`);
  // A first look of 750 ms is shorter than the limit. A folder that took two seconds gets no second look, even if that
  // would be quick.
  const { readdirSync } = fs;
  let clock = 0, looks = 0;
  t.mock.method(performance, "now", () => clock);
  t.mock.method(fs, "readdirSync", (p, ...rest) => { if (p === late && ++looks === 1) clock += 2000; return readdirSync(p, ...rest); });
  const short = cleanup(env, { project, now, budgetMs: 15000 });
  t.mock.restoreAll();
  assert.equal(looks, 1);
  assert.deepEqual(paths(short), [quick]);
  has(short, `skipped: ${late} (not measured within 1 s; CLEAN_DEV_CLEANUP_ITEM_BUDGET_S raises this limit)`);
  // Over the short first look, but within the limit of 60 seconds.
  const list = timed(() => cleanup(s.env, { project, now, budgetMs: 25000 }));
  assert.deepEqual(paths(list), [late, quick]);
  // The same limit holds for the look before the move.
  let armed = false;
  clock = 0;
  t.mock.method(performance, "now", () => clock);
  t.mock.method(fs, "readdirSync", (p, ...rest) => { if (armed && p === late) clock += 61000; return readdirSync(p, ...rest); });
  const { fsyncSync } = fs;
  t.mock.method(fs, "fsyncSync", (fd) => { armed = true; return fsyncSync(fd); });
  const applied = applyCleanup(s.env, { id: list.id, project, now });
  t.mock.restoreAll();
  assert.deepEqual(applied.moved.map((item) => item.path), [quick]);
  assert.deepEqual(applied.failed, [{ path: late, error: "candidate changed: not measured within 60 s; CLEAN_DEV_CLEANUP_ITEM_BUDGET_S raises this limit" }]);
});

test("a worktree move that Git refuses keeps the worktree and shows Git's reason", (t) => {
  const s = setup(), now = future(), primary = repo(s), tree = worktree(s, primary, "tree");
  const { id } = cleanup(s.env, { now });
  const refused = withGit(s, " worktree move ", "printf 'fatal: fixture refusal\\nmore\\n' >&2; exit 128", () => applyCleanup(s.env, { id, now }));
  assert.equal(refused.moved.length, 0);
  assert.deepEqual(refused.failed, [{ path: tree, error: "git worktree move failed: fatal: fixture refusal" }]);
  // A lock that appears after the rescan stops the move before Git is asked.
  doneJob(s, "app", "first");
  const list = cleanup(s.env, { now });
  afterFirstMove(t, () => git(s, primary, "worktree", "lock", tree));
  const late = applyCleanup(s.env, { id: list.id, now });
  assert.equal(late.moved.length, 1);
  assert.match(late.failed[0].error, /^candidate changed: .*\(locked worktree\)$/);
  assert.ok(fs.existsSync(path.join(tree, "tracked")));
});

test("unreadable job folders and .done files are reported with their error code", (t) => {
  const s = setup(), now = future();
  const group = path.join(s.work, "jobs", "app"), odd = doneJob(s, "app", "odd"), good = doneJob(s, "app", "good");
  const closed = doneJob(s, "closed");
  doneJob(s, "closed", "running");
  const { lstatSync, readdirSync } = fs;
  const denied = () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); };
  t.mock.method(fs, "lstatSync", (p, ...rest) => p === path.join(odd, ".done") ? denied() : lstatSync(p, ...rest));
  t.mock.method(fs, "readdirSync", (p, ...rest) => p === closed ? denied() : readdirSync(p, ...rest));
  const result = cleanup(s.env, { now });
  assert.deepEqual(paths(result), [good]);
  assert.deepEqual(new Set(result.skipped), new Set([`skipped: ${odd} (EACCES)`, `skipped: ${closed} (EACCES)`]));
  mk(path.join(group, ".done"), "");
  has(cleanup(s.env, { now }), `skipped: ${group} (.done here, but odd could not be checked)`);
  t.mock.restoreAll();
  fs.renameSync(path.join(s.work, "jobs"), path.join(s.work, "old-jobs"));
  mk(path.join(s.work, "jobs"));
  has(cleanup(s.env, { now }), `skipped: ${path.join(s.work, "jobs")} (ENOTDIR)`);
});

test("recent and active items are reported, ignored names are not", () => {
  const s = setup("DEV_IGNORE=\"hidden*\"\n");
  const recent = doneJob(s, "app", "recent");
  doneJob(s, "app", "hidden-recent");
  const active = folder(path.join(s.ext, "builds", "active")), hidden = folder(path.join(s.ext, "builds", "hidden-active"));
  const project = declare(s, "app", [active, hidden, path.join(s.ext, "builds")]);
  const env = { ...s.env, CLEAN_DEV_BUILDS: active, CLEAN_DEV_SCRATCH: hidden };
  const result = cleanup(env, { project });
  assert.deepEqual(paths(result), []);
  assert.deepEqual(new Set(result.skipped), new Set([
    `skipped: ${recent} (changed less than 24 hours ago)`, `skipped: ${active} (in use by this shell)`,
    `skipped: ${path.join(s.ext, "builds")} (a cache root or one of its main folders is never moved whole)`]));
});

test("a finished group is offered whole only when every task in it is finished", () => {
  const s = setup("DEV_IGNORE=\"hidden*\"\n"), now = future();
  const mixed = doneJob(s, "mixed"), finished = doneJob(s, "mixed", "finished");
  mk(path.join(mixed, "running", "file"));
  const complete = doneJob(s, "complete");
  doneJob(s, "complete", "one"); doneJob(s, "complete", "two");
  const flat = doneJob(s, "flat");
  const secret = doneJob(s, "secret"), open = doneJob(s, "secret", "open");
  mk(path.join(secret, "hidden-task", "file"));
  const within = doneJob(s, "app", "within");
  mk(path.join(within, "deep", "hidden-file"));
  const result = cleanup(s.env, { now });
  assert.deepEqual(paths(result), [complete, flat, finished, open].sort());
  assert.deepEqual(new Set(result.skipped), new Set([
    `skipped: ${mixed} (.done here, but running is not finished)`,
    `skipped: ${secret} (.done here, but a job in it is not finished)`,
    `skipped: ${within} (contains a name that the ignore pattern hidden* matches)`]));
});

test("the jobs of an opted-out project get one line with the reason", () => {
  const s = setup();
  declare(s, "optout", [], { enabled: false });
  doneJob(s, "optout", "finished");
  const result = cleanup(s.env, { now: future() });
  assert.deepEqual(paths(result), []);
  assert.deepEqual(result.skipped, [`skipped: ${path.join(s.work, "jobs", "optout")} (the project file is disabled or invalid)`]);
});

test("a scoped run names each discovery error once, with or without claims", () => {
  const s = setup("DEV_IGNORE=\"hidden*\"\n"), now = future();
  const build = folder(path.join(s.ext, "builds", "app"));
  doneJob(s, "app", "finished"); doneJob(s, "plain", "finished");
  const app = declare(s, "app", [build]), plain = declare(s, "plain", []);
  const dangling = path.join(s.home, "dev", "source", "dangling");
  fs.symlinkSync("missing", dangling);
  for (const project of [app, plain]) {
    const result = cleanup(s.env, { project, now });
    assert.deepEqual(paths(result), []);
    has(result, `skipped: worktrees and jobs (unreadable ${dangling})`);
    assert.equal(result.skipped.filter((line) => line.includes(dangling)).length, 1);
    assert.equal(result.skipped.some((line) => line.startsWith(`skipped: claims of ${project}`)), project === app);
  }
});

test("a blocked scope says which case it is", () => {
  const s = setup("DEV_IGNORE=\"hidden*\"\n"), now = future();
  const outside = repo(s, path.join(s.root, "outside")), tree = worktree(s, outside, "tree");
  assert.deepEqual(cleanup(s.env, { project: tree, now }).skipped,
    [`skipped: ${tree} (its primary checkout is outside the configured repository folders)`]);
  const disabled = declare(s, "disabled", [], { enabled: false });
  assert.deepEqual(cleanup(s.env, { project: disabled, now }).skipped,
    [`skipped: ${disabled} (the project file ${disabled}/.clean-development.json is disabled)`]);
  fs.rmSync(disabled, { recursive: true });
  const invalid = declare(s, "invalid", [], { schemaVersion: 3 });
  assert.deepEqual(cleanup(s.env, { project: invalid, now }).skipped,
    [`skipped: ${invalid} (the project file ${invalid}/.clean-development.json is invalid: schemaVersion must be 2)`]);
  fs.rmSync(invalid, { recursive: true });
  const file = mk(path.join(s.root, "file")), missing = path.join(s.root, "missing");
  for (const project of [file, missing]) assert.deepEqual(cleanup(s.env, { project, now }).skipped, [`skipped: ${project} (not a directory)`]);
  assert.deepEqual(cleanup(s.env, { project: mk(path.join(s.home, "hidden-file")), now }).skipped, ["skipped: the selected project (not a directory)"]);
});

test("claims outside the cache roots are never offered and are explained", () => {
  const s = setup("DEV_IGNORE=\"hidden*\"\n"), now = future();
  const checkout = path.join(s.home, "dev", "source", "app");
  const targets = [folder(path.join(checkout, "target")), folder(path.join(s.home, "Documents", "output")),
    folder(path.join(s.work, "output")), folder(path.join(path.dirname(s.ext), "cache-other", "output"))];
  for (const [index, target] of targets.entries()) {
    fs.rmSync(path.join(checkout, "claim-0"), { force: true });
    const project = declare(s, "app", [index ? target : "target", "node_modules"]);
    const list = cleanup(s.env, { project, now });
    assert.deepEqual(paths(list), [], target);
    assert.deepEqual(list.skipped, [`skipped: ${target} (outside the cache roots; only folders in a cache root can be moved)`]);
    assert.equal(applyCleanup(s.env, { id: list.id, project, now }).moved.length, 0);
    assert.equal(fs.readFileSync(path.join(target, "nested", "file"), "utf8"), "12345");
  }
  fs.rmSync(path.join(checkout, "claim-0"));
  const project = declare(s, "app", [folder(path.join(s.home, "hidden-parent", "output"))]);
  assert.deepEqual(cleanup(s.env, { project, now }).skipped, []);
});

test("a repository behind an ignored name is neither read nor named, and no declared folder is offered beside it", (t) => {
  for (const text of ["{invalid", '{"schemaVersion":2,"enabled":false}']) {
    const s = setup('DEV_IGNORE="secret*"\n'), now = future(), target = path.join(s.home, "dev", "other", "secret-thing");
    mk(path.join(target, ".clean-development.json"), text);
    const mine = folder(path.join(s.ext, "builds", "mine")), project = declare(s, "mine", [mine]);
    assert.deepEqual(paths(cleanup(s.env, { project, now })), [mine]);
    fs.symlinkSync(target, path.join(s.home, "dev", "source", "alias"));
    const job = folder(path.join(s.work, "jobs", "alias", "done"));
    mk(path.join(job, ".done"), "");
    const { openSync } = fs;
    t.mock.method(fs, "openSync", (p, ...rest) => { assert.ok(!String(p).includes("secret"), `read ${p}`); return openSync(p, ...rest); });
    const all = cleanup(s.env, { now }), scoped = cleanup(s.env, { project, now });
    t.mock.restoreAll();
    assert.deepEqual([...paths(all), ...paths(scoped)], []);
    assert.deepEqual(all.skipped, ["skipped: a repository behind an ignored name (not read)",
      `skipped: ${path.dirname(job)} (its repository is behind an ignored name and was not read)`]);
    assert.deepEqual(scoped.skipped, [`skipped: claims of ${project} (what lies behind an ignored name may claim the same folders)`]);
  }
});

test("a folder with an ignored name that two projects declare is never named", () => {
  const s = setup('DEV_IGNORE="secret*"\n'), now = future();
  const secret = folder(path.join(s.ext, "builds", "secret-app")), mine = folder(path.join(s.ext, "builds", "mine"));
  const project = declare(s, "one", [secret, mine]);
  const alone = cleanup(s.env, { project, now });
  assert.deepEqual([paths(alone), alone.skipped], [[mine], []]);
  // What the other project declares cannot be followed, so it may be any folder.
  declare(s, "two", [secret]);
  const both = cleanup(s.env, { project, now });
  assert.deepEqual([paths(both), both.skipped], [[], [`skipped: claims of ${project} (what lies behind an ignored name may claim the same folders)`]]);
});

test("another project's overlapping claim protects a folder", () => {
  const cases = [["inside", (p) => path.join(p, "nested")], ["missing inside"], ["link to a missing folder inside", (p) => path.join(p, "gone", "output")],
    ["parent", (p) => path.dirname(p)]];
  for (const [name, other] of cases) {
    const s = setup(), now = future();
    const target = folder(path.join(s.ext, "builds", "group", "output"));
    const project = declare(s, "a", [target]);
    const b = declare(s, "b", name === "missing inside" ? [target] : [other(target)]);
    // A folder that does not exist yet is claimed below a link that does.
    if (name === "missing inside") mk(path.join(b, ".clean-development.json"), '{"schemaVersion":2,"buildDirs":["claim-0/absent"]}');
    const result = cleanup(s.env, { project, now });
    assert.deepEqual(paths(result), [], name);
    has(result, `kept: ${target} (claimed by another project)`);
  }
});
