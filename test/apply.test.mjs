import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { cli, mk } from "./helpers.mjs";
import { future, setup, folder, claim, paths, snapshot, git, futureCli } from "./support/cleanup-fixtures.mjs";
import { cleanup } from "../runtime/lib/cleanup.mjs";
import { applyCleanup, applyText } from "../runtime/lib/apply.mjs";

test("an opt-out added after apply rescan prevents the individual move", (t) => {
  const s = setup(), now = future();
  const target = folder(path.join(s.ext, "builds", "owned"));
  const project = claim(s, "owner", { buildDirs: [target] });
  const list = cleanup(s.env, { project, now });
  assert.deepEqual(paths(list), [target]);
  const configFile = path.join(project, ".clean-development.json");
  const originalFsync = fs.fsyncSync;
  let changed = false;
  t.mock.method(fs, "fsyncSync", (fd) => {
    if (!changed) {
      changed = true;
      const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
      config.enabled = false;
      fs.writeFileSync(configFile, JSON.stringify(config));
    }
    return originalFsync(fd);
  });
  const result = applyCleanup(s.env, { project, now, id: list.id });
  assert.equal(result.moved.length, 0);
  assert.ok(fs.existsSync(path.join(target, "nested", "file")));
});

function assertApplyContained(s, result) {
  for (const item of result.moved || []) for (const key of ["destination", "manifest"]) {
    for (const target of [path.resolve(item[key]), fs.realpathSync(item[key])]) {
      const relative = path.relative(s.root, target);
      assert.ok(relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative), `${key} escapes fixture: ${target}`);
    }
  }
  return result;
}

function apply(s, options) {
  return assertApplyContained(s, applyCleanup(s.env, options));
}

test("apply containment assertions reject destinations and manifests outside the fixture", () => {
  const s = setup();
  for (const key of ["destination", "manifest"]) {
    const moved = { destination: s.home, manifest: s.home, [key]: path.dirname(s.root) };
    assert.throws(() => assertApplyContained(s, { moved: [moved] }), new RegExp(`${key} escapes fixture`));
    console.log(`negative containment: ${key} escapes fixture`);
  }
});

test("apply CLI moves two volumes separately, skips rows, records manifests and reports actual free space", () => {
  const s = futureCli(setup());
  const external = folder(path.join(s.ext, "builds", "same-name"));
  const internal = folder(path.join(s.int, "builds", "same-name"));
  const skipped = folder(path.join(s.ext, "scratch", "skip"));
  const project = claim(s, "project", { buildDirs: [external, internal, skipped] });
  const preview = cli(s, ["cleanup", "--project", project, "--json"]);
  assert.equal(preview.status, 0, preview.stderr);
  const list = JSON.parse(preview.stdout), row = list.items.findIndex((item) => item.path === skipped) + 1;
  const run = cli(s, ["cleanup", "--project", project, "--apply", list.id, "--skip", String(row), "--json"]);
  assert.equal(run.status, 0, run.stderr);
  const result = assertApplyContained(s, JSON.parse(run.stdout));
  assert.equal(result.moved.length, 2);
  assert.equal(result.bytes, 10);
  assert.equal(result.volumes.length, 2);
  assert.ok(fs.existsSync(skipped));
  for (const item of result.moved) {
    const volume = item.path === external ? s.vol : s.home;
    const trash = item.path === external ? path.join(s.vol, ".Trashes", String(process.getuid())) : path.join(s.home, ".Trash");
    assert.ok(item.destination.startsWith(trash + path.sep));
    assert.match(path.basename(path.dirname(item.destination)), /^clean-development-\d{8}T\d{6}\.\d{3}Z-/);
    assert.equal(fs.existsSync(item.path), false);
    assert.equal(fs.readFileSync(path.join(item.destination, "nested", "file"), "utf8"), "12345");
    assert.deepEqual(fs.readFileSync(item.manifest, "utf8").trimEnd().split("\n"), [`${JSON.stringify(item.path)}\t${item.bytes}\t${item.reason}`]);
    const actual = fs.statfsSync(volume), reported = result.volumes.find((v) => v.path === volume);
    assert.equal(reported.bytes, 5);
    assert.ok(Number.isFinite(reported.free));
    assert.ok(Math.abs(reported.free - Number(actual.bavail) * Number(actual.bsize)) < 64 * 1024 * 1024);
  }
  const text = applyText(result);
  assert.match(text, /^moved: 2 items, 10 B\n/);
  assert.equal(text.split("\n").filter((line) => line.startsWith("free:")).length, 2);
  for (const item of result.moved) {
    assert.ok(text.includes(`original: ${item.path}\n`));
    assert.ok(text.includes(`Trash: ${item.destination}\n`));
    assert.ok(text.includes(`manifest: ${item.manifest}\n`));
  }
  assert.match(text, /move the folder from Trash back to its original path/);
  assert.match(text, /Space returns when the Trash is emptied/);
  const empty = JSON.parse(cli(s, ["cleanup", "--project", project, "--json"]).stdout);
  const before = snapshot(s.root);
  const textRun = cli(s, ["cleanup", "--project", project, "--apply", empty.id, "--skip", "1"]);
  assert.equal(textRun.status, 0, textRun.stderr);
  assert.match(textRun.stdout, /^moved: 0 items, 0 B\n/);
  assert.match(textRun.stdout, /^skipped by request: 1 item$/m);
  assert.doesNotMatch(textRun.stdout, /No candidates/);
  assert.deepEqual(snapshot(s.root), before);
  const emptyProject = claim(s, "empty", {});
  const emptyList = JSON.parse(cli(s, ["cleanup", "--project", emptyProject, "--json"]).stdout);
  const emptyRun = cli(s, ["cleanup", "--project", emptyProject, "--apply", emptyList.id]);
  assert.equal(emptyRun.status, 0, emptyRun.stderr);
  assert.match(emptyRun.stdout, /No candidates were selected/);
  assert.doesNotMatch(emptyRun.stdout, /skipped by request/);

  const original = text.split("\n").find((line) => line.startsWith("original: ")).slice("original: ".length);
  const destination = text.split("\n").find((line) => line.startsWith("Trash: ")).slice("Trash: ".length);
  fs.renameSync(destination, original);
  assert.equal(fs.readFileSync(path.join(original, "nested", "file"), "utf8"), "12345");
});

