// Rollback and recovery: their order, what they do with later edits, and what a person is told. Preview notes.
import { test as nodeTest } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { hookShimPath, runtimeRoot, VERSION } from "../runtime/lib/conf.mjs";
import { hookGroup, installPackage, restore, treeDigest } from "../installer.mjs";
import { mk, NO_MAINTENANCE, plugin, sim } from "./helpers.mjs";

const test = (name, fn) => nodeTest(name, { skip: process.platform === "darwin" ? false : "Darwin-only: runs the real installer (kernel flock)" }, fn);
const installer = (s, ...args) => spawnSync(process.execPath, [path.join(plugin, "installer.mjs"), ...args], {
  cwd: s.root, env: s.env, encoding: "utf8", timeout: 30000 });
const rollback = (s, id) => installer(s, "--rollback", id);
const receiptId = (installed) => JSON.parse(fs.readFileSync(installed.receipt, "utf8")).id;

test("rollback refuses an install below a later committed one and accepts them in reverse order", () => {
  const s = sim({ mounted: false });
  const wrapper = path.join(s.home, "dev/machine/bin/clean-development"), envFile = path.join(s.home, "dev/machine/env.zsh");
  const first = receiptId(installPackage(plugin, s.env));
  const second = receiptId(installPackage(plugin, s.env, { config: true }));
  const before = treeDigest(s.home);
  const refused = rollback(s, first);
  assert.equal(refused.status, 1, refused.stdout);
  assert.ok(refused.stderr.includes(`roll back ${second} first`), refused.stderr);
  assert.equal(treeDigest(s.home), before, "a refused rollback changes no byte");
  for (const [id, wrapperStays] of [[second, true], [first, false]]) {
    const result = rollback(s, id);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).status, "rolled-back");
    assert.equal(fs.existsSync(envFile), false);
    assert.equal(fs.existsSync(wrapper), wrapperStays);
  }
});

test("rollback refuses an install below a later unfinished one", () => {
  const s = sim({ mounted: false });
  const first = receiptId(installPackage(plugin, s.env)), later = installPackage(plugin, s.env, { config: true });
  const receipt = JSON.parse(fs.readFileSync(later.receipt, "utf8"));
  fs.writeFileSync(later.receipt, JSON.stringify({ ...receipt, status: "activating" }));
  const before = treeDigest(s.home), refused = rollback(s, first);
  assert.equal(refused.status, 1, refused.stdout);
  assert.ok(refused.stderr.includes(`is unfinished (activating); recover ${receipt.id} first`), refused.stderr);
  assert.equal(treeDigest(s.home), before, "a refused rollback changes no byte");
});

test("an install made after the clock was set back still counts as the later one", (t) => {
  const s = sim({ mounted: false }), first = receiptId(installPackage(plugin, s.env)), now = Date.now();
  t.mock.method(Date, "now", () => now - 3600_000);
  const second = receiptId(installPackage(plugin, s.env, { config: true }));
  assert.ok(second > first, `${second} sorts after ${first}`);
});

// restore() itself needs no lock, so these parts run on every platform.
const sha = (text) => createHash("sha256").update(text).digest("hex");
const entry = (file, index, before, after) => ({ path: file, index, intent: true, beforeHash: before === null ? null : sha(before),
  beforeMode: before === null ? null : 0o600, afterHash: sha(after), afterMode: 0o600 });
for (const [name, spoil, reason] of [
  ["a missing backup", (dir) => fs.rmSync(path.join(dir, "files"), { recursive: true }), /the backup of .*settings\.json is missing or damaged/],
  ["a damaged backup", (dir) => fs.writeFileSync(path.join(dir, "files", "0"), "other"), /the backup of .*settings\.json is missing or damaged/],
  ["a folder that became a link", (dir, settings) => {
    const folder = path.dirname(settings);
    fs.renameSync(folder, `${folder}-moved`);
    fs.symlinkSync(`${folder}-moved`, folder);
  }, /unsafe recovery target: .*settings\.json \(.*\.claude is a symbolic link/]
]) nodeTest(`recovery after ${name} names the cause, restores the rest and can be finished`, () => {
  const s = sim({ mounted: false }), dir = path.join(s.root, "receipt");
  const settings = mk(path.join(s.home, ".claude/settings.json"), "after"), envFile = mk(path.join(s.home, "dev/machine/env.zsh"), "after");
  for (const file of [settings, envFile]) fs.chmodSync(file, 0o600);
  mk(path.join(dir, "files", "0"), "before");
  // The entries are restored from the last to the first, so the unusable one comes before the good one.
  const journal = { id: "receipt", status: "activating", files: [entry(envFile, 1, null, "after"), entry(settings, 0, "before", "after")] };
  spoil(dir, settings);
  const first = restore(journal, dir, s.env);
  assert.equal(first.status, "recovery-required");
  assert.equal(first.notes.length, 1); assert.match(first.notes[0], reason);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, "receipt.json"), "utf8"));
  assert.equal(saved.status, "recovery-required");
  assert.deepEqual(saved.conflicts, [settings]);
  assert.equal(fs.existsSync(envFile), false, "the other file is restored");
  assert.deepEqual(restore(saved, dir, s.env, { acceptCurrent: true }), { status: "recovered-preserving-conflicts", conflicts: [], preserved: [settings], notes: [] });
  assert.equal(fs.readFileSync(settings, "utf8"), "after", "the file that cannot be restored stays as it is");
});

nodeTest("recovery checks every path of a receipt before it changes the first file", () => {
  const s = sim({ mounted: false }), dir = path.join(s.root, "receipt"), other = mk(path.join(s.home, "notes.txt"), "after");
  const envFile = mk(path.join(s.home, "dev/machine/env.zsh"), "after");
  assert.throws(() => restore({ id: "receipt", status: "activating", files: [entry(other, 0, null, "after"), entry(envFile, 1, null, "after")] }, dir, s.env),
    /unsafe recovery target: .*notes\.txt/);
  assert.equal(fs.existsSync(envFile), true);
});

