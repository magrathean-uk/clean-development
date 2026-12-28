// Moves the approved items of a cleanup list to their own volume's Trash. Nothing here deletes a user's file.
import fs from "node:fs";
import path from "node:path";
import { authorisedForMove, git, gitCommonDir, gitFailure, worktreeObstacle } from "./authority.mjs";
import { candidateBudgetMs, cleanup, lateChange, maxEntries, plainDirectory, protection } from "./cleanup.mjs";
import { VERSION, confPath, loadConf } from "./conf.mjs";
import { inside, realPath } from "./fsutil.mjs";
import { context, freeBytes } from "./storage.mjs";
import { ignoreMatcher, keepFolders } from "./layout.mjs";
import { formatBytes, formatRows, visible } from "./format.mjs";

const trouble = (e) => e.code || e.message;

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
function ensureTrash(volume, trash) {
  if (!plainDirectory(volume)) throw new Error("unsafe volume folder");
  const device = fs.statSync(volume).dev;
  let current = volume;
  for (const part of path.relative(volume, trash).split(path.sep)) {
    current = path.join(current, part);
    try { fs.mkdirSync(current, { mode: 0o700 }); } catch (e) { if (e.code !== "EEXIST") throw e; }
    if (!plainDirectory(current)) throw new Error(`unsafe Trash directory: ${current}`);
    if (fs.statSync(current).dev !== device) throw new Error("Trash is on a different volume");
  }
}

// Whoever owns the user's Trash folder, or may write to it, could rename what this run puts there. (.Trashes above it is
// shared by design.) A drive that keeps no permissions shows open ones on this run's own private folder as well; there
// is nothing to protect on it.
function ownTrash(trash, dir) {
  const folder = fs.lstatSync(trash), own = fs.lstatSync(dir), uid = process.getuid();
  if (folder.uid !== uid || own.uid !== uid) throw new Error("the folder belongs to another user");
  if (folder.mode & 0o022 && !(own.mode & 0o022)) throw new Error("other users can write to the folder");
}

// The manifest can be all that is left to go by, days later or after a run that was stopped, so it explains itself.
const manifestHeader = (now) => [
  `clean-development ${VERSION}: moved here by cleanup --apply on ${new Date(now).toISOString()}`,
  "Columns: move, original path, name in this folder, kind, bytes, reason. Written directly before an item is moved.",
  "Columns: moved, name in this folder. Written directly after the move. When this line is missing, check whether the item moved.",
  "Kinds: a = Git worktree, b = completed job, c = folder that a project declares.",
  'To restore b or c: mv "<this folder>/<name>" "<original path>"',
  'Before that, look at the original path of c. Normally an empty folder is there: remove it with rmdir "<original path>". If nothing is there, go on with mv. If rmdir refuses, the folder is in use again: move it aside first.',
  'To restore a: git -C "<this folder>/<name>" worktree move "<this folder>/<name>" "<original path>"'
].map((line) => `# ${line}`).join("\n");

