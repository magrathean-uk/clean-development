# Changelog

## 2026.12.3 - 27 December 2026

- Node.js 22.0 or later is required, up from 20.12, because Node.js 20 gets no security fixes any more. The installer, the installed command and the hook no longer use an older Node.js.
- The report counts a hard-linked file once in a cache folder that holds a storage root, and once in all old agent folders together. The search for old agent folders stops when its time is up.
- The layout check measures a folder once when several `DEV_SIZE_DIRS` entries name it, so that the others get their share of the scan.
- `install.sh --config` keeps a `storage.conf` that appears while it runs. Before, the packaged one could replace it.
- A rollback leaves a hook entry that you have changed, or that is there twice, and reports a conflict. Before, only a changed command counted.
- A rollback keeps the hook script while any Claude Code or Codex settings file still calls it, also one that the install did not change or that spells the path with `\/`.
- The generated README files have a row for each drive when a folder has another class on the external drive. Before, each file showed its own class for both. Run `clean-development layout --write-readmes` again if you have such a folder.
- The restore instructions for a declared folder now also fit when no empty folder is in the old place, or when the folder is in use again.
- `.clean-development-volume` may have any size, for the command as for the shell. The command refused a file of 64 KiB or more, although its first line was right.
- `clean-development cleanup` no longer stops with `too many links` when the internal cache root is a link whose target is missing.
- The time limit for one folder in `clean-development cleanup` now also holds for a folder with few entries that is slow to read. Such a folder could be offered although it had taken longer than the limit.
- `env.zsh` no longer stops, or ends the shell, when the shell has made a variable with the name of a policy key or layout folder read-only. The routing follows the policy all the same.
- The installer reads the receipts of earlier installs once before it takes its lock, not twice, and once more under the lock.
- A rollback leaves edited hook settings alone, and reports a conflict, when they hold a number so close to zero that writing the file again would change it, such as `1e-400`. The hook merge refuses such a file as well.

## 2026.12.2 - 23 December 2026

Behaviour changes to know before you upgrade:

- Worktrees and jobs never go to `~/dev/machine` any more. Without a usable folder on the drive the work root is `~/dev/work`, which the shell creates. Cleanup and the layout check still find what is in the earlier work folders.
- Cleanup needs a known repository for every job: `<repo>` in `jobs/<repo>/<task>` must be the name of a folder in `~/dev/source` or in a folder of `DEV_REPO_DIRS`. While a folder of `DEV_REPO_DIRS` is missing, cleanup offers nothing. `cleanup --apply` refuses while `storage.conf` is missing or empty.
- Ignored names match in any letter case. An ignore entry with a slash inside, a `*` in `DEV_REPO_DIRS`, a second line for a list key and one variable in two layout entries are now layout errors, which stop cleanup and the layout commands and make `report --check` exit 1.
- The installer adds the hook only for a harness whose settings folder exists; `--harness claude` or `--harness codex` installs it anyway. It refuses to run as root.
- The text of the generated README files changed, so the layout check reports each of them once. Run `clean-development layout --write-readmes`.
- `EXTERNAL_VOLUME_ID` is a new policy key. Older releases treat a policy with it as invalid, so remove the line before a rollback.
- Node.js 20 gets no security fixes any more. This release still runs on 20.12 or later; a coming release will need Node.js 22.

### Breaking

`CONTRACT.md` now has a number of its own, because the release number is a date. This release is contract 3; 2.0 to 2026.12.1 were contract 2.

- Exit 75 means only that another cleanup or full report is running. A scan lock that cannot be taken at all exits 2.
- The installer exits 1, not 0, when a rollback or recovery ends as `recovery-required`.
- `layout --write-readmes` exits 1, not 2, when it left a README or a root alone that the user has to look at, and writes the other root all the same.
- `cleanup --apply` also exits 3 without a policy.
- JSON: a measurement that ran out of time gives the size counted so far instead of null, and `command` of a lane can be null.
- `DEVDRIVE` is the value of `DEV_EXTERNAL`. `DEVDRIVE`, `DEV_CACHE_VOLUME` and `DEVLIBRARY` are deprecated and will go in a later release; the folder of `DEVLIBRARY` is no longer created.
- The columns of `MANIFEST.txt` changed. The installer no longer creates `trash` in the cache roots, and `scripts/plan-hooks.py` is gone.
- In a project file, `cmd` and `reason` of a lane must not hold control or bidirectional characters, and `.git` is refused in any letter case.

Cleanup:

