// Declared work lanes: which host kind runs each of a project's checks. Hosts are abstract (linux, windows, mac); this
// machine's runner prefixes live in $XDG_CONFIG_HOME/clean-development/runners.json and are never part of the public
// tool. Nothing here executes a command: it prints the exact line to run. A lane's cmd is code that runs on the host
// you choose, so it reaches a runner as one quoted shell word and the line always starts in the declared checkout.
import fs from "node:fs";
import path from "node:path";
import { homeDir } from "./conf.mjs";
import { readSmallFile } from "./fsutil.mjs";
import { visible } from "./format.mjs";
import { CONFIG, UNPRINTABLE, interpretConfig, quotedName } from "./project.mjs";

const HOSTS = ["linux", "windows", "mac"];
const NO_DETECT = () => ({ buildDirs: [], depDirs: [] });

// The project containing `start`: the nearest ancestor with a .git entry (directory or file, so worktrees count),
// else `start` itself. No git subprocess.
export function projectRoot(start) {
  let dir = path.resolve(start);
  for (;;) {
    try { fs.lstatSync(path.join(dir, ".git")); return dir; } catch { /* keep walking */ }
    const up = path.dirname(dir);
    if (up === dir) return path.resolve(start);
    dir = up;
  }
}

export function runnersFile(env = process.env) {
  const base = env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : path.join(homeDir(env), ".config");
  return path.join(base, "clean-development", "runners.json");
}

// { file, runners: {linux: [prefix...], ...}, unusable: [host...], note? }. A missing file means no runner for any host.
// `unusable` lists the hosts for which the file was meant to hold a runner but gives none: see laneCommands.
export function loadRunners(env = process.env) {
  const file = runnersFile(env), broken = (note) => ({ file, runners: {}, unusable: HOSTS, note });
  const r = readSmallFile(file);
  if (r.code === "ENOENT") return { file, runners: {}, unusable: [], note: "no runners file" };
  if (r.text === undefined) return broken(`runners file unreadable (${r.code})`);
  let raw;
  try { raw = JSON.parse(r.text); } catch { return broken("runners file unreadable (invalid JSON)"); }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return broken("runners file must hold an object of hosts");
  const runners = {}, notes = [], unusable = new Set();
  for (const h of Object.keys(raw)) {
    if (!HOSTS.includes(h)) {
      notes.push(`unknown host ${quotedName(h)} ignored`);
      // It may be a misspelt name, so a host without an entry of its own is not taken as one without a runner.
      for (const host of HOSTS) if (!Object.hasOwn(raw, host)) unusable.add(host);
    } else if (!Array.isArray(raw[h])) { notes.push(`${h} must be a list of prefixes`); unusable.add(h); }
    else {
      runners[h] = raw[h].filter((p, i) => {
        const problem = prefixProblem(p);
        if (problem) notes.push(`${h} prefix ${i + 1} ignored: ${problem}`);
        return !problem;
      });
      if (raw[h].length && !runners[h].length) unusable.add(h);
    }
  }
  return { file, runners, unusable: [...unusable], ...(notes.length ? { note: notes.join("; ") } : {}) };
}

