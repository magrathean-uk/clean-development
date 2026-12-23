// Read-only selection of what clean-up may offer. The move itself is in apply.mjs, the ownership rules in authority.mjs.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { authorityClaims, authorityDirectories, commonDir, directories, gitCommonDir, jobDone, jobOwnership, overlaps, worktreeObstacle } from "./authority.mjs";
import { BudgetError, inside, realPath, walk } from "./fsutil.mjs";
import { context } from "./storage.mjs";
import { KEEP_MARKER, ignoreMatcher, keepFolders, markedKeep } from "./layout.mjs";
import { formatBytes, formatRows, visible } from "./format.mjs";

const DAY = 86400000;
const listId = (items) => createHash("sha256")
  .update(items.map((r) => `${r.path}\t${r.bytes}\t${r.count}\t${r.newest}`).join("\n")).digest("hex").slice(0, 12);
const DEFAULT_BUDGET_S = 300, DEFAULT_MAX_ENTRIES = 500000;
export const CANDIDATE_BUDGET_MS = 60000;

// Whole-run budget in seconds: env CLEAN_DEV_CLEANUP_BUDGET_S (default 300); anything not a number >= 0 is the default.
export function budgetSeconds(env = process.env) {
  const raw = env.CLEAN_DEV_CLEANUP_BUDGET_S;
  const n = raw === undefined || raw === "" ? NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_BUDGET_S;
}
export function maxEntries(env) {
  const n = Number(env.CLEAN_DEV_CLEANUP_MAX_ENTRIES);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_MAX_ENTRIES;
}
class Incomplete extends Error {}