- Searches the current and all earlier work folders and finds a project's jobs under every name that its checkouts have. It names the reason for everything that it leaves out, such as an invalid project file or an ignore pattern.
- Never offers folders that several projects share, folders of agent sessions, a declared folder reached through a link stored in Git or one that holds Git data, or a folder with a linked worktree in it. A commit or a staged file counts as a recent change of a worktree, and its line names files that Git ignores.
- Shows the space on the drive, the total and the command to apply. Slow folders come last and get at most `CLEAN_DEV_CLEANUP_ITEM_BUDGET_S` each, so they no longer end the run, and an unfinished run shows what it measured.
- Apply writes a manifest that explains itself, with one line before and one after each move, and prints its path before the first move. All checks of an item come before its line.
- Apply leaves an empty folder in the place of a declared one, so that the project's link keeps working. It checks who owns the Trash folder, and reports a Trash that cannot be used once.
- The busy message names the running process. After a signal the command ends even when a drive has stopped answering.

Report, layout, lanes and hook:

- The report gives warnings, the work root, sizes on the drive, and old agent folders. It says when the shell was started with other storage or another release, and when a cache folder cannot be used. The time budget is shared fairly, and a cache folder that is a link is measured at its target.
- The layout class `managed` marks live work and state that only cleanup may clear. The sample policy uses it for `work` and `machine`.
- The layout check says when a root cannot be read, when the drive went away during the check and when a `DEV_SIZE_DIRS` entry matches nothing. The size limit is 500 MiB.
- A lane without a runner prints `eval '<cmd>'` after the `cd`, so that all of it runs in the project folder. A `linux` or `windows` lane gets no command line when the runners file is unusable. Each rejected prefix is named with the reason.
- `init` uses the top of the repository, shows the settings of an existing file in the current form, writes the file in one step and no longer writes `heavy`. The help text describes each command.
- The session line names an invalid or missing policy and an invalid layout, and waits at most 800 milliseconds for a drive.

Shell:

- External mode needs a probe file that opens for writing. With `EXTERNAL_VOLUME_ID` it also needs the drive's identity file, so another drive of the same name is not used.
- `env.zsh` creates its folders private to the user and nothing at all in a root shell. `DEV_ENV_PATH_ONLY=1` puts the installed command first in `PATH` again after macOS has changed the order.
- The shell and the command read a policy alike: the same white space, no byte order mark, and an unreadable file is invalid.

Installer:

- `notes` says what needs attention, such as local changes that are replaced, a harness in another folder, the approval in Codex or an outdated `env.zsh`. A dry run also works while a transaction is unfinished. For a version manager's Node.js the program itself is recorded, not the shim.
- A rollback takes only the hook entry out of a settings file that you edited since, or leaves the file alone when that could change another hook or value. It keeps an edited `storage.conf`, and names the keys that the older release refuses. A failed install says whether anything is left to do.
- The hook merge keeps the format of the settings file and leaves an entry with the current command as you changed it. It no longer refuses because of a disabled Codex hook that does not move. `merge-hooks.py --print` prints the merged file.
- The installed files have fixed permissions. The installer takes write permission for other accounts away from its own folders.

Documents: how to install the skill for each harness, update and remove the policy text, accept only your own drive, undo a hook merge and restore from the Trash. The check of the documents covers every file of the package, and `npm run check` refuses changes to a tagged version.

## 2026.12.1 - 23 December 2026

Behaviour changes to know before you upgrade:

- `report --check` exits 1 in a shell that has not loaded `env.zsh`, and when the drive is attached but its cache folder cannot be used. A drive that is away still passes. In internal mode the report gives the reason, in the text and as an optional `reason` field in the JSON.
- `install.sh --rollback` refuses an install below a later one that is still committed or unfinished, and names it.
- A lane command that starts with a hyphen or a plus sign is invalid.
- `DEVDRIVE`, `DEV_CACHE_VOLUME`, `DEVLAB` and `DEVMODELS` always follow `storage.conf`; a value set by a parent shell no longer survives.
- The hook merge refuses when removing an old Stop or SessionEnd entry would move another Codex hook away from its stored trust.

Cleanup:

- Prints a line with the reason for each worktree, job or declared folder that it leaves out, and leaves out locked worktrees and worktrees with submodules, which Git refuses to move.
- Offers a repository's jobs folder as a whole only when every job in it is finished, and refuses a repeated `--skip` or `--project`.
- A refused apply no longer prints the ID of a list that nobody has reviewed. Control and bidirectional characters in names are shown as escapes in the text output.

Report and layout check:

