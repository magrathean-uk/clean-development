#!/usr/bin/env node
// Immutable runtime publication plus journalled, recoverable activation of the owned files.
// Unrelated harness settings, trust state, native accounts, existing releases and policy overlays are preserved.
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { probeLock, readHeldBody, stateFsSupported, testStop, unlinkHeld, withLock } from "./install-lock.mjs";

// The source package and the installed release use the same installer bytes.
const lib = fs.existsSync(new URL("./lib/conf.mjs", import.meta.url)) ? "./lib" : "./runtime/lib";
const [
  { homeDir, hookShimPath, loadConf, logPath, runtimeRoot, stateDir },
  { appendLog, lstatOrNull, readJsonOrNull, safeDirectory, syncDirectory, writeFileAtomic },
  { detect, ensureLayout, layout },
  { DIGEST_ALGORITHM, IGNORED_RELEASE_NAME, treeDigest },
  { cliLauncherText, hookShimText },
  { quote }
] = await Promise.all(["conf", "fsutil", "storage", "release", "launch", "format"].map((name) => import(`${lib}/${name}.mjs`)));
export { treeDigest };

const hash = (b) => createHash("sha256").update(b).digest("hex");
const SELF = fileURLToPath(import.meta.url);
const nodePath = (env) => (path.isAbsolute(env.CLEAN_DEV_NODE || "") ? env.CLEAN_DEV_NODE : process.execPath);
// The command for a message, complete, so that it can be pasted from any folder.
const installerCommand = (env, args) => `${quote(nodePath(env))} ${quote(SELF)} ${args}`;
const cleanEnv = (env) => ({ ...env, BASH_ENV: "/dev/null", ENV: "/dev/null", NODE_OPTIONS: "", NODE_PATH: "" });
// A started program that hangs must not hang the install. The limit is generous, because a busy Mac is no fault.
const CHILD_TIMEOUT = 60000;
function check(command, args, env) {
  const r = spawnSync(command, args, { env: cleanEnv(env), encoding: "utf8", timeout: CHILD_TIMEOUT });
  if (r.status !== 0 || r.error) throw new Error(`preflight ${command}: ${r.stderr || r.error?.message || r.status}`);
}
// Every shell and agent session runs these files, so their modes must not depend on the umask or on the source folder.
function settleTree(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) { settleTree(p); continue; }
    fs.chmodSync(p, fs.statSync(p).mode & 0o111 ? 0o755 : 0o644);
    const fd = fs.openSync(p, "r");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }
  fs.chmodSync(dir, 0o755);
  syncDirectory(dir);
}
class UsageError extends Error {}
function options(args) {
  const o = { config: false, replaceConfig: false, dryRun: false, harnesses: [] };
  const value = (i, message) => { if (!args[i] || args[i].startsWith("-")) throw new UsageError(message); return args[i]; };
  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case "--config": o.config = true; break;
      case "--replace-config": o.replaceConfig = true; break;
      case "--dry-run": o.dryRun = true; break;
      case "--harness":
        if (!["claude", "codex"].includes(args[++i])) throw new UsageError("--harness needs claude or codex");
        o.harnesses.push(args[i]); break;
      case "--record-dir": o.recordDir = value(++i, "--record-dir needs a directory"); break;
      case "--recover": o.recover = value(++i, "--recover needs a transaction ID"); break;
      case "--rollback": o.rollback = value(++i, "--rollback needs a transaction ID"); break;
      case "--accept-current": o.acceptCurrent = true; break;
      case "--help": case "-h": o.help = true; break;
      default: throw new UsageError(`unknown argument: ${args[i]}`);
    }
  }
  const install = o.config || o.replaceConfig || o.dryRun || o.recordDir || o.harnesses.length;
  if (o.replaceConfig && !o.config) throw new UsageError("--replace-config requires --config");
  if (o.acceptCurrent && !o.recover) throw new UsageError("--accept-current requires --recover");
  if (o.recover && install) throw new UsageError("--recover cannot be combined with install options");
  if (o.rollback && (o.recover || o.acceptCurrent || install)) throw new UsageError("--rollback cannot be combined with other options");
  return o;
}
// The CLI launcher and the version-less hook shim switch releases. The environment file and storage policy switch only with
// --config; the optional Colima shim is installed only when the explicit source manifest lists it. Recovery touches no
// other path, so every name that a receipt of an earlier release can hold stays here.
function ownedFiles(env) {
  const machine = path.join(homeDir(env), "dev", "machine"), state = stateDir(env);
  return {
    launcher: path.join(machine, "bin", "clean-development"), environment: path.join(machine, "env.zsh"),
    policy: path.join(machine, "storage.conf"), shim: hookShimPath(env),
    colima: path.join(machine, "bin", "colima"), privateEnvironment: path.join(machine, "env.private.zsh"),
    childEnvironment: path.join(state, "childenv-allow.list"), codexHomes: path.join(state, "codex-homes.list"),
    claudeSettings: path.join(state, "claude-settings.list"), claudeProfiles: path.join(state, "claude-profiles.list"),
    claudeHooks: path.join(homeDir(env), ".claude", "settings.json"), codexHooks: path.join(homeDir(env), ".codex", "hooks.json")
  };
}
// folder: the settings folder that the user has moved the harness to, if any.
function harnesses(env) {
  const owned = ownedFiles(env);
  return [
    { harness: "claude", name: "Claude Code", path: owned.claudeHooks, variable: "CLAUDE_CONFIG_DIR", folder: env.CLAUDE_CONFIG_DIR },
    { harness: "codex", name: "Codex", path: owned.codexHooks, variable: "CODEX_HOME", folder: env.CODEX_HOME }
  ];
}
// The Codex merge reads config.toml with tomllib (Python 3.11 or later), which the Python of macOS can lack. Takes the
// first Python that has it, and otherwise the first that starts.
function findPython(env) {
  let oldPython;
  for (const command of ["/opt/homebrew/bin/python3", "/usr/local/bin/python3", "python3", "/usr/bin/python3"]) {
    const probe = spawnSync(command, ["-I", "-B", "-c", "import sys\ntry:\n    import tomllib\nexcept ImportError:\n    sys.exit(3)"], {
      env: { ...env, PYTHONHOME: "", PYTHONPATH: "" }, encoding: "utf8", timeout: CHILD_TIMEOUT
    });
    if (probe.status === 0) return { python: command, hasTomllib: true };
    if (probe.status === 3) oldPython ??= command;
  }
  return { python: oldPython ?? "python3", hasTomllib: false };
}
const samePath = (a, b) => { try { return fs.realpathSync(a) === fs.realpathSync(b); } catch { return path.resolve(a) === path.resolve(b); } };
// The merged hook settings of each harness. Without an explicit choice only a harness whose settings folder exists gets
// the hook: the other one is probably not installed.
function plannedHooks(src, env, chosen) {
  const files = [], notes = [], merger = path.join(src, "fragments", "merge-hooks.py");
  let found;
  const python = () => (found ??= findPython(env));
  for (const target of harnesses(env)) {
    if (chosen.length && !chosen.includes(target.harness)) continue;
    const folder = path.dirname(target.path), fragment = path.join(src, "fragments", `${target.harness}-hooks.json`);
    const moved = target.folder && !samePath(target.folder, folder);
    if (moved) notes.push(`${target.variable} is ${target.folder}, so ${target.name} does not read ${target.path}. Merge the hook there with: `
      + `${quote(python().python)} -I -B ${quote(merger)} ${quote(fragment)} ${quote(path.resolve(target.folder, path.basename(target.path)))}`);
    const present = !!lstatOrNull(folder);
    if (!present && !chosen.length) {
      if (!moved) notes.push(`${folder} does not exist, so no hook is installed for ${target.name}; add --harness ${target.harness} to install it anyway`);
      continue;
    }
    const { bytes, mode } = activationState(homeDir(env), target.path);
    const data = present ? mergedHooks(python(), merger, fragment, target.path, env) : fs.readFileSync(fragment);
    const before = bytes === null ? null : hash(bytes);
    files.push({ path: target.path, data, mode: mode ?? 0o600, plannedBefore: { hash: before, mode } });
    if (target.harness === "codex" && hash(data) !== before) notes.push("Codex runs a new or changed hook only after you have approved it: open /hooks in Codex after the install");
  }
  return { files, notes };
}
function mergedHooks({ python, hasTomllib }, merger, fragment, target, env) {
  const result = spawnSync(python, ["-I", "-B", merger, "--print", fragment, target], {
    env: { ...env, PYTHONHOME: "", PYTHONPATH: "" }, timeout: CHILD_TIMEOUT, maxBuffer: 64 * 1024 * 1024
  });
  if (result.status === 0 && !result.error) return result.stdout;
  const said = String(result.stderr ?? "").trimEnd() || result.error?.message || result.status;
  throw new Error(`hook preflight: ${said}${!hasTomllib && /tomllib/.test(said) ? "; the Codex merge needs Python 3.11 or later on PATH" : ""}`);
}
function checkedRecordDir(dir) {
  dir = path.resolve(dir);
  let anchor = dir;
  while (!lstatOrNull(anchor) && path.dirname(anchor) !== anchor) anchor = path.dirname(anchor);
  if (!safeDirectory(anchor, dir)) throw new Error(`unsafe rollback record directory: ${dir}`);
  return dir;
}
// The commit of the source. Git searches the parent folders, so a package that is only unpacked inside another repository
// must not get that repository's commit: its files have to be tracked there.
function sourceCommit(src, env) {
  const gitEnv = { ...Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith("GIT_"))), GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" };
  const git = (...args) => spawnSync("git", ["-C", src, ...args], { env: gitEnv, encoding: "utf8", timeout: CHILD_TIMEOUT });
  const head = git("rev-parse", "HEAD"), commit = head.stdout?.trim();
  if (head.error || head.status !== 0 || !/^[a-f0-9]{40,64}$/.test(commit)) {
    if (/not a git repository/i.test(head.stderr ?? "")) return "unavailable (source is not a Git checkout)";
    return `unavailable (Git failed: ${String(head.error?.message || head.stderr || head.status).trim().split("\n")[0]})`;
  }
  if (git("ls-files", "--error-unmatch", "--", "runtime/VERSION", "installer.mjs").status !== 0) return "unavailable (source is not a Git checkout)";
  // The sample policy is meant to be edited in the checkout, so it is not compared.
  const status = git("status", "--porcelain", "--", "runtime", "installer.mjs", "install-lock.mjs", "machine/env.zsh", "fragments");
  if (status.status !== 0) return `${commit} (local changes unknown)`;
  return status.stdout.trim() ? `${commit} (with local changes)` : commit;
}
// The release folder that a hook shim starts, or null.
function shimRelease(text) {
  const m = /^rt='(.*)'$/m.exec(text ?? "");
  return m ? m[1].replaceAll("'\\''", "'") : null;
}
// shim: the text of the hook shim before this install, if there was one.
function recordRollback(src, env, journal, receipt, recordDir, shim) {
  const target = shim?.split("\n").find((line) => line.startsWith("rt=")) || "(no previous active target)";
  const from = /^\d+\.\d+\.\d+$/.exec(path.basename(shimRelease(shim) ?? ""))?.[0] || "none";
  const file = path.join(checkedRecordDir(recordDir), `rollback-${journal.id}-from-${from}-to-${journal.version}.md`);
  const command = `${quote(nodePath(env))} ${quote(path.join(journal.runtime, "installer.mjs"))} --rollback ${quote(journal.id)}`;
  const text = `# Release rollback\n\nTransaction: ${journal.id}\nFrom version: ${from}\nTo version: ${journal.version}\nSource commit: ${sourceCommit(src, env)}\nPrevious active target: ${target}\nReceipt: ${receipt}\nRollback command (restores activation files and hooks; retains both releases):\n\n\`\`\`sh\n${command}\n\`\`\`\n`
    + (from === "none" ? "" : `\nAn older release refuses a storage.conf with keys that it does not know. The rollback leaves your storage.conf as it is and names such keys, so that you can remove them.\n`);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o755 });
  writeFileAtomic(file, text, 0o600, { durable: true, exclusive: true, beforePublish(tmp) {
    // Persist ownership before the link so recovery can distinguish our record from an existing file.
    journal.rollbackRecord = file;
    journal.rollbackRecordIdentity = recordIdentity(tmp);
    saveJournal(receipt, journal);
  } });
}
function recordIdentity(file) {
  const { dev, ino } = fs.lstatSync(file, { bigint: true });
  return `${dev}:${ino}`;
}
function uncommittedRecordPath(journal) {
  const file = journal.rollbackRecord;
  if (!file || journal.status === "committed" || journal.completedAt) return;
  const name = path.basename(file);
  if (!path.isAbsolute(file) || !name.startsWith(`rollback-${journal.id}-from-`) || !name.endsWith(`-to-${journal.version}.md`))
    throw new Error(`unsafe rollback record path: ${file}`);
  return file;
}
function removeUncommittedRecord(file, identity) {
  try {
    const dir = checkedRecordDir(path.dirname(file));
    if (identity && recordIdentity(file) !== identity) return;
    fs.unlinkSync(file);
    syncDirectory(dir);
  } catch (e) { if (e.code !== "ENOENT") throw e; }
}
const PRIVATE_SIDECARS = new Map([
  ["machine/env.private.zsh", "privateEnvironment"], ["machine/clean-env-allow.list", "childEnvironment"],
  ["machine/clean-development/codex-homes.list", "codexHomes"], ["machine/clean-development/claude-settings.list", "claudeSettings"],
  ["machine/clean-development/claude-profiles.list", "claudeProfiles"], ["clean-development/machine/colima", "colima"]
]);
function readTrustedSource(file, label) {
  let fd;
  const sourceStat = lstatOrNull(file);
  if (!sourceStat || !sourceStat.isFile() || sourceStat.isSymbolicLink()) throw new Error(`unsafe ${label}: ${file}`);
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const opened = fs.fstatSync(fd), uid = typeof process.getuid === "function" ? process.getuid() : null;
    if (!opened.isFile() || (uid !== null && opened.uid !== uid) || (opened.mode & 0o022)) throw new Error(`unsafe ${label}: ${file}`);
    return fs.readFileSync(fd);
  } catch (e) {
    if (e.message?.startsWith(`unsafe ${label}:`)) throw e;
    throw new Error(`cannot read ${label}: ${file}: ${e.code || e.message}`);
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}
function privateSidecars(src, env) {
  const parent = path.resolve(src, ".."), manifestPath = path.join(parent, ".clean-development-private-sidecars.json");
  if (!lstatOrNull(manifestPath)) return [];
  let manifest;
  try { manifest = JSON.parse(readTrustedSource(manifestPath, "private sidecar manifest").toString("utf8")); }
  catch (e) { throw new Error(`invalid private sidecar manifest: ${e.message}`); }
  if (!manifest || manifest.schemaVersion !== 1 || !Array.isArray(manifest.sidecars) ||
      manifest.sidecars.some((item) => typeof item !== "string" || !PRIVATE_SIDECARS.has(item)) ||
      new Set(manifest.sidecars).size !== manifest.sidecars.length) throw new Error(`invalid private sidecar manifest: expected schemaVersion 1 and unique known sidecars`);
  const files = [];
  for (const relative of manifest.sidecars) {
    const source = path.join(parent, relative), data = readTrustedSource(source, "private sidecar source");
    const target = ownedFiles(env)[PRIVATE_SIDECARS.get(relative)], targetStat = lstatOrNull(target);
    if (targetStat) {
      if (!targetStat.isFile() && !targetStat.isSymbolicLink()) throw new Error(`unsafe private sidecar target: ${target}`);
      continue; // Existing host-local extensions and registries are user-managed.
    }
    files.push({ path: target, data, mode: relative.endsWith("/colima") ? 0o755 : 0o600, createOnly: true, source });
  }
  return files;
}

