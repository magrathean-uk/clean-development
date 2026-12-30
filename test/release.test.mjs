import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { treeDigest } from "../runtime/lib/release.mjs";
import { VERSION } from "../runtime/lib/conf.mjs";
import { NO_MAINTENANCE, mk, plugin, sim } from "./helpers.mjs";

test("release digest is identical for trees created under umask 022 and 077", () => {
  const s = sim({ mounted: false }), masks = [0o022, 0o077];
  const roots = masks.map((mask) => {
    const root = path.join(s.root, String(mask)), previous = process.umask(mask);
    try {
      fs.mkdirSync(path.join(root, "nested"), { recursive: true });
      fs.writeFileSync(path.join(root, "nested/data"), "same bytes");
      fs.writeFileSync(path.join(root, "tool"), "#!/bin/sh\n", { mode: 0o777 });
    } finally { process.umask(previous); }
    return root;
  });
  assert.notEqual(fs.statSync(path.join(roots[0], "tool")).mode, fs.statSync(path.join(roots[1], "tool")).mode);
  assert.equal(treeDigest(roots[0]), treeDigest(roots[1]));
  fs.chmodSync(path.join(roots[1], "nested"), 0o700);
  fs.chmodSync(path.join(roots[1], "nested/data"), 0o640);
  assert.equal(treeDigest(roots[0]), treeDigest(roots[1]));
});

test("release digest detects content, relative name and executable-bit changes", () => {
  const s = sim({ mounted: false }), root = path.join(s.root, "release");
  const file = mk(path.join(root, "data"), "before"), before = treeDigest(root);
  fs.writeFileSync(file, "after"); assert.notEqual(treeDigest(root), before);
  fs.writeFileSync(file, "before"); assert.equal(treeDigest(root), before);
  fs.chmodSync(file, 0o700); assert.notEqual(treeDigest(root), before);
  fs.chmodSync(file, 0o600); assert.equal(treeDigest(root), before);
  fs.renameSync(file, path.join(root, "renamed")); assert.notEqual(treeDigest(root), before);
});

test("release digest rejects a bundled file that would replace a runtime entry", () => {
  const s = sim({ mounted: false }), root = path.join(s.root, "release");
  const bundled = mk(path.join(s.root, "installer.mjs"));
  mk(path.join(root, "installer.mjs"));
  assert.throws(() => treeDigest(root, [bundled]), (error) => {
    assert.match(error.message, /duplicate release entry: installer\.mjs/);
    console.log(`negative release digest: ${error.message}`);
    return true;
  });
});

