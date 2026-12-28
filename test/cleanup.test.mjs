import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { cli, mk, plugin, sim } from "./helpers.mjs";
import { DAY, afterFirstMove, claim, doneJob, folder, future, git, paths, repository, setup, snapshot } from "./support/cleanup-fixtures.mjs";
import { SHARED_FOLDERS, authorisedForMove } from "../runtime/lib/authority.mjs";
import { cleanup, cleanupText } from "../runtime/lib/cleanup.mjs";
import { applyCleanup } from "../runtime/lib/apply.mjs";
import { realPath } from "../runtime/lib/fsutil.mjs";
import { context } from "../runtime/lib/storage.mjs";

const has = (result, line) => assert.ok(result.skipped.includes(line), `${line}\nnot in:\n${result.skipped.join("\n")}`);

test("invalid project declarations cannot authorise cache or completed job moves", () => {
  for (const config of [
    { schemaVersion: 3, buildDirs: ["out"] },
    { schemaVersion: 2, enabled: false, buildDirs: ["out"] },
    { schemaVersion: 2, buildDirs: ["../out"] }
  ]) {
    const s = setup(), now = future();
    const project = claim(s, "protected", config);
    const target = folder(path.join(s.ext, "builds", "protected"));
    fs.symlinkSync(target, path.join(project, "out"));
    const job = folder(path.join(s.work, "jobs", "protected", "done"));
    mk(path.join(job, ".done"));
    const listed = cleanup(s.env, { project, now });
    assert.deepEqual(paths(listed), []);
    const applied = applyCleanup(s.env, { project, now, id: listed.id });
    assert.equal(applied.moved.length, 0);
    assert.ok(fs.existsSync(path.join(target, "nested", "file")));
    assert.ok(fs.existsSync(path.join(job, ".done")));
  }
});

test("legacy declarations use detected directories and invalid neighbours protect claimed output", () => {
  const s = setup(), now = future();
  const target = folder(path.join(s.ext, "builds", "legacy"));
  const project = claim(s, "legacy", { schemaVersion: 1 });
  mk(path.join(project, "Package.swift"));
  fs.symlinkSync(target, path.join(project, ".build"));
  assert.deepEqual(paths(cleanup(s.env, { project, now })), [target]);
  const neighbour = claim(s, "neighbour", "{invalid");
  const list = cleanup(s.env, { project, now });
  assert.deepEqual(paths(list), []);
  assert.ok(list.skipped.some((line) => line.includes(path.join(neighbour, ".clean-development.json"))));
  assert.equal(applyCleanup(s.env, { project, now, id: list.id }).moved.length, 0);
  assert.ok(fs.existsSync(path.join(target, "nested", "file")));
});

test("cleanup lists completed jobs and project claims; excludes this shell's own paths and recent items", () => {
  const s = setup(), now = future();
  const done = folder(path.join(s.work, "jobs", "project", "done"));
  mk(path.join(done, ".done"));
  folder(path.join(s.work, "jobs", "project", "running"));
  const build = folder(path.join(s.ext, "builds", "project"));
  const dep = folder(path.join(s.ext, "deps", "project"));
  const own = folder(path.join(s.ext, "builds", "own"));
  const scratch = folder(path.join(s.ext, "scratch", "own"));
  Object.assign(s.env, { CLEAN_DEV_BUILDS: own, CLEAN_DEV_SCRATCH: scratch });
  const project = claim(s, "project", { buildDirs: [build, own, scratch], depDirs: [dep] });
  const before = snapshot(s.root);
  assert.deepEqual(paths(cleanup(s.env, { now })), [done]);
  const result = cleanup(s.env, { project, now });
  assert.deepEqual(new Set(paths(result)), new Set([done, build, dep]));
  assert.deepEqual(new Set(paths(result, "c")), new Set([build, dep]));
  assert.ok(result.items.every((r) => r.bytes > 0 && r.reason && r.count > 0 && r.newest > 0));
  for (const p of [own, scratch]) has(result, `skipped: ${p} (in use by this shell)`);
  assert.equal(result.items.find((r) => r.path === dep).reason, `declared as claim-3 by ${project}`);
  assert.equal(cleanup(s.env, { project }).items.length, 0);
  const run = cli(s, ["cleanup", "--project", project, "--json"]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).items.length, 0);
  assert.deepEqual(snapshot(s.root), before);
});

