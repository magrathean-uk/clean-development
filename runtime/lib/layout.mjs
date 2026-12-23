// Folder layout as data: a read-only check of the declared roots and generated README files.
// The layout lives in storage.conf (DEV_LAYOUT, DEV_EXTERNAL_LAYOUT and related keys); without it nothing is checked.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { inside, realPath, writeFileAtomic } from "./fsutil.mjs";
import { context } from "./storage.mjs";

const DAY = 86400000;
export const IDLE_DAYS = 14;
export const SIZE_LIMIT = 500 * 1024 * 1024;
const SIZE_BUDGET = 300000;     // entries visited by the whole size scan
const IDLE_BUDGET = 20000;      // entries visited per work folder
const LISTING_LIMIT = 5000;     // entries read from one directory
// Rebuildable trees that do not show whether work in a folder is active.
const IDLE_SKIP = new Set([".git", "node_modules", ".build", "DerivedData", "target", "dist", "build", ".venv", "__pycache__"]);
export const KEEP_MARKER = ".clean-development-keep";

function globMatcher(patterns) {
  const res = patterns.map((p) => new RegExp(`^${p.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`));
  return (name) => res.some((re) => re.test(name));
}

// Names only: ignored names are dropped here, before any caller reads their metadata. `complete` is false when the
// folder could not be read or held more than `limit` names.
function list(dir, ignored, limit) {
  try {
    const names = fs.readdirSync(dir).sort().filter((name) => !ignored(name));
    return { names: names.slice(0, limit), complete: names.length <= limit };
  } catch { return { names: [], complete: false }; }
}
const lstat = (p) => { try { return fs.lstatSync(p); } catch { return null; } };

// One rule everywhere: a name in DEV_IGNORE or DEV_EXTERNAL_IGNORE is ignored at every level of both roots, the work
// root and the cache roots (layout check and clean-up alike).
export const ignoreMatcher = (conf) => globMatcher([...conf.devIgnore, ...conf.devExternalIgnore]);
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

// Resolves a link one component at a time with lstat and readlink. A component below a scope root whose name is ignored
// stops the resolution before it is read ({ ignored: true }); a missing component or a loop is { broken: true }. For a
// missing component, `path` is the full path that could not be reached and `rest` the parts that were not resolved.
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
    current = next;
  }
  return { target: current };
}
const MAX_README_BYTES = 1024 * 1024;
// Read only a bounded regular file, without following a link or blocking on a pipe.
function readNoFollow(p) {
  const fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_README_BYTES) throw new Error(`${p} is not a small regular README`);
    const content = Buffer.alloc(stat.size + 1);
    let read = 0;
    while (read < content.length) {
      const count = fs.readSync(fd, content, read, content.length - read, null);
      if (count === 0) break;
      read += count;
    }
    if (read !== stat.size) throw new Error(`${p} changed while being read`);
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content.subarray(0, read));
  } finally { fs.closeSync(fd); }
}
const realOrSelf = (p) => { try { return fs.realpathSync(p); } catch { return p; } };

const cell = (text) => String(text).replace(/[\\|]/g, "\\$&");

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
    `# ${self.display}`, "",
    "Generated by `clean-development layout --write-readmes` from `~/dev/machine/storage.conf`. Change the layout there, not here.", "",
    "| Folder | Class | Purpose | Drive |", "| --- | --- | --- | --- |",
    ...rows.map(([name, cls, purpose, drive]) => `| \`${cell(name)}/\` | ${cls} | ${cell(purpose || "-")} | ${cell(drive)} |`), "",
    "Classes: keep is durable work, rebuild can be restored or cloned again, scratch is safe to wipe.", "",
    "## Placement rules", "",
    ...rules.map((rule, i) => `${i + 1}. ${rule}`), ""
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

