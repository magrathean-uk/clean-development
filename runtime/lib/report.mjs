// Read-only storage inventory. No session registration, probes or cached measurements.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { homeDir, loadConf, stateDir, VERSION } from "./conf.mjs";
import { detect, freeBytes, workRoot } from "./storage.mjs";
import { formatBytes, formatRows } from "./format.mjs";

export const inside = (root, item) => item === root || item.startsWith(root + path.sep);

// Resolve existing ancestors too, so a missing leaf under a redirected cache is still checked.
export function realPath(item) {
  const absolute = path.resolve(item);
  try { return fs.realpathSync(absolute); } catch (e) {
    if (e.code !== "ENOENT") throw e;
    const parent = path.dirname(absolute);
    if (parent === absolute) throw e;
    return path.join(realPath(parent), path.basename(absolute));
  }
}

export class BudgetError extends Error {
  constructor(reason) { super(`over budget: ${reason}`); this.reason = reason; }
}

function directoryNames(item, deadline) {
  const dir = fs.opendirSync(item);
  const names = [];
  try {
    while (performance.now() < deadline) {
      const entry = dir.readSync();
      if (entry === null) return names;
      names.push(entry.name);
    }
    throw new BudgetError("time");
  } finally { dir.closeSync(); }
}

// marker: also report whether any entry below item has that name (the result then carries a `marked` flag).
// ignored: a name predicate; matching entries below item are not read, only flagged (`ignored`).
// budget: { maxEntries, deadline, boundDirectoryReads }; exceeding a limit throws BudgetError.
// lenient: skip entries below item that have vanished or stopped being folders, and count those that access rules forbid reading (the result
// then carries `unreadable`). Every other error, and any error on item itself, still throws.
export function walk(item, marker, ignored, budget, { lenient = false } = {}) {
  let bytes = 0, count = 0, newest = 0, marked = false, skipped = false, unreadable = 0;
  const maxEntries = budget?.maxEntries ?? Infinity, deadline = budget?.deadline ?? Infinity;
  const boundDirectoryReads = budget?.boundDirectoryReads;
  function tolerate(p, e) {
    if (!lenient || p === item || !["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(e.code)) throw e;
    if (e.code === "EACCES" || e.code === "EPERM") unreadable++;
  }
  function visit(p) {
    if (boundDirectoryReads && performance.now() >= deadline) throw new BudgetError("time");
    let stat;
    try { stat = fs.lstatSync(p); } catch (e) { tolerate(p, e); return; }
    if (marker && path.basename(p) === marker) marked = true;
    count++;
    // Sample the clock during traversal; report also bounds directory enumeration.
    if (count > maxEntries) throw new BudgetError("entries");
    if ((count & 255) === 0 && performance.now() > deadline) throw new BudgetError("time");
    newest = Math.max(newest, stat.mtimeMs, stat.ctimeMs);
    if (stat.isDirectory()) {
      // Close the directory before descending so deep trees don't consume one descriptor per level.
      let names;
      try { names = boundDirectoryReads ? directoryNames(p, deadline) : fs.readdirSync(p).sort(); }
      catch (e) { tolerate(p, e); return; }
      for (const name of names) {
        if (ignored?.(name)) { skipped = true; continue; }
        visit(path.join(p, name));
      }
    } else bytes += stat.size;
  }
  visit(item);
  return { bytes, count, newest, ...(marker && { marked, ignored: skipped }), ...(lenient && { unreadable }) };
}

export function context(env = process.env) {
  const conf = loadConf(env);
  const detected = detect(conf, env, { probe: false, create: false });
  return { conf, home: homeDir(env), mode: detected.mode, root: detected.root, mounted: detected.mounted,
    reason: detected.reason, work: workRoot(conf, detected.mode, env) };
}

const CACHE_VARIABLES = [
  "DEVCACHE", "CLEAN_DEVELOPMENT_ROOT", "CLEAN_DEVELOPMENT_CACHE_ROOT", "CLEAN_DEVELOPMENT_BUILD_ROOT",
  "CLEAN_DEVELOPMENT_SCRATCH_ROOT", "CLEAN_DEV_BUILDS", "CLEAN_DEV_SCRATCH", "XCODE_DERIVED_DATA_PATH",
  "DEVLIBRARY", "SWIFTPM_SHARED_CACHE", "CLANG_MODULE_CACHE_PATH", "HOMEBREW_CACHE", "XDG_CACHE_HOME",
  "GOCACHE", "GOMODCACHE", "BUN_INSTALL_CACHE_DIR", "pnpm_config_store_dir", "npm_config_cache",
  "YARN_CACHE_FOLDER", "UV_CACHE_DIR", "PIP_CACHE_DIR", "HF_HUB_CACHE", "HF_ASSETS_CACHE", "TORCH_HOME",
  "NUGET_PACKAGES", "PYTHONPYCACHEPREFIX", "PLAYWRIGHT_BROWSERS_PATH"
];

const KNOWN_CACHES = [
  ".npm", ".cache", ".bun/install/cache", ".gradle/caches", ".nuget/packages",
  "Library/Caches/Homebrew", "Library/Caches/pip", "Library/Caches/uv", "Library/Caches/Yarn",
  "Library/Caches/pnpm", "Library/Caches/go-build", "Library/Caches/ms-playwright",
  "go/pkg/mod", "Library/pnpm/store", "Library/Caches/org.swift.swiftpm",
  "Library/Developer/Xcode/DerivedData", "node_modules", "DerivedData", "npm", "pnpm", "yarn", "cache"
];

const DEFAULT_REPORT_BUDGET_S = 10;

function measurement(item, deadline) {
  try {
    if (performance.now() >= deadline) throw new BudgetError("time");
    // Size the target of a linked root, but keep the configured path as the label.
    const { unreadable, ...result } = walk(fs.realpathSync(item), undefined, undefined,
      { deadline, boundDirectoryReads: true }, { lenient: true });
    // A small walk or a single slow filesystem call may finish after the last periodic check.
    if (performance.now() >= deadline) throw new BudgetError("time");
    return { path: item, ...result, ...(unreadable && { error: `incomplete: ${unreadable} entries could not be read` }) };
  } catch (e) {
    return { path: item, bytes: null, error: e instanceof BudgetError ? "incomplete: report time budget reached" : e.code || e.message };
  }
}

// Same rule as machine/env.zsh: nonempty Claude ID wins, including when rejected. IDs need 12+ ASCII
// letters/digits/_/- and no lower- or uppercase placeholder token delimited by the ends, hyphens or underscores.
function agentShell(env) {
  const id = env.CLAUDE_CODE_SESSION_ID || env.CODEX_THREAD_ID || "";
  const placeholders = new Set("unset placeholder changeme dummy example stub undefined null none todo".split(" "));
  return id.length >= 12 && !/[^A-Za-z0-9_-]/.test(id) &&
    !id.split(/[-_]/).some((token) => (token === token.toLowerCase() || token === token.toUpperCase()) && placeholders.has(token.toLowerCase()));
}

function restartReasons(dir, inventory, count) {
  try {
    const file = path.join(dir, "homes-restarts.json");
    if (!fs.lstatSync(file).isFile()) return;
    const { inventorySha256, reasons } = JSON.parse(fs.readFileSync(file, "utf8"));
    if (inventorySha256 === createHash("sha256").update(inventory).digest("hex") &&
        Array.isArray(reasons) && reasons.length === count &&
        reasons.every((reason) => reason === "skill-text" || reason === "none")) return reasons;
  } catch { /* Restart metadata is optional. */ }
}

function agentHomes(env) {
  const dir = stateDir(env);
  let inventory;
  try { inventory = fs.readFileSync(path.join(dir, "homes.txt")); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
  const lines = inventory.toString("utf8").split(/\r?\n/).filter((line) => line.trim());
  const reasons = restartReasons(dir, inventory, lines.length);
  return lines.map((line, index) => {
    // Read fixed trailing columns so a home path can contain spaces.
    // Accept 1.0.0 rows until the next home refresh rewrites the inventory.
    const row = /^home (.+) (claude|codex) (\S+) ([a-f0-9]{12}|-) ([a-f0-9]{12}|-)( running-older)?(?: restart=(?:skill-text|none))?$/.exec(line);
    if (!row) throw new Error("invalid agent home inventory line");
    return { path: row[1], harness: row[2], version: row[3], hook: row[4], skill: row[5],
      runningOlder: !!row[6], restartReason: reasons?.[index] ?? "unknown" };
  });
}

export function report(env = process.env, { check = false } = {}) {
  const c = context(env), root = realPath(c.root), routing = [];
  const reason = c.mode === "internal" ? { reason: c.reason } : {};
  if (!env.DEVCACHE)
    routing.push({ name: "DEVCACHE", value: "", reason: "environment not loaded; source ~/dev/machine/env.zsh in this shell" });
  // A drive that is away is normal. A drive that is attached but cannot hold the cache needs attention.
  if (c.mounted && c.mode === "internal")
    routing.push({ name: "EXTERNAL_CACHE", value: c.conf.externalCache,
      reason: `drive attached but not usable, using internal storage: ${c.reason}` });
  for (const name of CACHE_VARIABLES) {
    if (!env[name]) continue;
    let ok = false;
    try { ok = path.isAbsolute(env[name]) && inside(root, realPath(env[name])); } catch { /* report unreadable paths */ }
    if (!ok) routing.push({ name, value: env[name], reason: "outside root" });
  }
  if (agentShell(env)) {
    const scratch = env.CLEAN_DEV_SCRATCH || (env.CLEAN_DEV_BUILDS && path.join(c.root, "scratch", path.basename(env.CLEAN_DEV_BUILDS)));
    let ok = false;
    try {
      const actual = env.TMPDIR && realPath(env.TMPDIR);
      const expected = scratch && realPath(path.join(scratch, "tmp"));
      ok = !!actual && path.isAbsolute(env.TMPDIR) && !!expected && inside(realPath(path.join(root, "scratch")), expected) && actual === expected;
    } catch { /* invalid or unreadable scratch */ }
    if (!ok) routing.push({ name: "TMPDIR", value: env.TMPDIR || "", reason: "outside agent scratch tmp" });
  }
  const homes = agentHomes(env);
  // The check path reads the small home inventory, but never scans or sizes storage.
  if (check)
    return { mode: c.mode, root: c.root, ...reason, drives: [], roots: [], routing, caches: [], homes, errors: c.conf.errors };
  const rawBudget = env.CLEAN_DEV_REPORT_BUDGET_S;
  const seconds = rawBudget === undefined || rawBudget === "" ? NaN : Number(rawBudget);
  const budgetMs = seconds * 1000;
  const deadline = performance.now() + (Number.isFinite(budgetMs) && budgetMs >= 0 ? budgetMs : DEFAULT_REPORT_BUDGET_S * 1000);
  const known = new Set();
  for (const base of [c.home, c.conf.mountPoint].filter(Boolean)) for (const relative of KNOWN_CACHES) {
    const item = path.join(base, relative);
    try {
      if (fs.lstatSync(item).isSymbolicLink() || inside(root, realPath(item))) continue;
      known.add(item);
    } catch { /* absent cache */ }
  }
  return { mode: c.mode, root: c.root, ...reason,
    drives: [{ name: "internal", path: c.home, free: freeBytes(c.home) },
      { name: "external", path: c.conf.mountPoint, free: c.mounted ? freeBytes(c.conf.mountPoint) : null }],
    roots: [measurement(c.conf.internalRoot, deadline), measurement(c.conf.externalCache, deadline)],
    routing, caches: [...known].sort().map((item) => measurement(item, deadline)), homes, errors: c.conf.errors };
}

export function reportText(result, { width } = {}) {
  const measurements = [
    ...result.drives.map((d) => ({ label: `${d.name} free`, value: `${formatBytes(d.free)} (${d.path})` })),
    ...result.roots.map((r) => ({ label: "root", value: `${formatBytes(r.bytes)}${r.error ? ` (${r.error})` : ""} (${r.path})` })),
    ...result.caches.map((r) => ({ label: "cache outside root", value: `${formatBytes(r.bytes)}${r.error ? ` (${r.error})` : ""} (${r.path})` }))
  ];
  return [`mode: ${result.mode}; root: ${result.root}`,
    ...(result.reason ? [`internal because: ${result.reason}`] : []),
    ...formatRows(measurements, { width }),
    ...result.routing.map((r) => `routing: ${r.name}=${r.value} (${r.reason})`),
    ...(result.homes.length ? [
      `agent homes: ${result.homes.filter((h) => h.version === VERSION).length}/${result.homes.length} current (${VERSION})`,
      ...result.homes.filter((h) => h.version !== VERSION || h.runningOlder).map((h) =>
        `  ${h.path}: ${h.version}${h.runningOlder ? " running-older" : ""}`),
      ...result.homes.map((h) => `restart ${h.path} ${h.restartReason}`)
    ] : []),
    ...result.errors.map((e) => `policy: ${e}`)].join("\n");
}
