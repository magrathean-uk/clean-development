// Per-project .clean-development.json: schema v2; a v1 file is still read and turned into its v2 form.
import path from "node:path";
import { lstatOrNull, children, readSmallFile } from "./fsutil.mjs";
import { visible } from "./format.mjs";

export const CONFIG = ".clean-development.json";
export const SCHEMA_URL = "https://raw.githubusercontent.com/magrathean-uk/clean-development/main/schemas/project-config.schema.json";
const V1_KEYS = new Set(["$schema", "schemaVersion", "enabled", "root", "cacheRoot", "buildRoot", "scratchRoot", "swiftpmWorkspaceRoot", "retention", "tools"]);
const V2_KEYS = new Set(["$schema", "schemaVersion", "enabled", "heavy", "buildDirs", "depDirs", "notes", "lanes"]);

// Control characters, line separators and bidirectional formatting: with one of them a printed line can look different
// from what is pasted. The schema's patterns for cmd and reason refuse the same characters.
export const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/;
// Length in characters (code points), as JSON Schema counts it, not UTF-16 code units.
const chars = (s) => [...s].length;
// .git in any letter case: on a volume that ignores case .GIT is the same folder.
const validRel = (p) => typeof p === "string" && p.length > 0 && chars(p) < 200 && !path.isAbsolute(p)
  && p.split("/").every((s) => s && s !== "." && s !== ".." && s.toLowerCase() !== ".git") && !/[\x00-\x1f\x7f]/.test(p);

