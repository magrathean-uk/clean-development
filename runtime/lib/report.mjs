// Read-only storage inventory. No session registration, probes or cached measurements.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { stateDir, VERSION } from "./conf.mjs";
import { context, freeBytes } from "./storage.mjs";
import { BudgetError, directoryEntries, inside, lstatOrNull, realPath, walk } from "./fsutil.mjs";
import { formatBytes, formatRows, UNAVAILABLE, visible } from "./format.mjs";

// Every variable that env.zsh points into the cache root.
export const CACHE_VARIABLES = [
  "DEVCACHE", "CLEAN_DEVELOPMENT_ROOT", "CLEAN_DEVELOPMENT_CACHE_ROOT", "CLEAN_DEVELOPMENT_BUILD_ROOT",
  "CLEAN_DEVELOPMENT_SCRATCH_ROOT", "CLEAN_DEV_BUILDS", "CLEAN_DEV_SCRATCH", "XCODE_DERIVED_DATA_PATH",
  "DEVLIBRARY", "SWIFTPM_SHARED_CACHE", "CLANG_MODULE_CACHE_PATH", "HOMEBREW_CACHE", "XDG_CACHE_HOME",
  "GOCACHE", "GOMODCACHE", "BUN_INSTALL_CACHE_DIR", "pnpm_config_store_dir", "npm_config_cache",
  "YARN_CACHE_FOLDER", "UV_CACHE_DIR", "PIP_CACHE_DIR", "HF_HUB_CACHE", "HF_ASSETS_CACHE", "TORCH_HOME",
  "NUGET_PACKAGES", "PYTHONPYCACHEPREFIX", "PLAYWRIGHT_BROWSERS_PATH"
];

// Where a tool keeps the cache of a routed variable when nothing routes it, below the home folder on macOS. An empty list:
// there is no such folder of its own (clang uses the temporary area that macOS clears, Python writes beside the source).
export const DEFAULT_LOCATIONS = {
  XCODE_DERIVED_DATA_PATH: ["Library/Developer/Xcode/DerivedData"], DEVLIBRARY: [],
  SWIFTPM_SHARED_CACHE: ["Library/Caches/org.swift.swiftpm"], CLANG_MODULE_CACHE_PATH: [],
  HOMEBREW_CACHE: ["Library/Caches/Homebrew"], XDG_CACHE_HOME: [".cache"],
  GOCACHE: ["Library/Caches/go-build"], GOMODCACHE: ["go/pkg/mod"], BUN_INSTALL_CACHE_DIR: [".bun/install/cache"],
  pnpm_config_store_dir: ["Library/pnpm/store", "Library/Caches/pnpm"], npm_config_cache: [".npm"],
  YARN_CACHE_FOLDER: ["Library/Caches/Yarn"], UV_CACHE_DIR: [".cache", "Library/Caches/uv"],
  PIP_CACHE_DIR: ["Library/Caches/pip"], HF_HUB_CACHE: [".cache"], HF_ASSETS_CACHE: [".cache"], TORCH_HOME: [".cache"],
  NUGET_PACKAGES: [".nuget/packages"], PYTHONPYCACHEPREFIX: [], PLAYWRIGHT_BROWSERS_PATH: ["Library/Caches/ms-playwright"]
};
// Those, and folders that end up in the home folder or at the top of the drive by mistake or by an older set-up.
const KNOWN_CACHES = [...new Set([...Object.values(DEFAULT_LOCATIONS).flat(),
  ".gradle/caches", "node_modules", "DerivedData", "npm", "pnpm", "yarn", "cache"])];

const DEFAULT_REPORT_BUDGET_S = 10;
const OVER_BUDGET = "incomplete: report time budget reached";
const SESSION_FOLDER = /^[cx]-[A-Za-z0-9_-]{12}$/, SESSION_IDLE_DAYS = 14;

// For the text; the JSON keeps the codes.
const ERROR_WORDS = { ENOENT: "not found", EACCES: "no permission", EPERM: "not permitted", EROFS: "read-only" };

const STALE = "outside root; set when this shell started, a new shell sets it again";
const OVERRIDE = "outside root; set outside env.zsh, in a start-up file or by a parent process";

const realOrNull = (item) => { try { return realPath(item); } catch { return null; } };