// `complete` is false when the budget ran out or an entry could not be read: newer work may exist. As above, a listing is
// cut only where the budget would run out anyway.
function boundedNewest(item, ignored, budget) {
  let newest = 0, left = budget, complete = true;
  const stack = [item];
  while (stack.length && left-- > 0) {
    const p = stack.pop();
    const st = lstat(p);
    if (!st) { complete = false; continue; }
    newest = Math.max(newest, st.mtimeMs);
    if (!st.isDirectory()) continue;
    const listing = list(p, (name) => ignored(name) || IDLE_SKIP.has(name), left + 1);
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
  limits: { sizeBudget = SIZE_BUDGET, idleBudget = IDLE_BUDGET, listingLimit = LISTING_LIMIT } = {} } = {}) {
  const c = context(env);
  if (!c.conf.valid) throw new Error(`invalid storage policy: ${c.conf.errors.join("; ")}`);
  if (c.conf.layoutErrors.length) throw new Error(`invalid layout: ${c.conf.layoutErrors.join("; ")}`);
  const result = { roots: [], findings: [], info: [], notes: [] };
  const { roots, ignored: anyIgnored } = layoutRoots(c.conf, c.home);
  if (!roots.some((r) => r.entries.length)) { result.notes.push("no layout in storage.conf; layout check skipped"); return result; }
  const finding = (kind, p, detail) => result.findings.push({ kind, path: p, detail });
  // What could not be judged is a note, once per text. A path with an ignored name below a root is never printed.
  const bases = [...roots.map((r) => r.path), c.work].filter(Boolean);
  const hidden = (p) => bases.some((b) => inside(b, p) && path.relative(b, p).split(path.sep).filter(Boolean).some(anyIgnored));
  const note = (p, text) => { const line = `${p} ${text}`; if (!hidden(p) && !result.notes.includes(line)) result.notes.push(line); };
  const names = (dir) => {
    const listing = list(dir, anyIgnored, listingLimit);
    if (!listing.complete) note(dir, "is too large or not readable; not all of its entries were checked");
    return listing.names;
  };
  const active = roots.filter((r) => {
    if (!r.entries.length) return false;
    let checked = false;
    if (r.name === "external" && !c.mounted) result.notes.push(`${c.conf.externalVolume} not mounted; external layout checks skipped`);
    else if (!lstat(r.path)?.isDirectory()) result.notes.push(`${r.path} missing; its layout checks skipped`);
    else checked = true;
    result.roots.push({ name: r.name, path: r.path, checked });
    return checked;
  });
  // Link resolution stops at an ignored name inside any root the ignore lists cover.
  const scopes = [...roots.map((r) => r.path), c.work, c.conf.internalRoot, c.conf.externalCache].filter(Boolean).map(realOrSelf);
  // Declared folders of every reachable root, resolved by the same rule (never through an ignored name), for
  // compatibility links.
  const declared = active.flatMap((r) => r.entries.map((e) => path.join(r.path, e.name)))
    .map((p) => resolveLink(p, anyIgnored, scopes).target ?? null).filter(Boolean);
  const allow = c.conf.DEV_DOT_ALLOW;
  for (const r of active) {
    const known = new Set(r.entries.map((e) => e.name));
    for (const name of names(r.path)) {
      // Ignored names were dropped before any metadata was read.
      if (known.has(name) || name === "README.md" || (name.startsWith(".") && allow.has(name))) continue;
      const p = path.join(r.path, name), st = lstat(p);
      if (!st) continue;
      if (st.isSymbolicLink()) {
        const resolved = resolveLink(p, anyIgnored, scopes);
        if (resolved.ignored) continue;
        // A link to the external volume cannot be judged while the volume is away; it works again after mounting.
        if (resolved.path && !c.mounted && c.conf.mountPoint && inside(c.conf.mountPoint, resolved.path)) {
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
    const body = readmeBody(c.conf, c.home, r.name);
    try {
      const current = existingReadme(readme);
      if (current === null) finding("readme-drift", readme, "missing; run clean-development layout --write-readmes");
      else if (current !== body && current !== managedReadme(body)) {
        finding("readme-drift", readme, isManagedReadme(current)
          ? "differs from the layout; run clean-development layout --write-readmes"
          : "existing content will be preserved; move it aside before generating a README");
      }
    } catch { finding("readme-drift", readme, "unsafe or unreadable README; move it aside before generating a README"); }
  }
  const mac = active.find((r) => r.name === "internal");
  if (mac && c.conf.devRepoDirs.length) {
    // Git repositories belong in the repository folders. Scratch and rebuild folders are not searched.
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
  if (cheap) return result;
  if (mac && c.conf.devSizeDirs.length) {
    const budget = { left: sizeBudget };
    for (const dir of c.conf.devSizeDirs.flatMap((pattern) => expand(mac.path, pattern, anyIgnored, names))) {
      for (const name of names(dir)) {
        const p = path.join(dir, name), st = lstat(p);
        if (!st || st.isSymbolicLink()) continue;
        const size = boundedSize(p, SIZE_LIMIT, budget, anyIgnored);
        if (size === null) break;
        if (size.bytes > SIZE_LIMIT) finding("oversize", p, `over ${SIZE_LIMIT / 1024 / 1024} MB; move it to the external drive under the same path`);
        else if (!size.complete) note(p, "is not fully readable; its size was not fully checked");
      }
      if (budget.left <= 0) { result.notes.push(`size scan stopped after ${sizeBudget} entries`); break; }
    }
  }
  if (!c.work) result.notes.push("no usable work root; idle-work checks skipped");
  for (const kind of c.work ? ["worktrees", "jobs"] : []) {
    const base = path.join(c.work, kind);
    if (!lstat(base)?.isDirectory()) continue;
    for (const group of names(base)) {
      if (!lstat(path.join(base, group))?.isDirectory()) continue;
      for (const task of names(path.join(base, group))) {
        const p = path.join(base, group, task);
        if (!lstat(p)?.isDirectory()) continue;
        const { newest, complete } = boundedNewest(p, anyIgnored, idleBudget);
        const idle = Math.floor((now - newest) / DAY);
        if (idle <= IDLE_DAYS) continue;
        if (complete) finding("idle-work", p, `idle ${idle} days`);
        else note(p, "is too large or not fully readable; idle time not judged");
      }
    }
  }
  return result;
}

export function layoutText(result) {
  const partial = result.roots.some((root) => !root.checked) || result.notes.length > 0;
  return [...result.roots.map((root) => `${root.name} root ${root.checked ? "checked" : "skipped"}: ${root.path}`),
    ...result.findings.map((finding) => `finding: ${finding.path} (${finding.detail})`),
    ...result.info.map((entry) => `info: ${entry.path} (${entry.detail})`),
    ...result.notes.map((n) => `note: ${n}`),
    ...(result.roots.length ? [result.findings.length
      ? `layout: ${result.findings.length} finding${result.findings.length === 1 ? "" : "s"}${partial ? " (partial inspection)" : ""}`
      : partial ? "layout: no findings in the parts checked (partial inspection)" : "layout: clean"] : [])].join("\n");
}

export function writeReadmes(env = process.env) {
  const c = context(env);
  if (!c.conf.valid) throw new Error(`invalid storage policy: ${c.conf.errors.join("; ")}`);
  if (c.conf.layoutErrors.length) throw new Error(`invalid layout: ${c.conf.layoutErrors.join("; ")}`);
  const lines = [], pending = [];
  const { roots } = layoutRoots(c.conf, c.home);
  if (!roots.some((r) => r.entries.length)) return ["note: no layout in storage.conf; nothing written"];
  for (const r of roots) {
    if (!r.entries.length) continue;
    if (r.name === "external" && !c.mounted) { lines.push(`note: ${c.conf.externalVolume} not mounted; ${r.path}/README.md not written`); continue; }
    if (!lstat(r.path)?.isDirectory()) { lines.push(`note: ${r.path} missing; README not written`); continue; }
    const file = path.join(r.path, "README.md");
    if (lstat(file)?.isSymbolicLink()) throw new Error(`${file} is a symlink; refusing to replace it`);
    const body = readmeBody(c.conf, c.home, r.name), current = existingReadme(file);
    if (current !== null && current !== body && !isManagedReadme(current)) {
      throw new Error(`${file} contains existing content; move it aside before generating a README`);
    }
    const text = managedReadme(body);
    if (text !== current) pending.push({ file, text, current });
  }
  for (const { file, text, current } of pending) {
    if (!lstat(path.dirname(file))?.isDirectory() || existingReadme(file) !== current) throw new Error(`${file} changed before writing`);
    writeFileAtomic(file, text, 0o644, { exclusive: current === null });
    lines.push(`wrote ${file}`);
  }
  return lines;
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
