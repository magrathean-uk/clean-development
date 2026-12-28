import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { hook, cli, layoutSim, mk, plugin, refuseMountedVolume, runtime, sim, snapshot } from "./helpers.mjs";
import { hookShimPath, machineDir, runtimeRoot, VERSION } from "../runtime/lib/conf.mjs";
import { cliLauncherText, hookShimText } from "../runtime/lib/launch.mjs";

function context(result) {
  assert.equal(result.status, 0, result.stderr); assert.equal(result.stderr, "");
  assert.equal(result.stdout.trim().split("\n").length, 1);
  const doc = JSON.parse(result.stdout);
  assert.equal(doc.hookSpecificOutput.hookEventName, "SessionStart");
  return doc.hookSpecificOutput.additionalContext;
}
const script = (file, text) => { mk(file, text); fs.chmodSync(file, 0o755); return file; };
// The hook as the installer leaves it, with `command` in place of the installed clean-development.
function installed(s, command) {
  script(path.join(runtimeRoot(s.env), VERSION, "bin", "cd-hook"), "#!/bin/sh\nexit 0\n");
  script(path.join(machineDir(s.env), "bin", "clean-development"), command);
  const shim = script(hookShimPath(s.env), hookShimText(s.env));
  return (event, harness) => spawnSync("/bin/sh", [shim, event, harness], { cwd: s.cwd, env: s.env, encoding: "utf8", timeout: 15000 });
}

test("SessionStart supplies one context line for each harness and routing mode without writing", () => {
  for (const mounted of [true, false]) for (const harness of ["claude", "codex"]) {
    const s = sim({ mounted });
    const lock = mk(path.join(s.home, "dev/machine/state/clean-development/lifecycle.lock"), "old state stays");
    const before = snapshot(s.root);
    const text = context(hook(s, "session-start", harness));
    assert.match(text, new RegExp(`mode=${mounted ? "external" : "internal"}`));
    assert.ok(text.includes(`root=${mounted ? s.ext : s.int}`)); assert.match(text, /free=/);
    assert.equal(text.includes("\n"), false);
    assert.deepEqual(snapshot(s.root), before);
    context(cli(s, ["hook", "session-start", harness]));
    assert.deepEqual(snapshot(s.root), before);
    assert.equal(fs.readFileSync(lock, "utf8"), "old state stays");
    assert.deepEqual(fs.readdirSync(path.dirname(lock)), ["lifecycle.lock"]);
  }
});

test("fixtures are refused on a mounted volume, but may hold a Volumes folder of their own", () => {
  assert.throws(() => refuseMountedVolume("/Volumes/clean-development-no-such-volume/scratch"), /internal disk.*mktemp -d \/tmp\/cdt/);
  refuseMountedVolume(path.join(sim().vol, "not-created"));
});

test("Stop, SessionEnd and invalid invocations exit 0 silently and preserve the fixture", () => {
  const s = sim(); const before = snapshot(s.root);
  for (const event of ["stop", "session-end", "bogus"]) for (const harness of ["claude", "codex", "bogus"]) {
    const r = hook(s, event, harness, "not JSON");
    assert.equal(r.status, 0); assert.equal(r.stdout, ""); assert.equal(r.stderr, "");
  }
  assert.deepEqual(snapshot(s.root), before);
});

test("a storage call that never returns costs the context, not the session", () => {
  const s = sim();
  // Only the process that gathers the context is blocked, as by a drive that has stopped answering.
  const loader = mk(path.join(s.root, "stall.mjs"),
    `if (process.argv[2] === "gather-context") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);\n`);
  const env = { ...s.env, NODE_OPTIONS: `--import=${pathToFileURL(loader).href}` };
  delete env.CLEAN_DEV_HOOK_WAIT_MS;
  assert.equal(context(hook({ ...s, env }, "session-start", "claude")), "clean-development: storage context unavailable");
});

test("a deleted working folder costs only the lanes part of the context", () => {
  const s = sim(), gone = path.join(s.root, "gone");
  fs.mkdirSync(gone);
  const script = mk(path.join(s.root, "from-a-deleted-folder.sh"), 'cd "$1" && rmdir "$1" && exec "$2" "$3" session-start codex\n');
  const r = spawnSync("/bin/sh", [script, gone, process.execPath, path.join(runtime, "bin/cd-hook.mjs")], { cwd: s.root, env: s.env, encoding: "utf8", timeout: 15000 });
  assert.ok(context(r).startsWith(`clean-development: mode=external; root=${s.ext}; free=`), r.stdout);
});

