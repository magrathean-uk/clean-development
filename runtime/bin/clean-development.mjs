#!/usr/bin/env node
// Storage reports, cleanup previews and project initialisation.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { VERSION, stateDir } from "../lib/conf.mjs";

const usage = `Usage: clean-development <command>
  report [--json] [--check]
  cleanup [--json] [--project DIR]
  cleanup --apply <id> [--skip N,...] [--project DIR] [--json]
  init [--write] [DIR]
  lanes [--check] [--json] [--project DIR]
  layout --check [--json]
  layout --write-readmes
  hook <session-start|stop|session-end> <claude|codex>
  version
  help | --help | -h
`;

function options(args, booleans, values = [], allowDir = false) {
  const out = { positional: [] };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (booleans.includes(arg)) out[arg] = true;
    else if (values.includes(arg)) {
      if (out[arg] !== undefined) throw new Error(`${arg} given more than once`);
      if (!args[i + 1] || args[i + 1].startsWith("-")) throw new Error(`${arg} needs a value`);
      out[arg] = args[++i];
    } else if (arg === "--" && allowDir) { out.positional.push(...args.slice(i + 1)); break; }
    else if (allowDir && !arg.startsWith("-")) out.positional.push(arg);
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (out.positional.length > 1) throw new Error("expected at most one directory");
  return out;
}

const BUSY_EXIT = 75;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];

// macOS: the heavy commands (cleanup, report) re-exec themselves once under `taskpolicy -b` (background CPU and disk
// priority). The parent only relays: it forwards SIGINT, SIGTERM and SIGHUP to the child, passes stdio and the exit
// status through, exits 128+signo when the child dies by a signal, and never runs the operation itself afterwards.
// Without taskpolicy (or in the child) this returns null and the command runs in this process.
function relay(argv, env = process.env) {
  if (env.CLEAN_DEV_BACKGROUND) return null;
  const tool = env.CLEAN_DEV_TASKPOLICY || "/usr/sbin/taskpolicy";
  try { fs.accessSync(tool, fs.constants.X_OK); } catch { return null; }
  return new Promise((resolve) => {
    // Handlers first: with none registered, a signal between the spawn and the registration would kill this relay and
    // leave the child running. Node delivers a signal on the event loop, which cannot run before the spawn returns,
    // so one that arrived early is forwarded to the child as soon as it exists.
    let child = null;
    const forward = (signal) => { if (child) { try { child.kill(signal); } catch { /* already gone */ } } };
    for (const signal of SIGNALS) process.on(signal, forward);
    const done = (code) => { for (const signal of SIGNALS) process.off(signal, forward); resolve(code); };
    child = spawn(tool, ["-b", process.execPath, fileURLToPath(import.meta.url), ...argv], {
      stdio: "inherit", env: { ...env, CLEAN_DEV_BACKGROUND: "1" } });
    child.on("error", (e) => { console.error(`clean-development: cannot start ${tool}: ${e.code || e.message}`); done(2); });
    child.on("exit", (code, signal) => done(signal ? 128 + (os.constants.signals[signal] ?? 0) : code));
    // A signal already queued by the kernel is delivered by the event loop after this returns, to the child.
  });
}

// The machine-wide scan lock: a kernel flock on scan.lock in the state dir, taken by `lockf -s -t 0 <fd>` on a
// descriptor this process keeps open, so the lock lives exactly as long as this process (the kernel drops it when
// the process dies, however it dies; there is no stale lock to reclaim). Held elsewhere: exit 75 at once. Without
// a working lockf the command refuses (exit 75); it never runs unlocked.
function locked(fn, env = process.env) {
  const tool = env.CLEAN_DEV_LOCKF || "/usr/bin/lockf";
  const refuse = (why) => { console.error(`clean-development: busy: cannot take the scan lock (${why}); refusing to run unlocked`); return BUSY_EXIT; };
  try { fs.accessSync(tool, fs.constants.X_OK); } catch { return refuse(`${tool} not found`); }
  const file = path.join(stateDir(env), "scan.lock");
  let fd;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600);
  } catch (e) { return refuse(`${file}: ${e.code || e.message}`); }
  const r = spawnSync(tool, ["-s", "-t", "0", "3"], { stdio: ["ignore", "ignore", "inherit", fd] });
  if (r.status === BUSY_EXIT) { console.error("clean-development: busy"); return BUSY_EXIT; }
  if (r.status !== 0) return refuse(`${tool} ${r.error ? r.error.code : r.signal ? `killed by ${r.signal}` : `exit ${r.status}`}`);
  // fd stays open (and the lock held) until the process exits.
  return fn();
}