test("a cache root, its main folders and what contains them are never offered, even when a project declares them", () => {
  const s = setup(), now = future(), targets = [s.ext, s.int, path.dirname(s.ext), path.join(s.ext, "builds"), path.join(s.int, "deps")];
  const build = folder(path.join(s.ext, "builds", "app"));
  fs.mkdirSync(path.join(s.int, "deps"));
  const result = cleanup(s.env, { project: claim(s, "app", { buildDirs: [build, ...targets] }), now });
  assert.deepEqual(paths(result), [build]);
  for (const target of targets) has(result, `skipped: ${target} (a cache root or one of its main folders is never moved whole)`);
});

test("a declaration never offers a folder that several projects or sessions use", () => {
  const s = setup(), now = future();
  const own = [folder(path.join(s.ext, "deps", "app")), folder(path.join(s.ext, "builds", "app"))];
  const shared = ["deps/npm", "deps/uv/wheels", "deps/huggingface", "builds/DerivedData", "builds/shell"].map((name) => folder(path.join(s.ext, name)));
  // The shell uses deps/yarn, and that is a link to another folder of the cache.
  const target = folder(path.join(s.ext, "deps", "yarn-moved"));
  fs.symlinkSync(target, path.join(s.ext, "deps", "yarn"));
  const sessions = ["builds/c-abcdef012345", "scratch/x-ABCDEF_01234"].map((name) => folder(path.join(s.int, name)));
  const result = cleanup(s.env, { project: claim(s, "app", { depDirs: [...own, ...shared, target, ...sessions] }), now });
  assert.deepEqual(new Set(paths(result)), new Set(own));
  for (const p of [...shared, target]) has(result, `skipped: ${p} (shared between projects)`);
  for (const p of sessions) has(result, `skipped: ${p} (the folder of an agent session)`);
});

test("every cache folder that env.zsh routes for all projects counts as shared", () => {
  const routed = [...fs.readFileSync(path.join(plugin, "machine", "env.zsh"), "utf8").matchAll(/\$__cd_root\/((?:deps|builds|scratch)\/[A-Za-z][\w-]*)/g)];
  assert.ok(routed.length > 15);
  for (const [, name] of routed) assert.ok(SHARED_FOLDERS.includes(name), name);
});

test("a link that the repository stores in Git gives no authority over its target", () => {
  const s = setup(), now = future(), project = repository(s, path.join(s.home, "dev", "source", "clone"));
  const victim = folder(path.join(s.ext, "builds", "victim")), mine = folder(path.join(s.ext, "builds", "mine"));
  const nested = path.join(victim, "nested");
  fs.symlinkSync(path.relative(project, victim), path.join(project, "out"));
  git(s, project, "add", "out");
  git(s, project, "commit", "-qm", "link");
  // Two ways to the same tracked link, and a link that only this checkout has.
  fs.symlinkSync("out/nested", path.join(project, "indirect"));
  fs.symlinkSync(mine, path.join(project, "own"));
  mk(path.join(project, ".clean-development.json"), '{"schemaVersion":2,"buildDirs":["out","indirect","own"]}');
  const result = cleanup(s.env, { project, now });
  assert.deepEqual(paths(result), [mine]);
  for (const p of [victim, nested]) has(result, `skipped: ${p} (reached through a link that the repository stores in Git)`);
  // The same check stands before a move.
  const c = { ...context(s.env), env: s.env };
  assert.equal(authorisedForMove({ path: mine, kind: "c" }, c, project), null);
  assert.match(authorisedForMove({ path: victim, kind: "c" }, c, project), /stores in Git/);
});

test("unknown-owner output is excluded in both storage modes", () => {
  for (const mounted of [true, false]) {
    const s = setup(mounted), root = mounted ? s.ext : s.int;
    for (const category of ["builds", "scratch"]) {
      folder(path.join(root, category, "old"));
      folder(path.join(root, category, "c-abcdef012345"));
    }
    const before = snapshot(s.root);
    assert.deepEqual(paths(cleanup(s.env, { now: future() })), []);
    assert.deepEqual(snapshot(s.root), before);
  }
});

