import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { cli, mk, runtime, sim, snapshot } from "./helpers.mjs";
import { VERSION, stateDir } from "../runtime/lib/conf.mjs";
import { loadProjectConfig } from "../runtime/lib/project.mjs";

const retired = ["run", "env", "doctor", "status", "reap", "locks", "leases", "reconcile", "publish", "vm", "codex-trust", "sizes", "migrate", "prune", "housekeeping"];

test("every retired command refuses with exit 2 and leaves all fixture bytes and metadata alone", () => {
  const s = sim();
  const marker = path.join(s.root, "must-not-execute");
  const before = snapshot(s.root);
  for (const command of retired) {
    const r = cli(s, [command, "--apply", "--write", "--", process.execPath, "-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "bad")`]);
    assert.equal(r.status, 2, `${command}: ${r.stderr}`);
    assert.equal(r.stderr.trim(), `unknown command ${command}; use --help`);
    assert.equal(r.stdout, "");
    assert.deepEqual(snapshot(s.root), before, command);
  }
});

test("help wins before every command, unknown options and write flags, even with invalid HOME", () => {
  const s = sim({ mounted: false });
  const before = snapshot(s.root);
  const commands = [...retired, "report", "cleanup", "init", "hook", "version", "unknown"];
  for (const command of commands) for (const help of ["--help", "-h", "help"]) {
    const r = cli({ ...s, env: { ...s.env, HOME: "/" } }, [command, "--write", "--apply", "--unknown", help]);
    assert.equal(r.status, 0, `${command} ${help}: ${r.stderr}`);
    assert.match(r.stdout, /^Usage:/); assert.equal(r.stderr, "");
  }
  for (const args of [[], ["help"], ["--help"], ["-h"]]) assert.equal(cli(s, args).status, 0);
  assert.deepEqual(snapshot(s.root), before);
});

test("version reports the current release without reading policy or changing the fixture", () => {
  const s = sim(); mk(s.config, "not valid policy");
  const before = snapshot(s.root);
  const r = cli({ ...s, env: { ...s.env, HOME: "/" } }, ["version"]);
  assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout, VERSION + "\n"); assert.equal(r.stderr, "");
  assert.deepEqual(snapshot(s.root), before);
});

test("invalid kept-command arguments and unknown commands fail without acting", () => {
  const s = sim(); const before = snapshot(s.root);
  for (const args of [["unknown"], ["version", "extra"], ["report", "--write"], ["cleanup", "--project"], ["cleanup", "--project", "--json"], ["init", "--unknown"], ["init", "one", "two"]]) {
    const r = cli(s, args); assert.equal(r.status, 2, `${args}: ${r.stderr}`); assert.notEqual(r.stderr, "");
  }
  assert.deepEqual(snapshot(s.root), before);
});

test("init previews detected directories, writes only explicitly, and refuses existing settings on retry", () => {
  const s = sim({ mounted: false }); mk(path.join(s.root, "Package.swift"), "// package");
  const before = snapshot(s.root);
  let r = cli(s, ["init"]); assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).buildDirs, [".build"]); assert.equal("heavy" in JSON.parse(r.stdout), false);
  assert.deepEqual(snapshot(s.root), before);
  r = cli(s, ["init", "--write", s.root]); assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(loadProjectConfig(s.root).config.buildDirs, [".build"]);
  const written = snapshot(s.root);
  r = cli(s, ["init", "--write", s.root]); assert.equal(r.status, 1); assert.match(r.stderr, /exists; retaining/);
  assert.deepEqual(snapshot(s.root), written);
  mk(path.join(s.root, ".clean-development.json"), JSON.stringify({ schemaVersion: 1, enabled: false, tools: { swift: true } }));
  assert.equal(loadProjectConfig(s.root).version, 1);
  assert.equal(loadProjectConfig(s.root).config.enabled, false);
  assert.deepEqual(loadProjectConfig(s.root).config.buildDirs, [".build"]);
  const v1 = snapshot(s.root);
  assert.equal(cli(s, ["init", "--write"]).status, 1); assert.deepEqual(snapshot(s.root), v1);
});

