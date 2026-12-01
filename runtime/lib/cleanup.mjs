// Read-only selection; explicit apply moves approved items to their own volume's Trash.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { BudgetError, context, inside, realPath, walk } from "./report.mjs";
import { freeBytes } from "./storage.mjs";
import { KEEP_MARKER, ignoreMatcher, keepFolders, markedKeep } from "./layout.mjs";
import { interpretConfig } from "./project.mjs";
import { formatBytes, formatRows } from "./format.mjs";

const DAY = 86400000;
const overlaps = (a, b) => inside(a, b) || inside(b, a);
const listId = (items) => createHash("sha256")
  .update(items.map((r) => `${r.path}\t${r.bytes}\t${r.count}\t${r.newest}`).join("\n")).digest("hex").slice(0, 12);
const DEFAULT_BUDGET_S = 300, CANDIDATE_BUDGET_MS = 60000, DEFAULT_MAX_ENTRIES = 500000;

// Whole-run budget in seconds: env CLEAN_DEV_CLEANUP_BUDGET_S (default 300); anything not a number >= 0 is the default.
export function budgetSeconds(env = process.env) {
  const raw = env.CLEAN_DEV_CLEANUP_BUDGET_S;
  const n = raw === undefined || raw === "" ? NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_BUDGET_S;
}
function maxEntries(env) {
  const n = Number(env.CLEAN_DEV_CLEANUP_MAX_ENTRIES);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_MAX_ENTRIES;
}
class Incomplete extends Error {}