test("completed job age uses the newest descendant at the 24-hour boundary", () => {
  const s = setup(), job = folder(path.join(s.work, "jobs", "project", "j"));
  mk(path.join(job, ".done"));
  const newest = cleanup(s.env, { now: future() }).items[0].newest;
  assert.deepEqual(paths(cleanup(s.env, { now: newest + DAY })), [job]);
  assert.deepEqual(paths(cleanup(s.env, { now: newest + DAY - 1 })), []);
});

test("an invalid or unreadable project file withholds its folders with the reason; a repaired one permits retry", () => {
  const badValues = ["{bad", "null", "[]", '{"buildDirs":"bad"}', '{"depDirs":[42]}', '{"buildDirs":[""]}', '{"buildDirs":["\\u0000"]}'];
  for (const value of badValues) {
    const s = setup(), now = future(), stale = folder(path.join(s.ext, "builds", "stale"));
    const project = claim(s, "broken", value), file = path.join(project, ".clean-development.json");
    fs.symlinkSync(stale, path.join(project, "out"));
    const job = doneJob(s, "broken"), before = snapshot(s.root), result = cleanup(s.env, { now });
    assert.deepEqual(paths(result), []);
    const reason = `skipped: worktrees, jobs and claims of ${project} (invalid .clean-development.json: `;
    assert.ok(result.skipped.some((line) => line.startsWith(reason)), result.skipped.join("\n"));
    has(result, `skipped: ${path.dirname(job)} (the project file is disabled or invalid)`);
    assert.deepEqual(paths(cleanup(s.env, { project, now })), []);
    assert.deepEqual(snapshot(s.root), before);
    fs.writeFileSync(file, '{"schemaVersion":2,"buildDirs":["out"]}');
    assert.deepEqual(paths(cleanup(s.env, { project, now })), [stale, job]);
  }
  const s = setup(), now = future(), project = claim(s, "owner", {}), file = path.join(project, ".clean-development.json");
  fs.writeFileSync(file, '{"schemaVersion":2,"buildDir":["out"]}');
  has(cleanup(s.env, { now }), `skipped: worktrees, jobs and claims of ${project} (invalid .clean-development.json: unknown key "buildDir")`);
  has(cleanup(s.env, { project, now }), `skipped: ${project} (the project file ${file} is invalid: unknown key "buildDir")`);
  fs.rmSync(file);
  fs.mkdirSync(file);
  has(cleanup(s.env, { now }), `skipped: worktrees, jobs and claims of ${project} (unreadable .clean-development.json: not a regular file)`);
});

test("a declared folder that is or holds the project's Git data is never offered", () => {
  const s = setup(), now = future(), project = path.join(s.ext, "builds", "checkout"), build = folder(path.join(project, "out"));
  git(s, project, "init", "-q", "-b", "main");
  mk(path.join(project, ".git", "own", "file"));
  fs.symlinkSync(".git", path.join(project, "whole"));
  fs.symlinkSync(path.join(".git", "own"), path.join(project, "part"));
  fs.symlinkSync(".", path.join(project, "all"));
  mk(path.join(project, ".clean-development.json"), '{"schemaVersion":2,"buildDirs":["out","whole","part","all"]}');
  const result = cleanup(s.env, { project, now });
  assert.deepEqual(paths(result), [build]);
  for (const dir of [project, path.join(project, ".git"), path.join(project, ".git", "own")]) has(result, `skipped: ${dir} (it is or holds the project's Git data)`);
});

test("claims are found in worktrees and explicit projects and resolve directory symlinks", () => {
  const s = setup(), now = future();
  const owned = folder(path.join(s.ext, "builds", "owned"));
  const project = path.join(s.work, "worktrees", "repo", "task");
  mk(path.join(project, ".clean-development.json"), JSON.stringify({ schemaVersion: 2, buildDirs: ["out"] }));
  fs.symlinkSync(owned, path.join(project, "out"));
  assert.equal(cleanup(s.env, { now }).items.length, 0);
  assert.deepEqual(paths(cleanup(s.env, { project, now })), [owned]);
  const extra = folder(path.join(s.ext, "builds", "extra"));
  const externalProject = path.join(s.root, "explicit-project");
  mk(path.join(externalProject, ".clean-development.json"), JSON.stringify({ schemaVersion: 2, buildDirs: ["out"] }));
  fs.symlinkSync(extra, path.join(externalProject, "out"));
  const result = cleanup(s.env, { project: externalProject, now });
  assert.deepEqual(paths(result), [extra]);
});

