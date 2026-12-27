// Read-only selection of what clean-up may offer. The move itself is in apply.mjs, the ownership rules in authority.mjs.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { CLAIMED_ELSEWHERE, OTHER_PROJECT, OUTSIDE_CACHE, claimsUncertain, declarationFor, directories, gitActivity, gitCommonDir, hasOwnCommits,
  inspectWorktree, jobDone, overlaps, ownDeclarations, readAuthority, refusal } from "./authority.mjs";
import { BudgetError, inside, realPath, walk } from "./fsutil.mjs";
import { context } from "./storage.mjs";
import { KEEP_MARKER, ignoreMatcher, keepFolders, markedKeep } from "./layout.mjs";
import { formatBytes, formatRows, visible } from "./format.mjs";

const DAY = 86400000;
const listId = (items) => createHash("sha256")
  .update(items.map((r) => `${r.path}\t${r.bytes}\t${r.count}\t${r.newest}`).join("\n")).digest("hex").slice(0, 12);
const DEFAULT_BUDGET_S = 300, DEFAULT_ITEM_BUDGET_S = 60, DEFAULT_MAX_ENTRIES = 500000;
const RECENT = "changed less than 24 hours ago";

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
// Longest time for one folder: env CLEAN_DEV_CLEANUP_ITEM_BUDGET_S in seconds (default 60); anything not a number above 0
// is the default.
export function candidateBudgetMs(env) {
  const n = Number(env.CLEAN_DEV_CLEANUP_ITEM_BUDGET_S);
  return (Number.isFinite(n) && n > 0 ? n : DEFAULT_ITEM_BUDGET_S) * 1000;
}
class Incomplete extends Error {}
const seconds = (ms) => `${Math.max(0.1, Math.round(ms / 100) / 10)} s`;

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

