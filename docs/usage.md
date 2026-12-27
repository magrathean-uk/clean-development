# Usage

How to install Clean Development, what each command does, and how to undo it. [CONTRACT.md](../CONTRACT.md) holds the exact command, JSON and installation interface.

## Requirements

Clean Development routes development caches and agent scratch files to configured storage, exports folders for build output, and moves finished worktrees and jobs to the Trash after you approve. It is made for macOS workstations with Claude Code or Codex. OpenCode can use the environment routing.

It has three parts: routing in `env.zsh`, the `report`, `cleanup`, `layout`, `lanes` and `init` commands, and a SessionStart hook that prints one context line. Nothing runs at the end of a session and nothing deletes files.

- **Node.js 22.0 or later.** There are no npm dependencies and there is no npm package.
- **Python 3**, to add the hook to a settings file. For Codex use Python 3.11 or later, which can read `~/.codex/config.toml`.
- **A `lockf` that accepts a file descriptor.** Cleanup and the full report take their lock with `/usr/bin/lockf`. The current macOS releases, on which the public checks run, have it. To test yours, run this harmless command on a temporary file; it prints `0`:

  ```sh
  /usr/bin/lockf -s -t 0 9 9>"$(mktemp)"; echo $?
  ```

- **Real folders and files.** `~/dev`, `~/dev/machine`, `~/.claude`, `~/.codex` and the settings files in the last two must not be symbolic links, where they exist. The installer refuses to write through a link.
- **Your own account.** Do not use `sudo`. The installer refuses to run as root.

```sh
git clone https://github.com/magrathean-uk/clean-development.git
cd clean-development
```

The [install-and-undo walkthrough](install-and-undo.md) is a short example that starts from this checkout.

## What it does