test("context handles invalid policy and HOME, and never offers cleanup, even when free space is low", () => {
  const s = sim(); fs.appendFileSync(s.config, "INTERNAL_MIN_FREE_GB=1000000000\n");
  let before = snapshot(s.root);
  assert.doesNotMatch(context(hook(s, "session-start", "codex")), /cleanup available/);
  assert.deepEqual(snapshot(s.root), before);
  fs.appendFileSync(s.config, "INTERNAL_ROOT=relative\n"); before = snapshot(s.root);
  assert.match(context(hook(s, "session-start", "claude")), /; storage\.conf is invalid, external storage disabled: run clean-development report --check$/);
  assert.deepEqual(snapshot(s.root), before);
  assert.match(context(hook({ ...s, env: { ...s.env, HOME: "/" } }, "session-start", "claude")), /unavailable/);
  assert.deepEqual(snapshot(s.root), before);
});

test("context names a missing policy and an invalid layout", () => {
  let s = sim({ mounted: false });
  fs.appendFileSync(s.config, 'DEV_LAYOUT="source unknown-class Code"\n');
  assert.match(context(hook(s, "session-start", "claude")), /mode=internal.*; layout: invalid, run clean-development layout --check$/);
  s = sim({ mounted: false }); fs.unlinkSync(s.config);
  assert.match(context(hook(s, "session-start", "claude")), /mode=internal.*; storage\.conf missing: defaults apply$/);
});

