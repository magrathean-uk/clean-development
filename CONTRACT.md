# Clean Development contract

This is contract 3, the public interface of Clean Development. A release number is a date and says nothing about compatibility; the number of this contract does (see [Compatibility](#compatibility)). Paths are relative to this package unless they start with `~`.

The contract covers command forms, flag meanings, exit codes, JSON fields, exported and user variables, policy keys, project schema v2, hook output and installation paths. The wording of text output and messages can change; scripts use the exit codes and `--json`.

The tool runs on macOS workstations with Node.js 22.0 or later. Claude Code and Codex get a hook, OpenCode gets the environment routing. Run a new preview after upgrading.

## CLI usage

```text
Usage: clean-development <command>

Only cleanup --apply moves anything, and only to the Trash of the same drive. Nothing is deleted.
Only init --write and layout --write-readmes write files for you.

  report [--json] [--check]
      Show free space, cache sizes and routing problems. --check: no sizes, exit 1 if there are problems.
  cleanup [--json] [--project DIR]
      List the finished worktrees and jobs, and with --project the declared build folders, that can go to the Trash.
  cleanup --apply <id> [--skip N,...] [--project DIR] [--json]
      Move the items of that list, given its id, except the rows to skip.
  init [--write] [DIR]
      Show a project file (.clean-development.json) for DIR or this project. --write: create it.
  lanes [--check] [--json] [--project DIR]
      Show on which kind of host each check of the project runs, and the command. It runs none of them.
  layout --check [--json]
      Compare the folders under the dev roots with the layout in storage.conf, exit 1 if they differ.
  layout --write-readmes
      Write the README.md of each dev root from that layout.
  hook <session-start|stop|session-end> <claude|codex>
      Print the context line for an agent session. The installed hooks call this.
  version
      Print the version.
  help | --help | -h
      Print this text.

Guide: https://github.com/magrathean-uk/clean-development/blob/main/docs/usage.md
```

- No arguments, or a help alias anywhere in the arguments, prints this text before anything is validated or read.
- Unknown commands and unsupported arguments fail. Only the hook form ignores trailing arguments.
- An option that takes a value is refused when it is repeated. `--` ends the options of `init` before a directory that begins with a hyphen.
- `--skip` is valid only with `--apply`. It takes unique, positive row numbers of that list, separated by commas.
- `layout` needs exactly one of its two flags; `--json` goes with `--check` only.
- Results go to stdout; progress, refusals and errors go to stderr. Text output shows control, line-break and bidirectional characters in names as `\u000a` and so on.

## Report

A full report measures the two cache roots, known cache folders outside them and old agent folders, and gives the free space of both drives. `--check` checks routing, policy and layout entries only: it takes no lock, measures nothing and returns empty `drives`, `roots` and `caches`, with `sessions` null.

`--check` exits 1 when `routing` or `errors` is not empty. Warnings never change an exit code. A full report exits 0, whatever it finds. A drive that is away is a normal state.

`errors` holds the errors of the policy and of its layout entries. `warnings` holds, in this order:

1. The shell was started in another mode or with another cache root than the one selected now.
2. A session ID is set but rejected. Its value is not shown.
3. The shell loaded `env.zsh` of another release than the command's.
4. The policy file is missing or has no settings, or sets a key that no longer limits anything.
5. Rows of the agent-home inventory that cannot be read.

`routing` holds one row for each variable or folder with a problem:

| Row | Problem |
| --- | --- |
| DEVCACHE, no value | `env.zsh` is not loaded in this shell. |
| EXTERNAL_CACHE or INTERNAL_ROOT | The drive is attached but its cache folder cannot be used, or the selected root itself cannot be used. |
| A routed variable | Its value lies outside the selected root, from an outdated shell or set outside `env.zsh`; or its folder is no folder, a broken link, not writable or impossible to create. A missing folder that can be created is no problem. |
| CLEAN_DEV_SCRATCH, CLEAN_DEV_BUILDS, TMPDIR | In an agent shell, the value is not this session's own folder. |
| CLEAN_DEV_WORK | The work root has changed since the shell started, or none is usable now. |

The report asks for access rights and writes nothing except the scan lock.

### Measurements

- `bytes` is the sum of the file lengths and `allocated` the space on the drive, with a hard-linked file counted once in each row. APFS clones count in full. Text output shows `allocated`.
- All measurements share the time budget `CLEAN_DEV_REPORT_BUDGET_S`. Caches outside the roots come first, then old agent folders, the internal root and the external root. Each may use an equal share of the time that is left.
- When the time runs out, `error` is `incomplete: report time budget reached`. The size is then a lower bound without `newest`, or `bytes` is null when nothing was counted.
- Entries that access rules hide give `incomplete: <N> entries could not be read`, and the size is a lower bound. Entries that vanish during the walk are ignored.
- The budget cannot interrupt a file system call that is blocked.

### Old agent folders

`sessions` adds up the folders `scratch/<key>` and `builds/<key>` of both cache roots that belong to an agent session and in which nothing has changed for 14 days. `count` counts folders, so one session can count twice. `oldest` is the last change of the one unchanged longest, in milliseconds, or null. The folders of the calling session do not count. Cleanup never offers these folders, because nothing proves that a session has ended.

### Agent homes

`homes` comes from the optional file `~/dev/machine/state/clean-development/homes.txt`. Nothing in this package writes that file; without it the list is empty. Each line has the form `home <path> <claude|codex> <version|absent|disabled> <hook12> <skill12> [running-older]`, where the hashes are 12 lowercase hexadecimal digits or `-`. An invalid row is left out with a warning. Another version in a home does not change an exit code.

## Cleanup

`cleanup` is a preview and moves nothing. `cleanup --apply <id>` scans again with the same scope and moves the items only when the new list is complete and has the same ID. The scope is `--project DIR`, or every project that cleanup finds. `DIR` can also name a primary checkout outside the repository folders. When it is no folder, the list is empty and says so.

### What it searches

Repositories are the folders and links directly in `~/dev/source`, which always counts, and in the folders named in `DEV_REPO_DIRS`. Cleanup reads their opt-outs and declarations there and never offers a primary checkout.

Worktrees and jobs are searched in every existing work folder: the current work root and the earlier ones (see [Storage selection](#storage-selection)). Declared folders are searched only with `--project`.

| Kind | Place | Conditions |
| --- | --- | --- |
| a | `<work folder>/worktrees/<group>/<name>` | A linked Git worktree of a known primary checkout. No uncommitted or untracked files, every commit in the default branch, not locked, no submodules. |
| b | `<work folder>/jobs/<repository>/<job>` | A regular file `.done` in the job folder, and one known repository with that name. `.done` on the `<repository>` folder offers it whole, and only when every job in it is finished. |
| c | A folder in `buildDirs` or `depDirs` of the selected project | It resolves into a cache root and is not empty. No other project declares it or something in or above it. |

- The default branch is `refs/remotes/origin/HEAD` when it is recorded, otherwise the only local `main` or `master`. A squash or rebase merge does not count as merged.
- Repository names are compared without regard to letter case. Two checkouts with one Git folder are one repository; two clones with the same name make their jobs ambiguous. With `--project`, the names are those that the project's checkouts have in the repository folders.
- The reason for a worktree names up to three files that Git ignores and the project does not declare. They go to the Trash with the worktree.

### What it leaves out

Everything that changed within the last 24 hours is left out. For a worktree, a commit or a staged file counts as a change. A folder that is left out gets a line in `skipped` with the reason, except a job without `.done`, an empty or missing declared folder and anything with an ignored name in its path.

| Left out | Rule |
| --- | --- |
| A project's worktrees and jobs | A checkout of the repository has `enabled: false` or an invalid project file. |
| All worktrees and jobs | A folder in `DEV_REPO_DIRS` is missing, a repository or worktree folder cannot be read, or the target of a repository link is missing. |
| All declared folders | One of these folders, or the project file of another project, could not be read and might declare the same folder. |
| Protected folders | In, above or below a folder with a file `.clean-development-keep`; in or above a `keep` folder of the layout. |
| Ignored names | The folder contains a name that `DEV_IGNORE` or `DEV_EXTERNAL_IGNORE` matches. The line gives a pattern with `*`, never a name. |
| Folders in use | This shell's own scratch and build folders, and whatever holds the working directory. |
| Shared folders | A cache root, its main folders, the folders that `env.zsh` shares between projects, and the folders of agent sessions, even when a project declares them. |
| Unproven declarations | A declared folder reached through a link that the repository stores in Git, or one that is or holds Git data. |
| Folders with a linked Git worktree | Any item that contains one, and a job or declared folder that is one. |

Cache and scratch folders that no project declares are never offered. While the policy or its layout entries are invalid, cleanup refuses with exit 2.

### Limits

`CLEAN_DEV_CLEANUP_BUDGET_S` limits the whole scan, `CLEAN_DEV_CLEANUP_ITEM_BUDGET_S` and `CLEAN_DEV_CLEANUP_MAX_ENTRIES` one folder. Every folder first gets a short look, which settles the ordinary ones. The slow ones then get the full limit one after the other, until a tenth of the time is left. A folder over a limit, or without time left, is left out, and so is every folder that contains it.

A scan that runs out of time exits 0 with `incomplete: true`, no `items` and `id` null. `measured` then holds the rows that were ready, for information only. Such a run can never be approved.

### Apply

Before each move, apply checks the item again: ownership, the state of a worktree, keep markers and `keep` folders, ignored names, and the fingerprint (bytes, entry count and newest change). An item that fails a check stays where it is and gets a row in `failed`. The other items still move.

Items go to a new folder `clean-development-<UTC time>-<random>` in the Trash of their own volume: `~/.Trash`, or `.Trashes/<uid>` on another drive. That Trash folder must belong to the user and must not be writable by others, unless the drive keeps no permissions. Nothing is copied to another volume. A Trash that cannot be used is reported once, and its later items are not tried.

The new folder holds `MANIFEST.txt`. Lines that begin with `# ` explain it; the other columns are separated by tabs:

| Line | Columns | Written |
| --- | --- | --- |
| `move` | original path and name in this folder as JSON strings, kind, bytes, reason | After all checks, directly before the move |
| `moved` | the same name | Directly after the move |

Each line is synced to the drive. A `move` line without its `moved` line means that the run was stopped or could not tell the outcome: look in both places. The path of the manifest is printed on stderr before the first move, also when the run is stopped later.

Linked worktrees move with `git worktree move`, so Git still knows them. In the place of a declared folder apply leaves an empty folder with the same permissions, so that the project's link keeps working. When the empty folder cannot be created, the folder has still moved and `failed` names the path. Something that a build has put there in the meantime stays, without a row in `failed`. To restore an item:

| Kind | Command |
| --- | --- |
| a | `git -C "<Trash path>" worktree move "<Trash path>" "<original path>"` |
| b | `mv "<Trash path>" "<original path>"` |
| c | `rmdir "<original path>"` if a folder is there, then `mv "<Trash path>" "<original path>"`. When `rmdir` refuses, the folder is in use again and has to be moved aside first. |

A worktree that a release before 2.0 moved may have lost its registration. The command can then fail; add the worktree again with `git worktree add` for its branch.

One gap remains. A file, a keep marker or an ignored name that is written after the last read of its folder and before the move goes to the Trash with the item, where it can be recovered. Closing the gap would need every writer to coordinate with apply.

### Scan lock

Cleanup and full reports hold one lock for the whole machine as long as they run: a kernel lock on `~/dev/machine/state/clean-development/scan.lock`, taken with `/usr/bin/lockf`. The tool needs a `lockf` that accepts a file descriptor. When another run holds the lock, the command exits 75 at once and names that process if it can. When the lock cannot be taken at all, it exits 2. It never runs unlocked. The text in the file only serves that message; the kernel lock is the only proof.

On macOS both commands run themselves once under `/usr/sbin/taskpolicy -b`, when it is there. The first process passes on output, exit code, SIGINT, SIGTERM and SIGHUP. When a signal ends the run, it exits with 128 plus the signal number. A working process that waits for a drive that has stopped answering cannot end. The first process then exits with the same number after two seconds, or soon after a second signal, and the other one holds the lock until the drive answers. It also keeps the output open that it inherited: a caller that captures the output, with `$(...)` or through a pipe, waits until that process ends, and then gets the same exit code and whatever was printed before. A caller that sends the output to a file or a terminal goes on at once.

## Lanes

A lane says which kind of host runs one of a project's checks. `lanes` prints the command line for each lane and runs nothing. The project is `--project DIR`, or the nearest folder upwards with `.git`, or the working directory. A lane's `cmd` is code that the checkout chose, so read it before you run it.

This machine's runners are in `$XDG_CONFIG_HOME/clean-development/runners.json`, by default `~/.config/clean-development/runners.json`:

```json
{"linux": ["linux-run {project} -- bash -c {cmd}"], "windows": ["windows-run {project} -- {cmd}"]}
```

Each host (`linux`, `windows`, `mac`) has a list of prefixes. The first gives the command line and the others are the fallbacks.

- A prefix is plain words. A quote, a backslash, `$` or a backtick makes it invalid.
- `{project}` becomes the name of the project folder, limited to letters, digits, dot, underscore and hyphen. A name that begins with a dot or hyphen, or is `clean`, `du`, `box`, `port` or `help`, gets the prefix `p-`.
- `{cmd}` must be a word of its own. It becomes the lane's command as one quoted shell word, so the local shell never interprets it. Without `{cmd}` the command is added at the end.

| Runner for the host | Command line |
| --- | --- |
| A usable prefix | `cd <project> && <prefix with the command>` |
| None configured, or a `mac` lane without a usable one | `cd <project> && eval '<cmd>'`, which runs on this machine, and a note |
| A `linux` or `windows` lane, when the runners file cannot be used, rejects every prefix for that host, or has an unknown host and no entry for this one | None: `command` is null and `runnersNote` says why |

`runnersNote` is null when the file is usable. It names each rejected prefix by host and number, unknown hosts and entries that are not lists. Both files are read only when they are regular files under 64 KiB, never through a link.

`lanes --check` prints one line for each problem and exits 1 when there is no project file, no lane or any error in the file. It exits 0 without output otherwise. A project path with control or bidirectional characters is an error, because no command line can show it safely.

## Project file commands

`init` prints a project file for `DIR`, or for the project that contains the working directory. `init --write` creates it with the user's usual permissions and never replaces a file. With a `DIR` below the top of a repository it says that the other commands read the file at the top.

| Existing file | `init` | `init --write` |
| --- | --- | --- |
| None | Prints schema v2 with the detected `buildDirs` and `depDirs`, exit 0 | Writes it, exit 0 |
| Valid, v1 or v2 | Prints its settings as v2 and names the keys it leaves out, exit 0 | Keeps the file, exit 1 |
| Not valid | Names the errors, prints nothing on stdout, exit 1 | The same |

To update a v1 file, run `init` and replace the file with what it prints.

## Installer usage

```text
usage: install.sh [--dry-run] [--config [--replace-config]] [--harness claude|codex]... [--record-dir DIR] | --recover TRANSACTION_ID [--accept-current] | --rollback TRANSACTION_ID
```

`--help` and `-h` print this line. `install.sh` finds a Node.js and starts `installer.mjs`. Neither runs as root, and nothing is changed when they refuse.

| Flag | Effect |
| --- | --- |
| `--dry-run` | Checks everything and prints the plan. It writes nothing and also works while an earlier transaction is unfinished. |
| `--config` | Also installs `env.zsh`, and `storage.conf` when there is none. One that appears while the installer runs stays and applies, and a note says so. |
| `--replace-config` | With `--config`: replaces an existing `storage.conf`. |
| `--harness` | Installs the hook only for the named harness and creates its settings folder when it is missing. It may be given twice. Without it, a harness gets the hook when its settings folder exists. |
| `--record-dir` | Folder for the rollback record, relative to the working directory if it is not absolute. |
| `--recover` | Finishes an install or rollback that stopped half way, by putting the earlier files back. |
| `--accept-current` | With `--recover`: leaves the files in conflict as they are. |
| `--rollback` | Puts back what a committed install replaced. The newest install goes first: a rollback below a later install that is committed or unfinished is refused. It is also refused when the folder of the previous release is missing. |

`--recover` takes no install option, and `--rollback` takes no other option.

- An unfinished transaction, or a receipt that cannot be read, blocks the next install.
- A release folder is never changed or replaced. An installed release of the same version with other contents makes the installer refuse.
- Files whose bytes and mode stay as they were are neither written nor restored.
- A replaced file with local changes is kept as a backup beside the receipt, and a note names it.
- A failed install puts the earlier files back and says whether anything is left to do.

A file that was changed after the install is treated like this by a rollback or recovery:

| File | Treatment |
| --- | --- |
| Hook settings | Only the entry that the install added is removed. It is a conflict when that entry was changed in any way or is there twice, when an older entry of this tool was there before the install, when the file is not valid JSON or holds a number that would not keep its value (more than 15 digits, too large, too close to zero, or a negative zero), or when a Codex hook would change its position while `config.toml` exists, because Codex stores approvals by position. |
| `storage.conf` | Stays as it is and is listed in `preserved`. |
| Every other file | A conflict: it stays as it is. So does a file whose folder has become unsafe or whose backup is missing or damaged. |

The other files are restored. While there are conflicts, the status is `recovery-required` and the exit code 1. The hook shim stays, and a note names the reason, while a settings file of Claude Code or Codex still calls it or cannot be read. That covers the default files and those in `CLAUDE_CONFIG_DIR` and `CODEX_HOME`, whether or not the install changed them. After a rollback a note names the keys of `storage.conf` that the older release refuses.

## Exit codes

| Code | Cause |
| --- | --- |
| 0 | Successful operation, preview or help, including a full report and an incomplete preview. Every hook event. Installer: installed, previewed, `rolled-back` or `recovered-preserving-conflicts`. |
| 1 | Findings: report check with a routing or policy problem, lanes check, layout check. init kept an existing file, or the file is not valid. A README or dev root was left alone and needs the user. Cleanup apply had an item or manifest failure. Installer: any refusal or failure, `recovery-required`, or no supported Node.js. |
| 2 | Unknown command or invalid arguments, a folder for init or lanes that does not exist, an invalid policy or layout for cleanup and layout, a README that could not be written, a scan lock that cannot be taken, or another unexpected error. Installer: option errors only. |
| 3 | Cleanup apply refused a missing list ID, a missing or empty storage.conf, an incomplete rescan, or a rescan with another ID; no moves. |
| 75 | Busy: another cleanup or full report holds the scan lock; nothing was done. |
| 127 | The command found no supported Node.js. |

A run that a signal ends exits with 128 plus the signal number. The hook exits 0 even when no Node.js is found and then says so on stderr.

## JSON fields

Each row lists all fields of that object. A question mark means that the field is there only in some cases. Arrays can be empty. Sizes are in bytes and times in milliseconds.

| Object | Fields |
| --- | --- |
| report | mode, root, work, reason?, drives, roots, routing, caches, sessions, homes, warnings, errors |
| drive | name, path, free, mounted |
| measurement | name?, path, target?, without?, bytes, allocated?, count?, newest?, error? |
| sessions | count, bytes, allocated, oldest, error? |
| routing | name, value, reason |
| home | path, harness, version, hook, skill, runningOlder, restartReason |
| preview | mode, root, work, items, skipped, warnings, id, incomplete?, measured? |
| item | path, kind, reason, bytes, allocated, count, newest |
| apply | status, moved, bytes, allocated, failed, volumes |
| moved | path, kind, reason, bytes, allocated, count, newest, destination, manifest |
| failed | path, error |
| volume | path, bytes, allocated, free |
| refused | status, error |
| layout | roots, findings, info, notes |
| layout-root | name, path, checked |
| layout-finding | kind, path, detail |
| lanes | project, file, present, errors, laneErrors, lanes, runnersFile, runnersNote |
| lane | name, host, cmd, reason?, runner, command, fallbacks |
| lanes-check | project, ok, findings |
| install-preview | status, version, digest, digestAlgorithm, runtime, files, policy, pending, notes |
| pending | id, status, receipt, recover |
| install | status, version, digest, digestAlgorithm, runtime, files, policy, receipt, rollbackRecord, mode, notes |
| recovery | status, conflicts, preserved, notes, receipt |

- **report**: `work` is the work root or null. `reason` is there only in internal mode and says why the external cache is not used. `free` is null when it is unknown, and `mounted` says whether the drive is attached. `caches` and `roots` hold measurements; `name` is there only in `roots`, `target` when a known cache folder is a link, and `without` when the folder holds a cache root, which its size leaves out.
- **home**: `version` is a release, `absent` or `disabled`. `restartReason` is `skill-text`, `none` or `unknown`.
- **preview**: `work` holds the work folders that were searched. `skipped` and `warnings` hold sentences. `id` is 12 hexadecimal digits, also for an empty list. `measured` holds items.
- **item**: `kind` is `a` (Git worktree), `b` (finished job) or `c` (declared folder). `newest` includes the Git files of a worktree.
- **apply**: `bytes` and `allocated` add up the moved items. A row in `failed` can also name the manifest, or a declared folder that moved without an empty folder in its place.
- **refused** goes to stderr. A missing list ID, argument errors and an invalid policy give plain text there instead.
- **layout**: findings are `unknown-entry`, `stray-repo`, `oversize`, `idle-work` and `readme-drift`; info entries are `compat-link`. A root that was not looked at has `checked` false.
- **pending** is null when nothing is unfinished. `recover` is the complete command, or null when the receipt cannot be read.
- **notes** of the installer are sentences, which are printed on stderr as well.

## Storage selection

`env.zsh` and the command apply the same rules. Each shell and each command decides for itself. The external cache is used when all of this holds; otherwise the internal cache is, and that is no error:

1. The policy is valid.
2. The volume is mounted: the mount point lies on another device than its parent folder, and `EXTERNAL_CACHE` on the device of the mount point.
3. `EXTERNAL_CACHE` is an existing, writable folder, with no link between the mount point and it.
4. When `EXTERNAL_VOLUME_ID` is set, the first line of the regular file `.clean-development-volume` in `EXTERNAL_CACHE` is exactly that value. What follows the first line does not count, and the file may have any size. Without the key, the name of the volume is the only check.
5. The probe file `.clean-development-probe` in `EXTERNAL_CACHE` opens for writing.

`env.zsh` creates the probe file and never changes its content. It does not open the file in inspection mode, in a root shell, or below a shell that already uses the same external cache. The command only opens a probe file that exists. A link or folder in its place counts as not writable. The installer tests with a temporary file of its own and creates a missing `EXTERNAL_CACHE`, unless `EXTERNAL_VOLUME_ID` is set.

Bash 3.2 cannot compare devices without starting a process. In Bash the mount check needs a real `.fseventsd` folder at the top of the volume, or a parent shell that already uses the same external cache. Known limit, in Bash only: a leftover folder with a real `.fseventsd`, or one that took the place of the volume after the parent shell started, passes as the volume.

The work root holds worktrees and jobs. The first folder in this order that is usable is the work root:

| Mode | With DEV_EXTERNAL | Without it |
| --- | --- | --- |
| External | `DEV_EXTERNAL/work`, then `~/dev/work` | The parent of `LAB_ROOT` if it lies below the mount point, then `EXTERNAL_ROOT`, then `~/dev/work` |
| Internal | `~/dev/work` | `~/dev/work` |

A usable folder is real and writable, and no link lies between the mount point, or the home folder, and it. `env.zsh` creates a missing `work` folder. Cleanup and the layout check also search the earlier work folders: all folders of this table that exist and are usable, and `~/dev/machine`. Those on the drive count in external mode only.

## Routing exports

H is HOME, M is H/dev/machine, R is the selected cache root, K is the agent key or `shell`, W is the work root and V is the release. EXTERNAL_VOLUME, DEV_EXTERNAL, LAB_ROOT and MODELS_ROOT are values of the policy. The table lists every variable that `env.zsh` exports.

| Variable | Value |
| --- | --- |
| DEV | H/dev |
| DEVMACHINE | M |
| CLEAN_DEV_VERSION | V |
| CLEAN_DEV_MODE | external or internal |
| CLEAN_DEV_STAMP | mode, R and agent key separated by pipes; terminal key empty |
| CLEAN_DEV_WORK | W; unset when no folder is usable |
| CLEAN_DEV_LAYOUT_VARS | names of the layout variables exported, separated by spaces; empty without layout variables |
| DEVCACHE | R |
| CLEAN_DEV_SCRATCH | R/scratch/K; agents only |
| CLEAN_DEV_BUILDS | R/builds/K |
| TMPDIR | R/scratch/K/tmp for agents; host temporary directory for terminals |
| CLEAN_DEVELOPMENT_SCRATCH_ROOT | R/scratch/K |
| CLEAN_DEVELOPMENT_ROOT | R |
| CLEAN_DEVELOPMENT_CACHE_ROOT | R/deps |
| CLEAN_DEVELOPMENT_BUILD_ROOT | R/builds |
| DEVDRIVE | DEV_EXTERNAL policy value; deprecated |
| DEV_EXTERNAL | DEV_EXTERNAL policy value |
| DEV_CACHE_VOLUME | /Volumes/EXTERNAL_VOLUME |
| DEVLAB | LAB_ROOT |
| DEVMODELS | MODELS_ROOT |
| DEVLIBRARY | R/deps/library |
| XCODE_DERIVED_DATA_PATH | R/builds/DerivedData |
| SWIFTPM_SHARED_CACHE | R/deps/swiftpm |
| CLANG_MODULE_CACHE_PATH | R/deps/clang-modules |
| HOMEBREW_CACHE | R/deps/homebrew |
| XDG_CACHE_HOME | R/deps/xdg |
| GOCACHE | R/deps/go-build |
| GOMODCACHE | R/deps/go-mod |
| BUN_INSTALL_CACHE_DIR | R/deps/bun |
| pnpm_config_store_dir | R/deps/pnpm-store |
| npm_config_cache | R/deps/npm |
| YARN_CACHE_FOLDER | R/deps/yarn |
| UV_CACHE_DIR | R/deps/uv |
| PIP_CACHE_DIR | R/deps/pip |
| HF_HUB_CACHE | R/deps/huggingface/hub |
| HF_ASSETS_CACHE | R/deps/huggingface/assets |
| TORCH_HOME | R/deps/torch |
| NUGET_PACKAGES | R/deps/nuget |
| PYTHONPYCACHEPREFIX | R/deps/pycache |
| PLAYWRIGHT_BROWSERS_PATH | R/deps/playwright |
| PATH | M/bin prepended, duplicates and obsolete application-support bin removed |
| DEV_ENV_LOADED | 1 |

DEVDRIVE, DEV_CACHE_VOLUME and DEVLIBRARY are deprecated and will go in a later release. Use DEV_EXTERNAL and DEVCACHE, or set the names in `env.private.zsh`.

Each DEV_LAYOUT or DEV_EXTERNAL_LAYOUT entry that names a variable exports it as well, as H/dev/folder or DEV_EXTERNAL/folder, whether or not the folder exists.

## Shell rules

### Agent key

A Claude Code session ID that is not empty wins over a Codex one, even when it is rejected. An ID needs at least 12 ASCII letters, digits, underscores or hyphens. No part between hyphens or underscores may be unset, placeholder, changeme, dummy, example, stub, undefined, null, none or todo, in all lower or all upper case. The key is `c-` or `x-` and the last 12 characters. A shell with a rejected ID gets no agent scratch.

A terminal keeps its TMPDIR. It is set to the macOS default only when it is missing, on removable media or in agent scratch.

### Which value wins

Every shell selects the root again. What happens to a routed value that is already set depends on CLEAN_DEV_STAMP:

| Variable | Same stamp inherited | Other stamp or none |
| --- | --- | --- |
| Cache variables | A value that is not empty stays | Set again |
| CLEAN_DEV_SCRATCH, CLEAN_DEV_BUILDS and TMPDIR in an agent shell | Set again | Set again |
| CLEAN_DEV_WORK, DEV_EXTERNAL, DEVDRIVE, DEV_CACHE_VOLUME, DEVLAB and DEVMODELS | Follow the policy | Follow the policy |

A script in an agent shell that wants another TMPDIR sets it inside the shell that uses it, because a nested zsh sets it again.

A policy key that the calling shell uses as a variable itself gets its value back at the end, unless `env.private.zsh` changed it. DEV_EXTERNAL and STORAGE_CONF_VERSION are the exceptions. A key or layout variable that the calling shell has made read-only, or an integer, keeps its value, DEV_EXTERNAL included, and is not exported. The routing still follows the policy, and `env.private.zsh` then sees the value of the shell.

### What it writes

`env.zsh` creates missing routed folders below the selected root with mode 0700, a missing `work` folder and the probe file. It does not create DEVLIBRARY. A shell with the same stamp as its parent checks only the agent scratch folder. In inspection mode and in a root shell nothing is created; the values are the same, except that a root shell gets the agent TMPDIR only when the folder exists. Inspection mode does not load `env.private.zsh`.

It prints nothing on stdout. Messages go to stderr, in interactive shells only.

## Project schema

This table lists every property in schemas/project-config.schema.json. Both versions are objects that need schemaVersion and refuse other keys. `any` means that the schema does not limit the type.

| Version | Key | Type |
| --- | --- | --- |
| both | $schema | string |
| both | schemaVersion | integer (const 1 or 2 matching version) |
| both | enabled | boolean |
| 2 | heavy | boolean |
| 2 | buildDirs | array of string |
| 2 | depDirs | array of string |
| 2 | notes | string |
| 2 | lanes | object |
| 1 | root | any |
| 1 | cacheRoot | any |
| 1 | buildRoot | any |
| 1 | scratchRoot | any |
| 1 | swiftpmWorkspaceRoot | any |
| 1 | retention | any |
| 1 | tools | any |

- The file is a regular file under 64 KiB. A link, pipe or larger file is an error.
- `enabled` is true by default. With false, cleanup offers nothing of the project, and the session line says nothing about its lanes.
- `heavy` is accepted and has no effect.
- `buildDirs` and `depDirs` hold at most 16 different relative paths of 1 to 199 characters. No part of a path may be empty, `.`, `..` or `.git` in any letter case, and control characters are refused.
- `notes` has at most 500 characters. Lengths count code points.
- A v1 file is still read. Only `enabled` counts; its build and dependency folders are the ones that `init` detects.

`lanes` has at most 24 checks. A name has 1 to 40 characters of a-z, 0-9 and hyphen and does not begin with a hyphen. Each check has these keys and no others:

- `host`: `linux`, `windows` or `mac`.
- `cmd`: one line of 1 to 500 characters, not blank, not beginning with a hyphen or a plus sign.
- `reason`: one line of up to 300 characters; a `mac` lane needs one.

`cmd` and `reason` hold no control characters, line separators or bidirectional formatting characters. Errors in `lanes` are reported by the `lanes` command and do not change what cleanup reads from the file. A schema validator rejects the file as a whole.

A reader older than 2.2.0 does not know `lanes` and treats a file with that key as invalid.

## Hook command

```text
"$HOME/dev/machine/runtime/clean-development/active/bin/cd-hook" session-start <claude|codex>
```

The entry is a SessionStart hook with the matchers startup, resume, clear, compact and fork and a timeout of 30 seconds. The command is the same in every release, so open sessions reach the active release with their next hook call.

The hook reads no stdin and writes nothing. It prints one line of JSON: hookSpecificOutput with hookEventName `SessionStart` and the context in additionalContext. It always exits 0. The target is one second: a second process gathers the context, and the hook waits at most 800 milliseconds for it. `stop`, `session-end` and unknown events exit 0 silently, and so does the shim when its release or the command is missing.

A merge into a settings file changes only the entries of this tool. It is refused when the file holds a number that would change when it is written again, because it is too large or too close to zero. A SessionStart entry that already runs the current command stays exactly as it is, with a matcher or timeout that the user chose. Old Stop and SessionEnd entries of this tool are removed. A merge into Codex's hooks.json is refused when that removal would part one of the user's hooks from its stored trust or preferences, or give it those of another, and when config.toml cannot be read exactly although hooks.json would change.

## Hook context

```text
clean-development: mode=<mode>; root=<root>; free=<N GiB|Unavailable>
```

These parts follow when they apply, in this order:

| Part | When |
| --- | --- |
| `; storage.conf is invalid, external storage disabled: run clean-development report --check` | The policy is invalid. |
| `; storage.conf missing: defaults apply` | The policy file is missing or has no settings. |
| `; layout: invalid, run clean-development layout --check` | A layout entry is invalid. |
| `; layout: <N> findings, run clean-development layout --check` | The quick layout checks found something (`1 finding` for one): entries at a root, README files, repositories two levels deep. |
| `; lanes: linux <N>, windows <N>, mac <N>`, or `; lanes: none declared` | The session's project has a project file that is not disabled. |
| `; lanes: invalid, run clean-development lanes --check` | That file or its lanes have an error. |

When the context cannot be gathered in time, the line is `clean-development: storage context unavailable`. Low space adds nothing.

## Install layout

H, M and V have the meanings above. T is the transaction ID (UTC time and UUID), F the previous release or `none`, and I the index of a file.

| Entry | Path |
| --- | --- |
| release | M/runtime/clean-development/V |
| rollback-installer | M/runtime/clean-development/V/installer.mjs |
| rollback-lock-module | M/runtime/clean-development/V/install-lock.mjs |
| cli | M/bin/clean-development |
| hook | M/runtime/clean-development/active/bin/cd-hook |
| environment | M/env.zsh |
| policy | M/storage.conf |
| claude | H/.claude/settings.json |
| codex | H/.codex/hooks.json |
| record | M/runtime/clean-development/rollback/rollback-T-from-F-to-V.md |
| receipt | M/state/clean-development/installations/T/receipt.json |
| backup | M/state/clean-development/installations/T/files/I |
| staging | M/runtime/clean-development/V.installing-T |
| install-lock | M/state/clean-development/install.lock |
| recovery-lock | M/state/clean-development/install-recovery.lock |
| log | M/state/clean-development/hook.log |
| optional-private | M/env.private.zsh |
| optional-colima | M/bin/colima |
| optional-childenv | M/state/clean-development/childenv-allow.list |
| optional-codex | M/state/clean-development/codex-homes.list |
| optional-claude-settings | M/state/clean-development/claude-settings.list |
| optional-claude-profiles | M/state/clean-development/claude-profiles.list |

- `active` is a folder with a small script that starts the installed release. It is not a link.
- The optional entries are installed only with `--config`, only when a file `.clean-development-private-sidecars.json` beside the source folder lists them, and never over an existing file. This package lists none.
- The installer creates `deps`, `builds` and `scratch` below the internal root and, when the drive is in use, below the external root.
- Release folders and programs have mode 0755, other release files 0644 and receipts 0700. Every install takes write permission for other accounts away from the tool's own folders below M.
- The rollback record is written before the first file changes. It holds the source commit, both releases, the receipt and the complete rollback command, which uses the installer inside the release.
- `backup` holds a complete copy of each file that the install changed, hook settings included, readable only by the user. Receipts and backups stay until the user removes them.
- The contents of receipts and lock files are not part of this contract.

## User variables

The user, the host or the agent can set these variables. The command also reads the exports above. Variables that only tests use are not listed.

| Variable | Meaning |
| --- | --- |
| CLEAN_DEV_REPORT_BUDGET_S | Time in seconds that all measurements of a full report share. Default 10; a value that is not a number of at least 0 means the default. Zero skips them. |
| CLEAN_DEV_CLEANUP_BUDGET_S | Time in seconds for the whole cleanup scan. Default 300; a value that is not a number of at least 0 means the default. |
| CLEAN_DEV_CLEANUP_ITEM_BUDGET_S | Longest time in seconds to measure one folder, in the preview and again before its move. Default 60; a value that is not a number above 0 means the default. |
| CLEAN_DEV_CLEANUP_MAX_ENTRIES | Largest number of entries in a folder that cleanup measures. Default 500000. |
| CLEAN_DEV_TASKPOLICY | Path of the macOS `taskpolicy` tool. Default `/usr/sbin/taskpolicy`. |
| CLEAN_DEV_LOCKF | Path of the `lockf` tool that takes the scan lock. Default `/usr/bin/lockf`. |
| CLEAN_DEV_BACKGROUND | Any value that is not empty: do not run again under `taskpolicy`. The lock is taken either way. |
| CLEAN_DEV_NODE | Absolute path of the Node.js to install with. The installed command records it and uses the recorded path first; it reads this variable only when that path no longer works. |
| CODEX_HOME | Read by the installer only, to say that Codex does not read `~/.codex/hooks.json` and to print the merge command for the other folder. |
| CLAUDE_CONFIG_DIR | The same for Claude Code and `~/.claude/settings.json`. |
| COLIMA_HOME | Home of the virtual machines, needed by the optional `colima` script. Without it the script exits 78. |
| DEV_ENV_INSPECT_ONLY | Set to `1` when sourcing env.zsh: it creates nothing and does not load the private environment file. |
| DEV_ENV_PATH_ONLY | Set to `1` when sourcing env.zsh: it only puts M/bin first in PATH again and unsets this variable. |
| XDG_CONFIG_HOME | Absolute base folder of the runners file for `lanes`. Default `~/.config`; a relative value is ignored. |
| HOME | Home folder. The command uses the system's answer when HOME is not absolute. |
| PATH | Search path for Node.js and other tools. |
| TMPDIR | Temporary folder of a terminal, which env.zsh keeps or repairs. Agent shells get their own. |
| CLAUDE_CODE_SESSION_ID | Session ID of Claude Code, which gives the agent key. |
| CODEX_THREAD_ID | Session ID of Codex, used when the one of Claude Code is empty. |

## Storage settings

`~/dev/machine/storage.conf` is read as data by `machine/env.zsh` and `runtime/lib/conf.mjs`, which accept and refuse the same files.

- One `KEY=value` per line. White space around it is space, tab, CR, VT and FF. A value with spaces needs quotes.
- `$NAME` and `${NAME}` stand for HOME or an earlier key, except in single quotes and in layout keys. A `$` before any other character is literal.
- An unknown key, a broken line, a byte order mark at the start or a file that cannot be read makes the policy invalid. The external drive and cleanup are then off.
- A missing file, or one without settings, means the defaults, with a warning. Apply refuses then.
- A mistake in a layout key stops only cleanup and the layout commands. DEV_EXTERNAL is no layout key in this sense.

HOME is the home folder, and other keys stand for their values.

| Key | Default | Meaning |
| --- | --- | --- |
| EXTERNAL_VOLUME | External | Name of the external volume. |
| EXTERNAL_VOLUME_ID | none | Identity of the drive: 8 to 64 letters, digits and hyphens. See [Storage selection](#storage-selection). |
| EXTERNAL_ROOT | /Volumes/${EXTERNAL_VOLUME}/dev | External folder that holds the cache. |
| EXTERNAL_CACHE | ${EXTERNAL_ROOT}/cache | External cache root, below EXTERNAL_ROOT. |
| INTERNAL_ROOT | $HOME/dev/machine/cache | Internal cache root. |
| LAB_ROOT | /Volumes/${EXTERNAL_VOLUME}/dev/lab | Protected lab folder. Without DEV_EXTERNAL its parent is the external work root. |
| MODELS_ROOT | /Volumes/${EXTERNAL_VOLUME}/models | Protected models folder. |
| DEV_EXTERNAL | /Volumes/${EXTERNAL_VOLUME}/dev | External dev root, at or below the mount point. Setting it selects DEV_EXTERNAL/work as the external work root. |
| DEV_LAYOUT | none | Repeatable. One top-level folder of H/dev: `<folder> <class> [DEV_VARIABLE] <purpose>`. |
| DEV_EXTERNAL_LAYOUT | none | Repeatable. One top-level folder of DEV_EXTERNAL, same form. |
| DEV_IGNORE | none | Names, separated by spaces, that the layout check and cleanup never read, report or select. |
| DEV_EXTERNAL_IGNORE | none | More such names. Both lists form one rule for every level of both dev roots, the work folders and the cache roots. |
| DEV_REPO_DIRS | none | Folders of H/dev for Git repositories. Together with ~/dev/source, cleanup looks here for primary checkouts, opt-outs and declarations. Empty turns off the repository check of the layout. |
| DEV_SIZE_DIRS | none | Paths below H/dev whose direct children must stay at or under 500 MiB; `*` is one level. |
| DEV_RULE | none | Repeatable. One placement rule for the generated README files, in order. |
| DEV_DOT_ALLOW | .DS_Store | Names with a leading dot that are allowed at a layout root. |

An ignore entry is one name without a slash; one slash at the end is dropped. `*` matches any characters. Names are compared without regard to letter case and Unicode form.

A cache root must not be or contain H, M, ~/dev/source, M/state, M/toolchains, LAB_ROOT or MODELS_ROOT, and must not lie in one of the last five. The two cache roots must not overlap.

### Ignored

`STORAGE_CONF_VERSION`, `SD_VOLUME`, `DEPS_CAP_GB`, `DEPS_MIN_IDLE_HOURS`, `EXTERNAL_BUILD_DAYS`, `EXTERNAL_PRUNE_EVERY_DAYS`, `INTERNAL_BUILD_IDLE_HOURS`, `SESSION_STALE_HOURS`, `BIG_DOWNLOAD_GB` (advice that the agent skill reads from the file), `DEV_TOP_ALLOW`, `HOME_DOT_ALLOW`, `HOME_DOTFILE_ALLOW` and `INTERNAL_MIN_FREE_GB` are accepted, because older releases read them, and change nothing here. A numeric one with an invalid number still makes the policy invalid. The six that begin with DEPS, EXTERNAL, INTERNAL_BUILD or SESSION once limited or removed something, so each gives a warning when it is set.

## Layout

The layout keys are optional. Without a DEV_LAYOUT or DEV_EXTERNAL_LAYOUT entry the check prints a note and exits 0.

| Class | Meaning | Cleanup |
| --- | --- | --- |
| keep | Durable work | Never offers anything in it or above it |
| managed | Live work or state | The only way to clear it; never by hand |
| rebuild | Can be restored or cloned again | No boundary |
| scratch | Safe to wipe | No boundary |

Folder names use letters, digits, dot, underscore and hyphen. A variable has the form `DEV_[A-Z][A-Z0-9_]*`; names of storage and routing keys are reserved. These mistakes make the layout invalid (exit 2 for cleanup and the layout commands) and never change routing: an invalid name, class or variable; a folder declared twice for one root; one variable in two entries; a second line for DEV_IGNORE, DEV_EXTERNAL_IGNORE, DEV_REPO_DIRS or DEV_SIZE_DIRS; an ignore entry with a slash inside; a `*` in DEV_REPO_DIRS; and any broken layout line.

### Check

`layout --check` only reads. It looks at each root that has entries and is a real folder, not reached through a link.

| Finding | Meaning |
| --- | --- |
| unknown-entry | An entry at a root that is not declared, not README.md, not ignored and not in DEV_DOT_ALLOW. A link into a declared folder is `compat-link` info instead. |
| readme-drift | The root's README.md is missing, differs from the generated text, cannot be read or is a link. |
| stray-repo | A Git repository at most two levels below H/dev outside the folders of DEV_REPO_DIRS. Managed, rebuild and scratch folders are not searched. |
| oversize | A direct child of a DEV_SIZE_DIRS folder over 500 MiB. The scan stops at the limit. |
| idle-work | A folder `worktrees/<group>/<name>` or `jobs/<group>/<name>` in a work folder that has not changed for more than 14 full days. Files that a build can make again do not count. |

What could not be judged is a note, and the last line then says `partial inspection`: a drive that is away or was disconnected during the check, a root that cannot be read, a folder that is too large, a DEV_SIZE_DIRS entry that matches nothing, or a scan limit. Notes do not change the exit code. An ignored name is dropped before anything about it is read, and a link whose path passes through one is neither followed nor reported. When DEV_EXTERNAL is the mount point itself, the folders that macOS keeps there are not findings.

### README files

`layout --write-readmes` writes a README.md into each root with entries: a table of the folders of both roots and the DEV_RULE lines as numbered rules. A folder that both roots declare has one row if its class is the same, otherwise one row for each drive. Each root is handled by itself. It refreshes a README that it generated and nobody edited, keeps its permissions, and leaves every other file alone.

| Exit code | Meaning |
| --- | --- |
| 0 | Everything is written or current. Also when the drive is away, a root is missing or README.md is an ignored name. |
| 1 | A README or root was left alone and needs the user: hand-written, linked or unreadable. |
| 2 | A README could not be written, or the policy or layout is invalid. |

## Compatibility

The contract has a number of its own. Removing or renaming an item, or changing the meaning of an exit code, raises it. Such a change stands under a heading "Breaking" in the changelog entry of the release. Additions do not raise the number: new commands, flags, JSON fields, variables, policy keys and finding kinds can come with any release, so a reader ignores fields that it does not know.

| Contract | Releases |
| --- | --- |
| 1 | 1.0 to 1.1.2 |
| 2 | 2.0 to 2026.12.1 |
| 3 | From 2026.12.2 |

A policy key or a project file key that an older release does not know makes the whole file invalid there. Remove new keys before you go back to that release: `EXTERNAL_VOLUME_ID` before one older than 2026.12.2, and `lanes` before one older than 2.2.0. The same holds for every other Mac that reads a shared project file.
