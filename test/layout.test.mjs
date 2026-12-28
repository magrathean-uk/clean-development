// Layout data (1.1.0): check findings and exit codes, README generation, work root, exported variables, keep marker.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { cli, hook, layoutSim, mk, plugin, sim, snapshot } from "./helpers.mjs";
import { loadConf } from "../runtime/lib/conf.mjs";
import { context, workRoot } from "../runtime/lib/storage.mjs";
import { cleanup } from "../runtime/lib/cleanup.mjs";
import { checkLayout, layoutText, writeReadmes } from "../runtime/lib/layout.mjs";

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
  assert.match(r.findings.find((f) => f.kind === "oversize").detail, /^over 500 MiB \(the scan stopped at the limit\)/);
  assert.match(check(s, false).stdout, /layout: 7 findings/);
});

test("a name from the disk cannot look like another line of the report", () => {
  const s = layoutSim(), dev = path.join(s.home, "dev");
  assert.equal(writeReadmes(s.env).status, 0);
  fs.mkdirSync(path.join(dev, "stray\nlayout: clean\u001b[2J"));
  fs.symlinkSync("stray\nlayout: clean\u001b[2J", path.join(dev, "pointer"));
  const r = checkLayout(s.env), text = layoutText(r);
  assert.equal(text.split("\n").length, 2 + 2 + 1, text);
  assert.ok(text.includes(`finding: ${dev}/stray\\u000alayout: clean\\u001b[2J (directory not in the layout)`), text);
  assert.ok(r.findings.some((f) => f.path === path.join(dev, "stray\nlayout: clean\u001b[2J")), "the data keeps the real name");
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
// Runs fn while a call of the fs function `name` fails with `code` for every path that `fails` accepts.
function failing(name, code, fails, fn) {
  const original = fs[name];
  fs[name] = function (...args) {
    if (fails(...args)) throw Object.assign(new Error(`${code}: made up`), { code });
    return original.apply(this, args);
  };
  try { return fn(); } finally { fs[name] = original; }
}
// As for a folder without read permission.
const unreadable = (dir, fn) => failing("readdirSync", "EACCES", (p) => p === dir, fn);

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

test("the idle walk stops at recent work, and all work folders share one limit", () => {
  const { s, task } = inspected(), group = path.dirname(task), old = (Date.now() - 20 * DAY) / 1000;
  const age = (...items) => { for (const item of items) fs.utimesSync(item, old, old); };
  // Only one entry is recent; the walk takes names from the end of the alphabet first, so it must not read a and b.
  age(path.join(task, "a"), path.join(task, "b"), task);
  const read = [];
  assert.equal(lastLine(failing("lstatSync", "EIO", (p) => { read.push(p); return false; }, () => checkLayout(s.env))), "layout: clean");
  assert.equal(read.includes(path.join(task, "c")), true); assert.equal(read.includes(path.join(task, "a")), false);
  // Three idle folders of four entries each and a limit of six: one is judged, two are not. The recent one costs nothing.
  age(path.join(task, "c"), task);
  for (const name of ["task-2", "task-3"]) {
    for (const file of ["a", "b", "c"]) age(mk(path.join(group, name, file)));
    age(path.join(group, name));
  }
  mk(path.join(group, "active", "file"));
  const r = checkLayout(s.env, { limits: { idleTotal: 6 } });
  assert.deepEqual(kinds(r), [`idle-work ${task}`]);
  assert.deepEqual(r.notes, ["idle-work check stopped after 6 entries; 2 work folders not judged"]);
});

test("idle work is found in the earlier work folders too", () => {
  const { s } = inspected(), old = (Date.now() - 20 * DAY) / 1000;
  const tasks = [path.join(s.home, "dev", "work"), path.join(s.home, "dev", "machine")].map((work) => {
    const task = path.join(work, "jobs", "proj", "earlier");
    for (const item of [mk(path.join(task, "out.txt")), task]) fs.utimesSync(item, old, old);
    return task;
  });
  assert.deepEqual(kinds(checkLayout(s.env)), tasks.map((task) => `idle-work ${task}`).sort());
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

test("a folder that several size entries name is measured once", () => {
  for (const entries of ["records/app records/*", "records/* records/app", "records/app records/app records/zen"]) {
    const s = layoutSim(), records = path.join(s.home, "dev/records");
    fs.writeFileSync(s.config, fs.readFileSync(s.config, "utf8").replace(/^DEV_SIZE_DIRS=.*$/m, `DEV_SIZE_DIRS="${entries}"`));
    const large = ["app", "zen"].map((name) => mk(path.join(records, name, "large"), ""));
    for (const file of large) fs.truncateSync(file, 501 * 1024 * 1024);
    // One entry of the budget for each folder.
    const found = checkLayout(s.env, { limits: { sizeBudget: 2 } }).findings.filter((f) => f.kind === "oversize");
    assert.deepEqual(found.map((f) => f.path).sort(), large, entries);
  }
});

test("a cut, unreadable or missing root or work folder makes the inspection partial", () => {
  const { s, task } = inspected();
  const dev = path.join(s.home, "dev"), jobs = path.dirname(path.dirname(task));
  const incomplete = (p) => `${p} is too large or not readable; not all of its entries were checked`;
  for (const dir of [jobs, path.dirname(task)]) {
    const r = unreadable(dir, () => checkLayout(s.env));
    assert.deepEqual(r.findings, []); assert.deepEqual(r.notes, [incomplete(dir)], dir); assert.equal(lastLine(r), PARTIAL);
  }
  // A root that cannot be listed was not checked.
  for (const [name, dir] of [["internal", dev], ["external", path.join(s.vol, "dev")]]) {
    const r = unreadable(dir, () => checkLayout(s.env));
    assert.deepEqual(r.findings, []); assert.deepEqual(r.notes, [`${dir} cannot be read (EACCES); its layout checks skipped`]);
    assert.equal(r.roots.find((root) => root.name === name).checked, false); assert.equal(lastLine(r), PARTIAL);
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

test("a drive that goes away during the check is not reported as checked", () => {
  const { s } = inspected(), root = path.join(s.vol, "dev"), dev = path.join(s.home, "dev");
  mk(path.join(root, "a-stray"));
  fs.symlinkSync(path.join(root, "lab"), path.join(dev, "lab-link"));
  assert.deepEqual(kinds(checkLayout(s.env)), [`unknown-entry ${root}/a-stray`]);
  // The first listing of the external root still works. After it every path on the volume is gone.
  const onVolume = (p) => p === s.vol || String(p).startsWith(s.vol + path.sep);
  let gone = false;
  const original = fs.readdirSync;
  fs.readdirSync = function (p, ...rest) { const names = original.call(this, p, ...rest); if (p === root) gone = true; return names; };
  let r;
  try { r = failing("lstatSync", "ENOENT", (p) => gone && onVolume(p), () => checkLayout(s.env)); } finally { fs.readdirSync = original; }
  assert.equal(gone, true);
  assert.deepEqual(r.roots.map((x) => [x.name, x.checked]), [["internal", true], ["external", false]]);
  assert.deepEqual(r.findings, []); assert.equal(lastLine(r), PARTIAL);
  assert.ok(r.notes.includes("External was disconnected, changed or became unreadable during the check; nothing on it was judged"));
  // A listing that fails only at the last look counts as well.
  let looks = 0;
  r = failing("readdirSync", "EPERM", (p) => p === root && ++looks > 1, () => checkLayout(s.env));
  assert.equal(r.roots[1].checked, false); assert.deepEqual(r.findings, []);
});

test("a README that access rules hide is reported as such, without advice to move it", () => {
  const { s } = inspected(), readme = path.join(s.vol, "dev", "README.md");
  const r = failing("openSync", "EPERM", (p) => p === readme, () => checkLayout(s.env));
  assert.deepEqual(r.findings, [{ kind: "readme-drift", path: readme, detail: "cannot be read (EPERM)" }]);
});

test("settings that check nothing are notes", () => {
  const { s } = inspected(), dev = path.join(s.home, "dev"), text = fs.readFileSync(s.config, "utf8");
  fs.symlinkSync(path.join(dev, "records"), path.join(dev, "source", "linked"));
  for (const pattern of ["record/*", "source/linked/*"]) {
    fs.writeFileSync(s.config, text.replace(/^DEV_SIZE_DIRS=.*$/m, `DEV_SIZE_DIRS="records/* ${pattern}"`));
    const r = checkLayout(s.env);
    assert.deepEqual(r.notes, [`DEV_SIZE_DIRS entry ${pattern} matches no folder below ${dev}; nothing measured`]);
    assert.equal(lastLine(r), PARTIAL);
  }
  fs.writeFileSync(s.config, text.replace(/^DEV_LAYOUT=.*\n/gm, ""));
  assert.ok(checkLayout(s.env).notes.includes("DEV_REPO_DIRS and DEV_SIZE_DIRS checked nothing: ~/dev has no DEV_LAYOUT line"));
});

test("the folders macOS keeps on a volume are no findings when the volume is the external root", () => {
  const s = layoutSim(), hidden = [".Trashes", ".fseventsd", ".Spotlight-V100", ".TemporaryItems", ".DocumentRevisions-V100"];
  fs.writeFileSync(s.config, fs.readFileSync(s.config, "utf8").replace(/^DEV_EXTERNAL=.*$/m, `DEV_EXTERNAL=${s.vol}`));
  for (const name of [...hidden, ".other"]) fs.mkdirSync(path.join(s.vol, name));
  fs.mkdirSync(path.join(s.home, "dev", ".Trashes"));
  const unknown = checkLayout(s.env).findings.filter((f) => f.kind === "unknown-entry").map((f) => path.relative(s.root, f.path)).sort();
  assert.deepEqual(unknown, ["Volumes/External/.other", "Volumes/External/dev", "home/dev/.Trashes"]);
});

test("layout exit 2 on invalid layout entries, invalid policy and argument errors", () => {
  for (const line of ['DEV_LAYOUT="source bogus Wrong class"', 'DEV_LAYOUT="../up keep Escapes"', 'DEV_LAYOUT="x keep DEV_EXTERNAL_ROOT Reserved"',
    'DEV_LAYOUT="source keep Twice"']) {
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
  assert.match(mac, /managed is cleared only through `clean-development cleanup`/);
  const ext = fs.readFileSync(path.join(s.vol, "dev", "README.md"), "utf8");
  assert.ok(ext.startsWith(`# ${s.vol}/dev\n`));
  assert.ok(ext.indexOf("`records/`") < ext.indexOf("`source/`"), "own root first");
  // Changing the data makes the written README drift; rewriting is idempotent.
  fs.appendFileSync(s.config, 'DEV_RULE="A third rule."\n');
  assert.equal(result(check(s), 1).findings.filter((f) => f.kind === "readme-drift").length, 2);
  cli(s, ["layout", "--write-readmes"]);
  const once = fs.readFileSync(path.join(s.home, "dev", "README.md"), "utf8");
  const again = cli(s, ["layout", "--write-readmes"]);
  assert.equal(again.stdout, `unchanged ${s.home}/dev/README.md\nunchanged ${s.vol}/dev/README.md\n`); assert.equal(again.status, 0);
  assert.equal(fs.readFileSync(path.join(s.home, "dev", "README.md"), "utf8"), once);
  assert.equal(result(check(s), 0).findings.length, 0);
  // A symlinked README is never replaced.
  fs.rmSync(path.join(s.home, "dev", "README.md"));
  fs.symlinkSync(path.join(s.root, "elsewhere.md"), path.join(s.home, "dev", "README.md"));
  const linked = cli(s, ["layout", "--write-readmes"]);
  assert.equal(linked.status, 1); assert.match(linked.stdout, /home\/dev\/README\.md is a link and was left alone/);
  assert.equal(fs.existsSync(path.join(s.root, "elsewhere.md")), false);
});

test("a generated README gives each drive its own class of a folder that both declare", () => {
  const s = layoutSim({ extra: 'DEV_LAYOUT="notes keep DEV_NOTES Durable notes"\nDEV_EXTERNAL_LAYOUT="notes scratch Copies of notes"' });
  for (const root of [path.join(s.home, "dev"), path.join(s.vol, "dev")]) fs.mkdirSync(path.join(root, "notes"));
  assert.equal(cli(s, ["layout", "--write-readmes"]).status, 0);
  const rows = (root, name) => fs.readFileSync(path.join(root, "dev/README.md"), "utf8").split("\n").filter((line) => line.startsWith(`| \`${name}/\``));
  const internal = "| `notes/` | keep | Durable notes | internal |", external = "| `notes/` | scratch | Copies of notes | External |";
  assert.deepEqual(rows(s.home, "notes"), [internal, external]);
  assert.deepEqual(rows(s.vol, "notes"), [external, internal], "own drive first");
  // The control: the same class on both drives needs one row.
  assert.deepEqual(rows(s.home, "records"), ["| `records/` | keep | Paperwork per project | internal and External |"]);
  assert.equal(result(check(s), 0).findings.length, 0);
});

test("a hand-authored README stays as it is and does not stop the other root", () => {
  const s = layoutSim();
  assert.equal(cli(s, ["layout", "--write-readmes"]).status, 0);
  const own = path.join(s.home, "dev", "README.md"), other = path.join(s.vol, "dev", "README.md");
  fs.appendFileSync(own, "\nOur handwritten recovery notes.\n");
  fs.chmodSync(own, 0o640);
  fs.appendFileSync(s.config, 'DEV_RULE="A new rule would update both generated files."\n');
  const before = snapshot(own);
  const write = cli(s, ["layout", "--write-readmes"]);
  assert.equal(write.status, 1, write.stdout + write.stderr);
  assert.deepEqual(snapshot(own), before);
  assert.match(write.stdout, new RegExp(`^note: ${own} has content of its own and was left alone; .*\nwrote ${other}\n$`));
  assert.match(fs.readFileSync(other, "utf8"), /A new rule/);
  const findings = result(check(s), 1).findings;
  assert.deepEqual(findings.map((item) => item.path), [own]); assert.match(findings[0].detail, /preserv/i);
  // An ignored README is left out by both commands and is no reason to fail.
  fs.writeFileSync(s.config, fs.readFileSync(s.config, "utf8").replace(/^DEV_IGNORE=.*$/m, 'DEV_IGNORE="private* README.md"'));
  const ignored = cli(s, ["layout", "--write-readmes"]);
  assert.equal(ignored.status, 0); assert.ok(ignored.stdout.includes(`README.md is an ignored name; ${own} not written`));
  assert.deepEqual(snapshot(own), before);
  assert.equal(result(check(s), 0).findings.length, 0);
});

test("a README is written on a drive without hard links, and a failed write does not hide the other one", () => {
  const s = layoutSim(), files = [path.join(s.home, "dev", "README.md"), path.join(s.vol, "dev", "README.md")];
  assert.deepEqual(failing("linkSync", "ENOTSUP", () => true, () => writeReadmes(s.env)), { lines: files.map((file) => `wrote ${file}`), status: 0 });
  assert.deepEqual(checkLayout(s.env).findings, []);
  for (const file of files) fs.rmSync(file);
  assert.deepEqual(failing("linkSync", "ENOSPC", (tmp, file) => file === files[1], () => writeReadmes(s.env)),
    { lines: [`wrote ${files[0]}`, `error: ${files[1]} not written (ENOSPC)`], status: 2 });
  assert.deepEqual(files.map((file) => fs.existsSync(file)), [true, false]);
  assert.deepEqual(fs.readdirSync(path.join(s.vol, "dev")).filter((name) => name.endsWith(".tmp")), []);
});

test("a refresh keeps the permission bits of a README, and a new one follows the umask", () => {
  const s = layoutSim(), readme = path.join(s.home, "dev", "README.md"), mode = () => fs.statSync(readme).mode & 0o777;
  const umask = process.umask(0o077);
  try { writeReadmes(s.env); } finally { process.umask(umask); }
  assert.equal(mode(), 0o600);
  fs.appendFileSync(s.config, 'DEV_RULE="A third rule."\n');
  assert.ok(writeReadmes(s.env).lines.includes(`wrote ${readme}`)); assert.equal(mode(), 0o600);
});

test("layout escapes a backslash beside a table separator", () => {
  const s = layoutSim({ extra: String.raw`DEV_LAYOUT="archive keep Keep \| Restore"` });
  assert.equal(cli(s, ["layout", "--write-readmes"]).status, 0);
  const readme = fs.readFileSync(path.join(s.home, "dev", "README.md"), "utf8");
  assert.ok(readme.includes(String.raw`| Keep \\\| Restore | internal |`));
});

test("placeholders and entities in purposes and rules stay visible when the README is rendered", () => {
  const s = layoutSim({ extra: "DEV_LAYOUT=\"archive keep One <year> each, R&D & &lt; as text\"\nDEV_RULE=\"A project's paperwork goes in records/<project>/; scratch goes in work/.\"" });
  writeReadmes(s.env);
  const readme = fs.readFileSync(path.join(s.home, "dev", "README.md"), "utf8");
  assert.ok(readme.includes(String.raw`| One \<year> each, R&D & \&lt; as text |`));
  assert.ok(readme.includes(String.raw`3. A project's paperwork goes in records/\<project>/; scratch goes in work/.`));
  assert.deepEqual(checkLayout(s.env).findings, []);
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
      assert.equal(context(s.env).work, want);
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
    // Without DEV_EXTERNAL the parent of LAB_ROOT is the external work root.
    const legacy = sim();
    assert.equal(shellEnv(legacy, shell, { DEV_ENV_INSPECT_ONLY: "1" }).CLEAN_DEV_WORK, path.join(legacy.vol, "dev"));
    assert.equal(context(legacy.env).work, path.join(legacy.vol, "dev"));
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
  // An invalid layout never breaks the line; the line says so.
  fs.appendFileSync(s.config, 'DEV_LAYOUT="x bogus y"\n');
  assert.match(line(hook(s, "session-start", "claude")), /; layout: invalid, run clean-development layout --check/);
});

test("cleanup honours the keep marker and never lists keep folders", () => {
  const s = layoutSim();
  const work = path.join(s.vol, "dev", "work");
  const now = Date.now() + 40 * DAY;
  const job = (name) => { const d = path.join(work, "jobs", "proj", name); mk(path.join(d, ".done")); mk(path.join(d, "out.txt")); return d; };
  const plain = job("plain"), marked = job("marked"), nested = job("nested");
  mk(path.join(marked, ".clean-development-keep"), "");
  mk(path.join(nested, "release", ".clean-development-keep"), "");
  const build = path.join(s.ext, "builds", "marked");
  mk(path.join(build, "release", ".clean-development-keep"), "");
  const unmarked = path.join(s.ext, "builds", "unmarked"), project = path.join(s.home, "dev", "source", "proj");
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
