// clean-development 0.8.0: external volume detection (by name + mount + writable probe) and cache-root layout.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { lstatOrNull, safeDirectory, sleepMs, strictlyBelow } from "./fsutil.mjs";
import { homeDir, loadConf } from "./conf.mjs";

// One real write: exclusive create, write, fsync, close, unlink. access(2) and `test -w` miss macOS removable-volume
// denials and read-only remounts; a single transient failure previously pinned whole sessions internal for days.
export function writeProbe(dir) {
  const f = path.join(dir, `probe-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}.tmp`);
  let fd;
  try {
    fd = fs.openSync(f, "wx", 0o600);
    fs.writeSync(fd, "clean-development write probe\n");
    fs.fsyncSync(fd);
    return null;
  } catch (e) { return e.code || e.message; } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } try { fs.unlinkSync(f); } catch { /* ignore */ } }
  }
}
export const PROBE_RETRY_MS = 5000;
const probeRetryMs = (env) => env.DEV_STORAGE_VOLUME_TEST && /^\d+$/.test(env.CLEAN_DEV_PROBE_RETRY_MS || "") ? Number(env.CLEAN_DEV_PROBE_RETRY_MS) : PROBE_RETRY_MS;

// Strict check used by hooks: the mount point named /Volumes/<EXTERNAL_VOLUME> is a different device from its parent
// (a real mount, not a stale empty folder), and EXTERNAL_CACHE accepts a real file write (catches read-only mounts
// and macOS privacy denials that access(2) does not report).
// Test only: DEV_STORAGE_VOLUME_TEST=absent forces "absent"; =mounted (alias: present) skips the device comparison
// (same-device fixtures); the directory and write probes still apply.
export function detect(conf, env = process.env, { probe = true, create = true } = {}) {
  const out = { mode: "internal", root: conf.internalRoot, mounted: false, writable: false, reason: "" };
  if (!conf.valid) { out.reason = "storage.conf invalid"; return out; }
  if (env.DEV_STORAGE_VOLUME_TEST === "absent") { out.reason = "test: volume treated as absent"; return out; }
  const mp = conf.mountPoint;
  let mpStat;
  try { mpStat = fs.statSync(mp); } catch { out.reason = `${mp} not mounted`; return out; }
  if (env.DEV_STORAGE_VOLUME_TEST !== "mounted" && env.DEV_STORAGE_VOLUME_TEST !== "present") {
    try {
      const parent = fs.statSync(path.dirname(mp));
      if (parent.dev === mpStat.dev) { out.reason = `${mp} exists but is not a mount point`; return out; }
    } catch { out.reason = `${path.dirname(mp)} unreadable`; return out; }
  }
  out.mounted = true;
  if (!safeDirectory(mp, conf.externalCache)) { out.reason = "external cache has an unsafe redirected layout"; return out; }
  try {
    if (create) fs.mkdirSync(conf.externalCache, { recursive: true });
    if (!fs.statSync(conf.externalCache).isDirectory()) throw new Error("not a directory");
  } catch (e) { out.reason = `${conf.externalCache} unusable (${e.code || e.message})`; return out; }
  if (probe) {
    // Two tries, PROBE_RETRY_MS apart (tests may shorten it under DEV_STORAGE_VOLUME_TEST).
    let error = writeProbe(conf.externalCache);
    out.attempts = 1;
    if (error) { sleepMs(probeRetryMs(env)); error = writeProbe(conf.externalCache); out.attempts = 2; }
    if (error) { out.reason = `${conf.externalCache} not writable (${error}; ${out.attempts} write probes ${probeRetryMs(env) / 1000} s apart)`; return out; }
  } else {
    try { fs.accessSync(conf.externalCache, fs.constants.W_OK | fs.constants.X_OK); } catch (e) {
      out.reason = `${conf.externalCache} not writable (${e.code})`; return out;
    }
  }
  out.writable = true;
  out.mode = "external";
  out.root = conf.externalCache;
  out.reason = `${conf.externalVolume} mounted and writable`;
  return out;
}

// Same rule as env.zsh __cd_plain: p is anchor or below it, and anchor and every component below it are directories
// that are not symlinks.
export function plainPath(anchor, p) {
  const dir = (q) => { const st = lstatOrNull(q); return !!st && st.isDirectory(); };
  if (!path.isAbsolute(anchor) || !path.isAbsolute(p) || !dir(anchor)) return false;
  if (p === anchor) return true;
  if (!strictlyBelow(anchor, p)) return false;
  let current = anchor;
  for (const part of path.relative(anchor, p).split(path.sep)) { current = path.join(current, part); if (!dir(current)) return false; }
  return true;
}
const usableDirectory = (anchor, p) => {
  if (!plainPath(anchor, p)) return false;
  try { fs.accessSync(p, fs.constants.W_OK | fs.constants.X_OK); return true; } catch { return false; }
};
// parent/leaf when parent qualifies and leaf is missing (env.zsh creates it) or qualifies itself.
function workCandidate(anchor, parent, leaf) {
  if (!usableDirectory(anchor, parent)) return null;
  const p = path.join(parent, leaf);
  return !lstatOrNull(p) || usableDirectory(anchor, p) ? p : null;
}
// Work root for worktrees, jobs and bundles (env.zsh exports it as CLEAN_DEV_WORK), derived from the current policy and
// mode, never from an inherited CLEAN_DEV_WORK. With DEV_EXTERNAL set (1.1.0): DEV_EXTERNAL/work when the cache root is
// external, otherwise ~/dev/work; null when neither qualifies. Without it (1.0 rule): the parent of LAB_ROOT strictly
// below the mounted volume, then EXTERNAL_ROOT, otherwise ~/dev/machine; null when none qualifies. Candidates are
// writable real directories with no symlinked component below the mount point (or HOME).
export function workRoot(conf, mode, env = process.env) {
  const home = homeDir(env);
  const external = mode === "external" && conf.mountPoint ? conf.mountPoint : null;
  if (conf.devExternalSet && conf.valid) {
    return (external && workCandidate(external, conf.devExternal, "work")) || workCandidate(home, path.join(home, "dev"), "work");
  }
  if (external) {
    const lab = path.dirname(conf.labRoot);
    if (strictlyBelow(external, lab) && usableDirectory(external, lab)) return lab;
    if (usableDirectory(external, conf.externalRoot)) return conf.externalRoot;
  }
  const machine = path.join(home, "dev", "machine");
  return usableDirectory(home, machine) ? machine : null;
}

// The policy and what it selects right now, without a write.
export function context(env = process.env) {
  const conf = loadConf(env);
  const detected = detect(conf, env, { probe: false, create: false });
  return { conf, home: homeDir(env), mode: detected.mode, root: detected.root, mounted: detected.mounted,
    reason: detected.reason, work: workRoot(conf, detected.mode, env) };
}

export function layout(root) {
  return {
    root,
    deps: path.join(root, "deps"),
    builds: path.join(root, "builds"),
    scratch: path.join(root, "scratch"),
    trash: path.join(root, "trash"),
    derivedData: path.join(root, "builds", "DerivedData")
  };
}

export function ensureLayout(root) {
  const l = layout(root);
  for (const d of [l.deps, l.builds, l.scratch, l.trash]) {
    if (!safeDirectory(root, d, { missingAnchor: true })) throw new Error(`unsafe cache layout: ${d}`);
  }
  for (const d of [l.deps, l.builds, l.scratch, l.trash]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  return l;
}

export function freeBytes(p) {
  try { const s = fs.statfsSync(p); return Number(s.bavail) * Number(s.bsize); } catch { return null; }
}
