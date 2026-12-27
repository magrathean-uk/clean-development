// Which drive the caches use right now, the work folders that go with it, and the folders of a cache root.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { inside, lstatOrNull, readFileStart, safeDirectory, sleepMs, strictlyBelow } from "./fsutil.mjs";
import { homeDir, ignoreMatcher, loadConf } from "./conf.mjs";

// Both lie directly in EXTERNAL_CACHE. The first holds the policy's EXTERNAL_VOLUME_ID in its first line; env.zsh opens the
// second for writing, and this file only opens one that is there.
export const VOLUME_ID_FILE = ".clean-development-volume";
export const PROBE_FILE = ".clean-development-probe";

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

// Null when the probe file is missing or opens for writing, otherwise the reason. Opening writes nothing, but it meets the
// privacy denials and read-only mounts that access(2) does not report. A folder or link in its place counts as a failure.
function probeFileError(dir) {
  const file = path.join(dir, PROBE_FILE), st = lstatOrNull(file);
  if (!st) return null;
  if (!st.isFile()) return `${PROBE_FILE} is not a regular file`;
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); return null; }
  catch (e) { return e.code === "ENOENT" ? null : e.code || e.message; }
  finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* nothing was written */ } }
}

// Selects the external cache or, with a reason, the internal root. The mount point /Volumes/<EXTERNAL_VOLUME> must lie on
// another device than its parent (a real mount, not a stale empty folder), and EXTERNAL_CACHE on the mount point's
// device, without links on the way. With EXTERNAL_VOLUME_ID set, the cache must also hold the file with that value.
// probe: write a real file, which only the installer does. Every other caller passes false and so changes nothing on the
// drive: it asks access(2) and opens an existing probe file. create: make a missing cache folder first.
// Tests only: DEV_STORAGE_VOLUME_TEST=absent treats the drive as absent; =mounted (alias: present) skips the device
// comparisons, because a fixture is no mount. Every other value means the normal check.
export function detect(conf, env = process.env, { probe = true, create = true } = {}) {
  const out = { mode: "internal", root: conf.internalRoot, mounted: false, reason: "" };
  const internal = (reason) => { out.reason = reason; return out; };
  if (!conf.valid) return internal("storage.conf invalid");
  if (env.DEV_STORAGE_VOLUME_TEST === "absent") return internal("test: volume treated as absent");
  const mp = conf.mountPoint, cache = conf.externalCache;
  const compareDevices = env.DEV_STORAGE_VOLUME_TEST !== "mounted" && env.DEV_STORAGE_VOLUME_TEST !== "present";
  let mpStat, cacheStat;
  try { mpStat = fs.statSync(mp); } catch { return internal(`${mp} not mounted`); }
  if (compareDevices) {
    try { if (fs.statSync(path.dirname(mp)).dev === mpStat.dev) return internal(`${mp} exists but is not a mount point`); }
    catch { return internal(`${path.dirname(mp)} unreadable`); }
  }
  out.mounted = true;
  if (!safeDirectory(mp, cache)) return internal("external cache has an unsafe redirected layout");
  try {
    // A drive that has to prove its identity from inside the cache folder is not given one.
    if (create && !conf.externalVolumeId) fs.mkdirSync(cache, { recursive: true });
    cacheStat = fs.statSync(cache);
    if (!cacheStat.isDirectory()) throw new Error("not a directory");
  } catch (e) { return internal(`${cache} unusable (${e.code || e.message})`); }
  if (compareDevices && cacheStat.dev !== mpStat.dev) return internal(`${cache} is on another volume than ${mp}`);
  if (conf.externalVolumeId) {
    // Only the first line counts, as in env.zsh, whatever follows it. One byte more than the value shows whether it ends there.
    const file = path.join(cache, VOLUME_ID_FILE), { text, message } = readFileStart(file, conf.externalVolumeId.length + 1);
    if (text?.split("\n", 1)[0] !== conf.externalVolumeId) return internal(`${file} does not match EXTERNAL_VOLUME_ID (${message ?? "different value"})`);
  }
  if (probe) {
    // Two tries, PROBE_RETRY_MS apart (tests may shorten it under DEV_STORAGE_VOLUME_TEST).
    let error = writeProbe(cache);
    if (error) { sleepMs(probeRetryMs(env)); error = writeProbe(cache); }
    if (error) return internal(`${cache} not writable (${error}; 2 write probes ${probeRetryMs(env) / 1000} s apart)`);
  } else {
    try { fs.accessSync(cache, fs.constants.W_OK | fs.constants.X_OK); } catch (e) { return internal(`${cache} not writable (${e.code})`); }
  }
  const denied = probeFileError(cache);
  if (denied) return internal(`${cache} not writable (${denied})`);
  return { mode: "external", root: cache, mounted: true, reason: `${conf.externalVolume} mounted and writable` };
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
const externalAnchor = (conf, mode) => (mode === "external" && conf.valid ? conf.mountPoint : null);

// Work root for worktrees and jobs (env.zsh exports it as CLEAN_DEV_WORK), derived from the current policy and mode, never
// from an inherited CLEAN_DEV_WORK. In external mode: DEV_EXTERNAL/work when the policy sets DEV_EXTERNAL, otherwise the
// parent of LAB_ROOT strictly below the mounted volume, then EXTERNAL_ROOT. When none of these qualifies, and in internal
// mode: ~/dev/work. Null when that does not qualify either. Candidates are writable real directories with no symlinked
// component below the mount point (or HOME).
export function workRoot(conf, mode, env = process.env) {
  const home = homeDir(env), external = externalAnchor(conf, mode);
  if (external && conf.devExternalSet) {
    const work = workCandidate(external, conf.devExternal, "work");
    if (work) return work;
  } else if (external) {
    const lab = path.dirname(conf.labRoot);
    if (strictlyBelow(external, lab) && usableDirectory(external, lab)) return lab;
    if (usableDirectory(external, conf.externalRoot)) return conf.externalRoot;
  }
  return workCandidate(home, path.join(home, "dev"), "work");
}

// Every existing folder that is the work root or may have been one under another setting, mode or release, the current one
// first, so that worktrees and jobs in an earlier one are still found. An earlier one behind an ignored name is not read.
export function workRoots(conf, mode, env = process.env) {
  const home = homeDir(env), external = externalAnchor(conf, mode), current = workRoot(conf, mode, env);
  const lab = path.dirname(conf.labRoot);
  const onDrive = !external ? [] : [path.join(conf.devExternal, "work"), ...(strictlyBelow(external, lab) ? [lab] : []), conf.externalRoot]
    .filter((p) => usableDirectory(external, p));
  const atHome = ["work", "machine"].map((name) => path.join(home, "dev", name)).filter((p) => usableDirectory(home, p));
  const ignored = ignoreMatcher(conf), bases = [path.join(home, "dev"), conf.devExternal];
  const earlier = [...onDrive, ...atHome].filter((p) => !bases.some((base) => inside(base, p) && path.relative(base, p).split(path.sep).some((name) => ignored(name))));
  return [...new Set([...(current && lstatOrNull(current) ? [current] : []), ...earlier])];
}

// The policy and what it selects right now, without a write.
export function context(env = process.env) {
  const conf = loadConf(env);
  const { mode, root, mounted, reason } = detect(conf, env, { probe: false, create: false });
  return { conf, home: homeDir(env), mode, root, mounted, reason, work: workRoot(conf, mode, env), works: workRoots(conf, mode, env) };
}

export function layout(root) {
  return { root, deps: path.join(root, "deps"), builds: path.join(root, "builds"), scratch: path.join(root, "scratch") };
}

export function ensureLayout(root) {
  const l = layout(root);
  for (const d of [l.deps, l.builds, l.scratch]) {
    if (!safeDirectory(root, d, { missingAnchor: true })) throw new Error(`unsafe cache layout: ${d}`);
  }
  for (const d of [l.deps, l.builds, l.scratch]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  return l;
}

export function freeBytes(p) {
  try { const s = fs.statfsSync(p); return Number(s.bavail) * Number(s.bsize); } catch { return null; }
}