async function main(argv) {
  // Handle help before argument validation, configuration reads or command dispatch.
  if (!argv.length || argv.some((arg) => ["help", "--help", "-h"].includes(arg))) {
    process.stdout.write(usage); return 0;
  }
  const [command, ...args] = argv;
  const width = process.stdout.isTTY ? process.stdout.columns : undefined;
  if (command === "version") { options(args, []); console.log(VERSION); return 0; }
  if (command === "hook") {
    process.argv = [process.argv[0], process.argv[1], ...args];
    await import("./cd-hook.mjs"); return 0;
  }
  if (command === "report") {
    const opts = options(args, ["--json", "--check"]);
    const { report, reportText } = await import("../lib/report.mjs");
    const check = opts["--check"];
    const run = () => {
      const result = report(process.env, { check });
      console.log(opts["--json"] ? JSON.stringify(result, null, 2) : reportText(result, { width }));
      return check && (result.routing.length || result.errors.length) ? 1 : 0;
    };
    // --check never sizes storage: no lock and no re-exec.
    if (check) return run();
    return await (relay(argv) ?? locked(run));
  }
  if (command === "cleanup") {
    const applyIndex = args.indexOf("--apply");
    if (applyIndex !== -1 && (!args[applyIndex + 1] || args[applyIndex + 1].startsWith("-"))) {
      console.error("cleanup refused: --apply needs a list id"); return 3;
    }
    const opts = options(args, ["--json"], ["--project", "--apply", "--skip"]);
    if (opts["--skip"] !== undefined && opts["--apply"] === undefined) throw new Error("--skip requires --apply");
    const { cleanup, cleanupText } = await import("../lib/cleanup.mjs");
    const { applyCleanup, applyText } = await import("../lib/apply.mjs");
    return await (relay(argv) ?? locked(() => {
      if (opts["--apply"] !== undefined) {
        const result = applyCleanup(process.env, { id: opts["--apply"], skip: opts["--skip"], project: opts["--project"] });
        const text = opts["--json"] ? JSON.stringify(result, null, 2) : applyText(result, { skipped: opts["--skip"]?.split(",").length, width });
        if (result.status === 3) console.error(text); else console.log(text);
        return result.status;
      }
      const result = cleanup(process.env, { project: opts["--project"] });
      console.log(opts["--json"] ? JSON.stringify(result, null, 2) : cleanupText(result, { project: opts["--project"], width })); return 0;
    }));
  }
  if (command === "layout") {
    const opts = options(args, ["--check", "--json", "--write-readmes"]);
    if (!!opts["--check"] === !!opts["--write-readmes"]) throw new Error("layout needs exactly one of --check or --write-readmes");
    if (opts["--json"] && !opts["--check"]) throw new Error("--json requires --check");
    const { checkLayout, layoutText, writeReadmes } = await import("../lib/layout.mjs");
    if (opts["--write-readmes"]) { console.log(writeReadmes(process.env).join("\n")); return 0; }
    const result = checkLayout(process.env);
    console.log(opts["--json"] ? JSON.stringify(result, null, 2) : layoutText(result));
    return result.findings.length ? 1 : 0;
  }
  if (command === "lanes") {
    const opts = options(args, ["--check", "--json"], ["--project"]);
    const { projectLanes, lanesText, laneFindings, projectRoot } = await import("../lib/lanes.mjs");
    const r = projectLanes(opts["--project"] ? path.resolve(opts["--project"]) : projectRoot(process.cwd()), process.env);
    if (opts["--check"]) {
      const findings = laneFindings(r);
      if (opts["--json"]) console.log(JSON.stringify({ project: r.project, ok: !findings.length, findings }, null, 2));
      else for (const f of findings) console.log(f);
      return findings.length ? 1 : 0;
    }
    console.log(opts["--json"] ? JSON.stringify(r, null, 2) : lanesText(r)); return 0;
  }
  if (command === "init") {
    const opts = options(args, ["--write"], [], true);
    const { CONFIG, SCHEMA_URL, detectDirs, loadProjectConfig } = await import("../lib/project.mjs");
    const dir = path.resolve(opts.positional[0] || process.cwd());
    const existing = loadProjectConfig(dir);
    if (existing && opts["--write"]) { console.error(`${existing.file} exists; retaining existing settings`); return 1; }
    const config = { $schema: SCHEMA_URL, schemaVersion: 2, enabled: true, heavy: false, ...detectDirs(dir) };
    const text = JSON.stringify(config, null, 2) + "\n";
    if (opts["--write"]) {
      const file = path.join(dir, CONFIG);
      fs.writeFileSync(file, text, { flag: "wx" }); console.log(`wrote ${file}`);
    } else process.stdout.write(text);
    return 0;
  }
  console.error(`unknown command ${command}; use --help`); return 2;
}

try { process.exitCode = await main(process.argv.slice(2)); }
catch (error) { console.error(`clean-development: ${error.message}`); process.exitCode = 2; }
