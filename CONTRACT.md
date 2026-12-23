# Clean Development contract

This is the public surface for 2.x. Paths below are relative to this package unless they start with `~`. The runtime needs Node.js 20.12 or later. Deployment targets configured macOS workstations, with Claude Code and Codex hooks and environment routing for OpenCode.

The contract covers command forms, flag meanings, exit codes, JSON fields, routing variables, project schema v2, hook output and installation paths. Legacy schema v1 remains readable. Version 2 narrows cleanup authority and changes worktree recovery. Run a new preview after upgrading.

## CLI usage

```text
Usage: clean-development <command>
  report [--json] [--check]
  cleanup [--json] [--project DIR]
  cleanup --apply <id> [--skip N,...] [--project DIR] [--json]
  init [--write] [DIR]
  lanes [--check] [--json] [--project DIR]
  layout --check [--json]
  layout --write-readmes
  hook <session-start|stop|session-end> <claude|codex>
  version
  help | --help | -h
```

No arguments, or any help alias anywhere in the arguments, prints usage before validation or policy reads. Unknown commands and unsupported arguments fail, except that the hook form ignores trailing arguments. The hook form remains shipped and is used by the installed shim.

Report inventories both roots, drive free bytes, escaped caches and routing errors. Its check flag checks routing and policy only, with empty drives, roots and caches arrays. The check exits 1 when the environment is not loaded in the calling shell (`DEVCACHE` is unset or empty), and when the drive is attached but its cache folder cannot be used. A drive that is away is a normal state. All full-report size walks share the `CLEAN_DEV_REPORT_BUDGET_S` deadline. When it expires, the affected paths have `bytes: null` and `error: "incomplete: report time budget reached"`. Completed measurements retain their counts and sizes. Entries that access rules forbid reading are left out of a size, which then carries `error: "incomplete: <N> entries could not be read"`; entries that vanish during the walk are ignored. A linked cache root is measured at its target and labelled with the configured path. A full report with incomplete measurements still exits 0. The budget is cooperative and cannot interrupt a blocked filesystem call.

Cleanup previews candidate folders. Apply rescans with the same scope and approves only a complete list with the same ID. Skip values are unique positive row numbers within that list, comma-separated and valid only with apply. An option that takes a value is refused when it is repeated. Worktree candidates must be clean and merged; locked worktrees and worktrees with submodules are left out. A scoped worktree must share the target checkout's Git common directory. The primary checkout must either be in the configured repository roots or be the explicitly scoped project. Jobs must carry `.done` and their repository name must have unambiguous ownership. A `.done` file on the repository's jobs folder offers that folder only when every job in it carries `.done` too. Worktrees, jobs and declared folders that are left out get a line in `skipped` with the reason, unless their path holds an ignored name. A job without `.done` is unfinished work and gets no line. Scoped cleanup can also offer build and dependency folders declared by a valid project configuration and resolving to a configured cache. Git-related checkout declarations are checked for opt-out. Another owner's overlapping claim or unreadable declaration can protect a folder. Unknown-owner cache and scratch folders are ineligible in both modes.

Items are moved to the Trash on their own volume. The synced `MANIFEST.txt` records original paths. Apply text and JSON supply the original path, Trash destination and manifest for completed moves, including when a later row fails. Apply text distinguishes an empty list from items skipped by request. Linked worktrees use Git's native move, which keeps their registration. To restore a worktree, move it back with `git worktree move`, then verify it with `git status` at its restored path. Git can refuse an unsupported checkout. Cleanup applies no repository-wide pruning.

Cleanup and full reports hold a machine-wide `flock` on `scan.lock` in the state folder for the life of the process. When the lock is busy or `/usr/bin/lockf` is unavailable, they exit 75. `report --check` is lock-free. On macOS, cleanup and full reports run once under `/usr/sbin/taskpolicy -b` when available. The parent process relays output, status and SIGINT, SIGTERM and SIGHUP, and exits 128 plus the signal number if the child dies to a signal.

