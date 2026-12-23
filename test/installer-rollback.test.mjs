// Rollback order, entries that an install leaves unchanged, and the cause of a refused link.
import { test as nodeTest } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { installPackage, restore, treeDigest } from "../installer.mjs";
import { mk, plugin, sim } from "./helpers.mjs";

const test = (name, fn) => nodeTest(name, { skip: process.platform === "darwin" ? false : "Darwin-only: runs the real installer (kernel flock)" }, fn);
const rollback = (s, id) => spawnSync(process.execPath, [path.join(plugin, "installer.mjs"), "--rollback", id], {
  cwd: s.root, env: s.env, encoding: "utf8", timeout: 30000 });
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

// restore() itself needs no lock, so this part runs on every platform.
for (const [name, spoil, reason] of [
  ["a missing backup", (dir) => fs.rmSync(path.join(dir, "files"), { recursive: true }), /the backup of .*settings\.json is missing or damaged/],
  ["a damaged backup", (dir) => fs.writeFileSync(path.join(dir, "files", "0"), "other"), /the backup of .*settings\.json is missing or damaged/],
  ["a folder that became a link", (dir, settings) => {
    const folder = path.dirname(settings);
    fs.renameSync(folder, `${folder}-moved`);
    fs.symlinkSync(`${folder}-moved`, folder);
  }, /unsafe recovery target: .*settings\.json \(.*\.claude is a symbolic link/]
]) nodeTest(`recovery after ${name} names the cause, restores the rest and can be finished`, () => {
  const s = sim({ mounted: false }), dir = path.join(s.root, "receipt"), sha = (text) => createHash("sha256").update(text).digest("hex");
  const settings = mk(path.join(s.home, ".claude/settings.json"), "after"), envFile = mk(path.join(s.home, "dev/machine/env.zsh"), "after");
  for (const file of [settings, envFile]) fs.chmodSync(file, 0o600);
  mk(path.join(dir, "files", "0"), "before");
  const entry = (file, index, before) => ({ path: file, index, intent: true, beforeHash: before && sha(before), beforeMode: before && 0o600, afterHash: sha("after"), afterMode: 0o600 });
  // The entries are restored from the last to the first, so the unusable one comes before the good one.
  const journal = { id: "receipt", status: "activating", files: [entry(envFile, 1, null), entry(settings, 0, "before")] };
  spoil(dir, settings);
  assert.throws(() => restore(journal, dir, s.env), (error) => reason.test(error.message) && error.message.includes("--recover receipt"));
  const saved = JSON.parse(fs.readFileSync(path.join(dir, "receipt.json"), "utf8"));
  assert.equal(saved.status, "recovery-required");
  assert.deepEqual(saved.conflicts, [settings]);
  assert.equal(fs.existsSync(envFile), false, "the other file is restored");
  assert.deepEqual(restore(saved, dir, s.env, { acceptCurrent: true }), { status: "recovered-preserving-conflicts", conflicts: [], preserved: [settings] });
  assert.equal(fs.readFileSync(settings, "utf8"), "after", "the file that cannot be restored stays as it is");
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
