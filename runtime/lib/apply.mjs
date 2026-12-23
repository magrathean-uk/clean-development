// Moves the approved items of a cleanup list to their own volume's Trash. Nothing here deletes a user's file.
import fs from "node:fs";
import path from "node:path";
import { authorisedForMove, git, gitCommonDir, gitFailure, worktreeObstacle } from "./authority.mjs";
import { CANDIDATE_BUDGET_MS, cleanup, lateChange, maxEntries, plainDirectory, protection } from "./cleanup.mjs";
import { inside, realPath } from "./fsutil.mjs";
import { context, freeBytes } from "./storage.mjs";
import { ignoreMatcher, keepFolders } from "./layout.mjs";
import { formatBytes, formatRows, visible } from "./format.mjs";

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

// Rescans (scoped, bounded and locked as the preview) and applies only if the rescan has the approved id.
export function applyCleanup(env = process.env, { id, skip, project, now = Date.now() } = {}) {
  // No writes, including creating the Trash, until the complete list matches.
  const result = cleanup(env, { project, now });
  if (result.incomplete) return { status: 3, error: "cleanup refused: rescan incomplete (time budget reached); nothing moved" };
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
        if (item.kind === "a") {
          const obstacle = worktreeObstacle(item.path, ignored);
          if (obstacle || gitCommonDir(item.path) !== repository)
            throw new Error(`candidate changed: worktree is no longer merged and clean${obstacle ? ` (${obstacle})` : ""}`);
        }
        const recheck = protection(item.path, keep, ignored, { maxEntries: entryCap, deadline: performance.now() + CANDIDATE_BUDGET_MS });
        if (recheck.kept) throw new Error(`candidate changed: kept (${recheck.kept})`);
        if (recheck.hidden) throw new Error("candidate changed: contains an ignored name");
        const f = recheck.fingerprint;
        if (f.bytes !== item.bytes || f.count !== item.count || f.newest !== item.newest) throw new Error("candidate changed since the list was approved");
        const late = lateChange(item.path, ignored);
        if (late) throw new Error(`candidate changed: ${late}`);
        moveAttempted = true;
        if (item.kind === "a") {
          const move = git(repository, [`--git-dir=${repository}`, "worktree", "move", item.path, destination]);
          if (!move.ok) throw new Error(`git worktree move failed: ${gitFailure(move, ignored)}`);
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
  if (result.error) return visible(result.error);
  const manifests = [...new Set(result.moved.map((item) => item.manifest))];
  return [`moved: ${result.moved.length} ${result.moved.length === 1 ? "item" : "items"}, ${formatBytes(result.bytes)}`,
    ...(result.failed.length ? [`errors reported: ${result.failed.length}`] : []),
    ...(skipped ? [`skipped by request: ${skipped} ${skipped === 1 ? "item" : "items"}`] : []),
    ...(!result.moved.length && !skipped && !result.failed.length ? ["No candidates were selected."] : []),
    ...result.volumes.flatMap((volume) => [`volume: ${visible(volume.path)}`, ...formatRows([
      { label: "volume moved", value: formatBytes(volume.bytes) },
      { label: "free", value: formatBytes(volume.free) }
    ], { width })]),
    ...result.moved.flatMap((item) => formatRows([
      { label: "original", value: visible(item.path) }, { label: "Trash", value: visible(item.destination) }
    ], { width })),
    ...formatRows(manifests.map((file) => ({ label: "manifest", value: visible(file) })), { width }),
    ...(result.moved.some((item) => item.kind !== "a") ? ["To restore a folder, move the folder from Trash back to its original path."] : []),
    ...(result.moved.some((item) => item.kind === "a") ? ['To restore a worktree, run git -C "<Trash path>" worktree move "<Trash path>" "<original path>".'] : []),
    ...(result.moved.length ? ["Space returns when the Trash is emptied."] : []),
    ...result.failed.map((entry) => `error: ${visible(entry.path)} (${visible(entry.error)})`)].join("\n");
}
