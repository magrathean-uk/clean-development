# Working on Clean Development

Clean Development gives macOS workstations storage routing, a read-only report and an approved cleanup. It is ESM JavaScript for Node.js 22.0 or later and has no npm dependencies. The packaged storage policy is an example to edit, not a universal configuration.

## Layout

- `machine/env.zsh` chooses the storage root and exports the cache, build and scratch variables; `machine/storage.conf` is the sample policy it reads. `install.sh --config` installs both to `~/dev/machine/`.
  - The root is external when the volume is mounted, passes its checks and its cache is writable, otherwise internal. The script creates the routed folders, a missing work folder and the empty probe file in the external cache; with `DEV_ENV_INSPECT_ONLY=1` and in a root shell it creates nothing.
  - Agent shells (`CLAUDE_CODE_SESSION_ID` or `CODEX_THREAD_ID` set) get `TMPDIR` in scratch; a terminal shell keeps the macOS `TMPDIR`.
  - Outside inspection mode it can source a user-managed `~/dev/machine/env.private.zsh`.
- `machine/colima` is an optional wrapper for configured hosts; the public package does not install it by itself.
- `runtime/bin/clean-development` finds Node.js and starts `clean-development.mjs`, which holds the command line, the scan lock and the relay to the background run:
  - `report [--json] [--check]`: free space, sizes and routing problems.
  - `cleanup [--json] [--project DIR]`: the preview. `cleanup --apply <id> [--skip N,...] [--project DIR]` moves the approved items to the volume Trash with a `MANIFEST.txt`.
  - `layout --check [--json]` and `layout --write-readmes`: the folder layout declared in `storage.conf`.
  - `lanes [--check] [--json] [--project DIR]`: the host kind and command line for each declared check. It executes nothing.
  - `init [--write] [DIR]`: previews or writes `.clean-development.json`.
  - `version` and `help`. An unknown command exits 2.
- `runtime/lib/` holds the modules:

  | Module | What it does |
  | --- | --- |
  | `conf.mjs` | Reads `storage.conf`; home, machine and state paths; the version |
  | `storage.mjs` | Selects the drive, the cache root and the work folders |
  | `authority.mjs` | Who owns a worktree, job or declared folder, and what may move. Questions to Git |
  | `cleanup.mjs` | Selection for the preview, protection, budgets, list ID and preview text |
  | `apply.mjs` | The moves to the Trash, the manifest and the result text |
  | `report.mjs` | Sizes, routing problems and warnings |
  | `layout.mjs` | Layout check, ignored names, keep markers and generated README files |
  | `lanes.mjs`, `project.mjs` | Command lines of the lanes; `.clean-development.json` v1 and v2 |
  | `hook.mjs` | The SessionStart line |
  | `launch.mjs` | Text of the installed command and of the hook shim |
  | `release.mjs` | Digest of a release folder |
  | `fsutil.mjs`, `format.mjs` | Shared file helpers with the one tree walk; sizes, names that are safe to print, and shell quoting |

- `runtime/bin/cd-hook` prints one SessionStart line and exits 0. A second process gathers the context, so that a drive that does not answer cannot hold up a session. The stop and session-end events exit 0 silently. It writes nothing.
- `installer.mjs` publishes versioned copies under `~/dev/machine/runtime/clean-development/<version>/` and journals activation and rollback. `install-lock.mjs` is its transaction lock; both ship in every release so that a rollback needs no checkout. `install.sh` finds a supported Node.js and starts the installer.
- `fragments/` holds the SessionStart entries for Claude Code and Codex and the helper `merge-hooks.py`. The installer runs that helper with `--print` to plan the hook. `scripts/` holds the release and document checks.
- `skills/clean-development/SKILL.md` is the text that agents follow on users' machines. `plugin.json`, `.claude-plugin/plugin.json` and `.codex-plugin/plugin.json` package it. Installing the plugin installs neither the runtime nor the hooks.
- `schemas/project-config.schema.json` defines schema v2 of `.clean-development.json`: `enabled`, `heavy`, `buildDirs`, `depDirs`, `notes` and `lanes`. The reader also accepts v1.
- `docs/` holds the usage guide, the install-and-undo walkthrough and the policy snippet; raise the number in the snippet's marker whenever its text changes. `CONTRACT.md` is the public interface.
- `test/` holds the suite; `sim()` in `test/helpers.mjs` builds the made-up homes and volumes, and a checkout of its own as the working folder.
  - `contract.test.mjs`: the contract and the document guard against the code. `release.test.mjs`: the release digest and the check against the tag.
  - `policy-cases.test.mjs`: one table of policies for both readers. `policy.test.mjs`: errors, warnings and drive selection. `env-modes.sh`: `env.zsh` in both modes.
  - `cleanup.test.mjs`, `cleanup-reasons.test.mjs`, `apply.test.mjs` and `scan-safety.test.mjs`: what is offered, the reasons, the moves, and locks, signals and budgets.
  - `cli.test.mjs`, `hook.test.mjs`, `report.test.mjs`, `lanes.test.mjs`, `layout.test.mjs`, `layout-safety.test.mjs`: the other commands. `runtime.test.mjs`: the plugin manifests carry no hooks and name the current version.
  - `launch.test.mjs`, `merge-hooks.test.mjs`, `deployment.test.mjs`, `installer-rollback.test.mjs`, `installer-lock.test.mjs` and `complete-body.test.mjs`: Node.js search, hook merge, install, rollback and locks.

