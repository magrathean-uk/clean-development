// Who owns what: the repositories, worktrees, jobs and project claims that decide which folders clean-up may list, and
// the same questions again directly before a move.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { inside, readSmallFile, realPath } from "./fsutil.mjs";
import { ignoreMatcher } from "./layout.mjs";
import { interpretConfig } from "./project.mjs";

export const overlaps = (a, b) => inside(a, b) || inside(b, a);
const AUTHORITY_BUDGET_MS = 60000;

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

// Ignored names are dropped from the listing before anything below them is read. Each error is a path and its code.
export function directories(parent, errors, ignored) {
  try {
    return fs.readdirSync(parent, { withFileTypes: true }).filter((d) => !ignored?.(d.name) && d.isDirectory())
      .map((d) => path.join(parent, d.name)).sort();
  } catch (e) {
    if (e.code !== "ENOENT") errors.push({ path: parent, code: e.code });
    return [];
  }
}

export function authorityDirectories(c, ignored, tick) {
  const errors = [];
  const roots = [...new Set(["source", ...c.conf.devRepoDirs])].map((name) => path.join(c.home, "dev", name));
  const repos = roots.flatMap((dir) => { tick(); return checkouts(dir, errors, ignored); });
  const unreadable = [];
  const worktrees = c.work ? directories(path.join(c.work, "worktrees"), unreadable, ignored)
    .flatMap((dir) => { tick(); return directories(dir, unreadable, ignored); }) : [];
  return { repos, worktrees, errors: [...errors, ...unreadable.map((e) => e.path)] };
}

// ok: Git answered yes. Otherwise status tells a real "no" (1 for the queries below) from a failure, code names a spawn
// error such as ENOENT or ETIMEDOUT, and stderr holds Git's own message.
export function git(dir, args) {
  const r = spawnSync("git", ["--no-optional-locks", "-C", dir, ...args], {
    encoding: "utf8", timeout: 10000, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" }
  });
  return { ok: r.status === 0, status: r.status, code: r.error?.code ?? r.signal, out: (r.stdout ?? "").trim(), stderr: (r.stderr ?? "").trim() };
}

// Why a Git call failed, in one line. Git's message is left out when any run of words in it is an ignored name.
export function gitFailure(r, ignored) {
  if (r.code) return r.code;
  const line = r.stderr.split("\n")[0], parts = line.split(/([\s/'":(),]+)/);
  const hidden = parts.some((_, from) => parts.some((_, to) => to >= from && ignored(parts.slice(from, to + 1).join(""))));
  return line && !hidden ? line : `exit ${r.status}`;
}

// git's own answer for a checkout's common dir (real path), or null.
export function gitCommonDir(dir) {
  const { ok, out } = git(dir, ["rev-parse", "--git-common-dir"]);
  try { return ok && out ? realPath(path.resolve(dir, out)) : null; } catch { return null; }
}

// Null for a merged, clean worktree that Git can move; otherwise the reason to leave it out. Only a clear yes is null.
export function worktreeObstacle(dir, ignored) {
  const failed = (command, r) => `git ${command} failed: ${gitFailure(r, ignored)}`;
  try { if (!fs.lstatSync(path.join(dir, ".git")).isFile()) return "not a linked worktree"; } catch (e) { return e.code; }
  const gitdir = checkoutGitDir(dir);
  if (!gitdir) return "unreadable Git directory";
  // git worktree move refuses both of these.
  for (const [file, reason] of [[path.join(gitdir, "locked"), "locked worktree"], [path.join(dir, ".gitmodules"), "contains submodules"]]) {
    try { fs.lstatSync(file); return reason; } catch (e) { if (e.code !== "ENOENT") return e.code; }
  }
  const status = git(dir, ["status", "--porcelain", "--untracked-files=normal"]);
  if (status.out) return "uncommitted or untracked files";
  if (!status.ok) return failed("status", status);
  const top = git(dir, ["rev-parse", "--show-toplevel"]);
  if (!top.ok) return failed("rev-parse", top);
  if (!top.out || realPath(top.out) !== realPath(dir)) return "Git reports a different top folder";
  const remote = git(dir, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
  if (!remote.ok && remote.status !== 1) return failed("symbolic-ref", remote);
  let base = remote.ok ? remote.out : "";
  if (!base) {
    // Without a recorded remote default, accept only an unambiguous conventional local default.
    const defaults = [];
    for (const ref of ["refs/heads/main", "refs/heads/master"]) {
      const found = git(dir, ["show-ref", "--verify", "--quiet", ref]);
      if (found.ok) defaults.push(ref);
      else if (found.status !== 1) return failed("show-ref", found);
    }
    if (defaults.length !== 1) return "no clear default branch";
    [base] = defaults;
  }
  const merged = git(dir, ["merge-base", "--is-ancestor", "HEAD", base]);
  if (merged.ok) return null;
  if (merged.status !== 1) return failed("merge-base", merged);
  const name = base.replace(/^refs\/(?:heads|remotes)\//, "");
  return `has commits that are not in ${name.split("/").some(ignored) ? "the default branch" : name}; a squash or rebase merge looks like this`;
}

// True or false for a job folder with or without a .done file; an error code when that cannot be told.
export function jobDone(dir) {
  try { return fs.lstatSync(path.join(dir, ".done")).isFile(); } catch (e) { return e.code === "ENOENT" ? false : e.code; }
}

// A checkout's own Git directory, which differs from the common directory for a linked worktree.
function checkoutGitDir(dir) {
  try {
    const dotgit = path.join(dir, ".git");
    if (fs.lstatSync(dotgit).isDirectory()) return realPath(dotgit);
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(readSmallFile(dotgit, 4096).text ?? "");
    return m ? realPath(path.resolve(dir, m[1])) : null;
  } catch { return null; }
}

export function commonDir(dir) {
  const gitdir = checkoutGitDir(dir);
  if (!gitdir) return null;
  try {
    const common = readSmallFile(path.join(gitdir, "commondir"), 4096).text;
    return realPath(common === undefined ? gitdir : path.resolve(gitdir, common.trim()));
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
      const { text } = readSmallFile(file, 1024 * 1024);
      if (text === undefined) throw new Error("not a readable regular file");
      const parsed = interpretConfig(file, text, project);
      if (!parsed.ok) throw new Error("invalid project declaration");
      const config = parsed.config;
      const paths = [...(config.buildDirs ?? []), ...(config.depDirs ?? [])].map((value) => realPath(path.resolve(project, value)));
      entries.push({ project, paths, enabled: config.enabled !== false });
    } catch { errors.push(file); entries.push({ project, paths: [], enabled: false }); }
  }
  return entries;
}

export function authorityClaims(repos, worktrees, scope, errors, tick) {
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

export function jobOwnership(repos, protectedProjects, name, scope) {
  const owners = new Set(repos.filter((dir) => path.basename(dir) === name).map(realPath));
  return {
    blocked: protectedProjects.some((entry) => path.basename(entry.project) === name || owners.has(entry.project)),
    ambiguous: scope ? [...owners].some((owner) => owner !== scope) : owners.size > 1
  };
}

// Check project authority again just before each rename, without re-walking candidate contents.
export function authorisedForMove(item, c, project) {
  const errors = [], deadline = performance.now() + AUTHORITY_BUDGET_MS;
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