The cleanup preview has a cooperative `CLEAN_DEV_CLEANUP_BUDGET_S` time budget, default 300 seconds. After sorting, overlap checks and hashing, an expired scan reports `incomplete: time budget reached` with no items or ID. Apply can spend additional time on the final per-item checks after the rescan. A candidate with more than 500,000 entries or taking over 60 seconds to measure is skipped, as is any candidate containing a path skipped in the same run.

Lanes (2.2) declare which host kind runs each of a project's checks. `lanes` prints each lane of the project (`--project DIR`, default the working directory's Git top level, else the working directory) as check name, host, the command line and any fallbacks, or the JSON fields `project`, `file`, `present`, `errors`, `laneErrors`, `lanes` (each with `name`, `host`, `cmd`, optional `reason`, `runner`, `command`, `fallbacks`), `runnersFile` and `runnersNote`. It is read-only, takes no lock and never executes a command. The project file and the runners file are read only after `lstat` shows a regular file of under 64 KiB, opened without blocking or following a link; a pipe, device, symlink or larger file is a file error (the runners file then counts as unreadable). The command line is `cd <project directory> && ` followed by the first runner prefix for the lane's host from `$XDG_CONFIG_HOME/clean-development/runners.json` (default `~/.config/clean-development/runners.json`; shape `{"linux": [prefix, ...fallbacks], "windows": [...], "mac": [...]}`); later prefixes are the fallbacks. In a prefix `{project}` is replaced by the project directory's basename with every character outside `[A-Za-z0-9._-]` changed to `-` (a name starting with `-` or `.`, or equal to `clean`, `du`, `box`, `port` or `help`, gets a `p-` prefix), and `{cmd}` by the lane's `cmd` as one single-quoted POSIX shell word; a prefix without `{cmd}` gets the quoted `cmd` appended after a space, and a prefix with `{cmd}` anywhere but as a word of its own (for example inside quotes) is ignored. Substitution is one pass, so a `{project}` inside `cmd` stays literal. Typical prefixes: `hostman-run {project} -- bash -c {cmd}` and `win-run {project} -- {cmd}`. A runners file with another shape, an unknown host or an entry that is not a list gets a note in `runnersNote`. A missing, unreadable or incomplete runners file, or a host without prefixes, prints `cd <project directory> && <cmd>` and says no runner is configured. A lane's `cmd` is code the checkout chose to run on the selected host. Diagnostics have control characters removed. The JSON fields `runnersFile` and `runnersNote` (null when the file is usable) are present on every path, including a missing or unreadable project file. `lanes --check` prints one finding per line and exits 1 when there is no `.clean-development.json`, no `lanes`, any lane problem (including a mac lane without a reason) or any other file error; it exits 0 with no output otherwise. With `--json` it prints `project`, `ok` and `findings`.

Initialisation previews schema v2 or writes a new configuration exclusively. `--` ends option parsing before a directory beginning with a hyphen. Version prints the release number. Layout needs exactly one of its flags. `--json` is valid only with `--check`.

Report also reads the final inventory written by the agent-home refresh to `~/dev/machine/state/clean-development/homes.txt`. Each line has the form `home <path> <claude|codex> <version|absent|disabled> <hook12> <skill12> [running-older]`, with the final marker optional. This is the line format read by 0.8.0. Paths can contain spaces. Hashes are 12 lowercase hexadecimal digits or `-` when missing. Numbered profiles report the plugin version selected for a new session. The `agent homes` text section counts versions matching the active runtime and lists every differing home, including absent and disabled entries, plus homes marked `running-older`. That marker means an older shared folder with different skill text remains available to running sessions. The inventory records the state at refresh time. Missing inventory yields an empty homes array and no section. Home version drift leaves report --check exit codes unchanged. The check reads the inventory without sizing storage.

## Installer usage

