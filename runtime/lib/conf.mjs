// clean-development 2026.12.1: storage.conf reader and machine paths. No dependencies.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { strictlyBelow } from "./fsutil.mjs";

export const VERSION = "2026.12.1";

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
const shq = (s) => `'${s.replaceAll("'", "'\\''")}'`;
export function hookShimText(env = process.env, version = VERSION) {
  if (!RELEASE_DIR.test(version)) throw new Error("invalid release version");
  return `#!/bin/sh\n# clean-development hook shim: lifecycle hooks must never fail the host when Node is unavailable.\n`
    + `rt=${shq(path.join(runtimeRoot(env), version))}\n[ -x "$rt/bin/cd-hook" ] || exit 0\n`
    + `cli=${shq(path.join(machineDir(env), "bin", "clean-development"))}\n[ -x "$cli" ] || exit 0\n"$cli" hook "$@" || :\nexit 0\n`;
}
export const confPath = (env = process.env) => path.join(machineDir(env), "storage.conf");

const NUMERIC = {
  EXTERNAL_BUILD_DAYS: 14, EXTERNAL_PRUNE_EVERY_DAYS: 7,
  INTERNAL_BUILD_IDLE_HOURS: 24, SESSION_STALE_HOURS: 24, BIG_DOWNLOAD_GB: 5, INTERNAL_MIN_FREE_GB: 40
};
// Retired with the dependency cap: still accepted and validated as NUMERIC values are, so one storage.conf
// stays valid for the rollback and installed releases that read them, but ignored: no default and no conf field.
const RETIRED_NUMERIC = ["DEPS_CAP_GB", "DEPS_MIN_IDLE_HOURS"];
const LISTS = {
  DEV_TOP_ALLOW: "machine source",
  HOME_DOT_ALLOW: ".agents .aws .cache .claude .codex .config .cups .gnupg .local .opencode .ssh .thumbnails .Trash .warp .zsh_sessions",
  HOME_DOTFILE_ALLOW: ".CFUserTextEncoding .DS_Store .claude.json .claude.json.backup .gitconfig .zcompdump .zprofile .zsh_history .zshenv .zshrc",
  DEV_DOT_ALLOW: ".DS_Store"
};

// Layout keys that may repeat: every occurrence adds one entry (in file order); they cannot be referenced as $KEY.
export const REPEATABLE = ["DEV_LAYOUT", "DEV_EXTERNAL_LAYOUT", "DEV_RULE"];
const LAYOUT_LISTS = ["DEV_IGNORE", "DEV_EXTERNAL_IGNORE", "DEV_REPO_DIRS", "DEV_SIZE_DIRS"];
export const LAYOUT_CLASSES = ["keep", "rebuild", "scratch"];
// A layout entry may name the variable env.zsh exports for its folder; storage and routing names are reserved.
const LAYOUT_VARIABLE = /^DEV_[A-Z][A-Z0-9_]*$/;
const RESERVED_VARIABLE = /^(?:DEV_ENV_.*|DEV_STORAGE_.*|DEV_CACHE_.*|DEV_EXTERNAL|DEV_EXTERNAL_.*|DEV_LAYOUT.*|DEV_IGNORE.*|DEV_RULE.*|DEV_REPO_DIRS|DEV_SIZE_DIRS|DEV_TOP_.*|DEV_DOT_.*)$/;
const LAYOUT_NAME = /^[A-Za-z0-9._-]+$/;

// One entry: "<folder> <class> [DEV_VARIABLE] <purpose>", fields separated by single spaces (env.zsh splits the same way).
export function parseLayoutEntry(raw) {
  const fields = raw.split(" ");
  const [name, cls] = fields;
  let rest = fields.slice(2), variable = null;
  if (rest.length && LAYOUT_VARIABLE.test(rest[0])) { variable = rest[0]; rest = rest.slice(1); }
  const entry = { name: name || "", class: cls || "", variable, purpose: rest.join(" ") };
  const errors = [];
  if (!LAYOUT_NAME.test(entry.name) || entry.name === "." || entry.name === "..") errors.push(`layout folder name ${JSON.stringify(entry.name)} is invalid`);
  if (!LAYOUT_CLASSES.includes(entry.class)) errors.push(`layout class of ${entry.name} must be ${LAYOUT_CLASSES.join(", ")}`);
  if (variable && RESERVED_VARIABLE.test(variable)) errors.push(`layout variable ${variable} is reserved`);
  if (errors.length) entry.variable = null; // the shell reader exports nothing for an invalid entry
  return { entry, errors };
}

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
  text.split(/\r?\n/).forEach((line, i) => {
    const lineNo = i + 1;
    const t = line.trim();
    if (!t || t.startsWith("#")) return;
    const m = t.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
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
      if (/\s/.test(raw)) { fail("unquoted value contains spaces"); return; }
      value = layout ? raw : expand(raw, lineNo);
    }
    if (value === null) return;
    if (REPEATABLE.includes(key)) values[key] = [...(values[key] ?? []), value];
    else values[key] = value;
  });
  return { values, errors, layoutErrors };
}