// A committed first install, as its receipt describes it, whose user has edited two files since.
function editedInstall(edit) {
  const s = sim({ mounted: false }), dir = path.join(s.root, "receipt");
  const other = { matcher: "startup", hooks: [{ type: "command", command: "other-tool" }] };
  const managed = JSON.parse(fs.readFileSync(path.join(plugin, "fragments/claude-hooks.json"), "utf8")).hooks.SessionStart[0];
  const settings = (hooks, rest = {}) => `${JSON.stringify({ model: "old", ...rest, hooks }, null, 4)}\n`;
  const before = settings({ SessionStart: [other] }), after = settings({ SessionStart: [other, managed] });
  const settingsFile = path.join(s.home, ".claude/settings.json"), shim = hookShimPath(s.env);
  for (const [file, text] of [[shim, "shim"], [s.config, "sample"], [settingsFile, after]]) { mk(file, text); fs.chmodSync(file, 0o600); }
  mk(path.join(dir, "files", "2"), before);
  const journal = { id: "receipt", status: "committed", completedAt: "then", files: [entry(shim, 0, null, "shim"), entry(s.config, 1, null, "sample"), entry(settingsFile, 2, before, after)] };
  fs.writeFileSync(s.config, "sample, edited");
  const edited = edit(settings({ SessionStart: [other, managed] }, { model: "new", permissions: { deny: ["Read(caf\u00e9)"] } }));
  fs.writeFileSync(settingsFile, edited);
  return { s, dir, journal, settingsFile, shim, edited, cleaned: settings({ SessionStart: [other] }, { model: "new", permissions: { deny: ["Read(caf\u00e9)"] } }) };
}
nodeTest("rollback takes only its own hook out of edited settings and leaves an edited storage.conf", (t) => {
  const { s, dir, journal, settingsFile, shim, cleaned } = editedInstall((text) => text), unlink = fs.unlinkSync, seen = [];
  t.mock.method(fs, "unlinkSync", (file) => { if (file === shim) seen.push(JSON.parse(fs.readFileSync(path.join(dir, "receipt.json"), "utf8")).status); return unlink(file); });
  const result = restore(journal, dir, s.env);
  assert.equal(result.status, "rolled-back");
  assert.deepEqual(result.conflicts, []); assert.deepEqual(result.preserved, [s.config]);
  assert.equal(result.notes.length, 2);
  assert.equal(fs.readFileSync(settingsFile, "utf8"), cleaned, "the rest of the file and its indentation are kept");
  assert.equal(fs.statSync(settingsFile).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(s.config, "utf8"), "sample, edited");
  assert.equal(fs.existsSync(shim), false);
  assert.deepEqual(seen, ["rolling-back"], "a rollback that is cut off leaves an unfinished receipt");
});
nodeTest("rollback leaves edited settings alone when writing them again would change a number", () => {
  const withNumber = (number) => editedInstall((text) => text.replace(/^\{/, `{\n    "scale": ${number},`));
  for (const number of ["1e-400", "-1E-400", "0.000001e-330", "1.23456789e-320", "4.9e-324", "-0", "-0.0", "1e400", "12345678901234567890"]) {
    const { s, dir, journal, settingsFile, shim, edited } = withNumber(number), result = restore(journal, dir, s.env);
    assert.ok(edited.includes(`"scale": ${number},`));
    assert.equal(result.status, "recovery-required", number);
    assert.deepEqual(result.conflicts, [settingsFile], number);
    assert.equal(fs.readFileSync(settingsFile, "utf8"), edited, number);
    assert.equal(fs.existsSync(shim), true, `${number}: the hook in the settings still needs it`);
  }
  // The controls keep their value, also where JSON.stringify writes them in another way.
  for (const number of ["0", "0.0", "0e-999", "7", "-2.50", "1e-7", "1.5e-300", "2.2250738585072e-308", "1500", "1.50E+3", "0.1", "123456789012345", "1e21"]) {
    const { s, dir, journal, settingsFile, shim } = withNumber(number), result = restore(journal, dir, s.env), text = fs.readFileSync(settingsFile, "utf8");
    assert.equal(result.status, "rolled-back", number);
    assert.equal(JSON.parse(text).scale, Number(number), number);
    assert.doesNotMatch(text, /cd-hook/, number);
    assert.equal(fs.existsSync(shim), false, number);
  }
});
nodeTest("rollback keeps the hook shim while settings that it cannot clean still call it", () => {
  const { s, dir, journal, settingsFile, shim, edited } = editedInstall((text) => text.replace("session-start claude", "session-start claude --custom"));
  const result = restore(journal, dir, s.env);
  assert.equal(result.status, "recovery-required");
  assert.deepEqual(result.conflicts, [settingsFile]);
  assert.equal(fs.readFileSync(settingsFile, "utf8"), edited);
  assert.equal(fs.readFileSync(shim, "utf8"), "shim");
  assert.ok(result.notes.some((note) => note.startsWith(`${shim} stays`)), result.notes.join("\n"));
  // Once the user has taken the entry out, the same recovery finishes and removes the shim.
  fs.writeFileSync(settingsFile, "{}\n");
  assert.equal(restore(journal, dir, s.env).status, "rolled-back");
  assert.equal(fs.existsSync(shim), false);
});


nodeTest("the installer knows the hook entry of each fragment, which a release does not contain", () => {
  for (const harness of ["claude", "codex"])
    assert.deepEqual([hookGroup(harness)], JSON.parse(fs.readFileSync(path.join(plugin, `fragments/${harness}-hooks.json`), "utf8")).hooks.SessionStart);
});
// For both harnesses: what a rollback does with settings that the user has edited since a first install.
function rollbackOf(harness, change, { before = { model: "old" } } = {}) {
  const s = sim({ mounted: false }), dir = path.join(s.root, "receipt"), shim = mk(hookShimPath(s.env), "shim");
  const file = path.join(s.home, harness === "claude" ? ".claude/settings.json" : ".codex/hooks.json"), text = (doc) => `${JSON.stringify(doc, null, 2)}\n`;
  const doc = { ...before, hooks: { SessionStart: [hookGroup(harness)] } }, after = text(doc);
  mk(path.join(dir, "files", "1"), text(before));
  mk(file, change(structuredClone(doc), text) ?? after);
  for (const p of [shim, file]) fs.chmodSync(p, 0o600);
  const journal = { id: "receipt", status: "committed", completedAt: "then", files: [entry(shim, 0, null, "shim"), entry(file, 1, text(before), after)] };
  return { s, file, shim, edited: fs.readFileSync(file, "utf8"), run: () => restore(journal, dir, s.env) };
}
for (const harness of ["claude", "codex"]) nodeTest(`rollback keeps a hook entry that is no longer as the ${harness} install wrote it, and the shim with it`, () => {
  const group = (doc) => doc.hooks.SessionStart[0];
  for (const [name, change] of Object.entries({
    timeout: (doc) => { group(doc).hooks[0].timeout = 5; },
    matcher: (doc) => { group(doc).matcher = "startup"; },
    "no matcher": (doc) => { delete group(doc).matcher; },
    "another key": (doc) => { group(doc).hooks[0].async = true; },
    "a key of the group": (doc) => { group(doc).note = "mine"; },
    "a duplicate": (doc) => { doc.hooks.SessionStart.push(structuredClone(group(doc))); },
    "a duplicate in the group": (doc) => { group(doc).hooks.push(structuredClone(group(doc).hooks[0])); }
  })) {
    const { file, shim, edited, run } = rollbackOf(harness, (doc, text) => { change(doc); return text(doc); });
    const result = run();
    assert.equal(result.status, "recovery-required", name);
    assert.deepEqual(result.conflicts, [file], name);
    assert.equal(fs.readFileSync(file, "utf8"), edited, name);
    assert.equal(fs.readFileSync(shim, "utf8"), "shim", name);
  }
  // The controls: an entry that nobody has touched, alone or beside changes elsewhere.
  for (const change of [() => null, (doc, text) => text({ ...doc, model: "new" }), (doc, text) => {
    group(doc).hooks.push({ type: "command", command: "other-tool" });
    return text(doc);
  }]) {
    const { file, shim, run } = rollbackOf(harness, change);
    assert.equal(run().status, "rolled-back");
    assert.doesNotMatch(fs.readFileSync(file, "utf8"), /cd-hook/);
    assert.equal(fs.existsSync(shim), false);
  }
});

nodeTest("the shim stays while any settings file calls it, in every JSON spelling, and goes with the last caller", () => {
  const call = (harness) => JSON.stringify({ hooks: { SessionStart: [hookGroup(harness)] } });
  const spellings = { plain: (text) => text, "escaped slashes": (text) => text.replaceAll("/", "\\/"), "code points": (text) => text.replaceAll("/", "\\u002f") };
  for (const [spelling, spell] of Object.entries(spellings)) for (const place of ["default", "moved", "restored", "conflict"]) {
    const name = `${place}, ${spelling}`, s = sim({ mounted: false }), dir = path.join(s.root, "receipt"), shim = mk(hookShimPath(s.env), "shim");
    if (place === "moved") s.env.CODEX_HOME = path.join(s.home, ".codex-work");
    const caller = path.join(s.home, { default: ".codex/hooks.json", moved: ".codex-work/hooks.json" }[place] ?? ".claude/settings.json");
    const text = call(place === "default" || place === "moved" ? "codex" : "claude");
    const before = spell(place === "conflict" ? text.replace('"timeout":30', '"timeout":5') : text), files = [entry(shim, 0, null, "shim")];
    mk(caller, before);
    if (place === "restored") {
      // The backup already had the hook, so putting it back brings a caller.
      mk(path.join(dir, "files", "1"), before);
      fs.writeFileSync(caller, "after");
      files.push(entry(caller, 1, before, "after"));
    }
    if (place === "conflict") files.push(entry(caller, 1, null, "after"));
    for (const p of [shim, caller]) fs.chmodSync(p, 0o600);
    const journal = { id: "receipt", status: "committed", completedAt: "then", files }, result = restore(journal, dir, s.env);
    assert.equal(result.status, place === "conflict" ? "recovery-required" : "rolled-back", name);
    assert.equal(fs.readFileSync(caller, "utf8"), before, name);
    assert.equal(fs.readFileSync(shim, "utf8"), "shim", name);
    assert.deepEqual(result.preserved, [shim], name);
    assert.ok(result.notes.includes(`${shim} stays, because ${caller} still calls it`), `${name}: ${result.notes.join("\n")}`);
    fs.writeFileSync(caller, "{}\n");
    assert.deepEqual(restore({ ...journal, status: "recovery-required" }, dir, s.env).conflicts, place === "restored" ? [caller] : [], name);
    assert.equal(fs.existsSync(shim), false, `${name}: nothing calls it any more`);
  }
});

nodeTest("a pipe in the place of a settings file does not hold up a rollback, and a linked file still counts", () => {
  for (const kind of ["pipe", "link", "broken link"]) {
    const s = sim({ mounted: false }), shim = mk(hookShimPath(s.env), "shim"), file = path.join(s.home, ".claude/settings.json"), dir = path.join(s.root, "receipt");
    fs.chmodSync(shim, 0o600); fs.mkdirSync(path.dirname(file));
    if (kind === "pipe") assert.equal(spawnSync("mkfifo", [file]).status, 0);
    else fs.symlinkSync(kind === "link" ? mk(path.join(s.root, "dotfiles.json"), JSON.stringify({ hooks: { SessionStart: [hookGroup("claude")] } })) : "gone", file);
    const journal = mk(path.join(dir, "journal.json"), JSON.stringify({ id: "receipt", status: "committed", files: [entry(shim, 0, null, "shim")] }));
    // In a process of its own, because a read that waits for a writer would never come back.
    const code = `import fs from "node:fs"; const { restore } = await import(process.argv[1]);
      console.log(JSON.stringify(restore(JSON.parse(fs.readFileSync(process.argv[2], "utf8")), process.argv[3], process.env)));`;
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", code, pathToFileURL(path.join(plugin, "installer.mjs")).href, journal, dir], { env: s.env, encoding: "utf8", timeout: 15000 });
    assert.equal(run.status, 0, `${kind}: ${run.error ?? run.stderr}`);
    assert.deepEqual(JSON.parse(run.stdout).preserved, kind === "broken link" ? [] : [shim], kind);
  }
});

nodeTest("the shim stays while a settings file cannot be judged", () => {
  for (const [text, stays] of [["{ broken", true], ['{"model": "x"} // note', true], ["", false], ["\uFEFF{}\n", false]]) {
    const s = sim({ mounted: false }), shim = mk(hookShimPath(s.env), "shim"), file = mk(path.join(s.home, ".claude/settings.json"), text);
    fs.chmodSync(shim, 0o600);
    const result = restore({ id: "receipt", status: "committed", files: [entry(shim, 0, null, "shim")] }, path.join(s.root, "receipt"), s.env);
    assert.equal(fs.existsSync(shim), stays, JSON.stringify(text));
    assert.equal(result.notes.some((note) => note.includes(`${file} cannot be read and may still call it`)), stays, JSON.stringify(text));
  }
});

// A policy that the user writes while an install is prepared. The local one differs from the packaged one in its cache root.
const POLICY = { kept: "preserve existing policy/defaults", source: "install source policy" };
const localPolicy = (s) => fs.readFileSync(s.config, "utf8").replace(/^INTERNAL_ROOT=.*$/m, "INTERNAL_ROOT=$HOME/dev/my-cache");
const createdPolicy = (s, phase) => {
  const mine = localPolicy(s);
  assert.ok(mine.includes("my-cache"));
  fs.unlinkSync(s.config);
  return { mine, onPhase: (p) => { if (p === phase) fs.writeFileSync(s.config, mine); } };
};
nodeTest("a preview does not plan to replace a storage.conf that appears during the preparation", () => {
  for (const replaceConfig of [false, true]) {
    const s = sim({ mounted: false }), { mine, onPhase } = createdPolicy(s, "preflight");
    const plan = installPackage(plugin, s.env, { config: true, replaceConfig, dryRun: true, onPhase });
    assert.equal(plan.policy, replaceConfig ? POLICY.source : POLICY.kept);
    assert.equal(plan.files.includes(s.config), replaceConfig);
    assert.equal(plan.notes.some((note) => note.startsWith(`${s.config} was created during the install and stays`)), !replaceConfig);
    assert.equal(fs.readFileSync(s.config, "utf8"), mine);
  }
  const s = sim({ mounted: false }), { onPhase } = createdPolicy(s, "never");
  assert.equal(installPackage(plugin, s.env, { config: true, dryRun: true, onPhase }).policy, POLICY.source);
  assert.throws(() => installPackage(plugin, s.env, { config: true, dryRun: true, onPhase: () => fs.writeFileSync(s.config, "NO_SUCH_KEY=1\n") }), /storage\.conf invalid/);
});

test("a storage.conf that appears during an install stays and applies, and only --replace-config replaces it", () => {
  for (const phase of ["preflight", "staged", "rollback-recorded"]) for (const replaceConfig of [false, true]) {
    const name = `${phase}, replace ${replaceConfig}`, s = sim({ mounted: false }), { mine, onPhase } = createdPolicy(s, phase);
    const run = () => installPackage(plugin, s.env, { config: true, replaceConfig, onPhase });
    if (replaceConfig && phase !== "preflight") {
      // Its backup is made before these phases, so an explicit replacement stops instead of losing the new file.
      assert.throws(run, /activation conflict: .*storage\.conf/, name);
      assert.equal(fs.readFileSync(s.config, "utf8"), mine, name);
      continue;
    }
    const result = run(), receipt = JSON.parse(fs.readFileSync(result.receipt, "utf8"));
    assert.equal(result.status, "committed", name);
    assert.deepEqual([result.policy, receipt.policy], Array(2).fill(replaceConfig ? POLICY.source : POLICY.kept), name);
    assert.equal(fs.readFileSync(s.config, "utf8") === mine, !replaceConfig, name);
    assert.equal(fs.existsSync(path.join(s.home, "dev/my-cache/deps")), !replaceConfig, `${name}: the folders are those of the policy in force`);
    const undone = rollback(s, receipt.id);
    assert.equal(undone.status, 0, undone.stderr);
    assert.equal(fs.readFileSync(s.config, "utf8"), mine, `${name}: a rollback keeps it or brings it back`);
  }
});

test("a new storage.conf that equals the packaged one is still the user's", (t) => {
  const s = sim({ mounted: false }), packaged = fs.readFileSync(path.join(plugin, "machine/storage.conf")), mkdir = fs.mkdirSync;
  fs.unlinkSync(s.config);
  // Between the look under the lock and the reading of the files for the receipt.
  t.mock.method(fs, "mkdirSync", (dir, ...rest) => {
    if (/installations\/[^/]+\/files$/.test(dir)) { fs.writeFileSync(s.config, packaged); fs.chmodSync(s.config, 0o644); }
    return mkdir(dir, ...rest);
  });
  const result = installPackage(plugin, s.env, { config: true }), receipt = JSON.parse(fs.readFileSync(result.receipt, "utf8"));
  assert.deepEqual([result.policy, receipt.policy], [POLICY.kept, POLICY.kept]);
  assert.ok(result.notes.some((note) => note.startsWith(`${s.config} was created during the install and stays`)), result.notes.join("\n"));
  assert.equal(rollback(s, receipt.id).status, 0);
  assert.deepEqual(fs.readFileSync(s.config), packaged);
});

test("a rollback on a real installation keeps a changed hook entry, and removes the shim once the entry is gone", () => {
  for (const [harness, relative] of [["claude", ".claude/settings.json"], ["codex", ".codex/hooks.json"]]) {
    const s = sim({ mounted: false }), file = mk(path.join(s.home, relative), "{}\n"), id = receiptId(installPackage(plugin, s.env));
    const edited = fs.readFileSync(file, "utf8").replace(/"timeout": \d+/, '"timeout": 5');
    assert.ok(edited.includes('"timeout": 5'));
    fs.writeFileSync(file, edited);
    const first = rollback(s, id);
    assert.equal(first.status, 1, first.stdout);
    assert.deepEqual(JSON.parse(first.stdout).conflicts, [file]);
    assert.equal(fs.readFileSync(file, "utf8"), edited);
    assert.equal(spawnSync("/bin/sh", [hookShimPath(s.env), "session-start", harness], { env: s.env }).status, 0, "the command in the settings still works");
    fs.writeFileSync(file, "{}\n");
    const last = installer(s, "--recover", id);
    assert.equal(last.status, 0, last.stderr);
    assert.equal(fs.existsSync(hookShimPath(s.env)), false);
  }
});

test("an install whose backups are gone can be ended and the one below it rolled back", () => {
  const s = sim({ mounted: false });
  mk(path.join(s.home, "dev/machine/env.zsh"), "# mine\n");
  const first = receiptId(installPackage(plugin, s.env)), later = installPackage(plugin, s.env, { config: true }), second = receiptId(later);
  fs.rmSync(path.join(path.dirname(later.receipt), "files"), { recursive: true });
  const failed = rollback(s, second);
  assert.equal(failed.status, 1, failed.stdout);
  assert.match(failed.stderr, /the backup of .*env\.zsh is missing or damaged/);
  const accepted = spawnSync(process.execPath, [path.join(plugin, "installer.mjs"), "--recover", second, "--accept-current"], {
    cwd: s.root, env: s.env, encoding: "utf8", timeout: 30000 });
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(JSON.parse(accepted.stdout).status, "recovered-preserving-conflicts");
  const older = rollback(s, first);
  assert.equal(older.status, 0, older.stderr);
  assert.equal(JSON.parse(older.stdout).status, "rolled-back");
});

for (const earlierReceipt of [false, true]) {
  test(`rollback of an upgrade with current hooks keeps a later settings edit${earlierReceipt ? " with a receipt that claims every file" : ""}`, () => {
    const s = sim({ mounted: false }), settings = mk(path.join(s.home, ".claude/settings.json"), '{"model":"old"}\n');
    installPackage(plugin, s.env);
    const upgrade = installPackage(plugin, s.env, { config: true });
    const receipt = JSON.parse(fs.readFileSync(upgrade.receipt, "utf8"));
    assert.equal(receipt.files.find((entry) => entry.path === settings).intent, false, "the upgrade does not claim current hooks");
    if (earlierReceipt) {
      // Earlier releases recorded a write for every file, the unchanged ones included.
      for (const entry of receipt.files) entry.intent = true;
      fs.writeFileSync(upgrade.receipt, JSON.stringify(receipt));
    }
    const edited = JSON.stringify({ ...JSON.parse(fs.readFileSync(settings, "utf8")), model: "new" });
    fs.writeFileSync(settings, edited);
    const result = rollback(s, receipt.id);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).status, "rolled-back");
    assert.equal(fs.readFileSync(settings, "utf8"), edited);
    assert.equal(fs.existsSync(path.join(s.home, "dev/machine/env.zsh")), false, "the file that the upgrade added is removed");
  });
}