// Rescans (scoped, bounded and locked as the preview) and applies only if the rescan has the approved id. onProgress gets
// { type: "manifest", path } for each Trash folder and { type: "moved", path, destination } after each move, so that a
// run that is stopped has already said where things are.
export function applyCleanup(env = process.env, { id, skip, project, now = Date.now(), onProgress } = {}) {
  // Without a policy nobody has said which folders to keep or ignore. The preview may still show what the defaults find.
  if (loadConf(env).policyMissing) {
    return { status: 3, error: `cleanup refused: ${confPath(env)} is missing or has no settings, so nothing says which folders to keep; nothing moved. ` +
      "Restore or write it, then run the preview again" };
  }
  // No writes, including creating the Trash, until the complete list matches.
  const result = cleanup(env, { project, now });
  if (result.incomplete) return { status: 3, error: "cleanup refused: rescan incomplete (time budget reached); nothing moved. Select one project with --project, or raise CLEAN_DEV_CLEANUP_BUDGET_S" };
  if (id !== result.id) return { status: 3, error: "cleanup refused: list changed or id does not match; nothing moved. Run the preview again with the same --project and review the new list" };
  const excluded = new Set();
  if (skip !== undefined) {
    if (typeof skip !== "string" || !/^[1-9]\d*(?:,[1-9]\d*)*$/.test(skip)) throw new Error("--skip needs comma-separated row numbers");
    for (const value of skip.split(",")) {
      const row = Number(value);
      if (!Number.isSafeInteger(row) || row > result.items.length || excluded.has(row)) throw new Error(`invalid --skip row: ${value}`);
      excluded.add(row);
    }
  }
  const c = { ...context(env), env }, groups = new Map(), refused = new Set(), moved = [], failed = [];
  const keep = keepFolders(c.conf, c.home), ignored = ignoreMatcher(c.conf);
  const stamp = new Date(now).toISOString().replace(/[-:]/g, "");
  // A progress line that cannot be written must not change what is moved.
  const progress = (event) => { try { onProgress?.(event); } catch { /* the result says the same */ } };

  function retract(group, offset) {
    try { fs.ftruncateSync(group.fd, offset); fs.fsyncSync(group.fd); }
    catch (e) { failed.push({ path: group.manifest, error: `manifest repair failed: ${trouble(e)}` }); }
  }
  // Adds one synced line and returns where it starts. A line that cannot be written whole is taken back.
  function record(group, text) {
    const offset = fs.fstatSync(group.fd).size, line = Buffer.from(`${text}\n`);
    try {
      if (fs.writeSync(group.fd, line, 0, line.length, offset) !== line.length) throw new Error("incomplete manifest write");
      fs.fsyncSync(group.fd);
    } catch (e) { retract(group, offset); throw e; }
    return offset;
  }
  // A Trash that failed once is not tried again: every other item would only repeat the same error.
  function unusable(trash, e) {
    refused.add(trash);
    return new Error(`cannot use the Trash at ${trash}: ${trouble(e)}`);
  }
  // This run's folder in one volume's Trash, with the beginning of its manifest.
  function openGroup({ volume, trash }) {
    let dir, fd;
    try {
      ensureTrash(volume, trash);
      dir = fs.mkdtempSync(path.join(trash, `clean-development-${stamp}-`));
      fs.chmodSync(dir, 0o700);
      ownTrash(trash, dir);
      const manifest = path.join(dir, "MANIFEST.txt");
      fd = fs.openSync(manifest, "wx", 0o600);
      const group = { volume, trash, dir, manifest, fd, moved: 0, bytes: 0, allocated: 0 };
      record(group, manifestHeader(now));
      groups.set(trash, group);
      progress({ type: "manifest", path: manifest });
      return group;
    } catch (e) {
      if (fd !== undefined) try { fs.closeSync(fd); } catch { /* the first error counts */ }
      if (dir) try { fs.rmdirSync(dir); } catch { /* not empty: it holds a manifest */ }
      throw unusable(trash, e);
    }
  }
  function landed(group, item, destination, mode) {
    moved.push({ ...item, destination, manifest: group.manifest });
    group.moved++; group.bytes += item.bytes; group.allocated += item.allocated;
    try { record(group, `moved\t${JSON.stringify(path.basename(destination))}`); }
    catch (e) { failed.push({ path: group.manifest, error: `cannot record that ${item.path} was moved: ${trouble(e)}` }); }
    // The project reaches a declared folder through a link. An empty folder in the old place keeps that link working, so
    // that the next build can write there.
    if (item.kind === "c") try { fs.mkdirSync(item.path, { mode: 0o700 }); fs.chmodSync(item.path, mode & 0o7777); }
      catch (e) { if (e.code !== "EEXIST") failed.push({ path: item.path, error: `moved, but no empty folder could be put in its place: ${trouble(e)}` }); }
    progress({ type: "moved", path: item.path, destination });
  }

  // The selected project can be a worktree in its own list. It goes last, because the rules for the others need it.
  const scope = project ? realPath(project) : null, holdsScope = (item) => Number(scope !== null && inside(item.path, scope));
  for (const [index, item] of [...result.items.entries()].sort(([, x], [, y]) => holdsScope(x) - holdsScope(y))) {
    if (excluded.has(index + 1)) continue;
    let group, offset, source, destination;
    try {
      if (!plainDirectory(item.path)) throw new Error("candidate is no longer a plain directory");
      source = fs.statSync(item.path);
      const target = trashFor(item.path, c);
      if (refused.has(target.trash)) throw new Error("the Trash of this volume cannot be used, see above");
      if (fs.statSync(target.volume).dev !== source.dev) throw new Error("Trash is on a different volume");
      let repository;
      if (item.kind === "a") {
        repository = gitCommonDir(item.path);
        if (!repository) throw new Error("cannot identify worktree repository");
      }
      group = groups.get(target.trash) ?? openGroup(target);
      destination = path.join(group.dir, `${index + 1}-${path.basename(item.path)}`);
      // Everything is checked again before the move is recorded: a keep marker, an ignored name or any change to the
      // approved fingerprint since the list was made leaves the item where it is (see CONTRACT.md).
      const unauthorised = authorisedForMove(item, c, project);
      if (unauthorised !== null) throw new Error(`candidate changed: ${unauthorised}`);
      if (!plainDirectory(item.path)) throw new Error("candidate changed: no longer a plain directory");
      if (item.kind === "a") {
        const obstacle = worktreeObstacle(item.path, ignored);
        if (obstacle || gitCommonDir(item.path) !== repository)
          throw new Error(`candidate changed: worktree is no longer merged and clean${obstacle ? ` (${obstacle})` : ""}`);
      }
      const budget = { maxEntries: maxEntries(env), deadline: performance.now() + candidateBudgetMs(env) };
      const recheck = protection(item.path, { keep, ignored, kind: item.kind, budget });
      if (recheck.kept) throw new Error(`candidate changed: kept (${recheck.kept})`);
      if (recheck.skipped) throw new Error(`candidate changed: ${recheck.skipped}`);
      const f = recheck.fingerprint;
      if (f.bytes !== item.bytes || f.count !== item.count || f.newest !== item.newest) throw new Error("candidate changed since the list was approved");
      // Reading the item again can take a minute, long enough for a drive to be taken away.
      trashFor(item.path, c);
      if (!plainDirectory(group.dir) || fs.statSync(group.dir).dev !== source.dev) throw new Error("Trash is on a different volume");
      const late = lateChange(item.path, ignored);
      if (late) throw new Error(`candidate changed: ${late}`);
      // The line comes directly before the move and its "moved" line directly after it, so that a run stopped at any
      // point leaves at most one item to look up.
      // The reason is one line already: cleanup() has made the names in it visible.
      const columns = ["move", JSON.stringify(item.path), JSON.stringify(path.basename(destination)), item.kind, item.bytes, item.reason];
      try { offset = record(group, columns.join("\t")); } catch (e) { throw unusable(group.trash, e); }
      if (item.kind === "a") {
        const move = git(repository, [`--git-dir=${repository}`, "worktree", "move", item.path, destination]);
        if (!move.ok) throw new Error(`git worktree move failed: ${gitFailure(move, ignored)}`);
      } else fs.renameSync(item.path, destination); // EXDEV is an item failure; there is no copy fallback.
      offset = undefined;
      landed(group, item, destination, source.mode);
    } catch (e) {
      let inspect = "";
      if (offset !== undefined) {
        // The move was tried. Its line goes only when the item is certainly still in the old place.
        const [before, after] = [item.path, destination].map((p) => {
          try { return fs.lstatSync(p); } catch (error) { return error.code === "ENOENT" ? null : undefined; }
        });
        const same = (stat) => stat?.dev === source.dev && stat.ino === source.ino;
        if (after === null && same(before)) retract(group, offset);
        else {
          inspect = ` (inspect ${group.manifest})`;
          if (same(after)) landed(group, item, destination, source.mode);
        }
      }
      failed.push({ path: item.path, error: `${trouble(e)}${inspect}` });
    }
  }
  // Every line is synced already, so a failed close loses nothing and must not hide the result.
  for (const group of groups.values()) try { fs.closeSync(group.fd); }
    catch (e) { failed.push({ path: group.manifest, error: `cannot close the manifest: ${trouble(e)}` }); }
  const total = (key) => moved.reduce((sum, item) => sum + item[key], 0);
  return { status: failed.length ? 1 : 0, moved, bytes: total("bytes"), allocated: total("allocated"), failed,
    volumes: [...groups.values()].filter((g) => g.moved)
      .map((g) => ({ path: g.volume, bytes: g.bytes, allocated: g.allocated, free: freeBytes(g.volume) })) };
}

