// Work root validation, ignored names, redirected roots, apply re-checks and layout errors.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { cli, layoutSim, mk, plugin, sim } from "./helpers.mjs";
import { loadConf } from "../runtime/lib/conf.mjs";
import { context } from "../runtime/lib/storage.mjs";
import { cleanup } from "../runtime/lib/cleanup.mjs";
import { applyCleanup } from "../runtime/lib/apply.mjs";
import { realPath } from "../runtime/lib/fsutil.mjs";
import { checkLayout, ignoreMatcher, keepFolders, writeReadmes } from "../runtime/lib/layout.mjs";

const DAY = 86400000;
const ENV_ZSH = path.join(plugin, "machine", "env.zsh");
const SHELLS = ["/bin/zsh", "/bin/bash"];

function shellRun(s, shell, script, overrides = {}) {
  const r = spawnSync(shell, ["-c", script, "fixture", ENV_ZSH], {
    cwd: s.root, env: { ...s.env, DEV_ENV_INSPECT_ONLY: "1", ...overrides }, encoding: "utf8", timeout: 5000 });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}
const shellVar = (s, shell, name, overrides) => shellRun(s, shell, `. "$1"; printf %s "\${${name}-UNSET}"`, overrides);
const runtimeWork = (s) => context(s.env).work;
// Replaces the fixture's line for a key that may be given only once.
const setKey = (s, key, value) => fs.writeFileSync(s.config, fs.readFileSync(s.config, "utf8").replace(new RegExp(`^${key}=.*$`, "m"), () => `${key}="${value}"`));
function doneJob(root, group, name) {
  const d = path.join(root, "jobs", group, name);
  mk(path.join(d, ".done")); mk(path.join(d, "out.txt"));
  return d;
}

// ---- the selected work root and its components are validated; roots follow current policy ----------------

test("a redirected, non-directory or unwritable external work root is never selected", () => {
  const cases = {
    "symlinked work": (s) => {
      const archive = path.join(s.vol, "archive");
      doneJob(archive, "old", "finished");
      fs.rmSync(path.join(s.vol, "dev", "work"), { recursive: true });
      fs.symlinkSync(archive, path.join(s.vol, "dev", "work"));
      return archive;
    },
    "symlinked component": (s) => {
      const real = path.join(s.vol, "elsewhere");
      fs.mkdirSync(path.join(real, "dev2", "work"), { recursive: true });
      doneJob(path.join(real, "dev2", "work"), "old", "finished");
      fs.symlinkSync(real, path.join(s.vol, "linked"));
      fs.appendFileSync(s.config, `DEV_EXTERNAL=${s.vol}/linked/dev2\n`);
      return real;
    },
    "plain file": (s) => {
      fs.rmSync(path.join(s.vol, "dev", "work"), { recursive: true });
      mk(path.join(s.vol, "dev", "work"), "not a folder");
      return null;
    },
    "unwritable leaf": (s) => {
      doneJob(path.join(s.vol, "dev", "work"), "old", "finished");
      fs.chmodSync(path.join(s.vol, "dev", "work"), 0o555);
      return path.join(s.vol, "dev", "work");
    }
  };
  for (const [name, arrange] of Object.entries(cases)) {
    const s = layoutSim();
    const outside = arrange(s);
    try {
      const internal = path.join(s.home, "dev", "work");
      for (const shell of SHELLS) assert.equal(shellVar(s, shell, "CLEAN_DEV_WORK"), internal, `${name}: ${shell}`);
      assert.equal(runtimeWork(s), internal, `${name}: runtime`);
      if (outside) {
        const listed = cleanup(s.env, { now: Date.now() + 40 * DAY }).items.map((i) => i.path);
        assert.deepEqual(listed.filter((p) => p.startsWith(outside) || p.startsWith(path.join(s.vol, "dev", "work"))), [], `${name}: cleanup`);
      }
    } finally { try { fs.chmodSync(path.join(s.vol, "dev", "work"), 0o755); } catch { /* not present */ } }
  }
});

