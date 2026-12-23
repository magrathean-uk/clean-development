import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { mk, plugin, sim, snapshot } from "./helpers.mjs";
import { loadConf } from "../runtime/lib/conf.mjs";
import { context, detect, PROBE_FILE, VOLUME_ID_FILE } from "../runtime/lib/storage.mjs";

function shellMode(s, shell, inspect = true) {
  const r = spawnSync(shell, ["-c", '. "$1"; printf "%s|%s" "$CLEAN_DEV_MODE" "$DEVCACHE"', "fixture", path.join(plugin, "machine", "env.zsh")], {
    cwd: s.root, env: { ...s.env, HOMEBREW_PREFIX: "/opt/homebrew", DEV_ENV_INSPECT_ONLY: inspect ? "1" : "0" }, encoding: "utf8", timeout: 5000 });
  assert.equal(r.status, 0, r.stderr); return r.stdout;
}

for (const shell of ["/bin/zsh", "/bin/bash"]) {
  test(`${shell}: storage policy is data even in ordinary and inspection shells`, () => {
    for (const inspect of [true, false]) {
      const s = sim();
      const sentinel = path.join(s.root, "must-not-execute");
      fs.appendFileSync(s.config, `INTERNAL_ROOT=$(touch ${sentinel})\n`);
      assert.equal(shellMode(s, shell, inspect), `internal|${s.int}`);
      assert.equal(fs.existsSync(sentinel), false);
    }
    const s = sim();
    const literal = path.join(s.root, "literal");
    fs.appendFileSync(s.config, `HOME_DOT_ALLOW="safe; touch ${literal}"\n`);
    assert.equal(shellMode(s, shell), `external|${s.ext}`);
    assert.equal(fs.existsSync(literal), false, "metacharacters remain literal values, never shell commands");
  });
}

test("a missing or empty policy file says that the defaults apply", () => {
  const s = sim();
  fs.writeFileSync(s.config, "# nothing set\n");
  assert.deepEqual(loadConf(s.env).warnings, [`${s.config} has no settings, so the defaults apply`]);
  fs.unlinkSync(s.config);
  const conf = loadConf(s.env);
  assert.deepEqual(conf.warnings, [`${s.config} is missing, so the defaults apply`]);
  assert.equal(conf.valid, true); assert.equal(conf.policyMissing, true);
  assert.equal(loadConf(sim().env).policyMissing, false);
  assert.deepEqual(loadConf(sim().env).warnings, [], "the sample gives no warning");
});

// Their values stay accepted for the releases that read them, but an old file still promises limits that are gone.
test("a key that once limited or pruned something gives a warning and leaves the policy valid", () => {
  const s = sim();
  const keys = ["DEPS_CAP_GB", "DEPS_MIN_IDLE_HOURS", "EXTERNAL_BUILD_DAYS", "EXTERNAL_PRUNE_EVERY_DAYS", "INTERNAL_BUILD_IDLE_HOURS", "SESSION_STALE_HOURS"];
  fs.appendFileSync(s.config, [...keys, "INTERNAL_MIN_FREE_GB"].map((key) => `${key}=2\n`).join(""));
  const conf = loadConf(s.env);
  assert.equal(conf.valid, true, conf.errors.join("; "));
  assert.deepEqual(conf.warnings, keys.map((key) => `${key} is set in storage.conf but no longer limits or prunes anything`));
});

test("ignored names lose one trailing slash", () => {
  const s = sim();
  fs.appendFileSync(s.config, 'DEV_IGNORE="private/ *.key"\nDEV_EXTERNAL_IGNORE=secret/\n');
  const conf = loadConf(s.env);
  assert.deepEqual([conf.devIgnore, conf.devExternalIgnore], [["private", "*.key"], ["secret"]]);
});

const readOnly = { probe: false, create: false };

test("the cache must lie on the device of the mount point, and the mount point on another than its parent", (t) => {
  const s = sim(), conf = loadConf(s.env), env = { ...s.env, DEV_STORAGE_VOLUME_TEST: "strict" };
  const { statSync } = fs;
  let devices;
  t.mock.method(fs, "statSync", (p, ...rest) => {
    const st = statSync(p, ...rest), dev = devices[[path.dirname(s.vol), s.vol, s.ext].indexOf(p)];
    if (dev) st.dev = dev;
    return st;
  });
  const select = (...list) => { devices = list; return detect(conf, env, readOnly); };
  assert.deepEqual(select(1, 2, 2), { mode: "external", root: s.ext, mounted: true, reason: "External mounted and writable" });
  assert.deepEqual(select(1, 1, 1), { mode: "internal", root: s.int, mounted: false, reason: `${s.vol} exists but is not a mount point` });
  assert.deepEqual(select(1, 2, 3), { mode: "internal", root: s.int, mounted: true, reason: `${s.ext} is on another volume than ${s.vol}` });
});

