---
name: clean-development
description: Storage placement and cleanup guidance for configured macOS development workstations. Use before builds with chosen output paths, VM, container or simulator work, copies between volumes, cleanup offers, large downloads or model pulls, or questions about disk space and file placement.
---

# Clean Development 2026.12.3

Run `clean-development version` before relying on a command. Commands: `report`, `cleanup`, `layout`, `lanes`, `init`. The only hook is a SessionStart line. If the version differs from this heading, trust the command's own `--help` and tell the user that the skill or the runtime needs an update.

The skill can be installed without the runtime. If the command is not found or a routing variable is empty, use the project's own defaults and tell the user that the runtime is not installed, or not loaded in this shell. Do not install it unasked.

## Modes

A shell is in external mode when the configured volume is mounted, passes its checks and its cache is writable, otherwise internal. Each shell checks on its own, so the mode can change mid-session. Never override the routing variables; a nested shell sets `$TMPDIR` again. Check `echo $CLEAN_DEV_MODE $DEVCACHE`. When `clean-development report --check` warns that the shell is outdated, open a new shell. Internal mode supports normal builds; VM images, models and datasets stay at their external paths.

Sourcing `env.zsh` creates the routed folders; `DEV_ENV_INSPECT_ONLY=1` creates nothing. Applications opened from the Dock are not routed.

## Placement

| Work | Location |
| --- | --- |
| Temporary files, previews | `$TMPDIR` |
| Throwaway build output | `$CLEAN_DEV_BUILDS` |
| Dependency caches | `$DEVCACHE/deps/<tool>` (Cargo homes stay host-managed) |
| Worktrees and jobs | `$CLEAN_DEV_WORK/<kind>/<repo>/<task>` |
| VMs, models, datasets | `$DEVLAB`, `$DEVMODELS` or the project's data path |
| Source, evidence, rollback, handovers | The repository or a durable records directory |

Never keep unfinished work, rollback data or evidence only in cache or scratch. Each of the user's own projects declares its Git-ignored `buildDirs` and `depDirs` in `.clean-development.json`, and no build output stays in a main checkout. Bulky task output goes under `$CLEAN_DEV_WORK/jobs/<repo>/<task>`, where `<repo>` is the name of the repository's folder. Stop only jobs you started. Before a download above `BIG_DOWNLOAD_GB`, make sure the external volume is mounted; read that limit from `~/dev/machine/storage.conf`, because the shell does not export it.

Before you return your result, stop and delete only the throwaway simulators, virtual machines and containers that you made for your own checks. Keep anything the user asked for or that holds data, and name it in your result.

## Folder layout

