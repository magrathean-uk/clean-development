import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { cli, hook, mk, plugin, runtime, sim } from "./helpers.mjs";
import { validateLanes, validateV2, interpretConfig } from "../runtime/lib/project.mjs";
import { laneCommands, laneSegment, projectName, projectRoot } from "../runtime/lib/lanes.mjs";

const schema = JSON.parse(fs.readFileSync(path.join(plugin, "schemas/project-config.schema.json")));
const LANES = {
  test: { host: "linux", cmd: "cargo test" },
  win: { host: "windows", cmd: "dotnet test" },
  ui: { host: "mac", cmd: "xcodebuild test", reason: "native UI" },
};
const BASE = { schemaVersion: 2, enabled: true, buildDirs: [".build"] };

// Project fixture: a directory with .git and a .clean-development.json, under the simulated home.
function project(s, config, name = "proj") {
  const dir = path.join(s.root, "work", name);
  mk(path.join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
  if (config !== null) mk(path.join(dir, ".clean-development.json"), JSON.stringify(config));
  return dir;
}
function runners(s, value) {
  const f = path.join(s.home, ".config", "clean-development", "runners.json");
  mk(f, typeof value === "string" ? value : JSON.stringify(value)); return f;
}
const lanesCli = (s, args, cwd) => spawnSync(process.execPath, [path.join(runtime, "bin", "clean-development.mjs"), "lanes", ...args],
  { cwd: cwd ?? s.root, env: s.env, encoding: "utf8", timeout: 15000 });
const os_tmp = () => fs.realpathSync("/");
const context = (r) => JSON.parse(r.stdout).hookSpecificOutput.additionalContext;

test("lanes validation: accepts valid blocks, rejects mac without reason, bad keys and extra properties", () => {
  assert.deepEqual(validateLanes(LANES), []);
  assert.deepEqual(validateLanes(undefined), []);
  assert.deepEqual(validateLanes({}), []);
  const bad = [
    { ui: { host: "mac", cmd: "x" } }, { ui: { host: "mac", cmd: "x", reason: "  " } }, { ui: { host: "mac", cmd: "x", reason: "" } },
    { "Bad": { host: "linux", cmd: "x" } }, { "-a": { host: "linux", cmd: "x" } }, { ["a".repeat(41)]: { host: "linux", cmd: "x" } },
    { a: { host: "linux", cmd: "x", extra: 1 } }, { a: { host: "bsd", cmd: "x" } }, { a: { host: "linux" } },
    { a: { host: "linux", cmd: "" } }, { a: { host: "linux", cmd: "x".repeat(501) } }, { a: { host: "linux", cmd: "a\nb" } },
    { a: { host: "linux", cmd: "x", reason: "r".repeat(301) } }, { a: "x" }, [], "x",
    Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`c${i}`, { host: "linux", cmd: "x" }])),
  ];
  for (const b of bad) assert.ok(validateLanes(b).length, JSON.stringify(b).slice(0, 80));
  assert.deepEqual(validateLanes(Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`c${i}`, { host: "linux", cmd: "x" }]))), []);
  assert.deepEqual(validateLanes({ [("a").repeat(40)]: { host: "linux", cmd: "x".repeat(500) } }), []);
});

test("the JSON schema agrees with the reader on lanes", () => {
  const lanes = schema.oneOf[0].properties.lanes;
  assert.equal(lanes.type, "object"); assert.equal(lanes.maxProperties, 24);
  const name = new RegExp(lanes.propertyNames.pattern), item = lanes.additionalProperties;
  for (const [k, ok] of [["test", true], ["a-b", true], ["9x", true], ["A", false], ["-a", false], ["a_b", false], ["a".repeat(41), false], ["", false]]) assert.equal(name.test(k), ok, k);
  assert.equal(item.additionalProperties, false); assert.deepEqual(item.required, ["host", "cmd"]);
  assert.deepEqual(item.properties.host.enum, ["linux", "windows", "mac"]);
  assert.equal(item.properties.cmd.maxLength, 500); assert.equal(item.properties.reason.maxLength, 300);
  assert.deepEqual(item.then.required, ["reason"]);
  assert.equal(new RegExp(item.then.properties.reason.pattern).test("  "), false);
  assert.equal(new RegExp(item.then.properties.reason.pattern).test("native"), true);
});

