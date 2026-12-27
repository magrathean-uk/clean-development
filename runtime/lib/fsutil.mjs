// Filesystem helpers used by project detection, storage and installation.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export function lstatOrNull(p) { try { return fs.lstatSync(p); } catch { return null; } }
export function readJsonOrNull(p) { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; } }

// Reads a small regular file without ever blocking or following a link: lstat first, then a non-blocking no-follow
// open and a descriptor check, so a FIFO, device, symlink or file of `max` bytes or more is an error, never a hang.
// Returns { text } or { code, message }.
export const readSmallFile = (file, max = 65536) => readRegularFile(file, max, false);
// The same for the first `bytes` bytes of a regular file of any size.
export const readFileStart = (file, bytes) => readRegularFile(file, bytes, true);
function readRegularFile(file, max, cut) {
  let fd;
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile()) return { code: "ENOTREG", message: "not a regular file" };
    if (!cut && st.size >= max) return { code: "E2BIG", message: `larger than ${max / 1024} KiB` };
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
    const f = fs.fstatSync(fd);
    if (!f.isFile()) return { code: "ENOTREG", message: "not a regular file" };
    if (!cut && f.size >= max) return { code: "E2BIG", message: `larger than ${max / 1024} KiB` };
    const buffer = Buffer.alloc(Math.min(f.size, max));
    return { text: buffer.subarray(0, fs.readSync(fd, buffer, 0, buffer.length, 0)).toString("utf8") };
  } catch (e) { return { code: e.code || "EIO", message: e.code === "ENOENT" ? "not found" : `cannot read (${e.code || "error"})` }; }
  finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* already closed */ } }
}

const NO_HARD_LINKS = new Set(["ENOTSUP", "EOPNOTSUPP", "EPERM"]);

// Writes a private temporary file beside p and puts it in place in one step. exclusive: never replaces an existing p
// (EEXIST). id: names the temporary file, `<p>.<id>.tmp`, so that a run that was killed can be tidied up later.
// beforePublish(tmp) runs directly before the last step; when it throws, p is left as it was.
export function writeFileAtomic(p, data, mode = 0o600, { durable = false, exclusive = false, id = randomUUID(), beforePublish } = {}) {
  const dir = path.dirname(p), tmp = `${p}.${id}.tmp`;
  fs.mkdirSync(dir, { recursive: true });
  try {
    fs.writeFileSync(tmp, data, { mode, flag: "wx" });
    fs.chmodSync(tmp, mode);
    if (durable) syncFile(tmp);
    beforePublish?.(tmp);
    if (exclusive) {
      try { fs.linkSync(tmp, p); } catch (e) {
        if (!NO_HARD_LINKS.has(e.code)) throw e;
        createFile(p, data, mode, durable);
      }
      if (durable) syncDirectory(dir);
      fs.unlinkSync(tmp);
    } else fs.renameSync(tmp, p);
    if (durable) syncDirectory(dir);
  } finally { try { fs.unlinkSync(tmp); } catch { /* promoted or never created */ } }
}

// For a drive without hard links, such as exFAT: still never replaces an existing file, and removes its own when the
// write fails.
function createFile(p, data, mode, durable) {
  const fd = fs.openSync(p, "wx", mode);
  let written = false;
  try {
    fs.writeFileSync(fd, data);
    if (durable) fs.fsyncSync(fd);
    written = true;
  } finally {
    fs.closeSync(fd);
    if (!written) try { fs.unlinkSync(p); } catch { /* already gone */ }
  }
}

function syncFile(p) { const fd = fs.openSync(p, "r"); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }

export function syncDirectory(dir) {
  const fd = fs.openSync(dir, "r");
  try { fs.fsyncSync(fd); } catch (e) { if (!["EINVAL", "ENOTSUP"].includes(e.code)) throw e; } finally { fs.closeSync(fd); }
}

