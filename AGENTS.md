# Working on Clean Development

Clean Development gives macOS workstations storage routing, a read-only report and an approved cleanup. It is ESM JavaScript for Node.js 20.12 or later and has no npm dependencies. The packaged storage policy is an example to edit, not a universal configuration.

## Layout

- `machine/env.zsh` chooses the storage root and exports the cache, build and scratch variables; `machine/storage.conf` is the sample policy it reads. `install.sh --config` installs both to `~/dev/machine/`.
  - The root is external when the volume is mounted and its cache is writable, otherwise internal. The script creates the routed folders, or nothing with `DEV_ENV_INSPECT_ONLY=1`.
  - Agent shells (`CLAUDE_CODE_SESSION_ID` or `CODEX_THREAD_ID` set) get `TMPDIR` in scratch; a terminal shell keeps the macOS `TMPDIR`.
  - Outside inspection mode it can source a user-managed `~/dev/machine/env.private.zsh`.
- `machine/colima` is an optional wrapper for configured hosts; the public package does not install it by itself.
- `runtime/bin/clean-development` is the command and `runtime/lib/` holds its modules:
  - `report [--json] [--check]`: free space, sizes and routing problems.
  - `cleanup [--json] [--project DIR]`: the preview. `cleanup --apply <id> [--skip N,...] [--project DIR]` moves the approved items to the volume Trash with a `MANIFEST.txt`.
  - `layout --check [--json]` and `layout --write-readmes`: the folder layout declared in `storage.conf`.
  - `lanes [--check] [--json] [--project DIR]`: the host kind and command line for each declared check. It executes nothing.
  - `init [--write] [DIR]`: previews or writes `.clean-development.json`.
  - `version` and `help`. An unknown command exits 2.
- `runtime/bin/cd-hook` prints one SessionStart line and exits 0. The stop and session-end events exit 0 silently. It writes nothing.
- `installer.mjs` publishes versioned copies under `~/dev/machine/runtime/clean-development/<version>/` and journals activation and rollback. `install-lock.mjs` is its transaction lock; both ship in every release so that a rollback needs no checkout. `install.sh` finds a supported Node.js and starts the installer.
- `fragments/` holds the SessionStart entries for Claude Code and Codex and the helper `merge-hooks.py`. `scripts/` holds the release and document checks and the read-only hook planner.
- `skills/clean-development/SKILL.md` is the text that agents follow on users' machines. `plugin.json`, `.claude-plugin/plugin.json` and `.codex-plugin/plugin.json` package it. Installing the plugin installs neither the runtime nor the hooks.
- `schemas/project-config.schema.json` defines schema v2 of `.clean-development.json`: `enabled`, `heavy`, `buildDirs`, `depDirs`, `notes` and `lanes`. The reader also accepts v1.
- `docs/` holds the usage guide, the install-and-undo walkthrough and the policy snippet. `CONTRACT.md` is the public interface.
- `test/` holds the suite; `sim()` in `test/helpers.mjs` builds the made-up homes and volumes.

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

The checks and tests need zsh, and the Codex merge tests need Python 3.11 or later. Linux skips the tests that need macOS file locks, so a green Linux run says nothing about the installer.

## What must stay true

Cleanup and report:

- Nothing in cleanup unlinks or deletes a user's file. It moves items to the Trash of their own volume, so that a mistake can be undone.
- A preview comes before every apply, and apply refuses when the list has changed, because the user approved that list and no other.
- `report` and the cleanup preview are read-only apart from the scan lock, so that anyone can run them safely.
- Unknown, invalid or overlapping ownership never authorises a move. When in doubt, leave the item out: a missed folder costs space, a wrong one costs work.

Environment and policy:

- `machine/env.zsh` is POSIX, works in zsh and Bash 3.2, is idempotent, prints nothing on stdout and never exits. Every shell loads it, so a fault there breaks every shell.
- `storage.conf` is parsed as data and never executed, because a settings file must not be able to run code.
- A policy rule lives in two readers, `runtime/lib/conf.mjs` and `machine/env.zsh`. Change both, or the shell and the command will disagree about where files are.
- Keep policy keys readable for older readers. They treat an unknown key as an invalid policy and fall back to internal routing.

Installation and tests:

- Hook commands name the version-less shim `~/dev/machine/runtime/clean-development/active/bin/cd-hook`, so that open sessions survive an upgrade.
- An unfinished install receipt blocks the next install until it is recovered, because a second install would hide the state to restore.
- Fixtures are made up: no real home, volume, account or host. Pass the simulated environment, `HOME` included, to every child process.

## The contract

`CONTRACT.md` is the public interface, and `test/contract.test.mjs` compares it with the code: commands, exit codes, JSON fields, variables, policy keys and install paths. Change the code, the contract, `docs/usage.md` and the skill together, because users and agents act on all of them.

## Versions

An installed release is immutable, and the installer refuses changed bytes under a version that is already installed. A change to `runtime/`, `installer.mjs` or `install-lock.mjs` therefore needs a new version before anybody installs it.

The version is recorded in:

- `runtime/VERSION` and `runtime/lib/conf.mjs`;
- `machine/env.zsh`, in the header line and in `CLEAN_DEV_VERSION`;
- `package.json` and the three plugin manifests;
- the heading of `skills/clean-development/SKILL.md`.

`npm run check` compares most of these, but not the `env.zsh` header line. Look at that line and the skill heading yourself. A new version gets an entry in `CHANGELOG.md`.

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