test("installer names the symbolic link that makes it refuse a target", () => {
  for (const [linked, message] of [
    [".claude", "unsafe activation target: "],
    [".claude/settings.json", "unsafe activation target: "],
    ["dev/machine", "unsafe machine directory topology"]
  ]) {
    const s = sim({ mounted: false }), settings = mk(path.join(s.home, ".claude/settings.json"), '{"model":"kept"}\n');
    const link = path.join(s.home, linked), real = path.join(s.root, "dotfiles");
    fs.renameSync(link, real);
    fs.symlinkSync(real, link);
    assert.throws(() => installPackage(plugin, s.env), (error) => {
      assert.ok(error.message.startsWith(message), error.message);
      assert.ok(error.message.endsWith(`(${link} is a symbolic link; the installer does not write through links)`), error.message);
      return true;
    });
    assert.equal(fs.readlinkSync(link), real);
    assert.equal(fs.readFileSync(settings, "utf8"), '{"model":"kept"}\n');
    assert.equal(fs.existsSync(path.join(s.home, "dev/machine/bin")), false, "nothing is installed");
  }
});

// A preview takes no lock, so it runs on every platform. These homes have no harness folder unless a test makes one.
const receiptOf = (s, id) => path.join(s.home, "dev/machine/state/clean-development/installations", id, "receipt.json");
nodeTest("a preview names the unfinished transaction, or the receipt that nobody can read, before the install refuses", () => {
  const s = sim({ mounted: false }), preview = () => installPackage(plugin, s.env, { dryRun: true });
  fs.mkdirSync(path.dirname(receiptOf(s, "0-killed-before-its-first-write")), { recursive: true });
  mk(receiptOf(s, "1-done"), JSON.stringify({ id: "1-done", status: "committed", files: [] }));
  assert.equal(preview().pending, null);
  mk(receiptOf(s, "2-open"), JSON.stringify({ id: "2-open", status: "rolling-back", files: [] }));
  const open = preview();
  assert.equal(open.pending.id, "2-open"); assert.equal(open.pending.status, "rolling-back");
  assert.ok(open.pending.recover.endsWith("--recover 2-open")); assert.ok(open.notes.some((note) => note.includes(open.pending.recover)));
  for (const text of ['{"id": "1-done", "sta', "[]"]) {
    mk(receiptOf(s, "1-done"), text);
    const damaged = preview();
    assert.equal(damaged.pending.status, "unreadable");
    assert.ok(damaged.notes.some((note) => note.includes(`cannot read the install receipt ${receiptOf(s, "1-done")}`)), damaged.notes.join("\n"));
    const recovery = installer(s, "--recover", "1-done");
    assert.equal(recovery.status, 1); assert.match(recovery.stderr, /cannot read the install receipt/);
  }
});