test("init shows the settings of an existing file, so that pasting them back loses nothing", () => {
  const s = sim({ mounted: false }), dir = path.join(s.root, "app"), file = path.join(dir, ".clean-development.json");
  const preview = (settings) => {
    mk(file, typeof settings === "string" ? settings : JSON.stringify(settings));
    const before = snapshot(s.root), r = cli(s, ["init", dir]);
    assert.deepEqual(snapshot(s.root), before);
    return r;
  };
  mk(path.join(dir, "Package.swift"), "// package");
  let r = preview({ schemaVersion: 1, enabled: false, buildRoot: "/old", tools: { swift: true } });
  assert.equal(r.status, 0, r.stderr);
  const shown = JSON.parse(r.stdout);
  assert.equal(shown.schemaVersion, 2); assert.equal(shown.enabled, false); assert.deepEqual(shown.buildDirs, [".build"]);
  assert.match(r.stderr, /exists; these are its settings/); assert.match(r.stderr, /no effect any more: .*buildRoot.*tools/);
  const settings = { enabled: false, buildDirs: ["out/mine"], lanes: { test: { host: "linux", cmd: "npm test" } }, notes: "by hand" };
  r = preview({ schemaVersion: 2, heavy: true, ...settings });
  assert.equal(r.status, 0, r.stderr); assert.match(r.stderr, /no effect any more: heavy/);
  const { $schema, schemaVersion, ...rest } = JSON.parse(r.stdout);
  assert.deepEqual(rest, settings);
  // What cannot be read is not replaced by a fresh proposal.
  r = preview("{ nope");
  assert.equal(r.status, 1); assert.equal(r.stdout, ""); assert.match(r.stderr, /exists but is not valid/);
  r = cli(s, ["init", "--write", dir]);
  assert.equal(r.status, 1); assert.match(r.stderr, /exists but is not valid/); assert.equal(fs.readFileSync(file, "utf8"), "{ nope");
});

test("init and lanes refuse a folder that does not exist, and init agrees with lanes on the project", () => {
  const s = sim({ mounted: false }), repo = path.join(s.root, "repo"), sub = path.join(repo, "src");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true }); fs.mkdirSync(sub);
  const file = mk(path.join(s.root, "file")), before = snapshot(s.root);
  for (const args of [["init", path.join(s.root, "typo")], ["init", file], ["init", ""], ["init", "--write", ""],
    ["init", "--write", path.join(s.root, "typo")], ["lanes", "--project", path.join(s.root, "typo")], ["lanes", "--check", "--project", file]]) {
    const r = cli(s, args);
    assert.equal(r.status, 2, `${args}: ${r.stdout}${r.stderr}`); assert.equal(r.stdout, ""); assert.match(r.stderr, /no such directory/);
  }
  assert.deepEqual(snapshot(s.root), before);
  // Without DIR both use the repository's top level. A folder below it is used when it is named, with a remark.
  let r = cli({ ...s, root: sub }, ["init", "--write"]);
  assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout, `wrote ${path.join(repo, ".clean-development.json")}\n`); assert.equal(r.stderr, "");
  r = cli(s, ["init", "--write", sub]);
  assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout, `wrote ${path.join(sub, ".clean-development.json")}\n`);
  assert.ok(r.stderr.includes(`${sub} is below ${repo}`), r.stderr);
  assert.deepEqual(fs.readdirSync(sub), [".clean-development.json"], "no temporary file is left");
});

test("a held scan lock exits 75 and names its holder; a lock that cannot be taken exits 2", () => {
  const s = sim(), lock = path.join(stateDir(s.env), "scan.lock");
  assert.equal(cli(s, ["cleanup", "--json"]).status, 0);
  const holder = JSON.parse(fs.readFileSync(lock, "utf8"));
  assert.equal(holder.command, "cleanup --json"); assert.ok(Number.isSafeInteger(holder.pid)); assert.ok(Date.parse(holder.started));
  const tool = mk(path.join(s.root, "held-lockf"), "#!/bin/sh\nexit 75\n"); fs.chmodSync(tool, 0o755);
  const held = (text) => {
    fs.writeFileSync(lock, text);
    const r = cli({ ...s, env: { ...s.env, CLEAN_DEV_LOCKF: tool } }, ["report"]);
    assert.equal(r.status, 75, r.stderr); assert.equal(r.stdout, "");
    return r.stderr;
  };
  assert.equal(held(JSON.stringify({ ...holder, pid: process.pid, command: "report\nforged" })),
    `clean-development: busy: process ${process.pid} (report\\u000aforged, started ${holder.started}) holds ${lock}\n`);
  // The line of a process that has ended, or no line at all, names nobody.
  for (const text of [JSON.stringify(holder), "", "[]", "not JSON"]) assert.equal(held(text), `clean-development: busy: another run holds ${lock}\n`);
  const r = cli({ ...s, env: { ...s.env, CLEAN_DEV_LOCKF: path.join(s.root, "absent") } }, ["cleanup"]);
  assert.equal(r.status, 2); assert.equal(r.stdout, "");
  assert.match(r.stderr, /cannot take the scan lock \(.*absent not found\)/); assert.doesNotMatch(r.stderr, /busy/);
});