// Checks made at selection and again immediately before each move: protection, ignored names, linked worktrees inside, and
// the fingerprint. Returns { kept }, { skipped } or { fingerprint }, the first two with the reason as text. budget: limits
// for walk(), and `limit`, the time by which a complete answer must be there; without it the deadline is that time. A folder
// over one of them is skipped, with `over` ("time" or "entries").
export function protection(item, { keep, ignored, kind, budget = {} }) {
  const started = performance.now();
  if (keep.some((dir) => overlaps(dir, item)) || markedKeep(item)) return { kept: `${KEEP_MARKER} or keep folder` };
  // Work in a worktree also shows in the files Git keeps for it elsewhere.
  const activity = kind === "a" ? gitActivity(item) : 0;
  if (activity > (budget.newerThan ?? Infinity)) return { skipped: RECENT };
  const end = budget.limit ?? budget.deadline ?? Infinity;
  const late = () => ({ over: "time", skipped: `not measured within ${seconds(end - started)}; CLEAN_DEV_CLEANUP_ITEM_BUDGET_S raises this limit` });
  let found;
  try { found = walk(item, { marker: KEEP_MARKER, ignored, worktrees: kind === "a" ? "below" : "all", ...budget }); }
  catch (e) {
    if (!(e instanceof BudgetError)) throw e;
    return e.reason === "entries" ? { over: "entries", skipped: `more than ${budget.maxEntries} entries; CLEAN_DEV_CLEANUP_MAX_ENTRIES raises this limit` } : late();
  }
  const { marked, ignored: name, worktree, recent, ...fingerprint } = found;
  if (marked) return { kept: `contains ${KEEP_MARKER}` };
  // An ignored name is not reported, and a pattern without * is the name itself.
  const pattern = name === null ? null : ignored(name);
  if (pattern) return { skipped: pattern.includes("*") ? `contains a name that the ignore pattern ${pattern} matches` : "contains an ignored name" };
  if (worktree) return { skipped: worktree === item ? "is a linked Git worktree" : `contains the linked Git worktree ${path.relative(item, worktree)}` };
  if (recent) return { skipped: RECENT };
  // walk() reads the clock at every 16th entry, so a folder with few entries can end late without a word.
  if (performance.now() > end) return late();
  return { fingerprint: { ...fingerprint, newest: Math.max(fingerprint.newest, activity) } };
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

// The folder this process works in, or null when it is gone.
function workingDirectory() { try { return realPath(process.cwd()); } catch { return null; } }

// The first few ignored files in a worktree, for its reason. What the project declares as rebuildable is left out.
function ignoredFiles(files, declared, ignored) {
  const names = files.filter((file) => !file.split("/").some((part) => part && ignored(part)) &&
    !declared.some((dir) => inside(dir, file.replace(/\/$/, ""))));
  if (!names.length) return "";
  const more = names.length > 3 ? ` and ${names.length - 3} more` : "";
  return `; ignored files that are not in Git: ${names.slice(0, 3).map(visible).join(", ")}${more}`;
}

// project: scope to that project: its worktrees and jobs, and the folders it declares; what every other project declares
// still protects. budgetMs: whole-run deadline; past it the result is `incomplete` with no list id, and `measured` holds the
// rows that were ready.
export function cleanup(env = process.env, { project, now = Date.now(), budgetMs = budgetSeconds(env) * 1000 } = {}) {
  const started = performance.now(), deadline = started + budgetMs;
  const tick = () => { if (performance.now() > deadline) throw new Incomplete(); };
  const c = context(env), skipped = [], items = [], over = [];
  if (!c.conf.valid) throw new Error(`invalid storage policy: ${c.conf.errors.join("; ")}`);
  // The ignore lists bound clean-up as well, so a broken layout section refuses rather than ignoring nothing.
  if (c.conf.layoutErrors.length) throw new Error(`invalid layout: ${c.conf.layoutErrors.join("; ")}`);
  const ignored = ignoreMatcher(c.conf);
  // Boundaries: candidates lie inside a cache root or the worktrees and jobs of a work folder, never in or above a declared
  // keep folder, and never in, above or below a folder holding a .clean-development-keep marker.
  const keep = keepFolders(c.conf, c.home), roots = [c.conf.internalRoot, c.conf.externalCache].map(realPath);
  const works = [...new Set(c.works.map(realPath))];
  const own = [env.CLEAN_DEV_BUILDS, env.CLEAN_DEV_SCRATCH, env.CLEAN_DEVELOPMENT_SCRATCH_ROOT,
    env.TMPDIR && (env.CLAUDE_CODE_SESSION_ID || env.CODEX_THREAD_ID) ? path.dirname(env.TMPDIR) : null]
    .filter(Boolean).map(realPath);
  const here = workingDirectory();
  const note = (line) => { if (!skipped.includes(line)) skipped.push(line); };
  // Whether an ignored name is part of a path: below the root that holds it, or anywhere when no known root does.
  const bases = [...roots, ...works, realPath(c.home), c.home];
  const hidden = (item) => {
    const base = bases.find((root) => inside(root, item));
    return (base ? path.relative(base, item) : item).split(path.sep).some((name) => ignored(name));
  };
  const skip = (item, reason) => { if (!hidden(item)) note(`skipped: ${item} (${reason})`); };

  // Leaves a candidate out, and with it every folder that contains it.
  const leaveOut = (item, reason) => { over.push(item); skip(item, reason); };
  // Measures one candidate for at most `share` ms. True when only the share was too short and more time could settle it.
  function measure({ path: item, kind, reason }, share) {
    try {
      if (!plainDirectory(item)) return false;
      // This shell's own folders, and whatever holds the folder it works in.
      if (own.some((p) => overlaps(p, item)) || (here !== null && inside(item, here))) { skip(item, "in use by this shell"); return false; }
      const began = performance.now();
      // What a short first look has read to the end is as good as a long one's, if it kept to the full limit.
      const budget = { maxEntries: maxEntries(env), newerThan: now - DAY, deadline: began + share, limit: began + candidateBudgetMs(env) };
      const checked = protection(item, { keep, ignored, kind, budget });
      if (checked.over) {
        if (performance.now() > deadline) { skip(item, "not finished when the time ran out"); throw new Incomplete(); }
        // A second look must not let in what has already taken longer than the full limit.
        if (checked.over === "time" && performance.now() <= budget.limit) return true;
        leaveOut(item, checked.skipped);
      } else if (checked.kept) note(`kept: ${item} (${checked.kept})`);
      else if (checked.skipped) skip(item, checked.skipped);
      // An empty declared folder stays behind so that the project's link to it works.
      else if (kind !== "c" || checked.fingerprint.count > 1) items.push({ path: item, kind, reason, ...checked.fingerprint });
    } catch (e) {
      if (e instanceof Incomplete) throw e;
      leaveOut(item, e.code || e.message);
    }
    return false;
  }
  // A short first look settles every ordinary folder, so that a few slow ones cannot keep the rest off the list; what it
  // gives up on costs a tenth of the run at most. The slow ones then get the full limit for one folder, one after the
  // other, until only a last tenth is left for the steps that follow.
  function measureAll(candidates) {
    const first = Math.min(candidateBudgetMs(env), 0.1 * (deadline - performance.now()) / candidates.length);
    const slow = candidates.filter((candidate) => { tick(); return measure(candidate, first); });
    for (const candidate of slow) {
      tick();
      const share = Math.min(candidateBudgetMs(env), deadline - 0.1 * budgetMs - performance.now());
      if (share > first && !measure(candidate, share)) continue;
      leaveOut(candidate.path, "not measured in the time that was left; select one project with --project or raise CLEAN_DEV_CLEANUP_BUDGET_S");
    }
  }

  let incomplete = false, selected = [];
  try {
    tick();
    const a = readAuthority(c, project, tick), { scope } = a, candidates = [];
    const offer = (kind, item, reason) => { if (!hidden(item)) candidates.push({ path: item, kind, reason }); };
    const subject = scope && hidden(scope) ? "the selected project" : scope;
    if (!c.work) note(`skipped: worktrees and jobs (no usable work folder${works.length ? "; only earlier work folders were searched" : ""})`);
    for (const e of a.errors) {
      const p = hidden(e.path) ? "a folder with an ignored name" : e.path;
      note(`skipped: worktrees and jobs (${e.missing ? `the repository folder ${p}, named in DEV_REPO_DIRS, is missing` : `unreadable ${p}`})`);
    }
    if (!scope && a.unread.length) note("skipped: a repository behind an ignored name (not read)");
    // A blocked scope and an error in discovery drop all worktrees and jobs, and have lines of their own.
    const search = !a.blocked.length && !a.errors.length;
    for (const dir of search ? a.worktrees : []) {
      tick();
      const reason = refusal(a, "a", dir);
      if (reason === OTHER_PROJECT) continue;
      const { obstacle, files } = reason ? { obstacle: reason } : inspectWorktree(dir, ignored);
      if (obstacle) { skip(dir, obstacle); continue; }
      // Ask git as well before listing a scoped worktree: its common dir must be the project's.
      if (scope && gitCommonDir(dir) !== a.common(scope)) { skip(dir, "Git reports a different repository"); continue; }
      const declared = a.projects.filter((entry) => a.identity(entry.project) === a.common(dir)).flatMap((entry) => entry.declared.map((d) => d.name));
      const state = hasOwnCommits(dir) === false ? "clean worktree, no commits of its own" : "merged clean worktree";
      offer("a", dir, state + ignoredFiles(files, declared, ignored));
    }
    const unreadable = [];
    const groups = search ? works.flatMap((work) => directories(path.join(work, "jobs"), unreadable, ignored)) : [];
    for (const e of unreadable) skip(e.path, e.code);
    for (const group of groups) {
      const reason = refusal(a, "b", group);
      if (reason) { if (reason !== OTHER_PROJECT) skip(group, reason); continue; }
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
        else offer("b", group, "completed job (.done)");
      }
      for (const dir of tasks) if (states.get(dir) === true) offer("b", dir, "completed job (.done)");
    }
    const broken = a.projects.filter((entry) => entry.problem).sort((x, y) => x.file < y.file ? -1 : 1);
    if (a.blocked.length) {
      for (const { file, reason } of a.blocked)
        note(`skipped: ${subject} (${file ? `the project file ${hidden(file) ? "" : `${file} `}is ${reason}` : reason})`);
    } else if (!scope) {
      for (const { project: owner, problem } of broken) note(`skipped: worktrees, jobs and claims of ${hidden(owner) ? "a project with an ignored name" : owner} ` +
        `(${problem.word} .clean-development.json: ${problem.message})`);
    } else {
      const declared = [...new Set(ownDeclarations(a).map((d) => d.path))].filter((dir) => dir !== null);
      if (declared.length && claimsUncertain(a)) {
        // A file that was not read might declare the same folders: list none of this project's.
        const claims = `skipped: claims of ${subject}`;
        for (const { file, problem } of broken)
          note(`${claims} (${hidden(file) ? "the file of a project with an ignored name" : file} is ${problem.word}: ${problem.message})`);
        if (!broken.length) note(`${claims} (${a.errors.length ? "what could not be read" : "what lies behind an ignored name"} may claim the same folders)`);
      } else for (const dir of declared) {
        tick();
        let exists = false;
        try { exists = fs.lstatSync(dir).isDirectory(); } catch (e) { if (e.code !== "ENOENT") skip(dir, e.code); }
        if (!exists) continue;
        const reason = refusal(a, "c", dir);
        // Outside the roots every part of the path counts, because no root says where the reported part begins.
        if (reason === OUTSIDE_CACHE && dir.split(path.sep).some((name) => ignored(name))) continue;
        if (reason === CLAIMED_ELSEWHERE) { if (!hidden(dir)) note(`kept: ${dir} (${reason})`); }
        else if (reason) skip(dir, reason);
        else {
          const { name } = declarationFor(a, dir);
          offer("c", dir, `declared${name.split("/").some((part) => ignored(part)) ? "" : ` as ${visible(name)}`} by ${visible(subject)}`);
        }
      }
    }
    measureAll(candidates);
    // One row per path; nothing that contains a path skipped in this run; no ancestor/descendant pairs.
    const unique = [...new Map(items.map((item) => [item.path, item])).values()].sort((x, y) => x.path < y.path ? -1 : x.path > y.path ? 1 : 0);
    const whole = unique.filter((item) => {
      const hole = over.find((p) => inside(item.path, p));
      if (hole !== undefined) note(`skipped: ${item.path} (contains ${hidden(hole) ? "a folder" : hole}, skipped in this run)`);
      return hole === undefined;
    });
    selected = whole.filter((item) => !whole.some((other) => other !== item && inside(other.path, item.path)));
  } catch (e) { if (!(e instanceof Incomplete)) throw e; incomplete = true; }
  // The last check comes after sorting, overlap filtering and hashing, immediately before the id is returned.
  const id = incomplete ? null : listId(selected);
  if (!incomplete && performance.now() > deadline) incomplete = true;
  const result = { mode: c.mode, root: c.root, work: works, items: selected, skipped, warnings: [...c.conf.warnings], id };
  // An incomplete run has no id, so it can never be applied; what it measured is only for information.
  return incomplete ? { ...result, items: [], id: null, incomplete: true, measured: items } : result;
}

