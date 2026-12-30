// The shell files that find a Node.js: install.sh, the release's launchers, and the command and hook shim that the
// installer writes. Stand-in programs answer to --version and leave a line when they are asked to run anything else.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { cliLauncherText, hookShimText } from "../runtime/lib/launch.mjs";
import { VERSION } from "../runtime/lib/conf.mjs";
import { mk, plugin, sim } from "./helpers.mjs";

const exe = (file, text) => { mk(file, `#!/bin/sh\n${text}\n`); fs.chmodSync(file, 0o755); return file; };
const nodeStandIn = (file, answer, name) => exe(file, `if [ "$1" = --version ]; then ${answer}; fi\necho "${name}: $*"`);
const run = (s, file, args, env = {}) => spawnSync("/bin/sh", [file, ...args], { cwd: s.root, env: { ...s.env, ...env }, encoding: "utf8", timeout: 10000 });
const shq = (v) => `'${v.replaceAll("'", "'\\''")}'`;
// A copy in which the two system folders point into the fixture, so that a Node of this machine is not found.
function relocated(s, source, target) {
  const text = fs.readFileSync(path.join(plugin, source), "utf8")
    .replaceAll("/opt/homebrew/bin/node", shq(path.join(s.root, "no-homebrew-node"))).replaceAll("/usr/local/bin/node", shq(path.join(s.root, "no-local-node")));
  mk(target, text); fs.chmodSync(target, 0o755);
  return target;
}
function installFixture() {
  const s = sim({ mounted: false }), bin = path.join(s.root, "bin");
  // The suite may run as root in a container; install.sh refuses that, so the fixture answers for another user.
  exe(path.join(bin, "id"), "echo 501");
  mk(path.join(s.root, "src/installer.mjs"), "console.log(process.env.CLEAN_DEV_NODE);\n");
  return { ...s, bin, install: relocated(s, "install.sh", path.join(s.root, "src/install.sh")), env: { ...s.env, PATH: `${bin}:/usr/bin:/bin` } };
}

test("the installed command uses its recorded Node from 22.0 on and otherwise the release's launcher", () => {
  const s = sim({ mounted: false }), node = path.join(s.root, "it's node"), release = path.join(s.root, "release");
  exe(path.join(release, "bin/clean-development"), 'echo "fallback: $*"');
  const command = mk(path.join(s.root, "command"), cliLauncherText(node, release));
  for (const [answer, accepted] of [
    ["echo v22.0.0; exit", true], ["echo v22.100.1; exit", true], ["echo v23.0.0; exit", true], ["echo v100.1.0; exit", true],
    ["echo v21.99.9; exit", false], ["echo v20.99.0; exit", false], ["echo v18.20.4; exit", false], ["echo v9.99.0; exit", false],
    ["exit 0", false], ["echo 'version 18 is not installed'; exit 1", false], ["echo broken >&2; exit 134", false]
  ]) {
    nodeStandIn(node, answer, "recorded");
    const r = run(s, command, ["report", "a b"]);
    assert.equal(r.status, 0, r.stderr); assert.equal(r.stderr, "", "a Node that does not qualify leaves no message of its own");
    assert.equal(r.stdout, accepted ? `recorded: ${release}/bin/clean-development.mjs report a b\n` : "fallback: report a b\n", answer);
  }
  fs.unlinkSync(node);
  assert.equal(run(s, command, ["version"]).stdout, "fallback: version\n");
});

test("the release launcher takes the first Node that qualifies, from its list or from PATH", () => {
  const s = sim({ mounted: false }), bin = path.join(s.root, "path-bin"), env = { PATH: `${bin}:/usr/bin:/bin` };
  const launcher = relocated(s, "runtime/bin/clean-development", path.join(s.root, "release/bin/clean-development"));
  const cli = path.join(s.root, "release/bin/clean-development.mjs");
  let r = run(s, launcher, ["version"], { PATH: "/nowhere" });
  assert.equal(r.status, 127); assert.match(r.stderr, /Node\.js 22\.0 or later not found/);
  nodeStandIn(path.join(bin, "node"), "echo v22.1.0; exit", "path");
  nodeStandIn(path.join(s.home, "dev/machine/toolchains/node/current/bin/node"), "echo v18.0.0; exit", "toolchain");
  r = run(s, launcher, ["version"], env); assert.equal(r.stdout, `path: ${cli} version\n`, r.stderr);
  nodeStandIn(path.join(s.home, ".local/bin/node"), "echo v22.0.0; exit", "local");
  assert.equal(run(s, launcher, ["version"], env).stdout, `local: ${cli} version\n`);
  assert.equal(run(s, launcher, ["version"], { ...env, CLEAN_DEV_NODE: nodeStandIn(path.join(s.root, "own-node"), "echo v24.0.0; exit", "own") }).stdout, `own: ${cli} version\n`);
});

