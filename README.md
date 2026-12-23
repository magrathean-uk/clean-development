<h1 align="center">Clean Development</h1>

<p align="center">Routes development caches and agent scratch files to configured storage, exports folders for build output, and moves finished worktrees and jobs to the Trash after you approve.</p>

<p align="center">
  <a href="https://github.com/magrathean-uk/clean-development/tree/main/docs">Documentation</a> ·
  <a href="https://github.com/magrathean-uk/clean-development/blob/main/CHANGELOG.md">Changelog</a>
</p>

- Built for macOS workstations that run Claude Code or Codex. OpenCode gets the environment routing only.
- Three parts: shell routing in `env.zsh`, the `report`, `cleanup`, `layout`, `lanes` and `init` commands, and a SessionStart hook that prints one context line.
- Nothing deletes files: `cleanup` moves approved items to the volume Trash, and nothing runs when a session ends.
- Node.js 20.12 or later, no npm dependencies. A coming release will need Node.js 22, because Node.js 20 gets no security fixes any more. GitHub is the source distribution; there is no npm package.

## Documentation

- [Usage](docs/usage.md): requirements, every command, install and rollback, storage and cleanup behaviour, and the support scope
- [Install and undo walkthrough](docs/install-and-undo.md)
- [Agent skill](docs/usage.md#the-skill-and-the-policy-text) and [policy snippet](docs/policy-snippet.md) for agent instructions
- [CONTRACT.md](CONTRACT.md): the command and installation contracts
- [CHANGELOG.md](CHANGELOG.md) and [CONTRIBUTING.md](CONTRIBUTING.md)

### Getting started

```sh
git clone https://github.com/magrathean-uk/clean-development.git
cd clean-development
```

Edit `machine/storage.conf` before you install. The sample looks for an external volume called `External`: set `EXTERNAL_VOLUME`, `EXTERNAL_ROOT`, `LAB_ROOT` and `MODELS_ROOT` to match your drive. When the drive is absent, caches, builds and agent scratch go to the internal root; `LAB_ROOT` and `MODELS_ROOT` stay as you set them. After the install, `~/dev/machine/storage.conf` is the file to edit.

Do not use `sudo`:

```sh
./install.sh --dry-run --config   # preview
./install.sh --config             # install the runtime and environment files
"$HOME/dev/machine/bin/clean-development" version
```

Caches that exist already are not moved, so the first builds and downloads start empty; see [before you install](docs/usage.md#before-you-install).

Add this line to the startup file your shell loads (`~/.zshenv` for zsh, `~/.bash_profile` or `~/.bashrc` for Bash):

```sh
[ -r "$HOME/dev/machine/env.zsh" ] && . "$HOME/dev/machine/env.zsh"
```

Open a new shell, which now finds the command without its full path, and check the routing:

```sh
clean-development report --check
```

The installer keeps a rollback record, so an install can be [undone](docs/install-and-undo.md).

## Features

- Routes download and compiler caches by `storage.conf`: to the external volume when it is mounted and its cache folder is writable, to the internal root otherwise. Build folders move only when you point `xcodebuild`, `swift build` or `cargo` at them; see [which tools move](docs/usage.md#which-tools-move).
- `clean-development report` prints free space, storage sizes, routing problems and warnings; `report --check` checks routing and policy without measuring.
- `clean-development cleanup` lists clean merged Git worktrees and finished jobs in the tool's work folders and, with `--project`, build or dependency folders that the project declares and that lie in a cache root. It moves nothing; `cleanup --apply <id>` moves the approved items to the Trash. Everything else in shared caches and session scratch is never offered.
- `clean-development layout --check` compares the development folders with the layout in `storage.conf`.
- `clean-development lanes` prints which host kind runs each of a project's declared checks, and `init` prints or creates the project file that declares them.
- Installs as an immutable versioned copy with rollback and recovery, and merges its SessionStart hook for the harnesses you have without touching unrelated entries.

## Security

Report vulnerabilities privately as described in the [account security policy](https://github.com/magrathean-uk/.github/blob/main/SECURITY.md), not in a public issue.

## Licence

MIT; see [LICENSE](LICENSE). Linux CI runs source checks and isolated fixtures only; Linux and Windows are not supported deployment targets.

## Credits

Written by MAGRATHEAN UK LTD and contributors.