test("an unusable internal work root is unset in both shells and noted by the check", () => {
  const s = layoutSim({ mounted: false });
  fs.rmSync(path.join(s.home, "dev", "work"), { recursive: true });
  mk(path.join(s.home, "dev", "work"), "not a folder");
  for (const shell of SHELLS) {
    assert.equal(shellVar(s, shell, "CLEAN_DEV_WORK"), "UNSET", shell);
    assert.equal(shellVar(s, shell, "CLEAN_DEV_WORK", { DEV_ENV_INSPECT_ONLY: "" }), "UNSET", `${shell} (not inspection)`);
  }
  assert.equal(runtimeWork(s), null);
  assert.ok(checkLayout(s.env).notes.some((n) => /work root/.test(n)));
});

test("clean-up and layout ignore an inherited CLEAN_DEV_WORK that a mode change made stale", () => {
  const s = layoutSim();
  const stale = path.join(s.vol, "dev", "work");
  const job = doneJob(stale, "proj", "finished");
  const old = (Date.now() - 20 * DAY) / 1000;
  for (const item of [path.join(job, "out.txt"), path.join(job, ".done"), job]) fs.utimesSync(item, old, old);
  const idle = (env) => checkLayout(env).findings.filter((f) => f.kind === "idle-work").map((f) => f.path);
  assert.deepEqual(idle(s.env), [job], "the job is idle while the volume is there");
  const env = { ...s.env, DEV_STORAGE_VOLUME_TEST: "absent", CLEAN_DEV_WORK: stale };
  assert.equal(context(env).work, path.join(s.home, "dev", "work"));
  assert.deepEqual(cleanup(env, { now: Date.now() + 40 * DAY }).items.filter((i) => i.path.startsWith(stale)), []);
  assert.deepEqual(idle(env), []);
});

test("a root reached through a link is neither checked nor written to", () => {
  const external = layoutSim(), real = path.join(external.vol, "elsewhere");
  mk(path.join(real, "dev2", "other-project"));
  fs.symlinkSync(real, path.join(external.vol, "linked"));
  setKey(external, "DEV_EXTERNAL", `${external.vol}/linked/dev2`);
  const internal = layoutSim(), dev = path.join(internal.home, "dev"), moved = path.join(internal.root, "moved");
  fs.renameSync(dev, moved);
  fs.symlinkSync(moved, dev);
  for (const [s, name, root, target] of [[external, "external", path.join(external.vol, "linked", "dev2"), path.join(real, "dev2")], [internal, "internal", dev, moved]]) {
    const before = fs.readdirSync(target), r = checkLayout(s.env);
    assert.equal(r.roots.find((x) => x.name === name).checked, false);
    assert.ok(r.notes.includes(`${root} is reached through a link; its layout checks skipped`), r.notes.join("\n"));
    assert.deepEqual(r.findings.filter((f) => f.path.startsWith(root)), []);
    const written = writeReadmes(s.env);
    assert.equal(written.status, 1);
    assert.ok(written.lines.includes(`note: ${root} is reached through a link; ${root}/README.md not written`), written.lines.join("\n"));
    assert.equal(written.lines.filter((line) => line.startsWith("wrote ")).length, 1, "the other root is written");
    assert.deepEqual(fs.readdirSync(target), before);
  }
});

test("a root that is swapped while its README is written keeps the README out", () => {
  const s = layoutSim(), dev = path.join(s.vol, "dev"), aside = path.join(s.vol, "aside"), { chmodSync } = fs;
  // The temporary file is ready; the folder becomes a link before the last step.
  fs.chmodSync = (file, mode) => {
    chmodSync(file, mode);
    if (path.dirname(file) === dev) { fs.renameSync(dev, aside); fs.symlinkSync(aside, dev); }
  };
  let written;
  try { written = writeReadmes(s.env); } finally { fs.chmodSync = chmodSync; }
  assert.equal(written.status, 2);
  assert.equal(written.lines.at(-1), `error: ${dev}/README.md not written (changed before writing)`);
  assert.deepEqual(fs.readdirSync(aside).filter((name) => name.startsWith("README")), []);
});

