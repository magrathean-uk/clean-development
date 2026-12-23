// Layout data (1.1.0): check findings and exit codes, README generation, work root, exported variables, keep marker.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { cli, hook, layoutSim, mk, plugin, sim, snapshot } from "./helpers.mjs";
import { loadConf } from "../runtime/lib/conf.mjs";
import { workRoot, detect } from "../runtime/lib/storage.mjs";
import { cleanup } from "../runtime/lib/cleanup.mjs";
import { checkLayout, layoutText } from "../runtime/lib/layout.mjs";

const DAY = 86400000;

const check = (s, json = true) => cli(s, ["layout", "--check", ...(json ? ["--json"] : [])]);
function result(run, status) {
  assert.equal(run.status, status, run.stdout + run.stderr);
  return JSON.parse(run.stdout);
}
const kinds = (r) => r.findings.map((f) => `${f.kind} ${f.path}`).sort();

test("layout --check is clean after --write-readmes and reports each finding kind with exit 1", () => {
  const s = layoutSim();
  // Before README generation: both READMEs are missing.
  let r = result(check(s), 1);
  assert.deepEqual(kinds(r), [`readme-drift ${s.home}/dev/README.md`, `readme-drift ${s.vol}/dev/README.md`].sort());
  const wrote = cli(s, ["layout", "--write-readmes"]);
  assert.equal(wrote.status, 0, wrote.stderr);
  assert.match(wrote.stdout, new RegExp(`wrote ${s.home}/dev/README.md`));
  r = result(check(s), 0);
  assert.deepEqual(r.findings, []);
  assert.deepEqual(r.roots, [{ name: "internal", path: path.join(s.home, "dev"), checked: true },
    { name: "external", path: path.join(s.vol, "dev"), checked: true }]);
  assert.equal(check(s, false).status, 0);

  // Ignored names, allowed dot entries and compatibility links are not findings.
  mk(path.join(s.home, "dev", "private-stuff", "x"));
  mk(path.join(s.home, "dev", ".DS_Store"));
  fs.symlinkSync(path.join(s.vol, "dev", "lab"), path.join(s.home, "dev", "lab-link"));
  r = result(check(s), 0);
  assert.deepEqual(r.info, [{ kind: "compat-link", path: path.join(s.home, "dev", "lab-link"), detail: `links to ${path.join(s.vol, "dev", "lab")}` }]);

  // One of every finding kind.
  mk(path.join(s.home, "dev", "stray.txt"));
  fs.mkdirSync(path.join(s.vol, "dev", "worktrees"));
  fs.symlinkSync("/nonexistent-target", path.join(s.home, "dev", "dangling"));
  fs.mkdirSync(path.join(s.home, "dev", "records", "clone", ".git"), { recursive: true });
  fs.mkdirSync(path.join(s.home, "dev", "source", "ok", ".git"), { recursive: true });
  fs.mkdirSync(path.join(s.home, "dev", "machine", "tool", ".git"), { recursive: true });
  const big = mk(path.join(s.home, "dev", "records", "app", "bundle", "big.bin"), "");
  fs.truncateSync(big, 600 * 1024 * 1024);
  mk(path.join(s.home, "dev", "records", "app", "notes.md"));
  const task = path.join(s.vol, "dev", "work", "worktrees", "repo", "old-task");
  const old = (Date.now() - 20 * DAY) / 1000;
  fs.utimesSync(mk(path.join(task, "file.txt")), old, old); fs.utimesSync(task, old, old);
  mk(path.join(s.vol, "dev", "work", "jobs", "proj", "fresh", "out.txt"));
  fs.appendFileSync(path.join(s.home, "dev", "README.md"), "edited\n");
  r = result(check(s), 1);
  assert.deepEqual(kinds(r), [
    `idle-work ${task}`,
    `oversize ${s.home}/dev/records/app/bundle`,
    `readme-drift ${s.home}/dev/README.md`,
    `stray-repo ${s.home}/dev/records/clone`,
    `unknown-entry ${s.home}/dev/dangling`,
    `unknown-entry ${s.home}/dev/stray.txt`,
    `unknown-entry ${s.vol}/dev/worktrees`
  ].sort());
  assert.match(r.findings.find((f) => f.kind === "idle-work").detail, /idle 2\d days/);
  assert.match(check(s, false).stdout, /layout: 7 findings/);
});

