# Usage

Runtime requirements, install, rollback, storage and cleanup behaviour, and the command reference for Clean Development, moved from the README.

## Requirements

Clean Development routes development caches and agent scratch files to configured storage and exports folders for build output. Cleanup offers only merged worktrees, finished jobs and folders a project declares inside a cache root; it leaves other shared caches alone. It is designed for macOS workstations using Claude Code or Codex. OpenCode can use the environment routing.

It has three parts: `env.zsh` routing, three commands (`report`, `cleanup` and `layout`) and a SessionStart hook that prints one context line. Nothing runs at the end of a session and nothing deletes files: cleanup only moves approved items to the volume Trash.

The runtime has no npm dependencies and requires Node.js 20.12 or later. The installer accepts `CLEAN_DEV_NODE` as an absolute path to a supported Node.js executable; otherwise it checks common install locations and `PATH`. The Claude hook merge helper uses Python 3; the Codex merge needs Python 3.11 or later for `tomllib`. Clean Development does not publish an npm package; GitHub is the source distribution.

```sh
git clone https://github.com/magrathean-uk/clean-development.git
cd clean-development
```

See the [install-and-undo walkthrough](install-and-undo.md) for a short example with the published safety release, and [CONTRACT.md](../CONTRACT.md) for the 2.x command and installation contracts.

## What it does