// ---- ignored names are never read, reported or selected ---------------------------------------------------

test("the size walk, top-level check and link resolution skip ignored names with one rule", () => {
  const s = layoutSim();
  setKey(s, "DEV_EXTERNAL_IGNORE", "private* secret*");
  assert.equal(cli(s, ["layout", "--write-readmes"]).status, 0);
  // 600 MiB only beneath an ignored descendant: the enclosing record is not oversize.
  const big = mk(path.join(s.home, "dev", "records", "app", "bundle", "private-cache", "big.bin"), "");
  fs.truncateSync(big, 600 * 1024 * 1024);
  mk(path.join(s.home, "dev", "records", "app", "bundle", "small.txt"));
  // A top-level name in either ignore list is ignored at every root.
  mk(path.join(s.home, "dev", "secret-stash", "x"));
  mk(path.join(s.vol, "dev", "private-thing", "x"));
  // A link whose target passes through an ignored name is not resolved or reported.
  fs.mkdirSync(path.join(s.vol, "dev", "secret-zone", "inner"), { recursive: true });
  fs.symlinkSync(path.join(s.vol, "dev", "secret-zone", "inner"), path.join(s.home, "dev", "pointer"));
  fs.symlinkSync("secret-stash/x", path.join(s.home, "dev", "relative-pointer"));
  const r = JSON.parse(cli(s, ["layout", "--check", "--json"]).stdout);
  assert.deepEqual(r.findings, []);
  assert.deepEqual(r.info, []);
});

test("an earlier work folder behind an ignored name is not searched", () => {
  const s = layoutSim(), hiddenLab = path.join(s.vol, "dev", "private-lab");
  fs.writeFileSync(s.config, fs.readFileSync(s.config, "utf8").replace(/^LAB_ROOT=.*$/m, `LAB_ROOT=${hiddenLab}/lab`));
  const job = doneJob(hiddenLab, "proj", "finished"), later = { now: Date.now() + 40 * DAY };
  const { works } = context(s.env), list = cleanup(s.env, later), check = checkLayout(s.env, later);
  assert.ok(!works.includes(hiddenLab), works.join("\n"));
  assert.deepEqual(list.items, []);
  assert.doesNotMatch(JSON.stringify([list, check]), /private-lab/);
  assert.ok(fs.existsSync(job));
});

test("an ignore pattern matches any letter case, both forms of an accent and line breaks", () => {
  const match = ignoreMatcher({ devIgnore: ["private*", "Caf\u00e9"], devExternalIgnore: ["Icon*", "a.b", "\u00c9t*"] });
  for (const [name, pattern] of [["private-x", "private*"], ["PRIVATE", "private*"], ["private\nnotes", "private*"], ["private\u2028x", "private*"],
    ["Icon\r", "Icon*"], ["caf\u00e9", "Caf\u00e9"], ["Cafe\u0301", "Caf\u00e9"], ["e\u0301te\u0301", "\u00c9t*"], ["A.B", "a.b"]]) {
    assert.equal(match(name), pattern, JSON.stringify(name));
  }
  for (const name of ["a-private", "acb", "cafe", "private".slice(1)]) assert.equal(match(name), null, name);
  assert.equal(ignoreMatcher({ devIgnore: [], devExternalIgnore: [] })("anything"), null);
});

test("a job that holds a differently spelled ignored name stays out of clean-up", () => {
  const s = layoutSim(), work = path.join(s.vol, "dev", "work");
  const plain = doneJob(work, "proj", "plain"), names = ["Private-notes", "private\r", "Icon\r", "Cafe\u0301"];
  setKey(s, "DEV_IGNORE", "private* Icon* caf\u00e9");
  names.forEach((name, i) => mk(path.join(doneJob(work, "proj", `job-${i}`), "deep", name)));
  assert.deepEqual(cleanup(s.env, { now: Date.now() + 40 * DAY }).items.map((i) => i.path), [plain]);
});