test("missing and mismatched ids refuse with exit 3 and no writes", () => {
  const s = futureCli(setup());
  folder(path.join(s.ext, "builds", "item"));
  const before = snapshot(s.root);
  for (const args of [["--apply"], ["--apply", "wrong"], ["--apply", "0123456789ab"]]) {
    const run = cli(s, ["cleanup", ...args]);
    assert.equal(run.status, 3, run.stderr);
    assert.match(run.stderr, /cleanup refused:/);
    assert.doesNotMatch(run.stderr, /\b[0-9a-f]{12}\b/, "a refusal must not hand out an ID that nobody has reviewed");
    console.log(`negative approval: exit ${run.status}; ${run.stderr.trim()}`);
    assert.deepEqual(snapshot(s.root), before);
  }
});

test("an added file or same-size nested rewrite with restored mtime refuses the entire apply; relisting permits retry", async () => {
  for (const edit of ["added", "rewritten"]) {
    const s = futureCli(setup()), item = folder(path.join(s.work, "jobs", "project", "item"));
    const other = folder(path.join(s.work, "jobs", "project", "other"));
    mk(path.join(item, ".done")); mk(path.join(other, ".done"));
    const first = JSON.parse(cli(s, ["cleanup", "--json"]).stdout);
    const file = path.join(item, "nested", "file"), stat = fs.statSync(file);
    await new Promise((resolve) => setTimeout(resolve, 20));
    if (edit === "added") mk(path.join(item, "added"), "new");
    else { fs.writeFileSync(file, "abcde"); fs.utimesSync(file, stat.atime, stat.mtime); }
    const before = snapshot(s.root), refused = cli(s, ["cleanup", "--apply", first.id]);
    assert.equal(refused.status, 3, refused.stderr);
    console.log(`negative ${edit}: exit ${refused.status}; ${refused.stderr.trim()}`);
    assert.deepEqual(snapshot(s.root), before);
    const next = JSON.parse(cli(s, ["cleanup", "--json"]).stdout);
    assert.notEqual(first.id, next.id);
    const retry = cli(s, ["cleanup", "--apply", next.id, "--json"]);
    assert.equal(retry.status, 0, retry.stderr);
    const applied = assertApplyContained(s, JSON.parse(retry.stdout));
    assert.match(applyText(applied), /^moved: 2 items, /);
  }
});

test("skip validates comma delimiters, positive in-range distinct integers before any writes", () => {
  const s = setup(), now = future();
  const one = folder(path.join(s.work, "jobs", "project", "one"));
  const two = folder(path.join(s.work, "jobs", "project", "two"));
  mk(path.join(one, ".done")); mk(path.join(two, ".done"));
  const list = cleanup(s.env, { now }), before = snapshot(s.root);
  for (const skip of ["", "0", "-1", "1,", ",1", "1,,2", "1 2", "1.5", "01", "3", "1,1", "9007199254740992"]) {
    assert.throws(() => apply(s, { id: list.id, now, skip }), /--skip/);
    assert.deepEqual(snapshot(s.root), before);
  }
  const result = apply(s, { id: list.id, now, skip: "2,1" });
  assert.equal(result.status, 0);
  assert.equal(result.moved.length, 0);
  assert.deepEqual(snapshot(s.root), before);
  console.log("negative skip: --skip needs comma-separated row numbers; invalid --skip row: 3");
});