- A file that vanishes during the walk no longer makes a whole cache unavailable, unreadable entries are counted, a linked cache root is measured at its target, and the default Go module, pnpm and SwiftPM folders are in the list of caches outside the root.
- The layout check adds a note instead of a finding when it could not read everything or the drive is away, and reads whole folders for the size check. A `runners.json` with the wrong shape gets a note.

Shell and installer:

- `env.zsh` no longer ends a `set -e` shell when the last command of `env.private.zsh` fails or the scratch folder cannot be created, and gives the policy key names back to a shell that uses them itself. Its warning about an invalid `storage.conf` names the command that shows the cause.
- An upgrade leaves files alone that it does not change, so a later settings edit no longer blocks a rollback. The installer also tries the Python on `PATH`, names the symbolic link that makes it refuse, and flushes its lock to disk before publishing it. An install whose backups are missing or whose target folder became a link can be ended with `--recover ID --accept-current`.

Documents: the skill asks for approval before every apply; the README and the guides cover naming the drive, which tools move by themselves and what to expect before the first install.

## 2026.12.0 - 16 December 2026

- Calendar version numbering (`YYYY.M.N`). Nothing else changed since 2.2.0.

The release before this one on the releases page is 1.0.1. If you come from there, these are the main changes:

- Cleanup no longer offers cache and scratch folders that no project declares, and a disabled or invalid project gives it no authority (2.0.0). Make a new preview after the upgrade.
- Worktrees move with Git and are restored with `git worktree move`. Cleanup runs one at a time, within time limits and with a real `--project` scope (1.1.2, 2.0.0).
- The folder layout in `storage.conf` with the `layout` command, and `DEV_EXTERNAL` for the work root (1.1.0). Reports with a time budget (2.1.0).
- Work lanes in the project file with the `lanes` command (2.2.0). Releases before 2.2.0 reject a project file with `lanes`.

## 2.2.0

- Add declared work lanes. Schema v2 gains an optional `lanes` object naming, per check, the host kind (`linux`, `windows` or `mac`), the command and, for `mac`, the reason. `clean-development lanes [--check] [--json] [--project DIR]` prints each lane with the command line for this machine, taken from the machine's own `runners.json`, and flags missing declarations. It never runs anything. An invalid `lanes` block is ignored by cleanup, so it cannot change what cleanup may move.
- Runner prefixes take two placeholders. `{project}` becomes the directory name limited to letters, digits, dot, underscore and hyphen. `{cmd}` becomes the lane command as one quoted shell word (appended when the prefix has no `{cmd}`), so the local shell never interprets `&&`, `;`, variables or globs meant for the remote host. Every printed line starts with `cd <project directory> &&`, so it runs against the declared checkout wherever it is pasted. A lane's `cmd` is code that runs on the host you choose.
- The project file and the runners file are read only after `lstat` shows a regular file under 64 KiB, opened without blocking or following a link: a named pipe, device or symlink is a file error, never a hang. The SessionStart line and `lanes` share one reading of the file, so a file error shows `; lanes: invalid, run clean-development lanes --check`. The schema and the runtime agree that `cmd` has a non-blank character and count both lengths in characters. `--json` always carries `runnersFile` and `runnersNote`; control characters are stripped from diagnostics.
- The SessionStart line gains `; lanes: linux N, windows N, mac N` (or `none declared`) for a project with an enabled `.clean-development.json`.

## 2.1.0

- Bound full storage measurements to a shared 10-second budget. Label unfinished measurements and retain exact bytes in JSON. The quick routing check still does no sizing.
- Show cleanup scope, empty states, completed moves and the paths needed to restore them, including when another move fails.
- Use binary size units, readable status words and width-aware layout in terminal output. The SessionStart JSON envelope and command exit codes are unchanged.
- Document drive-loss recovery and provide a pinned install-and-undo walkthrough.

## 2.0.1

- Escape backslashes and table separators in generated layout READMEs.
- Exercise isolated runtime fixtures on Ubuntu with the kernel's `flock` command. Configured macOS remains the supported workstation target.

## 2.0.0

- Cleanup validates project declarations before offering a move and checks project authority again before each move. Disabled projects, invalid input, overlapping claims and unknown cache or scratch owners cannot grant cleanup authority. Create a fresh preview after upgrading.
- Moves clean, merged worktrees with Git, keeping their registration and leaving sibling worktrees alone. Use `git worktree move` to restore a worktree from the Trash.
- Preserves hand-authored and edited layout READMEs. A managed README has a digest so the layout can refresh it when the placement rules change.
- Documents deactivation from the recorded install receipt, including fresh installs and restoring shell startup settings.
- Builds the public Git tree from the same versioned source as the installed runtime. The public tree excludes the four private lab harness files.