// The refusal of a path at or below the home folder. It names the first symbolic link on the way, if there is one.
function unsafePath(message, home, target) {
  let p = path.resolve(home);
  for (const part of ["", ...path.relative(p, target).split(path.sep)]) {
    p = path.join(p, part);
    if (lstatOrNull(p)?.isSymbolicLink()) return new Error(`${message} (${p} is a symbolic link; the installer does not write through links)`);
  }
  return new Error(message);
}
function activationState(home, file) {
  if (!safeDirectory(home, path.dirname(file))) throw unsafePath(`unsafe activation target: ${file}`, home, file);
  let st;
  try { st = fs.lstatSync(file); } catch (e) { if (e.code !== "ENOENT") throw e; }
  if (st && (!st.isFile() || st.isSymbolicLink())) throw unsafePath(`unsafe activation target: ${file}`, home, file);
  return { bytes: st ? fs.readFileSync(file) : null, mode: st ? st.mode & 0o777 : null };
}
function saveJournal(file, journal) { writeFileAtomic(file, JSON.stringify(journal, null, 2) + "\n", 0o600, { durable: true }); }

// An entry whose bytes and mode the install leaves as they were is not written, so it is not restored either.
const unchangedEntry = (entry) => entry.beforeHash === entry.afterHash && entry.beforeMode === entry.afterMode;