test("cross-device and permission rename failures retain originals, copy nothing and permit retry", (t) => {
  for (const code of ["EXDEV", "EACCES"]) {
    const s = setup(), now = future();
    const item = folder(path.join(s.work, "jobs", "project", "item"));
    const other = folder(path.join(s.work, "jobs", "project", "other"));
    mk(path.join(item, ".done")); mk(path.join(other, ".done"));
    const list = cleanup(s.env, { now });
    const originalRename = fs.renameSync;
    const mock = t.mock.method(fs, "renameSync", (from, to) => {
      if (from === item) throw Object.assign(new Error(code), { code });
      return originalRename(from, to);
    });
    const result = apply(s, { id: list.id, now });
    mock.mock.restore();
    assert.equal(result.status, 1);
    assert.deepEqual(result.failed, [{ path: item, error: code }]);
    assert.ok(fs.existsSync(item));
    assert.equal(fs.existsSync(other), false);
    assert.deepEqual(result.moved.map((r) => r.path), [other]);
    const group = path.dirname(result.moved[0].destination);
    assert.deepEqual(fs.readdirSync(group).sort(), [path.basename(result.moved[0].destination), "MANIFEST.txt"].sort());
    const manifest = fs.readFileSync(path.join(group, "MANIFEST.txt"), "utf8");
    assert.equal(manifest.split("\n").filter(Boolean).length, 1);
    assert.ok(!manifest.includes(JSON.stringify(item)));
    const text = applyText(result);
    assert.ok(text.includes(`original: ${other}\n`));
    assert.ok(text.includes(`Trash: ${result.moved[0].destination}\n`));
    assert.ok(text.includes(`manifest: ${result.moved[0].manifest}\n`));
    assert.ok(text.includes(`error: ${item} (${code})`));
    console.log(`negative rename: ${applyText(result).split("\n").at(-1)}`);
    const retry = apply(s, { id: cleanup(s.env, { now }).id, now });
    assert.equal(retry.status, 0);
    assert.equal(retry.moved[0].path, item);
    assert.notEqual(path.dirname(retry.moved[0].destination), group);
  }
});

test("redirected Trash and manifest write failures prevent moves and can be retried", (t) => {
  const s = setup(), now = future(), item = folder(path.join(s.work, "jobs", "project", "item"));
  mk(path.join(item, ".done"));
  const elsewhere = path.join(s.root, "elsewhere");
  fs.mkdirSync(elsewhere);
  fs.symlinkSync(elsewhere, path.join(s.home, ".Trash"));
  const id = cleanup(s.env, { now }).id;
  const unsafe = apply(s, { id, now });
  assert.equal(unsafe.status, 1);
  assert.match(unsafe.failed[0].error, /unsafe Trash directory/);
  assert.ok(fs.existsSync(item));
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  fs.renameSync(path.join(s.home, ".Trash"), path.join(s.home, "redirected-trash"));
  const mock = t.mock.method(fs, "writeSync", () => { throw Object.assign(new Error("full"), { code: "ENOSPC" }); });
  const full = apply(s, { id, now });
  mock.mock.restore();
  assert.equal(full.status, 1);
  assert.equal(full.failed[0].error, "ENOSPC");
  assert.ok(fs.existsSync(item));
  console.log(`negative manifest: ${applyText(full).split("\n").at(-1)}`);
  assert.equal(apply(s, { id, now }).status, 0);
});

