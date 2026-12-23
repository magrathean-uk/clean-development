// Cleanup says what it left out and why, shows names safely, and never offers more than it did.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { NO_MAINTENANCE, cli, mk, sim } from "./helpers.mjs";
import { cleanup, cleanupText } from "../runtime/lib/cleanup.mjs";
import { applyCleanup, applyText } from "../runtime/lib/apply.mjs";

// Cleanup passes this process's environment to Git, so it must not name the real home folder.
Object.assign(process.env, { HOME: sim().home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });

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
function doneJob(s, ...names) { const p = path.join(s.work, "jobs", ...names); mk(path.join(p, "file")); mk(path.join(p, ".done"), ""); return p; }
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
// Runs change once, right after the first manifest line has been synced and before the checks that precede the move.
function atFirstSync(t, change) {
  const original = fs.fsyncSync;
  let changed = false;
  t.mock.method(fs, "fsyncSync", (fd) => { original(fd); if (!changed) { changed = true; change(); } });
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
    has(result, `skipped: ${tree} (git status failed: ENOENT)`);
  });
  for (const command of ["status", "symbolic-ref", "show-ref", "merge-base"]) withGit(s, ` ${command} `, "echo 'fatal: fixture' >&2; exit 128", () => {
    const result = cleanup(s.env, { now });
    assert.deepEqual(paths(result), [], command);
    has(result, `skipped: ${tree} (git ${command} failed: fatal: fixture)`);
  });
  withGit(s, " status ", "echo 'fatal: cannot open hidden-name/file' >&2; exit 128",
    () => has(cleanup(s.env, { now }), `skipped: ${tree} (git status failed: exit 128)`));
});

test("a worktree move that Git refuses keeps the worktree and shows Git's reason", (t) => {
  const s = setup(), now = future(), primary = repo(s), tree = worktree(s, primary, "tree");
  const { id } = cleanup(s.env, { now });
  const refused = withGit(s, " worktree move ", "printf 'fatal: fixture refusal\\nmore\\n' >&2; exit 128", () => applyCleanup(s.env, { id, now }));
  assert.equal(refused.moved.length, 0);
  assert.deepEqual(refused.failed, [{ path: tree, error: "git worktree move failed: fatal: fixture refusal" }]);
  // A lock that appears after the rescan stops the move before Git is asked.
  atFirstSync(t, () => git(s, primary, "worktree", "lock", tree));
  const late = applyCleanup(s.env, { id: cleanup(s.env, { now }).id, now });
  assert.equal(late.moved.length, 0);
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
  const result = cleanup(s.env, { now });
  assert.deepEqual(paths(result), [complete, flat, finished, open].sort());
  assert.deepEqual(new Set(result.skipped), new Set([
    `skipped: ${mixed} (.done here, but running is not finished)`,
    `skipped: ${secret} (.done here, but a job in it is not finished)`]));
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
    [`skipped: ${invalid} (the project file ${invalid}/.clean-development.json is invalid)`]);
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

test("an unreadable claim behind a link does not show an ignored name", () => {
  const s = setup('DEV_IGNORE="secret*"\n'), target = path.join(s.home, "dev", "other", "secret-thing");
  mk(path.join(target, ".clean-development.json"), "{invalid");
  const mine = folder(path.join(s.ext, "builds", "mine")), project = declare(s, "mine", [mine]);
  fs.symlinkSync(target, path.join(s.home, "dev", "source", "alias"));
  const all = cleanup(s.env, { now: future() }), scoped = cleanup(s.env, { project, now: future() });
  has(all, "unknown-owner: skipped (unreadable claim in a folder with an ignored name)");
  has(scoped, `skipped: claims of ${project} (unreadable file in a folder with an ignored name)`);
  for (const result of [all, scoped]) assert.doesNotMatch(result.skipped.join("\n"), /secret/);
});

test("another project's overlapping claim protects a folder", (t) => {
  const cases = [["inside", (p) => path.join(p, "nested")], ["missing inside"], ["parent", (p) => path.dirname(p)]];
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
  const s = setup(), now = future();
  const target = folder(path.join(s.ext, "builds", "group", "output"));
  const project = declare(s, "a", [target]);
  const list = cleanup(s.env, { project, now });
  assert.deepEqual(paths(list), [target]);
  atFirstSync(t, () => declare(s, "b", [path.join(target, "nested")]));
  const result = applyCleanup(s.env, { id: list.id, project, now });
  assert.equal(result.moved.length, 0);
  assert.equal(result.failed[0].error, "candidate changed: project authority");
  assert.ok(fs.existsSync(path.join(target, "nested", "file")));
});