// Receipts of committed installs, the last one unfinished if asked for.
function catalogue(s, count, unfinished = false) {
  return Array.from({ length: count }, (_, i) => mk(receiptOf(s, `2026-01-01T00-00-00-00${i}Z-fixture`),
    JSON.stringify({ status: unfinished && i === count - 1 ? "activating" : "committed", files: [] })));
}
// How often fn reads each of the files.
function readsOf(t, files, fn) {
  const { readFileSync } = fs, reads = new Map(files.map((file) => [file, 0]));
  t.mock.method(fs, "readFileSync", (file, ...rest) => { if (reads.has(file)) reads.set(file, reads.get(file) + 1); return readFileSync(file, ...rest); });
  try { fn(); } finally { t.mock.restoreAll(); }
  return [...reads.values()];
}
nodeTest("a preview reads each receipt once and still names an unfinished one and a local change", (t) => {
  for (const unfinished of [false, true]) {
    const s = sim({ mounted: false }), wrapper = mk(path.join(s.home, "dev/machine/bin/clean-development"), "mine\n"), files = catalogue(s, 3, unfinished);
    let plan;
    assert.deepEqual(readsOf(t, files, () => { plan = installPackage(plugin, s.env, { dryRun: true }); }), [1, 1, 1]);
    assert.equal(plan.pending?.status ?? null, unfinished ? "activating" : null);
    assert.ok(plan.notes.some((note) => note.startsWith(`replaces local changes: ${wrapper};`)));
    // What the last committed install left there is no local change.
    fs.writeFileSync(files[0], JSON.stringify({ status: "committed", files: [{ path: wrapper, afterHash: sha("mine\n") }] }));
    assert.ok(!installPackage(plugin, s.env, { dryRun: true }).notes.some((note) => note.startsWith("replaces local changes")));
  }
});

