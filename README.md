<h1 align="center">Clean Development</h1>

<p align="center">Routes development caches, build output and scratch files to configured storage, and clears them safely.</p>

<p align="center">
  <a href="https://github.com/magrathean-uk/clean-development/tree/main/docs">Documentation</a> ·
  <a href="https://github.com/magrathean-uk/clean-development/blob/main/CHANGELOG.md">Changelog</a>
</p>

- Built for macOS workstations that run Claude Code or Codex. OpenCode gets the environment routing only.
- Three parts: shell routing in `env.zsh`, three commands (`report`, `cleanup`, `layout`) and a SessionStart hook that prints one context line.
- Nothing deletes files: `cleanup` moves approved items to the volume Trash, and nothing runs when a session ends.
- Node.js 20.12 or later, no npm dependencies. GitHub is the source distribution; there is no npm package.

## Documentation

- [Usage](docs/usage.md): requirements, every command, install and rollback, storage and cleanup behaviour, and the support scope
- [Install and undo walkthrough](docs/install-and-undo.md)
- [Policy snippet](docs/policy-snippet.md) for agent instructions
- [CONTRACT.md](CONTRACT.md): the command and installation contracts
- [CHANGELOG.md](CHANGELOG.md) and [CONTRIBUTING.md](CONTRIBUTING.md)

### Getting started

```sh
git clone https://github.com/magrathean-uk/clean-development.git
cd clean-development
./install.sh --dry-run --config   # preview
./install.sh --config             # install the runtime and environment files
"$HOME/dev/machine/bin/clean-development" version
```

The installer keeps a rollback record, so an install can be undone. Source `env.zsh` from your shell startup file as described in [usage](docs/usage.md), then open a new shell to run `clean-development` without the full path.

## Features

- Routes cache, build and scratch locations by `storage.conf`: the external volume when it is mounted and writable, the internal root otherwise.
- `clean-development report` prints free space, storage sizes and routing problems; `report --check` checks routing without measuring.
- `clean-development cleanup` lists what could be cleared and changes nothing; `cleanup --apply <id>` moves the approved items to the Trash.
- `clean-development layout --check` compares the development folders with the layout in `storage.conf`.
- `clean-development lanes` prints which host kind runs each of a project's declared checks.
- Installs as an immutable versioned copy with rollback and recovery, and merges its SessionStart hook without touching unrelated entries.

## Security

Report vulnerabilities privately as described in the [account security policy](https://github.com/magrathean-uk/.github/blob/main/SECURITY.md), not in a public issue.

## Licence

MIT; see [LICENSE](LICENSE). Linux CI runs source checks and isolated fixtures only; Linux and Windows are not supported deployment targets.

## Credits

Written by MAGRATHEAN UK LTD and contributors.