```text
usage: install.sh [--dry-run] [--config [--replace-config]] [--record-dir DIR] | --recover TRANSACTION_ID [--accept-current] | --rollback TRANSACTION_ID
```

Installer help aliases are `--help` and `-h`. Dry run validates and prints a plan without writing. Config installs the environment and a missing policy; replace-config deliberately replaces policy and requires config. Record-dir replaces the default rollback-record directory and may be relative to the working directory. Recover restores an unfinished transaction; accept-current requires recover and preserves reviewed conflicting edits. A file whose folder has become unsafe or whose backup is missing or damaged is a conflict too: the other files are restored, the run exits 1 with the reason, and accept-current then leaves that file as it is. Rollback restores a committed transaction, newest first: it is refused, with no file changed, while a later install is committed or unfinished. Files whose bytes and mode an install left as they were are neither written nor restored. Recover excludes install options; rollback excludes install and recovery options. Existing immutable runtime bytes are never replaced.

## Exit codes

| Code | Cause |
| --- | --- |
| 0 | Successful CLI operation, preview or help; hook events, including ignored events. Installer completed, previewed or returned a recovery result; inspect its status for preserved conflicts. |
| 1 | Report check found routing or policy errors; lanes check found findings; layout check found findings; init refused an existing configuration; cleanup apply had item or manifest failures. Installer preflight, topology, lock, publication or transaction failure; installer launcher cannot find a supported Node. |
| 2 | Unknown CLI command, invalid arguments, invalid cleanup policy or layout, invalid policy or layout entries for layout, or another caught CLI exception. Installer option errors. |
| 3 | Cleanup apply refused a missing list ID, an incomplete rescan, or a rescan whose ID differs; no moves. |
| 75 | Busy: cleanup or report found another run holding the machine-wide lock, or could not take it (1.1.2); nothing was done. |
| 127 | Runtime CLI launcher cannot find a supported Node. |

The hook launcher exits successfully when Node is unavailable, with a diagnostic on stderr. Installer recovery can exit successfully while reporting recovery-required; the status must be read before retrying. Correct the reported cause before a retry. A repeated init write retains the original file; repeated rollback refuses an already rolled-back transaction.

## JSON fields

Each row lists all fields of that object. A question mark means the field is present only on that branch. Arrays can be empty. Measurements use bytes, entry counts and newest mtime/ctime in milliseconds; unavailable sizes and free space are null.

| Object | Fields |
| --- | --- |
| report | mode, root, reason?, drives, roots, routing, caches, homes, errors |
| home | path, harness, version, hook, skill, runningOlder, restartReason |
| drive | name, path, free |
| measurement | path, bytes, allocated?, count?, newest?, error? |
| routing | name, value, reason |
| preview | mode, root, items, skipped, id, incomplete? |
| item | path, kind, reason, bytes, allocated, count, newest |
| apply | status, moved, bytes, failed, volumes |
| moved | path, kind, reason, bytes, allocated, count, newest, destination, manifest |
| failed | path, error |
| volume | path, bytes, free |
| refused | status, error |
| layout | roots, findings, info, notes |
| layout-root | name, path, checked |
| layout-finding | kind, path, detail |

Report contains drive objects and measurement objects in roots and caches, routing rows for misrouted variables, and policy error strings. Its `reason` is present only in internal mode and says why the external cache is not in use. Preview is cleanup's read-only result: items are item objects, skipped holds diagnostics, and id is the 12-hex digest of the ordered list. An incomplete preview (1.1.2) has `incomplete: true`, no items and `id: null`. Item kinds `a`, `b` and `c` mean merged clean worktree, completed job and project claim. Apply returns moved, failed and volume rows; bytes totals successful moves. Refused is the apply refusal object, printed on stderr even with JSON requested. A missing apply ID, argument errors and policy exceptions print text on stderr instead of JSON.