test("an install reads the receipts again under the lock, and what appeared since the preflight counts", (t) => {
  const s = sim({ mounted: false }), files = catalogue(s, 3), wrapper = path.join(s.home, "dev/machine/bin/clean-development");
  assert.deepEqual(readsOf(t, files, () => installPackage(plugin, s.env)), [2, 2, 2]);
  const before = fs.readFileSync(wrapper);
  const late = receiptOf(s, "9999-01-01T00-00-00-000Z-fixture");
  const receipt = (status) => (phase) => { if (phase === "preflight") mk(late, JSON.stringify({ status, files: [{ path: wrapper, afterHash: sha("theirs\n") }] })); };
  assert.throws(() => installPackage(plugin, s.env, { onPhase: receipt("activating") }), /unfinished install transaction 9999-\S+ \(activating\)/);
  assert.deepEqual(fs.readFileSync(wrapper), before);
  // Another install that was committed in between: its file is no local change.
  fs.writeFileSync(wrapper, "theirs\n");
  const { notes } = installPackage(plugin, s.env, { onPhase: receipt("committed") });
  assert.ok(!notes.some((note) => note.startsWith("replaces local changes")), notes.join("\n"));
});

nodeTest("a preview plans hooks only for a harness that has a settings folder", () => {
  const s = sim({ mounted: false }), hooks = [".claude/settings.json", ".codex/hooks.json"].map((name) => path.join(s.home, name));
  const plain = installPackage(plugin, s.env, { dryRun: true });
  assert.deepEqual(plain.files.filter((file) => hooks.includes(file)), []);
  for (const harness of ["claude", "codex"]) assert.ok(plain.notes.some((note) => note.includes(`--harness ${harness}`)), plain.notes.join("\n"));
  const chosen = installPackage(plugin, s.env, { dryRun: true, harnesses: ["codex"] });
  assert.deepEqual(chosen.files.filter((file) => hooks.includes(file)), [hooks[1]]);
  assert.ok(chosen.notes.some((note) => note.includes("/hooks in Codex")), chosen.notes.join("\n"));
  const elsewhere = path.join(s.root, "codex home"), moved = installPackage(plugin, { ...s.env, CODEX_HOME: elsewhere }, { dryRun: true });
  assert.ok(moved.notes.some((note) => note.startsWith(`CODEX_HOME is ${elsewhere}`) && note.endsWith(` '${path.join(elsewhere, "hooks.json")}'`)), moved.notes.join("\n"));
  assert.equal(installPackage(plugin, { ...s.env, CODEX_HOME: path.join(s.home, ".codex") }, { dryRun: true }).notes.some((note) => note.startsWith("CODEX_HOME")), false);
});

