// Folder layout as data: a read-only check of the declared roots and generated README files.
// The layout lives in storage.conf (DEV_LAYOUT, DEV_EXTERNAL_LAYOUT and related keys); without it nothing is checked.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { formatBytes, visible } from "./format.mjs";
import { inside, realPath, writeFileAtomic } from "./fsutil.mjs";
import { context, plainPath } from "./storage.mjs";

const DAY = 86400000;
export const IDLE_DAYS = 14;
export const SIZE_LIMIT = 500 * 1024 * 1024;
const SIZE_BUDGET = 300000;     // entries visited by the whole size scan
const IDLE_BUDGET = 20000;      // entries visited per work folder
const IDLE_TOTAL = 300000;      // entries visited in all work folders together
const LISTING_LIMIT = 5000;     // entries read from one directory
// Rebuildable trees that do not show whether work in a folder is active.
const IDLE_SKIP = new Set([".git", "node_modules", ".build", "DerivedData", "target", "dist", "build", ".venv", "__pycache__"]);
// macOS keeps these at the top of a volume; cleanup moves items to .Trashes.
const VOLUME_FOLDERS = new Set([".Trashes", ".fseventsd", ".Spotlight-V100", ".TemporaryItems", ".DocumentRevisions-V100"]);
export const KEEP_MARKER = ".clean-development-keep";

// Names only: ignored names are dropped here, before any caller reads their metadata. `complete` is false when the
// folder held more than `limit` names or could not be read; `error` is then the reason.
function list(dir, ignored, limit) {
  try {
    const names = fs.readdirSync(dir).sort().filter((name) => !ignored(name));
    return { names: names.slice(0, limit), complete: names.length <= limit };
  } catch (e) { return { names: [], complete: false, error: e }; }
}
const lstat = (p) => { try { return fs.lstatSync(p); } catch { return null; } };