Layout is the check's result: roots holds layout-root objects (name internal or external, checked false when skipped), findings and info hold layout-finding objects, and notes holds diagnostic strings. Finding kinds are unknown-entry, stray-repo, oversize, idle-work and readme-drift; the info kind is compat-link.

Report's homes array holds home objects. `harness` is claude or codex, `version` is the next-session release, absent or disabled, and `hook` and `skill` are the recorded hashes. `runningOlder` is a boolean that reflects the `running-older` inventory marker. `restartReason` is `skill-text` or `none` when recorded in `~/dev/machine/state/clean-development/homes-restarts.json`. The sidecar stores the SHA-256 of the exact inventory bytes and one reason per row in inventory order. A missing, stale or invalid sidecar yields `unknown` and leaves the report's exit status unchanged. Report also accepts inventory rows written by 1.0.0 before the next home refresh.

## Routing exports

Notation: H is HOME, M is H/dev/machine, R is the selected cache root, K is the agent key or shell, W is the selected work root, V is the release version. R is the configured external cache when mounted and writable, otherwise the internal cache (default M/cache). Mounted means the mount point lies on a different device from its parent and the cache on the mount point's device; the runtime and env.zsh under zsh check this, and the GUI feeders evaluate env.zsh in zsh. Bash 3.2 has no fork-free stat, so env.zsh sourced by Bash accepts a mount point that holds a real `.fseventsd` folder instead: a stale mount directory on its parent's device that holds a real `.fseventsd` and a writable cache folder is routed as external in Bash only. This is a known limit. W prefers the writable parent of LAB_ROOT below the mounted volume, then EXTERNAL_ROOT, otherwise M; when storage.conf sets DEV_EXTERNAL (1.1.0), W is instead DEV_EXTERNAL/work when R is the external cache, otherwise H/dev/work, created when missing outside inspection mode. Under either rule, when no candidate qualifies CLEAN_DEV_WORK is unset and clean-up and the layout check have no W. A W candidate qualifies only when it is writable and it and every folder between it and the mount point (or H) is a real directory, not a symlink; a missing work folder qualifies when its parent does. The runtime derives W from the current policy and mode in the same way and never from an inherited CLEAN_DEV_WORK. EXTERNAL_VOLUME, LAB_ROOT and MODELS_ROOT below are policy values. All variables env.zsh exports are listed, including host-path and loader markers.

| Variable | Value |
| --- | --- |
| DEV | H/dev |
| DEVMACHINE | M |
| CLEAN_DEV_VERSION | V |
| CLEAN_DEV_MODE | external or internal |
| CLEAN_DEV_STAMP | mode, R and agent key separated by pipes; terminal key empty |
| CLEAN_DEV_WORK | W |
| CLEAN_DEV_LAYOUT_VARS | names of the layout variables exported, separated by spaces; empty without layout variables |
| DEVCACHE | R |
| CLEAN_DEV_SCRATCH | R/scratch/K; agents only |
| CLEAN_DEV_BUILDS | R/builds/K |
| TMPDIR | R/scratch/K/tmp for agents; host temporary directory for terminals |
| CLEAN_DEVELOPMENT_SCRATCH_ROOT | R/scratch/K |
| CLEAN_DEVELOPMENT_ROOT | R |
| CLEAN_DEVELOPMENT_CACHE_ROOT | R/deps |
| CLEAN_DEVELOPMENT_BUILD_ROOT | R/builds |
| DEVDRIVE | /Volumes/EXTERNAL_VOLUME/dev |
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

Layout entries add exports (1.1.0): each DEV_LAYOUT or DEV_EXTERNAL_LAYOUT entry that names a variable exports it as H/dev/folder or DEV_EXTERNAL/folder, whether or not the folder exists or the volume is mounted. Without such entries nothing more is exported.