// Keep each checkout name, including aliases, because a job's ownership is keyed by that name.
// Ignored names are dropped before anything below them is read.
function checkouts(parent, errors, ignored) {
  const found = [];
  try {
    for (const d of fs.readdirSync(parent, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      if (ignored?.(d.name)) continue;
      const dir = path.join(parent, d.name);
      try {
        if (!d.isDirectory() && !(d.isSymbolicLink() && fs.statSync(dir).isDirectory())) continue;
        found.push(dir);
      } catch { errors?.push(dir); }
    }
  } catch (e) { if (e.code !== "ENOENT") errors?.push(parent); }
  return found;
}

// Ignored names are dropped from the listing before anything below them is read.
function directories(parent, errors, ignored) {
  try {
    return fs.readdirSync(parent, { withFileTypes: true }).filter((d) => !ignored?.(d.name) && d.isDirectory())
      .map((d) => path.join(parent, d.name)).sort();
  } catch (e) {
    if (e.code !== "ENOENT") errors?.push(parent);
    return [];
  }
}

function authorityDirectories(c, ignored, tick) {
  const errors = [];
  const roots = [...new Set(["source", ...c.conf.devRepoDirs])].map((name) => path.join(c.home, "dev", name));
  const repos = roots.flatMap((dir) => { tick(); return checkouts(dir, errors, ignored); });
  const worktrees = c.work ? directories(path.join(c.work, "worktrees"), errors, ignored)
    .flatMap((dir) => { tick(); return directories(dir, errors, ignored); }) : [];
  return { repos, worktrees, errors };
}

function git(dir, args) {
  const r = spawnSync("git", ["--no-optional-locks", "-C", dir, ...args], {
    encoding: "utf8", timeout: 10000, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" }
  });
  return r.status === 0 ? r.stdout.trim() : null;
}

// git's own answer for a checkout's common dir (real path), or null.
function gitCommonDir(dir) {
  const out = git(dir, ["rev-parse", "--git-common-dir"]);
  try { return out ? realPath(path.resolve(dir, out)) : null; } catch { return null; }
}

function mergedCleanWorktree(dir) {
  try { if (!fs.lstatSync(path.join(dir, ".git")).isFile()) return false; } catch { return false; }
  const top = git(dir, ["rev-parse", "--show-toplevel"]);
  if (!top || realPath(top) !== realPath(dir) || git(dir, ["status", "--porcelain", "--untracked-files=normal"]) !== "") return false;
  let base = git(dir, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
  if (!base) {
    // Without a recorded remote default, accept only an unambiguous conventional local default.
    const defaults = ["refs/heads/main", "refs/heads/master"].filter((ref) => git(dir, ["show-ref", "--verify", ref]) !== null);
    if (defaults.length !== 1) return false;
    [base] = defaults;
  }
  return git(dir, ["merge-base", "--is-ancestor", "HEAD", base]) !== null;
}

// Reads a small regular file without following a link or blocking: a FIFO, device, link or file of max bytes or more
// is never read (null). Unreadable is null too.
function smallFile(file, max) {
  let fd;
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size >= max) return null;
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
    const f = fs.fstatSync(fd);
    if (!f.isFile() || f.size >= max) return null;
    const buffer = Buffer.alloc(f.size);
    return buffer.subarray(0, fs.readSync(fd, buffer, 0, f.size, 0)).toString("utf8");
  } catch { return null; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

// A checkout's own Git directory, which differs from the common directory for a linked worktree.
function checkoutGitDir(dir) {
  try {
    const dotgit = path.join(dir, ".git");
    if (fs.lstatSync(dotgit).isDirectory()) return realPath(dotgit);
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(smallFile(dotgit, 4096) ?? "");
    return m ? realPath(path.resolve(dir, m[1])) : null;
  } catch { return null; }
}

function commonDir(dir) {
  const gitdir = checkoutGitDir(dir);
  if (!gitdir) return null;
  try {
    const common = smallFile(path.join(gitdir, "commondir"), 4096);
    return realPath(common === null ? gitdir : path.resolve(gitdir, common.trim()));
  } catch { return null; }
}

// Every project's claimed folders. enabled:false still protects the folders but never lists them.
function claims(projects, errors, tick) {
  const entries = [], seen = new Set();
  for (const location of projects) {
    tick();
    let project;
    try { project = realPath(location); } catch { errors.push(location); continue; }
    if (seen.has(project)) continue;
    seen.add(project);
    const file = path.join(project, ".clean-development.json");
    try {
      try { fs.lstatSync(file); } catch (e) { if (e.code === "ENOENT") continue; throw e; }
      const text = smallFile(file, 1024 * 1024);
      if (text === null) throw new Error("not a readable regular file");
      const parsed = interpretConfig(file, text, project);
      if (!parsed.ok) throw new Error("invalid project declaration");
      const config = parsed.config;
      const paths = [...(config.buildDirs ?? []), ...(config.depDirs ?? [])].map((value) => realPath(path.resolve(project, value)));
      entries.push({ project, paths, enabled: config.enabled !== false });
    } catch { errors.push(file); entries.push({ project, paths: [], enabled: false }); }
  }
  return entries;
}

function authorityClaims(repos, worktrees, scope, errors, tick) {
  // A common directory may be stored separately, even under a path named .git. Only
  // a project discovered by policy or named explicitly can establish the primary.
  const primary = new Set();
  const checkouts = [...repos, ...(scope ? [scope] : [])];
  for (const dir of new Set(checkouts)) {
    tick();
    const gitdir = checkoutGitDir(dir);
    if (gitdir && gitdir === commonDir(dir)) primary.add(gitdir);
  }
  return { entries: claims([...checkouts, ...worktrees], errors, tick), primary };
}

function jobOwnership(repos, protectedProjects, name, scope) {
  const owners = new Set(repos.filter((dir) => path.basename(dir) === name).map(realPath));
  return {
    blocked: protectedProjects.some((entry) => path.basename(entry.project) === name || owners.has(entry.project)),
    ambiguous: scope ? [...owners].some((owner) => owner !== scope) : owners.size > 1
  };
}

// Reject redirected ancestors, while still permitting real paths obtained from project claims.
function plainDirectory(item) {
  let p = item;
  while (true) {
    const stat = fs.lstatSync(p);
    if (stat.isSymbolicLink()) return false;
    const parent = path.dirname(p);
    if (parent === p) break;
    p = parent;
  }
  return fs.lstatSync(item).isDirectory();
}

// Checks made at selection and again immediately before each move: protection, ignored names and the fingerprint.
function protection(item, keep, ignored, budget) {
  if (keep.some((dir) => overlaps(dir, item)) || markedKeep(item)) return { kept: `${KEEP_MARKER} or keep folder` };
  const { marked, ignored: hidden, ...fingerprint } = walk(item, KEEP_MARKER, ignored, budget);
  if (marked) return { kept: `contains ${KEEP_MARKER}` };
  if (hidden) return { hidden: true };
  return { fingerprint };
}

// Last check before a rename, after the fingerprint walk: the whole candidate is read again for keep markers and new
// ignored names (a folder the fingerprint walk had already read may have gained one), then its ancestors.
function lateChange(item, ignored) {
  const stack = [item];
  while (stack.length) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === KEEP_MARKER) return `kept (contains ${KEEP_MARKER})`;
      if (ignored(entry.name)) return "contains an ignored name";
      if (entry.isDirectory()) stack.push(path.join(dir, entry.name));
    }
  }
  return markedKeep(item) ? `kept (${KEEP_MARKER} above it)` : null;
}