// A prefix is plain words: no quotes, backslashes, $ or backticks, so no placeholder can sit inside a quoted or expanded
// context. {project} may appear anywhere (its value is always shell-safe); {cmd} only as a word of its own, so the
// quoted command stays one argument. Returns why a prefix cannot be used, or null.
function prefixProblem(p) {
  if (typeof p !== "string") return "not a string";
  if (!p.trim()) return "empty";
  if (/["'\\$`]/.test(p)) return "quotes, backslashes, $ and backticks are not allowed";
  return (p.match(/\{cmd\}/g) ?? []).length === (p.match(/(?<!\S)\{cmd\}(?!\S)/g) ?? []).length ? null : "{cmd} must be a word of its own";
}

const shellWord = (s) => (/^[A-Za-z0-9._@%+=:,\/-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
const quoted = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
// Names a runner may read as its own subcommand rather than a project; a checkout called one of these is renamed.
const RESERVED = new Set(["clean", "du", "box", "port", "help"]);

// The directory basename restricted to [A-Za-z0-9._-]: safe in any shell context, never an option or reserved word.
export function projectName(project) {
  let n = path.basename(project).replace(/[^A-Za-z0-9._-]/g, "-") || "project";
  if (/^[-.]/.test(n) || RESERVED.has(n)) n = `p-${n.replace(/^[-.]+/, "")}`;
  return n;
}

// One lane's command lines. Every line starts `cd <project> && ` so it runs against the declared checkout wherever it
// is pasted. A runner prefix gets {project} (sanitised name) and {cmd} (the lane command as one quoted shell word,
// appended when the prefix has no {cmd}); the local shell therefore never interprets the command. With no runner for
// the host the line gives the quoted command to eval: written out after the cd, `a & b` would run b in the caller's
// folder in Bash, and `a; b` would run b there when the cd fails. Where the runners file names no usable runner for a
// linux or windows lane, command is null: the command was meant for another machine, so no line runs it on this one.
export function laneCommands(lane, project, runners, unusable = []) {
  const cd = `cd ${shellWord(project)} && `, name = projectName(project), cmd = quoted(lane.cmd);
  const lines = (runners[lane.host] ?? []).map((prefix) => {
    const filled = prefix.replace(/\{(project|cmd)\}/g, (_, k) => (k === "project" ? name : cmd));
    return `${cd}${prefix.includes("{cmd}") ? filled : `${filled} ${cmd}`}`;
  });
  if (lines.length) return { command: lines[0], fallbacks: lines.slice(1), runner: true };
  return { command: lane.host !== "mac" && unusable.includes(lane.host) ? null : `${cd}eval ${cmd}`, fallbacks: [], runner: false };
}

// The project file as one reading, shared by the CLI and the SessionStart hook: bounded regular-file read, then the
// same interpretation cleanup uses. `disabled` is the intentional gate (enabled:false is never advertised). Messages
// from the file are safe to print as they are. A folder name with unprintable characters is a problem of its own: every
// command line holds the path and must name that very folder, so it can neither be printed as it is nor be escaped.
export function readLaneProject(dir) {
  const project = path.resolve(dir), file = path.join(project, CONFIG);
  const out = { project, file, present: false, disabled: false, errors: [], laneErrors: [], config: null };
  const r = readSmallFile(file);
  if (r.code === "ENOENT") return out;
  out.present = true;
  try { out.disabled = JSON.parse(r.text)?.enabled === false; } catch { /* reported below */ }
  if (UNPRINTABLE.test(project)) out.errors = [`no command lines: control or bidirectional characters in the project path ${visible(project)}`];
  else if (r.text === undefined) out.errors = [r.message];
  else {
    const { errors, laneErrors = [], config } = interpretConfig(file, r.text, project, NO_DETECT);
    Object.assign(out, { errors, laneErrors, config });
  }
  return out;
}

export function projectLanes(dir, env = process.env) {
  const p = readLaneProject(dir);
  const { file: rfile, runners, unusable, note } = loadRunners(env);
  const out = { project: p.project, file: p.file, present: p.present, errors: p.errors, laneErrors: p.laneErrors, lanes: [], runnersFile: rfile, runnersNote: note ?? null };
  out.lanes = Object.entries(p.config?.lanes ?? {}).map(([name, l]) => {
    const c = laneCommands(l, p.project, runners, unusable);
    return { name, host: l.host, cmd: l.cmd, ...(l.reason ? { reason: l.reason } : {}), runner: c.runner, command: c.command, fallbacks: c.fallbacks };
  });
  return out;
}

export function lanesText(r) {
  if (!r.present) return `no ${CONFIG} in ${visible(r.project)}`;
  const out = [`lanes for ${visible(r.project)}: ${r.lanes.length ? r.lanes.length : "none declared"}`];
  for (const l of r.lanes) {
    out.push(`  ${l.name}  [${l.host}]  ${l.command ?? `no command line: the runners file has no usable ${l.host} runner`}`);
    if (!l.runner && l.command !== null) out.push(`      note: no ${l.host} runner configured`);
    for (const f of l.fallbacks) out.push(`      fallback: ${f}`);
    if (l.reason) out.push(`      reason: ${l.reason}`);
  }
  for (const e of [...r.errors, ...r.laneErrors]) out.push(`  problem: ${e}`);
  if (r.runnersNote && r.lanes.length) out.push(`  runners: ${r.runnersNote} (${visible(r.runnersFile)})`);
  return out.join("\n");
}

// One line per finding; empty means the project declares valid lanes.
export function laneFindings(r) {
  if (!r.present) return [`${visible(r.project)}: no ${CONFIG}`];
  const out = [...r.errors, ...r.laneErrors].map((e) => `${visible(r.file)}: ${e}`);
  if (!out.length && !r.lanes.length) out.push(`${visible(r.file)}: no lanes declared`);
  return out;
}

// Hook segment for the session's project, or "" when it has no enabled .clean-development.json. Cheap on purpose:
// one directory walk and one bounded file read, no runners file; never throws. It reads the file exactly as the
// `lanes` command does, so the two never disagree.
export function laneSegment(cwd = process.cwd()) {
  try {
    const p = readLaneProject(projectRoot(cwd));
    if (!p.present || p.disabled) return "";
    if (p.errors.length || p.laneErrors.length) return "; lanes: invalid, run clean-development lanes --check";
    const lanes = Object.values(p.config?.lanes ?? {});
    if (!lanes.length) return "; lanes: none declared";
    const n = { linux: 0, windows: 0, mac: 0 };
    for (const l of lanes) n[l.host]++;
    return `; lanes: linux ${n.linux}, windows ${n.windows}, mac ${n.mac}`;
  } catch { return ""; }
}
