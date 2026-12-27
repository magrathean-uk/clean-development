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

// Codex stores trust and preferences by position. A merge may not move a hook away from its state or onto another's.
const fragmentOf = (harness) => path.join(plugin, "fragments", `${harness}-hooks.json`);
const mergeHooks = (s, harness, target, ...flags) =>
  spawnSync(python, ["-I", "-B", path.join(plugin, "fragments/merge-hooks.py"), ...flags, fragmentOf(harness), target], { cwd: s.root, env: s.env, encoding: "utf8", timeout: 15000 });
const managed = (release, action, harness) => ({ type: "command", command: `"$HOME/dev/machine/runtime/clean-development/${release}/bin/cd-hook" ${action} ${harness}` });
const oldStop = [{ hooks: [managed("0.6.8", "stop", "codex")] }, { hooks: [other("notify")] }];
const kept = [{ hooks: [other("notify")] }];
const disabled = (key) => `[hooks.state.${key}]\nenabled = false\n`;
for (const [name, Stop, config, refusal] of [
  ["refuses to move a trusted hook", oldStop, (key) => `[hooks.state.${key("stop:1:0")}]\ntrusted_hash = "sha256:x"\n`, /stored positional trust or preferences: stop:1:0/],
  ["refuses to move a disabled hook", oldStop, (key) => disabled(key("stop:1:0")), /stored positional trust or preferences: stop:1:0/],
  ["refuses to move a hook to a position that is disabled", oldStop, (key) => disabled(key("stop:0:0")), /stored positional disablement\/preferences: stop:0:0/],
  ["refuses to move a hook when its state is no table", oldStop, (key) => `[hooks.state]\n${key("stop:1:0")} = 5\n`, /hooks\.state entry stop:1:0/],
  ["accepts a move when only the removed entry was trusted", oldStop, (key) => `[hooks.state.${key("stop:0:0")}]\ntrusted_hash = "sha256:x"\n`],
  ["adds its entry beside a disabled hook that stays in place", kept, (key) => disabled(key("stop:0:0"))],
  ["refuses a change when config.toml cannot be read", kept, () => "not toml = = =\n", /config\.toml: .*positional/]
]) test(`codex hook merge ${name}`, () => {
  const s = sim({ mounted: false });
  const target = mk(path.join(s.home, ".codex/hooks.json"), JSON.stringify({ hooks: { Stop } }));
  mk(path.join(s.home, ".codex/config.toml"), config((position) => JSON.stringify(`${target}:${position}`)));
  const before = fs.readFileSync(target);
  for (const result of [mergeHooks(s, "codex", target, "--print"), mergeHooks(s, "codex", target)]) {
    assert.equal(result.status, refusal ? 1 : 0, result.stderr);
    if (refusal) assert.match(result.stderr, refusal);
  }
  if (refusal) assert.deepEqual(fs.readFileSync(target), before);
  else assert.deepEqual(JSON.parse(fs.readFileSync(target, "utf8")).hooks.Stop, kept);
});

test("codex hook merge updates its entry beside a disabled hook, and leaves a current file alone whatever config.toml holds", () => {
  const s = sim({ mounted: false }), SessionStart = [{ matcher: "startup", hooks: [other("first")] }, { hooks: [managed("0.7.0", "session-start", "codex")] }];
  const target = mk(path.join(s.home, ".codex/hooks.json"), JSON.stringify({ hooks: { SessionStart } }));
  const config = mk(path.join(s.home, ".codex/config.toml"), disabled(JSON.stringify(`${target}:session_start:0:0`)));
  assert.match(mergeHooks(s, "codex", target).stdout, /0 added, 1 updated \(SessionStart\), 0 removed; other handlers keep their position/);
  const current = fs.readFileSync(target);
  assert.deepEqual(JSON.parse(current).hooks.SessionStart[0], SessionStart[0]);
  mk(config, "not toml = = =\n");
  const again = mergeHooks(s, "codex", target);
  assert.equal(again.status, 0, again.stderr); assert.match(again.stdout, /: unchanged\n$/);
  assert.deepEqual(fs.readFileSync(target), current);
});

test("hook merge previews say what is added, updated and removed, write nothing and match the written file", () => {
  const s = sim({ mounted: false }), target = path.join(s.home, ".claude/settings.json");
  const missing = mergeHooks(s, "claude", target, "--print");
  assert.equal(missing.status, 0, missing.stderr); assert.equal(fs.existsSync(path.dirname(target)), false, "--print needs no folder and makes none");
  fs.mkdirSync(path.dirname(target));
  assert.match(mergeHooks(s, "claude", target, "--dry-run").stdout, /preview, nothing written; managed handlers: 1 added \(SessionStart\), 0 updated, 0 removed;/);
  assert.equal(fs.existsSync(target), false);
  mk(target, JSON.stringify({ hooks: {
    SessionStart: [{ hooks: [managed("0.7.0", "session-start", "claude")] }],
    Stop: [{ hooks: [managed("0.7.0", "stop", "claude"), other("notify")] }], SessionEnd: [{ hooks: [managed("0.7.0", "session-end", "claude")] }]
  } }));
  assert.match(mergeHooks(s, "claude", target, "--dry-run").stdout, /0 added, 1 updated \(SessionStart\), 2 removed \(Stop, SessionEnd\); 1 other handler\(s\) change position/);
  const printed = mergeHooks(s, "claude", target, "--print").stdout;
  assert.equal(mergeHooks(s, "claude", target).status, 0);
  assert.equal(fs.readFileSync(target, "utf8"), printed);
  assert.match(mergeHooks(s, "claude", target, "--dry-run").stdout, /: unchanged\n$/);
  assert.equal(mergeHooks(s, "claude", target, "--print").stdout, printed);
});