test("links inside a candidate are never followed, and fingerprints detect restored-mtime edits", async () => {
  const s = setup(), now = future();
  const item = folder(path.join(s.work, "jobs", "project", "candidate"));
  mk(path.join(item, ".done"), "");
  const outside = folder(path.join(s.root, "outside"));
  fs.symlinkSync(outside, path.join(item, "link"));
  const before = snapshot(s.root), first = cleanup(s.env, { now }), second = cleanup(s.env, { now });
  assert.equal(first.id, second.id);
  assert.deepEqual(paths(first), [item]);
  assert.equal(first.items[0].bytes, 5 + Buffer.byteLength(outside));
  assert.equal(first.items[0].count, 5);
  assert.deepEqual(snapshot(s.root), before);
  const file = path.join(item, "nested", "file"), stat = fs.statSync(file);
  await new Promise((resolve) => setTimeout(resolve, 20));
  fs.writeFileSync(file, "abcde");
  fs.utimesSync(file, stat.atime, stat.mtime);
  const changed = cleanup(s.env, { now });
  assert.equal(first.items[0].bytes, changed.items[0].bytes);
  assert.notEqual(first.id, changed.id);
});

test("a jobs folder that is a link is neither listed nor followed when it appears during apply", (t) => {
  const s = setup(), now = future(), outside = path.join(s.root, "outside");
  const first = doneJob(s, "first"), job = doneJob(s, "project"), group = path.dirname(job);
  const list = cleanup(s.env, { now });
  assert.deepEqual(paths(list), [first, job]);
  afterFirstMove(t, () => { fs.renameSync(group, outside); fs.symlinkSync(outside, group); });
  const result = applyCleanup(s.env, { id: list.id, now });
  assert.deepEqual(result.moved.map((item) => item.path), [first]);
  assert.match(result.failed[0].error, /no longer a plain directory/);
  assert.ok(fs.existsSync(path.join(outside, "done", ".done")));
  assert.ok(!fs.readFileSync(result.moved[0].manifest, "utf8").includes(JSON.stringify(job)));
  assert.deepEqual(paths(cleanup(s.env, { now })), []);
  // The same for one job in a real folder.
  fs.unlinkSync(group);
  fs.mkdirSync(group);
  fs.symlinkSync(path.join(outside, "done"), job);
  assert.deepEqual(paths(cleanup(s.env, { now })), []);
});

test("authority that is lost during an apply stops the next move with the reason", (t) => {
  const optOut = (dir) => mk(path.join(dir, ".clean-development.json"), '{"schemaVersion":2,"enabled":false}');
  const cases = {
    "a job's repository opts out": (s) => {
      const item = doneJob(s, "project");
      return { item, change: () => optOut(path.join(s.home, "dev", "source", "project")), reason: "the project file is disabled or invalid" };
    },
    "a second repository has the job's name": (s) => {
      fs.appendFileSync(s.config, 'DEV_REPO_DIRS="source admin"\n');
      fs.mkdirSync(path.join(s.home, "dev", "admin"));
      return { item: doneJob(s, "project"), change: () => fs.mkdirSync(path.join(s.home, "dev", "admin", "project")), reason: "jobs of another repository named project" };
    },
    "a repository link breaks": (s) => {
      const real = path.join(s.root, "elsewhere");
      fs.mkdirSync(real);
      fs.symlinkSync(real, path.join(s.home, "dev", "source", "linked"));
      return { item: doneJob(s, "project"), change: () => fs.renameSync(real, `${real}-away`), reason: "a repository or work folder cannot be read" };
    },
    "a worktree's primary checkout opts out": (s) => {
      const primary = repository(s, path.join(s.home, "dev", "source", "project")), item = path.join(s.work, "worktrees", "project", "task");
      git(s, primary, "worktree", "add", "-qb", "task", item);
      return { item, change: () => optOut(primary), reason: "the project file is disabled or invalid" };
    },
    "a worktree gets a commit": (s) => {
      const primary = repository(s, path.join(s.home, "dev", "source", "project")), item = path.join(s.work, "worktrees", "project", "task");
      git(s, primary, "worktree", "add", "-qb", "task", item);
      return { item, change: () => git(s, item, "commit", "-q", "--allow-empty", "-m", "new"), reason: "has commits that are not in main" };
    },
    "another project declares the folder": (s) => {
      const target = folder(path.join(s.ext, "builds", "shared-later"));
      const project = claim(s, "first", { buildDirs: [folder(path.join(s.ext, "builds", "a-first")), target] });
      return { item: target, project, change: () => claim(s, "second", { buildDirs: [path.join(target, "nested")] }), reason: "claimed by another project" };
    }
  };
  for (const [name, arrange] of Object.entries(cases)) {
    const s = setup(), now = future(), { item, project, change, reason } = arrange(s);
    if (!project) doneJob(s, "first");
    const list = cleanup(s.env, { project, now });
    assert.equal(paths(list).length, 2, `${name}: ${list.skipped.join("\n")}`);
    assert.equal(paths(list)[1], item, name);
    afterFirstMove(t, change);
    const result = applyCleanup(s.env, { id: list.id, project, now });
    t.mock.restoreAll();
    assert.equal(result.moved.length, 1, name);
    assert.deepEqual(result.failed.map((entry) => entry.path), [item], name);
    assert.ok(result.failed[0].error.includes(reason), `${name}: ${result.failed[0].error}`);
    assert.ok(fs.existsSync(item), name);
  }
});