export function loadConf(env = process.env, { text: suppliedText } = {}) {
  const home = homeDir(env);
  const file = confPath(env);
  let text = "";
  const errors = [];
  const warnings = [];
  try { text = suppliedText ?? fs.readFileSync(file, "utf8"); } catch (e) {
    if (e.code === "ENOENT") warnings.push(`${file} missing; defaults apply`); else errors.push(`${file}: ${e.code || e.message}`);
  }
  const parsed = parseConf(text, env);
  errors.push(...parsed.errors);
  const v = parsed.values;
  const keys = new Set(["STORAGE_CONF_VERSION", "EXTERNAL_VOLUME", "EXTERNAL_ROOT", "EXTERNAL_CACHE", "INTERNAL_ROOT", "LAB_ROOT", "MODELS_ROOT", "SD_VOLUME", "DEV_EXTERNAL", ...REPEATABLE, ...LAYOUT_LISTS, ...Object.keys(NUMERIC), ...RETIRED_NUMERIC, ...Object.keys(LISTS)]);
  for (const key of Object.keys(v)) if (!keys.has(key)) errors.push(`unknown policy key ${key}`);
  const externalVolume = v.EXTERNAL_VOLUME ?? "External";
  const externalRoot = v.EXTERNAL_ROOT ?? `/Volumes/${externalVolume}/dev`;
  const conf = {
    file,
    version: VERSION,
    externalVolume,
    externalRoot,
    externalCache: v.EXTERNAL_CACHE ?? path.join(externalRoot, "cache"),
    internalRoot: v.INTERNAL_ROOT ?? path.join(home, "dev", "machine", "cache"),
    labRoot: v.LAB_ROOT ?? `/Volumes/${externalVolume}/dev/lab`,
    modelsRoot: v.MODELS_ROOT ?? `/Volumes/${externalVolume}/models`,
    sdVolume: v.SD_VOLUME || "",
    devExternal: v.DEV_EXTERNAL,
    devExternalSet: v.DEV_EXTERNAL !== undefined,
    devLayout: v.DEV_LAYOUT ?? [],
    devExternalLayout: v.DEV_EXTERNAL_LAYOUT ?? [],
    devRule: v.DEV_RULE ?? [],
    devIgnore: (v.DEV_IGNORE ?? "").split(/\s+/).filter(Boolean),
    devExternalIgnore: (v.DEV_EXTERNAL_IGNORE ?? "").split(/\s+/).filter(Boolean),
    devRepoDirs: (v.DEV_REPO_DIRS ?? "").split(/\s+/).filter(Boolean),
    devSizeDirs: (v.DEV_SIZE_DIRS ?? "").split(/\s+/).filter(Boolean),
    layoutErrors: [...parsed.layoutErrors],
    errors,
    warnings
  };
  const plainDecimal = (raw) => { const n = Number(raw); return Number.isFinite(n) && n >= 0 && /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw); };
  for (const [k, def] of Object.entries(NUMERIC)) {
    if (v[k] !== undefined && !plainDecimal(v[k])) { errors.push(`${k} must be a non-negative plain decimal`); conf[k] = def; } else conf[k] = v[k] === undefined ? def : Number(v[k]);
  }
  for (const k of RETIRED_NUMERIC) if (v[k] !== undefined && !plainDecimal(v[k])) errors.push(`${k} must be a non-negative plain decimal`);
  for (const [k, def] of Object.entries(LISTS)) conf[k] = new Set((v[k] ?? def).split(/\s+/).filter(Boolean));
  for (const k of ["externalRoot", "externalCache", "internalRoot", "labRoot", "modelsRoot"]) {
    if (!path.isAbsolute(conf[k]) || conf[k].includes("\0") || conf[k].split(path.sep).some((s) => s === ".." || s === ".")) errors.push(`${k} must be absolute without . or .. components`);
    else conf[k] = path.resolve(conf[k]);
  }
  const marker = `/Volumes/${externalVolume}`;
  const idx = conf.externalRoot.indexOf(marker);
  const okRoot = idx >= 0 && (conf.externalRoot.length === idx + marker.length || conf.externalRoot[idx + marker.length] === "/");
  conf.mountPoint = okRoot ? conf.externalRoot.slice(0, idx + marker.length) : null;
  if (!okRoot) errors.push(`EXTERNAL_ROOT must be below /Volumes/${externalVolume}`);
  // DEV_EXTERNAL: the external dev root, by default the volume's dev folder; at or below the mount point.
  if (conf.devExternal === undefined) conf.devExternal = path.join(conf.mountPoint ?? `/Volumes/${externalVolume}`, "dev");
  else if (!path.isAbsolute(conf.devExternal) || conf.devExternal.includes("\0") || conf.devExternal.split(path.sep).some((s) => s === ".." || s === ".")) {
    errors.push("devExternal must be absolute without . or .. components");
  } else {
    conf.devExternal = path.resolve(conf.devExternal);
    if (conf.mountPoint && conf.devExternal !== conf.mountPoint && !strictlyBelow(conf.mountPoint, conf.devExternal)) errors.push(`DEV_EXTERNAL must be below /Volumes/${externalVolume}`);
  }
  for (const [field, root] of [["devLayout", "mac"], ["devExternalLayout", "external"]]) {
    const seen = new Set();
    conf[field] = conf[field].map((raw) => {
      const { entry, errors: entryErrors } = parseLayoutEntry(raw);
      if (seen.has(entry.name)) entryErrors.push(`layout folder ${entry.name} is declared twice for the ${root} root`);
      seen.add(entry.name);
      conf.layoutErrors.push(...entryErrors);
      return entry;
    });
  }
  for (const name of [...conf.devRepoDirs, ...conf.devSizeDirs.flatMap((p) => p.split("/"))]) {
    if (!(name === "*" || (LAYOUT_NAME.test(name) && name !== "." && name !== ".."))) conf.layoutErrors.push(`layout path component ${JSON.stringify(name)} is invalid`);
  }
  if (!externalVolume || externalVolume.includes("/") || externalVolume === "." || externalVolume === "..") errors.push("EXTERNAL_VOLUME must be one volume name");
  if (!strictlyBelow(path.resolve(conf.externalRoot), path.resolve(conf.externalCache))) errors.push("EXTERNAL_CACHE must be below EXTERNAL_ROOT");
  const anchors = [conf.internalRoot, conf.externalCache].map((p) => path.resolve(p));
  if (anchors[0] === anchors[1] || strictlyBelow(anchors[0], anchors[1]) || strictlyBelow(anchors[1], anchors[0])) errors.push("cache anchors must not overlap");
  for (const anchor of anchors) {
    // Caches may not contain machine state/toolchains, source, HOME or protected model/lab data.
    for (const protectedPath of [home, path.join(home, "dev", "machine"), path.join(home, "dev", "source"), conf.labRoot, conf.modelsRoot]) {
      const p = path.resolve(protectedPath);
      if (anchor === p || strictlyBelow(anchor, p)) errors.push(`cache root contains protected path ${p}`);
    }
    for (const p of [path.join(home, "dev", "source"), path.join(home, "dev", "machine", "state"), path.join(home, "dev", "machine", "toolchains"), conf.labRoot, conf.modelsRoot].map((p) => path.resolve(p))) {
      if (strictlyBelow(p, anchor)) errors.push(`cache root is inside protected path ${p}`);
    }
    if (anchor === path.parse(anchor).root) errors.push("cache root must not be a filesystem root");
  }
  conf.valid = errors.length === 0;
  // Startup is fail-open using a known routing default; invalid policy never authorises cleanup.
  if (!conf.valid) {
    conf.internalRoot = path.join(home, "dev", "machine", "cache");
    if (!path.isAbsolute(conf.devExternal ?? "")) conf.devExternal = `/Volumes/${externalVolume}/dev`;
  }
  return conf;
}
