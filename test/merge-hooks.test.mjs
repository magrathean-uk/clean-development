// The hook merge beside SessionStart handlers of other tools, for both harnesses.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { mk, plugin, sim } from "./helpers.mjs";

const python = process.env.CLEAN_DEV_TEST_PYTHON || ["/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/usr/bin/python3"].find((p) => fs.existsSync(p) && spawnSync(p, ["-I", "-c", "import tomllib"]).status === 0) || "python3";
const other = (name) => ({ type: "command", command: `other-tool ${name}`, timeout: 7 });

for (const harness of ["claude", "codex"]) {
  const fragmentFile = path.join(plugin, "fragments", `${harness}-hooks.json`);
  const [{ matcher, hooks: [current] }] = JSON.parse(fs.readFileSync(fragmentFile, "utf8")).hooks.SessionStart;
  const old = { type: "command", command: `"$HOME/dev/machine/runtime/clean-development/0.7.0/bin/cd-hook" session-start ${harness}`, timeout: 5 };
  const document = (groups) => ({ keep: harness, hooks: { SessionStart: groups, Other: [{ hooks: [other("event")] }] } });
  const fixture = (groups) => {
    const s = sim({ mounted: false });
    const target = mk(path.join(s.home, `.${harness}`, harness === "claude" ? "settings.json" : "hooks.json"), JSON.stringify(document(groups)));
    const merge = () => spawnSync(python, ["-I", "-B", path.join(plugin, "fragments", "merge-hooks.py"), fragmentFile, target], { cwd: s.root, env: s.env, encoding: "utf8", timeout: 15000 });
    return { s, target, merge };
  };

  for (const [name, before, after] of [
    ["before and after the managed one in its group",
      [{ matcher, hooks: [other("before"), old, other("after")] }],
      [{ matcher, hooks: [other("before"), current, other("after")] }]],
    ["in a separate group with its own matcher",
      [{ matcher: "startup", hooks: [other("separate")] }, { matcher, hooks: [old] }],
      [{ matcher: "startup", hooks: [other("separate")] }, { matcher, hooks: [current] }]],
    ["in a separate group when no managed one exists yet",
      [{ matcher: "startup", hooks: [other("separate")] }],
      [{ matcher: "startup", hooks: [other("separate")] }, { matcher, hooks: [current] }]]
  ]) test(`${harness} hook merge keeps unrelated SessionStart handlers ${name}`, () => {
    const { target, merge } = fixture(before), result = merge();
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(target, "utf8")), document(after));
  });

  for (const [name, groups, linked, reason] of [
    ["two managed SessionStart handlers", [{ matcher, hooks: [old] }, { matcher, hooks: [old] }], false, /duplicate managed handlers/],
    ["a shared group with another matcher", [{ matcher: "startup", hooks: [old, other("shared")] }], false, /shared matcher change/],
    ["a linked target", [{ matcher, hooks: [old] }], true, /refusing a linked/]
  ]) test(`${harness} hook merge refuses ${name} and changes no byte`, () => {
    const { s, target, merge } = fixture(groups), real = path.join(s.root, "linked-hooks.json");
    if (linked) { fs.renameSync(target, real); fs.symlinkSync(real, target); }
    const before = fs.readFileSync(target), result = merge();
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, reason);
    assert.deepEqual(fs.readFileSync(target), before);
    assert.equal(fs.lstatSync(target).isSymbolicLink(), linked);
    assert.equal(fs.existsSync(path.join(s.home, "dev/machine/state/clean-development/hook-backups")), false, "a refusal writes no recovery copy");
  });
}