// Rollback goes from the newest install to the oldest and IDs sort by their time, so an install made after the clock was
// set back still gets a later ID than every install before it.
function transactionId(earlier) {
  let time = Date.now();
  for (const id of earlier) {
    const m = /^(\d{4}-\d\d-\d\dT\d\d)-(\d\d)-(\d\d)-(\d{3}Z)-/.exec(id);
    const at = m ? Date.parse(`${m[1]}:${m[2]}:${m[3]}.${m[4]}`) : NaN;
    if (at >= time) time = at + 1;
  }
  return `${new Date(time).toISOString().replace(/[:.]/g, "-")}-${randomUUID()}`;
}

// Receipts. A status outside FINISHED means that an install or a rollback stopped half way.
const FINISHED = ["committed", "rolled-back", "recovered-preserving-conflicts"];
const receiptsDir = (env) => path.join(stateDir(env), "installations");
// Returns null when there is no receipt: that run ended before it changed anything. One that exists and cannot be used
// gets a `problem`, because it may stand for files that are half switched.
function readReceipt(dir) {
  const file = path.join(dir, "receipt.json");
  try {
    if (!fs.lstatSync(file).isFile()) return { file, problem: "not a regular file" };
    const receipt = JSON.parse(fs.readFileSync(file, "utf8"));
    return typeof receipt?.status === "string" && Array.isArray(receipt.files) ? { file, receipt } : { file, problem: "not an install receipt" };
  } catch (e) { return ["ENOENT", "ENOTDIR"].includes(e.code) ? null : { file, problem: e.code || e.message }; }
}
const damagedReceipt = ({ file, problem }) => `cannot read the install receipt ${file} (${problem}), so an install may be half finished. `
  + `Restore that file from a backup, or check the active files and then move ${path.dirname(file)} to the Trash`;
// Every receipt, the oldest first.
function receipts(env) {
  const root = receiptsDir(env), st = lstatOrNull(root);
  if (!st) return [];
  if (!st.isDirectory()) throw new Error(`unsafe install receipts directory: ${root}`);
  return fs.readdirSync(root).sort().flatMap((id) => { const found = readReceipt(path.join(root, id)); return found ? [{ id, ...found }] : []; });
}
const recoverCommand = (env, id) => installerCommand(env, `--recover ${id}`);
// What has to be finished before another install, or null. history: receipts(env), which reads every receipt.
function pendingTransaction(env, history) {
  for (const found of history) {
    const { id, file, receipt, problem } = found;
    if (problem) return { id, status: "unreadable", receipt: file, recover: null, message: damagedReceipt(found) };
    if (!FINISHED.includes(receipt.status)) return { id, status: receipt.status, receipt: file, recover: recoverCommand(env, id),
      message: `unfinished install transaction ${id} (${receipt.status}) needs recovery before another install; run ${recoverCommand(env, id)} `
        + `(with --accept-current after you have reviewed a conflicting edit); its receipt is ${file}` };
  }
  return null;
}
// The bytes that the last committed install left at each path.
function installedHashes(history) {
  return new Map(history.filter(({ receipt }) => receipt?.status === "committed")
    .flatMap(({ receipt }) => receipt.files.map((entry) => [entry.path, entry.afterHash])));
}

// Whether p holds exactly these bytes with this mode; a null digest means that nothing is there.
function holds(p, digest, mode) {
  const st = lstatOrNull(p);
  return st ? st.isFile() && (st.mode & 0o777) === mode && hash(fs.readFileSync(p)) === digest : digest === null;
}
class ChangedError extends Error {}
// Replaces p unless somebody has changed it since `digest` and `mode` were read. The last look comes after the slow flush
// of the new bytes. The temporary file carries the transaction's ID, so that recovery can remove what a killed run left.
function replaceUnchanged(p, data, mode, id, before) {
  writeFileAtomic(p, data, mode, { durable: true, id, beforePublish() {
    if (!holds(p, before.hash, before.mode)) throw new ChangedError(`activation conflict: ${p}`);
  } });
}

const MANAGED_HOOK = /Application Support\/clean-development|\/runtime\/clean-development\/|\/clean-development\/runtime\//;
const HOOK_FILE = "/clean-development/active/bin/cd-hook";
const hookCommand = (harness) => `"$HOME/dev/machine/runtime${HOOK_FILE}" session-start ${harness}`;
// The group that an install adds, as in fragments/, which a release folder does not contain.
export const hookGroup = (harness) => ({ matcher: "startup|resume|clear|compact|fork",
  hooks: [{ type: "command", command: hookCommand(harness), timeout: 30, statusMessage: "clean-development" }] });
// The value of a JSON number as sign, significant digits and power of ten, so that 1.50e3 and 1500 are the same.
function decimal(token) {
  const [, sign, whole, fraction = "", power = "0"] = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(token);
  const digits = (whole + fraction).replace(/^0+/, ""), kept = digits.replace(/0+$/, "");
  return `${sign}${kept}${kept && `e${Number(power) - fraction.length + digits.length - kept.length}`}`;
}
// Whether JSON.parse and JSON.stringify keep the value of every number in the text. Too many digits and too large a number
// lose it, and so do one so small that it becomes zero or loses digits, and a negative zero.
const plainNumbers = (text) => (text.replace(/"(?:[^"\\]|\\.)*"/g, '""').match(/-?\d[\d.eE+-]*/g) ?? [])
  .every((token) => Number.isFinite(Number(token)) && token.replace(/[eE].*/, "").replace(/\D/g, "").replace(/^0+/, "").length <= 15
    && decimal(token) === decimal(JSON.stringify(Number(token))));
// `now` without the entry that the install added to the `before` settings, or null when that is not clear: a file that is
// not valid or would not survive being written again, an entry that is there twice or that the user has customised, or an
// older managed entry that would have to come back. fixedPositions: something else keeps the positions of the hooks, so none may move up.
function withoutHook(now, before, harness, fixedPositions) {
  const text = now.toString("utf8"), bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);
  const managed = (hooks) => MANAGED_HOOK.test(JSON.stringify(hooks ?? null));
  if (!Buffer.from(text).equals(now)) return null; // not UTF-8, so writing it again would change it
  let doc, old;
  try { doc = JSON.parse(text.slice(bom.length)); old = before ? JSON.parse(before.toString("utf8").replace(/^\uFEFF/, "")) : {}; } catch { return null; }
  if (!isObject(doc) || !isObject(old) || managed(old.hooks) || !plainNumbers(text)) return null;
  if (!managed(doc.hooks)) return now;
  const groups = doc.hooks.SessionStart;
  if (!Array.isArray(groups)) return null;
  // Exactly one entry, with the matcher and all values that the install gave it.
  const { hooks: [added], ...settings } = hookGroup(harness);
  const own = groups.flatMap((group) => (Array.isArray(group?.hooks) ? group.hooks : [])
    .filter((handler) => handler?.command === added.command).map((handler) => ({ handler, group })));
  if (own.length !== 1 || !isDeepStrictEqual(own[0].handler, added) || !isDeepStrictEqual({ ...own[0].group, hooks: null }, { ...settings, hooks: null })) return null;
  const kept = groups.flatMap((group) => {
    if (!Array.isArray(group?.hooks)) return [group];
    const handlers = group.hooks.filter((handler) => handler?.command !== added.command);
    return handlers.length === group.hooks.length ? [group] : handlers.length ? [{ ...group, hooks: handlers }] : [];
  });
  const others = (list) => list.flatMap((group, g) => (Array.isArray(group?.hooks) ? group.hooks : [])
    .flatMap((handler, h) => (handler?.command === added.command ? [] : [`${g}:${h}`]))).join();
  if (fixedPositions && others(groups) !== others(kept)) return null;
  if (kept.length || Object.hasOwn(old.hooks ?? {}, "SessionStart")) doc.hooks.SessionStart = kept; else delete doc.hooks.SessionStart;
  if (!Object.keys(doc.hooks).length && !Object.hasOwn(old, "hooks")) delete doc.hooks;
  if (managed(doc.hooks)) return null;
  const json = JSON.stringify(doc, null, /\n([ \t]+)/.exec(text)?.[1] ?? "") + /\s*$/.exec(text)[0].replaceAll("\r\n", "\n");
  return Buffer.from(bom + (text.includes("\r\n") ? json.replaceAll("\n", "\r\n") : json));
}