test("an open stdin pipe cannot delay SessionStart or either silent event", async () => {
  const s = sim(); const before = snapshot(s.root);
  for (const event of ["session-start", "stop", "session-end"]) {
    const c = spawn(process.execPath, [path.join(runtime, "bin/cd-hook.mjs"), event, "codex"], { env: s.env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    c.stdout.on("data", (d) => { stdout += d; }); c.stderr.on("data", (d) => { stderr += d; });
    const timer = setTimeout(() => c.kill("SIGKILL"), 15000);
    const status = await new Promise((resolve, reject) => { c.on("error", reject); c.on("close", resolve); });
    clearTimeout(timer); c.stdin.destroy();
    assert.equal(status, 0, stderr);
    if (event === "session-start") context({ status, stdout, stderr });
    else { assert.equal(stdout, ""); assert.equal(stderr, ""); }
  }
  assert.deepEqual(snapshot(s.root), before);
});

test("both packaged fragments use the stable SessionStart shim", () => {
  const active = '"$HOME/dev/machine/runtime/clean-development/active/bin/cd-hook"';
  for (const harness of ["claude", "codex"]) {
    const fragment = JSON.parse(fs.readFileSync(path.join(plugin, "fragments", `${harness}-hooks.json`)));
    assert.deepEqual(Object.keys(fragment.hooks), ["SessionStart"]);
    assert.deepEqual(fragment.hooks.SessionStart.flatMap((group) => group.hooks.map((h) => h.command)),
      [`${active} session-start ${harness}`]);
  }
});

test("the installed hook returns silently for Stop and SessionEnd without calling the command", () => {
  const s = sim(), log = path.join(s.root, "calls.log");
  const run = installed(s, `#!/bin/sh\necho "$*" >> '${log}'\necho called >&2\nexit 1\n`);
  for (const event of ["stop", "session-end"]) {
    const r = run(event, "claude");
    assert.equal(r.status, 0); assert.equal(r.stdout, ""); assert.equal(r.stderr, "");
  }
  assert.equal(fs.existsSync(log), false, "no command was called");
  assert.equal(run("session-start", "claude").status, 0, "a failing command never fails the session");
  assert.equal(fs.readFileSync(log, "utf8"), "hook session-start claude\n");
});

test("the release's own launcher returns silently for Stop and SessionEnd", () => {
  for (const event of ["stop", "session-end"]) {
    const r = spawnSync("/bin/sh", [path.join(runtime, "bin/cd-hook"), event, "claude"], {
      env: { HOME: "/", PATH: "/missing", CLEAN_DEV_NODE: "/missing/node" }, encoding: "utf8", timeout: 15000
    });
    assert.equal(r.status, 0); assert.equal(r.stdout, ""); assert.equal(r.stderr, "");
  }
});

// The target is one second. The limit is far above it, so that a busy machine does not fail the test and a chain that has
// become much slower still does.
test("the installed hook answers in good time: shim, launcher and command", () => {
  const s = sim(), run = installed(s, cliLauncherText(process.execPath, runtime)), times = [];
  mk(path.join(s.cwd, ".clean-development.json"), JSON.stringify({ schemaVersion: 2, lanes: { test: { host: "linux", cmd: "npm test" } } }));
  for (let i = 0; i < 5; i++) {
    const began = performance.now();
    assert.match(context(run("session-start", "claude")), /mode=external.*; lanes: linux 1, windows 0, mac 0$/);
    times.push(performance.now() - began);
  }
  const median = times.sort((a, b) => a - b)[2];
  assert.ok(median < 4000, `median ${median.toFixed(0)} ms`);
});

test("low internal space adds no cleanup offer, in either mode", async () => {
  const { contextText } = await import("../runtime/lib/hook.mjs");
  const s = sim({ mounted: true }); fs.appendFileSync(s.config, "INTERNAL_MIN_FREE_GB=100\n");
  const GB = 1024 ** 3;
  const text = (internalGB) => contextText(s.env, (p) => (p.startsWith(s.home) ? internalGB : 500) * GB, s.cwd);
  assert.match(text(20), /mode=external.*free=500 GiB$/);
  assert.match(contextText(s.env, () => null, s.cwd), /free=Unavailable$/);
  assert.doesNotMatch(text(20), /cleanup available/);
  assert.doesNotMatch(text(300), /cleanup available/);
});

// Runs `work` and returns the files it gave to the fs function `name`, in order.
function calls(name, work) {
  const original = fs[name], files = [];
  fs[name] = (file, ...rest) => { files.push(file); return original(file, ...rest); };
  try { work(); } finally { fs[name] = original; }
  return files;
}

test("one context line reads the policy once, and resolves the declared folders only for a possible compatibility link", async () => {
  const { contextText } = await import("../runtime/lib/hook.mjs");
  const free = () => 500 * 1024 ** 3;
  for (const mounted of [true, false]) {
    const s = layoutSim({ mounted });
    assert.deepEqual(calls("readFileSync", () => contextText(s.env, free, s.cwd)).filter((file) => file === s.config), [s.config], `mounted ${mounted}`);
  }
  // The declared folder is a link itself, so reading that link shows that it was resolved.
  const s = layoutSim(), dev = path.join(s.vol, "dev"), records = path.join(dev, "records");
  fs.rmdirSync(records); fs.symlinkSync("lab", records);
  const resolved = () => calls("readlinkSync", () => contextText(s.env, free, s.cwd)).filter((file) => file === records).length;
  assert.equal(resolved(), 0, "no other link at a root");
  fs.symlinkSync("lab", path.join(dev, "one")); fs.symlinkSync("lab", path.join(dev, "two"));
  assert.equal(resolved(), 1, "once for both links");
});

test("nothing is kept between context lines: a changed policy and a missing drive count at once", async () => {
  const { contextText } = await import("../runtime/lib/hook.mjs");
  const s = layoutSim(), line = () => contextText(s.env, () => 500 * 1024 ** 3, s.cwd);
  const expected = (mode, root, findings) => `clean-development: mode=${mode}; root=${root}; free=500 GiB; layout: ${findings} findings, run clean-development layout --check`;
  // The findings are the missing README of each root in use, and Extra until the policy declares it.
  mk(path.join(s.home, "dev", "Extra", "file"));
  assert.equal(line(), expected("external", s.ext, 3));
  s.env.DEV_STORAGE_VOLUME_TEST = "absent"; fs.renameSync(s.vol, path.join(s.root, "unplugged"));
  assert.equal(line(), expected("internal", s.int, 2));
  s.env.DEV_STORAGE_VOLUME_TEST = "mounted"; fs.renameSync(path.join(s.root, "unplugged"), s.vol);
  fs.appendFileSync(s.config, 'DEV_LAYOUT="Extra keep Declared later"\n');
  assert.equal(line(), expected("external", s.ext, 2));
  fs.appendFileSync(s.config, "INTERNAL_ROOT=relative\n");
  assert.match(line(), /mode=internal;.*; storage\.conf is invalid, external storage disabled: run clean-development report --check$/);
});

test("nothing is kept between context lines: a changed declared folder and project file count at once", async () => {
  const { contextText } = await import("../runtime/lib/hook.mjs");
  const s = layoutSim({ mounted: false }), line = () => contextText(s.env, () => 500 * 1024 ** 3, s.cwd);
  const records = path.join(s.home, "dev", "records"), [first, second] = ["first", "second"].map((name) => path.join(s.root, name));
  mk(path.join(first, "file")); mk(path.join(second, "file"));
  fs.rmSync(records, { recursive: true }); fs.symlinkSync(first, records);
  // Old is a compatibility link only while the declared folder leads to the same place. The other finding is the README.
  fs.symlinkSync(first, path.join(s.home, "dev", "Old"));
  assert.match(line(), /; layout: 1 finding, run clean-development layout --check$/);
  fs.unlinkSync(records); fs.symlinkSync(second, records);
  assert.match(line(), /; layout: 2 findings, run clean-development layout --check$/);
  const lanes = (value) => mk(path.join(s.cwd, ".clean-development.json"), JSON.stringify({ schemaVersion: 2, lanes: value }));
  lanes({ test: { host: "linux", cmd: "npm test" } });
  assert.match(line(), /; lanes: linux 1, windows 0, mac 0$/);
  lanes({ test: { host: "linux", cmd: "npm test" }, check: { host: "linux", cmd: "npm run check" } });
  assert.match(line(), /; lanes: linux 2, windows 0, mac 0$/);
});