When the machine declares a layout, `~/dev/README.md` (and the external dev root's README) lists what belongs where on that machine; follow it. Its classes: `keep` is durable work; `managed` is live work or state, cleared only through `clean-development cleanup` and never by hand; `rebuild` can be restored or cloned again; `scratch` is safe to wipe. `clean-development layout --check` reports entries that the layout does not list (exit 1 with findings). A reported entry is a question for the user, not something to remove. `layout --write-readmes` regenerates the READMEs after a layout change. Exit 1 there means that a README was left alone and the user has to look at it.

A folder holding a `.clean-development-keep` file stays out of cleanup. Add one to output you need to keep inside a worktree, job or build folder. `layout --write-readmes` preserves hand-authored files. Move one aside only when the user wants a generated one.

## Where work runs

Declare each check in the `lanes` object of `.clean-development.json` with the host kind that runs it (`linux`, `windows` or `mac`) and its command. Run `clean-development lanes` to see the exact command line for this machine and use it as printed (it already starts in the project directory and carries the command as one quoted word). The `cmd` is code the checkout chose to run on that host, so read it first. `lanes --check` flags a project with none. Work that can run on Linux belongs on the `linux` lane, Windows builds on `windows`, and only native front-end work stays on `mac`; a `mac` lane needs a `reason`.

Offer to add lanes only when the SessionStart line says `lanes: none declared`. Otherwise do nothing unless the user asks: a line without a lanes part can mean that the project has no project file or has opted out. Never add the file to a repository that is not the user's.

Two cases need care. When a `linux` or `windows` lane shows `note: no <host> runner configured`, the printed line runs on this Mac: ask before you use it. When it shows `no command line`, do not make one up; tell the user what the last line says about the runners file.

`clean-development init` prints a project file, or the settings of the existing one in the current form. `init --write` creates `.clean-development.json` and leaves an existing file unchanged. A file with `lanes` needs release 2.2.0 or later on every machine that reads it. A short valid file:

```json
{
  "schemaVersion": 2,
  "lanes": {
    "test": {"host": "linux", "cmd": "npm test"}
  }
}
```

## Report and cleanup

- `clean-development report` is read-only; `report --check` exits 1 on a routing problem and on a mistake in the policy or layout. Warnings do not change the exit code; pass them on to the user.
- `clean-development cleanup --project <dir>` previews only this project's eligible work. Disabled, invalid, overlapping and unknown ownership cannot authorise a move. When there is something to offer, the end of the list holds `list: <id>` and the command to apply it. A scan that reaches its time budget says `incomplete: time budget reached` and has no ID; nothing from it can be approved.
- `clean-development cleanup --apply <id> [--skip N,...] --project <dir>` rescans the project and moves approved items to the volume Trash with `MANIFEST.txt`. It exits 3 without moving items when the list changes or the machine has no `storage.conf`. `--json` records the original paths and Trash destinations.
- To restore, follow the comments at the top of `MANIFEST.txt`. A job: `mv` it back. A declared folder: look at its old place first. `rmdir` an empty folder that is there, go straight on if nothing is there, and move a folder in use aside; then `mv`. A linked Git worktree: `git -C "<Trash path>" worktree move "<Trash path>" "<original path>"`.
- Cleanup and full reports take one machine-wide lock: exit 75 `busy` means another run is working. Skip it; do not wait, retry or run your own scan. Exit 2 with `cannot take the scan lock` does not pass by waiting: report the tool or path that it names.

## What cleanup can offer

Cleanup looks for worktrees and jobs only at `$CLEAN_DEV_WORK/worktrees/<repo>/<task>` and `$CLEAN_DEV_WORK/jobs/<repo>/<task>`, and in the same folders of earlier work roots. For jobs, `<repo>` must be the name of a repository in `~/dev/source` or in a folder that `DEV_REPO_DIRS` names; a worktree is matched through Git, whatever its folder is called. With `--project` it also offers the project's declared `buildDirs` and `depDirs`, but only those that resolve into a cache root, that no other project shares and that are not reached through a link stored in Git.

- A worktree must be clean and merged, not locked and without submodules. Its line names files that Git ignores, such as `.env`; they go to the Trash with it, so point them out to the user.
- A finished job needs a regular file `.done` in its own task folder; its content does not matter. Never put `.done` in the `<repo>` folder above it: once every job there is finished, that offers the whole folder as one item.
- Anything changed within the last 24 hours is left out, and adding `.done` counts as a change.

## When to run cleanup

Run cleanup only for your own project, with `--project <dir>`, and only at a milestone close or a hand-over. Never run it at the start of a chat, on a schedule, or because the drive looks full; the SessionStart line does not offer it. One cleanup runs at a time machine-wide: exit 75 (busy) means skip it, never retry in a loop. Never run it alongside a mass `rm -rf` or another big sweep of the same drive.

Show the user the list and ask. Run `--apply <id>` only after the user's yes, with `--skip` for anything that is evidence, unfinished or not clearly the project's. Then report what moved, with the path of the manifest. A machine's own instructions may say that no question is needed. Items go to the volume Trash and stay restorable; never empty the Trash. Space returns only when the user empties it.

Worktrees, jobs and declared build folders go through cleanup only: preview, then apply. Do not remove them by hand, because they can hold unsaved work, and removing them skips the merged-and-clean check, the keep marker, the ignored names and the manifest. You may remove your own session scratch in `$TMPDIR` directly. Never remove a folder with `.clean-development-keep` by hand either. If cleanup does not offer a folder, leave it and tell the user.
