# Usage

Runtime requirements, install, rollback, storage and cleanup behaviour, and the command reference for Clean Development, moved from the README.

## Requirements

Clean Development routes development caches and agent scratch files to configured storage, exports folders for build output, and moves finished worktrees and jobs to the Trash after you approve. It is designed for macOS workstations using Claude Code or Codex. OpenCode can use the environment routing.

It has three parts: `env.zsh` routing, the `report`, `cleanup`, `layout` and `lanes` commands, and a SessionStart hook that prints one context line. Nothing runs at the end of a session and nothing deletes files: cleanup only moves approved items to the volume Trash.

The runtime has no npm dependencies and requires Node.js 20.12 or later. The installer accepts `CLEAN_DEV_NODE` as an absolute path to a supported Node.js executable; otherwise it checks common install locations and `PATH`. The Claude hook merge helper uses Python 3; the Codex merge needs Python 3.11 or later for `tomllib`. Clean Development does not publish an npm package; GitHub is the source distribution.

Where they exist, `~/dev`, `~/dev/machine`, `~/.claude` and `~/.codex` must be real folders, and `~/.claude/settings.json` and `~/.codex/hooks.json` must be real files. The installer refuses symbolic links there. It checks both the Claude Code and the Codex paths, even if you use only one of the two.

```sh
git clone https://github.com/magrathean-uk/clean-development.git
cd clean-development
```

See the [install-and-undo walkthrough](install-and-undo.md) for a short example that starts from this checkout, and [CONTRACT.md](../CONTRACT.md) for the 2.x command and installation contracts.

## What it does