- Chooses cache, build and scratch locations according to `machine/storage.conf`. The external volume is used when it is mounted and its cache directory is writable; otherwise the internal root is used. Caches move by themselves, but some build tools need a flag; see [Which tools move](#which-tools-move).
- `clean-development report` prints free space, storage sizes and routing problems. Size measurements share a 10-second time budget. If a measurement runs out of time, the report names its path and marks the size incomplete. Set `CLEAN_DEV_REPORT_BUDGET_S` to choose another budget. A blocked filesystem call can outlast it. `report --check` checks routing without measuring storage.
- `clean-development cleanup` lists clean merged worktrees, finished jobs and, with `--project DIR`, the build or dependency folders that project declares inside a cache root. Other shared caches are never offered. The list never changes anything. `cleanup --apply <id>` moves the approved items to the Trash.
- `clean-development layout --check` compares `~/dev` and the external dev root with the layout in `storage.conf`. It reports unknown entries, misplaced Git repositories, oversized records, idle work and README drift. `layout --write-readmes` refreshes managed READMEs and preserves existing edits. If a README needs to be replaced deliberately, first move it aside so you can recover it.
- `clean-development lanes` prints the project's declared work lanes (which host kind, `linux`, `windows` or `mac`, runs each check) with the command line for this machine; `lanes --check` exits 1 when a project declares none. Declare them in the optional `lanes` object of `.clean-development.json`: `"lanes": {"test": {"host": "linux", "cmd": "cargo test"}}`; a `mac` lane needs a `reason`. Runner prefixes belong to the machine, not the project: `~/.config/clean-development/runners.json` (or under `$XDG_CONFIG_HOME`) maps each host to prefixes, for example `{"linux": ["linux-run {project} -- bash -c {cmd}"], "windows": ["win-run {project} -- {cmd}"]}`. `{project}` becomes the directory name limited to `[A-Za-z0-9._-]`; `{cmd}` becomes the lane command as one quoted shell word, so the local shell never interprets it (a prefix without `{cmd}` gets it appended); later prefixes are fallbacks. Every printed line starts with `cd <project directory> &&`. A lane's `cmd` is code that runs on the host you choose. Nothing is executed; without a runners file the bare line is `cd <dir> && <cmd>`. An invalid `lanes` block does not affect cleanup declarations.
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

### Before you add the source line

- Existing downloads stay where they are. Nothing is moved, linked or deleted, and tools download again into the new folders. The largest are usually `~/.cache/huggingface/hub`, `~/.cache/torch` and `~/Library/Caches/ms-playwright`.
- To avoid a repeat download, source the file in one shell, copy the contents of the old folder into `$HF_HUB_CACHE`, `$TORCH_HOME` or `$PLAYWRIGHT_BROWSERS_PATH`, and check the tool finds them before you remove the old copy.
- The external and internal roots are separate. Something downloaded while the drive is connected is downloaded again if you need it while the drive is away.
- If you already set one of the routed variables, the first load replaces your value.
- If `HF_HOME` is not set, Hugging Face tools derive it from `XDG_CACHE_HOME`, so they look for a saved login in the new cache folder. To keep using the existing login, put `export HF_HOME="$HOME/.cache/huggingface"` before the source line.

## Install

```sh
./install.sh --dry-run --config
```

After reviewing the preview, install the runtime and environment files:

```sh
./install.sh --config
```

The installer places an immutable versioned copy under `~/dev/machine/runtime/clean-development/<version>` and switches `active`. It refreshes the managed hooks in `~/.claude/settings.json` and `~/.codex/hooks.json` to SessionStart only, preserving unrelated entries. Codex positional preferences that need remapping block installation. `--config` keeps an existing storage policy; `--replace-config` replaces it on purpose. Before switching, it writes one rollback record with the previous active target and the rollback command to `~/dev/machine/runtime/clean-development/rollback/` (`--record-dir DIR` chooses another directory), retaining older release directories. If an install fails part way, `install.sh --recover ID` restores its activation files and removes that installation's staging folder; when a user edit is the only conflict, inspect it first and add `--accept-current` to leave that content untouched. `install.sh --rollback ID` restores a committed installation's previous activation files and hooks, preserving conflicting user edits for review.

The environment file routes `XDG_CACHE_HOME` and the tool caches listed in [Which tools move](#which-tools-move). That includes model and browser downloads: `HF_HUB_CACHE`, `HF_ASSETS_CACHE`, `TORCH_HOME` and `PLAYWRIGHT_BROWSERS_PATH`. It leaves your locale, XDG config, data and state locations, installed toolchain homes, VM homes, Docker config and telemetry preferences unchanged, and does not move files under `MODELS_ROOT`. It does not set `HF_HOME`, which may hold credentials. `CARGO_HOME` and `RUSTUP_HOME` remain host-managed.

Read [Before you add the source line](#before-you-add-the-source-line) first. Then source `~/dev/machine/env.zsh` from the startup file your shell loads (`~/.zshenv` for zsh, `~/.bash_profile` or `~/.bashrc` for Bash):

```sh
[ -r "$HOME/dev/machine/env.zsh" ] && . "$HOME/dev/machine/env.zsh"
```

For additional profiles, use the standalone hook merger with the chosen settings file. These previews use the default files:

```sh
python3 fragments/merge-hooks.py fragments/claude-hooks.json "$HOME/.claude/settings.json" --dry-run
python3 fragments/merge-hooks.py fragments/codex-hooks.json "$HOME/.codex/hooks.json" --dry-run
```

Remove `--dry-run` to apply a reviewed merge. The helper preserves unrelated handlers, saves a recovery copy and removes stale managed Stop and SessionEnd handlers from earlier versions. The fragments carry the SessionStart entry only.

The environment loader can also source `~/dev/machine/env.private.zsh` after standard routing. Treat it as trusted shell code and keep it portable across zsh and Bash.

Plugin installation makes the guidance skill available; it does not install the runtime or hooks. Confirm the active version with:

```sh
clean-development version
```

### Deactivate an installation

1. Open the rollback record named in the installer output. The default directory is `~/dev/machine/runtime/clean-development/rollback/`.
2. Run the command in that record. It uses the installed copy of `installer.mjs`, so the checkout can be moved. Its JSON should say `rolled-back`. After an upgrade, `clean-development version` should report the previous release. For full deactivation, work through the committed rollback records from newest to oldest, ending with the record whose `From version` is `none`.
3. For full deactivation, remove the shell-source line you added and start a fresh shell. On first-install rollback the installer removes the CLI and stable shim it added, and restores the previous hook files and policy. The immutable release directories, receipts and cache data remain available.

If the receipt reports a conflict, inspect the named files first. The installed command supports `--recover <transaction-id> --accept-current` to finish recovery while keeping reviewed edits. Remove any managed hook entries left in a file you chose to preserve. If you installed the optional guidance plugin separately, manage that installation from the harness.

## Storage and cleanup

The active `storage.conf` sets the external volume, the internal fallback, the free-space threshold and the report-only folder allowlists. These values are examples, not universal defaults. Do not override routing variables in child processes. `$DEVCACHE`, `$TMPDIR`, `$CLEAN_DEV_BUILDS` and `$CLEAN_DEV_WORK` expose the selected locations. `$TMPDIR` is routed to session scratch in agent shells only; a terminal shell keeps the macOS default. Sourcing `env.zsh` creates each routed folder under the root it exports, so a fresh shell on either drive gets usable folders; `DEV_ENV_INSPECT_ONLY=1` creates nothing.

`cleanup` previews clean, merged Git worktrees with a primary checkout in the configured repository roots. It also previews completed job folders that carry `.done` and have unambiguous ownership. `--project DIR` limits the preview to that project's worktrees and jobs and adds build or dependency folders it validly declares under a configured cache root. If the primary checkout is outside the configured roots, pass the primary checkout as `DIR`. An invalid or opted-out project supplies no move authority, and another project's claim can block a move. Unclaimed cache and scratch folders are ineligible even after long periods of inactivity. The preview honours layout keep folders, `.clean-development-keep`, the active shell's paths and the 24-hour minimum age. It ends with `list: <id>` when complete. Generate a new preview after upgrading.

`cleanup --apply <id> [--skip N,...] [--project DIR]` rescans with the preview's scope and exits 3 without moving items if the list changed or the rescan is incomplete. The cleanup scan has a cooperative time budget (`CLEAN_DEV_CLEANUP_BUDGET_S`, default 300 seconds). Cleanup and full reports hold one machine-wide lock and exit 75 if it is busy or unavailable. `report --check` only checks routing and policy.

Items move into the Trash on their own volume. Apply shows each completed move's original path, destination and manifest, and gives the same paths in `--json` output. Move an ordinary folder back to its recorded original path. To restore a linked worktree, run `git -C "<Trash destination>" worktree move "<Trash destination>" "<original path>"`, then run `git -C "<original path>" status`. Make sure the original path is free before restoring. Space is recovered when the Trash is emptied.

### If the external drive is disconnected

1. Keep work-in-progress, build records and recovery instructions in the repository or a durable records folder before a planned disconnect.
2. Stop or checkpoint work that still needs the old storage path. A running process keeps the paths it inherited. Start a fresh shell and run `clean-development report --check` to check internal fallback before restarting work.
3. Wait for the drive before starting work that needs external-only VM disks, models or datasets. After reconnection, start a new shell and confirm external routing before resuming work there.

Never use cache or scratch as the sole copy of unfinished work, rollback data or evidence.

## Development

```sh
npm run check
CLEAN_DEV_TEST_DIR="$(mktemp -d "${TMPDIR:-/tmp}/cdt.XXXXXX")" npm test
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
