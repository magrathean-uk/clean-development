import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { cli, mk, runtime } from "./helpers.mjs";
import { future, setup, folder, claim, paths, snapshot, git, futureCli } from "./support/cleanup-fixtures.mjs";
import { cleanup } from "../runtime/lib/cleanup.mjs";
import { applyCleanup, applyText } from "../runtime/lib/apply.mjs";
import { VERSION } from "../runtime/lib/conf.mjs";
import { formatBytes } from "../runtime/lib/format.mjs";

// The manifest without its explanation: one array of columns for each line.
const records = (manifest) => fs.readFileSync(manifest, "utf8").split("\n").filter((line) => line && !line.startsWith("# ")).map((line) => line.split("\t"));
const moveLine = (item, name) => ["move", JSON.stringify(item.path), JSON.stringify(name), item.kind, String(item.bytes), item.reason];
const movedLine = (name) => ["moved", JSON.stringify(name)];
const homeTrash = (s) => path.join(s.home, ".Trash");
const driveTrash = (s) => path.join(s.vol, ".Trashes", String(process.getuid()));
const manifests = (trash) => fs.readdirSync(trash).map((dir) => path.join(trash, dir, "MANIFEST.txt"));
function doneJob(s, name) {
  const job = folder(path.join(s.work, "jobs", "project", name));
  mk(path.join(job, ".done"));
  return job;
}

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
  assert.equal(result.allocated, result.moved[0].allocated + result.moved[1].allocated);
  assert.equal(result.volumes.length, 2);
  assert.ok(fs.existsSync(skipped));
  for (const item of result.moved) {
    const volume = item.path === external ? s.vol : s.home;
    const trash = item.path === external ? driveTrash(s) : homeTrash(s);
    assert.ok(item.destination.startsWith(trash + path.sep));
    assert.match(path.basename(path.dirname(item.destination)), /^clean-development-\d{8}T\d{6}\.\d{3}Z-/);
    assert.deepEqual(fs.readdirSync(item.path), []);
    assert.equal(fs.readFileSync(path.join(item.destination, "nested", "file"), "utf8"), "12345");
    const name = path.basename(item.destination), manifest = fs.readFileSync(item.manifest, "utf8");
    assert.deepEqual(records(item.manifest), [moveLine(item, name), movedLine(name)]);
    assert.ok(manifest.startsWith(`# clean-development ${VERSION}: `), manifest);
    assert.match(manifest, /^# .*\bmv "/m);
    assert.match(manifest, /^# .*\bgit -C "[^"]+" worktree move "/m);
    const actual = fs.statfsSync(volume), reported = result.volumes.find((v) => v.path === volume);
    assert.equal(reported.bytes, 5);
    assert.equal(reported.allocated, item.allocated);
    assert.ok(Number.isFinite(reported.free));
    assert.ok(Math.abs(reported.free - Number(actual.bavail) * Number(actual.bsize)) < 64 * 1024 * 1024);
  }
  const text = applyText(result);
  assert.ok(text.startsWith(`moved: 2 items, ${formatBytes(result.allocated)}\n`), text);
  assert.equal(text.split("\n").filter((line) => line.startsWith("free:")).length, 2);
  for (const item of result.moved) {
    assert.ok(text.includes(`original: ${item.path}\n`));
    assert.ok(text.includes(`Trash: ${item.destination}\n`));
    assert.ok(text.includes(`manifest: ${item.manifest}\n`));
  }
  assert.match(text, /move the folder from Trash back to its original path/);
  assert.match(text, /look at the original path first\. If an empty folder is there, remove it with rmdir\./);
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
  fs.rmdirSync(original);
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
    const name = path.basename(result.moved[0].destination);
    assert.deepEqual(records(path.join(group, "MANIFEST.txt")), [moveLine(result.moved[0], name), movedLine(name)]);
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

test("redirected Trash and manifest write failures prevent moves, are reported once and can be retried", (t) => {
  const s = setup(), now = future(), item = doneJob(s, "item"), other = doneJob(s, "other"), trash = homeTrash(s);
  const elsewhere = path.join(s.root, "elsewhere");
  fs.mkdirSync(elsewhere);
  fs.symlinkSync(elsewhere, trash);
  const id = cleanup(s.env, { now }).id;
  const unsafe = apply(s, { id, now });
  assert.equal(unsafe.status, 1);
  const later = "the Trash of this volume cannot be used, see above";
  assert.deepEqual(unsafe.failed, [{ path: item, error: `cannot use the Trash at ${trash}: unsafe Trash directory: ${trash}` }, { path: other, error: later }]);
  assert.ok(fs.existsSync(item));
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  fs.renameSync(trash, path.join(s.home, "redirected-trash"));
  const mock = t.mock.method(fs, "writeSync", () => { throw Object.assign(new Error("full"), { code: "ENOSPC" }); });
  const full = apply(s, { id, now });
  mock.mock.restore();
  assert.equal(full.status, 1);
  assert.deepEqual(full.failed, [{ path: item, error: `cannot use the Trash at ${trash}: ENOSPC` }, { path: other, error: later }]);
  assert.ok(fs.existsSync(item) && fs.existsSync(other));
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

test("a run for a project that is itself a worktree in the list moves every approved row", () => {
  const s = setup(), now = future(), repo = path.join(s.home, "dev", "source", "repo");
  mk(path.join(repo, "tracked"));
  git(s, repo, "init", "-q", "-b", "main");
  git(s, repo, "add", "tracked");
  git(s, repo, "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
  const trees = ["one", "two", "three"].map((name) => path.join(s.work, "worktrees", "repo", name)).sort();
  for (const tree of trees) git(s, repo, "worktree", "add", "-q", "-b", path.basename(tree), tree);
  const { id, items } = cleanup(s.env, { project: trees[0], now });
  assert.deepEqual(items.map((item) => item.path), trees);
  const result = apply(s, { id, project: trees[0], now, skip: "2" });
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.moved.map((item) => [item.path, path.basename(item.destination)]), [[trees[2], "3-two"], [trees[0], "1-one"]]);
});

test("worktree keep marker added after approval leaves no manifest entry", (t) => {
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
  assert.deepEqual(manifests(homeTrash(s)).map(records), [[]]);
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
  const name = path.basename(moved.destination);
  assert.deepEqual(records(moved.manifest), [moveLine(moved, name), movedLine(name)]);
  assert.equal(git(s, moved.destination, "status", "--porcelain"), "");
  git(s, moved.destination, "worktree", "move", moved.destination, item);
  assert.equal(git(s, item, "status", "--porcelain"), "");
});

test("an apply that is killed has said where its manifest is, and the manifest says what moved", () => {
  // at: killed after the first move is complete, or after the second item's line is written and before its rename.
  for (const at of ["between", "before rename"]) {
    const s = setup(), now = future(), one = doneJob(s, "one"), two = doneJob(s, "two"), list = cleanup(s.env, { now });
    const script = `import fs from "node:fs";
import { applyCleanup } from ${JSON.stringify(pathToFileURL(path.join(runtime, "lib", "apply.mjs")).href)};
const die = () => process.kill(process.pid, "SIGKILL"), rename = fs.renameSync;
fs.renameSync = (from, to) => { if (from === ${JSON.stringify(two)}) die(); return rename(from, to); };
applyCleanup(process.env, { id: ${JSON.stringify(list.id)}, now: ${now}, onProgress: (event) => {
  fs.writeSync(2, JSON.stringify(event) + "\\n");
  if (event.type === "moved" && ${at === "between"}) die();
} });`;
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: s.root, env: s.env, encoding: "utf8", timeout: 15000 });
    assert.equal(run.signal, "SIGKILL", run.stderr);
    const [manifest] = manifests(homeTrash(s)), group = path.dirname(manifest);
    assert.deepEqual(run.stderr.trim().split("\n").map((line) => JSON.parse(line)),
      [{ type: "manifest", path: manifest }, { type: "moved", path: one, destination: path.join(group, "1-one") }]);
    const open = at === "between" ? [] : [moveLine(list.items[1], "2-two")];
    assert.deepEqual(records(manifest), [moveLine(list.items[0], "1-one"), movedLine("1-one"), ...open]);
    assert.ok(!fs.existsSync(one) && fs.existsSync(path.join(group, "1-one", ".done")));
    assert.ok(fs.existsSync(path.join(two, ".done")) && !fs.existsSync(path.join(group, "2-two")));
  }
});

test("the manifest gives the reason of the list, also when a name in it had to be made visible", () => {
  const s = setup(), now = future(), project = claim(s, "app", {}), build = folder(path.join(s.ext, "builds", "app"));
  fs.symlinkSync(build, path.join(project, "o\u202eut"));
  mk(path.join(project, ".clean-development.json"), JSON.stringify({ schemaVersion: 2, buildDirs: ["o\u202eut"] }));
  const { id, items } = cleanup(s.env, { project, now });
  assert.ok(items[0].reason.includes("o\\u202eut"), items[0].reason);
  const [moved] = apply(s, { id, project, now }).moved;
  const line = fs.readFileSync(moved.manifest, "utf8").split("\n").find((text) => text.startsWith("move\t"));
  assert.equal(line.split("\t").at(-1), items[0].reason);
});

test("a project can build again through its link after its declared folder was moved", (t) => {
  const s = setup(), now = future(), target = folder(path.join(s.ext, "builds", "owned"));
  fs.chmodSync(target, 0o750);
  const project = claim(s, "owner", { buildDirs: [target] }), link = path.join(project, "claim-0");
  const result = apply(s, { project, now, id: cleanup(s.env, { project, now }).id });
  assert.equal(result.status, 0, JSON.stringify(result.failed));
  assert.equal(fs.statSync(target).mode & 0o7777, 0o750);
  fs.mkdirSync(path.join(link, "debug"));
  assert.deepEqual(fs.readdirSync(target), ["debug"]);
  // Without the empty folder the item has still moved, and the result says both.
  const id = cleanup(s.env, { project, now }).id, mkdir = fs.mkdirSync;
  t.mock.method(fs, "mkdirSync", (p, ...rest) => {
    if (p === target) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return mkdir(p, ...rest);
  });
  const partial = apply(s, { project, now, id });
  assert.equal(partial.status, 1);
  assert.deepEqual(partial.moved.map((item) => item.path), [target]);
  assert.deepEqual(partial.failed, [{ path: target, error: "moved, but no empty folder could be put in its place: EACCES" }]);
  assert.equal(records(partial.moved[0].manifest).at(-1)[0], "moved");
});

test("the restore instructions fit whether the original path holds an empty folder, nothing or new work", (t) => {
  for (const state of ["empty", "missing", "in use"]) {
    const s = setup(), now = future(), target = folder(path.join(s.ext, "builds", "owned")), mkdir = fs.mkdirSync;
    const project = claim(s, "owner", { buildDirs: [target] }), { id } = cleanup(s.env, { project, now });
    if (state === "missing") t.mock.method(fs, "mkdirSync", (p, ...rest) => {
      if (p === target) throw Object.assign(new Error("denied"), { code: "EACCES" });
      return mkdir(p, ...rest);
    });
    const result = apply(s, { project, now, id });
    t.mock.restoreAll();
    assert.equal(result.failed.length, state === "missing" ? 1 : 0);
    if (state === "in use") mk(path.join(target, "new"));
    const [item] = result.moved, manifest = fs.readFileSync(item.manifest, "utf8"), text = applyText(result);
    // Neither text may claim that something is in the old place, because that depends.
    for (const said of [manifest, text]) assert.doesNotMatch(said, /has an empty folder|an empty folder is in the old place/, state);
    assert.match(manifest, /^# To restore b or c: mv "<this folder>\/<name>" "<original path>"$/m);
    assert.match(manifest, /^# Before that, look at the original path of c\. .*rmdir "<original path>"\. If nothing is there, go on with mv\. If rmdir refuses, .* move it aside first\.$/m);
    // The steps of the manifest, as a person would run them.
    const run = (command, ...args) => spawnSync(command, args, { env: s.env, encoding: "utf8" }).status;
    if (fs.existsSync(target) && run("rmdir", target) !== 0) {
      assert.equal(state, "in use");
      assert.equal(run("mv", target, `${target}-aside`), 0);
    }
    assert.equal(run("mv", item.destination, item.path), 0);
    assert.equal(fs.readFileSync(path.join(target, "nested", "file"), "utf8"), "12345", state);
    assert.equal(fs.existsSync(`${target}-aside/new`), state === "in use");
  }
});

test("an item stays when the Trash is on another device or the drive goes away during apply", (t) => {
  const stat = fs.statSync, fsync = fs.fsyncSync;
  const otherDevice = (match) => t.mock.method(fs, "statSync", (p, ...rest) => {
    const result = stat(p, ...rest);
    if (match(p)) result.dev += 1;
    return result;
  });
  const cases = [
    ["Trash", (s) => otherDevice((p) => p === driveTrash(s)), (s) => `cannot use the Trash at ${driveTrash(s)}: Trash is on a different volume`],
    ["folder of the run", (s) => otherDevice((p) => path.dirname(String(p)) === driveTrash(s)), () => "Trash is on a different volume"],
    ["drive", (s) => t.mock.method(fs, "fsyncSync", (fd) => { fsync(fd); s.env.DEV_STORAGE_VOLUME_TEST = "absent"; }),
      () => "external volume is not mounted and writable"]
  ];
  for (const [name, change, error] of cases) {
    const s = setup(), now = future(), target = folder(path.join(s.ext, "builds", "owned"));
    const project = claim(s, "owner", { buildDirs: [target] }), { id } = cleanup(s.env, { project, now });
    const mock = change(s), result = apply(s, { project, now, id });
    mock.mock.restore();
    assert.equal(result.status, 1, name);
    assert.deepEqual(result.moved, [], name);
    assert.deepEqual(result.failed, [{ path: target, error: error(s) }], name);
    assert.ok(fs.existsSync(path.join(target, "nested", "file")), name);
    assert.deepEqual(manifests(driveTrash(s)).flatMap(records), [], name);
    assert.equal(fs.existsSync(homeTrash(s)), false, name);
  }
});

test("a Trash folder that another user owns or can write to is not used", (t) => {
  const s = setup(), now = future(), target = folder(path.join(s.ext, "builds", "owned")), trash = driveTrash(s);
  const project = claim(s, "owner", { buildDirs: [target] }), { id } = cleanup(s.env, { project, now });
  fs.mkdirSync(trash, { recursive: true });
  const refusal = (error) => {
    const result = apply(s, { project, now, id });
    assert.deepEqual([result.status, result.moved, result.failed], [1, [], [{ path: target, error: `cannot use the Trash at ${trash}: ${error}` }]]);
    assert.ok(fs.existsSync(path.join(target, "nested", "file")));
    assert.deepEqual(fs.readdirSync(trash), []);
  };
  fs.chmodSync(trash, 0o770);
  refusal("other users can write to the folder");
  fs.chmodSync(trash, 0o700);
  const lstat = fs.lstatSync;
  const mock = t.mock.method(fs, "lstatSync", (p, ...rest) => {
    const result = lstat(p, ...rest);
    if (p === trash) result.uid += 1;
    return result;
  });
  refusal("the folder belongs to another user");
  mock.mock.restore();
  // Everybody may write to .Trashes itself.
  fs.chmodSync(path.dirname(trash), 0o1777);
  assert.equal(apply(s, { project, now, id }).status, 0);
});

test("a manifest that cannot be closed or completed does not hide what moved", (t) => {
  for (const method of ["closeSync", "writeSync"]) {
    const s = setup(), now = future(), item = doneJob(s, "item"), { id } = cleanup(s.env, { now });
    const original = fs[method];
    let failed = false;
    const mock = t.mock.method(fs, method, (fd, ...rest) => {
      const wanted = method === "closeSync" ? !fs.existsSync(item) : String(rest[0]).startsWith("moved\t");
      if (failed || !wanted) return original(fd, ...rest);
      failed = true;
      if (method === "closeSync") original(fd);
      throw Object.assign(new Error("fixture"), { code: "EIO" });
    });
    const result = apply(s, { id, now });
    mock.mock.restore();
    assert.equal(result.status, 1);
    assert.deepEqual(result.moved.map((row) => row.path), [item]);
    const { manifest, destination } = result.moved[0], name = path.basename(destination), closing = method === "closeSync";
    assert.deepEqual(result.failed, [{ path: manifest, error: closing ? "cannot close the manifest: EIO" : `cannot record that ${item} was moved: EIO` }]);
    assert.deepEqual(records(manifest), [moveLine(result.moved[0], name), ...(closing ? [movedLine(name)] : [])]);
  }
});

test("apply refuses while the storage policy is missing", () => {
  const s = setup(false), now = future(), job = doneJob(s, "item");
  fs.rmSync(s.config);
  const { id } = cleanup(s.env, { now }), before = snapshot(s.root), result = apply(s, { id, now });
  assert.equal(result.status, 3);
  assert.match(result.error, /^cleanup refused: .*storage\.conf is missing or has no settings.*nothing moved/);
  assert.deepEqual(snapshot(s.root), before);
  assert.ok(fs.existsSync(job));
});