// Recovery touches only intended activation files, only if their current bytes are this transaction's output (or already
// restored). An edit made since then is never overwritten: in a hook settings file only the entry that the install added
// is taken out, an edited storage.conf is the user's policy and stays, and every other edited file is a conflict. So is
// a file whose folder is no longer safe or that cannot be put back; the others are still restored, and `notes` gives the
// reasons. acceptCurrent leaves the files in conflict as they are, so an unfinished install can always be ended.
export function restore(journal, dir, env, { acceptCurrent = false } = {}) {
  const record = uncommittedRecordPath(journal), receipt = path.join(dir, "receipt.json"), home = homeDir(env), owned = ownedFiles(env);
  const allowed = new Set(Object.values(owned)), hooks = new Map(harnesses(env).map((target) => [target.path, target.harness]));
  // From the last to the first, but the shim at the end: whether it can go depends on the hook settings.
  const entries = journal.files.filter((entry) => entry.intent && !unchangedEntry(entry)).reverse()
    .sort((a, b) => (a.path === owned.shim) - (b.path === owned.shim));
  for (const entry of entries) if (!allowed.has(entry.path)) throw new Error(`unsafe recovery target: ${entry.path}`);
  // A rollback that is cut off from here on blocks the next install, and --rollback or --recover finishes it.
  if (journal.status === "committed") { journal.status = "rolling-back"; saveJournal(receipt, journal); }
  const conflicts = [], preserved = [], accepted = [], notes = [];
  const conflict = (file, reason) => { (acceptCurrent ? accepted : conflicts).push(file); if (!acceptCurrent) notes.push(reason); };
  for (const entry of entries) {
    const file = entry.path, harness = hooks.get(file);
    if (!safeDirectory(home, path.dirname(file))) { conflict(file, unsafePath(`unsafe recovery target: ${file}`, home, file).message); continue; }
    const changed = `${file} was changed after the install and stays as it is`;
    try {
      const leftover = `${file}.${journal.id}.tmp`;
      if (lstatOrNull(leftover)?.isFile()) fs.unlinkSync(leftover);
      const st = lstatOrNull(file);
      if (st && !st.isFile()) { conflict(file, `${file} is no longer a regular file and stays as it is`); continue; }
      const now = st ? fs.readFileSync(file) : null, digest = now && hash(now), mode = st ? st.mode & 0o777 : null;
      if (digest === entry.beforeHash && (!st || mode === entry.beforeMode)) continue;
      const edited = digest !== entry.afterHash || (st && mode !== entry.afterMode);
      const backup = path.join(dir, "files", String(entry.index));
      if (edited && file === owned.policy) {
        preserved.push(file);
        notes.push(`${changed}${entry.beforeHash === null ? "" : `; the policy from before the install is ${backup}`}`);
        continue;
      }
      let bytes = null;
      if (entry.beforeHash !== null) {
        try { bytes = fs.readFileSync(backup); } catch { /* missing or unreadable */ }
        if (bytes && hash(bytes) !== entry.beforeHash) bytes = null;
      }
      const usable = bytes !== null || entry.beforeHash === null;
      if (edited) {
        // Codex keeps trust and switches in config.toml by position: a hook that moved up would get those of another one.
        const fixedPositions = harness === "codex" && !!lstatOrNull(path.join(path.dirname(file), "config.toml"));
        const rest = harness && now && usable ? withoutHook(now, bytes, harness, fixedPositions) : null;
        if (!rest) { conflict(file, changed); continue; }
        if (rest === now) continue;
        replaceUnchanged(file, rest, mode, journal.id, { hash: digest, mode });
        notes.push(`${file} was changed after the install, so only the clean-development hook was taken out`);
      } else if (!usable) conflict(file, `the backup of ${file} is missing or damaged: ${backup}`);
      else if (bytes) replaceUnchanged(file, bytes, entry.beforeMode, journal.id, { hash: digest, mode });
      else {
        // Every settings file counts, whatever happened to it above: it may have called the shim before this install. Also
        // the settings of a harness that lives elsewhere: an install tells the user how to merge the hook there.
        const elsewhere = harnesses(env).filter((target) => target.folder).map((target) => path.resolve(target.folder, path.basename(target.path)));
        const callers = file === owned.shim ? [...new Set([...hooks.keys(), ...elsewhere])].flatMap((p) => { const why = shimCaller(p); return why ? [`${p} ${why}`] : []; }) : [];
        if (callers.length) { preserved.push(file); notes.push(`${file} stays, because ${callers.join(" and ")}`); continue; }
        fs.unlinkSync(file);
        // Only a folder that the install made and that is empty again.
        if (entry.createdFolder) try { fs.rmdirSync(path.dirname(file)); } catch { /* in use */ }
      }
    } catch (e) { conflict(file, e instanceof ChangedError ? changed : `cannot restore ${file}: ${e.message}`); }
  }
  journal.status = conflicts.length ? "recovery-required" : accepted.length ? "recovered-preserving-conflicts" : "rolled-back";
  journal.conflicts = conflicts;
  journal.preserved = [...accepted, ...preserved];
  saveJournal(receipt, journal);
  if (record) {
    try { removeUncommittedRecord(record, journal.rollbackRecordIdentity); }
    catch (error) {
      journal.rollbackRecordRemovalError = error.message;
      try { saveJournal(receipt, journal); }
      catch (journalError) { installerLog(env, `rollback record removal failed: ${error.message}; could not update receipt: ${journalError.message}`); }
    }
  }
  return { status: journal.status, conflicts, preserved: journal.preserved, notes };
}
// Why the shim has to stay for this settings file, or null. In doubt it stays: a hook that calls a missing file would fail
// every session. JSON can spell a path in several ways, so the values count and not only the text.
function shimCaller(file) {
  const calls = "still calls it", unclear = "cannot be read and may still call it";
  let text;
  try {
    // A pipe would hold up the rollback. A link to a regular file is fine, because the harness follows it too.
    if (!fs.statSync(file).isFile()) return unclear;
    text = fs.readFileSync(file, "utf8");
  } catch (e) { return ["ENOENT", "ENOTDIR"].includes(e.code) ? null : unclear; }
  if (text.includes(HOOK_FILE)) return calls;
  try { return JSON.stringify(JSON.parse(text.replace(/^\uFEFF/, ""))).includes(HOOK_FILE) ? calls : null; }
  catch { return text.trim() ? unclear : null; }
}
// The one line for a run that left files in conflict.
const unresolved = (env, id, conflicts) => `not restored: ${conflicts.join(", ")}. Look at ${conflicts.length > 1 ? "these files" : "this file"}, `
  + `then run ${recoverCommand(env, id)} --accept-current to keep what is there now, or the same command without --accept-current to try again`;

