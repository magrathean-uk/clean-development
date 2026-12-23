// Who owns what: the repositories, worktrees, jobs and project claims that decide which folders clean-up may move.
// readAuthority() reads all of it once and refusal() holds the rules; the list and the check before a move use both.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { inside, lstatOrNull, readSmallFile, realPath } from "./fsutil.mjs";
import { ignoreMatcher, resolveLink } from "./layout.mjs";
import { CONFIG, interpretConfig } from "./project.mjs";

export const overlaps = (a, b) => inside(a, b) || inside(b, a);
const AUTHORITY_BUDGET_MS = 60000;

// The folders of a cache root that env.zsh gives to every project. A project's declaration never offers one of them.
export const SHARED_FOLDERS = [
  ...["library", "swiftpm", "clang-modules", "homebrew", "xdg", "go-build", "go-mod", "bun", "pnpm-store", "npm", "yarn", "uv", "pip",
    "huggingface", "torch", "nuget", "pycache", "playwright"].map((name) => `deps/${name}`),
  "builds/DerivedData", "builds/shell", "scratch/shell"];
const SESSION_KEY = /^[cx]-[A-Za-z0-9_-]{12}$/;

// A macOS volume normally treats names that differ only in case or in Unicode form as one name.
const nameKey = (name) => name.normalize("NFC").toLowerCase();

// The real path, or null when an ignored name lies on the way: nothing behind such a name is read.
function follow(p, { ignored, scopes }) {
  const found = resolveLink(p, ignored, scopes);
  return found.ignored || found.rest?.some(ignored) ? null : realPath(p);
}

