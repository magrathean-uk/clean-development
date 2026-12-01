// Review findings on 1.1.0: work root validation, ignored names, apply re-checks and storage.conf reader parity.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { cli, layoutSim, mk, plugin, sim } from "./helpers.mjs";
import { loadConf } from "../runtime/lib/conf.mjs";
import { detect, workRoot } from "../runtime/lib/storage.mjs";
import { context } from "../runtime/lib/report.mjs";
import { cleanup, applyCleanup } from "../runtime/lib/cleanup.mjs";
import { checkLayout } from "../runtime/lib/layout.mjs";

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
const runtimeWork = (s, env = s.env) => {
  const conf = loadConf(env);
  return workRoot(conf, detect(conf, env, { probe: false, create: false }).mode, env);
};
function doneJob(root, group, name) {
  const d = path.join(root, "jobs", group, name);
  mk(path.join(d, ".done")); mk(path.join(d, "out.txt"));
  return d;
}

// ---- finding 1: the selected work root and its components are validated; roots follow current policy ----------------

test("finding 1: a redirected, non-directory or unwritable external work root is never selected", () => {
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

test("finding 1: an unusable internal work root is unset in both shells and has no work candidates", () => {
  const s = layoutSim({ mounted: false });
  fs.rmSync(path.join(s.home, "dev", "work"), { recursive: true });
  mk(path.join(s.home, "dev", "work"), "not a folder");
  for (const shell of SHELLS) {
    assert.equal(shellVar(s, shell, "CLEAN_DEV_WORK"), "UNSET", shell);
    assert.equal(shellVar(s, shell, "CLEAN_DEV_WORK", { DEV_ENV_INSPECT_ONLY: "" }), "UNSET", `${shell} (not inspection)`);
  }
  assert.equal(runtimeWork(s), null);
  const work = path.join(s.home, "dev", "work");
  assert.deepEqual(cleanup(s.env, { now: Date.now() + 40 * DAY }).items.filter((i) => i.path.startsWith(work)), []);
  assert.ok(checkLayout(s.env).notes.some((n) => /work root/.test(n)));
});

test("finding 1: clean-up and layout ignore an inherited CLEAN_DEV_WORK that a mode change made stale", () => {
  const s = layoutSim({ mounted: false });
  const stale = path.join(s.vol, "dev", "work");
  const job = doneJob(stale, "proj", "finished");
  const old = (Date.now() - 20 * DAY) / 1000;
  fs.utimesSync(path.join(job, "out.txt"), old, old); fs.utimesSync(job, old, old);
  const env = { ...s.env, CLEAN_DEV_WORK: stale };
  assert.equal(context(env).work, path.join(s.home, "dev", "work"));
  assert.deepEqual(cleanup(env, { now: Date.now() + 40 * DAY }).items.filter((i) => i.path.startsWith(stale)), []);
  assert.deepEqual(checkLayout(env).findings.filter((f) => f.kind === "idle-work"), []);
});

// ---- finding 2: ignored names are never read, reported or selected ---------------------------------------------------

test("finding 2: the size walk, top-level check and link resolution skip ignored names with one rule", () => {
  const s = layoutSim({ extra: 'DEV_EXTERNAL_IGNORE="private* secret*"' });
  assert.equal(cli(s, ["layout", "--write-readmes"]).status, 0);
  // 600 MB only beneath an ignored descendant: the enclosing record is not oversize.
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

test("finding 2: clean-up never selects a candidate whose path or contents include an ignored name", () => {
  const s = layoutSim();
  const work = path.join(s.vol, "dev", "work");
  const now = Date.now() + 40 * DAY;
  const plain = doneJob(work, "proj", "plain");
  doneJob(work, "private-proj", "finished");                 // ignored group
  doneJob(work, "proj", "private-run");                      // ignored task
  const mixed = doneJob(work, "proj", "mixed");
  mk(path.join(mixed, "private-data", "file"));              // ignored contents
  mk(path.join(s.ext, "builds", "private-build", "obj"));    // ignored cache folder
  mk(path.join(s.ext, "builds", "c-abcdefabcdef", "secret", "private.key"));
  const r = cleanup(s.env, { now });
  assert.deepEqual(r.items.map((i) => i.path), [plain]);
  assert.ok(r.skipped.some((x) => x.startsWith(`skipped: ${mixed} `)));
  assert.equal(r.skipped.some((x) => /private-(proj|run|build|data)/.test(x)), false, "ignored names are not reported");
});

// ---- finding 3: protection and the approved fingerprint are re-checked immediately before each move -----------------

function raceApply(inject) {
  const s = layoutSim();
  const now = Date.now() + 40 * DAY;
  const job = doneJob(path.join(s.vol, "dev", "work"), "proj", "finished");
  const list = cleanup(s.env, { now });
  assert.deepEqual(list.items.map((i) => i.path), [job]);
  const fsync = fs.fsyncSync;
  let injected = false;
  // The manifest line is synced right before the move; change the candidate at that moment.
  fs.fsyncSync = (fd) => { fsync(fd); if (!injected) { injected = true; inject(job); } };
  let result;
  try { result = applyCleanup(s.env, { id: list.id, now }); } finally { fs.fsyncSync = fsync; }
  assert.ok(injected);
  return { s, job, result };
}
function trashManifests(s) {
  const trash = path.join(s.vol, ".Trashes", String(process.getuid()));
  if (!fs.existsSync(trash)) return [];
  return fs.readdirSync(trash).map((d) => fs.readFileSync(path.join(trash, d, "MANIFEST.txt"), "utf8"));
}

test("finding 3: a keep marker added during apply stops the move and retracts the manifest entry", () => {
  const { s, job, result } = raceApply((dir) => mk(path.join(dir, ".clean-development-keep"), ""));
  assert.equal(result.moved.length, 0);
  assert.equal(result.status, 1);
  assert.match(result.failed[0].error, /changed|keep/);
  assert.ok(fs.existsSync(path.join(job, ".clean-development-keep")), "the marker stays in place");
  assert.deepEqual(trashManifests(s).filter(Boolean), []);
});

test("finding 3: a candidate whose fingerprint changed during apply is skipped", () => {
  const { job, result } = raceApply((dir) => mk(path.join(dir, "late.txt"), "new output"));
  assert.equal(result.moved.length, 0);
  assert.ok(fs.existsSync(path.join(job, "late.txt")));
  const marker = raceApply((dir) => mk(path.join(path.dirname(path.dirname(dir)), ".clean-development-keep"), ""));
  assert.equal(marker.result.moved.length, 0, "a marker above the candidate also stops it");
});

// ---- finding 8: both readers accept the same storage.conf syntax; layout exports follow the file -------------------

test("finding 8: the shell and runtime readers agree on dollar signs and layout-only problems", () => {
  const cases = [
    // [line, routing valid, layout valid]
    ['DEV_RULE="Budget $500 a month for the drive."', true, true],
    ['DEV_RULE="Write ${HOME} and $HOME as text."', true, true],
    ['DEV_LAYOUT="assets keep Things that cost $5"', true, true],
    ["LAB_ROOT=__VOL__/dev/lab$1", true, true],
    ["LAB_ROOT=__VOL__/dev/lab$", true, true],
    ["LAB_ROOT=__VOL__/dev/${5}", false, true],
    ["LAB_ROOT=__VOL__/dev/${UNKNOWN}", false, true],
    ["LAB_ROOT=__VOL__/dev/$UNKNOWN", false, true],
    ["LAB_ROOT=__VOL__/dev/${LAB", false, true],
    ['DEV_RULE="unterminated', true, false],
    ["DEV_RULE=two words", true, false],
    ['DEV_RULE="no `commands` here"', true, false]
  ];
  for (const [line, routing, layout] of cases) {
    const s = layoutSim({ extra: line });
    fs.writeFileSync(s.config, fs.readFileSync(s.config, "utf8").replaceAll("__VOL__", s.vol));
    const conf = loadConf(s.env);
    assert.equal(conf.valid, routing, `${line}: runtime ${conf.errors.join("; ")}`);
    assert.equal(conf.layoutErrors.length === 0, layout, `${line}: layout ${conf.layoutErrors.join("; ")}`);
    for (const shell of SHELLS) assert.equal(shellVar(s, shell, "CLEAN_DEV_MODE"), routing ? "external" : "internal", `${line}: ${shell}`);
  }
  const s = layoutSim({ extra: 'DEV_RULE="Budget $500 a month."' });
  assert.equal(cli(s, ["layout", "--write-readmes"]).status, 0);
  assert.match(fs.readFileSync(path.join(s.home, "dev", "README.md"), "utf8"), /Budget \$500 a month\./);
});

test("finding 8: a layout export disappears when its declaration is removed and the file is sourced again", () => {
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

// ---- re-review (22 Nov 2026): items left partly resolved ------------------------------------------------------------

test("re-review finding 1: a redirected legacy fallback work root is not exported, selected or cleaned", () => {
  // 1.0 rule (no DEV_EXTERNAL), drive absent: the fallback ~/dev/machine is a symlink into an archive.
  const s = sim({ mounted: false });
  const machine = path.join(s.home, "dev", "machine"), archive = path.join(s.root, "archive");
  fs.renameSync(machine, archive);
  fs.symlinkSync(archive, machine);
  doneJob(archive, "old", "finished");
  for (const shell of SHELLS) {
    assert.equal(shellVar(s, shell, "CLEAN_DEV_WORK"), "UNSET", shell);
    assert.equal(shellVar(s, shell, "CLEAN_DEV_WORK", { DEV_ENV_INSPECT_ONLY: "" }), "UNSET", `${shell} (not inspection)`);
  }
  assert.equal(runtimeWork(s), null);
  assert.equal(context(s.env).work, null);
  assert.deepEqual(cleanup(s.env, { now: Date.now() + 40 * DAY }).items.filter((i) => i.path.startsWith(path.join(archive, "jobs"))), []);
  // A real ~/dev/machine is still the fallback.
  const plain = sim({ mounted: false });
  for (const shell of SHELLS) assert.equal(shellVar(plain, shell, "CLEAN_DEV_WORK"), path.join(plain.home, "dev", "machine"), shell);
  assert.equal(runtimeWork(plain), path.join(plain.home, "dev", "machine"));
});

// Records every fs call that names a path inside dir (and every realpath result inside it) while fn runs.
function touchedInside(dir, fn) {
  const names = ["readFileSync", "openSync", "lstatSync", "statSync", "readlinkSync", "readdirSync", "realpathSync", "existsSync", "accessSync"];
  const saved = Object.fromEntries(names.map((n) => [n, fs[n]])), touched = [];
  const hit = (p) => typeof p === "string" && (p === dir || p.startsWith(dir + path.sep));
  for (const n of names) fs[n] = function (p, ...rest) {
    if (hit(p)) touched.push(`${n} ${p}`);
    const out = saved[n].call(this, p, ...rest);
    if (n === "realpathSync" && hit(out)) touched.push(`${n} ${p} -> ${out}`);
    return out;
  };
  try { return { result: fn(), touched }; } finally { Object.assign(fs, saved); }
}

test("re-review finding 2: a root README or declared folder linking through an ignored name is not followed", () => {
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
  // A README link that avoids ignored names is still compared through its target.
  fs.rmSync(path.join(dev, "README.md"));
  mk(path.join(dev, "source", "README.copy"), "stale");
  fs.symlinkSync(path.join(dev, "source", "README.copy"), path.join(dev, "README.md"));
  assert.ok(checkLayout(s.env).findings.some((f) => f.kind === "readme-drift" && f.path === path.join(dev, "README.md")));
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

test("re-review finding 3: a keep marker written during the re-check walk still stops the move", () => {
  const visited = raceDuringWalk((job) => mk(path.join(job, "a", ".clean-development-keep"), ""));
  assert.equal(visited.result.moved.length, 0, "marker in a folder the walk had already read");
  assert.equal(visited.result.status, 1);
  assert.ok(fs.existsSync(path.join(visited.job, "a", ".clean-development-keep")));
  assert.deepEqual(trashManifests(visited.s).filter(Boolean), []);
  const above = raceDuringWalk((job) => mk(path.join(path.dirname(job), ".clean-development-keep"), ""));
  assert.equal(above.result.moved.length, 0, "marker above the candidate");
  assert.ok(fs.existsSync(above.job));
});

// Both GUI feeders evaluate env.zsh in zsh, so a stale mount directory on the parent's device is not routed as external.
const FEEDERS = [path.join(plugin, "..", "bin", "dev-env-launchctl"), path.join(plugin, "..", "bootstrap", "restore-kit", "dev-env-launchctl")];
test("re-review finding 9: both GUI feeders reject a same-device stale mount with a real .fseventsd", { skip: !FEEDERS.every((f) => fs.existsSync(f)) }, () => {
  const s = layoutSim();
  fs.mkdirSync(path.join(s.vol, ".fseventsd"));
  // The fixture's env.zsh asks for the device check on the fixture volume, then sources the real file.
  fs.writeFileSync(path.join(s.home, "dev", "machine", "env.zsh"), `DEV_STORAGE_VOLUME_TEST=strict\n. '${ENV_ZSH}'\n`);
  for (const feeder of FEEDERS) {
    const r = spawnSync("/bin/bash", [feeder, "--print"], { cwd: s.root, env: { HOME: s.home, PATH: "/usr/bin:/bin" }, encoding: "utf8", timeout: 20000 });
    assert.equal(r.status, 0, `${feeder}: ${r.stderr}`);
    assert.match(r.stdout, /^CLEAN_DEV_MODE=internal$/m, feeder);
    assert.doesNotMatch(r.stdout, new RegExp(`=${s.vol}/dev/cache`), feeder);
  }
});