test("layout --check skips the external root when unmounted and is skipped without layout", () => {
  const s = layoutSim({ mounted: false });
  const before = snapshot(s.root);
  const r = result(check(s), 1);
  assert.deepEqual(r.roots.map((x) => [x.name, x.checked]), [["internal", true], ["external", false]]);
  assert.ok(r.notes.some((n) => /External not mounted; external layout checks skipped/.test(n)));
  assert.deepEqual(kinds(r), [`readme-drift ${s.home}/dev/README.md`]);
  assert.deepEqual(snapshot(s.root), before, "the check writes nothing");
  const w = cli(s, ["layout", "--write-readmes"]);
  assert.equal(w.status, 0); assert.match(w.stdout, /External not mounted; .* not written/);
  assert.equal(fs.existsSync(path.join(s.vol, "dev", "README.md")), false);

  const plain = sim();
  mk(path.join(plain.home, "dev", "anything"));
  const none = result(check(plain), 0);
  assert.deepEqual(none.findings, []); assert.deepEqual(none.roots, []);
  assert.deepEqual(none.notes, ["no layout in storage.conf; layout check skipped"]);
  assert.match(cli(plain, ["layout", "--write-readmes"]).stdout, /nothing written/);
});

test("while the volume is away, links to it are notes and other broken links stay findings", () => {
  const s = layoutSim({ mounted: false }), dev = path.join(s.home, "dev");
  assert.equal(cli(s, ["layout", "--write-readmes"]).status, 0);
  const link = path.join(dev, "lab-link");
  fs.symlinkSync(path.join(s.vol, "dev", "lab"), link);
  fs.symlinkSync(path.join(s.vol, "dev", "private-zone", "inner"), path.join(dev, "pointer"));
  const r = result(check(s), 0);
  assert.deepEqual(r.findings, []);
  assert.deepEqual(r.notes, ["External not mounted; external layout checks skipped",
    `${link} points to a volume that is not mounted; not checked`]);
  assert.doesNotMatch(JSON.parse(hook(s, "session-start", "claude").stdout).hookSpecificOutput.additionalContext, /; layout:/);
  // A missing target elsewhere, also one whose name only begins like the mount point, is still broken.
  fs.symlinkSync("/nonexistent-target", path.join(dev, "dangling"));
  fs.symlinkSync(`${s.vol}-other/lab`, path.join(dev, "neighbour"));
  assert.deepEqual(result(check(s), 1).findings.map((f) => [f.path, f.detail]),
    [[path.join(dev, "dangling"), "broken symlink"], [path.join(dev, "neighbour"), "broken symlink"]]);
});

// A layout without findings, and one work folder and one record to inspect.
function inspected() {
  const s = layoutSim();
  assert.equal(cli(s, ["layout", "--write-readmes"]).status, 0);
  const task = path.join(s.vol, "dev", "work", "jobs", "proj", "task"), record = path.join(s.home, "dev", "records", "app", "bundle");
  for (const name of ["a", "b", "c"]) { mk(path.join(task, name)); mk(path.join(record, name)); }
  return { s, task, record };
}
const PARTIAL = "layout: no findings in the parts checked (partial inspection)";
const lastLine = (r) => layoutText(r).split("\n").at(-1);
// Runs fn while listing `dir` fails as it does for a folder without read permission.
function unreadable(dir, fn) {
  const { readdirSync } = fs;
  fs.readdirSync = function (p, ...rest) {
    if (p === dir) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    return readdirSync.call(this, p, ...rest);
  };
  try { return fn(); } finally { fs.readdirSync = readdirSync; }
}