test("a job is still checked by its repository's name when HOME lies behind a link", () => {
  const s = sim({ linkedHome: true }), c = () => ({ ...context(s.env), env: s.env });
  fs.mkdirSync(path.join(s.home, "dev", "work"), { recursive: true });
  const job = doneJob(s, "project", "done", path.join(s.realHome, "dev", "work")), item = { path: job, kind: "b" };
  assert.deepEqual(paths(cleanup(s.env, { now: future() })), [job]);
  assert.equal(authorisedForMove(item, c()), null);
  mk(path.join(s.home, "dev", "source", "project", ".clean-development.json"), '{"schemaVersion":2,"enabled":false}');
  assert.equal(authorisedForMove(item, c()), "the project file is disabled or invalid");
  assert.equal(authorisedForMove({ path: path.join(s.realHome, "dev", "source", "project"), kind: "b" }, c()), "not in a jobs folder");
});

test("jobs need a known repository, and a selected project gets the jobs of every name it has", () => {
  const s = setup(), now = future();
  const stray = folder(path.join(s.work, "jobs", "stranger", "done"));
  mk(path.join(stray, ".done"));
  const all = cleanup(s.env, { now });
  assert.deepEqual(paths(all), []);
  has(all, `skipped: ${path.dirname(stray)} (no known repository is named stranger; it must be in ~/dev/source or in a folder named in DEV_REPO_DIRS)`);
  // The repository folder holds a link with another name than its target.
  const real = repository(s, path.join(s.root, "checkout"));
  fs.symlinkSync(real, path.join(s.home, "dev", "source", "app"));
  const task = path.join(s.work, "worktrees", "app", "fix-1");
  git(s, real, "worktree", "add", "-qb", "fix-1", task);
  const job = doneJob(s, "app"), decoy = folder(path.join(s.work, "jobs", "fix-1", "done"));
  mk(path.join(decoy, ".done"));
  for (const project of [real, path.join(s.home, "dev", "source", "app"), task])
    assert.deepEqual(paths(cleanup(s.env, { project, now })), [job, task], project);
  // A project outside the repository folders goes by its own name when it is selected.
  const outside = path.join(s.root, "stranger");
  fs.mkdirSync(outside);
  assert.deepEqual(paths(cleanup(s.env, { project: outside, now })), [stray]);
});

test("a missing or unreadable repository folder stops all worktrees and jobs", () => {
  const s = setup(), now = future(), job = doneJob(s, "project"), dev = path.join(s.home, "dev");
  const build = folder(path.join(s.ext, "builds", "app")), project = claim(s, "app", { buildDirs: [build] });
  fs.appendFileSync(s.config, 'DEV_REPO_DIRS="source clients"\n');
  for (const options of [{ now }, { project, now }]) {
    const result = cleanup(s.env, options);
    assert.deepEqual(paths(result), []);
    has(result, `skipped: worktrees and jobs (the repository folder ${path.join(dev, "clients")}, named in DEV_REPO_DIRS, is missing)`);
  }
  // A link to a drive that is away.
  fs.symlinkSync(path.join(s.root, "away"), path.join(dev, "clients"));
  has(cleanup(s.env, { now }), `skipped: worktrees and jobs (unreadable ${path.join(dev, "clients")})`);
  fs.mkdirSync(path.join(s.root, "away"));
  assert.deepEqual(paths(cleanup(s.env, { now })), [job]);
  fs.symlinkSync(path.join(s.root, "gone"), path.join(dev, "source", "linked"));
  assert.deepEqual(paths(cleanup(s.env, { now })), []);
  // Only the default folder may be missing.
  const bare = setup();
  fs.renameSync(path.join(bare.home, "dev", "source"), path.join(bare.root, "source"));
  assert.deepEqual(cleanup(bare.env, { now }).skipped, []);
});