const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`;

export function cleanupText(result, { project, width } = {}) {
  // Sizes are the space on the drive. A reason holds paths, which cleanup() has already made visible.
  const rows = result.items.flatMap((item, index) => [
    `${index + 1}. ${visible(item.path)}`,
    ...formatRows([{ label: "size", value: formatBytes(item.allocated) }, { label: "reason", value: item.reason }], { width })
  ]);
  const count = result.items.length, total = result.items.reduce((sum, item) => sum + item.allocated, 0);
  const end = result.incomplete ? [
    ...result.measured.map((item) => `measured: ${visible(item.path)} (${formatBytes(item.allocated)})`),
    "incomplete: time budget reached",
    "Nothing from this run can be approved. Select one project with --project, or raise CLEAN_DEV_CLEANUP_BUDGET_S."
  ] : !count ? ["No eligible cleanup candidates in this scope."] : [
    `total: ${count} ${count === 1 ? "item" : "items"}, ${formatBytes(total)}; nothing has been moved`,
    `list: ${result.id}`,
    `To move them to the Trash: clean-development cleanup --apply ${result.id}${project ? ` --project ${visible(quote(realPath(project)))}` : ""}`,
    "To leave rows out, add --skip with their numbers, separated by commas."
  ];
  return [project ? `scope: ${visible(realPath(project))}` : "scope: discovered projects", `mode: ${result.mode}`,
    ...(result.work.length ? result.work.map((dir) => `work folder: ${visible(dir)}`) : ["work folder: none"]),
    ...result.warnings.map((line) => `warning: ${visible(line)}`),
    ...rows, ...result.skipped.map(visible), ...end].join("\n");
}