## 1.1.2

Cleanup is safe to run on a busy machine. On 27 November 2026 five overlapping whole-machine scans of a nearly full external drive made a Mac unusable.

- `cleanup` (preview and `--apply`) and `report` (not `report --check`) hold one machine-wide kernel lock: a `flock` on `scan.lock` in the state folder, taken with `/usr/bin/lockf -s -t 0` on a descriptor the working process keeps, so the kernel drops it when that process ends and there is no stale lock. A second run exits 75 at once with `clean-development: busy`. Without lockf they refuse with exit 75; they never run unlocked. New exit code 75.
- Repository enumeration includes symlinks to directories (one checkout per real path), for the `jobs/<name>` ambiguity and for claim protection, including `enabled: false` claims.
- `cleanup --project DIR` is a real scope: only the worktrees whose git common directory (real path) is the project's own, its jobs under `jobs/<project folder name>` (skipped with a `skipped:` line when another repository has the same folder name) and its own claims listed; every project's claims still protect, so a folder another project claims is never listed. The unknown-owner builds and scratch sweep is skipped. Without `--project` the scan is whole-machine as before. Worktree `.git` files and claim files are read only when they are small regular files, so a FIFO cannot block a run.
- Bounded work: a candidate over 500000 entries or 60 seconds is listed as `skipped: <path> (too large to fingerprint within budget)`. The whole run stops after `CLEAN_DEV_CLEANUP_BUDGET_S` seconds (default 300) with `incomplete: time budget reached`, no items and no `list:` line (JSON: `incomplete: true`, `id: null`), so an incomplete list can never be applied. The deadline is checked last, after sorting, overlap filtering and hashing, immediately before the id is returned. A candidate that contains a path skipped in the same run (budget or read error) is never listed.
- The worktree check uses `git status --untracked-files=normal`, which does not recurse into untracked directories; any untracked or modified content still means not merged clean.
- On macOS, `cleanup` and `report` re-run once under `/usr/sbin/taskpolicy -b` (background CPU and disk priority); without taskpolicy they run directly. The first process only relays: it registers its SIGINT, SIGTERM and SIGHUP handlers before it spawns taskpolicy, forwards them (one that arrives during startup is delivered right after the spawn), passes output and exit status through, exits 128 plus the signal number if the re-run dies by a signal, and never runs the operation itself.
- `--apply <id>` rescans as before, now with the preview's scope, budgets and lock, and applies only when the rescan is complete and has the same id (otherwise exit 3, nothing moved). List ids are computed as in 1.1.1, so an unscoped preview awaiting approval stays valid across the upgrade. A scoped preview (`--project`) made by 1.1.1 listed more than 1.1.2 does (its scope was only the project's claims), so its id no longer matches the rescan and is refused with exit 3, nothing moved (fail-safe, kept on purpose): re-run a scoped preview made before 1.1.2.
- The SessionStart line no longer adds `; cleanup available: ask to review candidates`, which invited every new chat to scan at once. `INTERNAL_MIN_FREE_GB` is still accepted and no longer used by the hook.
- The skill tells agents to run cleanup only for their own project, with `--project`, at a milestone close or hand-over, one at a time machine-wide (busy means skip), and never alongside a mass `rm -rf`.
- New version number so an install holding 1.1.1 accepts this release.

## 1.1.1

- The release digest ignores Finder `.DS_Store` files (the exact name, at every level), so a stray one in an installed release folder no longer makes the installer refuse it as a changed immutable release. The digest of a tree without `.DS_Store` files is unchanged, so recorded digests stay valid.
- A new release never carries `.DS_Store` files: the staging copy leaves them out.
- A new version number because the runtime and installer bytes change: an install that holds 1.1.0 accepts and activates this release instead of refusing it as a changed immutable release.

## 1.1.0