// project: scope to that project (its worktrees and jobs; its claims listed, every project's claims protecting; no
// unknown-owner sweep). budgetMs: whole-run deadline; past it the result is `incomplete` with no list id.
export function cleanup(env = process.env, { project, now = Date.now(), budgetMs = budgetSeconds(env) * 1000 } = {}) {
  const started = performance.now(), deadline = started + budgetMs;
  const tick = () => { if (performance.now() > deadline) throw new Incomplete(); };
  const c = context(env), errors = [], skipped = [], items = [], blocked = [];
  if (!c.conf.valid) throw new Error(`invalid storage policy: ${c.conf.errors.join("; ")}`);
  // The ignore lists bound clean-up as well, so a broken layout section refuses rather than ignoring nothing.
  if (c.conf.layoutErrors.length) throw new Error(`invalid layout: ${c.conf.layoutErrors.join("; ")}`);
  const ignored = ignoreMatcher(c.conf);
  const roots = [c.conf.internalRoot, c.conf.externalCache].map(realPath);
  // The work root comes from the current policy (validated: a real, writable directory); null when none qualifies.
  const work = c.work ? realPath(c.work) : null;
  const scope = project ? realPath(project) : null;
  // Boundaries: candidates lie inside a cache root or the work root, never in or above a declared keep folder, and
  // never in, above or below a folder holding a .clean-development-keep marker.
  const keep = keepFolders(c.conf, c.home);
  const own = [env.CLEAN_DEV_BUILDS, env.CLEAN_DEV_SCRATCH, env.CLEAN_DEVELOPMENT_SCRATCH_ROOT,
    env.TMPDIR && (env.CLAUDE_CODE_SESSION_ID || env.CODEX_THREAD_ID) ? path.dirname(env.TMPDIR) : null]
    .filter(Boolean).map(realPath);
  const entryCap = maxEntries(env);
  function add(item, kind, reason, minAge = DAY) {
    try {
      if (!plainDirectory(item) || own.some((p) => overlaps(p, item))) return;
      // No root or aggregate, even if a project claims it or a work root is misconfigured.
      if (roots.some((root) => inside(item, root) || path.dirname(item) === root)) return;
      if (kind !== "c" && roots.some((root) => inside(path.join(root, "deps"), item))) return;
      // Containment on the real path: the item must lie in a cache root or the work root.
      const base = [...roots, ...(work ? [work] : [])].find((root) => inside(root, item));
      if (!base) return;
      // A path through an ignored name is neither selected nor reported.
      if (path.relative(base, item).split(path.sep).some(ignored)) return;
      tick();
      const checked = protection(item, keep, ignored, { maxEntries: entryCap, deadline: Math.min(deadline, performance.now() + CANDIDATE_BUDGET_MS) });
      if (checked.kept) { skipped.push(`kept: ${item} (${checked.kept})`); return; }
      if (checked.hidden) { skipped.push(`skipped: ${item} (contains an ignored name)`); return; }
      const { fingerprint } = checked;
      if (now - fingerprint.newest < minAge) return;
      items.push({ path: item, kind, reason, ...fingerprint });
    } catch (e) {
      if (e instanceof Incomplete) throw e;
      // The whole run's deadline ends the run; a candidate over its own budget or unreadable is only left out, and
      // no folder containing it may be listed in this run.
      if (e instanceof BudgetError && performance.now() > deadline) throw new Incomplete();
      blocked.push(item);
      skipped.push(`skipped: ${item} (${e instanceof BudgetError ? "too large to fingerprint within budget" : e.code || e.message})`);
    }
  }
  let incomplete = false, selected = [];
  try {
    tick();
    const { repos, worktrees: allWorktrees, errors: discoveryErrors } = authorityDirectories({ ...c, work }, ignored, tick);
    errors.push(...discoveryErrors);
    const projectGit = scope ? commonDir(scope) : null;
    // One project: the checkout itself and every checkout sharing its git common dir.
    const sameProject = (dir) => dir === scope || (projectGit !== null && commonDir(dir) === projectGit);
    let worktrees = allWorktrees;
    if (scope) {
      // A worktree is this project's only when its git common dir is the project's own (no folder-name rule).
      worktrees = [];
      for (const dir of allWorktrees) { tick(); if (projectGit !== null && commonDir(dir) === projectGit) worktrees.push(dir); }
    }
    // Every project's claims protect, scoped or not; a scoped run lists only the selected project's.
    const { entries: claimed, primary } = authorityClaims(repos, allWorktrees, scope, errors, tick);
    const protectedProjects = claimed.filter((entry) => !entry.enabled);
    const blockedScope = scope && ((projectGit !== null && !primary.has(projectGit)) ||
      protectedProjects.some((entry) => sameProject(entry.project)));
    for (const dir of worktrees) {
      tick();
      const common = commonDir(dir);
      if (discoveryErrors.length || blockedScope || !primary.has(common) || protectedProjects.some((entry) => entry.project === dir ||
        commonDir(entry.project) === common)) continue;
      // Ask git as well before listing a scoped worktree: its common dir must be the project's.
      if (mergedCleanWorktree(dir) && (!scope || gitCommonDir(dir) === projectGit)) add(dir, "a", "merged clean worktree");
    }
    const jobGroups = work && !blockedScope && !discoveryErrors.length ? directories(path.join(work, "jobs"), null, ignored) : [];
    for (const group of jobGroups) {
      const name = path.basename(group);
      if (scope && name !== path.basename(scope)) continue;
      const ownership = jobOwnership(repos, protectedProjects, name, scope);
      if (ownership.blocked) continue;
      if (ownership.ambiguous) {
        skipped.push(`skipped: ${group} (jobs of another repository named ${name})`);
        continue;
      }
      for (const dir of [group, ...directories(group, null, ignored)]) {
        tick();
        let done = false;
        try { done = fs.lstatSync(path.join(dir, ".done")).isFile(); } catch { /* unfinished */ }
        if (done) add(dir, "b", "completed job (.done)");
      }
    }
    if (scope && !blockedScope) {
      const mine = claimed.filter((entry) => entry.project === scope && entry.enabled).flatMap((entry) => entry.paths);
      const others = claimed.filter((entry) => !sameProject(entry.project)).flatMap((entry) => entry.paths);
      if (mine.length && errors.length) {
        // An unreadable claim file might claim the same folders: list none of this project's.
        for (const file of [...new Set(errors)].sort()) skipped.push(`skipped: claims of ${scope} (unreadable ${file})`);
      } else for (const dir of mine) {
        if (!roots.some((root) => inside(root, dir))) continue;
        if (others.some((p) => overlaps(p, dir))) { skipped.push(`kept: ${dir} (claimed by another project)`); continue; }
        add(dir, "c", "project claim");
      }
      // A project run never sweeps other owners' builds and scratch.
    } else if (errors.length) {
      for (const file of [...new Set(errors)].sort()) skipped.push(`unknown-owner: skipped (unreadable claim ${file})`);
    }
    // One row per path; nothing that contains a path skipped in this run; no ancestor/descendant pairs.
    const unique = [...new Map(items.map((item) => [item.path, item])).values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    const whole = unique.filter((item) => {
      const hole = blocked.find((b) => inside(item.path, b));
      if (hole !== undefined) skipped.push(`skipped: ${item.path} (contains ${hole}, skipped in this run)`);
      return hole === undefined;
    });
    selected = whole.filter((item) => !whole.some((other) => other !== item && inside(other.path, item.path)));
  } catch (e) { if (!(e instanceof Incomplete)) throw e; incomplete = true; }
  // The last check comes after sorting, overlap filtering and hashing, immediately before the id is returned.
  const id = incomplete ? null : listId(selected);
  if (!incomplete && performance.now() > deadline) incomplete = true;
  // An incomplete run has no id, so it can never be applied.
  if (incomplete) return { mode: c.mode, root: c.root, items: [], skipped, id: null, incomplete: true };
  return { mode: c.mode, root: c.root, items: selected, skipped, id };
}

export function cleanupText(result, { project, width } = {}) {
  const rows = result.items.flatMap((item, index) => [
    `${index + 1}. ${item.path}`,
    ...formatRows([{ label: "size", value: formatBytes(item.bytes) }, { label: "reason", value: item.reason }], { width })
  ]);
  return [project ? `scope: ${realPath(project)}` : "scope: discovered projects",
    ...rows, ...result.skipped,
    ...(!result.incomplete && !result.items.length ? ["No eligible cleanup candidates in this scope."] : []),
    result.incomplete ? "incomplete: time budget reached" : `list: ${result.id}`].join("\n");
}

function trashFor(item, c) {
  const home = realPath(c.home);
  if (inside(home, item)) return { volume: home, trash: path.join(home, ".Trash") };
  const external = c.conf.mountPoint && realPath(c.conf.mountPoint);
  const volume = external && inside(external, item) ? external : item.match(/^\/Volumes\/[^/]+(?=\/)/)?.[0];
  if (volume) {
    if (volume === external && context(c.env).mode !== "external") throw new Error("external volume is not mounted and writable");
    return { volume, trash: path.join(volume, ".Trashes", String(process.getuid())) };
  }
  return { volume: home, trash: path.join(home, ".Trash") };
}

// Create each component separately, refusing symlinks and a different device at every step.
function ensureTrash(volume, trash, device) {
  if (!plainDirectory(volume) || fs.statSync(volume).dev !== device) throw new Error("Trash is on a different volume");
  let current = volume;
  for (const part of path.relative(volume, trash).split(path.sep)) {
    current = path.join(current, part);
    try { fs.mkdirSync(current, { mode: 0o700 }); } catch (e) { if (e.code !== "EEXIST") throw e; }
    if (!plainDirectory(current) || fs.statSync(current).dev !== device) throw new Error(`unsafe Trash directory: ${current}`);
  }
}

// Check project authority again just before each rename, without re-walking candidate contents.
function authorisedForMove(item, c, project) {
  const errors = [], deadline = performance.now() + CANDIDATE_BUDGET_MS;
  const tick = () => { if (performance.now() > deadline) throw new Error("project authority inspection exceeded its budget"); };
  const { repos, worktrees, errors: discoveryErrors } = authorityDirectories(c, ignoreMatcher(c.conf), tick);
  if (discoveryErrors.length) return false;
  const scope = project ? realPath(project) : null;
  const scopeGit = scope ? commonDir(scope) : null;
  const sameProject = (dir) => dir === scope || (scopeGit !== null && commonDir(dir) === scopeGit);
  const { entries: declared, primary } = authorityClaims(repos, worktrees, scope, errors, tick);
  const protectedProjects = declared.filter((entry) => !entry.enabled);
  if (scope && ((scopeGit !== null && !primary.has(scopeGit)) || protectedProjects.some((entry) => sameProject(entry.project)))) return false;
  if (item.kind === "c") {
    if (!scope || errors.length) return false;
    const mine = declared.filter((entry) => entry.project === scope && entry.enabled).flatMap((entry) => entry.paths);
    const others = declared.filter((entry) => !sameProject(entry.project)).flatMap((entry) => entry.paths);
    return mine.includes(item.path) && !others.some((p) => overlaps(p, item.path));
  }
  if (item.kind === "a") {
    const common = commonDir(item.path);
    return primary.has(common) && !protectedProjects.some((entry) => entry.project === item.path || commonDir(entry.project) === common);
  }
  if (item.kind === "b") {
    const name = path.relative(path.join(c.work, "jobs"), item.path).split(path.sep)[0];
    const ownership = jobOwnership(repos, protectedProjects, name, scope);
    return !ownership.blocked && !ownership.ambiguous;
  }
  return false;
}

// Rescans (scoped, bounded and locked as the preview) and applies only if the rescan has the approved id.
export function applyCleanup(env = process.env, { id, skip, project, now = Date.now() } = {}) {
  // No writes, including creating the Trash, until the complete list matches.
  const result = cleanup(env, { project, now });
  if (result.incomplete) return { status: 3, error: "cleanup refused: rescan incomplete (time budget reached); nothing moved" };
  if (id !== result.id) return { status: 3, error: `cleanup refused: list changed or id does not match; list: ${result.id}` };
  const excluded = new Set();
  if (skip !== undefined) {
    if (typeof skip !== "string" || !/^[1-9]\d*(?:,[1-9]\d*)*$/.test(skip)) throw new Error("--skip needs comma-separated row numbers");
    for (const value of skip.split(",")) {
      const row = Number(value);
      if (!Number.isSafeInteger(row) || row > result.items.length || excluded.has(row)) throw new Error(`invalid --skip row: ${value}`);
      excluded.add(row);
    }
  }
  const c = { ...context(env), env }, groups = new Map(), moved = [], failed = [];
  const keep = keepFolders(c.conf, c.home), ignored = ignoreMatcher(c.conf);
  const entryCap = maxEntries(env);
  const stamp = new Date(now).toISOString().replace(/[-:]/g, "");
  try {
    for (const [index, item] of result.items.entries()) {
      if (excluded.has(index + 1)) continue;
      let group, offset, source, destination, moveAttempted = false;
      try {
        if (!plainDirectory(item.path)) throw new Error("candidate is no longer a plain directory");
        source = fs.statSync(item.path);
        const target = trashFor(item.path, c);
        let repository;
        if (item.kind === "a") {
          repository = gitCommonDir(item.path);
          if (!repository) throw new Error("cannot identify worktree repository");
        }
        group = groups.get(target.trash);
        if (!group) {
          ensureTrash(target.volume, target.trash, source.dev);
          const dir = fs.mkdtempSync(path.join(target.trash, `clean-development-${stamp}-`));
          fs.chmodSync(dir, 0o700);
          const manifest = path.join(dir, "MANIFEST.txt");
          const fd = fs.openSync(manifest, "wx", 0o600);
          group = { ...target, dir, manifest, fd, moved: 0, bytes: 0 };
          groups.set(target.trash, group);
        }
        if (!plainDirectory(group.dir) || fs.statSync(group.dir).dev !== source.dev) throw new Error("Trash is on a different volume");
        destination = path.join(group.dir, `${index + 1}-${path.basename(item.path)}`);
        // Durably record the move before rename. A failed rename truncates only its uncommitted line.
        offset = fs.fstatSync(group.fd).size;
        const line = Buffer.from(`${JSON.stringify(item.path)}\t${item.bytes}\t${item.reason}\n`);
        if (fs.writeSync(group.fd, line, 0, line.length, offset) !== line.length) throw new Error("incomplete manifest write");
        fs.fsyncSync(group.fd);
        // Re-check immediately before the move: a keep marker, an ignored name or any change to the approved
        // fingerprint since the list was made skips the item and retracts its manifest line (see CONTRACT.md).
        if (!authorisedForMove(item, c, project)) throw new Error("candidate changed: project authority");
        if (!plainDirectory(item.path)) throw new Error("candidate changed: no longer a plain directory");
        if (item.kind === "a" && (!mergedCleanWorktree(item.path) || gitCommonDir(item.path) !== repository))
          throw new Error("candidate changed: worktree is no longer merged and clean");
        const recheck = protection(item.path, keep, ignored, { maxEntries: entryCap, deadline: performance.now() + CANDIDATE_BUDGET_MS });
        if (recheck.kept) throw new Error(`candidate changed: kept (${recheck.kept})`);
        if (recheck.hidden) throw new Error("candidate changed: contains an ignored name");
        const f = recheck.fingerprint;
        if (f.bytes !== item.bytes || f.count !== item.count || f.newest !== item.newest) throw new Error("candidate changed since the list was approved");
        const late = lateChange(item.path, ignored);
        if (late) throw new Error(`candidate changed: ${late}`);
        moveAttempted = true;
        if (item.kind === "a") {
          if (git(repository, [`--git-dir=${repository}`, "worktree", "move", item.path, destination]) === null)
            throw new Error("git worktree move failed; inspect the manifest and Git registration");
        } else fs.renameSync(item.path, destination); // EXDEV is an item failure; there is no copy fallback.
        offset = undefined;
        moved.push({ ...item, destination, manifest: group.manifest });
        group.moved++; group.bytes += item.bytes;
      } catch (e) {
        if (moveAttempted && group && offset !== undefined) {
          let current, target, uncertain = false;
          try { current = fs.lstatSync(item.path); } catch (error) { if (error.code !== "ENOENT") uncertain = true; }
          try { target = fs.lstatSync(destination); } catch (error) { if (error.code !== "ENOENT") uncertain = true; }
          const same = (stat) => stat && stat.dev === source.dev && stat.ino === source.ino;
          if (same(target)) {
            offset = undefined;
            moved.push({ ...item, destination, manifest: group.manifest });
            group.moved++; group.bytes += item.bytes;
          } else if (uncertain || !same(current) || target) {
            // The outcome cannot be determined safely. Preserve the synced line for recovery.
            offset = undefined;
          }
        }
        if (group && offset !== undefined) {
          try { fs.ftruncateSync(group.fd, offset); fs.fsyncSync(group.fd); }
          catch (error) { failed.push({ path: group.manifest, error: `manifest repair failed: ${error.code || error.message}` }); }
        }
        failed.push({ path: item.path, error: `${e.code || e.message}${moveAttempted && offset === undefined ? ` (inspect ${group.manifest})` : ""}` });
      }
    }
  } finally {
    for (const group of groups.values()) fs.closeSync(group.fd);
  }
  return { status: failed.length ? 1 : 0, moved, bytes: moved.reduce((sum, item) => sum + item.bytes, 0), failed,
    volumes: [...groups.values()].filter((g) => g.moved).map((g) => ({ path: g.volume, bytes: g.bytes, free: freeBytes(g.volume) })) };
}

export function applyText(result, { skipped = 0, width } = {}) {
  if (result.error) return result.error;
  const manifests = [...new Set(result.moved.map((item) => item.manifest))];
  return [`moved: ${result.moved.length} ${result.moved.length === 1 ? "item" : "items"}, ${formatBytes(result.bytes)}`,
    ...(result.failed.length ? [`errors reported: ${result.failed.length}`] : []),
    ...(skipped ? [`skipped by request: ${skipped} ${skipped === 1 ? "item" : "items"}`] : []),
    ...(!result.moved.length && !skipped && !result.failed.length ? ["No candidates were selected."] : []),
    ...result.volumes.flatMap((volume) => [`volume: ${volume.path}`, ...formatRows([
      { label: "volume moved", value: formatBytes(volume.bytes) },
      { label: "free", value: formatBytes(volume.free) }
    ], { width })]),
    ...result.moved.flatMap((item) => formatRows([
      { label: "original", value: item.path }, { label: "Trash", value: item.destination }
    ], { width })),
    ...formatRows(manifests.map((file) => ({ label: "manifest", value: file })), { width }),
    ...(result.moved.some((item) => item.kind !== "a") ? ["To restore a folder, move the folder from Trash back to its original path."] : []),
    ...(result.moved.some((item) => item.kind === "a") ? ['To restore a worktree, run git -C "<Trash path>" worktree move "<Trash path>" "<original path>".'] : []),
    ...(result.moved.length ? ["Space returns when the Trash is emptied."] : []),
    ...result.failed.map((entry) => `error: ${entry.path} (${entry.error})`)].join("\n");
}