export function applyText(result, { skipped = 0, width } = {}) {
  if (result.error) return visible(result.error);
  const manifests = [...new Set(result.moved.map((item) => item.manifest))];
  return [`moved: ${result.moved.length} ${result.moved.length === 1 ? "item" : "items"}, ${formatBytes(result.allocated)}`,
    ...(result.failed.length ? [`errors reported: ${result.failed.length}`] : []),
    ...(skipped ? [`skipped by request: ${skipped} ${skipped === 1 ? "item" : "items"}`] : []),
    ...(!result.moved.length && !skipped && !result.failed.length ? ["No candidates were selected."] : []),
    ...result.volumes.flatMap((volume) => [`volume: ${visible(volume.path)}`, ...formatRows([
      { label: "volume moved", value: formatBytes(volume.allocated) },
      { label: "free", value: formatBytes(volume.free) }
    ], { width })]),
    ...result.moved.flatMap((item) => formatRows([
      { label: "original", value: visible(item.path) }, { label: "Trash", value: visible(item.destination) }
    ], { width })),
    ...formatRows(manifests.map((file) => ({ label: "manifest", value: visible(file) })), { width }),
    ...(result.moved.some((item) => item.kind !== "a") ? ["To restore a folder, move the folder from Trash back to its original path."] : []),
    ...(result.moved.some((item) => item.kind === "c") ? ["Where a project declares the folder, look at the original path first. If an empty folder is there, remove it with rmdir. If the folder is in use again, move it aside."] : []),
    ...(result.moved.some((item) => item.kind === "a") ? ['To restore a worktree, run git -C "<Trash path>" worktree move "<Trash path>" "<original path>".'] : []),
    ...(result.moved.length ? ["Space returns when the Trash is emptied."] : []),
    ...result.failed.map((entry) => `error: ${visible(entry.path)} (${visible(entry.error)})`)].join("\n");
}