- The dev folder layout becomes policy data. Optional `storage.conf` keys declare the top-level folders of `~/dev` and of the external dev root, each with a class (keep, rebuild or scratch) and a purpose (`DEV_LAYOUT`, `DEV_EXTERNAL_LAYOUT`), plus ignored names (`DEV_IGNORE`, `DEV_EXTERNAL_IGNORE`), repository folders (`DEV_REPO_DIRS`), size-limited folders (`DEV_SIZE_DIRS`) and README placement rules (`DEV_RULE`). Without them nothing changes.
- `clean-development layout --check [--json]` reports unknown top-level entries (symlinks into a declared folder are compatibility-link info), Git repositories outside the repository folders, oversized children of size-limited folders, worktrees and jobs idle for more than 14 days, and README files that differ from the generated text. Exit 0 clean, 1 with findings, 2 on error; an unmounted external volume is skipped with a note.
- `clean-development layout --write-readmes` writes `README.md` into each root from the layout: folder, class, purpose and drive, then the placement rules.
- The SessionStart line adds a short layout note when the cheap checks (top-level entries, README drift, repositories two levels deep) find something.
- New `DEV_EXTERNAL` key and export: the external dev root, by default the volume's `dev` folder. Setting it selects the new work root, `CLEAN_DEV_WORK=$DEV_EXTERNAL/work` while the volume is mounted and writable, otherwise `~/dev/work`; without it the 1.0 rule is unchanged. A layout entry can name a `DEV_` variable that `env.zsh` exports as the folder's path. `EXTERNAL_ROOT` may sit below the dev root (for example `/Volumes/<name>/dev/machine`).
- Cleanup never lists anything outside the cache roots and the work root, in or above a declared keep folder, or in, above or below a folder holding a `.clean-development-keep` file.
- The work root is validated before use: a symlinked, non-directory or unwritable `work` folder, or a redirected folder above it, is never selected; with `DEV_EXTERNAL` set and no usable candidate, `CLEAN_DEV_WORK` is unset. The runtime derives the work root from the current policy, never from an inherited `CLEAN_DEV_WORK`.
- `DEV_IGNORE` and `DEV_EXTERNAL_IGNORE` form one rule applied before any metadata read at every level of the layout check (size walk and link resolution included) and of cleanup, which neither lists nor reports a candidate under an ignored name and skips one that contains one.
- Cleanup apply re-checks keep markers, keep folders, ignored names and the approved fingerprint immediately before each move and retracts the manifest line of a changed candidate.
- Both `storage.conf` readers accept the same syntax: a `$` before anything other than a name or `${NAME}` is literal, layout values are literal text and a problem on a layout line never changes routing. `CLEAN_DEV_LAYOUT_VARS` lists the exported layout variables, so a removed entry's variable disappears on the next source.
- In Bash, `env.zsh` requires the `.fseventsd` folder at the root of a real `/Volumes/<name>` mount point (the fork-free stand-in for zsh's device check), and both shells refuse a symlinked component on the external cache path, as the runtime does.
- The 1.1.0 keys are unknown to 1.0.x readers, which then route internally: install 1.1.0 before adding them to `storage.conf`, and remove them before rolling back to 1.0.x.

## 1.0.3

- The session-start cleanup offer follows the internal disk's free space against `INTERNAL_MIN_FREE_GB`, whichever root is active, so external mode no longer hides a full internal disk.
- `cleanup --project` never lists folders of a project whose `.clean-development.json` has `enabled: false`; those folders stay protected.
- `report` gives no external free-space figure when the external path is not a mount point.
- The schema and README describe what `cleanup --project` lists.
- The installer removes its staging folder when an installation fails, and `install.sh --recover ID` removes the staging folder a killed installation left behind.
- A new version number because these changes alter the runtime and installer bytes: an install that holds 1.0.2 accepts and activates this release instead of refusing it as a changed immutable release.

## 1.0.2

- `cleanup` offers an unclaimed per-chat folder (`c-` or `x-` plus 12 id characters, under `builds/` or `scratch/`) after 2 quiet days instead of 7, so the folders of ended chats stop piling up. Every other unclaimed folder (for example `builds/DerivedData` or `builds/shell`) keeps the 7-day age and the `quiet for 7 days` reason. Claimed folders, job folders, project build folders, the 24-hour minimum, `--apply` and the no-unlink rule are unchanged.

## 1.0.1

- First public 1.x release. The internal 1.0.0 release added a field to the agent-home inventory that the 0.8.0 report rejected after a package rollback. This release restores the 0.8.0 line format and records restart reasons in a sidecar.
- Checks both release-local rollback modules against their package sources.

## 1.0.0

- Bundles the rollback installer and lock module in each release so the recorded command works after the source package is removed.
- Removes the rollback record when an unfinished installation is restored.
- Passes the report check option from the CLI to the report function.
- Installs without restarting running sessions, refreshing the shared Clean Development hook and skill for numbered Claude profiles while preserving their previous snapshots.
- Prints per-home restart reasons in the report based on changes to the skill text loaded by each enabled home.
- Freezes the interface in `CONTRACT.md` for 1.x: removing or renaming a contract item requires 2.0.

## 0.8.0

- Fixes terminal TMPDIR preservation and validates the whole session ID as at least 12 ASCII letters, digits, underscores or hyphens. Routing and report share this rule and reject lower- or uppercase placeholder tokens delimited by hyphens, underscores or either end.
- Makes `report --check` inspect routing only, without sizing roots or inspecting Trash, receipts or project configuration.
- Adds `install.sh --record-dir DIR` and one rollback record per install, named `rollback-<id>-from-<F>-to-<V>.md`, defaulting to `~/dev/machine/runtime/clean-development/rollback/`.
- Records the command, installer, routing, schema and hook contract in `CONTRACT.md`, checked for drift by the test suite.
- Lists agent homes in `report` whose next-session plugin version differs from the active release or whose running sessions still use an older plugin, from an inventory file that an agent-home refresh outside this package writes; without the file the section is omitted.
- Validated in disposable macOS VMs with the external drive attached and absent: fresh installs, upgrades from 0.7.1 and rollback, with active versions and routing checked in terminal, Claude and Codex shells.
- Adds milestone and six-hour tidying guidance, including stopping VMs and simulators and retaining evidence.

- Removes the unused legacy removal script and its tests.
- Removes the unused project configuration template.
- Removes the obsolete release test and skill metadata.
- Removes unused installer lock setters and the retired command list: the commands removed in 0.7.0 now exit 2 as unknown commands.

## 0.7.1

- Creates missing exported cache, build and scratch folders under the selected root in terminal, Claude and Codex shells, in external and internal modes.
- Keeps inspection side-effect free and uses directory tests to avoid running `mkdir` for folders that already exist.
- Extends the environment fixtures to check fresh roots, inspection, repeated sourcing and retry after a folder could not be created.

## 0.7.0

- Keeps three things: `env.zsh` routing, the read-only `report` and `cleanup` commands, and a SessionStart hook that prints one context line.
- Adds `cleanup --apply <id> [--skip N,...] [--project DIR]`, which moves approved items to the Trash of their own volume with a `MANIFEST.txt`, refuses with exit 3 when the list changed, and never deletes.
- Removes the session, lease, lock and reap machinery: session pins and ownership, the lifecycle and housekeeping locks and their recovery, `reap`, `housekeeping`, `prune`, `sizes` and the cleanup workers, receipts and trash directories.
- Removes the commands `run`, `env`, `doctor`, `status`, `reap`, `locks`, `leases`, `reconcile`, `publish`, `vm`, `codex-trust`, `sizes`, `migrate`, `prune` and `housekeeping`; each exits 2 with `retired in 0.7.0`.
- Removes the Stop and SessionEnd hooks. The Claude and Codex fragments carry the SessionStart entry only, and `merge-hooks.py` removes stale managed Stop and SessionEnd handlers.
- Removes verified publication, renewable path leases, the Codex trust tooling and the registry files under the state directory (`codex-homes.list`, `claude-settings.list`, `claude-profiles.list`, `childenv-allow.list`).
- Drops from `env.zsh` the session pin, the `.mode` registration and the `run --clean-env` support; `storage.conf` drops keys nothing reads. In internal mode dependency caches and builds route to the internal root.
- Removes `docs/safety-release.md`, `docs/release-0.6.1.md`, `docs/hook-command-compatibility.md` and `skills/clean-development/references/0.6.1.md`, and rewrites the README, skill and policy snippet for the smaller product. The skill says when to offer a cleanup.
- Moves the installer's transaction lock helpers to `install-lock.mjs`, outside the runtime.

## 0.6.11

- Holds the lifecycle and housekeeping locks, the shared guard, this boot's outer guard and the installer locks with a kernel flock (`lockFormat: 2`). The lock file is published complete through a temp file and `link`, and the owner releases it through its own held descriptor, so a lock left by a killed owner reads as free instead of jamming later sessions.
- Supports the kernel lock only on the system volume's filesystem type (APFS). On any other state filesystem the hook logs one `unsupported` line per pass and skips lifecycle work, `install.sh --config` stops with the unsupported reason, and doctor fails with the reason and the `mount` line.
- Reclaims a lifecycle or housekeeping lock whose flock is free, under the outer guard and the shared guard, with inode, device and token checks. A live owner, whether running or stopped, is never reclaimed, and neither pid lookups nor wall-clock evidence count as proof. Legacy same-boot bodies stay on the explicit route, a legacy body from another boot keeps the reboot reclaim, and empty or unparseable lock files are refused by every recovery route and need a manual repair with every session closed.
- Makes installer locks follow the same rule: `install.sh --config` takes over a free format-2 installer lock, an unfinished installer transaction keeps `install.sh --recover <id>`, and the installer and owner release validate the complete lock body before acting on it.
- Records each lock owner's pid, token, acquisition time, boot id and boot time, lock format, harness, session and event in the lock body, so busy and recovery log lines name who held it.
- Writes a stage record under `passes/` for every lifecycle pass. A pass killed inside a stage is logged as `killed: last stage <stage> +<ms>ms`, a pass that finishes over budget is logged as an overrun naming its slowest stage, and every synchronous helper child is bounded by the pass deadline.
- Adds `clean-development locks --recover outer-guard --apply` for a stranded outer guard of this boot with a dead legacy owner or a free format-2 flock, and keeps the explicit recovery for legacy locks and guards, which are not reclaimed automatically, except that a readable legacy lock or shared guard whose body proves a reboot keeps its automatic reboot recovery, unchanged from 0.6.8.
- Adds `clean-development reconcile [--wait <s>] [--apply] [--json]`, which waits for every process of the outgoing release after a release switch, inspects the locks and guards, recovers residue under the guard proofs with `--apply`, and prints `reconciled: <version> complete` once no residue remains. Legacy locks and guards keep the explicit route, and a release switch, whether an activation or a rollback, is followed by reconciliation.
- Classifies processes in reconcile as incoming, outgoing or unknown by the installed release whose script they run, so a detached cleanup worker of the incoming release never delays a switch, and an outgoing release's orphan lister ends by its own bound.
- Shares cleanup progress under the Stop and SessionEnd budget: one inventory of session keys per pass, a share of the Stop budget reserved for reap, cursors that rotate between passes so every key and orphan snapshot is reached, and a detached lister for orphaned scratch.
- Bounds the session-start wait for a busy lifecycle lock and gives the skipped and person-facing start texts their own wording, instead of one text for every busy case.
- Reads a held lock body completely before validating it, and treats a body that is oversized, changed during the read or not valid UTF-8 as unreadable instead of parsing a prefix.
- Leaves an empty or unparseable lock file, and a legacy installer lock outside an install transaction, alone: neither the automatic reclaim nor an explicit recovery touches them, and they need a manual repair with every session closed.
- Words reconcile's advice for a lock file that only a manual repair clears as "manual repair with every session closed", without naming a tool path or a person.
- Removes the dependency cap, its Stop `caps` stage and the `caps` stamp. A `storage.conf` that still sets `DEPS_CAP_GB` or `DEPS_MIN_IDLE_HOURS` stays valid and is ignored.
- Makes child process timeouts whole milliseconds, so a fractional deadline no longer makes a Stop reap throw.
- Records the reason `lifecycle locked` on the `blocked` receipt of a Stop pass that finds the lifecycle lock busy.

## 0.6.8 (7 November 2026)

- Makes installer and runtime launchers enforce Node.js 20.12 or later, retain the installer-selected path for GUI-launched hooks, and report missing Node clearly.
- Skips unsupported Node installations during auto-detection, rejects invalid explicit `CLEAN_DEV_NODE` paths, and keeps lifecycle hook exit status successful if Node is unavailable.
- Doctor now supports zsh and Bash startup files, skips unconfigured Claude/Codex homes, treats the guidance plugin as optional, and follows symlinks to regular settings files during read-only registry checks.
- Explicit registry entries are required unless prefixed with ?, so absent optional profiles stay visible without failing health checks.
- Blocks a new install while an earlier activation receipt still needs recovery, preventing stale rollback from undoing a later installation.
- Keeps toolchain homes, VM and Docker settings, histories, telemetry switches and host-specific PATH filtering in the private environment extension. Standalone installs preserve existing host configuration and do not install the optional Colima shim.
- Makes private sidecar installation opt-in through a validated source manifest, keeps inspection mode from executing the private extension, and preserves existing HF credential locations while routing only model caches.
- Bounds synchronous Stop hooks to five seconds, matches doctor and release fragments, uses the configured worktree root, and adds conflict-aware installer recovery with `--accept-current`.
- Narrows legacy removal to the retired `runtime` subdirectory, preserves sibling configuration and receipt files, and checks every registered settings file for old references.
- Refuses Colima rehomes that would move disks referenced by any Lima instance, and requires `COLIMA_HOME` to match the configured VM home; rollback rechecks destination-home disk users before moving a disk back.
- Clarifies that new shells follow the mounted-volume state even when an earlier session pin owns paths on another root.
- Keeps host-managed Cargo toolchain caches outside automatic pruning unless `CLEAN_DEV_CARGO_CACHE_HOME` explicitly opts them in.
- Treats conflict-preserving installer recovery as complete in `doctor`, recognises copied Colima shim headers, and syntax-checks the exact manifest-listed sidecar source.
- Runs the storage write retry before taking the shared lifecycle lock, then rechecks external storage under the lock.
- Makes GUI launchd/Xcode checks opt-in with `doctor --gui`; derives `CLEAN_DEV_WORK` from a writable parent of `LAB_ROOT`, falls back to writable `EXTERNAL_ROOT`, and uses `~/dev/machine` if neither is available.
- Keeps worktrees under either the external or internal work root in doctor, and requires zsh routing in `.zshenv`.
- Shares shell-safe hook parsing across doctor and Codex trust, preserves shell-escaped apostrophes in absolute paths, requires exact installed shim path spelling, and limits absolute trust entries to the installed runtime root.
- Makes repository metadata inventory opt-in for general installs; the optional private environment extension can keep it enabled on a configured workstation.
- Retires stale internal-only ownership entries while external storage is away, and external-used/legacy entries once every root is inspectable; fresh internal sessions record their storage history.
- Uses internal `/tmp` for the documented test fixture example so it works with external-volume session routing.
- Documents the Python 3.11 requirement for Codex TOML operations and limits tests that read parent-source scripts to explicit private-source opt-in.

## 0.6.7 (7 November 2026)

- Completes the portable public release: runtime, installer, metadata, policies, examples and current documentation share the 0.6.7 identity.
- Supports home-relative paths in optional doctor registries for additional Codex homes, Claude settings and Claude profiles. Additional profile inventories can be managed through user-configured registries.
- A source-tree manifest can install allow-listed private sidecars before activating the generic environment. Sidecars are created atomically and remain host-owned if they appear during installation.
- Repairs migrated routing and doctor fixtures, and retains the private Codex/Claude profile checks through explicit registries.

## 0.6.6 (7 November 2026)

- Claude Code Stop hooks are synchronous, matching Codex. This prevents a one-shot Claude invocation from terminating an asynchronous cleanup hook while it holds the lifecycle lock. Doctor checks managed Claude and Codex hook configuration.
- Release checks require synchronous Stop settings in both fragments. Merge coverage confirms an asynchronous Claude Stop is replaced while unrelated handlers remain unchanged.
- Public defaults and documentation now use configurable example paths and workspace allowlists. Host integrations can remain in the optional `~/dev/machine/env.private.zsh`; `run --clean-env` accepts additional non-secret variable names from its state allowlist.

## 0.6.5 (7 November 2026)

- Codex Stop hooks are synchronous so one-shot commands wait for lifecycle work to finish. Doctor checks the harness-specific setting.
- Repairs installation drift in packaged guidance. Host hook and profile settings remain user-managed.

## 0.6.4 (6 November 2026)

- Lock owners record a validated host boot identifier. Lifecycle and housekeeping locks from a previous boot can be reclaimed safely; same-boot dead or unverifiable owners still require explicit recovery.
- Recovery now uses shared and per-boot guards. Doctor distinguishes recoverable reboot leftovers from active, malformed or uncertain lock state.

## 0.6.3 (6 November 2026)

- Codex trust and hook merging parse TOML using the host's semantics, preserve disabled or positional hook preferences, and verify that a trust edit changes only the intended values.
- Release preflight exercises managed hook trust changes before runtime activation. Ambiguous or unsupported configuration is refused.

## 0.6.2 (6 November 2026)

- Storage routing follows the configured external volume on every shell, with an internal fallback. A session can own paths on both roots, and cleanup waits when a root it used is unavailable.
- Session liveness includes leases, running jobs, the recorded harness process and bounded activity evidence. Unknown activity does not grant deletion authority.
- The installer publishes immutable runtime versions and journals activation for conflict-aware recovery. The Colima helper pins the configured Lima home.

## 0.6.1 (30 October 2026)

- Adds bounded path leases and verified single-file publication with a durable source hold, no-overwrite behaviour and completion receipts.
- Adds cleanup ownership checks, guarded paths, recovery receipts and safer installer rollback.

## 0.6.0 (20 October 2026)

- Introduces the macOS-focused 0.6 series: configurable storage routing, Claude Code and Codex lifecycle hooks, and cleanup of managed caches and Git-ignored project build/dependency directories.
- Adds schema-v2 project configuration, status and doctor commands, and dependency cache retention controls.
- Removes the earlier multi-host, Windows, SwiftPM and npm package integrations. OpenCode is environment-only in the 0.6 series.