// One rule everywhere: a name in DEV_IGNORE or DEV_EXTERNAL_IGNORE is ignored at every level of both roots, the work
// roots and the cache roots (layout check and clean-up alike). The usual macOS volume treats another letter case or
// Unicode form as the same name, so both are matched, on every volume: ignoring too much is the safe mistake here. `*`
// also matches line breaks. Returns the first pattern that matches, or null.
export function ignoreMatcher(conf) {
  const patterns = [...conf.devIgnore, ...conf.devExternalIgnore].map((pattern) => [pattern,
    new RegExp(`^${pattern.normalize("NFC").split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "isu")]);
  return (name) => { const composed = name.normalize("NFC"); return patterns.find(([, re]) => re.test(composed))?.[0] ?? null; };
}
export function layoutRoots(conf, home) {
  const ignored = ignoreMatcher(conf);
  return {
    ignored,
    roots: [
      { name: "internal", label: "internal", display: "~/dev", path: path.join(home, "dev"), entries: conf.devLayout, ignored },
      { name: "external", label: conf.externalVolume, display: conf.devExternal, path: conf.devExternal, entries: conf.devExternalLayout, ignored }
    ]
  };
}

// One look at a layout root, for the check and for the README files: it is there, it is not reached through a link (which
// would lead to another disk or project), and it can be listed. Returns { names, complete, dev }, or `problem` with
// `blocked` when the user has to repair something.
function openRoot(root, c, limit = LISTING_LIMIT) {
  if (root.name === "external" && !c.mounted) return { problem: `${c.conf.externalVolume} not mounted` };
  const unreadable = (e) => ["ENOENT", "ENOTDIR"].includes(e.code) ? { problem: `${root.path} missing` }
    : { problem: `${root.path} cannot be read (${e.code ?? e.message})`, blocked: true };
  try {
    const folder = fs.statSync(root.path).isDirectory();
    if (!folder || !plainPath(root.name === "external" ? c.conf.mountPoint : c.home, root.path)) {
      return { problem: `${root.path} ${folder ? "is reached through a link" : "is not a folder"}`, blocked: true };
    }
    fs.accessSync(root.path, fs.constants.X_OK);
    const { dev } = fs.lstatSync(root.path), { error, ...listing } = list(root.path, root.ignored, limit);
    return error ? unreadable(error) : { ...listing, dev };
  } catch (e) { return unreadable(e); }
}

// Resolves a link one component at a time with lstat and readlink. A component below a scope root whose name is ignored
// stops the resolution before it is read ({ ignored: true }); a missing component or a loop is { broken: true }. For a
// missing component, `path` is the full path that could not be reached and `rest` the parts that were not resolved.
// Every folder counts in the spelling the volume stores, so that a link typed in another letter case is judged alike.
export function resolveLink(p, ignored, scopes) {
  let parts = path.resolve(p).split(path.sep).filter(Boolean), current = path.sep, hops = 0;
  while (parts.length) {
    const name = parts.shift();
    if (name === ".") continue;
    if (name === "..") { current = path.dirname(current); continue; }
    if (ignored(name) && scopes.some((root) => inside(root, current))) return { ignored: true };
    const next = path.join(current, name), st = lstat(next);
    if (!st) return { broken: true, path: path.join(next, ...parts), rest: parts };
    if (st.isSymbolicLink()) {
      if (++hops > 40) return { broken: true };
      let target;
      try { target = fs.readlinkSync(next); } catch { return { broken: true }; }
      if (path.isAbsolute(target)) current = path.sep;
      parts = [...target.split(path.sep).filter(Boolean), ...parts];
      continue;
    }
    current = realOrSelf(next);
  }
  return { target: current };
}
const MAX_README_BYTES = 1024 * 1024;
// Read only a bounded regular file, without following a link or blocking on a pipe.
function readNoFollow(p) {
  const fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_README_BYTES) throw new Error("not a small regular file");
    const content = Buffer.alloc(stat.size + 1);
    let read = 0;
    while (read < content.length) {
      const count = fs.readSync(fd, content, read, content.length - read, null);
      if (count === 0) break;
      read += count;
    }
    if (read !== stat.size) throw new Error("changed while being read");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content.subarray(0, read));
  } finally { fs.closeSync(fd); }
}
const realOrSelf = (p) => { try { return realPath(p); } catch { return p; } };

// Plain text in Markdown: without the backslash a viewer drops <project> as a tag and decodes &lt; as an entity.
const plain = (text) => String(text).replace(/[\\<]|&(?=#?[A-Za-z0-9]+;)/g, "\\$&");
const cell = (text) => plain(text).replace(/\|/g, "\\|");

function readmeBody(conf, home, rootName) {
  const { roots } = layoutRoots(conf, home);
  const self = roots.find((r) => r.name === rootName), other = roots.find((r) => r.name !== rootName);
  const otherNames = new Set(other.entries.map((e) => e.name)), selfNames = new Set(self.entries.map((e) => e.name));
  const both = `${roots[0].label} and ${roots[1].label}`;
  const rows = [
    ...self.entries.map((e) => [e.name, e.class, e.purpose, otherNames.has(e.name) ? both : self.label]),
    ...other.entries.filter((e) => !selfNames.has(e.name)).map((e) => [e.name, e.class, e.purpose, other.label])
  ];
  const rules = conf.devRule.length ? conf.devRule
    : ["Anything not listed here does not belong; `clean-development layout --check` reports it."];
  return [
    `# ${plain(self.display)}`, "",
    "Generated by `clean-development layout --write-readmes` from `~/dev/machine/storage.conf`. Change the layout there, not here.", "",
    "| Folder | Class | Purpose | Drive |", "| --- | --- | --- | --- |",
    ...rows.map(([name, cls, purpose, drive]) => `| \`${cell(name)}/\` | ${cls} | ${cell(purpose || "-")} | ${cell(drive)} |`), "",
    "Classes: keep is durable work, managed is cleared only through `clean-development cleanup`, rebuild can be restored or cloned again, scratch is safe to wipe.", "",
    "## Placement rules", "",
    ...rules.map((rule, i) => `${i + 1}. ${plain(rule)}`), ""
  ].join("\n");
}

const layoutDigest = (body) => createHash("sha256").update(body).digest("hex");
const managedReadme = (body) => `${body}\n<!-- clean-development-layout sha256=${layoutDigest(body)} -->\n`;
function isManagedReadme(current) {
  const marker = /\n<!-- clean-development-layout sha256=([0-9a-f]{64}) -->\n$/.exec(current);
  return marker !== null && marker[1] === layoutDigest(current.slice(0, marker.index));
}

function existingReadme(file) {
  try { return readNoFollow(file); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

function hasGit(dir) { return !!lstat(path.join(dir, ".git")); }

// Stops as soon as the limit is passed or the shared budget runs out (null: unknown). `complete` is false when an entry
// could not be read. Listings are cut only where the budget would run out anyway.
function boundedSize(item, limit, budget, ignored) {
  let bytes = 0, complete = true;
  const stack = [item];
  while (stack.length) {
    const p = stack.pop();
    if (budget.left-- <= 0) return null;
    const st = lstat(p);
    if (!st) { complete = false; continue; }
    if (st.isDirectory()) {
      const listing = list(p, ignored, budget.left + 1);
      if (!listing.complete) complete = false;
      for (const name of listing.names) stack.push(path.join(p, name));
    } else bytes += st.size;
    if (bytes > limit) break;
  }
  return { bytes, complete };
}

// The newest change in a work folder; `active` at the first entry changed after `cutoff`. `complete` is false when a limit
// ran out or an entry could not be read: newer work may exist. As above, a listing is cut only where a limit would run
// out anyway. total: the budget that all work folders share.
function boundedNewest(item, ignored, budget, total, cutoff) {
  let newest = 0, left = budget, complete = true;
  const stack = [item];
  while (stack.length && left-- > 0 && total.left-- > 0) {
    const p = stack.pop();
    const st = lstat(p);
    if (!st) { complete = false; continue; }
    if (st.mtimeMs > cutoff) return { active: true };
    newest = Math.max(newest, st.mtimeMs);
    if (!st.isDirectory()) continue;
    const listing = list(p, (name) => ignored(name) || IDLE_SKIP.has(name), Math.min(left, total.left) + 1);
    if (!listing.complete) complete = false;
    for (const name of listing.names) stack.push(path.join(p, name));
  }
  return { newest, complete: complete && !stack.length };
}

// Expands a DEV_SIZE_DIRS pattern ("records/*", "planner") below root; "*" matches one directory level.
function expand(root, pattern, ignored, names) {
  let current = [root];
  for (const part of pattern.split("/")) {
    const next = [];
    for (const dir of current) {
      if (part === "*") { for (const name of names(dir)) if (lstat(path.join(dir, name))?.isDirectory()) next.push(path.join(dir, name)); }
      else if (!ignored(part) && lstat(path.join(dir, part))?.isDirectory()) next.push(path.join(dir, part));
    }
    current = next;
  }
  return current;
}

// cheap: no size scan and no idle walk (SessionStart). limits: smaller bounds for tests. Throws on invalid policy or
// layout entries.
export function checkLayout(env = process.env, { cheap = false, now = Date.now(),
  limits: { sizeBudget = SIZE_BUDGET, idleBudget = IDLE_BUDGET, idleTotal = IDLE_TOTAL, listingLimit = LISTING_LIMIT } = {} } = {}) {
  const c = context(env);
  if (!c.conf.valid) throw new Error(`invalid storage policy: ${c.conf.errors.join("; ")}`);
  if (c.conf.layoutErrors.length) throw new Error(`invalid layout: ${c.conf.layoutErrors.join("; ")}`);
  const result = { roots: [], findings: [], info: [], notes: [] };
  const { roots, ignored: anyIgnored } = layoutRoots(c.conf, c.home);
  if (!roots.some((r) => r.entries.length)) { result.notes.push("no layout in storage.conf; layout check skipped"); return result; }
  const finding = (kind, p, detail) => result.findings.push({ kind, path: p, detail });
  // What could not be judged is a note, once per text. A path with an ignored name below a root is never printed.
  const bases = [...roots.map((r) => r.path), ...c.works];
  const hidden = (p) => bases.some((b) => inside(b, p) && path.relative(b, p).split(path.sep).filter(Boolean).some(anyIgnored));
  const note = (p, text) => { const line = `${p} ${text}`; if (!hidden(p) && !result.notes.includes(line)) result.notes.push(line); };
  const listed = new Map();
  const names = (dir) => {
    const listing = listed.get(dir) ?? list(dir, anyIgnored, listingLimit);
    if (!listing.complete) note(dir, "is too large or not readable; not all of its entries were checked");
    return listing.names;
  };
  const volumeDevice = () => lstat(c.conf.mountPoint)?.dev;
  const volume = c.mounted ? volumeDevice() : undefined;
  const connected = () => c.mounted && volume !== undefined && volumeDevice() === volume;
  const active = roots.filter((r) => {
    if (!r.entries.length) return false;
    const opened = openRoot(r, c, listingLimit), checked = !opened.problem;
    if (checked) listed.set(r.path, opened);
    else result.notes.push(`${opened.problem}; ${r.name === "external" && !c.mounted ? "external" : "its"} layout checks skipped`);
    result.roots.push({ name: r.name, path: r.path, checked });
    return checked;
  });
  // A drive that went away during the check left empty listings behind. They must not read as a clean root or a missing
  // README, so what was found on it does not count.
  const settled = () => {
    const external = active.find((r) => r.name === "external");
    const same = () => !external || openRoot(external, c, listingLimit).dev === listed.get(external.path).dev;
    if (!c.mounted || (connected() && same())) return result;
    for (const r of result.roots) if (r.name === "external") r.checked = false;
    for (const kind of ["findings", "info"]) result[kind] = result[kind].filter((entry) => !inside(c.conf.mountPoint, entry.path));
    result.notes.push(`${c.conf.externalVolume} was disconnected, changed or became unreadable during the check; nothing on it was judged`);
    return result;
  };
  // Link resolution stops at an ignored name inside any root the ignore lists cover.
  const scopes = [...roots.map((r) => r.path), ...c.works, c.conf.internalRoot, c.conf.externalCache].map(realOrSelf);
  // Declared folders of every reachable root, resolved by the same rule (never through an ignored name), for
  // compatibility links.
  const declared = active.flatMap((r) => r.entries.map((e) => path.join(r.path, e.name)))
    .map((p) => resolveLink(p, anyIgnored, scopes).target ?? null).filter(Boolean);
  const allow = c.conf.DEV_DOT_ALLOW;
  for (const r of active) {
    const known = new Set([...r.entries.map((e) => e.name), "README.md", ...(r.path === c.conf.mountPoint ? VOLUME_FOLDERS : [])]);
    for (const name of names(r.path)) {
      // Ignored names were dropped before any metadata was read.
      if (known.has(name) || (name.startsWith(".") && allow.has(name))) continue;
      const p = path.join(r.path, name), st = lstat(p);
      if (!st) continue;
      if (st.isSymbolicLink()) {
        const resolved = resolveLink(p, anyIgnored, scopes);
        if (resolved.ignored) continue;
        // A link to the external volume cannot be judged while the volume is away; it works again after mounting.
        if (resolved.path && inside(c.conf.mountPoint, resolved.path) && !connected()) {
          if (!resolved.rest.some(anyIgnored)) note(p, "points to a volume that is not mounted; not checked");
          continue;
        }
        const target = resolved.target ?? null;
        if (target && declared.some((d) => inside(d, target))) result.info.push({ kind: "compat-link", path: p, detail: `links to ${target}` });
        else finding("unknown-entry", p, target ? `symlink to ${target}` : "broken symlink");
      } else finding("unknown-entry", p, st.isDirectory() ? "directory not in the layout" : "file not in the layout");
    }
    // The README is checked like any other name: an ignored name, or a link through one, is neither read nor reported.
    if (anyIgnored("README.md")) continue;
    const readme = path.join(r.path, "README.md"), resolved = resolveLink(readme, anyIgnored, scopes);
    if (resolved.ignored) continue;
    if (lstat(readme)?.isSymbolicLink()) { finding("readme-drift", readme, "README.md is a link; replace it with a regular file"); continue; }
    const body = readmeBody(c.conf, c.home, r.name);
    try {
      const current = existingReadme(readme);
      if (current === null) finding("readme-drift", readme, "missing; run clean-development layout --write-readmes");
      else if (current !== body && current !== managedReadme(body)) {
        finding("readme-drift", readme, isManagedReadme(current)
          ? "differs from the layout; run clean-development layout --write-readmes"
          : "existing content will be preserved; move it aside before generating a README");
      }
    } catch (e) {
      finding("readme-drift", readme, ["EACCES", "EPERM"].includes(e.code) ? `cannot be read (${e.code})`
        : "unsafe or unreadable README; move it aside before generating a README");
    }
  }
  const mac = active.find((r) => r.name === "internal");
  const unused = [["DEV_REPO_DIRS", c.conf.devRepoDirs], ["DEV_SIZE_DIRS", c.conf.devSizeDirs]].filter(([, dirs]) => dirs.length).map(([key]) => key);
  if (unused.length && !roots.find((r) => r.name === "internal").entries.length) {
    result.notes.push(`${unused.join(" and ")} checked nothing: ~/dev has no DEV_LAYOUT line`);
  }
  if (mac && c.conf.devRepoDirs.length) {
    // Git repositories belong in the repository folders. Of the other declared folders only keep folders are searched.
    const repoDirs = new Set(c.conf.devRepoDirs);
    const skip = new Set(mac.entries.filter((e) => e.class !== "keep").map((e) => e.name));
    for (const name of names(mac.path)) {
      if (repoDirs.has(name) || skip.has(name)) continue;
      const p = path.join(mac.path, name);
      if (!lstat(p)?.isDirectory()) continue;
      if (hasGit(p)) { finding("stray-repo", p, "Git repository outside the repository folders"); continue; }
      for (const child of names(p)) {
        const q = path.join(p, child);
        if (lstat(q)?.isDirectory() && hasGit(q)) finding("stray-repo", q, "Git repository outside the repository folders");
      }
    }
  }
  if (cheap) return settled();
  if (mac && c.conf.devSizeDirs.length) {
    const budget = { left: sizeBudget };
    const dirs = c.conf.devSizeDirs.flatMap((pattern) => {
      const matches = expand(mac.path, pattern, anyIgnored, names);
      if (!matches.length) {
        result.notes.push(pattern.split("/").some(anyIgnored) ? "a DEV_SIZE_DIRS entry names an ignored folder, which is never measured"
          : `DEV_SIZE_DIRS entry ${pattern} matches no folder below ${mac.path}; nothing measured`);
      }
      return matches;
    });
    for (const dir of dirs) {
      for (const name of names(dir)) {
        const p = path.join(dir, name), st = lstat(p);
        if (!st || st.isSymbolicLink()) continue;
        const size = boundedSize(p, SIZE_LIMIT, budget, anyIgnored);
        if (size === null) break;
        if (size.bytes > SIZE_LIMIT) {
          finding("oversize", p, `over ${formatBytes(SIZE_LIMIT)} (the scan stopped at the limit); move it to the external drive under the same path`);
        } else if (!size.complete) note(p, "is not fully readable; its size was not fully checked");
      }
      if (budget.left <= 0) { result.notes.push(`size scan stopped after ${sizeBudget} entries`); break; }
    }
  }
  if (!c.work) result.notes.push(`no usable work root; ${c.works.length ? "only earlier work folders were checked for idle work" : "idle-work checks skipped"}`);
  // Work stays where it was started when the work root moves, so the earlier roots are checked as well.
  const total = { left: idleTotal }, cutoff = now - (IDLE_DAYS + 1) * DAY;
  let unjudged = 0;
  for (const base of c.works.flatMap((work) => ["worktrees", "jobs"].map((kind) => path.join(work, kind)))) {
    if (!lstat(base)?.isDirectory()) continue;
    for (const group of names(base)) {
      if (!lstat(path.join(base, group))?.isDirectory()) continue;
      for (const task of names(path.join(base, group))) {
        const p = path.join(base, group, task), st = lstat(p);
        if (!st?.isDirectory() || st.mtimeMs > cutoff) continue;
        const { active: recent, newest, complete } = boundedNewest(p, anyIgnored, idleBudget, total, cutoff);
        if (recent) continue;
        if (complete) finding("idle-work", p, `idle ${Math.floor((now - newest) / DAY)} days`);
        else if (total.left <= 0) unjudged++;
        else note(p, "is too large or not fully readable; idle time not judged");
      }
    }
  }
  if (unjudged) result.notes.push(`idle-work check stopped after ${idleTotal} entries; ${unjudged} work folder${unjudged === 1 ? "" : "s"} not judged`);
  return settled();
}

// Names come from the disk, so they are escaped: a line break in one must not look like another line of this report.
export function layoutText(result) {
  const partial = result.roots.some((root) => !root.checked) || result.notes.length > 0;
  return [...result.roots.map((root) => `${root.name} root ${root.checked ? "checked" : "skipped"}: ${visible(root.path)}`),
    ...result.findings.map((finding) => `finding: ${visible(finding.path)} (${visible(finding.detail)})`),
    ...result.info.map((entry) => `info: ${visible(entry.path)} (${visible(entry.detail)})`),
    ...result.notes.map((n) => `note: ${visible(n)}`),
    ...(result.roots.length ? [result.findings.length
      ? `layout: ${result.findings.length} finding${result.findings.length === 1 ? "" : "s"}${partial ? " (partial inspection)" : ""}`
      : partial ? "layout: no findings in the parts checked (partial inspection)" : "layout: clean"] : [])].join("\n");
}

// Writes the README of every root it can. Returns { lines, status }: 0 done, 1 a README or root that the user has to repair
// was left alone, 2 a write failed. One root never keeps the other from being written.
export function writeReadmes(env = process.env) {
  const c = context(env);
  if (!c.conf.valid) throw new Error(`invalid storage policy: ${c.conf.errors.join("; ")}`);
  if (c.conf.layoutErrors.length) throw new Error(`invalid layout: ${c.conf.layoutErrors.join("; ")}`);
  const lines = [], { roots, ignored } = layoutRoots(c.conf, c.home);
  let status = 0;
  const say = (line, code = 0) => { lines.push(visible(line)); status = Math.max(status, code); };
  if (!roots.some((r) => r.entries.length)) say("note: no layout in storage.conf; nothing written");
  for (const r of roots) {
    if (!r.entries.length) continue;
    const file = path.join(r.path, "README.md"), opened = openRoot(r, c);
    if (opened.problem) { say(`note: ${opened.problem}; ${file} not written`, opened.blocked ? 1 : 0); continue; }
    if (ignored("README.md")) { say(`note: README.md is an ignored name; ${file} not written`); continue; }
    if (lstat(file)?.isSymbolicLink()) { say(`note: ${file} is a link and was left alone; replace it with a regular file`, 1); continue; }
    const body = readmeBody(c.conf, c.home, r.name), text = managedReadme(body);
    let current, mode;
    try {
      current = existingReadme(file);
      // The owner's own restriction stays, and a new file is as private as the umask asks.
      mode = current === null ? 0o666 & ~process.umask() : fs.lstatSync(file).mode & 0o777;
    } catch (e) { say(`note: ${file} cannot be read (${e.code ?? e.message}) and was left alone`, 1); continue; }
    if (current === text) { say(`unchanged ${file}`); continue; }
    if (current !== null && current !== body && !isManagedReadme(current)) {
      say(`note: ${file} has content of its own and was left alone; move it aside before generating a README`, 1); continue;
    }
    // Looked at once more directly before the file appears: an edit or another drive under this path wins.
    const beforePublish = () => {
      if (openRoot(r, c).dev !== opened.dev || existingReadme(file) !== current) throw new Error("changed before writing");
    };
    try { writeFileAtomic(file, text, mode, { exclusive: current === null, beforePublish }); say(`wrote ${file}`); }
    catch (e) { say(`error: ${file} not written (${e.code ?? e.message})`, 2); }
  }
  return { lines, status };
}

// Clean-up boundary: declared keep folders, and anything holding or below a keep marker, are never candidates.
export function keepFolders(conf, home) {
  return layoutRoots(conf, home).roots.flatMap((r) => r.entries.filter((e) => e.class === "keep").map((e) => realPath(path.join(r.path, e.name))));
}
export function markedKeep(item) {
  let p = item;
  while (true) {
    if (lstat(path.join(p, KEEP_MARKER))) return true;
    const parent = path.dirname(p);
    if (parent === p) return false;
    p = parent;
  }
}