test("a keep folder and a link typed in another letter case are recognised where the volume does not tell them apart", (t) => {
  const s = layoutSim({ mounted: false }), dev = path.join(s.home, "dev");
  if (!fs.existsSync(path.join(dev, "WORK"))) return t.skip("this volume distinguishes letter case");
  fs.writeFileSync(s.config, fs.readFileSync(s.config, "utf8").replace(/^DEV_LAYOUT="work scratch/m, 'DEV_LAYOUT="WORK keep'));
  assert.ok(keepFolders(loadConf(s.env), s.home).includes(realPath(path.join(dev, "work"))));
  const job = doneJob(path.join(dev, "work"), "proj", "finished");
  assert.deepEqual(cleanup(s.env, { now: Date.now() + 40 * DAY }).items.filter((i) => i.path === job), []);
  // The link names the root itself in another case; its target is still below an ignored name.
  mk(path.join(dev, "private-x", "inner"));
  fs.symlinkSync(path.join(s.home, "Dev", "private-x"), path.join(dev, "pointer"));
  assert.deepEqual(checkLayout(s.env).findings.filter((f) => f.path === path.join(dev, "pointer")), []);
});

test("clean-up never selects a candidate whose path or contents include an ignored name", () => {
  const s = layoutSim();
  const work = path.join(s.vol, "dev", "work");
  const now = Date.now() + 40 * DAY;
  const plain = doneJob(work, "proj", "plain");
  doneJob(work, "private-proj", "finished");                 // ignored group
  doneJob(work, "proj", "private-run");                      // ignored task
  const mixed = doneJob(work, "proj", "mixed");
  mk(path.join(mixed, "private-data", "file"));              // ignored contents
  const app = path.join(s.home, "dev", "source", "app"), holder = path.join(s.ext, "builds", "app");
  mk(path.join(s.ext, "builds", "private-build", "obj"));    // ignored cache folder
  mk(path.join(holder, "secret", "private.key"));
  fs.symlinkSync(path.join(s.ext, "builds", "private-build"), path.join(app, "one"));
  fs.symlinkSync(holder, path.join(app, "two"));
  mk(path.join(app, ".clean-development.json"), '{"schemaVersion":2,"buildDirs":["one","two"]}');
  const claimed = cleanup(s.env, { project: app, now });
  assert.deepEqual(claimed.items, []);
  assert.ok(claimed.skipped.some((x) => x.startsWith(`skipped: ${holder} (contains a name that the ignore pattern `)));
  assert.equal(claimed.skipped.some((x) => /private-build|private\.key/.test(x)), false, "ignored names are not reported");
  const r = cleanup(s.env, { now });
  assert.deepEqual(r.items.map((i) => i.path), [plain]);
  assert.ok(r.skipped.some((x) => x.startsWith(`skipped: ${mixed} `)));
  assert.equal(r.skipped.some((x) => /private-(proj|run|build|data)/.test(x)), false, "ignored names are not reported");
});

// ---- protection and the approved fingerprint are re-checked immediately before each move -----------------

function raceApply(inject) {
  const s = layoutSim();
  const now = Date.now() + 40 * DAY;
  const job = doneJob(path.join(s.vol, "dev", "work"), "proj", "finished");
  const list = cleanup(s.env, { now });
  assert.deepEqual(list.items.map((i) => i.path), [job]);
  const fsync = fs.fsyncSync;
  let injected = false;
  // The start of the manifest is synced before the item is checked again; change the candidate at that moment.
  fs.fsyncSync = (fd) => { fsync(fd); if (!injected) { injected = true; inject(job); } };
  let result;
  try { result = applyCleanup(s.env, { id: list.id, now }); } finally { fs.fsyncSync = fsync; }
  assert.ok(injected);
  return { s, job, result };
}
function trashManifests(s) {
  const trash = path.join(s.vol, ".Trashes", String(process.getuid()));
  if (!fs.existsSync(trash)) return [];
  return fs.readdirSync(trash).map((d) => fs.readFileSync(path.join(trash, d, "MANIFEST.txt"), "utf8").split("\n").filter((line) => line && !line.startsWith("# ")).join("\n"));
}

test("a keep marker added during apply stops the move and retracts the manifest entry", () => {
  const { s, job, result } = raceApply((dir) => mk(path.join(dir, ".clean-development-keep"), ""));
  assert.equal(result.moved.length, 0);
  assert.equal(result.status, 1);
  assert.match(result.failed[0].error, /changed|keep/);
  assert.ok(fs.existsSync(path.join(job, ".clean-development-keep")), "the marker stays in place");
  assert.deepEqual(trashManifests(s).filter(Boolean), []);
});

test("a candidate whose fingerprint changed during apply is skipped", () => {
  const { job, result } = raceApply((dir) => mk(path.join(dir, "late.txt"), "new output"));
  assert.equal(result.moved.length, 0);
  assert.ok(fs.existsSync(path.join(job, "late.txt")));
  const marker = raceApply((dir) => mk(path.join(path.dirname(path.dirname(dir)), ".clean-development-keep"), ""));
  assert.equal(marker.result.moved.length, 0, "a marker above the candidate also stops it");
});

// ---- a problem on a layout line stays with the layout; exports follow the file ----------------------------

test("a layout error leaves routing valid and is found on every kind of layout line", () => {
  const added = [
    // [line added to the fixture's layout, layout valid]
    ['DEV_RULE="Budget $500 a month for the drive."', true],
    ['DEV_RULE="Write ${HOME} and $HOME as text."', true],
    ['DEV_LAYOUT="assets keep Things that cost $5"', true],
    ['DEV_LAYOUT="state managed DEV_STATE Live state"', true],
    ['DEV_RULE="unterminated', false],
    ["DEV_RULE=two words", false],
    ['DEV_RULE="no `commands` here"', false],
    ['DEV_LAYOUT="assets keep DEV_assets Not a variable name"', false],
    ['DEV_EXTERNAL_LAYOUT="code keep DEV_SOURCE A variable that another entry names"', false],
    // A second line would cancel the first one.
    ['DEV_IGNORE="secret*"', false], ['DEV_EXTERNAL_IGNORE="secret*"', false], ['DEV_REPO_DIRS="work"', false], ['DEV_SIZE_DIRS="work"', false]
  ];
  const replaced = [
    // [key, new value, layout valid]
    ["DEV_IGNORE", "private*/", true], ["DEV_IGNORE", "work/private*", false], ["DEV_EXTERNAL_IGNORE", "/private*", false],
    ["DEV_REPO_DIRS", "source records", true], ["DEV_REPO_DIRS", "*", false], ["DEV_SIZE_DIRS", "records/..", false]
  ];
  const verify = (s, name, valid) => {
    const conf = loadConf(s.env);
    assert.equal(conf.valid, true, `${name}: ${conf.errors.join("; ")}`);
    assert.equal(conf.layoutErrors.length === 0, valid, `${name}: ${conf.layoutErrors.join("; ")}`);
    if (valid) assert.doesNotThrow(() => checkLayout(s.env), name);
    else for (const run of [checkLayout, writeReadmes]) assert.throws(() => run(s.env), /^Error: invalid layout: /, name);
  };
  for (const [line, valid] of added) verify(layoutSim({ extra: line }), line, valid);
  for (const [key, value, valid] of replaced) { const s = layoutSim(); setKey(s, key, value); verify(s, `${key}=${value}`, valid); }
  const s = layoutSim({ extra: 'DEV_RULE="Budget $500 a month."' });
  writeReadmes(s.env);
  assert.match(fs.readFileSync(path.join(s.home, "dev", "README.md"), "utf8"), /Budget \$500 a month\./);
});

test("a layout export disappears when its declaration is removed and the file is sourced again", () => {
  for (const shell of SHELLS) {
    const s = layoutSim();
    const without = fs.readFileSync(s.config, "utf8").replace(/^DEV_LAYOUT="records keep DEV_RECORDS .*\n/m, "");
    fs.writeFileSync(path.join(s.root, "without.conf"), without);
    const out = shellRun(s, shell, `. "$1"; a="\${DEV_RECORDS-UNSET}"; DEV_OWN=mine; export DEV_OWN; cp "$2" "$HOME/dev/machine/storage.conf"; . "$1";
      printf '%s|%s|%s|%s' "$a" "\${DEV_RECORDS-UNSET}" "\${DEV_SOURCE-UNSET}" "\${DEV_OWN-UNSET}"`.replace('"$2"', `"${path.join(s.root, "without.conf")}"`));
    assert.equal(out, `${path.join(s.home, "dev", "records")}|UNSET|${path.join(s.home, "dev", "source")}|mine`, shell);
    // A child shell that inherits the old exports drops them as well.
    const child = spawnSync(shell, ["-c", '. "$1"; printf %s "${DEV_RECORDS-UNSET}"', "fixture", ENV_ZSH], {
      cwd: s.root, env: { ...s.env, DEV_ENV_INSPECT_ONLY: "1", DEV_RECORDS: path.join(s.home, "dev", "records"),
        CLEAN_DEV_LAYOUT_VARS: "DEV_RECORDS DEV_SOURCE" }, encoding: "utf8" });
    assert.equal(child.stdout, "UNSET", `${shell} child`);
  }
});

// ---- work that was moved, and changes during a run ----

test("a redirected internal work root is not exported, selected or cleaned", () => {
  // No DEV_EXTERNAL, drive absent: ~/dev/work is a symlink into an archive. Its job is finished and its repository is there,
  // so only the link keeps it off the list.
  const s = sim({ mounted: false });
  fs.mkdirSync(path.join(s.home, "dev", "source", "old"), { recursive: true });
  const work = path.join(s.home, "dev", "work"), archive = path.join(s.root, "archive");
  doneJob(archive, "old", "finished");
  fs.symlinkSync(archive, work);
  for (const shell of SHELLS) {
    assert.equal(shellVar(s, shell, "CLEAN_DEV_WORK"), "UNSET", shell);
    assert.equal(shellVar(s, shell, "CLEAN_DEV_WORK", { DEV_ENV_INSPECT_ONLY: "" }), "UNSET", `${shell} (not inspection)`);
  }
  assert.equal(runtimeWork(s), null);
  const later = { now: Date.now() + 40 * DAY };
  assert.deepEqual(cleanup(s.env, later).items, []);
  // The control: the same job in a real folder is offered.
  fs.unlinkSync(work); fs.renameSync(archive, work);
  assert.equal(runtimeWork(s), work);
  assert.deepEqual(cleanup(s.env, later).items.map((i) => i.path), [path.join(work, "jobs", "old", "finished")]);
  // A real ~/dev/work is the work root. ~/dev/machine no longer is, but work that was started there is still found.
  const plain = sim({ mounted: false }), earlier = doneJob(path.join(plain.home, "dev", "machine"), "old", "finished");
  fs.mkdirSync(path.join(plain.home, "dev", "source", "old"), { recursive: true });
  for (const shell of SHELLS) assert.equal(shellVar(plain, shell, "CLEAN_DEV_WORK"), path.join(plain.home, "dev", "work"), shell);
  assert.equal(runtimeWork(plain), path.join(plain.home, "dev", "work"));
  assert.deepEqual(cleanup(plain.env, later).items.map((i) => i.path), [earlier]);
});

// Records every fs call that names a path inside dir (and every realpath result inside it) while fn runs.
function touchedInside(dir, fn) {
  const names = ["readFileSync", "openSync", "lstatSync", "statSync", "readlinkSync", "readdirSync", "realpathSync", "existsSync", "accessSync"];
  const saved = Object.fromEntries(names.map((n) => [n, fs[n]])), touched = [];
  const hit = (p) => typeof p === "string" && (p === dir || p.startsWith(dir + path.sep));
  const recording = (n, call) => function (p, ...rest) {
    if (hit(p)) touched.push(`${n} ${p}`);
    const out = call.call(this, p, ...rest);
    if (n === "realpathSync" && hit(out)) touched.push(`${n} ${p} -> ${out}`);
    return out;
  };
  for (const n of names) fs[n] = recording(n, saved[n]);
  fs.realpathSync.native = recording("realpathSync", saved.realpathSync.native);
  try { return { result: fn(), touched }; } finally { Object.assign(fs, saved); }
}

test("a root README or declared folder linking through an ignored name is not followed", () => {
  const s = layoutSim();
  assert.equal(cli(s, ["layout", "--write-readmes"]).status, 0);
  const dev = path.join(s.home, "dev"), vault = path.join(dev, "private-vault");
  mk(path.join(vault, "README.md"), "not the generated text");
  fs.rmSync(path.join(dev, "README.md"));
  fs.symlinkSync(path.join(vault, "README.md"), path.join(dev, "README.md"));
  fs.renameSync(path.join(dev, "records"), path.join(vault, "records"));
  fs.symlinkSync(path.join(vault, "records"), path.join(dev, "records"));
  const { result, touched } = touchedInside(vault, () => checkLayout(s.env));
  assert.deepEqual(touched, [], "nothing below the ignored name was read");
  assert.deepEqual(result.findings.filter((f) => f.path.startsWith(dev + path.sep)), []);
});

test("a linked README is a finding of its own, even when its target holds the generated text", () => {
  const s = layoutSim(), readme = path.join(s.home, "dev", "README.md"), copy = path.join(s.home, "dev", "source", "README.copy");
  writeReadmes(s.env);
  fs.renameSync(readme, copy);
  fs.symlinkSync(copy, readme);
  assert.deepEqual(checkLayout(s.env).findings, [{ kind: "readme-drift", path: readme, detail: "README.md is a link; replace it with a regular file" }]);
});

// Runs apply and calls inject(job) once, during the re-check walk, when it reaches job/b (job/a was already visited).
function raceDuringWalk(inject) {
  const s = layoutSim();
  const now = Date.now() + 40 * DAY;
  const job = doneJob(path.join(s.vol, "dev", "work"), "proj", "finished");
  mk(path.join(job, "a", "x")); mk(path.join(job, "b", "y"));
  const list = cleanup(s.env, { now });
  assert.deepEqual(list.items.map((i) => i.path), [job]);
  const { fsyncSync, lstatSync } = fs;
  let armed = false, injected = false;
  fs.fsyncSync = (fd) => { fsyncSync(fd); armed = true; };
  fs.lstatSync = function (p, ...rest) {
    if (armed && !injected && p === path.join(job, "b")) { injected = true; inject(job); }
    return lstatSync.call(this, p, ...rest);
  };
  let result;
  try { result = applyCleanup(s.env, { id: list.id, now }); } finally { fs.fsyncSync = fsyncSync; fs.lstatSync = lstatSync; }
  assert.ok(injected);
  return { s, job, result };
}

test("a keep marker written during the re-check walk still stops the move", () => {
  const visited = raceDuringWalk((job) => mk(path.join(job, "a", ".clean-development-keep"), ""));
  assert.equal(visited.result.moved.length, 0, "marker in a folder the walk had already read");
  assert.equal(visited.result.status, 1);
  assert.ok(fs.existsSync(path.join(visited.job, "a", ".clean-development-keep")));
  assert.deepEqual(trashManifests(visited.s).filter(Boolean), []);
  const above = raceDuringWalk((job) => mk(path.join(path.dirname(job), ".clean-development-keep"), ""));
  assert.equal(above.result.moved.length, 0, "marker above the candidate");
  assert.ok(fs.existsSync(above.job));
});