test("the hook entry and the shim run the hook command, never fail, and end at once for stop and session-end", () => {
  const s = sim({ mounted: false }), release = path.join(s.home, "dev/machine/runtime/clean-development", VERSION);
  const entry = path.join(release, "bin/cd-hook"), shim = mk(path.join(s.root, "shim"), hookShimText(s.env));
  mk(entry, fs.readFileSync(path.join(plugin, "runtime/bin/cd-hook"), "utf8")); fs.chmodSync(entry, 0o755);
  const commands = [path.join(release, "bin/clean-development"), path.join(s.home, "dev/machine/bin/clean-development")];
  for (const command of commands) exe(command, 'echo "ran: $*"; exit 127');
  for (const file of [entry, shim]) {
    const started = run(s, file, ["session-start", "claude"]);
    assert.equal(started.status, 0); assert.equal(started.stdout, "ran: hook session-start claude\n", started.stderr);
    for (const event of ["stop", "session-end"]) {
      const r = run(s, file, [event, "claude"]);
      assert.deepEqual([r.status, r.stdout, r.stderr], [0, "", ""]);
    }
  }
});

test("install.sh refuses root before it starts any Node", () => {
  const s = installFixture(), log = path.join(s.root, "started");
  exe(path.join(s.bin, "id"), "echo 0");
  const node = exe(path.join(s.bin, "node"), `echo started >> ${shq(log)}; echo v22.0.0`);
  for (const env of [{}, { CLEAN_DEV_NODE: node }]) {
    const r = run(s, s.install, ["--dry-run"], env);
    assert.equal(r.status, 1); assert.match(r.stderr, /without sudo/); assert.equal(fs.existsSync(log), false);
  }
});

test("install.sh records the program behind a version manager's shim, and a fixed path or an override as it is", () => {
  const s = installFixture();
  exe(path.join(s.bin, "node"), `exec ${shq(process.execPath)} "$@"`);
  let r = run(s, s.install, []);
  assert.equal(r.stdout, `${process.execPath}\n`, r.stderr);
  // A stable link to Node itself, as Homebrew keeps one for a versioned formula, survives an upgrade and is recorded.
  fs.rmSync(path.join(s.bin, "node")); fs.symlinkSync(process.execPath, path.join(s.bin, "node"));
  assert.equal(run(s, s.install, []).stdout, `${path.join(s.bin, "node")}\n`);
  const own = path.join(s.root, "own-node"); fs.symlinkSync(process.execPath, own);
  assert.equal(run(s, s.install, [], { CLEAN_DEV_NODE: own }).stdout, `${own}\n`);
  const local = path.join(s.home, ".local/bin/node"); fs.mkdirSync(path.dirname(local), { recursive: true }); fs.symlinkSync(process.execPath, local);
  r = run(s, s.install, []);
  assert.equal(r.stdout, `${local}\n`, r.stderr);
});

test("install.sh repeats what an unusable Node on PATH says, so that a pinned version is recognisable", () => {
  const s = installFixture(), node = path.join(s.bin, "node");
  for (const [answer, said] of [["echo v18.20.4", /v18\.20\.4/], ["echo \"version '18' is not installed (set by /p/.node-version)\" >&2; exit 1", /set by \/p\/\.node-version/]]) {
    exe(node, answer);
    const r = run(s, s.install, []);
    assert.equal(r.status, 1); assert.equal(r.stdout, "");
    assert.ok(r.stderr.includes(node), r.stderr); assert.match(r.stderr, said); assert.match(r.stderr, /Node\.js 22\.0 or later not found/);
  }
});

test("install.sh passes over an older Node in the home folder and refuses an override that cannot be used", () => {
  const s = installFixture(), supported = path.join(s.bin, "node");
  fs.symlinkSync(process.execPath, supported);
  const old = exe(path.join(s.home, ".local/bin/node"), "echo v18.20.4");
  let r = run(s, s.install, []);
  assert.equal(r.stdout, `${supported}\n`, r.stderr);
  for (const [node, said] of [[path.join(s.root, "missing-node"), /CLEAN_DEV_NODE is not executable/], [old, /CLEAN_DEV_NODE must be Node\.js 22\.0 or later/]]) {
    r = run(s, s.install, [], { CLEAN_DEV_NODE: node });
    assert.equal(r.status, 1); assert.equal(r.stdout, ""); assert.match(r.stderr, said);
  }
});

test("the release check finds every file that states another minimum Node than package.json", () => {
  const s = sim({ mounted: false }), copy = path.join(s.root, "package");
  fs.cpSync(plugin, copy, { recursive: true, filter: (from) => ![".git", "node_modules", "test"].includes(path.basename(from)) });
  const check = () => spawnSync(process.execPath, [path.join(copy, "scripts/check-release.mjs")], { env: s.env, encoding: "utf8", timeout: 10000 });
  assert.doesNotMatch(check().stderr, /Node\.js/);
  const manifest = path.join(copy, "package.json");
  fs.writeFileSync(manifest, fs.readFileSync(manifest, "utf8").replace(/"node": "[^"]+"/, '"node": ">=22.3"'));
  const r = check();
  assert.equal(r.status, 1);
  for (const file of ["install.sh", "runtime/bin/clean-development", "runtime/lib/launch.mjs", "installer.mjs"]) assert.ok(r.stderr.includes(`${file}: package.json asks for Node.js 22.3`), file);
});