A nonempty Claude ID takes precedence over Codex, even when rejected. IDs need at least 12 ASCII letters, digits, underscores or hyphens. Tokens delimited by hyphens, underscores or either end must not equal unset, placeholder, changeme, dummy, example, stub, undefined, null, none or todo in all lower or all upper case. Mixed case and embedded words pass. The agent key is c- or x- plus the last 12 characters. A terminal gets the shell build key, no agent scratch export, and retains a valid host TMPDIR; missing, removable-media or inherited agent TMPDIR is repaired from macOS.

Every shell reselects the root. A matching inherited stamp keeps nonempty routed values; a changed stamp resets them. DEVDRIVE, DEV_CACHE_VOLUME, DEVLAB and DEVMODELS are policy paths: they follow storage.conf on every source and never keep an inherited value. Apart from DEV_EXTERNAL and STORAGE_CONF_VERSION, a policy key name that the calling shell uses itself gets its value back at the end, unless the private environment file changed or unset it. env.zsh creates missing routed directories under R and stays silent on stdout. Inspection mode creates nothing and skips the optional private environment file. Host toolchain homes and credentials stay host-managed.

## Project schema

This table describes every property in schemas/project-config.schema.json. Both versions are objects requiring schemaVersion and reject extra properties. A const numeric value has the indicated integer type; any means the legacy schema imposes no type restriction.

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

The v2 `lanes` object has at most 24 keys; each key is 1 to 40 characters of a-z, 0-9 and hyphen, not starting with a hyphen. Each value has `host` (`linux`, `windows` or `mac`), `cmd` (one line, 1 to 500 characters counted as code points, at least one non-whitespace character, not starting with a hyphen or a plus sign) and `reason` (one line, up to 300 characters counted as code points, required and not blank when the host is `mac`), and no other keys. Lanes are validated apart from the cleanup fields: an invalid `lanes` block is reported by `lanes` and `lanes --check` and ignored everywhere else, so the file's `enabled`, `buildDirs` and `depDirs` keep their meaning. A schema validator reading the file as a whole still rejects it. The schema and the runtime agree on `cmd` and `reason` (the schema's `\S` and JavaScript's `trim()` use the same whitespace set in ECMAScript validators; other engines may differ for exotic Unicode spaces).

For v2 the schema sets enabled true and heavy false by default; directory arrays are unique, at most 16 strings of 1 to 199 characters. Their pattern excludes absolute paths, empty segments, trailing slashes, dot, dot-dot, .git segments and control characters. Notes has at most 500 characters; the schema URI is nonempty. These are schema constraints: cleanup's current claim reader does not enforce every pattern restriction. Legacy paths are compatibility data, not new cleanup authority.

## Hook command

```text
"$HOME/dev/machine/runtime/clean-development/active/bin/cd-hook" session-start <claude|codex>
```

The fragments register SessionStart only, with startup, resume, clear, compact and fork matchers, timeout 30 seconds. The hook reads no stdin and writes no state. Its target is one output line within one second, exiting 0. The line is JSON with hookSpecificOutput containing hookEventName equal to SessionStart and additionalContext containing the context text.

Open Claude and Codex sessions using this command reach the newly activated runtime on their next hook call. The command stays the same across releases.

## Hook context

```text
clean-development: mode=<mode>; root=<root>; free=<N GiB|Unavailable>
```

The 2.1 context labels binary gibibytes as `GiB` and uses `Unavailable` when free space cannot be read. The one-line JSON envelope is unchanged. Low space adds no offer (since 1.1.2). Invalid policy adds `; storage.conf problems: using internal defaults`. Layout findings from the cheap checks (top-level entries, README drift and Git repositories at most two levels deep; no size scan or idle walk) add `; layout: <N> finding(s), run clean-development layout --check` (1.1.0). When the session's project (the working directory's nearest ancestor holding `.git`, found without a Git process) has a `.clean-development.json` whose `enabled` is not false, the line ends with `; lanes: linux <N>, windows <N>, mac <N>`, `; lanes: none declared` or, for an invalid lanes block or any file error that `lanes --check` reports (including a pipe, symlink or oversized file), `; lanes: invalid, run clean-development lanes --check`; the hook reads the file exactly as the command does and stays silent only for `enabled: false` (2.2). Unexpected context failure uses `clean-development: storage context unavailable`. Stop, session-end and unrecognised event/harness combinations return 0 silently. The stable shim uses the installed CLI's hook form; it also returns 0 silently if its runtime or CLI is missing.