// A walk that leaves out the storage roots inside item: the report measures those on their own. It can take several walks,
// which share `linked`, so that a hard-linked file counts once in the whole measurement.
function sizeWithout(item, roots, deadline, linked = new Set()) {
  const inner = roots.filter((root) => inside(item, root));
  if (!inner.length) return walk(item, { deadline, boundDirectoryReads: true, lenient: true, linked });
  if (performance.now() >= deadline) throw new BudgetError("time", { bytes: 0, allocated: 0, count: 0, newest: 0 });
  const st = fs.lstatSync(item);
  const total = { bytes: 0, allocated: st.blocks * 512, count: 1, newest: Math.max(st.mtimeMs, st.ctimeMs), unreadable: 0 };
  const add = (part) => {
    for (const key of ["bytes", "allocated", "count", "unreadable"]) total[key] += part[key] ?? 0;
    total.newest = Math.max(total.newest, part.newest);
  };
  for (const name of fs.readdirSync(item)) {
    const child = path.join(item, name);
    if (inner.includes(child)) continue;
    try { add(sizeWithout(child, inner, deadline, linked)); } catch (e) {
      if (e instanceof BudgetError) { add(e.partial); throw new BudgetError(e.reason, total); }
      if (e.code === "EACCES" || e.code === "EPERM") total.unreadable++;
      else if (e.code !== "ENOENT" && e.code !== "ENOTDIR") throw e;
    }
  }
  return total;
}

// row holds the configured path as the label; real is the folder to size. What was counted when the time ran out is kept
// as a lower bound; a walk that had not begun says nothing about the size.
function measurement(row, real, deadline, roots = []) {
  try {
    const { unreadable, ...size } = sizeWithout(real ?? fs.realpathSync(row.path), roots, deadline);
    return { ...row, ...size, ...(unreadable && { error: `incomplete: ${unreadable} entries could not be read` }) };
  } catch (e) {
    if (!(e instanceof BudgetError)) return { ...row, bytes: null, error: e.code || e.message };
    const { bytes, allocated, count } = e.partial;
    return count ? { ...row, bytes, allocated, count, error: OVER_BUDGET } : { ...row, bytes: null, error: OVER_BUDGET };
  }
}

// The known cache folders outside both storage roots. A link counts by where it leads.
function escapedCaches(c, roots) {
  const found = [], seen = new Set();
  for (const base of [c.home, c.conf.mountPoint].filter(Boolean)) for (const relative of KNOWN_CACHES) {
    const item = path.join(base, relative);
    try {
      const link = fs.lstatSync(item).isSymbolicLink(), real = realPath(item);
      if (seen.has(real) || roots.some((root) => inside(root, real))) continue;
      seen.add(real);
      const without = roots.filter((root) => inside(real, root));
      found.push({ row: { path: item, ...(link && { target: real }), ...(without.length && { without }) }, real });
    } catch (e) {
      if (e.code !== "ENOENT" && e.code !== "ENOTDIR") found.push({ row: { path: item, bytes: null, error: e.code || e.message } });
    }
  }
  return found.sort((a, b) => (a.row.path < b.row.path ? -1 : 1));
}

// Build and scratch folders of agent sessions that have not changed for a while. Nothing records the end of a session, so
// cleanup never offers them; the report says what they take. A folder that could not be read to the end is not counted.
function idleSessions(roots, own, deadline) {
  const sum = { count: 0, bytes: 0, allocated: 0, oldest: null }, cutoff = Date.now() - SESSION_IDLE_DAYS * 86400000;
  const linked = new Set();
  let unread = 0;
  const attempt = (read) => {
    try { return read(); } catch (e) {
      if (e instanceof BudgetError) throw e;
      if (e.code !== "ENOENT" && e.code !== "ENOTDIR") unread++;
      return null;
    }
  };
  try {
    for (const root of roots) for (const kind of ["scratch", "builds"]) {
      const dir = path.join(root, kind);
      for (const entry of attempt(() => directoryEntries(dir, deadline)) ?? []) {
        if (!entry.isDirectory() || !SESSION_FOLDER.test(entry.name) || entry.name === own) continue;
        // A folder that is not counted must not take a shared file away from one that is.
        const files = new Set(), seen = { has: (file) => linked.has(file) || files.has(file), add: (file) => files.add(file) };
        const size = attempt(() => walk(path.join(dir, entry.name),
          { deadline, boundDirectoryReads: true, lenient: true, newerThan: cutoff, linked: seen }));
        if (!size || size.recent) continue;
        if (size.unreadable) { unread++; continue; }
        for (const file of files) linked.add(file);
        sum.count++; sum.bytes += size.bytes; sum.allocated += size.allocated;
        sum.oldest = Math.min(sum.oldest ?? Infinity, size.newest);
      }
    }
  } catch (e) {
    if (!(e instanceof BudgetError)) throw e;
    return { ...sum, error: OVER_BUDGET };
  }
  return { ...sum, ...(unread && { error: `incomplete: ${unread} folders could not be read` }) };
}