test("worktree move and restore preserves status, branch and an unavailable sibling", () => {
  for (const mounted of [true, false]) {
    const s = setup(mounted), now = future(), repo = path.join(s.home, "dev", "source", "repo");
    fs.mkdirSync(repo, { recursive: true });
    git(s, repo, "init", "-q", "-b", "main");
    mk(path.join(repo, "tracked"), "original fixture bytes\n");
    git(s, repo, "add", "tracked");
    git(s, repo, "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
    const item = path.join(s.work, "worktrees", "repo", "merged");
    const sibling = path.join(s.root, "sibling"), absent = path.join(s.root, "offline-sibling");
    git(s, repo, "worktree", "add", "-q", "-b", "merged", item);
    git(s, repo, "worktree", "add", "-q", "-b", "sibling", sibling);
    fs.renameSync(sibling, absent);
    const id = cleanup(s.env, { now }).id, result = apply(s, { id, now });
    assert.equal(result.status, 0, JSON.stringify(result.failed));
    assert.equal(result.moved.length, 1);
    const moved = result.moved[0].destination;
    assert.match(applyText(result), /git -C "<Trash path>" worktree move/);
    assert.equal(fs.readFileSync(path.join(moved, "tracked"), "utf8"), "original fixture bytes\n");
    assert.equal(git(s, moved, "status", "--porcelain"), "");
    assert.equal(git(s, moved, "symbolic-ref", "--short", "HEAD"), "merged");
    assert.ok(git(s, repo, "worktree", "list", "--porcelain").includes(`worktree ${sibling}\n`));
    git(s, moved, "worktree", "move", moved, item);
    fs.renameSync(absent, sibling);
    assert.equal(git(s, item, "status", "--porcelain"), "");
    assert.equal(git(s, item, "symbolic-ref", "--short", "HEAD"), "merged");
    assert.equal(git(s, sibling, "status", "--porcelain"), "");
    assert.equal(git(s, sibling, "symbolic-ref", "--short", "HEAD"), "sibling");
    assert.equal(fs.readFileSync(path.join(item, "tracked"), "utf8"), "original fixture bytes\n");
  }
});

test("worktree keep marker added after approval retracts its manifest entry", (t) => {
  const s = setup(), now = future(), repo = path.join(s.home, "dev", "source", "repo");
  fs.mkdirSync(repo, { recursive: true });
  git(s, repo, "init", "-q", "-b", "main");
  mk(path.join(repo, "tracked"));
  git(s, repo, "add", "tracked");
  git(s, repo, "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
  const item = path.join(s.work, "worktrees", "repo", "merged");
  git(s, repo, "worktree", "add", "-q", "-b", "merged", item);
  const id = cleanup(s.env, { now }).id;
  const fsync = fs.fsyncSync;
  let added = false;
  t.mock.method(fs, "fsyncSync", (fd) => {
    fsync(fd);
    if (!added) { added = true; mk(path.join(item, ".clean-development-keep")); }
  });
  const result = apply(s, { id, now });
  assert.equal(result.status, 1);
  assert.equal(result.moved.length, 0);
  assert.match(result.failed[0].error, /candidate changed/);
  assert.ok(fs.existsSync(path.join(item, ".clean-development-keep")));
  const trash = path.join(s.home, ".Trash");
  const [dir] = fs.readdirSync(trash);
  assert.equal(fs.readFileSync(path.join(trash, dir, "MANIFEST.txt"), "utf8"), "");
  assert.ok(git(s, repo, "worktree", "list", "--porcelain").includes(`worktree ${item}\n`));
});

test("worktree failure after a Git move retains the recovery manifest", () => {
  const s = setup(), now = future(), repo = path.join(s.home, "dev", "source", "repo");
  fs.mkdirSync(repo, { recursive: true });
  git(s, repo, "init", "-q", "-b", "main");
  mk(path.join(repo, "tracked"));
  git(s, repo, "add", "tracked");
  git(s, repo, "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
  const item = path.join(s.work, "worktrees", "repo", "merged");
  git(s, repo, "worktree", "add", "-q", "-b", "merged", item);
  const id = cleanup(s.env, { now }).id;
  const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
  assert.ok(path.isAbsolute(realGit));
  const bin = path.join(s.root, "bin");
  const shim = mk(path.join(bin, "git"), `#!/bin/sh\n${JSON.stringify(realGit)} "$@"\nresult=$?\ncase " $* " in *" worktree move "*) [ "$result" = 0 ] && exit 9;; esac\nexit "$result"\n`);
  fs.chmodSync(shim, 0o755);
  const previous = process.env.PATH;
  process.env.PATH = `${bin}:${previous}`;
  let result;
  try { result = apply(s, { id, now }); } finally { process.env.PATH = previous; }
  assert.equal(result.status, 1);
  assert.equal(result.moved.length, 1);
  const moved = result.moved[0];
  assert.match(result.failed[0].error, /git worktree move failed/);
  const text = applyText(result);
  assert.match(text, /^moved: 1 item, [^\n]+\nerrors reported: 1\n/);
  assert.ok(text.includes(`Trash: ${moved.destination}\n`));
  assert.ok(text.includes(`error: ${item} (git worktree move failed`));
  assert.ok(fs.readFileSync(moved.manifest, "utf8").includes(JSON.stringify(item)));
  assert.equal(git(s, moved.destination, "status", "--porcelain"), "");
  git(s, moved.destination, "worktree", "move", moved.destination, item);
  assert.equal(git(s, item, "status", "--porcelain"), "");
});