- Chooses cache, build and scratch locations according to `machine/storage.conf`. The external volume is used when it is mounted and its cache directory is writable; otherwise the internal root is used. Caches move by themselves, but some build tools need a flag; see [Which tools move](#which-tools-move).
- `clean-development report` prints free space, storage sizes and routing problems. Size measurements share a 10-second time budget. If a measurement runs out of time, the report names its path and marks the size incomplete. Set `CLEAN_DEV_REPORT_BUDGET_S` to choose another budget. A blocked filesystem call can outlast it. `report --check` checks routing without measuring storage.
- `clean-development cleanup` lists clean merged worktrees, finished jobs and, with `--project DIR`, the build or dependency folders that project declares inside a cache root. Other shared caches are never offered. The list never changes anything. `cleanup --apply <id>` moves the approved items to the Trash.
- `clean-development layout --check` compares `~/dev` and the external dev root with the layout in `storage.conf`. It reports unknown entries, misplaced Git repositories, oversized records, idle work and README drift. `layout --write-readmes` refreshes managed READMEs and preserves existing edits. If a README needs to be replaced deliberately, first move it aside so you can recover it.
- `clean-development lanes` prints the project's declared work lanes (which host kind, `linux`, `windows` or `mac`, runs each check) with the command line for this machine; `lanes --check` exits 1 when a project declares none. Declare them in the optional `lanes` object of `.clean-development.json`: `"lanes": {"test": {"host": "linux", "cmd": "cargo test"}}`; a `mac` lane needs a `reason`. Runner prefixes belong to the machine, not the project: `~/.config/clean-development/runners.json` (or under `$XDG_CONFIG_HOME`) maps each host to prefixes, for example `{"linux": ["linux-run {project} -- bash -c {cmd}"], "windows": ["win-run {project} -- {cmd}"]}`. `{project}` becomes the directory name limited to `[A-Za-z0-9._-]`; `{cmd}` becomes the lane command as one quoted shell word, so the local shell never interprets it (a prefix without `{cmd}` gets it appended); later prefixes are fallbacks. End a prefix's own options with `--` where the runner supports it, as in these examples, so that the lane command cannot be read as an option. Every printed line starts with `cd <project directory> &&`. A lane's `cmd` is code that runs on the host you choose. Nothing is executed; without a runners file the bare line is `cd <dir> && <cmd>`. An invalid `lanes` block does not affect cleanup declarations.
- The SessionStart hook prints one line: mode, root, free space, a layout note when the quick layout checks find something, and for a project with a `.clean-development.json` a `lanes: linux N, windows N, mac N` (or `none declared`) segment.

### Which tools move

These follow the exported variables by themselves:

- package downloads: Homebrew, npm, pnpm, Yarn Classic, Bun, uv, pip, NuGet and Go modules
- compiler caches: the Go build cache, Clang's default module cache and Python bytecode
- models and browsers: the Hugging Face hub and assets caches, Torch and Playwright
- any other tool that follows `XDG_CACHE_HOME`

Build folders do not move by themselves. `xcodebuild`, `swift build` and `cargo` keep their usual output folders unless you pass one. Use a separate subfolder for each project:

```sh
xcodebuild -scheme MyApp -derivedDataPath "$XCODE_DERIVED_DATA_PATH/MyApp" build
swift build --scratch-path "$CLEAN_DEV_BUILDS/my-package/swift" --cache-path "$SWIFTPM_SHARED_CACHE"
cargo build --target-dir "$CLEAN_DEV_BUILDS/my-crate/cargo"
```

`$CLEAN_DEV_BUILDS` is different for each agent session, so a new session starts with an empty build folder there.

## Before you install

- Edit `machine/storage.conf` in the checkout. The sample looks for a volume called `External`: set `EXTERNAL_VOLUME`, `EXTERNAL_ROOT`, `LAB_ROOT` and `MODELS_ROOT` to match your drive. When the drive is absent, caches, builds and agent scratch go to the internal root; `LAB_ROOT` and `MODELS_ROOT` stay as you set them. After the install, `~/dev/machine/storage.conf` is the file to edit.
- Use an encrypted APFS volume with ownership enabled as the external drive, because caches and the temporary files of agent shells live on it.
- Existing downloads stay where they are. Nothing is moved, linked or deleted, so the first builds and downloads start empty. The largest are usually `~/.cache/huggingface/hub`, `~/.cache/torch` and `~/Library/Caches/ms-playwright`. The table "Routing exports" in [CONTRACT.md](../CONTRACT.md#routing-exports) lists the new locations.
- To avoid a repeat download, source the file in one shell, copy the contents of the old folder into `$HF_HUB_CACHE`, `$TORCH_HOME` or `$PLAYWRIGHT_BROWSERS_PATH`, and check that the tool finds them before you remove the old copy.
- The external and internal roots are separate. Something downloaded while the drive is connected is downloaded again if you need it while the drive is away.
- Put a personal value for a routed variable after the source line in your startup file, or in `~/dev/machine/env.private.zsh`. The first load of `env.zsh` replaces a value set earlier. `report --check` reports a cache variable that points outside the selected root.
- If `HF_HOME` is not set, Hugging Face tools derive it from `XDG_CACHE_HOME`, so they look for a saved login in the new cache folder. To keep using the existing login, put `export HF_HOME="$HOME/.cache/huggingface"` before the source line.

## Install

```sh
./install.sh --dry-run --config
```

After reviewing the preview, install the runtime and environment files:

```sh
./install.sh --config
```

The installer places an immutable versioned copy under `~/dev/machine/runtime/clean-development/<version>` and switches `active`. It refreshes the managed hooks in `~/.claude/settings.json` and `~/.codex/hooks.json` to SessionStart only, preserving unrelated entries. Codex positional preferences that need remapping block installation, as does stored Codex trust for one of your hooks that removing an old managed entry would move. `--config` keeps an existing storage policy; `--replace-config` replaces it on purpose. Before switching, it writes one rollback record with the previous active target and the rollback command to `~/dev/machine/runtime/clean-development/rollback/` (`--record-dir DIR` chooses another directory), retaining older release directories. If an install fails part way, `install.sh --recover ID` restores its activation files and removes that installation's staging folder; when a user edit is the only conflict, inspect it first and add `--accept-current` to leave that content untouched. `install.sh --rollback ID` restores a committed installation's previous activation files and hooks, preserving conflicting user edits for review. Roll back from the newest install to the oldest: a rollback below a later install that is still committed or unfinished is refused and names that install.

Codex may hold back a new or changed hook until you have reviewed it. After an install or a standalone merge that changed `~/.codex/hooks.json`, open `/hooks` in Codex and approve the entry. Until then the context line may be missing. The installer does not approve hooks for you.

If the installer says that it cannot verify the owner of an old `install.lock`, make sure that no installer is running, move `~/dev/machine/state/clean-development/install.lock` to the Trash and run the command again.

The environment file routes `XDG_CACHE_HOME` and the tool caches listed in [Which tools move](#which-tools-move). That includes model and browser downloads: `HF_HUB_CACHE`, `HF_ASSETS_CACHE`, `TORCH_HOME` and `PLAYWRIGHT_BROWSERS_PATH`. It leaves your locale, XDG config, data and state locations, installed toolchain homes, Ollama models, VM homes, Docker config and telemetry preferences unchanged, and does not move files under `MODELS_ROOT`. It does not set `HF_HOME`, which may hold credentials. `CARGO_HOME` and `RUSTUP_HOME` remain host-managed.

Read [Before you install](#before-you-install) first. Then source `~/dev/machine/env.zsh` from the startup file your shell loads (`~/.zshenv` for zsh, `~/.bash_profile` or `~/.bashrc` for Bash):

```sh
[ -r "$HOME/dev/machine/env.zsh" ] && . "$HOME/dev/machine/env.zsh"
```

For additional profiles, use the standalone hook merger with the chosen settings file. These previews use the default files:

```sh
python3 fragments/merge-hooks.py fragments/claude-hooks.json "$HOME/.claude/settings.json" --dry-run
python3 fragments/merge-hooks.py fragments/codex-hooks.json "$HOME/.codex/hooks.json" --dry-run
```

Remove `--dry-run` to apply a reviewed merge. The helper preserves unrelated handlers, saves a recovery copy and removes stale managed Stop and SessionEnd handlers from earlier versions. The fragments carry the SessionStart entry only.

The environment loader can also source `~/dev/machine/env.private.zsh` after standard routing. Treat it as trusted shell code and keep it portable across zsh and Bash. An unset variable in it still ends a script that loads it under `set -u`, and an `exit` in it ends any shell that loads it. Do not use it to export a key of `storage.conf`, such as `EXTERNAL_VOLUME`: the loader removes the key again if its value is the one from the policy.

Plugin installation makes the guidance skill available; it does not install the runtime or hooks. Confirm the active version with:

```sh
clean-development version
```

### Upgrading from 0.6

Release 0.7.0 stopped using the session records in `~/dev/machine/state/clean-development/` (`sessions/`, `owners/`, `events.jsonl` and `deletions.jsonl`) and the `trash` folder in each cache root. Nothing uses or empties them now, so you can move them to the Trash by hand. The current installer still creates an empty `trash` folder: look at its contents, not at its existence.

### Deactivate an installation

1. Open the rollback record named in the installer output. The default directory is `~/dev/machine/runtime/clean-development/rollback/`.
2. Run the command in that record. It uses the installed copy of `installer.mjs`, so the checkout can be moved. Its JSON should say `rolled-back`. After an upgrade, `clean-development version` should report the previous release. For full deactivation, work through the committed rollback records from newest to oldest, ending with the record whose `From version` is `none`.
3. For full deactivation, remove the shell-source line you added and start a fresh shell. On first-install rollback the installer removes the CLI and stable shim it added, and restores the previous hook files and policy. The immutable release directories, receipts and cache data remain available.

If the receipt reports a conflict, inspect the named files first. The installed command supports `--recover <transaction-id> --accept-current` to finish recovery while keeping reviewed edits. The same command ends a recovery that stops because a backup is missing or a folder has become a link; the files it names stay as they are. If you are undoing a first install, remove any managed hook entries left in a file you chose to preserve. After an upgrade, those entries belong to the earlier release and stay. If you installed the optional guidance plugin separately, manage that installation from the harness.

## Storage and cleanup

The active `storage.conf` sets the external volume, the internal fallback, the free-space threshold and the report-only folder allowlists. These values are examples, not universal defaults. Do not override routing variables in child processes. `$DEVCACHE`, `$TMPDIR`, `$CLEAN_DEV_BUILDS` and `$CLEAN_DEV_WORK` expose the selected locations. `$TMPDIR` is routed to session scratch in agent shells only; a terminal shell keeps the macOS default. Sourcing `env.zsh` creates each routed folder under the root it exports, so a fresh shell on either drive gets usable folders; `DEV_ENV_INSPECT_ONLY=1` creates nothing.

`cleanup` looks in these places:

- Worktrees in `$CLEAN_DEV_WORK/worktrees/<repo>/<task>`. Create one with `git worktree add "$CLEAN_DEV_WORK/worktrees/<repo>/<task>" -b <branch>`.
- Jobs in `$CLEAN_DEV_WORK/jobs/<repo>/<task>`. Put the `.done` file in the task folder; in the `<repo>` folder it offers that folder as a whole, and only when every job in it is finished.
- Primary checkouts in the `source` folder of `~/dev` and in the folders listed in `DEV_REPO_DIRS`. They decide which worktrees and jobs may be offered and are never offered themselves.

It previews clean, merged Git worktrees with a primary checkout in those repository folders. A branch that was merged by squash or rebase does not count as merged, because its own commits are not in the default branch. Locked worktrees and worktrees with submodules are left out, because Git does not move them. What cleanup leaves out gets a line with the reason, except a job without `.done`, which is not finished. It also previews completed job folders that carry `.done` and have unambiguous ownership. `--project DIR` limits the preview to that project's worktrees and jobs and adds build or dependency folders it validly declares. A declared folder is offered only when it resolves into a configured cache root, for example through a symbolic link; a plain `node_modules` or `target` inside the repository is not. If the primary checkout is outside the repository folders, pass the primary checkout as `DIR`. An invalid or opted-out project supplies no move authority, and another project's claim can block a move. Unclaimed cache and scratch folders are ineligible even after long periods of inactivity. The preview honours layout keep folders, `.clean-development-keep`, the active shell's paths and the 24-hour minimum age. It ends with `list: <id>` when complete. Generate a new preview after upgrading.

`cleanup --apply <id> [--skip N,...] [--project DIR]` rescans and exits 3 without moving items if the list changed or the rescan is incomplete. The scope comes from the apply command, so give it the same `--project` as the preview. After a refusal, run a new preview. The cleanup scan has a cooperative time budget (`CLEAN_DEV_CLEANUP_BUDGET_S`, default 300 seconds). Cleanup and full reports hold one machine-wide lock and exit 75 if it is busy or unavailable. `report --check` only checks routing and policy.

Items move into the Trash on their own volume. Apply shows each completed move's original path, destination and manifest, and gives the same paths in `--json` output. Move an ordinary folder back to its recorded original path. To restore a linked worktree, run `git -C "<Trash destination>" worktree move "<Trash destination>" "<original path>"`, then run `git -C "<original path>" status`. Make sure the original path is free before restoring. Space is recovered when the Trash is emptied.

### If the external drive is disconnected or new

1. Keep work-in-progress, build records and recovery instructions in the repository or a durable records folder before a planned disconnect.
2. Stop or checkpoint work that still needs the old storage path. A running process keeps the paths it inherited. Start a fresh shell and run `clean-development report --check` to check internal fallback before restarting work.
3. Wait for the drive before starting work that needs external-only VM disks, models or datasets. After reconnection, start a new shell and confirm external routing before resuming work there.

The shell never creates the external cache folder. On a new or erased drive that folder is missing, and everything goes to the internal root. Create the folder that `EXTERNAL_CACHE` names, or run the installer again with the drive connected, then open a new shell.

Never use cache or scratch as the sole copy of unfinished work, rollback data or evidence.

## Development

```sh
npm run check
CLEAN_DEV_TEST_DIR="$(mktemp -d /tmp/cdt.XXXXXX)" npm test
```

The tests use fabricated homes and volumes under a unique fixture directory; they do not configure a live host or edit user harness settings. See [CHANGELOG.md](../CHANGELOG.md) for version history and [CONTRIBUTING.md](../CONTRIBUTING.md) for the supported scope.

## Support scope

| Environment | Support |
|---|---|
| macOS, Claude Code | Routing, `report`, `cleanup`, SessionStart line |
| macOS, Codex | Routing, `report`, `cleanup`, SessionStart line |
| OpenCode | Environment routing only |
| Linux, Windows, other coding agents | Not supported as deployment targets by this version |

Linux CI runs source checks and isolated fixtures. It does not imply Linux runtime support.