// Folders of this tool, and everything in an installed release, that another account could write to.
function looseEntries(env, release) {
  const machine = path.join(homeDir(env), "dev", "machine"), active = path.dirname(path.dirname(hookShimPath(env))), found = [];
  const look = (p, below) => {
    const st = lstatOrNull(p);
    if (!st || st.isSymbolicLink()) return;
    if (st.mode & 0o022) found.push({ path: p, mode: st.mode & 0o7777 & ~0o022 });
    if (below && st.isDirectory()) for (const name of fs.readdirSync(p)) look(path.join(p, name), true);
  };
  for (const p of [machine, path.join(machine, "bin"), path.join(machine, "runtime"), runtimeRoot(env), active, path.join(active, "bin"),
    path.join(machine, "state"), stateDir(env), receiptsDir(env)]) look(p, false);
  look(release, true);
  return found;
}
// The first entry in which an installed release differs from the source, for a message.
function firstDifference(release, runtime, installerFiles) {
  const list = (root, extra = []) => {
    const rows = new Map(extra.map((file) => [path.basename(file), hash(fs.readFileSync(file))]));
    (function visit(dir) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.name === IGNORED_RELEASE_NAME) continue;
        if (entry.isDirectory()) visit(p); else rows.set(path.relative(root, p), entry.isFile() ? hash(fs.readFileSync(p)) : "special");
      }
    })(root);
    return rows;
  };
  const installed = list(release), source = list(runtime, installerFiles);
  return [...new Set([...installed.keys(), ...source.keys()])].sort().find((name) => installed.get(name) !== source.get(name)) ?? "a file mode";
}
// Refuses an installed release with other contents: open sessions may be running it.
function checkRelease(release, digest, runtime, installerFiles) {
  if (!lstatOrNull(release)) return false;
  let difference;
  try {
    if (treeDigest(release) === digest) return true;
    difference = `first difference: ${firstDifference(release, runtime, installerFiles)}`;
  } catch (e) { difference = e.message; }
  throw new Error(`release ${path.basename(release)} is already installed with other contents: ${release} (${difference}); no files changed. `
    + "Move that folder to the Trash and run the installer again, or install a newer release. If you changed the package yourself, give it a new version");
}