nodeTest("a preview says which local changes it replaces and when env.zsh stays behind", () => {
  const s = sim({ mounted: false }), envFile = path.join(s.home, "dev/machine/env.zsh"), launcher = path.join(s.home, "dev/machine/bin/clean-development");
  const notes = (options) => installPackage(plugin, s.env, { dryRun: true, ...options }).notes.filter((note) => !note.includes("--harness"));
  mk(envFile, "# from an earlier release\n"); mk(launcher, "my own script\n");
  mk(receiptOf(s, "1-done"), JSON.stringify({ id: "1-done", status: "committed", files: [{ path: envFile, afterHash: sha("# from an earlier release\n") }] }));
  assert.deepEqual(notes({}).map((note) => note.split(";")[0]), [`${envFile} differs from the one in release ${VERSION}`, `replaces local changes: ${launcher}`]);
  assert.deepEqual(notes({ config: true }).map((note) => note.split(";")[0]), [`replaces local changes: ${launcher}`], "what an install wrote is no local change");
  fs.appendFileSync(envFile, "export MINE=1\n");
  assert.ok(notes({ config: true }).some((note) => note.startsWith(`replaces local changes: ${envFile};`)));
});

test("a rollback never gives a user's own hook the Codex state of another one, and never changes other values", () => {
  const own = { hooks: [{ type: "command", command: "my-own-hook" }] }, read = (file) => fs.readFileSync(file, "utf8");
  const edited = (relative, change, before = "{}\n") => {
    const s = sim({ mounted: false }), file = mk(path.join(s.home, relative), before), id = receiptId(installPackage(plugin, s.env));
    fs.writeFileSync(file, change(read(file)));
    return { s, file, id, text: read(file) };
  };
  const addHook = (text) => { const doc = JSON.parse(text); doc.hooks.SessionStart.push(own); return JSON.stringify(doc, null, 2); };
  // With a config.toml the positions may carry trust and switches, so the file stays and the shim with it.
  const codex = edited(".codex/hooks.json", addHook);
  mk(path.join(codex.s.home, ".codex/config.toml"), "# positions matter\n");
  let run = rollback(codex.s, codex.id);
  assert.equal(run.status, 1, run.stdout);
  assert.equal(JSON.parse(run.stdout).status, "recovery-required");
  assert.equal(read(codex.file), codex.text);
  assert.ok(fs.existsSync(hookShimPath(codex.s.env)));
  // Claude Code has no such state, so only the managed hook goes.
  const claude = edited(".claude/settings.json", addHook);
  run = rollback(claude.s, claude.id);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(read(claude.file)).hooks.SessionStart, [own]);
  // A number that JavaScript cannot hold exactly would come back changed.
  const number = edited(".claude/settings.json", (text) => text.replace(/^\{/, '{\n  "theme": "dark",'), '{"id": 12345678901234567890}\n');
  run = rollback(number.s, number.id);
  assert.equal(run.status, 1, run.stdout);
  assert.equal(read(number.file), number.text);
  // Nor would one that it reads as zero.
  const tiny = edited(".claude/settings.json", (text) => text.replace(/^\{/, '{\n  "id": 1e-400,'));
  run = rollback(tiny.s, tiny.id);
  assert.equal(run.status, 1, run.stdout);
  assert.deepEqual(JSON.parse(run.stdout).conflicts, [tiny.file]);
  assert.equal(read(tiny.file), tiny.text);
});

test("the shim stays while the settings in CLAUDE_CONFIG_DIR still call it", () => {
  const s = sim({ mounted: false }), folder = path.join(s.home, ".claude-work"), settings = path.join(folder, "settings.json");
  mk(path.join(s.home, ".claude/settings.json"), "{}\n");
  s.env = { ...s.env, CLAUDE_CONFIG_DIR: folder };
  const id = receiptId(installPackage(plugin, s.env));
  mk(settings, JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: '"$HOME/dev/machine/runtime/clean-development/active/bin/cd-hook" session-start claude' }] }] } }));
  const run = rollback(s, id), result = JSON.parse(run.stdout);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(result.preserved, [hookShimPath(s.env)]);
  assert.ok(result.notes.some((note) => note.includes(settings)), result.notes.join("\n"));
  assert.equal(spawnSync("/bin/sh", [hookShimPath(s.env), "session-start", "claude"], { env: s.env }).status, 0);
});