// The repository chooses the names in its file, and people and agents read the messages. So a name that a message
// repeats is a JSON string of at most 40 characters, and a file gets at most ten messages.
export function quotedName(name) {
  const text = [...name], more = text.length > 40;
  return JSON.stringify(text.slice(0, 40).join("")).replace(new RegExp(UNPRINTABLE, "g"), (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)
    + (more ? "..." : "");
}
const firstTen = (errors) => (errors.length > 10 ? [...errors.slice(0, 10), `and ${errors.length - 10} more`] : errors);

const LANE_HOSTS = ["linux", "windows", "mac"];
const LANE_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

// Errors in the optional `lanes` block (empty when absent or valid). Kept apart from validateV2 on purpose: a bad
// lanes block says nothing about cleanup authority, so interpretConfig reports it as `laneErrors` and the rest of the
// file stays valid.
export function validateLanes(lanes) {
  if (lanes === undefined) return [];
  if (!lanes || typeof lanes !== "object" || Array.isArray(lanes)) return ["lanes must be an object"];
  const errors = [], names = Object.keys(lanes);
  if (names.length > 24) errors.push("lanes has more than 24 checks");
  for (const name of names) {
    const l = lanes[name], at = `lanes.${LANE_NAME.test(name) ? name : quotedName(name)}`;
    if (!LANE_NAME.test(name)) errors.push(`${at}: check names are 1 to 40 characters of a-z, 0-9 and hyphen, not starting with a hyphen`);
    if (!l || typeof l !== "object" || Array.isArray(l)) { errors.push(`${at}: must be an object`); continue; }
    for (const k of Object.keys(l)) if (!["host", "cmd", "reason"].includes(k)) errors.push(`${at}: unknown key ${quotedName(k)}`);
    if (!LANE_HOSTS.includes(l.host)) errors.push(`${at}: host must be linux, windows or mac`);
    if (typeof l.cmd !== "string" || !l.cmd.trim() || chars(l.cmd) > 500 || UNPRINTABLE.test(l.cmd))
      errors.push(`${at}: cmd must be one line of 1 to 500 characters without control or bidirectional characters`);
    else if (/^\s*[-+]/.test(l.cmd)) errors.push(`${at}: cmd must not start with a hyphen or a plus sign`);
    if (l.reason !== undefined && (typeof l.reason !== "string" || chars(l.reason) > 300 || UNPRINTABLE.test(l.reason)))
      errors.push(`${at}: reason must be one line of up to 300 characters without control or bidirectional characters`);
    else if (l.host === "mac" && !(typeof l.reason === "string" && l.reason.trim())) errors.push(`${at}: a mac lane needs a reason`);
  }
  return errors;
}

// Validates everything except `lanes` (see validateLanes).
export function validateV2(o) {
  const errors = [];
  if (!o || typeof o !== "object" || Array.isArray(o)) return ["top level must be an object"];
  for (const k of Object.keys(o)) if (!V2_KEYS.has(k)) errors.push(`unknown key ${quotedName(k)}`);
  if (o.schemaVersion !== 2) errors.push("schemaVersion must be 2");
  for (const k of ["enabled", "heavy"]) if (o[k] !== undefined && typeof o[k] !== "boolean") errors.push(`${k} must be a boolean`);
  for (const k of ["buildDirs", "depDirs"]) {
    if (o[k] === undefined) continue;
    if (!Array.isArray(o[k]) || o[k].length > 16 || !o[k].every(validRel) || new Set(o[k]).size !== o[k].length)
      errors.push(`${k} must be up to 16 unique relative paths of at most 199 characters without empty, ., .. or .git components`);
  }
  if (o.$schema !== undefined && (typeof o.$schema !== "string" || !o.$schema.length)) errors.push("$schema must be a non-empty string");
  if (o.notes !== undefined && (typeof o.notes !== "string" || chars(o.notes) > 500)) errors.push("notes must be a string up to 500 characters");
  return errors;
}

// Markers identify typical regenerable output for init.
// `has(name)` says whether root/name exists; `names()` lists root's entries. Detection is shared by init and the legacy config reader.
function dirsFrom(has, names) {
  const buildDirs = [];
  const depDirs = [];
  if (has("Package.swift")) buildDirs.push(".build");
  if (has("Cargo.toml")) buildDirs.push("target");
  if (has("package.json")) { depDirs.push("node_modules"); for (const d of [".next", "dist", ".turbo"]) if (has(d)) buildDirs.push(d); }
  if (has("pyproject.toml") || has("requirements.txt")) { depDirs.push(".venv"); }
  if (has("Podfile")) depDirs.push("Pods");
  if (names().some((n) => n.endsWith(".xcodeproj") || n.endsWith(".xcworkspace")) && has("DerivedData")) buildDirs.push("DerivedData");
  return { buildDirs: [...new Set(buildDirs)], depDirs: [...new Set(depDirs)] };
}
export function detectDirs(root) {
  return dirsFrom((f) => lstatOrNull(path.join(root, f)) !== null, () => children(root).map((d) => d.name));
}
export function migrateV1(o, root, detect = detectDirs) {
  const d = root ? detect(root) : { buildDirs: [], depDirs: [] };
  const out = { $schema: SCHEMA_URL, schemaVersion: 2, enabled: o?.enabled !== false };
  if (d.buildDirs.length) out.buildDirs = d.buildDirs;
  if (d.depDirs.length) out.depDirs = d.depDirs;
  const dropped = Object.keys(o || {}).filter((k) => !["$schema", "schemaVersion", "enabled"].includes(k));
  return { config: out, dropped };
}

// The meaning of a configuration file's text: v2 validated, v1 validated and turned into v2 (its directories detected by
// `detect`), anything else invalid. `dropped` names the keys of a valid v1 file that have no meaning any more.
export function interpretConfig(file, text, root, detect = detectDirs) {
  let raw;
  try { raw = JSON.parse(text); } catch (e) { return { file, ok: false, errors: [`invalid JSON (${visible(e.message)})`] }; }
  if (raw?.schemaVersion === 1) {
    const errors = Object.keys(raw).filter((k) => !V1_KEYS.has(k)).map((k) => `unknown v1 key ${quotedName(k)}`);
    if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") errors.push("enabled must be a boolean");
    if (raw.$schema !== undefined && (typeof raw.$schema !== "string" || !raw.$schema.length)) errors.push("$schema must be a non-empty string");
    if (errors.length) return { file, ok: false, version: 1, config: null, errors: firstTen(errors), dropped: [] };
    return { file, ok: true, version: 1, ...migrateV1(raw, root, detect), errors };
  }
  const errors = validateV2(raw);
  const laneErrors = errors.length ? [] : validateLanes(raw.lanes);
  // Invalid lanes are dropped from the config, never promoted to a whole-file failure.
  let config = errors.length ? null : raw;
  if (config && laneErrors.length) { config = { ...raw }; delete config.lanes; }
  return { file, ok: errors.length === 0, version: raw?.schemaVersion, config, errors: firstTen(errors), laneErrors: firstTen(laneErrors) };
}

export function loadProjectConfig(root) {
  if (!root) return null;
  const file = path.join(root, CONFIG);
  if (!lstatOrNull(file)) return null;
  const { text, message } = readSmallFile(file);
  return text === undefined ? { file, ok: false, errors: [message] } : interpretConfig(file, text, root);
}