export function installPackage(src, env, { config = false, replaceConfig = false, dryRun = false, harnesses: chosen = [], recordDir, onPhase = () => {} } = {}) {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 0)) throw new Error("Node >= 22.0 required");
  const home = homeDir(env), machine = path.join(home, "dev", "machine"), owned = ownedFiles(env);
  const runtime = path.join(src, "runtime"), version = fs.readFileSync(path.join(runtime, "VERSION"), "utf8").trim();
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("invalid release version");
  const installerFiles = ["installer.mjs", "install-lock.mjs"].map((name) => path.join(src, name));
  const digest = treeDigest(runtime, installerFiles);
  const dest = path.join(runtimeRoot(env), version);
  const useSourcePolicy = config && (replaceConfig || !lstatOrNull(owned.policy));
  const sourcePolicy = path.join(src, "machine", "storage.conf"), sourceEnvironment = path.join(src, "machine", "env.zsh");
  const readPolicy = (supplied) => {
    const policy = loadConf(env, supplied);
    if (!policy.valid) throw new Error(`storage.conf invalid: ${policy.errors.join("; ")}`);
    return policy;
  };
  let conf = readPolicy(useSourcePolicy ? { text: fs.readFileSync(sourcePolicy, "utf8") } : {});
  if (!safeDirectory(home, machine)) throw unsafePath("unsafe machine directory topology", home, machine);
  if (!safeDirectory(home, stateDir(env)) || !safeDirectory(home, path.dirname(dest))) throw new Error("unsafe install state/runtime topology");
  const installed = checkRelease(dest, digest, runtime, installerFiles);
  const history = receipts(env), notes = [...conf.warnings], pending = pendingTransaction(env, history);
  if (pending) notes.push(pending.message);
  const files = [{ path: owned.launcher, data: cliLauncherText(nodePath(env), dest), mode: 0o755 },
    { path: owned.shim, data: hookShimText(env, version), mode: 0o755 }];
  if (config) {
    files.push(...privateSidecars(src, env));
    files.push({ path: owned.environment, data: fs.readFileSync(sourceEnvironment), mode: 0o644 });
    if (useSourcePolicy) files.push({ path: owned.policy, data: fs.readFileSync(sourcePolicy), mode: 0o644, createOnly: !replaceConfig });
  } else if (lstatOrNull(owned.environment) && !fs.readFileSync(owned.environment).equals(fs.readFileSync(sourceEnvironment)))
    notes.push(`${owned.environment} differs from the one in release ${version}; add --config to install that one, so that shells and commands follow the same rules`);
  let hooks;
  // An edited hook can be what an unfinished rollback left, so its refusal names that one too.
  try { hooks = plannedHooks(src, env, chosen); } catch (e) { throw pending ? new Error(`${e.message}; ${pending.message}`) : e; }
  files.push(...hooks.files);
  notes.push(...hooks.notes);
  recordDir = checkedRecordDir(recordDir || path.join(runtimeRoot(env), "rollback"));
  for (const file of files) {
    const st = lstatOrNull(file.path);
    if (!safeDirectory(home, path.dirname(file.path)) || (st && (!st.isFile() || st.isSymbolicLink()))) throw unsafePath(`unsafe activation target: ${file.path}`, home, file.path);
  }
  // The same bytes passed these checks when they were installed.
  if (!installed) {
    const modules = fs.readdirSync(path.join(runtime, "lib")).filter((f) => f.endsWith(".mjs")).map((f) => pathToFileURL(path.join(runtime, "lib", f)).href);
    check(process.execPath, ["--input-type=module", "-e", "for (const url of process.argv.slice(1)) await import(url);", ...modules], env);
    for (const f of ["cd-hook", "clean-development"]) {
      check(process.execPath, ["--check", path.join(runtime, "bin", `${f}.mjs`)], env);
      check("/bin/sh", ["-n", path.join(runtime, "bin", f)], env);
    }
  }
  const colimaSidecar = files.find((f) => f.path === owned.colima);
  if (config && colimaSidecar) check("/bin/sh", ["-n", colimaSidecar.source], env);
  if (config) for (const shell of ["/bin/zsh", "/bin/bash"]) check(shell, ["-f", "-n", sourceEnvironment], env);
  // What the policy selects now, after a check of the cache folders that the install would create.
  const checkCaches = () => {
    const found = detect(conf, env, { probe: false, create: false });
    for (const root of [conf.internalRoot, ...(found.mode === "external" ? [conf.externalCache] : [])]) for (const sub of ["deps", "builds", "scratch"]) {
      if (!safeDirectory(root, layout(root)[sub], { missingAnchor: true })) throw new Error(`unsafe cache layout: ${layout(root)[sub]}`);
    }
    return found;
  };
  let expected = checkCaches();
  const dev = path.dirname(machine);
  if ((lstatOrNull(dev)?.mode ?? 0) & 0o022) notes.push(`other accounts can write to ${dev} and could replace what your shells run; to stop that, run chmod go-w ${quote(dev)}`);
  const loose = looseEntries(env, dest);
  if (loose.length) notes.push(`write permission for other accounts is taken away from ${loose[0].path}${loose.length > 1 ? ` and ${loose.length - 1} more` : ""}`);
  // An install replaces these files whole, so an edit in them must not disappear without a word.
  let last = installedHashes(history);
  const replacesEdit = (file, bytes) => !file.createOnly && !file.plannedBefore && bytes !== null && hash(bytes) !== hash(file.data) && hash(bytes) !== last.get(file.path);
  const editNote = (file, copy) => `replaces local changes: ${file.path}; ${copy}${file.path === owned.environment ? `. Settings of this Mac belong in ${owned.privateEnvironment}` : ""}`;
  const plan = { version, digest, digestAlgorithm: DIGEST_ALGORITHM, runtime: dest,
    files: files.map((f) => f.path), policy: useSourcePolicy ? "install source policy" : "preserve existing policy/defaults" };
  // A policy that somebody wrote while the install was prepared stays and applies. Only --replace-config replaces it.
  const keepPolicy = () => {
    conf = readPolicy({});
    expected = checkCaches();
    files.splice(files.findIndex((file) => file.path === owned.policy), 1);
    Object.assign(plan, { files: files.map((f) => f.path), policy: "preserve existing policy/defaults" });
    notes.push(...conf.warnings, `${owned.policy} was created during the install and stays as it is; --replace-config replaces it`);
  };
  const policyAppeared = () => useSourcePolicy && !replaceConfig && !!lstatOrNull(owned.policy);
  onPhase("preflight");
  if (dryRun) {
    if (policyAppeared()) keepPolicy();
    for (const file of files) if (replacesEdit(file, activationState(home, file.path).bytes)) notes.push(editNote(file, "the install keeps a copy"));
    return { status: "preview", ...plan, pending: pending && { id: pending.id, status: pending.status, receipt: pending.receipt, recover: pending.recover }, notes };
  }
  // All paths are validated before a journal or lock is created or a release published.
  requireStateFs(env);
  recoverStrandedGuard(env, { explicit: false });
  return withInstallLock(env, { explicit: false }, () => {
    // Another install can have run since the preflight, so what counts is read again under the lock.
    const current = receipts(env), unfinished = pendingTransaction(env, current);
    if (unfinished) throw new Error(unfinished.message);
    if (policyAppeared()) keepPolicy();
    last = installedHashes(current);
    for (const entry of loose) try { fs.chmodSync(entry.path, entry.mode); } catch (e) { if (e.code !== "ENOENT") throw e; }
    const root = receiptsDir(env);
    const id = transactionId(lstatOrNull(root) ? fs.readdirSync(root) : []), dir = path.join(root, id);
    fs.mkdirSync(path.join(dir, "files"), { recursive: true, mode: 0o700 });
    const journal = { schemaVersion: 1, id, status: "prepared", ...plan, files: [] };
    const receipt = path.join(dir, "receipt.json");
    const stage = `${dest}.installing-${id}`;
    try {
      let shim = null;
      for (const [index, file] of files.entries()) {
        const { bytes, mode } = activationState(home, file.path);
        if (file.plannedBefore && ((bytes === null ? null : hash(bytes)) !== file.plannedBefore.hash || mode !== file.plannedBefore.mode))
          throw new Error(`hook changed after preflight: ${file.path}`);
        if (file.path === owned.shim) shim = bytes?.toString("utf8") ?? null;
        const entry = { index, path: file.path, createOnly: file.createOnly === true, beforeHash: bytes === null ? null : hash(bytes), beforeMode: mode,
          afterHash: hash(file.data), afterMode: file.mode, intent: false };
        journal.files.push(entry);
        // Settings files can hold keys, so there is no copy of a file that stays as it is.
        if (!bytes || unchangedEntry(entry)) continue;
        const backup = path.join(dir, "files", String(index));
        writeFileAtomic(backup, bytes, 0o600, { durable: true });
        if (replacesEdit(file, bytes)) notes.push(editNote(file, `the previous file is kept as ${backup}`));
      }
      saveJournal(receipt, journal);
      if (!checkRelease(dest, digest, runtime, installerFiles)) {
        fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o755 });
        fs.cpSync(runtime, stage, { recursive: true, errorOnExist: true, force: false, filter: (from) => path.basename(from) !== IGNORED_RELEASE_NAME });
        for (const file of installerFiles) fs.cpSync(file, path.join(stage, path.basename(file)), { errorOnExist: true, force: false });
        settleTree(stage);
        if (treeDigest(stage) !== digest) throw new Error("staged release digest mismatch");
        onPhase("staged");
        fs.renameSync(stage, dest);
        syncDirectory(path.dirname(dest));
      }
      journal.status = "activating"; saveJournal(receipt, journal); onPhase("runtime-published");
      recordRollback(src, env, journal, receipt, recordDir, shim);
      onPhase("rollback-recorded");
      for (const [index, file] of files.entries()) {
        const current = activationState(home, file.path), entry = journal.files[index];
        if (file.createOnly && (entry.beforeHash !== null || current.bytes !== null)) {
          onPhase(`file-preserved-${index}`);
          continue;
        }
        if ((current.bytes === null ? null : hash(current.bytes)) !== entry.beforeHash || current.mode !== entry.beforeMode)
          throw new Error(`activation conflict: ${file.path}`);
        if (unchangedEntry(entry)) { onPhase(`file-${index}`); continue; }
        // Refused pre-activation edits are not ours to restore, even when they happen to
        // match the planned output. Journal write intent only after validating the backup.
        const folder = path.dirname(file.path);
        entry.createdFolder = !!file.plannedBefore && !lstatOrNull(folder);
        entry.intent = true; saveJournal(receipt, journal);
        // A new settings folder of a harness is private; the folders of this tool are for reading by everyone.
        fs.mkdirSync(folder, { recursive: true, mode: file.plannedBefore ? 0o700 : 0o755 });
        try {
          if (file.createOnly) writeFileAtomic(file.path, file.data, file.mode, { durable: true, exclusive: true, id });
          else replaceUnchanged(file.path, file.data, file.mode, id, { hash: entry.beforeHash, mode: entry.beforeMode });
        } catch (e) {
          const taken = file.createOnly && e.code === "EEXIST";
          if (!taken && !(e instanceof ChangedError)) throw e;
          entry.intent = false; saveJournal(receipt, journal);
          if (!taken) throw e;
          onPhase(`file-preserved-${index}`);
          continue;
        }
        onPhase(`file-${index}`);
      }
      // Also when the new file happens to be the packaged one: it is the user's, and a rollback leaves it.
      if (journal.files.some((entry) => entry.path === owned.policy && entry.createOnly && !entry.intent)) {
        keepPolicy();
        journal.policy = plan.policy;
      }
      ensureLayout(conf.internalRoot);
      const d = detect(conf, env);
      if (d.mode === "external") ensureLayout(conf.externalCache);
      else if (expected.mode === "external") notes.push(`the external drive is not used: ${d.reason}`);
      onPhase("layout-ready");
      saveJournal(receipt, { ...journal, status: "committed", completedAt: new Date().toISOString() });
      return { ...plan, status: "committed", receipt, rollbackRecord: journal.rollbackRecord, mode: d.mode, notes };
    } catch (e) {
      journal.error = e.message;
      // A failed or interrupted staging copy leaves only this private folder; remove it if it never became the release.
      try { if (lstatOrNull(stage)?.isDirectory()) fs.rmSync(stage, { recursive: true, force: true }); } catch { /* best effort */ }
      throw new Error(undoFailedInstall(e.message, journal, dir, env));
    }
  });
}

// Puts the files back after a failed install and returns the message for the user: whether anything is left to do. The
// disk may be full, so no write in here may hide the cause.
function undoFailedInstall(cause, journal, dir, env) {
  const receipt = path.join(dir, "receipt.json"), failed = `install failed: ${cause}. `;
  let result;
  try { result = restore(journal, dir, env); } catch (e) {
    journal.status = "recovery-required"; journal.recoveryError = e.message;
    try { saveJournal(receipt, journal); } catch { /* the last receipt that was saved still blocks the next install */ }
    if (!lstatOrNull(receipt)) return `${failed}No active file was changed; nothing else to do`;
    return `${failed}Restoring your previous files failed too: ${e.message}. Some active files may be the new ones. `
      + `Repair the cause, then run ${recoverCommand(env, journal.id)}. Receipt: ${receipt}`;
  }
  const details = result.notes.length ? ` Details: ${result.notes.join("; ")}.` : "";
  if (!result.conflicts.length) return `${failed}Your previous files are active again; nothing else to do.${details} Receipt: ${receipt}`;
  return `${failed}Your previous files are active again, but some are ${unresolved(env, journal.id, result.conflicts)}.${details} Receipt: ${receipt}`;
}