nodeTest("the preflight refuses a release whose modules do not fit together", () => {
  const s = sim({ mounted: false }), src = path.join(s.root, "package");
  for (const name of ["runtime", "machine", "fragments", "installer.mjs", "install-lock.mjs"]) fs.cpSync(path.join(plugin, name), path.join(src, name), { recursive: true });
  const file = path.join(src, "runtime/lib/release.mjs");
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("export function treeDigest", "export function renamedDigest"));
  fs.appendFileSync(path.join(src, "runtime/lib/format.mjs"), 'import { treeDigest } from "./release.mjs";\n');
  assert.throws(() => installPackage(src, s.env, { dryRun: true }), /preflight .*treeDigest/s);
});

test("a rollback that is cut off blocks the next install and can be finished", () => {
  const s = sim({ mounted: false }), id = receiptId(installPackage(plugin, s.env)), wrapper = path.join(s.home, "dev/machine/bin/clean-development");
  const kill = mk(path.join(s.root, "kill.mjs"), `import fs from "node:fs"; const real = fs.unlinkSync;
    fs.unlinkSync = (file) => { if (file === ${JSON.stringify(wrapper)}) process.exit(71); return real(file); };`);
  const cut = spawnSync(process.execPath, ["--import", pathToFileURL(kill).href, path.join(plugin, "installer.mjs"), "--rollback", id], { cwd: s.root, env: s.env, encoding: "utf8", timeout: 30000 });
  assert.equal(cut.status, 71, cut.stderr);
  assert.throws(() => installPackage(plugin, s.env), /unfinished install transaction .* \(rolling-back\)/);
  const resumed = rollback(s, id);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(JSON.parse(resumed.stdout).status, "rolled-back");
  assert.equal(fs.existsSync(wrapper), false);
});

test("a rollback that leaves a conflict fails, and the next try names the command that finishes it", () => {
  const s = sim({ mounted: false }), id = receiptId(installPackage(plugin, s.env)), wrapper = path.join(s.home, "dev/machine/bin/clean-development");
  fs.appendFileSync(wrapper, "# mine\n");
  const first = rollback(s, id);
  assert.equal(first.status, 1);
  assert.deepEqual(JSON.parse(first.stdout).conflicts, [wrapper]);
  assert.ok(first.stderr.includes(`not restored: ${wrapper}.`) && first.stderr.includes(`--recover ${id} --accept-current`), first.stderr);
  const again = rollback(s, id);
  assert.equal(again.status, 1); assert.ok(again.stderr.includes(`--recover ${id}`), again.stderr);
  assert.equal(installer(s, "--recover", id, "--accept-current").status, 0);
});

test("an install that runs out of disk space says so, and recovery finishes later", (t) => {
  const s = sim({ mounted: false }), wrapper = mk(path.join(s.home, "dev/machine/bin/clean-development"), "old\n");
  let full = false;
  const write = fs.writeFileSync;
  t.mock.method(fs, "writeFileSync", (...args) => { if (full) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }); return write(...args); });
  let message;
  assert.throws(() => installPackage(plugin, s.env, { onPhase: (phase) => { if (phase === "file-1") { full = true; throw new Error("the first cause"); } } }), (error) => { message = error.message; return true; });
  full = false;
  assert.match(message, /^install failed: the first cause\. Restoring your previous files failed too: ENOSPC/);
  const [, id] = /--recover (\S+)\. Receipt: /.exec(message);
  assert.notEqual(fs.readFileSync(wrapper, "utf8"), "old\n");
  const recovered = installer(s, "--recover", id);
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(fs.readFileSync(wrapper, "utf8"), "old\n");
});

test("a settings change made while the installer flushes its own version is kept", (t) => {
  const s = sim({ mounted: false }), settings = mk(path.join(s.home, ".claude/settings.json"), "{}\n"), mine = '{"permissions":{"deny":["Read(x)"]}}\n';
  const chmod = fs.chmodSync;
  t.mock.method(fs, "chmodSync", (file, mode) => { chmod(file, mode); if (String(file).startsWith(`${settings}.`)) fs.writeFileSync(settings, mine); });
  assert.throws(() => installPackage(plugin, s.env), /activation conflict: .*settings\.json\. Your previous files are active again/);
  assert.equal(fs.readFileSync(settings, "utf8"), mine);
  assert.deepEqual(fs.readdirSync(path.dirname(settings)), ["settings.json"]);
});

test("recovery removes the copy of the settings that a killed install left beside them", () => {
  const s = sim({ mounted: false }), settings = mk(path.join(s.home, ".claude/settings.json"), '{"env":{"TOKEN":"made up"}}\n'), before = fs.readFileSync(settings);
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `import fs from "node:fs";
    import { installPackage } from ${JSON.stringify(pathToFileURL(path.join(plugin, "installer.mjs")).href)};
    const real = fs.renameSync;
    fs.renameSync = (from, to) => { if (to === ${JSON.stringify(settings)}) process.exit(71); return real(from, to); };
    installPackage(${JSON.stringify(plugin)}, process.env);`], { cwd: s.root, env: s.env, encoding: "utf8", timeout: 30000 });
  assert.equal(child.status, 71, child.stderr);
  assert.equal(fs.readdirSync(path.dirname(settings)).length, 2, "the killed run left its temporary file");
  const [id] = fs.readdirSync(path.dirname(path.dirname(receiptOf(s, "x"))));
  const recovered = installer(s, "--recover", id);
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.deepEqual(fs.readdirSync(path.dirname(settings)), ["settings.json"]);
  assert.deepEqual(fs.readFileSync(settings), before);
});