test("idle time is judged only after a complete walk", () => {
  const { s, task } = inspected();
  const later = { now: Date.now() + 20 * DAY }, note = `${task} is too large or not fully readable; idle time not judged`;
  assert.equal(lastLine(checkLayout(s.env)), "layout: clean");
  const full = checkLayout(s.env, later);
  assert.deepEqual(kinds(full), [`idle-work ${task}`]); assert.deepEqual(full.notes, []);
  assert.equal(lastLine(full), "layout: 1 finding");
  // The walk visits the folder and its three files.
  assert.deepEqual(kinds(checkLayout(s.env, { ...later, limits: { idleBudget: 4 } })), [`idle-work ${task}`]);
  for (const r of [checkLayout(s.env, { ...later, limits: { idleBudget: 3 } }), unreadable(task, () => checkLayout(s.env, later))]) {
    assert.deepEqual(r.findings, []); assert.deepEqual(r.notes, [note]); assert.equal(lastLine(r), PARTIAL);
  }
  // A folder with more names than one listing may hold is still judged within the budget.
  assert.deepEqual(kinds(checkLayout(s.env, { ...later, limits: { listingLimit: 2 } })).filter((k) => k.startsWith("idle-work")), [`idle-work ${task}`]);
  // Recent work needs no note, even when the walk stops early.
  assert.equal(lastLine(checkLayout(s.env, { limits: { idleBudget: 1 } })), "layout: clean");
});

test("the size check reads whole folders and notes what it could not read", () => {
  const { s, record } = inspected();
  const stopped = checkLayout(s.env, { limits: { sizeBudget: 2 } });
  assert.deepEqual(stopped.notes, ["size scan stopped after 2 entries"]); assert.equal(lastLine(stopped), PARTIAL);
  const blocked = unreadable(record, () => checkLayout(s.env));
  assert.deepEqual(blocked.notes, [`${record} is not fully readable; its size was not fully checked`]); assert.equal(lastLine(blocked), PARTIAL);
  // Files beyond the listing limit count towards the size.
  for (let i = 0; i < 12; i++) fs.truncateSync(mk(path.join(record, `part-${i}`), ""), 50 * 1024 * 1024);
  const r = checkLayout(s.env, { limits: { listingLimit: 8 } });
  assert.deepEqual(kinds(r), [`oversize ${record}`]);
});

test("a cut, unreadable or missing root or work folder makes the inspection partial", () => {
  const { s, task } = inspected();
  const dev = path.join(s.home, "dev"), jobs = path.dirname(path.dirname(task));
  const incomplete = (p) => `${p} is too large or not readable; not all of its entries were checked`;
  for (const dir of [dev, jobs, path.dirname(task)]) {
    const r = unreadable(dir, () => checkLayout(s.env));
    assert.deepEqual(r.findings, []); assert.deepEqual(r.notes, [incomplete(dir)], dir); assert.equal(lastLine(r), PARTIAL);
  }
  // Ignored names do not count towards the limit and are not printed.
  const at = fs.readdirSync(dev).length;
  mk(path.join(dev, "private-stuff", "x"));
  assert.equal(lastLine(checkLayout(s.env, { limits: { listingLimit: at } })), "layout: clean");
  const cut = checkLayout(s.env, { limits: { listingLimit: at - 1 } });
  assert.ok(cut.notes.includes(incomplete(dev))); assert.equal(lastLine(cut), PARTIAL);
  mk(path.join(dev, "a-stray"));
  assert.equal(lastLine(checkLayout(s.env, { limits: { listingLimit: at - 1 } })), "layout: 1 finding (partial inspection)");
  fs.rmSync(path.join(dev, "a-stray"));
  fs.rmSync(path.join(s.vol, "dev"), { recursive: true });
  const missing = checkLayout(s.env);
  assert.deepEqual(missing.notes, [`${s.vol}/dev missing; its layout checks skipped`]); assert.equal(lastLine(missing), PARTIAL);
});