test("invalid lanes never change cleanup authority; old files without lanes stay valid", () => {
  const withBad = { ...BASE, lanes: { ui: { host: "mac", cmd: "x" } } };
  assert.deepEqual(validateV2(withBad), []);
  const r = interpretConfig("f", JSON.stringify(withBad), "/nonexistent");
  assert.equal(r.ok, true); assert.deepEqual(r.config.buildDirs, [".build"]); assert.equal(r.config.enabled, true);
  assert.equal(r.config.lanes, undefined); assert.equal(r.laneErrors.length, 1);
  const good = interpretConfig("f", JSON.stringify({ ...BASE, lanes: LANES }), "/nonexistent");
  assert.equal(good.ok, true); assert.deepEqual(good.laneErrors, []); assert.deepEqual(good.config.lanes, LANES);
  const old = interpretConfig("f", JSON.stringify(BASE), "/nonexistent");
  assert.equal(old.ok, true); assert.deepEqual(old.laneErrors, []);
  assert.equal(interpretConfig("f", JSON.stringify({ ...BASE, buildDirs: ["../x"], lanes: LANES }), "/x").ok, false);
});

test("runner substitution: {project} sanitised, {cmd} one quoted word, every line starts in the project", () => {
  const r = { linux: ["hr {project} --", "wr {project} --wsl -- {cmd}"], windows: ["wr {project} --"] };
  assert.deepEqual(laneCommands(LANES.test, "/a/b/proj", r), { command: "cd /a/b/proj && hr proj -- 'cargo test'", fallbacks: ["cd /a/b/proj && wr proj --wsl -- 'cargo test'"], runner: true });
  assert.deepEqual(laneCommands(LANES.win, "/a/b/proj", r), { command: "cd /a/b/proj && wr proj -- 'dotnet test'", fallbacks: [], runner: true });
  assert.deepEqual(laneCommands(LANES.ui, "/a/b/proj", r), { command: "cd /a/b/proj && xcodebuild test", fallbacks: [], runner: false });
  assert.equal(laneCommands(LANES.test, "/a/p", { linux: [] }).runner, false);
  // Compound commands, quotes, dollars and globs stay inside one word for the runner.
  const hostile = { host: "linux", cmd: "cd P/SSHCore && echo '$1' \\0 *; rm -rf \"x\"" };
  assert.equal(laneCommands(hostile, "/a/p", { linux: ["hr {project} -- bash -c {cmd}"] }).command,
    "cd /a/p && hr p -- bash -c 'cd P/SSHCore && echo '\\''$1'\\'' \\0 *; rm -rf \"x\"'");
  // A project directory with spaces is quoted in the cd and sanitised in the name.
  assert.equal(laneCommands(LANES.test, "/a/my proj", { linux: ["hr {project}/{project} --"] }).command, "cd '/a/my proj' && hr my-proj/my-proj -- 'cargo test'");
  // $& and friends in a basename are never replacement directives.
  assert.equal(projectName("/a/x$&y$'z"), "x--y--z");
  assert.equal(laneCommands(LANES.test, "/a/x$&y", { linux: ["hr {project} --"] }).command, "cd '/a/x$&y' && hr x--y -- 'cargo test'");
  // A {cmd} in the lane command is not substituted again.
  assert.equal(laneCommands({ host: "linux", cmd: "echo {project}" }, "/a/p", { linux: ["hr {project} -- {cmd}"] }).command, "cd /a/p && hr p -- 'echo {project}'");
  // Never an option or a runner subcommand.
  for (const [dir, name] of [["/a/-rf", "p-rf"], ["/a/.hidden", "p-hidden"], ["/a/clean", "p-clean"], ["/a/du", "p-du"], ["/", "project"]]) assert.equal(projectName(dir), name, dir);
  assert.match(projectName("/a/'; rm -rf"), /^[A-Za-z0-9._-]+$/);
});