// Same rule as machine/env.zsh: nonempty Claude ID wins, including when rejected. IDs need 12+ ASCII
// letters/digits/_/- and no lower- or uppercase placeholder token delimited by the ends, hyphens or underscores.
// Returns the variable with the session's folder name (key) or why the ID was rejected; null in a terminal.
function agentSession(env) {
  const claude = !!env.CLAUDE_CODE_SESSION_ID, id = env.CLAUDE_CODE_SESSION_ID || env.CODEX_THREAD_ID;
  if (!id) return null;
  const name = claude ? "CLAUDE_CODE_SESSION_ID" : "CODEX_THREAD_ID";
  const placeholders = new Set("unset placeholder changeme dummy example stub undefined null none todo".split(" "));
  if (id.split(/[-_]/).some((token) => (token === token.toLowerCase() || token === token.toUpperCase()) && placeholders.has(token.toLowerCase())))
    return { name, rejected: "placeholder value" };
  if (/[^A-Za-z0-9_-]/.test(id)) return { name, rejected: "non-ASCII or invalid character" };
  if (id.length < 12) return { name, rejected: "shorter than 12 characters" };
  return { name, key: `${claude ? "c" : "x"}-${id.slice(-12)}` };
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

// Valid rows and what is wrong with the rest: the inventory is optional, so a bad line never costs the report.
function agentHomes(env) {
  const dir = stateDir(env), file = path.join(dir, "homes.txt"), homes = [], bad = [];
  let inventory;
  try { inventory = fs.readFileSync(file); }
  catch (e) { return { homes, warnings: e.code === "ENOENT" ? [] : [`${file} cannot be read (${e.code || e.message}); agent homes are not listed`] }; }
  const lines = inventory.toString("utf8").split(/\r?\n/).map((line, index) => ({ line, number: index + 1 })).filter(({ line }) => line.trim());
  const reasons = restartReasons(dir, inventory, lines.length);
  lines.forEach(({ line, number }, index) => {
    // Read fixed trailing columns so a home path can contain spaces.
    // Accept 1.0.0 rows until the next home refresh rewrites the inventory.
    const row = /^home (.+) (claude|codex) (\S+) ([a-f0-9]{12}|-) ([a-f0-9]{12}|-)( running-older)?(?: restart=(?:skill-text|none))?$/.exec(line);
    if (!row) { bad.push(number); return; }
    homes.push({ path: row[1], harness: row[2], version: row[3], hook: row[4], skill: row[5],
      runningOlder: !!row[6], restartReason: reasons?.[index] ?? "unknown" });
  });
  return { homes, warnings: bad.length ? [`${file} line ${bad.join(", ")}: not a valid agent home row, left out`] : [] };
}

// Why a folder can be neither used nor created, or null. A missing folder is fine when its nearest existing parent can
// hold it. This asks access(2) only, because the report writes nothing.
function folderProblem(folder) {
  for (let at = path.resolve(folder); ; at = path.dirname(at)) {
    let problem = null;
    try {
      if (!fs.statSync(at).isDirectory()) problem = "is not a folder";
      else fs.accessSync(at, fs.constants.W_OK | fs.constants.X_OK);
    } catch (e) {
      const missing = e.code === "ENOENT" || e.code === "ENOTDIR";
      if (missing && !lstatOrNull(at)?.isSymbolicLink() && at !== path.dirname(at)) continue;
      problem = missing ? "is a broken link" : `is not writable (${ERROR_WORDS[e.code] ?? e.code})`;
    }
    return problem && (at === path.resolve(folder) ? problem : `cannot be created: ${at} ${problem}`);
  }
}

// What env.zsh selected when this shell loaded it. The stamp is better than DEVCACHE, which may have been set again since.
function shellStart(env) {
  if (!env.DEVCACHE) return null;
  const stamp = /^(external|internal)\|(.*)\|[^|]*$/.exec(env.CLEAN_DEV_STAMP || "");
  return { mode: stamp?.[1] ?? env.CLEAN_DEV_MODE, root: stamp?.[2] ?? env.DEVCACHE };
}

function checkRouting(env, c, session) {
  const root = realOrNull(c.root) ?? c.root, routing = [], warnings = [], start = shellStart(env);
  const oldRoot = start && realOrNull(start.root);
  const stale = !!start && ((!!start.mode && start.mode !== c.mode) || (path.isAbsolute(start.root) && oldRoot !== root));
  if (stale) warnings.push(start.mode && start.mode !== c.mode
    ? `this shell was started in ${start.mode} mode, storage is now ${c.mode}; open a new shell`
    : `this shell was started with the cache root ${start.root}, which is now ${c.root}; open a new shell`);
  const add = (name, reason) => routing.push({ name, value: env[name] || "", reason });
  const outside = (real) => (stale && real && oldRoot && inside(oldRoot, real) ? STALE : OVERRIDE);
  if (!env.DEVCACHE) add("DEVCACHE", "environment not loaded; source ~/dev/machine/env.zsh in this shell");
  // A drive that is away is normal. A drive that is attached but cannot hold the cache needs attention.
  if (c.mounted && c.mode === "internal")
    routing.push({ name: "EXTERNAL_CACHE", value: c.conf.externalCache,
      reason: `drive attached but not usable, using internal storage: ${c.reason}` });
  const rootProblem = folderProblem(c.root);
  if (rootProblem) routing.push({ name: c.mode === "external" ? "EXTERNAL_CACHE" : "INTERNAL_ROOT", value: c.root, reason: rootProblem });
  for (const name of CACHE_VARIABLES) {
    if (!env[name]) continue;
    const real = path.isAbsolute(env[name]) ? realOrNull(env[name]) : null;
    // A path that cannot be resolved, because something on the way is closed or no folder, is judged as it is written.
    if (!(real ? inside(root, real) : inside(c.root, path.normalize(env[name])))) { add(name, outside(real)); continue; }
    // One row is enough for a root that cannot be used.
    const problem = rootProblem ? null : folderProblem(env[name]);
    if (problem) add(name, problem);
  }
  if (session?.key) {
    const own = (...parts) => path.join(c.root, ...parts), resolved = (item) => realOrNull(item) ?? path.resolve(item);
    for (const [name, expected] of [["CLEAN_DEV_SCRATCH", own("scratch", session.key)], ["CLEAN_DEV_BUILDS", own("builds", session.key)]]) {
      if (!env[name] || routing.some((r) => r.name === name)) continue;
      if (!inside(resolved(expected), resolved(env[name]))) add(name, `not this session's folder; expected ${expected}`);
    }
    const name = "TMPDIR", expected = own("scratch", session.key, "tmp");
    const actual = env.TMPDIR && path.isAbsolute(env.TMPDIR) ? resolved(env.TMPDIR) : null;
    if (actual !== resolved(expected))
      add(name, outside(actual) === STALE ? STALE : `not this session's temporary folder; expected ${expected}`);
  } else if (session) warnings.push(`${session.name} is set but rejected (${session.rejected}): this shell gets no scratch or build folder of its own${
    session.name === "CLAUDE_CODE_SESSION_ID" && env.CODEX_THREAD_ID ? ", and CODEX_THREAD_ID is not used while it is set" : ""}`);
  if (env.CLEAN_DEV_WORK && (!c.work || realOrNull(env.CLEAN_DEV_WORK) !== realOrNull(c.work)))
    add("CLEAN_DEV_WORK", c.work ? `the work root is now ${c.work}; open a new shell` : "no work root is usable now");
  if (env.CLEAN_DEV_VERSION && env.CLEAN_DEV_VERSION !== VERSION)
    warnings.push(`this shell loaded env.zsh of release ${env.CLEAN_DEV_VERSION}, the command is ${VERSION}; install.sh --config updates env.zsh, then open a new shell`);
  return { routing, warnings };
}

export function report(env = process.env, { check = false } = {}) {
  const c = context(env), session = agentSession(env);
  const { routing, warnings } = checkRouting(env, c, session), inventory = agentHomes(env);
  const result = { mode: c.mode, root: c.root, work: c.work, ...(c.mode === "internal" && { reason: c.reason }),
    drives: [], roots: [], routing, caches: [], sessions: null, homes: inventory.homes,
    warnings: [...warnings, ...c.conf.warnings, ...inventory.warnings], errors: [...c.conf.errors, ...c.conf.layoutErrors] };
  // The check path reads the small home inventory, but never scans or sizes storage.
  if (check) return result;
  result.drives = [{ name: "internal", path: c.home, free: freeBytes(c.home), mounted: true },
    { name: "external", path: c.conf.mountPoint, free: c.mounted ? freeBytes(c.conf.mountPoint) : null, mounted: c.mounted }];
  const configured = [c.conf.internalRoot, c.conf.externalCache], roots = configured.map((item) => realOrNull(item) ?? item);
  const found = escapedCaches(c, roots);
  const rawBudget = env.CLEAN_DEV_REPORT_BUDGET_S;
  const seconds = rawBudget === undefined || rawBudget === "" ? NaN : Number(rawBudget);
  const budgetMs = seconds * 1000;
  const end = performance.now() + (Number.isFinite(budgetMs) && budgetMs >= 0 ? budgetMs : DEFAULT_REPORT_BUDGET_S * 1000);
  // Each measurement may use an equal share of the time that is left, so that one large folder cannot take it all. The
  // roots come last: they are the largest and get whatever the others did not need.
  let left = found.length + 1 + configured.length;
  const share = () => { const now = performance.now(); return now + Math.max(0, end - now) / left--; };
  result.caches = found.map(({ row, real }) => { const deadline = share(); return row.error ? row : measurement(row, real, deadline, roots); });
  result.sessions = idleSessions(configured, session?.key, share());
  result.roots = configured.map((item, index) => measurement({ name: ["internal", "external"][index], path: item }, null, share()));
  return result;
}

// People see the space a folder takes on the disk; after an incomplete measurement that is a lower bound.
function sizeText(row) {
  if (row.bytes === null) {
    if (row.target && row.error === "ENOENT") return "broken link";
    return ERROR_WORDS[row.error] ?? `${UNAVAILABLE} (${row.error})`;
  }
  return row.error ? `at least ${formatBytes(row.allocated)} (${row.error})` : formatBytes(row.allocated);
}

export function reportText(result, { width } = {}) {
  const external = result.drives.find((d) => d.name === "external");
  const row = (label, value, place) => ({ label, value: visible(place ? `${value} (${place})` : value) });
  const measurements = [
    ...result.drives.map((d) => row(`${d.name} free`, d.mounted === false ? "not connected" : formatBytes(d.free), d.path)),
    ...result.roots.map((r) => row(`${r.name} cache`,
      r.name === "external" && external?.mounted === false && r.bytes === null ? "not connected" : sizeText(r), r.path)),
    ...result.caches.map((r) => row("cache outside root", sizeText(r),
      `${r.path}${r.target ? ` -> ${r.target}` : ""}${r.without ? `, without ${r.without.join(" and ")}` : ""}`))
  ];
  const { sessions } = result, stale = result.routing.filter((r) => r.reason === STALE);
  const overBudget = [...result.roots, ...result.caches, sessions].some((r) => r?.error === OVER_BUDGET);
  return [
    ...result.warnings.map((w) => `warning: ${w}`),
    `mode: ${result.mode}; root: ${result.root}`,
    ...(result.reason ? [`internal because: ${result.reason}`] : []),
    `work root: ${result.work ?? "none usable"}`
  ].map(visible).concat(formatRows(measurements, { width }), [
    ...(overBudget ? [`some measurements ran out of time; CLEAN_DEV_REPORT_BUDGET_S sets the seconds for all of them (default ${DEFAULT_REPORT_BUDGET_S})`] : []),
    ...(sessions?.count ? [
      `old agent folders: ${sessions.error ? "at least " : ""}${sessions.count} unchanged for ${SESSION_IDLE_DAYS} days, ${formatBytes(sessions.allocated)}, oldest ${
        new Date(sessions.oldest).toISOString().slice(0, 10)}${sessions.error ? ` (${sessions.error})` : ""}`,
      "  They are the c-... and x-... folders in scratch and builds of the cache roots. Cleanup never offers them, because",
      "  nothing proves that a session has ended. Remove them by hand when no session needs them."
    ] : sessions?.error ? [`old agent folders: none found (${sessions.error})`] : []),
    ...(stale.length ? [`routing: ${stale.map((r) => r.name).join(", ")} (${STALE})`] : []),
    ...result.routing.filter((r) => r.reason !== STALE).map((r) => `routing: ${r.name}=${r.value} (${r.reason})`),
    ...(result.homes.length ? [
      `agent homes: ${result.homes.filter((h) => h.version === VERSION).length}/${result.homes.length} current (${VERSION})`,
      ...result.homes.filter((h) => h.version !== VERSION || h.runningOlder).map((h) =>
        `  ${h.path}: ${h.version}${h.runningOlder ? " running-older" : ""}`),
      ...result.homes.map((h) => `restart ${h.path} ${h.restartReason}`)
    ] : []),
    ...result.errors.map((e) => `policy: ${e}`)].map(visible)).join("\n");
}
