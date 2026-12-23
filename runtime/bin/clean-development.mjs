#!/usr/bin/env node
// Storage reports, cleanup previews and project initialisation.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { VERSION, stateDir } from "../lib/conf.mjs";
import { visible } from "../lib/format.mjs";
import { readSmallFile, writeFileAtomic } from "../lib/fsutil.mjs";

const usage = `Usage: clean-development <command>

Only cleanup --apply moves anything, and only to the Trash of the same drive. Nothing is deleted.
Only init --write and layout --write-readmes write files for you.

  report [--json] [--check]
      Show free space, cache sizes and routing problems. --check: no sizes, exit 1 if there are problems.
  cleanup [--json] [--project DIR]
      List the finished worktrees and jobs, and with --project the declared build folders, that can go to the Trash.
  cleanup --apply <id> [--skip N,...] [--project DIR] [--json]
      Move the items of that list, given its id, except the rows to skip.
  init [--write] [DIR]
      Show a project file (.clean-development.json) for DIR or this project. --write: create it.
  lanes [--check] [--json] [--project DIR]
      Show on which kind of host each check of the project runs, and the command. It runs none of them.
  layout --check [--json]
      Compare the folders under the dev roots with the layout in storage.conf, exit 1 if they differ.
  layout --write-readmes
      Write the README.md of each dev root from that layout.
  hook <session-start|stop|session-end> <claude|codex>
      Print the context line for an agent session. The installed hooks call this.
  version
      Print the version.
  help | --help | -h
      Print this text.

Guide: https://github.com/magrathean-uk/clean-development/blob/main/docs/usage.md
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

const say = (text) => console.error(`clean-development: ${text}`);

const BUSY_EXIT = 75;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];
// How long a signalled child may take to end: normally, and once a second signal has arrived. One Ctrl-C can arrive
// twice, from the terminal and from a tool in between, so the second signal leaves the child a moment too.
const SIGNAL_WAIT_MS = 2000, SECOND_SIGNAL_WAIT_MS = 200;

// macOS: the heavy commands (cleanup, report) re-exec themselves once under `taskpolicy -b` (background CPU and disk
// priority). The parent only relays: it forwards SIGINT, SIGTERM and SIGHUP to the child, passes stdio and the exit
// status through, exits 128+signo when the child dies by a signal, and never runs the operation itself afterwards.
// A child that is blocked on a drive that has stopped answering does not die. The parent then says so and ends alone.
// Without taskpolicy (or in the child) this returns null and the command runs in this process.
function relay(argv, env = process.env) {
  if (env.CLEAN_DEV_BACKGROUND) return null;
  const tool = env.CLEAN_DEV_TASKPOLICY || "/usr/sbin/taskpolicy";
  try { fs.accessSync(tool, fs.constants.X_OK); } catch { return null; }
  return new Promise((resolve) => {
    // Handlers first: with none registered, a signal between the spawn and the registration would kill this relay and
    // leave the child running. Node delivers a signal on the event loop, which cannot run before the spawn returns,
    // so one that arrived early is forwarded to the child as soon as it exists.
    let child = null, signals = 0, timer;
    const forward = (signal) => {
      if (!child) return;
      try { child.kill(signal); } catch { /* already gone */ }
      if (++signals > 2) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        say(`process ${child.pid} still waits for storage and still holds the scan lock; it ends when the drive answers`);
        child.unref();
        done(128 + os.constants.signals[signal]);
      }, signals === 1 ? SIGNAL_WAIT_MS : SECOND_SIGNAL_WAIT_MS);
    };
    for (const signal of SIGNALS) process.on(signal, forward);
    const done = (code) => { clearTimeout(timer); for (const signal of SIGNALS) process.off(signal, forward); resolve(code); };
    child = spawn(tool, ["-b", process.execPath, fileURLToPath(import.meta.url), ...argv], {
      stdio: "inherit", env: { ...env, CLEAN_DEV_BACKGROUND: "1" } });
    child.on("error", (e) => { say(`cannot start ${tool}: ${e.code || e.message}`); done(2); });
    child.on("exit", (code, signal) => done(signal ? 128 + (os.constants.signals[signal] ?? 0) : code));
    // A signal already queued by the kernel is delivered by the event loop after this returns, to the child.
  });
}

// What the holder of the scan lock wrote about itself, as text, or null. A run that died leaves its line behind.
function lockHolder(file) {
  try {
    const { pid, command, started } = JSON.parse(readSmallFile(file).text);
    if (!Number.isSafeInteger(pid) || pid <= 0) return null;
    try { process.kill(pid, 0); } catch (e) { if (e.code !== "EPERM") return null; }
    return `process ${pid} (${visible(command)}, started ${visible(started)})`;
  } catch { return null; }
}

// The machine-wide scan lock: a kernel flock on scan.lock in the state dir, taken by `lockf -s -t 0 <fd>` on a
// descriptor this process keeps open, so the lock lives exactly as long as this process (the kernel drops it when
// the process dies, however it dies; there is no stale lock to reclaim). Held elsewhere: exit 75 at once. A lock that
// cannot be taken at all does not pass by waiting: exit 2. The command never runs unlocked.
function locked(argv, fn, env = process.env) {
  const tool = env.CLEAN_DEV_LOCKF || "/usr/bin/lockf";
  const refuse = (why) => { say(`cannot take the scan lock (${visible(why)}); refusing to run unlocked`); return 2; };
  try { fs.accessSync(tool, fs.constants.X_OK); } catch { return refuse(`${tool} not found`); }
  const file = path.join(stateDir(env), "scan.lock");
  let fd;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600);
  } catch (e) { return refuse(`${file}: ${e.code || e.message}`); }
  const r = spawnSync(tool, ["-s", "-t", "0", "3"], { stdio: ["ignore", "ignore", "inherit", fd] });
  if (r.status === BUSY_EXIT) { say(`busy: ${lockHolder(file) ?? "another run"} holds ${visible(file)}`); return BUSY_EXIT; }
  if (r.status !== 0) return refuse(`${tool} ${r.error ? r.error.code : r.signal ? `killed by ${r.signal}` : `exit ${r.status}`}`);
  // For the message above only, never proof of ownership: a full disk must not stop the run.
  try {
    fs.ftruncateSync(fd, 0);
    fs.writeSync(fd, `${JSON.stringify({ pid: process.pid, command: argv.join(" "), started: new Date().toISOString() })}\n`, 0);
  } catch { /* the lock itself holds */ }
  // fd stays open (and the lock held) until the process exits.
  return fn();
}

// The folder a user named, or an error before anything treats a mistyped path as an empty project.
function existingDirectory(dir) {
  let found = false;
  const full = path.resolve(dir);
  try { found = !!dir && fs.statSync(full).isDirectory(); } catch (e) { if (e.code !== "ENOENT" && e.code !== "ENOTDIR") throw e; }
  if (!found) throw new Error(`no such directory: ${dir ? full : '""'}`);
  return full;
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
    return await (relay(argv) ?? locked(argv, run));
  }
  if (command === "cleanup") {
    const applyIndex = args.indexOf("--apply");
    if (applyIndex !== -1 && (!args[applyIndex + 1] || args[applyIndex + 1].startsWith("-"))) {
      console.error("cleanup refused: --apply needs a list id"); return 3;
    }
    const opts = options(args, ["--json"], ["--project", "--apply", "--skip"]);
    if (opts["--skip"] !== undefined && opts["--apply"] === undefined) throw new Error("--skip requires --apply");
    const { budgetSeconds, cleanup, cleanupText } = await import("../lib/cleanup.mjs");
    const { applyCleanup, applyText } = await import("../lib/apply.mjs");
    // Progress goes to stderr, so stdout stays the result alone. The manifest is always named: it is what tells the user
    // where things went when the run is interrupted.
    const onProgress = ({ type, path: item, destination }) => {
      if (type === "manifest") say(`moves are recorded in ${visible(item)}`);
      else if (type === "moved" && process.stderr.isTTY) say(`moved ${visible(item)} to ${visible(destination)}`);
    };
    return await (relay(argv) ?? locked(argv, () => {
      if (process.stderr.isTTY) say(`scanning, up to ${budgetSeconds(process.env)} seconds`);
      if (opts["--apply"] !== undefined) {
        const result = applyCleanup(process.env, { id: opts["--apply"], skip: opts["--skip"], project: opts["--project"], onProgress });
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
    if (opts["--write-readmes"]) {
      const { lines, status } = writeReadmes(process.env);
      if (lines.length) console.log(lines.join("\n"));
      return status;
    }
    const result = checkLayout(process.env);
    console.log(opts["--json"] ? JSON.stringify(result, null, 2) : layoutText(result));
    return result.findings.length ? 1 : 0;
  }
  if (command === "lanes") {
    const opts = options(args, ["--check", "--json"], ["--project"]);
    const { projectLanes, lanesText, laneFindings, projectRoot } = await import("../lib/lanes.mjs");
    const r = projectLanes(opts["--project"] ? existingDirectory(opts["--project"]) : projectRoot(process.cwd()), process.env);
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
    const { projectRoot } = await import("../lib/lanes.mjs");
    const dir = opts.positional.length ? existingDirectory(opts.positional[0]) : projectRoot(process.cwd());
    const top = projectRoot(dir), file = path.join(dir, CONFIG), shown = visible(file);
    if (top !== dir) say(`${visible(dir)} is below ${visible(top)}; without --project, commands and the session line read ${CONFIG} there`);
    const existing = loadProjectConfig(dir);
    if (existing && !existing.ok) {
      say(`${shown} exists but is not valid (${visible(existing.errors.join("; "))}); it stays as it is`); return 1;
    }
    if (existing && opts["--write"]) { say(`${shown} exists; retaining existing settings`); return 1; }
    const base = { $schema: SCHEMA_URL, schemaVersion: 2 };
    if (existing) {
      // The settings as they are read now: a user who pastes this over the file must not lose an opt-out or a folder.
      const { enabled = true, buildDirs, depDirs, lanes, notes } = existing.config;
      say(`${shown} exists; these are its settings`);
      const unused = [...(existing.dropped ?? []), ...("heavy" in existing.config ? ["heavy"] : [])];
      if (unused.length) say(`left out, because they have no effect any more: ${unused.map(visible).join(", ")}`);
      if (existing.laneErrors?.length) say("its lanes are not valid and are left out; run clean-development lanes --check");
      process.stdout.write(JSON.stringify({ ...base, enabled, buildDirs, depDirs, lanes, notes }, null, 2) + "\n");
      return 0;
    }
    const text = JSON.stringify({ ...base, enabled: true, ...detectDirs(dir) }, null, 2) + "\n";
    if (!opts["--write"]) { process.stdout.write(text); return 0; }
    try { writeFileAtomic(file, text, 0o666 & ~process.umask(), { exclusive: true }); }
    catch (e) {
      if (e.code !== "EEXIST") throw e;
      say(`${shown} exists; retaining existing settings`); return 1;
    }
    console.log(`wrote ${shown}`);
    return 0;
  }
  console.error(`unknown command ${command}; use --help`); return 2;
}

try { process.exitCode = await main(process.argv.slice(2)); }
catch (error) { say(visible(error.message)); process.exitCode = 2; }