test("a drive without the policy's value is named, and gets no cache folder", () => {
  const s = sim();
  fs.appendFileSync(s.config, "EXTERNAL_VOLUME_ID=our-drive-1\n");
  const conf = loadConf(s.env), file = path.join(s.ext, VOLUME_ID_FILE);
  assert.equal(detect(conf, s.env, readOnly).reason, `${file} does not match EXTERNAL_VOLUME_ID (not found)`);
  mk(file, "another-drive\n");
  assert.equal(detect(conf, s.env).reason, `${file} does not match EXTERNAL_VOLUME_ID (different value)`);
  assert.deepEqual(fs.readdirSync(s.ext), [VOLUME_ID_FILE]);
  fs.rmSync(s.ext, { recursive: true });
  assert.equal(detect(conf, s.env).mode, "internal");
  assert.equal(fs.existsSync(s.ext), false);
});

test("a probe file that cannot be opened for writing means internal storage, and is never changed", (t) => {
  const s = sim(), conf = loadConf(s.env), file = path.join(s.ext, PROBE_FILE);
  assert.equal(detect(conf, s.env, readOnly).mode, "external");
  assert.deepEqual(fs.readdirSync(s.ext), [], "a missing probe file is not created");
  mk(file, "");
  const before = snapshot(s.vol);
  assert.equal(detect(conf, s.env, readOnly).mode, "external");
  assert.deepEqual(snapshot(s.vol), before);
  const { openSync } = fs;
  const open = t.mock.method(fs, "openSync", (p, ...rest) => {
    if (p === file) throw Object.assign(new Error("denied"), { code: "EPERM" });
    return openSync(p, ...rest);
  });
  const denied = detect(conf, s.env, readOnly);
  assert.deepEqual([denied.mode, denied.mounted, denied.reason], ["internal", true, `${s.ext} not writable (EPERM)`]);
  open.mock.restore();
  fs.unlinkSync(file); fs.symlinkSync(mk(path.join(s.vol, "target")), file);
  assert.equal(detect(conf, s.env, readOnly).reason, `${s.ext} not writable (${PROBE_FILE} is not a regular file)`);
});

test("work folders of earlier settings stay known, the current one first", () => {
  const s = sim(), at = (...parts) => path.join(s.vol, ...parts), home = (name) => path.join(s.home, "dev", name);
  // Nothing was made yet at ~/dev/work, and ~/dev/machine always exists.
  assert.deepEqual(context(s.env).works, [at("dev"), home("machine")]);
  for (const dir of [at("dev", "work"), home("work")]) fs.mkdirSync(dir);
  assert.deepEqual(context(s.env).works, [at("dev"), at("dev", "work"), home("work"), home("machine")]);
  fs.appendFileSync(s.config, `DEV_EXTERNAL=${s.vol}/dev\n`);
  assert.equal(context(s.env).work, at("dev", "work"));
  assert.deepEqual(context(s.env).works, [at("dev", "work"), at("dev"), home("work"), home("machine")]);
  fs.mkdirSync(at("place"));
  fs.appendFileSync(s.config, `LAB_ROOT=${s.vol}/place/lab\n`);
  assert.deepEqual(context(s.env).works, [at("dev", "work"), at("place"), at("dev"), home("work"), home("machine")]);
  // Without the drive only the folders of the home count, and a link is never one of them.
  const away = { ...s.env, DEV_STORAGE_VOLUME_TEST: "absent" };
  assert.deepEqual(context(away).works, [home("work"), home("machine")]);
  fs.rmdirSync(home("work")); fs.symlinkSync(at("dev", "work"), home("work"));
  assert.equal(context(away).work, null);
  assert.deepEqual(context(away).works, [home("machine")]);
});

test("invalid project paths cannot name Git metadata through dot or nested components", async () => {
  const { validateV2 } = await import("../runtime/lib/project.mjs");
  const schema = JSON.parse(fs.readFileSync(path.join(plugin, "schemas", "project-config.schema.json")));
  const pattern = new RegExp(schema.oneOf[0].properties.buildDirs.items.pattern);
  for (const rel of [".", "./.git", "a/../outside", "a/.git", "a/./b", "a//b", "a/", "a/line\nbreak"]) {
    assert.ok(validateV2({ schemaVersion: 2, buildDirs: [rel] }).length, rel);
    assert.equal(pattern.test(rel), false, `schema ${JSON.stringify(rel)}`);
  }
  assert.equal(validateV2({ schemaVersion: 2, buildDirs: [".github-output", ".build", "a/b"] }).length, 0);
  for (const rel of [".github-output", ".build", "a/b"]) assert.equal(pattern.test(rel), true, rel);
});