// Adds the checkouts in one repository folder. Every name a checkout has there is kept, links included, because its jobs
// are filed under that name. A link through an ignored name leaves only its own name in `unread`.
function findRepositories(parent, named, view, found) {
  let entries;
  try {
    if (!named) try { fs.lstatSync(parent); } catch (e) { if (e.code === "ENOENT") return; throw e; }
    if (follow(parent, view) === null) throw new Error("not read");
    entries = fs.readdirSync(parent, { withFileTypes: true });
  } catch (e) { found.errors.push({ path: parent, missing: e.code === "ENOENT" && lstatOrNull(parent) === null }); return; }
  for (const d of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    if (view.ignored(d.name) || !(d.isDirectory() || d.isSymbolicLink())) continue;
    const dir = path.join(parent, d.name);
    try {
      const real = follow(dir, view);
      if (real === null) found.unread.push(d.name);
      else if (fs.lstatSync(real).isDirectory()) found.repos.push({ name: d.name, real });
    } catch { found.errors.push({ path: dir, missing: false }); }
  }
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

// ok: Git answered yes. Otherwise status tells a real "no" (1 for the queries below) from a failure, code names a spawn
// error such as ENOENT or ETIMEDOUT, and stderr holds Git's own message.
// GIT_ variables of the caller would point Git at another repository, and core.fsmonitor names a program to start.
export function git(dir, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  const r = spawnSync("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "-C", dir, ...args], {
    encoding: "utf8", timeout: 10000, maxBuffer: 16 * 1024 * 1024, env: { ...env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" }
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

// Whether Git can move the worktree at dir and it holds no work that the default branch lacks: { obstacle } with the
// reason to leave it out, or { files }, the paths in it that Git ignores. Only clear answers count. The questions that need
// no look at the files come first, because most worktrees in use end there.
export function inspectWorktree(dir, ignored) {
  const failed = (command, r) => ({ obstacle: `git ${command} failed: ${gitFailure(r, ignored)}` });
  try { if (!fs.lstatSync(path.join(dir, ".git")).isFile()) return { obstacle: "not a linked worktree" }; } catch (e) { return { obstacle: e.code }; }
  const gitdir = checkoutGitDir(dir);
  if (!gitdir) return { obstacle: "unreadable Git directory" };
  // git worktree move refuses both of these.
  for (const [file, obstacle] of [[path.join(gitdir, "locked"), "locked worktree"], [path.join(dir, ".gitmodules"), "contains submodules"]]) {
    try { fs.lstatSync(file); return { obstacle }; } catch (e) { if (e.code !== "ENOENT") return { obstacle: e.code }; }
  }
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
    if (defaults.length !== 1) return { obstacle: "no clear default branch" };
    [base] = defaults;
  }
  const merged = git(dir, ["merge-base", "--is-ancestor", "HEAD", base]);
  if (!merged.ok) {
    if (merged.status !== 1) return failed("merge-base", merged);
    const name = base.replace(/^refs\/(?:heads|remotes)\//, "");
    return { obstacle: `has commits that are not in ${name.split("/").some(ignored) ? "the default branch" : name}; a squash or rebase merge looks like this` };
  }
  const top = git(dir, ["rev-parse", "--show-toplevel"]);
  if (!top.ok) return failed("rev-parse", top);
  if (!top.out || realPath(top.out) !== realPath(dir)) return { obstacle: "Git reports a different top folder" };
  const status = git(dir, ["status", "--porcelain", "--untracked-files=normal", "--ignored=matching", "-z"]);
  const entries = status.out.split("\0").filter(Boolean);
  if (entries.some((entry) => !entry.startsWith("!! "))) return { obstacle: "uncommitted or untracked files" };
  if (!status.ok) return failed("status", status);
  return { files: entries.map((entry) => entry.slice(3)) };
}

// Null for a merged, clean worktree that Git can move; otherwise the reason to leave it out.
export const worktreeObstacle = (dir, ignored) => inspectWorktree(dir, ignored).obstacle ?? null;

// The latest change of the files that Git keeps for a checkout: a commit or a staged file is use, too.
export function gitActivity(dir) {
  const gitdir = checkoutGitDir(dir);
  const times = gitdir ? ["HEAD", "index", path.join("logs", "HEAD")].map((name) => lstatOrNull(path.join(gitdir, name))) : [];
  return Math.max(0, ...times.filter(Boolean).flatMap((st) => [st.mtimeMs, st.ctimeMs]));
}

// Whether the logs of a worktree and of its branch show a commit made there. Null when there is no log to tell.
const OWN_COMMIT = /\t(?:(?:commit|cherry-pick|revert|am)\b|rebase\b[^\n:]*\((?:pick|reword|edit|squash|fixup|continue)\)|(?:merge|pull)\b[^\n]*: Merge made)/;
export function hasOwnCommits(dir) {
  const gitdir = checkoutGitDir(dir), common = commonDir(dir);
  if (!gitdir || !common) return null;
  const branch = /^ref: (refs\/heads\/.+)$/m.exec(readSmallFile(path.join(gitdir, "HEAD"), 4096).text ?? "")?.[1];
  const logs = [path.join(gitdir, "logs", "HEAD"), ...(branch ? [path.join(common, "logs", branch)] : [])]
    .map((file) => readSmallFile(file, 1024 * 1024));
  // A log that is too long to read has seen commits.
  if (logs.some((log) => log.code === "E2BIG" || OWN_COMMIT.test(log.text ?? ""))) return true;
  return logs.some((log) => log.text) ? false : null;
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

// What a project declares, or null without a project file. A file that cannot be used, or a declared folder that cannot be
// resolved, disables the project and gives a `problem`. enabled:false still protects the folders but never offers them. A
// declared folder behind an ignored name has the path null.
function readProject(project, view) {
  const file = path.join(project, CONFIG), unusable = (word, message) => ({ project, file, enabled: false, declared: [], problem: { word, message } });
  const { text, code, message } = readSmallFile(file);
  if (code === "ENOENT") return null;
  if (text === undefined) return unusable("unreadable", message);
  try {
    const { ok, errors, config } = interpretConfig(file, text, project);
    if (!ok) return unusable("invalid", errors.join("; "));
    const names = [...new Set([...(config.buildDirs ?? []), ...(config.depDirs ?? [])])];
    return { project, file, enabled: config.enabled !== false, declared: names.map((name) => ({ name, path: follow(path.join(project, name), view) })) };
  } catch (e) { return unusable("unreadable", `a declared folder cannot be resolved (${e.code || e.message})`); }
}

// Everything the rules need, read at one moment. c: context(env). project: the selected project, if any.
//   repos      the checkouts in the repository folders: { name, real }; unread: names of those behind an ignored name.
//   worktrees  the folders below worktrees/ in every work folder.
//   projects   the project files of all of these and of the selected project (see readProject).
//   errors     folders that could not be read, { path, missing }: a repository may be unknown, so no worktree or job moves.
//   blocked    why nothing of the selected project may move: { file?, reason }.
export function readAuthority(c, project, tick = () => {}) {
  const ignored = ignoreMatcher(c.conf), real = (p) => { try { return realPath(p); } catch { return p; } };
  const roots = [c.conf.internalRoot, c.conf.externalCache].map(realPath), works = [...new Set(c.works.map(realPath))];
  const view = { ignored, scopes: [...new Set([path.join(c.home, "dev"), c.conf.devExternal, ...works, ...roots].map(real))] };
  const found = { repos: [], unread: [], errors: [] }, named = new Set(c.conf.devRepoDirs);
  for (const name of new Set(["source", ...named])) { tick(); findRepositories(path.join(c.home, "dev", name), named.has(name), view, found); }
  const worktrees = [], unreadable = [];
  for (const work of works) for (const group of directories(path.join(work, "worktrees"), unreadable, ignored)) {
    tick();
    worktrees.push(...directories(group, unreadable, ignored));
  }
  found.errors.push(...unreadable.map((e) => ({ path: e.path, missing: false })));

  const scope = project ? realPath(project) : null;
  const known = new Map();
  const common = (dir) => { if (!known.has(dir)) known.set(dir, commonDir(dir)); return known.get(dir); };
  // Checkouts that share a Git folder are one project; a folder without Git is one by itself.
  const identity = (dir) => common(dir) ?? dir;
  const sameProject = (dir) => scope !== null && identity(dir) === identity(scope);

  const checkouts = [...found.repos.map((repo) => repo.real), ...(scope ? [scope] : [])];
  // A common directory may be stored separately, even under a path named .git. Only a project discovered by policy or named
  // explicitly can establish the primary.
  const primary = new Set();
  const projects = [];
  for (const dir of new Set([...checkouts, ...worktrees])) {
    tick();
    if (checkouts.includes(dir)) { const gitdir = checkoutGitDir(dir); if (gitdir && gitdir === common(dir)) primary.add(gitdir); }
    // Whoever selects a project behind an ignored name wants it read: only its declared folders are still held to the rule.
    const entry = readProject(dir, dir === scope ? { ignored, scopes: view.scopes.filter((root) => !inside(root, dir) ||
      !path.relative(root, dir).split(path.sep).some(ignored)) } : view);
    if (entry) projects.push(entry);
  }

  const blocked = [];
  if (scope) {
    let problem = null;
    try { if (!fs.statSync(scope).isDirectory()) problem = "not a directory"; } catch (e) { problem = e.code === "ENOENT" ? "not a directory" : e.code; }
    if (problem) blocked.push({ reason: problem });
    else {
      if (common(scope) !== null && !primary.has(common(scope))) blocked.push({ reason: "its primary checkout is outside the configured repository folders" });
      for (const entry of projects.filter((p) => !p.enabled && sameProject(p.project)))
        blocked.push({ file: entry.file, reason: entry.problem ? `${entry.problem.word}: ${entry.problem.message}` : "disabled" });
    }
  }
  return { ...found, ignored, roots, works, worktrees, scope, common, identity, sameProject, primary, projects, blocked };
}

// The selected project's own declarations.
export const ownDeclarations = (a) => a.projects.find((entry) => entry.project === a.scope && entry.enabled)?.declared ?? [];

// Whether a project file or a repository that was not read may declare the same folders as the selected project.
export const claimsUncertain = (a) => a.errors.length > 0 || a.unread.length > 0 ||
  a.projects.some((entry) => entry.problem || (!a.sameProject(entry.project) && entry.declared.some((d) => d.path === null)));

export const OTHER_PROJECT = "belongs to another project";
export const CLAIMED_ELSEWHERE = "claimed by another project";
export const OUTSIDE_CACHE = "outside the cache roots; only folders in a cache root can be moved";
const DISABLED = "the project file is disabled or invalid";

// Why the folder may not move, or null. kind: a worktree, b job folder, c declared build or dependency folder. Whether the
// folder's contents allow it is a separate question (see worktreeObstacle, and protection in cleanup.mjs).
export function refusal(a, kind, item) {
  if (a.blocked.length) return "the selected project is disabled, invalid or not known";
  // No root or aggregate, even if a project claims it or a work folder is misconfigured.
  if (a.roots.some((root) => inside(item, root) || path.dirname(item) === root)) return "a cache root or one of its main folders is never moved whole";
  if (kind === "c") return claimRefusal(a, item);
  if (a.errors.length) return "a repository or work folder cannot be read";
  if (kind === "a") return worktreeRefusal(a, item);
  return kind === "b" ? jobRefusal(a, item) : "unknown kind of folder";
}

// The names from worktrees/ or jobs/ of one of the work folders down to the item; none when it lies elsewhere.
function namesBelow(a, folder, item) {
  const base = a.works.map((work) => path.join(work, folder)).find((dir) => dir !== item && inside(dir, item));
  return base ? path.relative(base, item).split(path.sep) : [];
}

function worktreeRefusal(a, item) {
  if (namesBelow(a, "worktrees", item).length !== 2) return "not in a worktrees folder";
  const common = a.common(item);
  // A worktree is the selected project's only when its Git folder is the project's own (no folder-name rule).
  if (a.scope && (common === null || !a.sameProject(item))) return OTHER_PROJECT;
  if (common === null) return "unreadable Git directory";
  if (!a.primary.has(common)) return "its primary checkout is outside the configured repository folders";
  return a.projects.some((entry) => !entry.enabled && a.identity(entry.project) === common) ? DISABLED : null;
}

function jobRefusal(a, item) {
  const names = namesBelow(a, "jobs", item), key = nameKey(names[0] ?? "");
  if (names.length !== 1 && names.length !== 2) return "not in a jobs folder";
  if (a.scope) {
    // Jobs are filed under the names of the project's checkouts; its own folder name counts only when none is known.
    const known = a.repos.filter((repo) => a.sameProject(repo.real)).map((repo) => repo.name);
    if (!(known.length ? known : [path.basename(a.scope)]).some((name) => nameKey(name) === key)) return OTHER_PROJECT;
  }
  if (a.unread.some((name) => nameKey(name) === key)) return "its repository is behind an ignored name and was not read";
  const owners = new Set(a.repos.filter((repo) => nameKey(repo.name) === key).map((repo) => a.identity(repo.real)));
  if (a.projects.some((entry) => !entry.enabled && (nameKey(path.basename(entry.project)) === key || owners.has(a.identity(entry.project))))) return DISABLED;
  if (a.scope ? [...owners].some((owner) => owner !== a.identity(a.scope)) : owners.size > 1) return `jobs of another repository named ${names[0]}`;
  if (!a.scope && !owners.size) return `no known repository is named ${names[0]}; it must be in ~/dev/source or in a folder named in DEV_REPO_DIRS`;
  return null;
}

function claimRefusal(a, item) {
  const mine = ownDeclarations(a).filter((d) => d.path === item);
  if (!mine.length) return "the selected project does not declare it";
  if (claimsUncertain(a)) return "another project that was not read may declare it";
  const root = a.roots.find((dir) => inside(dir, item));
  if (!root) return OUTSIDE_CACHE;
  // The name .git is refused in the project file already; a link or another spelling must not reach the same data.
  if (item.split(path.sep).some((part) => nameKey(part) === ".git") || [checkoutGitDir(a.scope), a.common(a.scope)].some((dir) => dir && overlaps(dir, item)))
    return "it is or holds the project's Git data";
  const [area, name] = path.relative(root, item).split(path.sep), key = nameKey(item);
  if (["builds", "scratch"].includes(nameKey(area)) && SESSION_KEY.test(name)) return "the folder of an agent session";
  if (SHARED_FOLDERS.map((folder) => path.join(root, folder)).some((dir) => {
    let target = dir;
    try { target = realPath(dir); } catch { /* the plain path still counts */ }
    return overlaps(nameKey(dir), key) || overlaps(nameKey(target), key);
  })) return "shared between projects";
  if (a.projects.some((entry) => !a.sameProject(entry.project) && entry.declared.some((d) => overlaps(d.path, item)))) return CLAIMED_ELSEWHERE;
  return declarationFor(a, item) ? null : mine[0].refused;
}

// The declaration that gives the selected project authority over the folder, or null.
export function declarationFor(a, item) {
  return ownDeclarations(a).filter((d) => d.path === item).find((d) => {
    if (d.refused === undefined) d.refused = trackedLink(path.join(a.scope, d.name), a.ignored);
    return d.refused === null;
  }) ?? null;
}

// A repository can bring a link of its own to any cache folder, so a link that is stored in Git proves nothing about who
// owns the target. Returns the reason, or null when no such link lies on the way.
function trackedLink(p, ignored) {
  for (const link of linksOn(p)) {
    const dir = path.dirname(link);
    if (!insideRepository(dir)) continue;
    // Listing the whole folder, not the one name, finds the link under another spelling of the same name as well.
    const r = git(dir, ["ls-files", "--stage", "-z", "--", ":(glob)*"]);
    if (!r.ok) return `git ls-files failed: ${gitFailure(r, ignored)}`;
    if (r.out.split("\0").some((line) => line.startsWith("120000 ") && nameKey(line.slice(line.indexOf("\t") + 1)) === nameKey(path.basename(link))))
      return "reached through a link that the repository stores in Git";
  }
  return null;
}

// Every link that following p passes, each with its real parent folder.
function linksOn(p) {
  const links = [];
  let parts = p.split(path.sep).filter(Boolean), current = path.sep;
  while (parts.length && links.length <= 40) {
    const name = parts.shift();
    if (name === "." || name === "..") { if (name === "..") current = path.dirname(current); continue; }
    const next = path.join(current, name);
    if (!lstatOrNull(next)?.isSymbolicLink()) { current = next; continue; }
    links.push(next);
    const target = fs.readlinkSync(next);
    if (path.isAbsolute(target)) current = path.sep;
    parts = [...target.split(path.sep).filter(Boolean), ...parts];
  }
  return links;
}
function insideRepository(dir) {
  for (let p = dir; ; p = path.dirname(p)) {
    if (lstatOrNull(path.join(p, ".git"))) return true;
    if (path.dirname(p) === p) return false;
  }
}

// Asks the same rules again just before each move, without re-walking the folder: null, or the reason to leave it.
export function authorisedForMove(item, c, project) {
  const deadline = performance.now() + AUTHORITY_BUDGET_MS;
  const tick = () => { if (performance.now() > deadline) throw new Error("project authority inspection exceeded its budget"); };
  return refusal(readAuthority(c, project, tick), item.kind, item.path);
}