test("layout exit 2 on invalid layout entries, invalid policy and argument errors", () => {
  for (const line of ['DEV_LAYOUT="source bogus Wrong class"', 'DEV_LAYOUT="../up keep Escapes"', 'DEV_LAYOUT="x keep DEV_EXTERNAL_ROOT Reserved"',
    'DEV_LAYOUT="source keep Twice"', 'DEV_SIZE_DIRS="records/.."']) {
    const s = layoutSim({ extra: line });
    assert.equal(loadConf(s.env).valid, true, `${line} leaves routing valid`);
    const r = check(s);
    assert.equal(r.status, 2, line); assert.match(r.stderr, /invalid layout/);
    assert.equal(cli(s, ["layout", "--write-readmes"]).status, 2);
  }
  const s = layoutSim({ extra: "INTERNAL_ROOT=relative" });
  assert.equal(check(s).status, 2);
  for (const args of [["layout"], ["layout", "--check", "--write-readmes"], ["layout", "--write-readmes", "--json"], ["layout", "--check", "--bogus"]]) {
    assert.equal(cli(layoutSim(), args).status, 2, args.join(" "));
  }
});

test("generated README lists both roots with class, purpose and drive, then the rules", () => {
  const s = layoutSim();
  assert.equal(cli(s, ["layout", "--write-readmes"]).status, 0);
  const mac = fs.readFileSync(path.join(s.home, "dev", "README.md"), "utf8");
  assert.match(mac, /^# ~\/dev\n/);
  assert.ok(mac.includes("| `source/` | keep | Code we write, one repository per folder | internal |"));
  assert.ok(mac.includes("| `records/` | keep | Paperwork per project | internal and External |"));
  assert.ok(mac.includes("| `machine/` | rebuild | Tool plumbing \\| caches | internal |"));
  assert.ok(mac.includes("| `lab/` | keep | Lab data | External |"));
  assert.ok(mac.includes("1. Code we write goes in source/.\n2. Nothing else belongs at a root.\n"));
  const ext = fs.readFileSync(path.join(s.vol, "dev", "README.md"), "utf8");
  assert.ok(ext.startsWith(`# ${s.vol}/dev\n`));
  assert.ok(ext.indexOf("`records/`") < ext.indexOf("`source/`"), "own root first");
  // Changing the data makes the written README drift; rewriting is idempotent.
  fs.appendFileSync(s.config, 'DEV_RULE="A third rule."\n');
  assert.equal(result(check(s), 1).findings.filter((f) => f.kind === "readme-drift").length, 2);
  cli(s, ["layout", "--write-readmes"]);
  const once = fs.readFileSync(path.join(s.home, "dev", "README.md"), "utf8");
  cli(s, ["layout", "--write-readmes"]);
  assert.equal(fs.readFileSync(path.join(s.home, "dev", "README.md"), "utf8"), once);
  assert.equal(result(check(s), 0).findings.length, 0);
  // A symlinked README is never replaced.
  fs.rmSync(path.join(s.home, "dev", "README.md"));
  fs.symlinkSync(path.join(s.root, "elsewhere.md"), path.join(s.home, "dev", "README.md"));
  assert.equal(cli(s, ["layout", "--write-readmes"]).status, 2);
  assert.equal(fs.existsSync(path.join(s.root, "elsewhere.md")), false);
});

test("layout preserves a hand-authored README and preflights both roots before writing", () => {
  const s = layoutSim();
  assert.equal(cli(s, ["layout", "--write-readmes"]).status, 0);
  const readme = path.join(s.vol, "dev", "README.md");
  fs.appendFileSync(readme, "\nOur handwritten recovery notes.\n");
  fs.chmodSync(readme, 0o640);
  fs.appendFileSync(s.config, 'DEV_RULE="A new rule would update both generated files."\n');
  const before = snapshot(s.root);
  const write = cli(s, ["layout", "--write-readmes"]);
  assert.deepEqual(snapshot(s.root), before);
  assert.equal(write.status, 2, write.stdout + write.stderr);
  assert.ok(write.stderr.includes(readme));
  const findings = result(check(s), 1).findings;
  assert.ok(findings.some((item) => item.path === readme && /preserv/i.test(item.detail)));
});

test("layout escapes a backslash beside a table separator", () => {
  const s = layoutSim({ extra: String.raw`DEV_LAYOUT="archive keep Keep \| Restore"` });
  assert.equal(cli(s, ["layout", "--write-readmes"]).status, 0);
  const readme = fs.readFileSync(path.join(s.home, "dev", "README.md"), "utf8");
  assert.ok(readme.includes(String.raw`| Keep \\\| Restore | internal |`));
});

function shellEnv(s, shell, overrides = {}) {
  const r = spawnSync(shell, ["-c", '. "$1"; env', "fixture", path.join(plugin, "machine", "env.zsh")], {
    cwd: s.root, env: { ...s.env, ...overrides }, encoding: "utf8", timeout: 5000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, "");
  return Object.fromEntries(r.stdout.split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
}

for (const shell of ["/bin/zsh", "/bin/bash"]) {
  test(`${shell}: CLEAN_DEV_WORK follows DEV_EXTERNAL in both modes and matches the runtime`, () => {
    for (const mounted of [true, false]) {
      const s = layoutSim({ mounted });
      const want = mounted ? path.join(s.vol, "dev", "work") : path.join(s.home, "dev", "work");
      const env = shellEnv(s, shell, { DEV_ENV_INSPECT_ONLY: "1" });
      assert.equal(env.CLEAN_DEV_MODE, mounted ? "external" : "internal");
      assert.equal(env.CLEAN_DEV_WORK, want);
      assert.equal(env.DEV_EXTERNAL, path.join(s.vol, "dev"));
      const conf = loadConf(s.env);
      assert.equal(workRoot(conf, detect(conf, s.env, { probe: false, create: false }).mode, s.env), want);
    }
    // Missing work folders are created outside inspection mode (and not in it).
    const s = layoutSim({ mounted: false });
    fs.rmSync(path.join(s.home, "dev", "work"), { recursive: true });
    shellEnv(s, shell, { DEV_ENV_INSPECT_ONLY: "1" });
    assert.equal(fs.existsSync(path.join(s.home, "dev", "work")), false);
    shellEnv(s, shell);
    assert.equal(fs.statSync(path.join(s.home, "dev", "work")).isDirectory(), true);
    // Mounted volume whose dev root is not writable: internal work root.
    const ro = layoutSim();
    fs.chmodSync(path.join(ro.vol, "dev"), 0o555);
    try {
      assert.equal(shellEnv(ro, shell, { DEV_ENV_INSPECT_ONLY: "1" }).CLEAN_DEV_WORK, path.join(ro.home, "dev", "work"));
      const conf = loadConf(ro.env);
      assert.equal(workRoot(conf, "external", ro.env), path.join(ro.home, "dev", "work"));
    } finally { fs.chmodSync(path.join(ro.vol, "dev"), 0o755); }
    // Without DEV_EXTERNAL the 1.0 rule is unchanged.
    const legacy = sim();
    assert.equal(shellEnv(legacy, shell, { DEV_ENV_INSPECT_ONLY: "1" }).CLEAN_DEV_WORK, path.join(legacy.vol, "dev"));
  });

  test(`${shell}: layout variables and DEV_EXTERNAL agree with the runtime reader`, () => {
    const s = layoutSim({ extra: ['DEV_LAYOUT="bad keep DEV_ENV_LOADED Reserved name"', 'DEV_LAYOUT="odd nonsense DEV_ODD Wrong class"',
      'DEV_LAYOUT="admin keep AI notes, not a variable"', "DEV_EXTERNAL_LAYOUT=\"assets keep DEV_ASSETS Things we make; it's not code\""].join("\n") });
    const env = shellEnv(s, shell, { DEV_ENV_INSPECT_ONLY: "1" });
    const conf = loadConf(s.env);
    assert.equal(conf.valid, true, conf.errors.join("; "));
    const runtime = Object.fromEntries([
      ...conf.devLayout.filter((e) => e.variable).map((e) => [e.variable, path.join(s.home, "dev", e.name)]),
      ...conf.devExternalLayout.filter((e) => e.variable).map((e) => [e.variable, path.join(conf.devExternal, e.name)])]);
    assert.deepEqual(runtime, { DEV_SOURCE: path.join(s.home, "dev", "source"), DEV_RECORDS: path.join(s.home, "dev", "records"),
      DEV_SCRATCHPAD: path.join(s.vol, "dev", "work"), DEV_ASSETS: path.join(s.vol, "dev", "assets") });
    const shellVars = Object.fromEntries(Object.entries(env).filter(([k]) => /^DEV_/.test(k) && !["DEV_ENV_LOADED", "DEV_ENV_INSPECT_ONLY",
      "DEV_STORAGE_VOLUME_TEST", "DEV_CACHE_VOLUME", "DEV_EXTERNAL"].includes(k)));
    assert.deepEqual(shellVars, runtime);
    assert.equal(env.DEV_ENV_LOADED, "1");
    assert.equal(env.DEV_EXTERNAL, conf.devExternal);
    for (const key of ["DEV_LAYOUT", "DEV_EXTERNAL_LAYOUT", "DEV_RULE", "DEV_IGNORE", "DEV_REPO_DIRS", "DEV_SIZE_DIRS"]) assert.equal(env[key], undefined, key);
    // Sourcing twice is idempotent.
    const twice = spawnSync(shell, ["-c", '. "$1"; a="$(env | sort)"; . "$1"; b="$(env | sort)"; [ "$a" = "$b" ] && printf same', "fixture", path.join(plugin, "machine", "env.zsh")], {
      cwd: s.root, env: { ...s.env, DEV_ENV_INSPECT_ONLY: "1" }, encoding: "utf8", timeout: 5000 });
    assert.equal(twice.stdout, "same", twice.stderr);
  });

  test(`${shell}: DEV_EXTERNAL and EXTERNAL_ROOT validation agree with the runtime`, () => {
    const cases = [
      [`EXTERNAL_ROOT=\${DEV_EXTERNAL}/machine`, true],          // EXTERNAL_ROOT below the dev root
      ["DEV_EXTERNAL=/elsewhere/dev", false],                    // outside the mount point
      ["DEV_EXTERNAL=relative/dev", false],
      ["DEV_EXTERNAL=${EXTERNAL_ROOT}/../dev", false],
      ['DEV_LAYOUT=source keep unquoted', true],                // a layout-only problem never changes routing
      ["X=$DEV_LAYOUT", false]
    ];
    for (const [line, valid] of cases) {
      const s = sim();
      fs.appendFileSync(s.config, `DEV_EXTERNAL=${s.vol}/dev\n`);
      if (line.startsWith("EXTERNAL_ROOT=")) fs.appendFileSync(s.config, `${line}\nEXTERNAL_CACHE=\${EXTERNAL_ROOT}/cache\n`);
      else fs.appendFileSync(s.config, `${line}\n`);
      if (valid) fs.mkdirSync(path.join(s.vol, "dev", "machine", "cache"), { recursive: true });
      const conf = loadConf(s.env);
      assert.equal(conf.valid, valid, `${line}: ${conf.errors.join("; ")}`);
      const env = shellEnv(s, shell, { DEV_ENV_INSPECT_ONLY: "1" });
      assert.equal(env.CLEAN_DEV_MODE, valid ? "external" : "internal", line);
      if (valid && line.startsWith("EXTERNAL_ROOT=")) assert.equal(env.DEVCACHE, path.join(s.vol, "dev", "machine", "cache"));
    }
  });
}

test("SessionStart adds a layout note only when the cheap checks find something", () => {
  // A fixture path containing "layout" must not look like a note: assertions read the "; layout:" field only.
  const s = layoutSim({ parent: "review-layout" });
  cli(s, ["layout", "--write-readmes"]);
  const line = (r) => JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  // Idle (and size) findings are not part of the cheap checks.
  const task = path.join(s.vol, "dev", "work", "jobs", "proj", "old");
  const old = (Date.now() - 20 * DAY) / 1000;
  fs.utimesSync(mk(path.join(task, "out.txt")), old, old); fs.utimesSync(task, old, old);
  assert.equal(result(check(s), 1).findings[0].kind, "idle-work");
  assert.doesNotMatch(line(hook(s, "session-start", "claude")), /; layout:/);
  mk(path.join(s.home, "dev", "loose-file"));
  fs.mkdirSync(path.join(s.home, "dev", "records", "clone", ".git"), { recursive: true });
  const before = snapshot(s.root), began = Date.now();
  const text = line(hook(s, "session-start", "codex"));
  assert.ok(Date.now() - began < 1000);
  assert.match(text, /; layout: 2 findings, run clean-development layout --check$/);
  assert.deepEqual(snapshot(s.root), before);
  // Invalid layout never breaks the line.
  fs.appendFileSync(s.config, 'DEV_LAYOUT="x bogus y"\n');
  assert.doesNotMatch(line(hook(s, "session-start", "claude")), /; layout:/);
});

test("cleanup honours the keep marker and never lists keep folders", () => {
  const s = layoutSim();
  const work = path.join(s.vol, "dev", "work");
  const now = Date.now() + 40 * DAY;
  const job = (name) => { const d = path.join(work, "jobs", "proj", name); mk(path.join(d, ".done")); mk(path.join(d, "out.txt")); return d; };
  const plain = job("plain"), marked = job("marked"), nested = job("nested");
  mk(path.join(marked, ".clean-development-keep"), "");
  mk(path.join(nested, "release", ".clean-development-keep"), "");
  const build = path.join(s.ext, "builds", "c-0123456789ab");
  mk(path.join(build, "release", ".clean-development-keep"), "");
  const unmarked = path.join(s.ext, "builds", "c-abcdefabcdef"), project = path.join(s.home, "dev", "source", "proj");
  mk(path.join(unmarked, "obj"));
  mk(path.join(project, ".clean-development.json"), '{"schemaVersion":2,"buildDirs":["marked","unmarked"]}');
  fs.symlinkSync(build, path.join(project, "marked"));
  fs.symlinkSync(unmarked, path.join(project, "unmarked"));
  let r = cleanup(s.env, { now, project });
  assert.deepEqual(r.items.map((i) => i.path).sort(), [unmarked, plain].sort());
  assert.ok(r.skipped.some((x) => x.startsWith(`kept: ${marked}`)));
  assert.ok(r.skipped.some((x) => x.startsWith(`kept: ${nested}`)));
  assert.ok(r.skipped.some((x) => x.startsWith(`kept: ${build}`)));
  // A marker above the work root protects everything below it.
  mk(path.join(work, ".clean-development-keep"), "");
  r = cleanup(s.env, { now, project });
  assert.deepEqual(r.items.map((i) => i.path), [unmarked]);
  // A work root that is itself a declared keep folder lists nothing from it.
  const kept = layoutSim({ mounted: false });
  fs.writeFileSync(kept.config, fs.readFileSync(kept.config, "utf8").replace(/^DEV_LAYOUT="work scratch/m, 'DEV_LAYOUT="work keep'));
  const internalWork = path.join(kept.home, "dev", "work");
  mk(path.join(internalWork, "jobs", "proj", "done", ".done"));
  r = cleanup(kept.env, { now });
  assert.equal(r.items.some((i) => i.path.startsWith(internalWork)), false);
  assert.ok(r.skipped.some((x) => x.startsWith(`kept: ${path.join(internalWork, "jobs", "proj", "done")}`)));
});