test("worktrees and jobs in an earlier work folder are still offered", () => {
  const s = setup(), now = future(), machine = path.join(s.home, "dev", "machine");
  const primary = repository(s, path.join(s.home, "dev", "source", "project")), tree = path.join(machine, "worktrees", "project", "task");
  git(s, primary, "worktree", "add", "-qb", "task", tree);
  const jobs = [doneJob(s, "project"), doneJob(s, "project", "old", machine)];
  const result = cleanup(s.env, { now });
  assert.deepEqual(new Set(paths(result)), new Set([...jobs, tree]));
  assert.ok([s.work, machine].every((dir) => result.work.includes(dir)));
  assert.ok(cleanupText(result).includes(`\nwork folder: ${machine}\n`));
});

test("a run without a usable work folder says so", () => {
  const s = setup(false), elsewhere = path.join(s.root, "elsewhere");
  fs.renameSync(s.work, elsewhere);
  fs.symlinkSync(elsewhere, s.work);
  assert.ok(cleanup(s.env, { now: future() }).skipped.some((line) => line.startsWith("skipped: worktrees and jobs (no usable work folder")));
});

const foldsCase = fs.existsSync(plugin.toUpperCase()) && fs.existsSync(plugin.toLowerCase());
test("a project path in another letter case is the same project", { skip: foldsCase ? false : "the volume distinguishes letter case" }, () => {
  const s = setup(), now = future(), build = folder(path.join(s.ext, "builds", "app"));
  const project = claim(s, "app", { buildDirs: [build] }), job = doneJob(s, "app");
  const result = cleanup(s.env, { project: path.join(path.dirname(project), "APP"), now });
  assert.deepEqual(new Set(paths(result)), new Set([build, job]));
});

test("only merged clean worktrees are listed; dirty, untracked, unmerged and recently touched are excluded", () => {
  const s = setup(), now = future(), repo = path.join(s.home, "dev", "source", "repository");
  repository(s, repo);
  function worktree(name) {
    const p = path.join(s.work, "worktrees", "repo", name);
    git(s, repo, "worktree", "add", "-q", "-b", name, p);
    return p;
  }
  const clean = worktree("merged"), dirty = worktree("dirty"), untracked = worktree("untracked"), unmerged = worktree("unmerged"), recent = worktree("recent");
  mk(path.join(dirty, "tracked"), "dirty");
  mk(path.join(untracked, "untracked"));
  mk(path.join(unmerged, "tracked"), "new commit");
  git(s, unmerged, "add", "tracked");
  git(s, unmerged, "-c", "commit.gpgsign=false", "commit", "-qm", "unmerged");
  fs.utimesSync(path.join(recent, "tracked"), new Date(now - 1000), new Date(now - 1000));
  const before = snapshot(s.root);
  assert.deepEqual(paths(cleanup(s.env, { now }), "a"), [clean]);
  assert.deepEqual(snapshot(s.root), before, "git status must not refresh worktree indices");
  assert.equal(cli(s, ["cleanup"]).status, 0);
  assert.deepEqual(snapshot(s.root), before);
});

