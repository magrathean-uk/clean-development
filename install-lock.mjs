// Transaction lock shared by the source installer and the release-local rollback.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
const { lstatOrNull } = await import(fs.existsSync(new URL("./lib/conf.mjs", import.meta.url))
  ? "./lib/fsutil.mjs" : "./runtime/lib/fsutil.mjs");

// Installer lock. The only same-boot liveness proof is the kernel advisory lock
// (BSD flock through O_EXLOCK) on the lock file's inode: the owner takes it on a private temp file before the lock path
// exists, publishes the complete body with link(2) and holds the fd until its owner release has unlinked the path.
// The kernel drops it when the owner exits by any cause. pid, start time, wall clock and age are never proof.
const O_EXLOCK = 0x20; // Darwin <fcntl.h>; Node does not export it.
const HELD_READ_MAX = 64 * 1024;
const testMode = (env = process.env) => !!env.DEV_STORAGE_VOLUME_TEST;

// Test mode only: SIGSTOP this process at a named lock-protocol point (CLEAN_DEV_TEST_STOP_AT).
export function testStop(point, env = process.env) {
  if (testMode(env) && env.CLEAN_DEV_TEST_STOP_AT === point) process.kill(process.pid, "SIGSTOP");
}
// The state directory must be on the filesystem type of the sealed system volume (APFS). statfs follows links, so a
// redirected directory is checked at its target. Two syscalls, nothing spawned. In test mode CLEAN_DEV_TEST_STATFS_TYPE
// stands for another type; it can only make the check refuse.
export function stateFsSupported(dir, env = process.env) {
  if (process.platform !== "darwin") return { supported: false, reason: `platform ${process.platform}` };
  let type, rootType;
  try { type = fs.statfsSync(dir).type; rootType = fs.statfsSync("/").type; } catch (e) { return { supported: false, reason: `statfs ${e.code || e.message}` }; }
  if (testMode(env) && env.CLEAN_DEV_TEST_STATFS_TYPE !== undefined && env.CLEAN_DEV_TEST_STATFS_TYPE !== "") {
    const forced = Number(env.CLEAN_DEV_TEST_STATFS_TYPE);
    if (forced !== rootType) type = Number.isFinite(forced) ? forced : env.CLEAN_DEV_TEST_STATFS_TYPE;
  }
  return type === rootType ? { supported: true, type, rootType }
    : { supported: false, type, rootType, reason: `state filesystem type ${type} differs from the system volume type ${rootType} (APFS required)` };
}

// Probe: live (another open file description holds the flock), free (the returned fd now holds it; the caller closes
// it), absent, or unreadable. A legacy body probes free because its owner held no flock.
export function probeLock(p) {
  if (process.platform !== "darwin") return { state: "unreadable", reason: `platform ${process.platform}` };
  let fd;
  try { fd = fs.openSync(p, fs.constants.O_RDONLY | O_EXLOCK | fs.constants.O_NONBLOCK); } catch (e) {
    if (e.code === "EAGAIN" || e.code === "EWOULDBLOCK") return { state: "live" };
    if (e.code === "ENOENT") return { state: "absent" };
    return { state: "unreadable", reason: e.code || e.message };
  }
  return { state: "free", fd };
}
// Unlinks p only when its inode and device equal fstat(fd) and accept() holds.
export function unlinkHeld(p, fd, accept) {
  const held = fs.fstatSync(fd), current = lstatOrNull(p);
  if (!current || current.ino !== held.ino || current.dev !== held.dev) return false;
  let ok = false;
  try { ok = !!accept(); } catch { ok = false; }
  if (!ok) return false;
  try { fs.unlinkSync(p); return true; } catch (e) { if (e.code === "ENOENT") return false; throw e; }
}
// Complete body: the text of the whole file read through fd from offset 0, or null
// when fstat gives more than 64 KiB, when the read does not return exactly the fstat size (the body changed during the
// read) or when the bytes are not valid UTF-8. It checks size, completeness and encoding only and parses nothing: its
// callers parse the text, so trailing bytes fail there. The decoder drops one leading BOM. A read error throws.
const heldUtf8 = new TextDecoder("utf-8", { fatal: true });
export function readHeldBody(fd) {
  const size = fs.fstatSync(fd).size;
  if (size > HELD_READ_MAX) return null;
  const buf = Buffer.alloc(size + 1);
  let n = 0;
  while (n < buf.length) { const r = fs.readSync(fd, buf, n, buf.length - n, n); if (r <= 0) break; n += r; }
  if (n !== size) return null;
  try { return heldUtf8.decode(buf.subarray(0, n)); } catch { return null; }
}
// Owner release acceptance: the complete body read through the held fd (never a prefix, never the path) is one JSON
// object carrying this token. A read error is a refusal.
const ownBody = (fd, token) => () => {
  try { const o = JSON.parse(readHeldBody(fd)); return !!o && typeof o === "object" && !Array.isArray(o) && o.token === token; } catch { return false; }
};

// Non-blocking owner-fenced lock. Never steal a lock by age: a paused owner can still resume. A held lock returns
// { locked: true }; an unsupported platform, state filesystem, flock or link returns
// { locked: true, unsupported } having created nothing. The installer reclaims a lock whose owner has exited (flock free).
// The fd is private: never returned, exported or passed to a spawn (libuv opens it close-on-exec).
export function withLock(lockPath, fn) {
  const token = randomUUID();
  const body = { pid: process.pid, token, acquiredAt: new Date().toISOString(), lockFormat: 2 };
  if (process.platform !== "darwin") return { locked: true, unsupported: `platform ${process.platform}` };
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const fsCheck = stateFsSupported(path.dirname(lockPath));
  if (!fsCheck.supported) return { locked: true, unsupported: fsCheck.reason };
  // A published lock is held: answer without creating a temp file, so a busy lock leaves its directory untouched.
  if (lstatOrNull(lockPath)) return { locked: true };
  const tmp = `${lockPath}.${token}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tmp, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL | O_EXLOCK | fs.constants.O_NONBLOCK, 0o600);
  } catch (e) { return { locked: true, unsupported: `flocked temp open ${e.code || e.message}` }; }
  // The creator's own temp is removed by owner release too (Removal rule, contract 1): through the held fd, only while
  // the temp path still names that inode and the body read through the fd carries this token. A temp path replaced
  // while this process was paused is left as it is.
  const releaseTmp = () => { try { unlinkHeld(tmp, fd, ownBody(fd, token)); } catch { /* a replaced or vanished temp is left */ } };
  const drop = () => { releaseTmp(); try { fs.closeSync(fd); } catch { /* ignore */ } };
  let step = "write";
  try {
    const data = Buffer.from(JSON.stringify(body));
    let off = 0;
    while (off < data.length) off += fs.writeSync(fd, data, off, data.length - off, off);
    // The receipts that follow are durable, so a power cut must not leave a published lock with an empty body.
    fs.fsyncSync(fd);
    step = "link";
    fs.linkSync(tmp, lockPath);
  } catch (e) {
    drop();
    if (e.code === "EEXIST") return { locked: true };
    return { locked: true, unsupported: `lock ${step} ${e.code || e.message}` };
  }
  try {
    releaseTmp(); // published; the inode stays the lock path's
    testStop("held");
    return { locked: false, result: fn() };
  } finally {
    // Owner release (Removal rule, contract 1): through the held fd, own token only, no probe and no guard.
    try { unlinkHeld(lockPath, fd, ownBody(fd, token)); } catch { /* a replaced or vanished path is left */ }
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

