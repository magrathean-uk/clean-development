// clean-development 2026.12.2: storage.conf reader and machine paths. No dependencies.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { inside, strictlyBelow } from "./fsutil.mjs";

export const VERSION = "2026.12.2";

export function homeDir(env = process.env) {
  const h = env.HOME && path.isAbsolute(env.HOME) ? env.HOME : os.homedir();
  if (!h || h === "/") throw new Error("refusing an empty or root HOME");
  return h;
}
export const machineDir = (env = process.env) => path.join(homeDir(env), "dev", "machine");
export const stateDir = (env = process.env) => path.join(machineDir(env), "state", "clean-development");
export const logPath = (env = process.env) => path.join(stateDir(env), "hook.log");
export const runtimeRoot = (env = process.env) => path.join(machineDir(env), "runtime", "clean-development");
// Version-less hook entry written by install.sh. Hook command text (and so Codex trust hashes) survives upgrades;
// the shim names the active immutable release. Release directories are the X.Y.Z siblings of active/.
export const hookShimPath = (env = process.env) => path.join(runtimeRoot(env), "active", "bin", "cd-hook");
export const RELEASE_DIR = /^\d+\.\d+\.\d+$/;
export const confPath = (env = process.env) => path.join(machineDir(env), "storage.conf");

// Accepted so that one storage.conf stays valid for older releases, which read these keys; nothing here uses the values.
// The first list once limited or pruned something: a set key gets a warning, because its file still promises that.
const RETIRED_LIMITS = ["DEPS_CAP_GB", "DEPS_MIN_IDLE_HOURS", "EXTERNAL_BUILD_DAYS", "EXTERNAL_PRUNE_EVERY_DAYS", "INTERNAL_BUILD_IDLE_HOURS", "SESSION_STALE_HOURS"];
// BIG_DOWNLOAD_GB is advice that the agent skill reads from the file.
const UNREAD_NUMBERS = ["BIG_DOWNLOAD_GB", "INTERNAL_MIN_FREE_GB"];
const UNREAD = ["STORAGE_CONF_VERSION", "SD_VOLUME", "DEV_TOP_ALLOW", "HOME_DOT_ALLOW", "HOME_DOTFILE_ALLOW"];

// Layout keys that may repeat: every occurrence adds one entry (in file order); they cannot be referenced as $KEY.
export const REPEATABLE = ["DEV_LAYOUT", "DEV_EXTERNAL_LAYOUT", "DEV_RULE"];
const LAYOUT_LISTS = ["DEV_IGNORE", "DEV_EXTERNAL_IGNORE", "DEV_REPO_DIRS", "DEV_SIZE_DIRS"];
// managed: live state or work that only `clean-development cleanup` may clear. Only keep is a cleanup boundary.
export const LAYOUT_CLASSES = ["keep", "managed", "rebuild", "scratch"];
// A layout entry may name the variable env.zsh exports for its folder; storage and routing names are reserved.
const LAYOUT_VARIABLE = /^DEV_[A-Z][A-Z0-9_]*$/;
const RESERVED_VARIABLE = /^(?:DEV_ENV_.*|DEV_STORAGE_.*|DEV_CACHE_.*|DEV_EXTERNAL|DEV_EXTERNAL_.*|DEV_LAYOUT.*|DEV_IGNORE.*|DEV_RULE.*|DEV_REPO_DIRS|DEV_SIZE_DIRS|DEV_TOP_.*|DEV_DOT_.*)$/;
const LAYOUT_NAME = /^[A-Za-z0-9._-]+$/;

// One entry: "<folder> <class> [DEV_VARIABLE] <purpose>", fields separated by single spaces (env.zsh splits the same way).
export function parseLayoutEntry(raw) {
  const fields = raw.split(" ");
  const [name, cls] = fields;
  let rest = fields.slice(2), variable = null;
  const errors = [];
  if (rest[0]?.startsWith("DEV_")) {
    if (LAYOUT_VARIABLE.test(rest[0])) variable = rest[0];
    else errors.push(`layout variable ${JSON.stringify(rest[0])} of ${name} is invalid; use DEV_, a capital, then capitals, digits and underscores`);
    rest = rest.slice(1);
  }
  const entry = { name: name || "", class: cls || "", variable, purpose: rest.join(" ") };
  if (!LAYOUT_NAME.test(entry.name) || entry.name === "." || entry.name === "..") errors.push(`layout folder name ${JSON.stringify(entry.name)} is invalid`);
  if (!LAYOUT_CLASSES.includes(entry.class)) errors.push(`layout class of ${entry.name} must be ${LAYOUT_CLASSES.join(", ")}`);
  if (variable && RESERVED_VARIABLE.test(variable)) errors.push(`layout variable ${variable} is reserved`);
  if (errors.length) entry.variable = null; // the shell reader exports nothing for an invalid entry
  return { entry, errors };
}

