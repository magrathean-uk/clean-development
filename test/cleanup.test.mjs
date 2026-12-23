import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { cli, mk } from "./helpers.mjs";
import { DAY, future, setup, folder, claim, paths, snapshot, git } from "./support/cleanup-fixtures.mjs";
import { cleanup, cleanupText } from "../runtime/lib/cleanup.mjs";
import { applyCleanup } from "../runtime/lib/apply.mjs";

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

test("cleanup lists completed jobs and project claims; excludes aggregates, own paths and recent items", () => {
  const s = setup(), now = future();
  const done = folder(path.join(s.work, "jobs", "project", "done"));
  mk(path.join(done, ".done"));
  folder(path.join(s.work, "jobs", "project", "running"));
  const build = folder(path.join(s.ext, "builds", "project"));
  const dep = folder(path.join(s.ext, "deps", "project"));
  const own = folder(path.join(s.ext, "builds", "own"));
  const scratch = folder(path.join(s.ext, "scratch", "own"));
  Object.assign(s.env, { CLEAN_DEV_BUILDS: own, CLEAN_DEV_SCRATCH: scratch });
  const project = claim(s, "project", { buildDirs: [build, own], depDirs: [dep, s.ext, path.join(s.ext, "builds"), path.join(s.ext, "deps")] });
  const before = snapshot(s.root);
  assert.deepEqual(paths(cleanup(s.env, { now })), [done]);
  const result = cleanup(s.env, { project, now });
  assert.deepEqual(new Set(paths(result)), new Set([done, build, dep]));
  assert.deepEqual(new Set(paths(result, "c")), new Set([build, dep]));
  assert.ok(result.items.every((r) => r.bytes > 0 && r.reason && r.count > 0 && r.newest > 0));
  assert.match(cleanupText(result), /list: [0-9a-f]{12}$/);
  assert.equal(cleanup(s.env, { project }).items.length, 0);
  const run = cli(s, ["cleanup", "--project", project, "--json"]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).items.length, 0);
  assert.deepEqual(snapshot(s.root), before);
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
  const s = setup(), job = folder(path.join(s.work, "jobs", "p", "j"));
  mk(path.join(job, ".done"));
  const newest = cleanup(s.env, { now: future() }).items[0].newest;
  assert.deepEqual(paths(cleanup(s.env, { now: newest + DAY })), [job]);
  assert.deepEqual(paths(cleanup(s.env, { now: newest + DAY - 1 })), []);
});

test("malformed or unreadable claims suppress every d/e row and a repaired claim permits retry", () => {
  const badValues = ["{bad", "null", "[]", '{"buildDirs":"bad"}', '{"depDirs":[42]}', '{"buildDirs":[""]}', '{"buildDirs":["\\u0000"]}'];
  for (const value of badValues) {
    const s = setup(), now = future();
    folder(path.join(s.ext, "builds", "stale"));
    folder(path.join(s.int, "builds", "stale"));
    const project = claim(s, "broken", value), file = path.join(project, ".clean-development.json");
    const before = snapshot(s.root), result = cleanup(s.env, { now });
    assert.equal(result.items.length, 0);
    assert.deepEqual(result.skipped, [`unknown-owner: skipped (unreadable claim ${file})`]);
    console.log(`negative ownership: ${result.skipped[0]}`);
    const run = cli(s, ["cleanup"]);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /unknown-owner: skipped \(unreadable claim /);
    assert.deepEqual(snapshot(s.root), before);
    fs.writeFileSync(file, '{"schemaVersion":2,"buildDirs":[]}');
    assert.equal(cleanup(s.env, { now }).items.length, 0);
  }
  const s = setup();
  folder(path.join(s.ext, "builds", "stale"));
  folder(path.join(s.int, "builds", "stale"));
  const p = claim(s, "unreadable", {}), file = path.join(p, ".clean-development.json");
  fs.rmSync(file);
  fs.mkdirSync(file); // EISDIR is reliably unreadable as a claim, including privileged test users.
  assert.match(cleanupText(cleanup(s.env, { now: future() })), /unknown-owner: skipped/);
  assert.equal(cleanup(s.env, { now: future() }).items.length, 0);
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
  assert.deepEqual(paths(result, "c"), [extra]);
  assert.equal(paths(result, "d").length, 0);
});

test("symlinks are never followed, missing claim targets protect containers, fingerprints detect restored-mtime edits", async () => {
  const s = setup(), now = future();
  const item = folder(path.join(s.work, "jobs", "project", "candidate"));
  mk(path.join(item, ".done"), "");
  const outside = folder(path.join(s.root, "outside"));
  fs.symlinkSync(outside, path.join(item, "link"));
  fs.mkdirSync(path.join(s.ext, "builds"), { recursive: true });
  fs.symlinkSync(outside, path.join(s.ext, "builds", "symlink-item"));
  const contains = folder(path.join(s.ext, "builds", "contains-missing"));
  claim(s, "missing", { buildDirs: [path.join(contains, "missing")] });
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

test("only merged clean worktrees are listed; dirty, untracked, unmerged and recently touched are excluded", () => {
  const s = setup(), now = future(), repo = path.join(s.home, "dev", "source", "repository");
  fs.mkdirSync(repo, { recursive: true });
  git(s, repo, "init", "-q", "-b", "main");
  mk(path.join(repo, "tracked"), "original");
  git(s, repo, "add", "tracked");
  git(s, repo, "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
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
  const project = claim(s, "app", {});
  const job = folder(path.join(s.work, "jobs", "app", "finished"));
  mk(path.join(job, ".done"));
  const listed = cleanup(s.env, { project, now });
  assert.deepEqual(paths(listed), [job]);
  const other = path.join(s.root, "other-checkout"), admin = path.join(s.home, "dev", "admin");
  fs.mkdirSync(other);
  fs.mkdirSync(admin);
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