test("runner prefixes with {cmd} inside quotes are ignored", () => {
  const s = sim(), dir = project(s, { ...BASE, lanes: LANES });
  runners(s, { linux: ["hr {project} -- bash -c '{cmd}'", 'dq {project} -- sh -c "x {cmd} y"', "bs {project} -- \\ {cmd}", "dl $HOME {cmd}", "ok {project} -- {cmd}"] });
  const j = JSON.parse(lanesCli(s, ["--project", dir, "--json"]).stdout);
  assert.equal(j.lanes[0].command, `cd ${dir} && ok proj -- 'cargo test'`);
  assert.deepEqual(j.lanes[0].fallbacks, []); assert.match(j.runnersNote, /4 unusable/);
});

test("a rendered line run from another directory executes the exact command in the declared checkout, remote words intact", () => {
  const s = sim();
  const dir = project(s, { ...BASE, lanes: { t: { host: "linux", cmd: "cd sub && echo one; echo $HOME 'q' *" } } }, "my proj");
  fs.mkdirSync(path.join(dir, "sub"));
  const stub = path.join(s.root, "stub.sh");
  mk(stub, "#!/bin/sh\nprintf 'cwd=%s\\n' \"$PWD\"; i=0; for a in \"$@\"; do i=$((i+1)); printf 'arg%s=%s\\n' $i \"$a\"; done\n");
  fs.chmodSync(stub, 0o755);
  runners(s, { linux: [`${stub} {project} -- bash -c {cmd}`] });
  const j = JSON.parse(lanesCli(s, ["--project", dir, "--json"], os_tmp()).stdout);
  const r = spawnSync("sh", ["-c", j.lanes[0].command], { cwd: s.root, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const got = Object.fromEntries(r.stdout.trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  assert.equal(fs.realpathSync(got.cwd), fs.realpathSync(dir));
  assert.deepEqual([got.arg1, got.arg2, got.arg3, got.arg4, got.arg5], ["my-proj", "--", "bash", "-c", "cd sub && echo one; echo $HOME 'q' *"]);
  assert.equal(got.arg6, undefined);
});

test("lanes command prints runners, fallbacks and reasons; read-only; honours XDG_CONFIG_HOME", () => {
  const s = sim(), dir = project(s, { ...BASE, lanes: LANES });
  runners(s, { linux: ["hr {project} --", "wr {project} --wsl --"], windows: ["wr {project} --"] });
  const r = lanesCli(s, ["--project", dir]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`test {2}\\[linux\\] {2}cd ${dir} && hr proj -- 'cargo test'\\n {6}fallback: cd ${dir} && wr proj --wsl -- 'cargo test'`));
  assert.match(r.stdout, new RegExp(`win {2}\\[windows\\] {2}cd ${dir} && wr proj -- 'dotnet test'`));
  assert.match(r.stdout, new RegExp(`ui {2}\\[mac\\] {2}cd ${dir} && xcodebuild test {2}\\(no mac runner configured\\)\\n {6}reason: native UI`));
  // Default project: the working directory's Git top level.
  const sub = path.join(dir, "deep", "er"); fs.mkdirSync(sub, { recursive: true });
  assert.equal(lanesCli(s, [], sub).stdout, r.stdout);
  // XDG_CONFIG_HOME wins over HOME.
  const xdg = path.join(s.root, "xdg"); mk(path.join(xdg, "clean-development", "runners.json"), JSON.stringify({ linux: ["x {project} --"] }));
  const r2 = spawnSync(process.execPath, [path.join(runtime, "bin", "clean-development.mjs"), "lanes", "--project", dir], { env: { ...s.env, XDG_CONFIG_HOME: xdg }, encoding: "utf8" });
  assert.match(r2.stdout, /&& x proj -- 'cargo test'/);
  assert.equal(fs.existsSync(path.join(s.home, "dev/machine/state/clean-development/scan.lock")), false, "no lock taken");
});

test("lanes with a missing, broken or partial runners file prints the bare command with a note", () => {
  const s = sim(), dir = project(s, { ...BASE, lanes: LANES });
  let r = lanesCli(s, ["--project", dir]);
  assert.equal(r.status, 0); assert.match(r.stdout, new RegExp(`test {2}\\[linux\\] {2}cd ${dir} && cargo test {2}\\(no linux runner configured\\)`));
  assert.match(r.stdout, /runners: no runners file/);
  runners(s, "{ not json");
  r = lanesCli(s, ["--project", dir]); assert.equal(r.status, 0); assert.match(r.stdout, /runners file unreadable/);
  runners(s, { linux: ["hr {project} --"], windows: "nope", mac: [3, ""] });
  r = lanesCli(s, ["--project", dir, "--json"]);
  const j = JSON.parse(r.stdout);
  assert.equal(j.lanes.find((l) => l.name === "test").command, `cd ${dir} && hr proj -- 'cargo test'`);
  assert.equal(j.lanes.find((l) => l.name === "win").runner, false);
  assert.equal(j.lanes.find((l) => l.name === "ui").runner, false);
  assert.equal(j.runnersNote, "windows must be a list of prefixes; 2 unusable runner prefix(es) ignored");
  const top = "runners file must hold an object of hosts";
  for (const [value, note, runner] of [
    [["hr {project} --"], top, false], ["null", top, false], ['"hr"', top, false],
    [{ linux: "hr {project} --" }, "linux must be a list of prefixes", false],
    [{ linux: ["hr {project} --"], "bs\nd\u001b": ["x"] }, "unknown host bsd ignored", true],
    [{ linux: ["hr {project} --"], windows: [] }, null, true]
  ]) {
    runners(s, value);
    const got = JSON.parse(lanesCli(s, ["--project", dir, "--json"]).stdout);
    assert.equal(got.runnersNote, note, JSON.stringify(value));
    assert.equal(got.lanes.find((l) => l.name === "test").runner, runner, JSON.stringify(value));
  }
});

test("lanes --json shape", () => {
  const s = sim(), dir = project(s, { ...BASE, lanes: LANES });
  runners(s, { linux: ["hr {project} --", "wr {project} --wsl --"] });
  const j = JSON.parse(lanesCli(s, ["--project", dir, "--json"]).stdout);
  assert.deepEqual(Object.keys(j).sort(), ["errors", "file", "laneErrors", "lanes", "present", "project", "runnersFile", "runnersNote"]);
  assert.equal(j.project, dir); assert.equal(j.present, true);
  assert.deepEqual(j.lanes[0], { name: "test", host: "linux", cmd: "cargo test", runner: true, command: `cd ${dir} && hr proj -- 'cargo test'`, fallbacks: [`cd ${dir} && wr proj --wsl -- 'cargo test'`] });
  assert.equal(j.lanes[2].reason, "native UI");
  const none = JSON.parse(lanesCli(s, ["--project", project(s, null, "none"), "--json"]).stdout);
  assert.equal(none.present, false); assert.deepEqual(Object.keys(none).sort(), Object.keys(j).sort());
});

test("lanes --check exit codes and one-line findings", () => {
  const s = sim();
  const ok = lanesCli(s, ["--check", "--project", project(s, { ...BASE, lanes: LANES }, "ok")]);
  assert.equal(ok.status, 0); assert.equal(ok.stdout, "");
  for (const [name, config, pattern] of [
    ["nofile", null, /no \.clean-development\.json/],
    ["nolanes", BASE, /no lanes declared/],
    ["empty", { ...BASE, lanes: {} }, /no lanes declared/],
    ["noreason", { ...BASE, lanes: { ui: { host: "mac", cmd: "x" } } }, /lanes\.ui: a mac lane needs a reason/],
    ["blank", { ...BASE, lanes: { ui: { host: "mac", cmd: "x", reason: " " } } }, /lanes\.ui: a mac lane needs a reason/],
    ["badfile", { schemaVersion: 2, buildDirs: ["../x"] }, /buildDirs/],
  ]) {
    const r = lanesCli(s, ["--check", "--project", project(s, config, name)]);
    assert.equal(r.status, 1, name); assert.match(r.stdout, pattern, name);
    for (const line of r.stdout.trim().split("\n")) assert.ok(line.length > 0);
  }
  const j = JSON.parse(lanesCli(s, ["--check", "--json", "--project", project(s, BASE, "j")]).stdout);
  assert.equal(j.ok, false); assert.equal(j.findings.length, 1);
  assert.equal(lanesCli(s, ["--bogus"]).status, 2);
});

test("SessionStart segment: present, none declared, absent, disabled, invalid", () => {
  const s = sim();
  const line = (dir) => context(spawnSync(process.execPath, [path.join(runtime, "bin", "cd-hook.mjs"), "session-start", "claude"], { cwd: dir, env: s.env, encoding: "utf8" }));
  const withLanes = project(s, { ...BASE, lanes: { ...LANES, win2: { host: "windows", cmd: "x" } } }, "a");
  assert.match(line(withLanes), /; lanes: linux 1, windows 2, mac 1$/);
  const nested = path.join(withLanes, "src", "x"); fs.mkdirSync(nested, { recursive: true });
  assert.match(line(nested), /; lanes: linux 1, windows 2, mac 1$/);
  assert.match(line(project(s, BASE, "b")), /; lanes: none declared$/);
  assert.match(line(project(s, { ...BASE, lanes: {} }, "b2")), /; lanes: none declared$/);
  assert.doesNotMatch(line(project(s, null, "c")), /; lanes:/);
  assert.doesNotMatch(line(project(s, { ...BASE, enabled: false, lanes: LANES }, "d")), /; lanes:/);
  assert.match(line(project(s, { ...BASE, lanes: { ui: { host: "mac", cmd: "x" } } }, "e")), /; lanes: invalid, run clean-development lanes --check$/);
  assert.doesNotMatch(line(project(s, { schemaVersion: 1, enabled: true }, "v1")), /lanes: linux/);
  assert.equal(line(project(s, { schemaVersion: 1, enabled: false }, "v1off")).includes("; lanes:"), false);
  assert.doesNotMatch(line(s.root), /; lanes:/);
});

test("the hook never throws on broken project files and keeps the single-line envelope", () => {
  const s = sim();
  for (const [name, text] of [["junk", "{ nope"], ["array", "[]"], ["null", "null"], ["str", '"x"'], ["lanesnull", '{"schemaVersion":2,"lanes":null}'], ["lanesstr", '{"schemaVersion":2,"lanes":"x"}'], ["huge", '{"schemaVersion":2,"lanes":{"a":null}}']]) {
    const dir = project(s, null, name); mk(path.join(dir, ".clean-development.json"), text);
    const r = spawnSync(process.execPath, [path.join(runtime, "bin", "cd-hook.mjs"), "session-start", "codex"], { cwd: dir, env: s.env, encoding: "utf8" });
    assert.equal(r.status, 0, name); assert.equal(r.stderr, ""); assert.equal(r.stdout.trim().split("\n").length, 1);
    assert.match(context(r), /^clean-development: mode=/, name);
  }
  // A project file that is a directory is a file error, as in the CLI.
  const dir = project(s, null, "dirfile"); fs.mkdirSync(path.join(dir, ".clean-development.json"));
  assert.match(laneSegment(dir), /^; lanes: invalid/);
  assert.equal(laneSegment("/nonexistent/path/x"), "");
  assert.equal(projectRoot(path.join(s.root, "nowhere")), path.join(s.root, "nowhere"));
});

test("hook latency with a lanes project", () => {
  const s = sim(), dir = project(s, { ...BASE, lanes: LANES });
  const times = [];
  for (let i = 0; i < 8; i++) {
    const t = process.hrtime.bigint();
    const r = spawnSync(process.execPath, [path.join(runtime, "bin", "cd-hook.mjs"), "session-start", "claude"], { cwd: dir, env: s.env, encoding: "utf8" });
    times.push(Number(process.hrtime.bigint() - t) / 1e6); assert.equal(r.status, 0);
  }
  times.sort((a, b) => a - b);
  console.log(`hook ms: ${times.map((x) => x.toFixed(0)).join(" ")}; median ${((times[3] + times[4]) / 2).toFixed(0)}`);
  assert.ok((times[3] + times[4]) / 2 < 1000);
});

// ---- review findings: special files, shared interpretation, schema agreement, diagnostics ----

const fifo = (file) => assert.equal(spawnSync("mkfifo", [file]).status, 0);
const hookIn = (s, dir, harness = "claude") => {
  const t = Date.now();
  const r = spawnSync(process.execPath, [path.join(runtime, "bin", "cd-hook.mjs"), "session-start", harness], { cwd: dir, env: s.env, encoding: "utf8", timeout: 5000 });
  return { r, ms: Date.now() - t };
};

test("a FIFO as the project file never blocks the hook or the CLI and is a file error", () => {
  const s = sim(), dir = project(s, null, "fifo");
  fifo(path.join(dir, ".clean-development.json"));
  for (const harness of ["claude", "codex"]) {
    const { r, ms } = hookIn(s, dir, harness);
    assert.equal(r.status, 0, harness); assert.ok(ms < 2000, `${harness} hook took ${ms} ms`);
    assert.equal(r.stdout.trim().split("\n").length, 1);
    assert.match(context(r), /; lanes: invalid, run clean-development lanes --check$/);
  }
  const t = Date.now();
  const c = lanesCli(s, ["--check", "--project", dir]);
  assert.ok(Date.now() - t < 2000); assert.equal(c.status, 1);
  assert.match(c.stdout, /not a regular file/);
  const j = JSON.parse(lanesCli(s, ["--project", dir, "--json"]).stdout);
  assert.equal(j.present, true); assert.match(j.errors[0], /not a regular file/); assert.deepEqual(j.lanes, []);
});

test("a symlink, an oversized file or a runners FIFO is a file error, not a read", () => {
  const s = sim();
  const link = project(s, null, "link"); mk(path.join(s.root, "real.json"), JSON.stringify({ ...BASE, lanes: LANES }));
  fs.symlinkSync(path.join(s.root, "real.json"), path.join(link, ".clean-development.json"));
  assert.match(lanesCli(s, ["--check", "--project", link]).stdout, /not a regular file/);
  assert.match(context(hookIn(s, link).r), /; lanes: invalid/);
  const big = project(s, null, "big"); mk(path.join(big, ".clean-development.json"), JSON.stringify({ ...BASE, notes: "x".repeat(70000) }));
  assert.match(lanesCli(s, ["--check", "--project", big]).stdout, /larger than 64 KiB/);
  assert.match(context(hookIn(s, big).r), /; lanes: invalid/);
  // The machine runners file is read the same way: a FIFO there cannot stall the CLI.
  const ok = project(s, { ...BASE, lanes: LANES }, "okr");
  const rf = path.join(s.home, ".config", "clean-development", "runners.json"); fs.mkdirSync(path.dirname(rf), { recursive: true }); fifo(rf);
  const t = Date.now(), r = lanesCli(s, ["--project", ok, "--json"]);
  assert.ok(Date.now() - t < 2000); assert.equal(r.status, 0);
  assert.match(JSON.parse(r.stdout).runnersNote, /unreadable \(ENOTREG\)/);
});

test("the hook and the CLI read a malformed declaration the same way", () => {
  const s = sim();
  const cases = [
    ["badbuild", { ...BASE, buildDirs: ["../x"], lanes: LANES }, true],
    ["badlane", { ...BASE, lanes: { ui: { host: "mac", cmd: "x" } } }, true],
    ["unknownkey", { ...BASE, nope: 1, lanes: LANES }, true],
    ["fine", { ...BASE, lanes: LANES }, false],
    ["v1ok", { schemaVersion: 1, enabled: true }, false],
  ];
  for (const [name, config, invalid] of cases) {
    const dir = project(s, config, name);
    const seg = context(hookIn(s, dir).r), check = lanesCli(s, ["--check", "--project", dir]);
    if (invalid) { assert.match(seg, /; lanes: invalid, run clean-development lanes --check$/, name); assert.equal(check.status, 1, name); }
    else { assert.doesNotMatch(seg, /invalid/, name); assert.notEqual(check.stdout.includes("problem"), true); }
  }
  // Disabled stays silent even when the file is otherwise broken.
  assert.doesNotMatch(context(hookIn(s, project(s, { schemaVersion: 2, enabled: false, buildDirs: ["../x"] }, "off")).r), /; lanes:/);
  // Unparseable JSON is a file error on both surfaces.
  const junk = project(s, null, "junk2"); mk(path.join(junk, ".clean-development.json"), "{ nope");
  assert.match(context(hookIn(s, junk).r), /; lanes: invalid/); assert.equal(lanesCli(s, ["--check", "--project", junk]).status, 1);
});

test("schema and runtime agree on cmd and reason at the boundaries", () => {
  const item = schema.oneOf[0].properties.lanes.additionalProperties;
  const accepts = (prop, v) => {
    const p = item.properties[prop];
    return typeof v === "string" && [...v].length >= (p.minLength ?? 0) && [...v].length <= p.maxLength && (!p.pattern || new RegExp(p.pattern).test(v));
  };
  const cmds = ["x", " ", "   ", "\t", "a b", " a ", "\u00a0", "\u2028", "a\nb", "a\u0000b", "a\u007fb", "", "😀".repeat(500), "😀".repeat(501), "x".repeat(500), "x".repeat(501), "é".repeat(500),
    "-x", " -x", "--help", "a -x"];
  for (const cmd of cmds) assert.equal(accepts("cmd", cmd), validateLanes({ a: { host: "linux", cmd } }).length === 0, JSON.stringify(cmd).slice(0, 30));
  for (const cmd of ["-x", " -x", "--help", "+x", " +x"]) assert.deepEqual(validateLanes({ a: { host: "linux", cmd } }), ["lanes.a: cmd must not start with a hyphen or a plus sign"]);
  assert.deepEqual(validateLanes({ a: { host: "linux", cmd: "a -x" } }), []);
  for (const reason of ["", "r", "😀".repeat(300), "😀".repeat(301), "r".repeat(300), "r".repeat(301), "a\nb"]) {
    assert.equal(accepts("reason", reason), validateLanes({ a: { host: "linux", cmd: "x", reason } }).length === 0, JSON.stringify(reason).slice(0, 30));
  }
  for (const reason of ["  ", "\t", "r", "😀".repeat(301)]) {
    const mac = { host: "mac", cmd: "x", reason };
    assert.equal(accepts("reason", reason) && new RegExp(item.then.properties.reason.pattern).test(reason), validateLanes({ a: mac }).length === 0, JSON.stringify(reason).slice(0, 30));
  }
});

test("control characters never reach diagnostics; error branches keep the JSON fields", () => {
  const s = sim();
  const evil = project(s, { ...BASE, ["bad\nkey\u001b[31m"]: 1, lanes: { ["x\ny"]: { host: "linux", cmd: "a" } } }, "evil");
  const r = lanesCli(s, ["--check", "--project", evil]);
  assert.equal(r.status, 1);
  for (const line of r.stdout.trim().split("\n")) assert.match(line, /^[^\x00-\x1f]*$/);
  assert.match(r.stdout, /badkey\[31m/);
  assert.doesNotMatch(lanesCli(s, ["--project", evil]).stdout.replace(/\n/g, ""), /\x1b/);
  for (const [name, setup] of [["nofile", () => project(s, null, "e1")], ["fifo2", () => { const d = project(s, null, "e2"); fifo(path.join(d, ".clean-development.json")); return d; }]]) {
    const j = JSON.parse(lanesCli(s, ["--project", setup(), "--json"]).stdout);
    assert.ok("runnersFile" in j && "runnersNote" in j, name); assert.equal(typeof j.runnersFile, "string");
  }
  const plain = lanesCli(s, ["--project", path.join(s.root, "work", "e2")]);
  assert.match(plain.stdout, /problem: not a regular file/);
});