test("hook merge keeps a user's matcher and timeout on the current entry, even in a shared group", () => {
  const s = sim({ mounted: false }), current = { ...managed("active", "session-start", "claude"), timeout: 5 };
  const document = JSON.stringify({ hooks: { SessionStart: [{ matcher: "startup", hooks: [other("shared"), current] }] } });
  const target = mk(path.join(s.home, ".claude/settings.json"), document), result = mergeHooks(s, "claude", target);
  assert.equal(result.status, 0, result.stderr); assert.match(result.stdout, /unchanged/);
  assert.equal(fs.readFileSync(target, "utf8"), document);
});

test("hook merge keeps the characters, indentation, line ends and byte order mark of the file", () => {
  const s = sim({ mounted: false }), target = path.join(s.home, ".claude/settings.json");
  mk(target, '\ufeff{\r\n\t"note": "caf\u00e9 \u6771\u4eac \u{1f600}",\r\n\t"odd": "\\ud800",\r\n\t"hooks": null\r\n}\r\n');
  const result = mergeHooks(s, "claude", target);
  assert.equal(result.status, 0, result.stderr);
  const text = fs.readFileSync(target, "utf8");
  assert.ok(text.startsWith('\ufeff{\r\n\t"note": "caf\u00e9 \u6771\u4eac \u{1f600}",\r\n\t"odd": "\\ud800",\r\n\t"hooks": {\r\n\t\t"SessionStart": [\r\n'), text);
  assert.doesNotMatch(text, /[^\r]\n/);
  assert.match(text, /session-start claude/);
});

test("hook merge leaves a file alone that it could not write back as valid JSON", () => {
  const s = sim({ mounted: false }), target = mk(path.join(s.home, ".claude/settings.json"), '{"limit": 1e400}\n');
  const result = mergeHooks(s, "claude", target);
  assert.equal(result.status, 1, result.stdout);
  assert.ok(result.stderr.includes(target), result.stderr);
  assert.equal(fs.readFileSync(target, "utf8"), '{"limit": 1e400}\n');
});

test("hook merge leaves a file alone when a number in it is so small that writing it would change it", () => {
  const s = sim({ mounted: false }), target = path.join(s.home, ".claude/settings.json");
  for (const number of ["1e-400", "-0.0001E-400", "1.23456789e-320", "1e-99999999999999999999"]) {
    const text = `{"scale": ${number}}\n`;
    mk(target, text);
    const result = mergeHooks(s, "claude", target);
    assert.equal(result.status, 1, number);
    assert.equal(result.stderr, `merge-hooks: ${target}: the number ${number} is too close to zero and would change when the file is written\n`);
    assert.equal(fs.readFileSync(target, "utf8"), text);
  }
  for (const number of ["0.0", "0e-999", "1e-7", "-1.5e-300", "5e-324", "2.2250738585072014e-308"]) {
    mk(target, `{"scale": ${number}}\n`);
    const result = mergeHooks(s, "claude", target);
    assert.equal(result.status, 0, `${number}: ${result.stderr}`);
    const written = fs.readFileSync(target, "utf8");
    assert.equal(JSON.parse(written).scale, Number(number), number);
    assert.match(written, /cd-hook/);
    // With the current entry there is nothing to write, so no number matters.
    const small = written.replace(/"scale": [^,]+/, '"scale": 1e-400');
    fs.writeFileSync(target, small);
    assert.equal(mergeHooks(s, "claude", target).status, 0, number);
    assert.equal(fs.readFileSync(target, "utf8"), small);
  }
});

test("hook merge names the file and the place that it cannot read", () => {
  const s = sim({ mounted: false }), target = path.join(s.home, ".claude/settings.json");
  for (const [text, reason] of [
    ["", "the file is empty"], ["{", "not valid JSON: "], ["[]", "the top level must be an object"], ['{"hooks":[]}', "hooks must be an object"],
    ['{"hooks":{"Stop":null}}', "hooks.Stop must be an array"], ['{"hooks":{"Stop":["x"]}}', "hooks.Stop[0] must be an object"],
    ['{"hooks":{"Stop":[{"hooks":null}]}}', "hooks.Stop[0].hooks must be an array"],
    ['{"hooks":{"Stop":[{"hooks":[{},"x"]}]}}', "hooks.Stop[0].hooks[1] must be an object"]
  ]) {
    mk(target, text);
    const result = mergeHooks(s, "claude", target);
    assert.equal(result.status, 1, text);
    assert.ok(result.stderr.startsWith(`merge-hooks: ${target}: ${reason}`), result.stderr);
    assert.equal(fs.readFileSync(target, "utf8"), text);
  }
});