test("apply names its manifest on stderr, so that an interrupted run can be followed up, and stdout stays JSON", () => {
  const s = sim({ mounted: false }), job = path.join(s.home, "dev/work/jobs/app/done");
  fs.appendFileSync(s.config, `DEV_EXTERNAL=${s.vol}/dev\n`);
  fs.mkdirSync(path.join(s.home, "dev/source/app"), { recursive: true });
  mk(path.join(job, ".done")); mk(path.join(job, "file"));
  // Forty days ahead, so that the job is old enough.
  s.env.NODE_OPTIONS = `--import=${pathToFileURL(mk(path.join(s.root, "clock.mjs"), `Date.now = () => ${Date.now() + 40 * 86400000};\n`)).href}`;
  const list = JSON.parse(cli(s, ["cleanup", "--json"]).stdout);
  assert.deepEqual(list.items.map((item) => item.path), [job]);
  const r = cli(s, ["cleanup", "--apply", list.id, "--json"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, `clean-development: moves are recorded in ${JSON.parse(r.stdout).moved[0].manifest}\n`);
});

test("a signal ends the command even when the working process does not die", async () => {
  const s = sim(), started = path.join(s.root, "started"), tool = path.join(s.root, "taskpolicy");
  // Stands in for a process that a dead drive blocks: it ignores what a signal would do.
  mk(tool, `#!/bin/sh\ntrap '' INT TERM HUP\necho $$ > '${started}'\nexec /bin/sleep 60\n`); fs.chmodSync(tool, 0o755);
  const env = { ...s.env, CLEAN_DEV_TASKPOLICY: tool }; delete env.CLEAN_DEV_BACKGROUND;
  for (const [signals, code] of [[["SIGTERM"], 143], [["SIGINT", "SIGINT"], 130]]) {
    fs.rmSync(started, { force: true });
    const run = spawn(process.execPath, [path.join(runtime, "bin/clean-development.mjs"), "report"], { cwd: s.root, env, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "", pid;
    run.stderr.on("data", (data) => { stderr += data; });
    const ended = new Promise((resolve) => run.on("exit", (...result) => resolve(result)));
    try {
      for (let i = 0; !pid && i < 500; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        try { pid = Number(fs.readFileSync(started, "utf8")); } catch { /* not started yet */ }
      }
      assert.ok(pid, "the working process started");
      for (const signal of signals) { run.kill(signal); await new Promise((resolve) => setTimeout(resolve, 50)); }
      assert.deepEqual(await ended, [code, null], stderr);
      assert.match(stderr, new RegExp(`process ${pid} still waits for storage and still holds the scan lock`));
      process.kill(pid, 0);
    } finally { if (pid) process.kill(pid, "SIGKILL"); run.kill("SIGKILL"); run.stderr.destroy(); }
  }
});

test("a cancelled run whose working process stays blocked ends at once, but a caller that captures its output waits", async () => {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  // A process that has ended stays in the list as Z until its parent asks for it, and a shell that reads output does not yet.
  const alive = (pid) => /^[^Z\s]/.test(spawnSync("/bin/ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim());
  const direct = 'status=0; "$1" "$2" report > result || status=$?; echo "$status $(cat result)"';
  const capture = 'status=0; out=$("$1" "$2" report) || status=$?; echo "$status $out"';
  for (const script of [direct, capture]) {
    const s = sim(), started = path.join(s.root, "started"), tool = path.join(s.root, "taskpolicy");
    // The blocked process has printed something and keeps the output that it inherited open. PPID is the first process.
    mk(tool, `#!/bin/sh\ntrap '' INT TERM HUP\necho partial\necho "$$ $PPID" > '${started}'\nexec /bin/sleep 60\n`); fs.chmodSync(tool, 0o755);
    const env = { ...s.env, CLEAN_DEV_TASKPOLICY: tool }; delete env.CLEAN_DEV_BACKGROUND;
    const shell = spawn("/bin/sh", ["-c", script, "fixture", process.execPath, path.join(runtime, "bin/clean-development.mjs")], { cwd: s.root, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", worker, relay;
    shell.stdout.on("data", (data) => { stdout += data; });
    shell.stderr.on("data", (data) => { stderr += data; });
    try {
      for (let i = 0; !relay && i < 500; i++) {
        await wait(20);
        try { [worker, relay] = fs.readFileSync(started, "utf8").trim().split(" ").map(Number); } catch { /* not started yet */ }
      }
      assert.ok(relay, "the working process started");
      process.kill(relay, "SIGTERM");
      for (let i = 0; alive(relay) && i < 500; i++) await wait(20);
      assert.equal(alive(relay), false, "the first process ends");
      assert.equal(alive(worker), true, "the working process is still blocked");
      await wait(300);
      assert.match(stderr, new RegExp(`^clean-development: process ${worker} still waits for storage and still holds the scan lock`));
      // With $(...) the shell reads until the last process that holds the output has gone.
      assert.equal(stdout, script === capture ? "" : "143 partial\n", script);
      process.kill(worker, "SIGKILL");
      for (let i = 0; !stdout && i < 500; i++) await wait(20);
      assert.equal(stdout, "143 partial\n", script);
    } finally { if (worker && alive(worker)) process.kill(worker, "SIGKILL"); shell.kill("SIGKILL"); shell.stdout.destroy(); shell.stderr.destroy(); }
  }
});