test("release digest rejects linked roots, linked entries and special files", () => {
  const s = sim({ mounted: false }), root = path.join(s.root, "release"), file = mk(path.join(root, "data"));
  const alias = path.join(s.root, "alias"); fs.symlinkSync(root, alias);
  assert.throws(() => treeDigest(alias), /not a real directory/);
  fs.symlinkSync(file, path.join(root, "linked"));
  assert.throws(() => treeDigest(root), /contains a symlink/);
  fs.unlinkSync(path.join(root, "linked"));
  assert.throws(() => treeDigest(file), /not a real directory/);
  const fifo = path.join(root, "fifo"), result = spawnSync("/usr/bin/mkfifo", [fifo], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.throws(() => treeDigest(root), /contains a special file/);
});

test("release digest ignores Finder .DS_Store files at every level", () => {
  const s = sim({ mounted: false }), root = path.join(s.root, "release");
  mk(path.join(root, "data"), "bytes"); mk(path.join(root, "nested", "tool"), "#!/bin/sh\n");
  const bundled = mk(path.join(s.root, "installer.mjs"), "installer");
  const before = treeDigest(root), withBundled = treeDigest(root, [bundled]);
  mk(path.join(root, ".DS_Store"), "finder root"); mk(path.join(root, "nested", ".DS_Store"), "finder nested");
  assert.equal(treeDigest(root), before);
  assert.equal(treeDigest(root, [bundled]), withBundled);
  mk(path.join(root, ".DS_Store.bak"), "not finder"); assert.notEqual(treeDigest(root), before, "only the exact name is ignored");
  assert.throws(() => treeDigest(root, [mk(path.join(s.root, "x", ".DS_Store"), "bundled")]), /duplicate release entry: \.DS_Store/);
});

test("release digest ignores a .DS_Store that is not a regular file, but still refuses other special entries", () => {
  const s = sim({ mounted: false }), root = path.join(s.root, "release");
  mk(path.join(root, "data"), "bytes");
  const before = treeDigest(root);
  fs.symlinkSync(path.join(root, "data"), path.join(root, ".DS_Store"));
  assert.equal(treeDigest(root), before);
  fs.symlinkSync(path.join(root, "data"), path.join(root, "link"));
  assert.throws(() => treeDigest(root), /symlink/);
});

test("the release check refuses runtime or installer bytes that differ from the tag of the version", () => {
  const s = sim({ mounted: false }), root = path.join(s.root, "package");
  const files = ["runtime", "machine", "fragments", "skills", "scripts", ".claude-plugin", ".codex-plugin", "package.json", "plugin.json",
    "install.sh", "installer.mjs", "install-lock.mjs"];
  for (const name of files) fs.cpSync(path.join(plugin, name), path.join(root, name), { recursive: true });
  const git = (...args) => {
    const r = spawnSync("git", [...NO_MAINTENANCE, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
      "-c", "tag.gpgsign=false", "-C", root, ...args], { env: s.env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  };
  const check = () => spawnSync(process.execPath, [path.join(root, "scripts/check-release.mjs")], { env: s.env, encoding: "utf8", timeout: 30000 });
  const passes = (why) => { const r = check(); assert.equal(r.status, 0, `${why}: ${r.stderr}`); assert.equal(r.stderr, ""); };
  const refuses = (tag, file) => {
    const r = check();
    assert.equal(r.status, 1, file);
    assert.equal(r.stderr, `changed since the tag ${tag}, so this needs a new version: ${file}\n`);
  };
  fs.copyFileSync(path.join(plugin, ".gitignore"), path.join(root, ".gitignore"));
  passes("no Git");
  git("init", "-q"); git("add", "."); git("commit", "-qm", "release");
  const module = path.join(root, "runtime/lib/format.mjs"), original = fs.readFileSync(module);
  fs.appendFileSync(module, "// later\n");
  passes("no tag");
  fs.writeFileSync(module, original);
  // The other spelling of the tag: one refusal shows that it is found. The rest is the same code for both.
  git("tag", VERSION);
  fs.appendFileSync(module, "// later\n");
  refuses(VERSION, "runtime/lib/format.mjs");
  fs.writeFileSync(module, original);
  git("tag", "-d", VERSION);
  const tag = `v${VERSION}`;
  git("tag", tag);
  passes("as tagged");
  for (const name of ["runtime/lib/format.mjs", "installer.mjs", "install-lock.mjs"]) {
    const file = path.join(root, name), bytes = fs.readFileSync(file);
    fs.appendFileSync(file, "// later\n");
    refuses(tag, name);
    fs.writeFileSync(file, bytes);
  }
  const added = mk(path.join(root, "runtime/lib/added.mjs"), "");
  refuses(tag, "runtime/lib/added.mjs"); // the installer would copy it too
  fs.unlinkSync(added);
  mk(path.join(root, "docs/later.md")); passes("a file outside the release");
  // Git ignores this one, but the installer would copy it. It leaves out .DS_Store, and what lies elsewhere.
  mk(path.join(root, "runtime/lib/.DS_Store")); mk(path.join(root, "scripts/debug.log")); passes("ignored files that are not released");
  for (const name of ["runtime/debug.log", "runtime/lib/caf\u00e9 cache.pyc"]) {
    const extra = mk(path.join(root, name)), r = check();
    assert.equal(r.status, 1, name);
    assert.equal(r.stderr, `not in the tag ${tag} and ignored by Git, but the installer would copy it, so remove it: ${name}\n`);
    fs.unlinkSync(extra);
  }
  // A committed change counts as well.
  fs.appendFileSync(module, "// later\n"); git("commit", "-qam", "later"); refuses(tag, "runtime/lib/format.mjs");
  fs.writeFileSync(module, original); git("commit", "-qam", "back");
});