test("the primary checkout's opt-out protects its worktree outside discovery roots", () => {
  const s = setup(), now = future(), repo = path.join(s.root, "outside-discovery");
  fs.mkdirSync(repo);
  git(s, repo, "init", "-q", "-b", "main");
  mk(path.join(repo, "tracked"), "project data");
  git(s, repo, "add", "tracked");
  git(s, repo, "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
  const worktree = path.join(s.work, "worktrees", "repo", "merged");
  git(s, repo, "worktree", "add", "-qb", "merged", worktree);
  assert.deepEqual(paths(cleanup(s.env, { now }), "a"), [], "a primary outside discovery requires explicit scope");
  const oldList = cleanup(s.env, { project: repo, now });
  assert.deepEqual(paths(oldList, "a"), [worktree]);
  mk(path.join(repo, ".clean-development.json"), '{"schemaVersion":2,"enabled":false}');
  assert.deepEqual(paths(cleanup(s.env, { project: repo, now }), "a"), []);
  assert.equal(applyCleanup(s.env, { id: oldList.id, project: repo, now }).status, 3);
  assert.equal(fs.readFileSync(path.join(worktree, "tracked"), "utf8"), "project data");
});

for (const gitDir of ["git-admin", "storage/.git"]) test(`a linked worktree with unproven primary at ${gitDir} cannot authorise a move`, () => {
  const s = setup(), now = future(), repo = path.join(s.root, "separate-checkout");
  const target = folder(path.join(s.ext, "builds", "linked"));
  fs.mkdirSync(repo);
  fs.mkdirSync(path.dirname(path.join(s.root, gitDir)), { recursive: true });
  git(s, repo, "init", "-q", "-b", "main", "--separate-git-dir", path.join(s.root, gitDir));
  mk(path.join(repo, "tracked"), "project data");
  git(s, repo, "add", "tracked");
  git(s, repo, "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
  const worktree = path.join(s.work, "worktrees", "repo", "merged");
  git(s, repo, "worktree", "add", "-qb", "merged", worktree);
  mk(path.join(repo, ".clean-development.json"), '{"schemaVersion":2,"enabled":false}');
  assert.deepEqual(paths(cleanup(s.env, { now }), "a"), []);
  fs.mkdirSync(path.join(s.home, "dev", "source"), { recursive: true });
  fs.symlinkSync(repo, path.join(s.home, "dev", "source", "primary"));
  assert.deepEqual(paths(cleanup(s.env, { now }), "a"), []);
  fs.symlinkSync(target, path.join(worktree, "out"));
  mk(path.join(worktree, ".clean-development.json"), '{"schemaVersion":2,"buildDirs":["out"]}');
  const list = cleanup(s.env, { project: worktree, now });
  assert.deepEqual(paths(list), []);
  assert.equal(applyCleanup(s.env, { project: worktree, now, id: list.id }).moved.length, 0);
  assert.equal(fs.readFileSync(path.join(target, "nested", "file"), "utf8"), "12345");
});

test("an opted-out checkout also protects jobs named by its alias", () => {
  const s = setup(), now = future(), project = claim(s, "canonical", { enabled: false });
  fs.symlinkSync(project, path.join(path.dirname(project), "alias"));
  const job = folder(path.join(s.work, "jobs", "alias", "finished"));
  mk(path.join(job, ".done"));
  assert.deepEqual(paths(cleanup(s.env, { now })), []);
  assert.ok(fs.existsSync(path.join(job, ".done")));
});

test("an unrelated invalid declaration does not block a completed scoped job", () => {
  const s = setup(), now = future();
  const project = claim(s, "owner", {});
  claim(s, "unrelated", "{invalid");
  const job = folder(path.join(s.work, "jobs", "owner", "finished"));
  mk(path.join(job, ".done"));
  const listed = cleanup(s.env, { project, now });
  assert.deepEqual(paths(listed), [job]);
  const { status, moved } = applyCleanup(s.env, { project, now, id: listed.id });
  assert.equal(status, 0);
  assert.equal(moved[0].path, job);
});

test("a second checkout alias cannot conceal an ambiguous job owner", () => {
  const s = setup(), now = future();
  fs.appendFileSync(s.config, 'DEV_REPO_DIRS="source admin"\n');
  const project = claim(s, "app", {}), admin = path.join(s.home, "dev", "admin");
  fs.mkdirSync(admin);
  const job = folder(path.join(s.work, "jobs", "app", "finished"));
  mk(path.join(job, ".done"));
  const listed = cleanup(s.env, { project, now });
  assert.deepEqual(paths(listed), [job]);
  const other = path.join(s.root, "other-checkout");
  fs.mkdirSync(other);
  fs.symlinkSync(other, path.join(admin, "aaa"));
  fs.symlinkSync(other, path.join(admin, "app"));
  assert.deepEqual(paths(cleanup(s.env, { project, now })), []);
  assert.deepEqual(paths(cleanup(s.env, { now })), []);
  assert.equal(applyCleanup(s.env, { project, now, id: listed.id }).status, 3);
  assert.equal(fs.readFileSync(path.join(job, "nested", "file"), "utf8"), "12345");
});

test("cleanup rejects invalid options without writing", () => {
  const s = setup(), before = snapshot(s.root);
  for (const args of [["--skip", "1"], ["--check"], ["--project"], ["--project", "--json"]]) {
    const run = cli(s, ["cleanup", ...args]);
    assert.equal(run.status, 2);
    assert.match(run.stderr, /unknown argument:|--project needs a value|--skip requires --apply/);
    console.log(`negative cleanup options: exit ${run.status}; ${run.stderr.trim()}`);
  }
  assert.deepEqual(snapshot(s.root), before);
});

test("enabled:false keeps claims protecting folders but never lists them under --project", () => {
  const s = setup(), now = future();
  const owned = folder(path.join(s.ext, "builds", "owned"));
  const project = claim(s, "optout", { schemaVersion: 2, enabled: false, buildDirs: [owned] });
  const result = cleanup(s.env, { project, now });
  assert.deepEqual(paths(result), []);
});

test("a link whose target is missing counts as that target wherever it stands in a list of paths", () => {
  // Links that lead to each other and end at a folder that is not there.
  const chain = (dir, length) => {
    const names = Array.from({ length }, (_, i) => path.join(dir, `link-${i}`));
    fs.mkdirSync(dir, { recursive: true });
    names.forEach((name, i) => fs.symlinkSync(names[i + 1] ?? path.join(dir, "gone"), name));
    return names[0];
  };
  const preview = (change) => {
    const s = setup(), now = future(), job = doneJob(s, "project");
    change(s);
    const result = cleanup(s.env, { now });
    assert.deepEqual(result.items.map((item) => item.path), [job]);
    return result.skipped;
  };
  const plain = preview(() => {});
  for (const length of [1, 5]) {
    const internal = (s) => { fs.rmdirSync(s.int); fs.symlinkSync(chain(path.join(s.root, "links"), length), s.int); };
    assert.deepEqual(preview(internal), plain, `${length} links, internal root`);
    // The variables of a running session, in every order.
    for (const order of [[0, 1, 2], [1, 2, 0], [2, 0, 1]]) assert.deepEqual(preview((s) => {
      const values = [chain(path.join(s.root, "links"), length), path.join(s.root, "other"), path.join(s.root, "another")];
      ["CLEAN_DEV_BUILDS", "CLEAN_DEV_SCRATCH", "CLEAN_DEVELOPMENT_SCRATCH_ROOT"].forEach((name, i) => { s.env[name] = values[order[i]]; });
    }), plain, `${length} links, order ${order}`);
  }
  const s = setup(), link = chain(path.join(s.root, "links"), 5), gone = path.join(s.root, "links/gone");
  assert.deepEqual([link, s.root, link].map(realPath), [gone, s.root, gone]);
  // A real loop and too long a chain are still refused.
  fs.symlinkSync("loop", path.join(s.root, "loop"));
  for (const item of [path.join(s.root, "loop"), chain(path.join(s.root, "long"), 60)]) assert.throws(() => realPath(item), { code: "ELOOP" });
});

test("the snapshot that proves a preview read-only misses only the scan lock", () => {
  const s = setup(), state = path.join(s.home, "dev/machine/state/clean-development"), log = mk(path.join(state, "hook.log"), "one\n");
  mk(path.join(state, "installations/1/receipt.json"), "{}");
  const before = snapshot(s.root), same = () => assert.deepEqual(snapshot(s.root), before);
  mk(path.join(state, "scan.lock"), "{}"); same();
  fs.unlinkSync(path.join(state, "scan.lock")); same();
  // Everything else counts: another file, a changed one, a removed one, and one with the name of the lock elsewhere.
  for (const change of [() => mk(path.join(state, "new")), () => fs.writeFileSync(log, "two\n"), () => fs.unlinkSync(path.join(state, "installations/1/receipt.json")),
    () => mk(path.join(s.home, "scan.lock"))]) {
    const earlier = snapshot(s.root);
    change();
    assert.notDeepEqual(snapshot(s.root), earlier, String(change));
  }
});