## Install layout

H, M, R and V have the routing meanings above. T is a unique UTC timestamp plus UUID transaction ID, F is the previous release or none, and I is a numeric backup index. These are installed locations, not paths inside the source package.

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

Active is a directory holding a shim that selects the immutable version, rather than a symlink to the release. Config controls environment/policy installation and explicitly declared private sidecars; the package alone supplies no private sidecars. The default hook settings files are always merged. Installation creates deps, builds, scratch and trash under the internal root and, when active, the external root. Only the installer keeps transaction locks.

The monorepo installer publishes the Clean Development skill in an immutable snapshot for new numbered Claude sessions and merges the managed hook into shared settings while sessions are open. Running sessions can still read their previous snapshot. In already registered Codex homes, the installer stages the new version alongside previous versions. The installer preview and completed refresh print one `restart <home> <reason>` line per inventoried home. An enabled home reports `skill-text` when the source skill hash differs from the hash that home loads before the refresh. Other homes report `none`. The text report prints the same line with the recorded reason or `unknown`.

Each install creates a new rollback record before activation, containing the source commit (or an explicit unavailable marker for non-Git source), from/to versions, receipt, previous target and exact rollback command. Record-dir overrides only its directory. The command runs the release-local installer. The release digest covers both installer modules. Restoring an unfinished install removes its record. Receipts and backups remain for recovery. The shim, CLI and environment paths are the stable entry points. Internal receipt contents and transient lock bodies are not a new 1.0 public API.

## User variables

These inputs can be supplied by the user, host or agent. Some inherited routing exports above are also read: a matching `CLEAN_DEV_STAMP` preserves nonempty routed values, and the runtime checks or uses the relevant exports. Variables used only for test fault injection are not user settings.

| Variable | Meaning |
| --- | --- |
| CLEAN_DEV_REPORT_BUDGET_S | Shared time budget in seconds for the size measurements in a full report. Default 10 seconds. Set a finite, non-negative number. Zero skips size measurement. |
| CLEAN_DEV_CLEANUP_BUDGET_S | Whole-run time budget of `cleanup` in seconds (1.1.2). Default 300; a value that is not a number of at least 0 means the default. Past it the preview stops with `incomplete: time budget reached`. |
| CLEAN_DEV_CLEANUP_MAX_ENTRIES | Largest candidate `cleanup` measures, in entries (1.1.2). Default 500000; a larger one is skipped. |
| CLEAN_DEV_TASKPOLICY | Path of the macOS `taskpolicy` tool that `cleanup` and `report` re-run themselves under (1.1.2). Default `/usr/sbin/taskpolicy`. |
| CLEAN_DEV_LOCKF | Path of the `lockf` tool that takes the machine-wide scan lock (1.1.2). Default `/usr/bin/lockf`; when it is missing, cleanup and report refuse with exit 75. |
| CLEAN_DEV_BACKGROUND | Set by the re-run under taskpolicy (and settable to skip it): any nonempty value means do not re-run again (1.1.2). The lock is taken either way. |
| CLEAN_DEV_NODE | Node executable to try first. The installer requires an absolute executable path to Node.js 20.12 or later; the runtime launchers try it before their other candidates. |
| DEV_ENV_INSPECT_ONLY | Set to `1` when sourcing env.zsh to suppress directory creation and loading the private environment file. |
| XDG_CONFIG_HOME | Absolute base folder of the machine's runners file, `$XDG_CONFIG_HOME/clean-development/runners.json`, read by `lanes` (2.2). Default `~/.config`. |
| HOME | Home directory used for machine paths and policy expansion. The runtime falls back to the system home if HOME is not absolute. |
| PATH | Search path for Node and other commands; env.zsh puts M/bin first. |
| TMPDIR | Terminal temporary directory retained or repaired by env.zsh; agent shells try to route it to their scratch directory. The runtime checks and protects agent scratch. |
| CLAUDE_CODE_SESSION_ID | Claude agent identifier used to select and protect agent scratch; a nonempty value takes precedence over Codex. |
| CODEX_THREAD_ID | Codex agent identifier used to select and protect agent scratch when the Claude identifier is empty. |

