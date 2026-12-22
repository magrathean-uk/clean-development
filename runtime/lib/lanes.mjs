// Declared work lanes: which host kind runs each of a project's checks. Hosts are abstract (linux, windows, mac); this
// machine's runner prefixes live in $XDG_CONFIG_HOME/clean-development/runners.json and are never part of the public
// tool. Nothing here executes a command: it prints the exact line to run. A lane's cmd is code that runs on the host
// you choose, so it reaches a runner as one quoted shell word and the line always starts in the declared checkout.
import fs from "node:fs";
import path from "node:path";
import { homeDir } from "./conf.mjs";
import { readSmallFile } from "./fsutil.mjs";
import { CONFIG, interpretConfig } from "./project.mjs";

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

// { file, runners: {linux: [prefix...], ...}, note? }. A missing or unusable file means no runner for any host.
export function loadRunners(env = process.env) {
  const file = runnersFile(env);
  const r = readSmallFile(file);
  if (r.text === undefined) return { file, runners: {}, note: r.code === "ENOENT" ? "no runners file" : `runners file unreadable (${r.code})` };
  let raw;
  try { raw = JSON.parse(r.text); } catch { return { file, runners: {}, note: "runners file unreadable (invalid JSON)" }; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { file, runners: {}, note: "runners file must hold an object of hosts" };
  const runners = {}, notes = [];
  let skipped = 0;
  for (const h of Object.keys(raw)) {
    if (!HOSTS.includes(h)) notes.push(`unknown host ${clean(h)} ignored`);
    else if (!Array.isArray(raw[h])) notes.push(`${h} must be a list of prefixes`);
    else {
      runners[h] = raw[h].filter((p) => { const ok = typeof p === "string" && p.trim() && validPrefix(p); if (!ok) skipped++; return ok; });
    }
  }
  if (skipped) notes.push(`${skipped} unusable runner prefix(es) ignored`);
  return { file, runners, ...(notes.length ? { note: notes.join("; ") } : {}) };
}

// A prefix is plain words: no quotes, backslashes, $ or backticks, so no placeholder can sit inside a quoted or expanded
// context. {project} may appear anywhere (its value is always shell-safe); {cmd} only as a word of its own, so the
// quoted command stays one argument.
const validPrefix = (p) => !/["'\\$`]/.test(p) &&
  (p.match(/\{cmd\}/g) ?? []).length === (p.match(/(?<!\S)\{cmd\}(?!\S)/g) ?? []).length;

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
// the host the command itself follows the cd.
export function laneCommands(lane, project, runners) {
  const cd = `cd ${shellWord(project)} && `, name = projectName(project), cmd = quoted(lane.cmd);
  const lines = (runners[lane.host] ?? []).map((prefix) => {
    const filled = prefix.replace(/\{(project|cmd)\}/g, (_, k) => (k === "project" ? name : cmd));
    return `${cd}${prefix.includes("{cmd}") ? filled : `${filled} ${cmd}`}`;
  });
  return lines.length ? { command: lines[0], fallbacks: lines.slice(1), runner: true }
    : { command: `${cd}${lane.cmd}`, fallbacks: [], runner: false };
}

// Control characters never reach a diagnostic line (a hostile key or path could otherwise forge extra lines).
export const clean = (s) => String(s).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, "");

// The project file as one reading, shared by the CLI and the SessionStart hook: bounded regular-file read, then the
// same interpretation cleanup uses. `disabled` is the intentional gate (enabled:false is never advertised).
export function readLaneProject(dir) {
  const project = path.resolve(dir), file = path.join(project, CONFIG);
  const out = { project, file, present: false, disabled: false, errors: [], laneErrors: [], config: null };
  const r = readSmallFile(file);
  if (r.text === undefined) {
    if (r.code !== "ENOENT") { out.present = true; out.errors.push(r.code === "ENOTREG" || r.code === "E2BIG" ? r.message : `cannot read (${r.code})`); }
    return out;
  }
  out.present = true;
  try { out.disabled = JSON.parse(r.text)?.enabled === false; } catch { /* reported by interpretConfig */ }
  const parsed = interpretConfig(file, r.text, project, NO_DETECT);
  out.errors = parsed.errors.map(clean);
  out.laneErrors = (parsed.laneErrors ?? []).map(clean);
  out.config = parsed.config;
  return out;
}

export function projectLanes(dir, env = process.env) {
  const p = readLaneProject(dir);
  const { file: rfile, runners, note } = loadRunners(env);
  const out = { project: p.project, file: p.file, present: p.present, errors: p.errors, laneErrors: p.laneErrors, lanes: [], runnersFile: rfile, runnersNote: note ?? null };
  out.lanes = Object.entries(p.config?.lanes ?? {}).map(([name, l]) => {
    const c = laneCommands(l, p.project, runners);
    return { name, host: l.host, cmd: l.cmd, ...(l.reason ? { reason: l.reason } : {}), runner: c.runner, command: c.command, fallbacks: c.fallbacks };
  });
  return out;
}

export function lanesText(r) {
  if (!r.present) return `no ${CONFIG} in ${clean(r.project)}`;
  const out = [`lanes for ${clean(r.project)}: ${r.lanes.length ? r.lanes.length : "none declared"}`];
  for (const l of r.lanes) {
    out.push(`  ${clean(l.name)}  [${l.host}]  ${l.command}${l.runner ? "" : `  (no ${l.host} runner configured)`}`);
    for (const f of l.fallbacks) out.push(`      fallback: ${f}`);
    if (l.reason) out.push(`      reason: ${l.reason}`);
  }
  for (const e of [...r.errors, ...r.laneErrors]) out.push(`  problem: ${clean(e)}`);
  if (r.runnersNote && r.lanes.length) out.push(`  runners: ${r.runnersNote} (${clean(r.runnersFile)})`);
  return out.join("\n");
}

// One line per finding; empty means the project declares valid lanes.
export function laneFindings(r) {
  if (!r.present) return [`${clean(r.project)}: no ${CONFIG}`];
  const out = [...r.errors, ...r.laneErrors].map((e) => `${clean(r.file)}: ${clean(e)}`);
  if (!out.length && !r.lanes.length) out.push(`${clean(r.file)}: no lanes declared`);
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