// Installer locks. install.lock serialises installer runs and
// install-recovery.lock is its guard. The installer releases each lock it holds by owner release inside withLock
// (Removal rule, contract 1: own fd, own token, no guard, no probe), whatever the outcome. Every removal of a file
// this run did not create is a recovery (contract 2): it holds the inode's flock through a free probe (a live probe is
// refused whatever its pid says), holds install-recovery.lock for install.lock (nothing for the guard itself), needs
// the dead-pid proof and --recover for a legacy body, and unlinks through unlinkHeld after the inode, device and
// token re-check through the held fd. An empty, unparseable or unreadable body is refused by every route.
const INSTALL_LOCK = "install", INSTALL_GUARD = "install-recovery";
const installerLockPath = (env, name) => path.join(stateDir(env), `${name}.lock`);
function installerLog(env, line) { appendLog(logPath(env), line); console.error(`install.sh: ${line}`); }
function pidDead(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  try { process.kill(pid, 0); return false; } catch (e) { return e.code === "ESRCH" ? true : e.code === "EPERM" ? false : null; }
}
const liveRefusal = (name, explicit) => name === INSTALL_GUARD ? "another recovery is active; retry later; no files changed"
  : explicit ? "installer may still be alive; refusing recovery" : "install lock busy; no files changed";
const field = (v) => (v === undefined || v === null || v === "" ? "null" : String(v));
const recoveryLine = (name, proof, o) => `${name}.lock ${proof}; owner pid ${field(o.pid)} token ${o.token} acquiredAt ${field(o.acquiredAt)}`;
// A run that still finds the lock held logs `install.lock busy: owner <live|exited|legacy|unreadable> pid <p>` for
// install.lock, or `install.lock busy: guard <live|legacy|unreadable>` when install-recovery.lock blocks it. `owner` is
// the body of the file classified (null when unreadable).
function logBusy(env, name, cls, owner) {
  if (name === INSTALL_GUARD) installerLog(env, `${INSTALL_LOCK}.lock busy: guard ${cls === "exited" ? "live" : cls}`);
  else installerLog(env, `${INSTALL_LOCK}.lock busy: owner ${cls} pid ${field(owner?.pid)}`);
}
// Classifies a file this process holds no flock on (a separate probe; it unlinks nothing). A free format-2 file is
// `exited`; a guard that is still in the way after its retry was lost to another recoverer and is reported `live`.
function classifyHeld(file) {
  const probe = probeLock(file);
  if (probe.state === "live") return { cls: "live", owner: readJsonOrNull(file) };
  if (probe.state === "absent") return { cls: "exited", owner: null };
  if (probe.state !== "free") return { cls: "unreadable", owner: null };
  try {
    let text;
    try { text = readHeldBody(probe.fd); } catch { return { cls: "unreadable", owner: null }; }
    const owner = parseBody(text);
    if (!owner) return { cls: "unreadable", owner: null };
    return { cls: owner.lockFormat === 2 ? "exited" : "legacy", owner };
  } finally { fs.closeSync(probe.fd); }
}
// Complete body: an owner record only when readHeldBody returned the whole file and that text is
// one JSON object with a non-empty string token; null for an empty, unparseable, incomplete or tokenless body.
function parseBody(text) {
  if (typeof text !== "string") return null;
  try { const o = JSON.parse(text); return o && typeof o === "object" && !Array.isArray(o) && typeof o.token === "string" && o.token ? o : null; } catch { return null; }
}
const errText = (e) => [e?.syscall, e?.code || e?.message].filter(Boolean).join(" ");
const lockAdvice = (file) => `: ${file}; when no installer is running, move this file to the Trash and run the command again`;
// Returns "recovered" or "absent"; throws the refusal (logged with its busy record) and leaves the file on its inode.
function recoverInstallerLock(env, name, { explicit }) {
  const file = installerLockPath(env, name), probe = probeLock(file);
  const refuse = (why, message, busy) => {
    installerLog(env, `${name}.lock recovery refused: ${why}`);
    const b = typeof busy === "function" ? busy() : busy;
    logBusy(env, name, b.cls, b.owner);
    return new Error(message);
  };
  if (probe.state === "absent") return "absent";
  if (probe.state === "live") throw refuse("owner live (lock held)", liveRefusal(name, explicit), { cls: "live", owner: readJsonOrNull(file) });
  if (probe.state !== "free") throw refuse(`unreadable (${probe.reason})`, `cannot read ${name}.lock (${probe.reason}); inspect manually; no files changed${lockAdvice(file)}`, { cls: "unreadable", owner: null });
  try {
    let text;
    try { text = readHeldBody(probe.fd); } catch (e) {
      throw refuse(`unreadable (${errText(e)})`, `cannot read ${name}.lock (${errText(e)}); inspect manually; no files changed${lockAdvice(file)}`, { cls: "unreadable", owner: null });
    }
    const owner = parseBody(text);
    if (!owner)
      throw refuse("empty or unparseable body", `cannot verify old ${name}.lock owner; inspect manually; no files changed${lockAdvice(file)}`, { cls: "unreadable", owner: null });
    let line;
    if (owner.lockFormat === 2) line = recoveryLine(name, "reclaimed: owner exited (lock free)", owner);
    else {
      const legacy = { cls: "legacy", owner };
      if (!explicit) throw refuse(`owner legacy pid ${owner.pid}`, `${name}.lock has a legacy owner (pid ${owner.pid}); only install.sh --recover ID recovers it; no files changed: ${file}`, legacy);
      const dead = pidDead(owner.pid);
      if (dead === false) throw refuse(`owner legacy pid ${owner.pid} alive`, liveRefusal(name, true), legacy);
      if (dead !== true) throw refuse(`owner legacy pid ${owner.pid} unverifiable`, `cannot verify old ${name}.lock owner; inspect manually; no files changed${lockAdvice(file)}`, legacy);
      line = recoveryLine(name, "recovered explicitly (owner dead)", owner);
    }
    testStop("reclaim:before-unlink");
    // The re-check reads the complete body through the held fd; it runs only while the path still names the probed
    // inode, and records what it observed when it fails.
    let changed = null;
    const same = () => {
      let now;
      try { now = readHeldBody(probe.fd); } catch (e) { changed = { why: `unreadable (${errText(e)})`, busy: { cls: "unreadable", owner: null } }; return false; }
      const o = parseBody(now);
      if (!o) changed = { why: "empty or unparseable body", busy: { cls: "unreadable", owner: null } };
      else if (o.token !== owner.token) changed = { why: `token ${o.token}`, busy: { cls: o.lockFormat === 2 ? "exited" : "legacy", owner: o } };
      return !changed;
    };
    let removed;
    try { removed = unlinkHeld(file, probe.fd, same); } catch (e) {
      throw refuse(`cannot remove (${errText(e)}); owner pid ${owner.pid} token ${owner.token}`, `cannot remove ${name}.lock (${errText(e)}); inspect manually; no files changed${lockAdvice(file)}`, { cls: owner.lockFormat === 2 ? "exited" : "legacy", owner });
    }
    // The same inode, whose body changed while this fd held its flock: probing it now would read this fd's own flock as
    // live, so the busy record names what the re-check read.
    if (!removed && changed)
      throw refuse(`body changed between probe and unlink: ${changed.why}; owner pid ${owner.pid} token ${owner.token}`, `cannot verify old ${name}.lock owner; inspect manually; no files changed${lockAdvice(file)}`, changed.busy);
    // A replacement is another inode, so probing it does not conflict with the flock this fd holds on the old one.
    if (!removed)
      throw refuse(`replaced between probe and unlink; owner pid ${owner.pid} token ${owner.token}`, `${name}.lock was replaced during recovery and left; no files changed`, () => classifyHeld(file));
    installerLog(env, line);
    return "recovered";
  } finally { fs.closeSync(probe.fd); }
}
const unsupportedError = (name, reason) => new Error(`${name}.lock unsupported: ${reason}; no files changed`);
// Interface 1, Supported state filesystem: checked before any installer lock is recovered or created, so an
// unsupported state volume refuses with nothing unlinked. Only Darwin can take or recover a flock (probeLock reads
// unreadable and withLock refuses elsewhere; the Linux test substitute cannot be installed on Darwin).
function requireStateFs(env) {
  if (process.platform !== "darwin") return;
  const dir = stateDir(env);
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  const check = stateFsSupported(dir, env);
  if (!check.supported) throw unsupportedError(INSTALL_LOCK, check.reason);
}
// install-recovery.lock first: a stranded guard is recovered under its own flock before anything else.
function recoverStrandedGuard(env, { explicit }) {
  if (lstatOrNull(installerLockPath(env, INSTALL_GUARD))) recoverInstallerLock(env, INSTALL_GUARD, { explicit });
}
// Runs fn holding install-recovery.lock; a guard that appeared meanwhile is recovered and acquisition retried once.
function withInstallGuard(env, { explicit }, fn) {
  const guard = installerLockPath(env, INSTALL_GUARD);
  let g = withLock(guard, fn);
  if (g.locked && !g.unsupported) { recoverInstallerLock(env, INSTALL_GUARD, { explicit }); g = withLock(guard, fn); }
  if (g.unsupported) throw unsupportedError(INSTALL_GUARD, g.unsupported);
  if (g.locked) {
    const b = classifyHeld(guard); logBusy(env, INSTALL_GUARD, b.cls, b.owner);
    throw new Error("another recovery is active or needs inspection; no files changed");
  }
  return g.result;
}
// Runs fn holding install.lock; a held lock is recovered under install-recovery.lock and acquisition retried once.
function withInstallLock(env, { explicit }, fn) {
  const lock = installerLockPath(env, INSTALL_LOCK);
  let r = withLock(lock, fn);
  if (r.locked && !r.unsupported) {
    withInstallGuard(env, { explicit }, () => recoverInstallerLock(env, INSTALL_LOCK, { explicit }));
    r = withLock(lock, fn);
  }
  if (r.unsupported) throw unsupportedError(INSTALL_LOCK, r.unsupported);
  if (r.locked) {
    const b = classifyHeld(lock); logBusy(env, INSTALL_LOCK, b.cls, b.owner);
    throw new Error(explicit ? "another installer started; retry recovery later" : "install lock busy or requires explicit recovery; no files changed");
  }
  return r.result;
}