## Storage settings

`~/dev/machine/storage.conf` is read as data by `machine/env.zsh` and `runtime/lib/conf.mjs`, which accept and reject the same syntax. Defaults below apply when a key is absent. HOME is the home directory; references to other keys use their resolved values. In a value outside the layout keys, `$NAME` and `${NAME}` name HOME or an earlier key, a `$` before any other character is literal, and a `${` that does not form `${NAME}` makes the policy invalid. Layout key values are literal text.

| Key | Default | Meaning |
| --- | --- | --- |
| EXTERNAL_VOLUME | External | Name of the external volume. |
| EXTERNAL_ROOT | /Volumes/${EXTERNAL_VOLUME}/dev | External policy root and fallback work root. |
| EXTERNAL_CACHE | ${EXTERNAL_ROOT}/cache | External cache root. |
| INTERNAL_ROOT | $HOME/dev/machine/cache | Internal fallback cache root. |
| LAB_ROOT | /Volumes/${EXTERNAL_VOLUME}/dev/lab | Protected lab path and source for the preferred external work root. |
| MODELS_ROOT | /Volumes/${EXTERNAL_VOLUME}/models | Protected models path. |
| DEV_EXTERNAL | /Volumes/${EXTERNAL_VOLUME}/dev | External dev root at or below the mount point (default: the mount point's dev folder). Setting it selects the 1.1.0 work root. |
| DEV_LAYOUT | none | Repeatable. One top-level folder of H/dev: `<folder> <class> [DEV_VARIABLE] <purpose>`. |
| DEV_EXTERNAL_LAYOUT | none | Repeatable. One top-level folder of DEV_EXTERNAL, same form. |
| DEV_IGNORE | none | Space-separated names that the layout check and clean-up never read, report or select; `*` matches any characters. |
| DEV_EXTERNAL_IGNORE | none | More names, with the same effect. Both lists form one rule that applies at every level of both roots, W and the cache roots. |
| DEV_REPO_DIRS | none | Folders of H/dev where Git repositories belong; empty disables the repository check. |
| DEV_SIZE_DIRS | none | Paths below H/dev (`*` is one level) whose direct children must stay at or under 500 MB. |
| DEV_RULE | none | Repeatable. One placement rule for the generated README files, in order. |
| DEV_DOT_ALLOW | .DS_Store | Dot entries allowed at a layout root (also read by other tools). |

### Ignored

`STORAGE_CONF_VERSION`, `SD_VOLUME`, `DEPS_CAP_GB`, `DEPS_MIN_IDLE_HOURS`, `EXTERNAL_BUILD_DAYS`, `EXTERNAL_PRUNE_EVERY_DAYS`, `INTERNAL_BUILD_IDLE_HOURS`, `SESSION_STALE_HOURS`, `BIG_DOWNLOAD_GB`, `DEV_TOP_ALLOW`, `HOME_DOT_ALLOW`, `HOME_DOTFILE_ALLOW`, `INTERNAL_MIN_FREE_GB` (until 1.1.1 the SessionStart cleanup offer threshold) are accepted for compatibility. Their values do not control routing or runtime operations, although invalid numeric values invalidate the policy. Leave existing entries in users' files; other tools may use them.

## Layout

Added in 1.1.0. The layout keys under Storage settings are optional; when neither layout key has an entry, `layout --check` prints a note and exits 0 and `layout --write-readmes` writes nothing. Layout keys are part of the policy: both readers accept them, and 1.0.x readers reject them as unknown keys. Classes are keep, rebuild and scratch. Folder names use letters, digits, dot, underscore and hyphen. A named variable matches `DEV_[A-Z][A-Z0-9_]*` and is not a storage key or reserved name (DEV_ENV_, DEV_STORAGE_, DEV_CACHE_ and DEV_EXTERNAL prefixes); an entry with an invalid name, class or variable exports nothing and makes layout commands exit 2, without affecting routing. Any other problem on a layout line (quoting, spaces, command substitution) is a layout error in the same way. Repeatable keys cannot be referenced as `$KEY`. env.zsh lists the layout variables it exported in CLEAN_DEV_LAYOUT_VARS and unsets them before the next export, so a removed entry's variable disappears when the file is sourced again.

The check reads only. At each root with a layout (the external root only when the volume is mounted; otherwise a note), entries other than declared folders, README.md, ignored names and dot entries in DEV_DOT_ALLOW are unknown-entry findings; a symlink resolving inside a declared folder of a checked root is compat-link info. Ignored names are skipped before their metadata is read, at every level of every walk; a symlink is resolved one component at a time and one whose path passes through an ignored name inside a checked root, W or a cache root is neither resolved further nor reported. A root README that is missing or differs from the generated text is readme-drift; a README.md whose name is ignored, or a README link whose path passes through an ignored name, is neither read nor reported, and declared folders are resolved by the same component-by-component rule. With DEV_REPO_DIRS, a Git repository at most two levels below H/dev outside those folders and outside scratch and rebuild folders is stray-repo. Each direct child of a DEV_SIZE_DIRS match over 500 MB is oversize; the scan stops early and is bounded. Each W/worktrees/repo/task and W/jobs/project/task folder whose newest entry (bounded walk, rebuildable folders skipped) is over 14 days old is idle-work. What could not be judged is a note and not a finding: a folder that is too large or not fully readable, and a link to the external volume while the volume is away. With such a note the last line of the text output calls the inspection partial.

`layout --write-readmes` writes README.md into each root with a layout that exists (the external root only when mounted): a table of folder, class, purpose and drive, then the DEV_RULE lines as numbered placement rules. Both roots are checked before any write. The command refuses symlinks and preserves a README with hand-authored or changed contents. An intact managed README can be refreshed. A legacy generated README is recognised when it exactly matches the current generated text.

Cleanup boundaries: candidates lie inside a cache root or W (checked on the real path), never in or above a declared keep folder, and never in, above or below a folder that holds a `.clean-development-keep` file; skipped candidates are listed as `kept:` diagnostics. A candidate whose path below its root has an ignored name is neither listed nor reported; one that contains an ignored name is skipped with a `skipped:` diagnostic. Clean-up refuses (exit 2) while the layout is invalid, because the ignore lists bound it.

Apply checks each candidate again immediately before its move, after its manifest line is synced: a keep marker in, above or below it, a keep folder, an ignored name or any change to the approved fingerprint (bytes, entry count, newest mtime or ctime) fails that item, retracts its manifest line and leaves it in place. After that fingerprint walk, apply reads the whole candidate once more for keep markers and ignored names and then checks its ancestors for a marker, so a marker written into a folder the fingerprint walk had already read is still seen. The remaining window opens when that last marker walk starts: a marker written into a folder of the candidate after the walk has read that folder, or above the candidate after the ancestor check, up to the rename, is missed, and the candidate moves with it to the Trash, where it stays recoverable. Files other than markers created after the fingerprint walk has read their folder move with the candidate in the same way. A full guarantee would need writers to coordinate with apply; there is no such lock.

## Compatibility

Version 2 retains the 1.x command and installer entry points. Its preview only grants move authority to the eligible rows described above.