export function children(dir, limit = 5000) {
  try { return fs.readdirSync(dir, { withFileTypes: true }).slice(0, limit); }
  catch (e) { if (e.code === "ENOENT" || e.code === "ENOTDIR") return []; throw e; }
}

export function strictlyBelow(parent, child) {
  const rel = path.relative(parent, child);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export const inside = (root, item) => item === root || item.startsWith(root === path.sep ? root : root + path.sep);

// The path without links, in the spelling the volume stores. The missing end of a path is kept, so a missing leaf under
// a redirected cache is still judged by where it would be, and a link whose target is missing counts as that target.
// One parameter only: callers pass this function to map(), which adds the position in the list as a second argument.
export const realPath = (item) => resolvePath(item, 40);
function resolvePath(item, hops) {
  const absolute = path.resolve(item);
  try { return fs.realpathSync.native(absolute); } catch (e) {
    if (e.code !== "ENOENT") throw e;
    const parent = path.dirname(absolute);
    if (parent === absolute) throw e;
    if (lstatOrNull(absolute)?.isSymbolicLink()) {
      if (hops <= 0) throw Object.assign(new Error(`too many links: ${absolute}`), { code: "ELOOP" });
      return resolvePath(path.resolve(resolvePath(parent, hops - 1), fs.readlinkSync(absolute)), hops - 1);
    }
    return path.join(resolvePath(parent, hops), path.basename(absolute));
  }
}

// partial: what the walk had counted when it stopped, a lower bound.
export class BudgetError extends Error {
  constructor(reason, partial = null) { super(`over budget: ${reason}`); this.reason = reason; this.partial = partial; }
}

// The entries of a directory, read one by one. Throws BudgetError at the deadline, and then does not even open it.
export function directoryEntries(item, deadline) {
  if (performance.now() >= deadline) throw new BudgetError("time");
  const dir = fs.opendirSync(item);
  const entries = [];
  try {
    while (performance.now() < deadline) {
      const entry = dir.readSync();
      if (entry === null) return entries;
      entries.push(entry);
    }
    throw new BudgetError("time");
  } finally { dir.closeSync(); }
}

// A .git file that registers a linked worktree of some repository (a submodule's points to .../modules/...).
function linkedWorktreeFile(p) {
  const target = /^gitdir:\s*(.+?)\s*$/m.exec(readSmallFile(p, 4096).text ?? "")?.[1];
  return !!target && /(?:^|\/)worktrees\/[^/]+\/?$/.test(target);
}

// Adds up a tree without following links. Returns bytes (the sum of file lengths), allocated (the space the files take,
// a hard-linked file once), count and newest (the latest mtime or ctime). Options:
//   marker      also return `marked`: whether an entry below item has that name.
//   ignored     name predicate: matching entries below item are not read; `ignored` is the first such name, or null.
//   worktrees   "all" or "below" (not item itself): return `worktree`, the folder of the first linked worktree, or null.
//   newerThan   stop at the first entry changed after this time and add `recent: true`; the totals are then partial.
//   linked      the hard-linked files counted so far, with the has and add of a Set. Walks that share one count such a file once.
//   maxEntries, deadline, boundDirectoryReads   limits; passing one throws BudgetError with the totals so far.
//   lenient     skip entries below item that have vanished or stopped being folders, and count those that access rules
//               forbid reading in `unreadable`. Every other error, and any error on item itself, still throws.
export function walk(item, { marker, ignored, worktrees, newerThan = Infinity, maxEntries = Infinity, deadline = Infinity,
  boundDirectoryReads = false, lenient = false, linked = new Set() } = {}) {
  let bytes = 0, allocated = 0, count = 0, newest = 0, marked = false, hidden = null, worktree = null, unreadable = 0, recent = false;
  const over = (reason) => new BudgetError(reason, { bytes, allocated, count, newest });
  function tolerate(p, e) {
    if (!lenient || p === item || !["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(e.code)) throw e;
    if (e.code === "EACCES" || e.code === "EPERM") unreadable++;
  }
  function visit(p) {
    if (recent) return;
    if (boundDirectoryReads && performance.now() >= deadline) throw over("time");
    let stat;
    try { stat = fs.lstatSync(p); } catch (e) { tolerate(p, e); return; }
    const name = path.basename(p);
    if (marker && name === marker) marked = true;
    count++;
    // Sample the clock during traversal; report also bounds directory enumeration.
    if (count > maxEntries) throw over("entries");
    if ((count & 15) === 0 && performance.now() > deadline) throw over("time");
    newest = Math.max(newest, stat.mtimeMs, stat.ctimeMs);
    if (newest > newerThan) { recent = true; return; }
    if (stat.nlink > 1 && !stat.isDirectory()) {
      const file = `${stat.dev}:${stat.ino}`;
      if (!linked.has(file)) { linked.add(file); allocated += stat.blocks * 512; }
    } else allocated += stat.blocks * 512;
    if (stat.isDirectory()) {
      // Close the directory before descending so deep trees don't consume one descriptor per level.
      let names;
      try { names = boundDirectoryReads ? directoryEntries(p, deadline).map((entry) => entry.name) : fs.readdirSync(p).sort(); }
      catch (e) { if (e instanceof BudgetError) throw over(e.reason); tolerate(p, e); return; }
      for (const entry of names) {
        if (ignored?.(entry)) { hidden ??= entry; continue; }
        visit(path.join(p, entry));
      }
    } else {
      bytes += stat.size;
      if (worktrees && !worktree && name === ".git" && stat.isFile() && (worktrees === "all" || path.dirname(p) !== item) && linkedWorktreeFile(p))
        worktree = path.dirname(p);
    }
  }
  visit(item);
  return { bytes, allocated, count, newest, ...(marker && { marked }), ...(ignored && { ignored: hidden }),
    ...(worktrees && { worktree }), ...(lenient && { unreadable }), ...(recent && { recent }) };
}

// An independently trusted directory anchor must not itself be a link. Neither may any managed
// component below it. Parent aliases (e.g. macOS /var -> /private/var) are resolved consistently.
// Missing descendants are allowed for creation; a missing anchor is allowed only during layout setup.
export function safeDirectory(anchor, dir, { missingAnchor = false } = {}) {
  if (!path.isAbsolute(anchor) || !path.isAbsolute(dir) || path.parse(anchor).root === path.resolve(anchor)) return false;
  anchor = path.resolve(anchor); dir = path.resolve(dir);
  if (dir !== anchor && !strictlyBelow(anchor, dir)) return false;
  const st = lstatOrNull(anchor);
  if (st ? !st.isDirectory() || st.isSymbolicLink() : !missingAnchor) return false;
  let p = anchor;
  for (const part of path.relative(anchor, dir).split(path.sep).filter(Boolean)) {
    p = path.join(p, part);
    const c = lstatOrNull(p);
    if (c && (!c.isDirectory() || c.isSymbolicLink())) return false;
  }
  return true;
}

// Logs rotate at 5 MB and keep 5 generations (.1 newest). Concurrent rotation may drop one generation early;
// it never throws or blocks a hook.
export const LOG_ROTATE_BYTES = 5 * 1024 * 1024, LOG_KEEP = 5;
export function rotate(file, maxBytes = LOG_ROTATE_BYTES, keep = LOG_KEEP) {
  const st = lstatOrNull(file);
  if (!st || st.size <= maxBytes) return;
  for (let i = keep - 1; i >= 1; i--) { try { fs.renameSync(`${file}.${i}`, `${file}.${i + 1}`); } catch { /* gap */ } }
  try { fs.renameSync(file, `${file}.1`); } catch { /* another writer rotated */ }
}
export function appendLog(file, line) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    rotate(file);
    fs.appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
  } catch { /* logging never breaks a hook */ }
}

// Synchronous sleep for short, bounded retries in hooks (no busy loop).
export function sleepMs(ms) { if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