// White space is this ASCII set and no more: what else counts as space differs between JavaScript and a shell's locale.
const SPACE = /[ \t\r\v\f]+/;
const trim = (line) => line.replace(/^[ \t\r\v\f]+|[ \t\r\v\f]+$/g, "");
const words = (value = "") => value.split(SPACE).filter(Boolean);

// Parses the restricted KEY=value syntax documented at the top of storage.conf. Outside layout keys, $NAME and ${NAME}
// name HOME or an earlier key, a $ before any other character is literal, and a ${ that does not form ${NAME} is an
// error (env.zsh applies the same rule). Layout values are literal text, and a problem on a layout line is a layout
// error: it never invalidates routing.
const LAYOUT_KEYS = new Set([...REPEATABLE, ...LAYOUT_LISTS]);
export function parseConf(text, env = process.env) {
  const values = {};
  const errors = [];
  const layoutErrors = [];
  const home = homeDir(env);
  const expand = (raw, lineNo) => {
    let out = "", i = 0;
    for (;;) {
      const j = raw.indexOf("$", i);
      if (j < 0) return out + raw.slice(i);
      out += raw.slice(i, j);
      const rest = raw.slice(j + 1);
      let name, used;
      if (rest.startsWith("{")) {
        const close = rest.indexOf("}");
        name = close < 0 ? "" : rest.slice(1, close);
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) { errors.push(`line ${lineNo}: invalid \${...} reference`); return null; }
        used = close + 1;
      } else if (/^[A-Za-z_]/.test(rest)) {
        name = rest.match(/^[A-Za-z_][A-Za-z0-9_]*/)[0]; used = name.length;
      } else { out += "$"; i = j + 1; continue; }
      if (name === "HOME") out += home;
      else if (Object.hasOwn(values, name) && !REPEATABLE.includes(name)) out += values[name];
      else errors.push(`line ${lineNo}: unknown variable ${name}`);
      i = j + 1 + used;
    }
  };
  // The shell reader cannot skip the mark, so the file is invalid here too instead of being read in two ways.
  if (text.startsWith("\uFEFF")) { errors.push("the file starts with a byte order mark; save it as UTF-8 without one"); text = text.slice(1); }
  text.split("\n").forEach((line, i) => {
    const lineNo = i + 1;
    const t = trim(line);
    if (!t || t.startsWith("#")) return;
    const m = t.match(/^([A-Z][A-Z0-9_]*)=([^]*)$/);
    if (!m) { errors.push(`line ${lineNo}: not KEY=value`); return; }
    let [, key, raw] = m;
    const layout = LAYOUT_KEYS.has(key);
    const fail = (message) => (layout ? layoutErrors : errors).push(`line ${lineNo}: ${message}`);
    if (/[`]|\$\(/.test(raw)) { fail("command substitution is not allowed"); return; }
    let value;
    if (raw.startsWith("'")) {
      if (!raw.endsWith("'") || raw.length < 2) { fail("unterminated quote"); return; }
      value = raw.slice(1, -1);
    } else if (raw.startsWith('"')) {
      if (!raw.endsWith('"') || raw.length < 2) { fail("unterminated quote"); return; }
      value = layout ? raw.slice(1, -1) : expand(raw.slice(1, -1), lineNo);
    } else {
      if (SPACE.test(raw)) { fail("unquoted value contains spaces"); return; }
      value = layout ? raw : expand(raw, lineNo);
    }
    if (value === null) return;
    if (LAYOUT_LISTS.includes(key) && Object.hasOwn(values, key)) fail(`${key} is set twice, which cancels the first line; put all entries on one line`);
    if (REPEATABLE.includes(key)) values[key] = [...(values[key] ?? []), value];
    else values[key] = value;
  });
  return { values, errors, layoutErrors };
}

const plainAbsolute = (p) => path.isAbsolute(p) && !p.includes("\0") && !p.split(path.sep).some((s) => s === ".." || s === ".");

export function loadConf(env = process.env, { text: suppliedText } = {}) {
  const home = homeDir(env);
  const file = confPath(env);
  let text = "";
  const errors = [];
  const warnings = [];
  try { text = suppliedText ?? fs.readFileSync(file, "utf8"); } catch (e) {
    if (e.code === "ENOENT") warnings.push(`${file} is missing, so the defaults apply`); else errors.push(`${file} cannot be read (${e.code || e.message})`);
  }
  const parsed = parseConf(text, env);
  errors.push(...parsed.errors);
  const v = parsed.values;
  const policyMissing = !errors.length && !parsed.layoutErrors.length && !Object.keys(v).length;
  if (policyMissing && !warnings.length) warnings.push(`${file} has no settings, so the defaults apply`);
  const keys = new Set(["EXTERNAL_VOLUME", "EXTERNAL_VOLUME_ID", "EXTERNAL_ROOT", "EXTERNAL_CACHE", "INTERNAL_ROOT", "LAB_ROOT", "MODELS_ROOT", "DEV_EXTERNAL", "DEV_DOT_ALLOW",
    ...REPEATABLE, ...LAYOUT_LISTS, ...RETIRED_LIMITS, ...UNREAD_NUMBERS, ...UNREAD]);
  for (const key of Object.keys(v)) if (!keys.has(key)) errors.push(`unknown policy key ${key}`);
  const externalVolume = v.EXTERNAL_VOLUME ?? "External";
  const externalRoot = v.EXTERNAL_ROOT ?? `/Volumes/${externalVolume}/dev`;
  const conf = {
    policyMissing,
    externalVolume,
    externalVolumeId: v.EXTERNAL_VOLUME_ID ?? "",
    externalRoot,
    externalCache: v.EXTERNAL_CACHE ?? path.join(externalRoot, "cache"),
    internalRoot: v.INTERNAL_ROOT ?? path.join(home, "dev", "machine", "cache"),
    labRoot: v.LAB_ROOT ?? `/Volumes/${externalVolume}/dev/lab`,
    modelsRoot: v.MODELS_ROOT ?? `/Volumes/${externalVolume}/models`,
    devExternal: v.DEV_EXTERNAL,
    devExternalSet: v.DEV_EXTERNAL !== undefined,
    devLayout: v.DEV_LAYOUT ?? [],
    devExternalLayout: v.DEV_EXTERNAL_LAYOUT ?? [],
    devRule: v.DEV_RULE ?? [],
    // One trailing slash is how people write a folder; names are compared without it.
    devIgnore: words(v.DEV_IGNORE).map((name) => name.replace(/\/$/, "")),
    devExternalIgnore: words(v.DEV_EXTERNAL_IGNORE).map((name) => name.replace(/\/$/, "")),
    devRepoDirs: words(v.DEV_REPO_DIRS),
    devSizeDirs: words(v.DEV_SIZE_DIRS),
    DEV_DOT_ALLOW: new Set(words(v.DEV_DOT_ALLOW ?? ".DS_Store")),
    layoutErrors: [...parsed.layoutErrors],
    errors,
    warnings
  };
  const plainDecimal = (raw) => { const n = Number(raw); return Number.isFinite(n) && n >= 0 && /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw); };
  for (const k of [...RETIRED_LIMITS, ...UNREAD_NUMBERS]) if (v[k] !== undefined && !plainDecimal(v[k])) errors.push(`${k} must be a non-negative plain decimal`);
  for (const k of RETIRED_LIMITS) if (v[k] !== undefined) warnings.push(`${k} is set in storage.conf but no longer limits or prunes anything`);
  if (v.EXTERNAL_VOLUME_ID !== undefined && !/^[A-Za-z0-9-]{8,64}$/.test(v.EXTERNAL_VOLUME_ID)) errors.push("EXTERNAL_VOLUME_ID must be 8 to 64 letters, digits and hyphens");
  for (const [k, field] of [["EXTERNAL_ROOT", "externalRoot"], ["EXTERNAL_CACHE", "externalCache"], ["INTERNAL_ROOT", "internalRoot"], ["LAB_ROOT", "labRoot"], ["MODELS_ROOT", "modelsRoot"]]) {
    if (!plainAbsolute(conf[field])) errors.push(`${k} must be absolute without . or .. components`);
    else conf[field] = path.resolve(conf[field]);
  }
  const marker = `/Volumes/${externalVolume}`;
  const idx = conf.externalRoot.indexOf(marker);
  const okRoot = idx >= 0 && (conf.externalRoot.length === idx + marker.length || conf.externalRoot[idx + marker.length] === "/");
  conf.mountPoint = okRoot ? conf.externalRoot.slice(0, idx + marker.length) : null;
  if (!okRoot) errors.push(`EXTERNAL_ROOT must be below /Volumes/${externalVolume}`);
  // DEV_EXTERNAL: the external dev root, by default the volume's dev folder; at or below the mount point.
  if (conf.devExternal === undefined) conf.devExternal = path.join(conf.mountPoint ?? `/Volumes/${externalVolume}`, "dev");
  else if (!plainAbsolute(conf.devExternal)) errors.push("DEV_EXTERNAL must be absolute without . or .. components");
  else {
    conf.devExternal = path.resolve(conf.devExternal);
    if (conf.mountPoint && !inside(conf.mountPoint, conf.devExternal)) errors.push(`DEV_EXTERNAL must be below /Volumes/${externalVolume}`);
  }
  const variables = new Set();
  for (const [field, root] of [["devLayout", "mac"], ["devExternalLayout", "external"]]) {
    const seen = new Set();
    conf[field] = conf[field].map((raw) => {
      const { entry, errors: entryErrors } = parseLayoutEntry(raw);
      if (seen.has(entry.name)) entryErrors.push(`layout folder ${entry.name} is declared twice for the ${root} root`);
      seen.add(entry.name);
      // Both shells export in file order, so the later folder would silently take the variable over.
      if (entry.variable && variables.has(entry.variable)) entryErrors.push(`layout variable ${entry.variable} is named by two entries`);
      variables.add(entry.variable);
      conf.layoutErrors.push(...entryErrors);
      return entry;
    });
  }
  for (const [key, names] of [["DEV_IGNORE", conf.devIgnore], ["DEV_EXTERNAL_IGNORE", conf.devExternalIgnore]]) {
    for (const name of names) if (!name || name.includes("/")) conf.layoutErrors.push(`${key} entry ${JSON.stringify(name || "/")} never matches; give one name without a slash`);
  }
  const plainName = (name) => LAYOUT_NAME.test(name) && name !== "." && name !== "..";
  for (const name of conf.devRepoDirs) if (!plainName(name)) conf.layoutErrors.push(`DEV_REPO_DIRS entry ${JSON.stringify(name)} must be one folder name without *`);
  for (const entry of conf.devSizeDirs) {
    if (!entry.split("/").every((name) => name === "*" || plainName(name))) conf.layoutErrors.push(`DEV_SIZE_DIRS entry ${JSON.stringify(entry)} must be folder names, or * for one level, joined by /`);
  }
  if (!externalVolume || externalVolume.includes("/") || externalVolume === "." || externalVolume === "..") errors.push("EXTERNAL_VOLUME must be one volume name");
  // A path that is not absolute has its error already and cannot be compared.
  const roots = [["INTERNAL_ROOT", conf.internalRoot], ["EXTERNAL_CACHE", conf.externalCache]].filter(([, p]) => plainAbsolute(p));
  if (plainAbsolute(conf.externalRoot) && plainAbsolute(conf.externalCache) && !strictlyBelow(conf.externalRoot, conf.externalCache)) errors.push("EXTERNAL_CACHE must be below EXTERNAL_ROOT");
  if (roots.length === 2 && (inside(roots[0][1], roots[1][1]) || inside(roots[1][1], roots[0][1]))) errors.push("INTERNAL_ROOT and EXTERNAL_CACHE must not overlap");
  const machine = path.join(home, "dev", "machine");
  const closed = [path.join(home, "dev", "source"), path.join(machine, "state"), path.join(machine, "toolchains"), conf.labRoot, conf.modelsRoot].filter(plainAbsolute);
  for (const [key, anchor] of roots) {
    // A cache is disposable, so it must not be, hold or lie in machine state, toolchains, source, HOME or lab and model data.
    const held = [path.resolve(home), machine, ...closed].find((p) => inside(anchor, p)), holder = closed.find((p) => strictlyBelow(p, anchor));
    if (held) errors.push(anchor === held ? `${key} is the protected folder ${held}` : `${key} contains the protected folder ${held}`);
    if (holder) errors.push(`${key} is inside the protected folder ${holder}`);
  }
  conf.valid = errors.length === 0;
  // Startup is fail-open using a known routing default; invalid policy never authorises cleanup.
  if (!conf.valid) {
    conf.internalRoot = path.join(home, "dev", "machine", "cache");
    if (!path.isAbsolute(conf.devExternal ?? "")) conf.devExternal = `/Volumes/${externalVolume}/dev`;
  }
  return conf;
}

// One rule everywhere: a name in DEV_IGNORE or DEV_EXTERNAL_IGNORE is ignored at every level of both roots, the work
// roots and the cache roots (layout check and clean-up alike). The usual macOS volume treats another letter case or
// Unicode form as the same name, so both are matched, on every volume: ignoring too much is the safe mistake here. `*`
// also matches line breaks. Returns the first pattern that matches, or null.
export function ignoreMatcher(conf) {
  const patterns = [...conf.devIgnore, ...conf.devExternalIgnore].map((pattern) => [pattern,
    new RegExp(`^${pattern.normalize("NFC").split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "isu")]);
  return (name) => { const composed = name.normalize("NFC"); return patterns.find(([, re]) => re.test(composed))?.[0] ?? null; };
}