- `clean-development report` prints free space, the size of the caches, routing problems and warnings. `report --check` skips the sizes and exits 1 on a problem.
- `clean-development cleanup` lists finished worktrees and jobs and, with `--project DIR`, the build and dependency folders that the project declares. `cleanup --apply <id>` moves the approved items to the Trash. See [Cleanup](#cleanup).
- `clean-development layout --check` compares `~/dev` and the external development folder with the layout in `storage.conf`. `layout --write-readmes` writes a README.md there from it. See [Folder layout](#folder-layout).
- `clean-development lanes` prints on which kind of host each check of a project runs, and the command. See [Lanes](#lanes).
- `clean-development init` prints a project file, `.clean-development.json`, for the project you are in. `init --write` creates it. See [The project file](#the-project-file).
- The SessionStart hook prints one line: mode, cache root and free space, and what is wrong with the policy, the layout or the lanes.

Text output shows control characters in names as `\u000a` and so on. Scripts use `--json`.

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

Routing applies to shells that source `env.zsh` and to the programs they start. An application that you open from the Dock or the Finder does not get the variables, so an IDE opened that way keeps its usual build and cache folders.

## Before you install

- Edit `machine/storage.conf` in the checkout. The sample looks for a volume called `External`: set `EXTERNAL_VOLUME`, `EXTERNAL_ROOT`, `LAB_ROOT` and `MODELS_ROOT` to match your drive. When the drive is absent, caches, builds and agent scratch go to the internal root; `LAB_ROOT` and `MODELS_ROOT` stay as you set them. After the install, `~/dev/machine/storage.conf` is the file to edit.
- Use an encrypted APFS volume with ownership enabled as the external drive, because caches and the temporary files of agent shells live on it.
- Existing downloads stay where they are. Nothing is moved, linked or deleted, so the first builds and downloads start empty. The largest are usually `~/.cache/huggingface/hub`, `~/.cache/torch` and `~/Library/Caches/ms-playwright`. The table "Routing exports" in [CONTRACT.md](../CONTRACT.md#routing-exports) lists the new locations.
- To avoid a repeat download, source the file in one shell, copy the contents of the old folder into `$HF_HUB_CACHE`, `$TORCH_HOME` or `$PLAYWRIGHT_BROWSERS_PATH`, and check that the tool finds them before you remove the old copy.
- The external and internal roots are separate. Something downloaded while the drive is connected is downloaded again if you need it while the drive is away.
- Put a personal value for a routed variable after the source line in your startup file, or in `~/dev/machine/env.private.zsh`. The first load of `env.zsh` replaces a value set earlier. `report --check` reports a cache variable that points outside the selected root.
- If `HF_HOME` is not set, Hugging Face tools derive it from `XDG_CACHE_HOME`, so they look for a saved login in the new cache folder. To keep using the existing login, put `export HF_HOME="$HOME/.cache/huggingface"` before the source line.

## Install

Look at the preview first. It writes nothing:

```sh
./install.sh --dry-run --config
```

Then install the runtime and the environment files:

```sh
./install.sh --config
```

The result is JSON on stdout. `status` is `committed`, and `notes` holds what you should know; each note is also printed on stderr.

- Each release gets a folder of its own, `~/dev/machine/runtime/clean-development/<version>`, which is never changed afterwards. The older ones stay for a rollback.
- `--config` installs `env.zsh`, and `storage.conf` if you have none; one that you create while the installer runs is kept. It replaces the installed `env.zsh`; an edited one is kept as a copy that a note names. Put settings of your own into `~/dev/machine/env.private.zsh`. `--replace-config` also replaces `storage.conf`.
- Without `--config` an older `env.zsh` stays, and a note says so.
- Before anything is switched, the installer writes a rollback record to `~/dev/machine/runtime/clean-development/rollback/`, or to the folder after `--record-dir`.
- `CLEAN_DEV_NODE` chooses the Node.js by its absolute path. Otherwise the installer looks in the usual places and on `PATH`. The installed command records the Node.js of the install and uses that one first. It reads `CLEAN_DEV_NODE` only when the recorded one no longer works, so run the installer again to change it.

### Load it in your shell

Source `env.zsh` from the startup file your shell loads: `~/.zshenv` for zsh, `~/.bash_profile` or `~/.bashrc` for Bash.

```sh
[ -r "$HOME/dev/machine/env.zsh" ] && . "$HOME/dev/machine/env.zsh"
```

In a zsh login shell, macOS changes the order of `PATH` after `~/.zshenv`. Add this as the last line of `~/.zprofile` as well. It only puts the installed command first again and never replaces the line above:

```sh
[ -r "$HOME/dev/machine/env.zsh" ] && { DEV_ENV_PATH_ONLY=1; . "$HOME/dev/machine/env.zsh"; }
```

Open a new shell and check it:

```sh
clean-development version
clean-development report --check
```

`env.zsh` routes the caches listed in [Which tools move](#which-tools-move). It leaves your locale, XDG config, data and state folders, toolchain homes such as `CARGO_HOME` and `RUSTUP_HOME`, Ollama models, VM homes, Docker settings and telemetry preferences alone. It does not set `HF_HOME`, which may hold credentials.

`~/dev/machine/env.private.zsh` is loaded after the routing. It is trusted shell code, so keep it to what zsh and Bash share. An unset variable in it ends a script that loads it under `set -u`, and an `exit` ends every shell. Do not export a key of `storage.conf` from it, such as `EXTERNAL_VOLUME`: the loader removes the key again if its value is the one from the policy.

`DEVDRIVE`, `DEV_CACHE_VOLUME` and `DEVLIBRARY` are deprecated and will go in a later release. Use `DEV_EXTERNAL` and `DEVCACHE` in your scripts.

### The session hook

The installer adds one SessionStart entry to `~/.claude/settings.json` and to `~/.codex/hooks.json`, and leaves every other entry alone. It does so only for a harness whose settings folder exists. `--harness claude` or `--harness codex` chooses one, and creates the folder if it is missing.

- **Codex** runs a new or changed hook only after you have approved it. Open `/hooks` in Codex after the install and approve the entry. The installer does not approve hooks for you.
- An entry that already runs the current command keeps the matcher and timeout that you chose.
- If `CODEX_HOME` or `CLAUDE_CONFIG_DIR` names another folder, a note gives the complete command to merge the hook there.
- The Codex merge is refused when removing an old Stop or SessionEnd entry of this tool would part one of your hooks from its stored trust or preferences. Remove the old entries from `hooks.json` yourself, review the moved hooks in Codex, then try again.

For another settings file, run the merger yourself. These previews use the default files:

```sh
python3 -I -B fragments/merge-hooks.py fragments/claude-hooks.json "$HOME/.claude/settings.json" --dry-run
python3 -I -B fragments/merge-hooks.py fragments/codex-hooks.json "$HOME/.codex/hooks.json" --dry-run
```

Remove `--dry-run` to write. `--print` prints the merged file instead and writes nothing. The installer's rollback does not know such a merge. To undo it, open the folder that the merge printed, below `~/dev/machine/state/clean-development/hook-backups/`. `receipt.json` there names the `target`, and `cp <folder>/original <target>` puts the earlier file back. Without a file `original` the target did not exist before; move it to the Trash.

### The skill and the policy text

The skill `skills/clean-development` tells an agent where files belong and when to offer a cleanup. The installer does not install it. Copy it into the skills folder of your harness:

```sh
# Claude Code
mkdir -p ~/.claude/skills && cp -R skills/clean-development ~/.claude/skills/

# Codex
mkdir -p ~/.agents/skills && cp -R skills/clean-development ~/.agents/skills/
```

Older Codex versions read `$CODEX_HOME/skills`, by default `~/.codex/skills`. This is a copy, so copy it again after an upgrade. A link to the folder in your checkout also works and then follows the checkout. The skill installs neither the runtime nor the hook.

If you prefer a short text to a skill, paste the [policy snippet](policy-snippet.md) into your global agent instructions, and replace the block when the number in its marker is higher than in your copy. Delete the block when you deactivate the tool.

### Upgrade

1. Read the entries in the [changelog](../CHANGELOG.md) since your release, above all what stands under "Breaking" or "Behaviour changes".
2. Update the checkout, run the preview and install with `./install.sh --config`.
3. Copy the skill again and open a new shell. Approve the hook in Codex if a note asks for it.
4. Run `clean-development layout --write-readmes` if you use a layout and the check reports `readme-drift`. A README that nobody edited is refreshed.
5. Make a new cleanup preview. Do not use the ID of an older one.

If the installer says that the release is already installed with other contents, somebody changed the checkout or the installed folder. Move the folder that it names to the Trash and install again, or install a newer release. If you changed the package yourself, give it a new version.

A project file with `lanes` needs release 2.2.0 or later on every Mac that reads it. Older releases reject the whole file, and their cleanup then offers no declared folders. Remove `lanes` before you go back below 2.2.0.

#### Upgrading from 0.6

Release 0.7.0 stopped using the session records in `~/dev/machine/state/clean-development/` (`sessions/`, `owners/`, `events.jsonl` and `deletions.jsonl`) and the `trash` folder in each cache root. Nothing uses them now. Look into them, then move them to the Trash by hand.

### Deactivate an installation

1. Open the rollback record that the installer named. The default folder is `~/dev/machine/runtime/clean-development/rollback/`.
2. Run the command in that record. It uses the installer inside the installed release, so the checkout can be gone. Its JSON should say `rolled-back`. After an upgrade, the previous release is active again.
3. For full deactivation, work through the records of all committed installs from the newest to the oldest, ending with the one whose `From version` is `none`. A rollback below a later install is refused.
4. Remove the lines that you added to your startup files, the skill copy and the pasted policy text, and start a new shell.

Release folders, receipts and caches stay. What happens to a file that you edited after the install:

- In a hook settings file only the entry of this tool is removed. When you have changed that entry, its timeout for example, when it is there twice, or when the removal could change another value, or the position of a Codex hook while `config.toml` exists, the file is a conflict instead. Codex stores approvals by position.
- An edited `storage.conf` stays. The previous release may not know all its keys; a note then names them. Correct or remove those lines, because until then that release uses the internal disk only and cleans up nothing.
- Any other edited file is a conflict: it stays as it is, the status is `recovery-required` and the exit code 1. Look at the files that the message names. Then run the command it gives with `--accept-current` to keep them, or without it to try again.

If a settings file still calls the hook, the small hook script stays too, and a note names the file. Remove the entry by hand if you are deactivating the tool.

The rollback is refused when the folder of the previous release is missing. Put it back, or run the installer of that release.

### If an install stops half way

- A failed install puts your previous files back and says whether anything is left to do.
- After a crash or a power cut the next install is refused and names the command to run: `--recover ID`, with `--accept-current` if you want to keep files that you have edited since.
- If the installer cannot read a receipt, restore that file from a backup, or check the active files and then move the folder that it names to the Trash.
- If it cannot verify the owner of an old `install.lock`, make sure that no installer is running, move `~/dev/machine/state/clean-development/install.lock` to the Trash and run the command again.

`~/dev/machine/state/clean-development/installations/<id>/files/` holds a complete copy of every file that an install changed. That includes your Claude Code and Codex settings, which can contain keys. Nothing removes these copies. When you no longer need to roll back that install or an earlier one, or after you have removed a secret from your settings, move the folder to the Trash.

## Storage and cleanup

### The storage policy

`~/dev/machine/storage.conf` names your external drive, the caches on it, the internal folder that replaces them, and the places for lab data and models. The packaged file is an example. The shell and the `clean-development` command read it as data and never run it. If the file is missing or empty, the defaults apply and `clean-development report` says so. `cleanup --apply` then refuses, because nothing says which folders to keep.

An unknown key or a broken line switches the external drive and cleanup off until it is corrected, because a guess could send files to the wrong drive. `clean-development report --check` names the line or the key. A mistake in the folder layout stops only cleanup and the layout commands.

`BIG_DOWNLOAD_GB` is advice for coding agents: they should wait for the drive before a download or build above that size. Nothing enforces it.

Files from version 0.6 may hold limits such as `DEPS_CAP_GB` or `EXTERNAL_BUILD_DAYS`. They do not limit or prune anything, and the report says so. You can remove them. Keep them only if you may go back to a release that reads them.

#### Which drive is used

The external cache is used when the drive is mounted and its cache folder accepts writes, otherwise the internal one. Each shell decides when it starts and creates the cache folders it needs. To test the drive, it keeps an empty file `.clean-development-probe` in the cache folder. `DEV_ENV_INSPECT_ONLY=1` makes `env.zsh` create nothing.

A running shell keeps its paths. When the drive or the policy has changed since the shell started, `clean-development report` says so and asks for a new shell. It also names a cache folder that cannot be used and an `env.zsh` of another release.

`$DEVCACHE`, `$TMPDIR`, `$CLEAN_DEV_BUILDS` and `$CLEAN_DEV_WORK` name the selected places. Do not override routing variables in child processes. `$TMPDIR` is routed in agent shells only, and a nested shell sets it again: a script that wants another one sets it inside the shell that uses it.

#### Accept only your own drive

By default the drive is recognised by its name alone, so another drive called `External` with a cache folder would be used as well. To accept only yours, connect it and run these two commands:

```sh
uuidgen > "/Volumes/External/dev/cache/.clean-development-volume"
printf 'EXTERNAL_VOLUME_ID=%s\n' "$(cat /Volumes/External/dev/cache/.clean-development-volume)" >> ~/dev/machine/storage.conf
```

Use your own paths if `EXTERNAL_CACHE` differs. If the file is missing or holds another value, the internal folder is used and `clean-development report` gives the reason. If you empty the cache folder, write the file again with the value from `storage.conf`. Releases before 2026.12.2 do not know the key and treat the policy as invalid, so remove the line before you roll back to one.

#### Where worktrees and jobs go

`$CLEAN_DEV_WORK` is `work` below `DEV_EXTERNAL` when that key is set. Without it, it is the folder that contains `LAB_ROOT`, or `EXTERNAL_ROOT` if that folder is not usable. While the drive is away, or when none of these can be used, it is `~/dev/work`. Each folder must be real and writable; a symbolic link is not used.

You can set or change `DEV_EXTERNAL` later. New worktrees and jobs then go to the new place, and cleanup and the layout check still find those in the earlier ones. Do not move a worktree folder by hand, because Git records its path: use `git worktree move`.

### The project file

`.clean-development.json` at the top of a repository names its Git-ignored build and dependency folders and its [lanes](#lanes):

```json
{
  "schemaVersion": 2,
  "buildDirs": [".build"],
  "depDirs": ["node_modules"],
  "lanes": {"test": {"host": "linux", "cmd": "npm test"}}
}
```

`clean-development init` prints such a file with the folders it finds, and `init --write` creates it. It never replaces a file. For a project that has one, `init` prints its settings. To bring an old v1 file up to date, replace it with that output. `"enabled": false` keeps cleanup away from the whole project.

### Folder layout

`DEV_LAYOUT` and `DEV_EXTERNAL_LAYOUT` in `storage.conf` say what belongs at the top of `~/dev` and of the external development folder. The sample file has examples.

| Class | Meaning |
| --- | --- |
| keep | Durable work. Cleanup never offers anything in it. |
| managed | Live work or state, such as worktrees. Cleared only through `clean-development cleanup`, never by hand. |
| rebuild | Can be restored or cloned again. |
| scratch | Safe to wipe. |

`layout --check` reports unknown entries, Git repositories outside `DEV_REPO_DIRS`, folders over 500 MiB where `DEV_SIZE_DIRS` limits them, worktrees and jobs without a change for more than 14 days, and README files that differ from the layout. It exits 1 when it finds something. What it could not judge is a note, for example while the drive is away.

`layout --write-readmes` writes the README.md of each root. A folder that has another class on each drive gets a row for each. It leaves a README alone that you wrote or edited, that is a link or that it cannot read, and exits 1 to tell you. Move such a file aside first if you want it replaced. Exit 2 means that writing failed.

`DEV_IGNORE` and `DEV_EXTERNAL_IGNORE` hide names from the layout check and from cleanup. They take names, not paths, and both apply at every depth of both roots, in any letter case. Write `private`, not `records/private`.

`DEV_REPO_DIRS` does more than quieten the check: cleanup looks for your repositories, their opt-outs and their declared folders in these folders and in `~/dev/source`. List every folder of `~/dev` that holds repositories, and only folders that exist. While one is missing, cleanup offers nothing.

### Report

- Sizes are the space on the drive. All measurements share 10 seconds; a size that could not be finished reads `at least`. Set `CLEAN_DEV_REPORT_BUDGET_S` for more time. A drive that has stopped answering can take longer.
- `cache outside root` is a known cache folder that does not follow the routing.
- `old agent folders` counts scratch and build folders of agent sessions without a change for 14 days. Cleanup never offers them, because nothing proves that a session has ended. Remove them by hand when no session needs them.
- Warnings come first and never change the exit code. `report --check` exits 1 on a routing problem and on a mistake in the policy or the layout.

### Cleanup

`cleanup` lists what can go and changes nothing. It looks in these places:

- **Worktrees** in `$CLEAN_DEV_WORK/worktrees/<repo>/<task>`. Create one with `git worktree add "$CLEAN_DEV_WORK/worktrees/<repo>/<task>" -b <branch>`. A worktree is offered when it is clean and all its commits are in the default branch. A squash or rebase merge does not count. Locked worktrees and those with submodules stay, because Git does not move them.
- **Jobs** in `$CLEAN_DEV_WORK/jobs/<repo>/<task>`. Put an empty file `.done` in the task folder when the job is finished. `<repo>` must be the name of a repository in `~/dev/source` or in a folder of `DEV_REPO_DIRS`. A `.done` in the `<repo>` folder offers that folder as a whole, and only when every job in it is finished.
- **Declared folders**, only with `--project DIR`. A folder in `buildDirs` or `depDirs` is offered when it resolves into a cache root, for example through a symbolic link that Git does not track. A plain `node_modules` or `target` inside the repository is not offered.

Everything that changed within the last 24 hours is left out, and so is what the layout keeps, what holds a file `.clean-development-keep`, what this shell uses, what several projects share and what another project declares. Each folder that is left out gets a line with the reason; a job without `.done` gets none. A repository with `"enabled": false` or an invalid project file loses all its worktrees and jobs from the list.

The line of a worktree names files that Git ignores, such as `.env`. They go to the Trash with it, so look at them before you agree.

`--project DIR` limits the list to that project. Use it also for a repository outside the usual folders, with its primary checkout as `DIR`.

When you have looked at the list, run the command that it prints:

```sh
clean-development cleanup --apply <id> --project <dir>
```

Give it the same `--project` as the preview, and `--skip N,...` for the rows to leave out. Apply scans again and exits 3 without moving anything when the list has changed. Make a new preview then. Every item is checked once more directly before its move.

A scan has 300 seconds and each folder 60. When a scan runs out of time it prints what it measured, and nothing from it can be approved. Select one project, or raise `CLEAN_DEV_CLEANUP_BUDGET_S`. For one slow folder raise `CLEAN_DEV_CLEANUP_ITEM_BUDGET_S`, for one with more than 500,000 entries `CLEAN_DEV_CLEANUP_MAX_ENTRIES`.

Only one cleanup or full report runs at a time on a Mac. Another one exits 75 and names the process that is running. Exit 2 with `cannot take the scan lock` does not pass by waiting: look at the tool or path that it names. If you cancel a run while the drive does not answer, the command ends within a few seconds, but its working process stays until the drive answers. A script that captures the output with `$(...)` or a pipe waits for that process; one that writes the output to a file does not.

### Restore from the Trash

Items go to a new folder in the Trash of their own drive. Its file `MANIFEST.txt` holds the original path of each item and the commands to restore it, and its path is printed before the first move. If a run was stopped, a `move` line without a `moved` line tells you which item to look for in both places.

- A job: `mv "<Trash path>" "<original path>"`.
- A declared folder: normally an empty folder is in the old place, so that the project's link keeps working. Remove it with `rmdir "<original path>"`, then use `mv` as for a job. If nothing is there, use `mv` at once. If `rmdir` refuses, the project has used the folder again: move that one aside first, or `mv` would put the old folder inside it.
- A worktree: `git -C "<Trash path>" worktree move "<Trash path>" "<original path>"`, then `git -C "<original path>" status`. If a release before 2.0 moved it, Git may not know it any more; add it again with `git worktree add` for its branch.

Space returns when you empty the Trash.

If apply says `cannot use the Trash`, the build folder is not the cause:

| Message | What to do |
| --- | --- |
| `EPERM` or `EACCES` | Give your terminal application Full Disk Access in System Settings, Privacy & Security. |
| `ENOSPC` | Free some space on that drive. |
| `the folder belongs to another user`, `other users can write to the folder` | Correct the owner or the permissions of the Trash folder that it names. |

### Lanes

A lane names the kind of host that runs a check of the project: `linux`, `windows` or `mac`. A `mac` lane needs a `reason`. `clean-development lanes` prints the command line for this Mac and runs nothing. `lanes --check` exits 1 when a project has no lanes or a mistake in them.

Your runners belong to the machine and not to the project. They are in `~/.config/clean-development/runners.json`, or below `$XDG_CONFIG_HOME`:

```json
{"linux": ["linux-run {project} -- bash -c {cmd}"], "windows": ["windows-run {project} -- {cmd}"]}
```

- `{project}` becomes the name of the project folder and `{cmd}` the command as one quoted word. Later entries in a list are fallbacks.
- A prefix is plain words. Quotes, backslashes, `$` and backticks are refused, so write the full path instead of `$HOME`, and use a path without spaces.
- End the runner's own options with `--` where it supports that, so that the command cannot be read as an option.
- Without a runner for the host the line is `cd <dir> && eval '<cmd>'` and a note says so. That line runs on this Mac.
- When the runners file has no usable entry for a `linux` or `windows` lane although it should, no command line is printed. The last line says what is wrong with the file.

A lane's `cmd` is code from the checkout. Read it before you run the line.

### If the external drive is disconnected or new

1. Keep work-in-progress, build records and recovery instructions in the repository or a durable records folder before a planned disconnect.
2. Stop or checkpoint work that still needs the old storage path. A running process keeps the paths it inherited. Start a fresh shell and run `clean-development report --check` to check internal fallback before restarting work.
3. Wait for the drive before starting work that needs external-only VM disks, models or datasets. After reconnection, start a new shell and confirm external routing before resuming work there.

The shell never creates the external cache folder itself. On a new or erased drive that folder is missing, and everything goes to the internal root. Create the folder that `EXTERNAL_CACHE` names, or run the installer again with the drive connected, then open a new shell. With `EXTERNAL_VOLUME_ID` set, create the folder and its `.clean-development-volume` file yourself.

Never use cache or scratch as the sole copy of unfinished work, rollback data or evidence.

## Development

```sh
npm run check
CLEAN_DEV_TEST_DIR="$(mktemp -d /tmp/cdt.XXXXXX)" npm test
```

The tests use made-up homes and volumes in that folder; they do not configure a live host or edit your settings. See [CHANGELOG.md](../CHANGELOG.md) for the changes and [CONTRIBUTING.md](../CONTRIBUTING.md) for the supported scope.

## Support scope

| Environment | Support |
|---|---|
| macOS, Claude Code | Routing, all commands, SessionStart line |
| macOS, Codex | Routing, all commands, SessionStart line |
| OpenCode | Environment routing only |
| Applications opened from the Dock or the Finder | Not routed |
| Linux, Windows, other coding agents | Not supported as deployment targets |

Linux CI runs source checks and isolated fixtures. It does not imply Linux runtime support.