// Reject redirected ancestors, while still permitting real paths obtained from project claims.
export function plainDirectory(item) {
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
export function protection(item, keep, ignored, budget) {
  if (keep.some((dir) => overlaps(dir, item)) || markedKeep(item)) return { kept: `${KEEP_MARKER} or keep folder` };
  const { marked, ignored: hidden, ...fingerprint } = walk(item, { marker: KEEP_MARKER, ignored, ...budget });
  if (marked) return { kept: `contains ${KEEP_MARKER}` };
  if (hidden) return { hidden: true };
  return { fingerprint };
}

// Last check before a rename, after the fingerprint walk: the whole candidate is read again for keep markers and new
// ignored names (a folder the fingerprint walk had already read may have gained one), then its ancestors.
export function lateChange(item, ignored) {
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
  const note = (line) => { if (!skipped.includes(line)) skipped.push(line); };
  // Whether an ignored name is part of a path: below the root that holds it, or anywhere when no known root does.
  const bases = [...roots, ...(work ? [work] : []), realPath(c.home)];
  const hidden = (item) => {
    const base = bases.find((root) => inside(root, item));
    return (base ? path.relative(base, item) : item).split(path.sep).some(ignored);
  };
  const skip = (item, reason) => { if (!hidden(item)) note(`skipped: ${item} (${reason})`); };
  function add(item, kind, reason, minAge = DAY) {
    try {
      if (!plainDirectory(item)) return;
      // No root or aggregate, even if a project claims it or a work root is misconfigured.
      if (roots.some((root) => inside(item, root) || path.dirname(item) === root)) { skip(item, "a cache root or one of its main folders is never moved whole"); return; }
      if (kind !== "c" && roots.some((root) => inside(path.join(root, "deps"), item))) return;
      // Containment on the real path: the item must lie in a cache root or the work root.
      const base = [...roots, ...(work ? [work] : [])].find((root) => inside(root, item));
      if (!base) return;
      // A path through an ignored name is neither selected nor reported.
      if (path.relative(base, item).split(path.sep).some(ignored)) return;
      if (own.some((p) => overlaps(p, item))) { skip(item, "in use by this shell"); return; }
      tick();
      const checked = protection(item, keep, ignored, { maxEntries: entryCap, deadline: Math.min(deadline, performance.now() + CANDIDATE_BUDGET_MS) });
      if (checked.kept) { skipped.push(`kept: ${item} (${checked.kept})`); return; }
      if (checked.hidden) { skipped.push(`skipped: ${item} (contains an ignored name)`); return; }
      const { fingerprint } = checked;
      if (now - fingerprint.newest < minAge) { skip(item, "changed less than 24 hours ago"); return; }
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
    if (scope) {
      for (const p of discoveryErrors) note(`skipped: worktrees and jobs (unreadable ${hidden(p) ? "folder with an ignored name" : p})`);
    }
    // One line per worktree; an error in discovery or a blocked scope drops them all and has its own line.
    for (const dir of discoveryErrors.length || blockedScope ? [] : worktrees) {
      tick();
      const common = commonDir(dir);
      let obstacle;
      if (common === null) obstacle = "unreadable Git directory";
      else if (!primary.has(common)) obstacle = "its primary checkout is outside the configured repository folders";
      else if (protectedProjects.some((entry) => entry.project === dir || commonDir(entry.project) === common)) obstacle = "the project file is disabled or invalid";
      else obstacle = worktreeObstacle(dir, ignored);
      // Ask git as well before listing a scoped worktree: its common dir must be the project's.
      if (!obstacle && scope && gitCommonDir(dir) !== projectGit) obstacle = "Git reports a different repository";
      if (obstacle) skip(dir, obstacle);
      else add(dir, "a", "merged clean worktree");
    }
    const unreadable = [];
    const jobGroups = work && !blockedScope && !discoveryErrors.length ? directories(path.join(work, "jobs"), unreadable, ignored) : [];
    for (const e of unreadable) skip(e.path, e.code);
    for (const group of jobGroups) {
      const name = path.basename(group);
      if (scope && name !== path.basename(scope)) continue;
      const ownership = jobOwnership(repos, protectedProjects, name, scope);
      if (ownership.blocked) { skip(group, "the project file is disabled or invalid"); continue; }
      if (ownership.ambiguous) {
        skipped.push(`skipped: ${group} (jobs of another repository named ${name})`);
        continue;
      }
      const failed = [], all = directories(group, failed, null), tasks = all.filter((dir) => !ignored(path.basename(dir)));
      for (const e of failed) skip(e.path, e.code);
      const states = new Map([group, ...tasks].map((dir) => { tick(); return [dir, jobDone(dir)]; }));
      for (const [dir, state] of states) if (typeof state === "string") skip(dir, state);
      // A finished group is offered whole only when every task in it is finished. An ignored task is never read, so it
      // counts as unfinished.
      if (states.get(group) === true && !failed.length) {
        const open = tasks.find((dir) => states.get(dir) !== true);
        if (open) skip(group, `.done here, but ${path.basename(open)} ${states.get(open) === false ? "is not finished" : "could not be checked"}`);
        else if (tasks.length < all.length) skip(group, ".done here, but a job in it is not finished");
        else add(group, "b", "completed job (.done)");
      }
      for (const dir of tasks) if (states.get(dir) === true) { tick(); add(dir, "b", "completed job (.done)"); }
    }
    // Causes that already have a line of their own in this run.
    const explained = new Set(scope ? discoveryErrors : []);
    if (scope) {
      const subject = hidden(scope) ? "the selected project" : scope;
      let problem = null;
      try { if (!fs.statSync(scope).isDirectory()) problem = "not a directory"; }
      catch (e) { problem = e.code === "ENOENT" ? "not a directory" : e.code; }
      if (problem) note(`skipped: ${subject} (${problem})`);
      if (blockedScope) {
        if (!problem && projectGit !== null && !primary.has(projectGit)) note(`skipped: ${subject} (its primary checkout is outside the configured repository folders)`);
        for (const entry of protectedProjects.filter((e) => sameProject(e.project))) {
          const file = path.join(entry.project, ".clean-development.json"), invalid = errors.includes(file);
          explained.add(file);
          if (!problem) note(`skipped: ${subject} (the project file ${hidden(file) ? "" : `${file} `}is ${invalid ? "invalid" : "disabled"})`);
        }
      }
    }
    const unexplained = [...new Set(errors)].filter((file) => !explained.has(file)).sort();
    if (scope && !blockedScope) {
      const mine = claimed.filter((entry) => entry.project === scope && entry.enabled).flatMap((entry) => entry.paths);
      const others = claimed.filter((entry) => !sameProject(entry.project)).flatMap((entry) => entry.paths);
      if (mine.length && errors.length) {
        // An unreadable claim file might claim the same folders: list none of this project's.
        for (const file of unexplained) note(`skipped: claims of ${hidden(scope) ? "the selected project" : scope} (unreadable ${hidden(file) ? "file in a folder with an ignored name" : file})`);
        if (!unexplained.length) note(`skipped: claims of ${hidden(scope) ? "the selected project" : scope} (the same unreadable paths)`);
      } else for (const dir of mine) {
        if (!roots.some((root) => inside(root, dir))) {
          let exists = false;
          try { exists = fs.lstatSync(dir).isDirectory(); } catch { /* missing or unreadable: nothing to report */ }
          if (exists && !dir.split(path.sep).some(ignored)) note(`skipped: ${dir} (outside the cache roots; only folders in a cache root can be moved)`);
          continue;
        }
        if (others.some((p) => overlaps(p, dir))) { skipped.push(`kept: ${dir} (claimed by another project)`); continue; }
        add(dir, "c", "project claim");
      }
      // A project run never sweeps other owners' builds and scratch.
    } else if (unexplained.length) {
      for (const file of unexplained) note(`unknown-owner: skipped (unreadable claim ${hidden(file) ? "in a folder with an ignored name" : file})`);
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
    `${index + 1}. ${visible(item.path)}`,
    ...formatRows([{ label: "size", value: formatBytes(item.bytes) }, { label: "reason", value: visible(item.reason) }], { width })
  ]);
  return [project ? `scope: ${visible(realPath(project))}` : "scope: discovered projects",
    ...rows, ...result.skipped.map(visible),
    ...(!result.incomplete && !result.items.length ? ["No eligible cleanup candidates in this scope."] : []),
    result.incomplete ? "incomplete: time budget reached" : `list: ${result.id}`].join("\n");
}