test("an install under a loose umask leaves nothing that another account can write, and repairs what is", (t) => {
  const s = sim({ mounted: false }), src = path.join(s.root, "package"), machine = path.join(s.home, "dev/machine"), umask = process.umask(0o002);
  t.after(() => process.umask(umask));
  for (const name of ["runtime", "machine", "fragments", "installer.mjs", "install-lock.mjs"]) fs.cpSync(path.join(plugin, name), path.join(src, name), { recursive: true });
  assert.equal(spawnSync("/bin/chmod", ["-R", "g+w", src]).status, 0);
  const loose = () => spawnSync("/usr/bin/find", ["runtime", "bin", "state"].map((name) => path.join(machine, name)).concat("(", "-perm", "-020", "-o", "-perm", "-002", ")"), { encoding: "utf8" }).stdout;
  fs.chmodSync(path.join(machine, "state/clean-development"), 0o775);
  const first = installPackage(src, s.env, { config: true });
  assert.equal(loose(), "");
  assert.ok(first.notes.some((note) => note.startsWith("write permission for other accounts is taken away from ")), first.notes.join("\n"));
  fs.chmodSync(path.join(first.runtime, "lib/conf.mjs"), 0o664);
  installPackage(src, s.env);
  assert.equal(loose(), "", "an installed release is repaired as well");
});

test("a chosen harness gets a private settings folder, and rollback removes it again", () => {
  const s = sim({ mounted: false }), folder = path.join(s.home, ".codex"), installed = installer(s, "--harness", "codex");
  assert.equal(installed.status, 0, installed.stderr);
  assert.equal(fs.statSync(folder).mode & 0o777, 0o700);
  assert.equal(fs.existsSync(path.join(s.home, ".claude")), false);
  assert.match(installed.stderr, /open \/hooks in Codex/);
  assert.equal(rollback(s, receiptId(JSON.parse(installed.stdout))).status, 0);
  assert.equal(fs.existsSync(folder), false);
});

test("the recorded rollback command works when HOME lies below a link", () => {
  const s = sim({ mounted: false, linkedHome: true }), installed = installPackage(plugin, s.env);
  const command = fs.readFileSync(installed.rollbackRecord, "utf8").split("```sh\n")[1].split("\n```")[0];
  const result = spawnSync("/bin/sh", ["-c", command], { cwd: s.root, env: s.env, encoding: "utf8", timeout: 30000 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).status, "rolled-back");
  assert.equal(fs.existsSync(path.join(s.home, "dev/machine/bin/clean-development")), false);
});

test("rollback refuses a missing older release and names policy keys that it does not know", () => {
  const s = sim({ mounted: false }), old = path.join(s.root, "old-package");
  for (const name of ["runtime", "machine", "fragments", "installer.mjs", "install-lock.mjs"]) fs.cpSync(path.join(plugin, name), path.join(old, name), { recursive: true });
  fs.writeFileSync(path.join(old, "runtime/VERSION"), "1.0.1\n");
  // Stands in for a reader from before the layout keys.
  const conf = path.join(old, "runtime/lib/conf.mjs");
  fs.writeFileSync(conf, `${fs.readFileSync(conf, "utf8").replace("export function loadConf(", "function presentReader(")}
export function loadConf(...args) { const conf = presentReader(...args); if (conf.devExternalSet) conf.errors.push("unknown policy key DEV_EXTERNAL"); return conf; }\n`);
  const first = installPackage(old, s.env), id = receiptId(installPackage(plugin, s.env));
  fs.appendFileSync(s.config, `DEV_EXTERNAL=${s.vol}/dev\n`);
  fs.renameSync(first.runtime, `${first.runtime}-moved`);
  const refused = rollback(s, id);
  assert.equal(refused.status, 1); assert.ok(refused.stderr.includes(`the previous release is no longer there: ${first.runtime}`), refused.stderr);
  assert.ok(fs.readFileSync(hookShimPath(s.env), "utf8").includes(path.join(runtimeRoot(s.env), VERSION)), "nothing was restored");
  fs.renameSync(`${first.runtime}-moved`, first.runtime);
  const result = rollback(s, id);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /release 1\.0\.1 refuses your storage\.conf \(unknown policy key DEV_EXTERNAL\)/);
});

test("the rollback record names a commit only when the source is tracked there, and says when it was changed", () => {
  const s = sim({ mounted: false }), outer = path.join(s.root, "outer"), src = path.join(outer, "package");
  for (const name of ["runtime", "machine", "fragments", "installer.mjs", "install-lock.mjs"]) fs.cpSync(path.join(plugin, name), path.join(src, name), { recursive: true });
  const git = (...args) => {
    const r = spawnSync("git", ["-C", outer, ...NO_MAINTENANCE, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { env: s.env, encoding: "utf8", timeout: 30000 });
    assert.equal(r.status, 0, r.stderr); return r.stdout.trim();
  };
  const recorded = (env = s.env) => /^Source commit: (.*)$/m.exec(fs.readFileSync(installPackage(src, env).rollbackRecord, "utf8"))[1];
  git("init", "-q"); git("commit", "-q", "--allow-empty", "-m", "unrelated");
  assert.equal(recorded(), "unavailable (source is not a Git checkout)");
  git("add", "."); git("commit", "-q", "-m", "package");
  const commit = git("rev-parse", "HEAD");
  fs.appendFileSync(path.join(src, "machine/storage.conf"), "# my drive\n");
  assert.equal(recorded(), commit, "an edited sample policy is expected");
  fs.appendFileSync(path.join(src, "fragments/merge-hooks.py"), "# changed\n");
  assert.equal(recorded(), `${commit} (with local changes)`);
  assert.match(recorded({ ...s.env, PATH: path.join(s.root, "no-programs") }), /^unavailable \(Git failed: /);
});

test("an install says why it does not use a drive that refuses a real write", (t) => {
  const s = sim(), open = fs.openSync;
  t.mock.method(fs, "openSync", (file, flags, ...rest) => {
    if (path.dirname(String(file)) === s.ext && flags === "wx") throw Object.assign(new Error("EROFS"), { code: "EROFS" });
    return open(file, flags, ...rest);
  });
  const installed = installPackage(plugin, { ...s.env, CLEAN_DEV_PROBE_RETRY_MS: "0" });
  assert.equal(installed.mode, "internal");
  assert.ok(installed.notes.some((note) => /^the external drive is not used: .*EROFS/.test(note)), installed.notes.join("\n"));
});