// A run killed while staging leaves `<release>.installing-<id>` beside the runtime releases. Locked recovery removes
// that transaction's folder, and only a plain directory at exactly that path inside the expected runtime root.
function removeStage(journal, env) {
  if (!/^\d+\.\d+\.\d+$/.test(String(journal.version)) || !/^[A-Za-z0-9-]+$/.test(String(journal.id))) return;
  const releases = path.join(homeDir(env), "dev", "machine", "runtime", "clean-development");
  if (!safeDirectory(homeDir(env), releases)) return;
  const stage = path.join(releases, `${journal.version}.installing-${journal.id}`), st = lstatOrNull(stage);
  if (st?.isDirectory() && !st.isSymbolicLink()) fs.rmSync(stage, { recursive: true, force: true });
}

// The release that the transaction replaced, or null.
function previousRelease(journal, dir, env) {
  const entry = journal.files.find(({ path: file }) => file === ownedFiles(env).shim);
  if (!entry?.beforeHash) return null;
  try { return shimRelease(fs.readFileSync(unchangedEntry(entry) ? entry.path : path.join(dir, "files", String(entry.index)), "utf8")); }
  catch { return null; /* restore() names a missing backup */ }
}
// What the release that is active again says about the present storage.conf. It may be older than some of the keys.
function policyNotes(release, env) {
  const conf = path.join(release, "lib", "conf.mjs");
  if (!lstatOrNull(conf)) return [];
  const script = "const { loadConf } = await import(process.argv[1]); process.stdout.write(JSON.stringify(loadConf(process.env).errors));";
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script, pathToFileURL(conf).href], { env: cleanEnv(env), encoding: "utf8", timeout: CHILD_TIMEOUT });
  let errors = [];
  try { errors = JSON.parse(r.stdout); } catch { /* that release cannot be asked */ }
  return errors.length ? [`release ${path.basename(release)} refuses your storage.conf (${errors.join("; ")}); until you correct that, it uses the internal disk only and cleans up nothing`] : [];
}

function recover(id, env, { acceptCurrent = false, rollback = false } = {}) {
  if (!/^[A-Za-z0-9-]+$/.test(id)) throw new Error("invalid transaction ID");
  const dir = path.join(receiptsDir(env), id), file = path.join(dir, "receipt.json");
  const readJournal = () => {
    const found = readReceipt(dir), journal = found?.receipt;
    if (found?.problem) throw new Error(damagedReceipt(found));
    const resumable = rollback ? ["committed", "rolling-back"].includes(journal?.status) : !FINISHED.includes(journal?.status);
    if (journal?.id === id && resumable) return journal;
    if (journal?.id === id && !FINISHED.includes(journal.status))
      throw new Error(`transaction ${id} is not finished (${journal.status}); run ${recoverCommand(env, id)}, with --accept-current to keep files that you have edited`);
    throw new Error(rollback ? "no committed transaction with that ID" : "no unfinished transaction with that ID");
  };
  // Rolling back an install below a newer one would restore only the files that the newer one left alone.
  const refuseBelowLater = () => {
    const later = receipts(env).filter((found) => found.id > id && !["rolled-back", "recovered-preserving-conflicts"].includes(found.receipt?.status)).at(-1);
    if (later?.problem) throw new Error(`${damagedReceipt(later)}; no files changed`);
    if (later?.receipt.status === "committed") throw new Error(`a later install is still committed; roll back ${later.id} first; no files changed`);
    if (later) throw new Error(`a later install is unfinished (${later.receipt.status}); recover ${later.id} first; no files changed`);
  };
  readJournal();
  refuseRoot();
  requireStateFs(env);
  recoverStrandedGuard(env, { explicit: true });
  return withInstallGuard(env, { explicit: true }, () => {
    recoverInstallerLock(env, INSTALL_LOCK, { explicit: true });
    const lock = installerLockPath(env, INSTALL_LOCK);
    const r = withLock(lock, () => {
      const journal = readJournal(), previous = previousRelease(journal, dir, env);
      if (rollback) refuseBelowLater();
      if (rollback && previous && !lstatOrNull(previous)?.isDirectory())
        throw new Error(`the previous release is no longer there: ${previous}; no files changed. Put that folder back, or run the installer of that release to return to it`);
      let result;
      try { result = restore(journal, dir, env, { acceptCurrent }); }
      catch (e) { throw new Error(`${e.message}. Some files may not be restored yet; repair the cause, then run ${recoverCommand(env, id)}`); }
      if (previous && !result.conflicts.length) result.notes.push(...policyNotes(previous, env));
      try { removeStage(journal, env); } catch (e) { installerLog(env, `staging folder removal failed: ${e.message}`); }
      return result;
    });
    if (r.unsupported) throw unsupportedError(INSTALL_LOCK, r.unsupported);
    if (r.locked) {
      const b = classifyHeld(lock); logBusy(env, INSTALL_LOCK, b.cls, b.owner);
      throw new Error("another installer started; retry recovery later");
    }
    return { ...r.result, id, receipt: file };
  });
}

// As root the files it writes would belong to root, and the user's harness could no longer change its own settings.
function refuseRoot() {
  if (process.geteuid?.() === 0) throw new Error("do not run this as root; run it again without sudo (nothing was changed)");
}
// Node resolves links in import.meta.url but not in argv, and HOME can lie below a link.
function startedDirectly() {
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(SELF); } catch { return false; }
}
if (startedDirectly()) {
  const say = (line) => console.error(`install.sh: ${line}`);
  try {
    const o = options(process.argv.slice(2)), env = process.env;
    if (o.help) console.log("usage: install.sh [--dry-run] [--config [--replace-config]] [--harness claude|codex]... [--record-dir DIR] | --recover TRANSACTION_ID [--accept-current] | --rollback TRANSACTION_ID");
    else {
      if (!o.rollback && !o.recover) refuseRoot();
      const { id, ...result } = o.rollback ? recover(o.rollback, env, { rollback: true })
        : o.recover ? recover(o.recover, env, { acceptCurrent: o.acceptCurrent }) : installPackage(path.dirname(SELF), env, o);
      console.log(JSON.stringify(result, null, 2));
      for (const note of result.notes) say(note);
      // Half restored is not a success, whoever only looks at the exit code.
      if (result.status === "recovery-required") { say(unresolved(env, id, result.conflicts)); process.exitCode = 1; }
    }
  } catch (e) { say(e.message); process.exitCode = e instanceof UsageError ? 2 : 1; }
}