## Commands

```sh
# Syntax, release metadata and documents
npm run check

# The whole suite
CLEAN_DEV_TEST_DIR="$(mktemp -d /tmp/cdt.XXXXXX)" npm test

# One file
CLEAN_DEV_TEST_DIR="$(mktemp -d /tmp/cdt.XXXXXX)" node --test test/<name>.test.mjs

# The environment script in both modes, in zsh and Bash
zsh test/env-modes.sh "$(mktemp -d /tmp/cdt.XXXXXX)/env"
```

Use `/tmp`, not `$TMPDIR`. In an agent shell `$TMPDIR` can be on the external drive; the fixture would then count as part of the real volume, and a cleanup test would write to that drive's Trash.

The checks and tests need zsh and `python3`; the Codex merge tests need Python 3.11 or later. Linux runs the installer's preview and restore tests, but skips every test that needs macOS file locks, so a green Linux run says nothing about a real install. Run the suite as an ordinary user: `env.zsh` creates nothing in a root shell, `test/env-modes.sh` refuses root, and some tests are skipped.

## What must stay true

Cleanup and report:

- Nothing in cleanup unlinks or deletes a user's file. It moves items to the Trash of their own volume, so that a mistake can be undone.
- A preview comes before every apply, and apply refuses when the list has changed, because the user approved that list and no other.
- `report` and the cleanup preview are read-only apart from the scan lock, so that anyone can run them safely.
- Unknown, invalid or overlapping ownership never authorises a move. When in doubt, leave the item out: a missed folder costs space, a wrong one costs work.

Environment and policy:

- `machine/env.zsh` uses only what zsh and Bash 3.2 share, is idempotent, prints nothing on stdout and never exits. Every shell loads it, so a fault there breaks every shell.
- `storage.conf` is parsed as data and never executed, because a settings file must not be able to run code.
- A policy rule lives in two readers, `runtime/lib/conf.mjs` and `machine/env.zsh`. Change both, and the table in `test/policy-cases.test.mjs`, or the shell and the command will disagree about where files are.
- Keep policy keys readable for older readers. They treat an unknown key as an invalid policy and fall back to internal routing.

Installation and tests:

- Hook commands name the version-less shim `~/dev/machine/runtime/clean-development/active/bin/cd-hook`, so that open sessions survive an upgrade.
- An unfinished install receipt blocks the next install until it is recovered, because a second install would hide the state to restore.
- Fixtures are made up: no real home, volume, account or host. Pass the simulated environment, `HOME` included, to every child process.

## The contract

`CONTRACT.md` is the public interface, and `test/contract.test.mjs` compares it with the code: commands, exit codes with their causes, JSON fields, variables, policy keys and install paths. The contract has a number of its own; its Compatibility section says when it rises. Change the code, the contract, `docs/usage.md` and the skill together, because users and agents act on all of them.

## Versions

An installed release is immutable, and the installer refuses changed bytes under a version that is already installed. Any change to `runtime/`, `installer.mjs` or `install-lock.mjs` after a tag therefore needs a new version, however small it is. `npm run check` compares these files with the tag of the current version, if that tag exists. Files that Git ignores count too, because the installer copies them.

The version is recorded in:

- `runtime/VERSION`, and `runtime/lib/conf.mjs` in the header line and in `VERSION`;
- `machine/env.zsh`, in the header line and in `CLEAN_DEV_VERSION`;
- `package.json` and the three plugin manifests;
- the heading of `skills/clean-development/SKILL.md`.

`npm run check` compares all of these. A new version gets an entry in `CHANGELOG.md`. `CONTRIBUTING.md` has the release steps.

## What needs approval first

Ask a maintainer before:

- a release or a tag, because strangers install from them;
- removing or renaming anything in `CONTRACT.md`, because existing installations depend on it;
- a real install, a hook merge into real settings, or a test on a real volume, because they change a live machine. Source validation never does any of these three.

## Where decisions live

The public interface is in `CONTRACT.md`, changes are in `CHANGELOG.md`, and open work is in GitHub issues.

## What done means

- `npm run check` passes.
- The tests for the changed part pass on macOS.
- The contract, the usage guide and the skill agree with the code.
- The pull request says what was not verified on a real machine.
