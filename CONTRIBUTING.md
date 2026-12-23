# Contributing

Thanks for helping improve Clean Development. Please keep changes within the supported product scope and use isolated fixtures for tests.

## Supported scope

This version targets macOS with Claude Code or Codex. OpenCode has environment routing only. Linux CI covers source checks and fixtures; it is not a supported runtime target. The `machine/storage.conf` file is an editable example and must not be treated as a universal policy.

## Before opening a pull request

- Keep cache, scratch and build paths governed by machine configuration.
- Keep `report` and `cleanup` read-only; only `cleanup --apply` moves anything, and only to the Trash. Nothing may unlink or delete.
- Do not test against a live user home, real removable volume or authenticated coding-agent account. Use the fabricated homes and volumes in the test suite.
- Any change to `runtime/`, `installer.mjs` or `install-lock.mjs` after a release tag needs a new version, because the installer refuses other bytes under a version that is already installed. `npm run check` compares them with the tag and names every place that holds the version.
- The minimum Node.js version is `engines` in `package.json`. `install.sh`, `installer.mjs`, `runtime/bin/clean-development` and `runtime/lib/launch.mjs` state it too; change all five together.
- `CONTRACT.md` is the public interface and a test compares it with the code, so a change to one needs the other. Removing or renaming an item, or changing the meaning of an exit code, raises the contract number and stands under a heading "Breaking" in the changelog.
- Sign off every commit (`git commit -s`); see the [legal notice](https://github.com/magrathean-uk/.github/blob/main/LEGAL.md).
- `npm run check` needs zsh and `python3`; the Codex hook merge tests need Python 3.11 or later.

Run the source checks and isolated suite with a fresh test directory:

```sh
npm run check
CLEAN_DEV_TEST_DIR="$(mktemp -d /tmp/cdt.XXXXXX)" npm test
```

Use `/tmp` and not `$TMPDIR`: in an agent shell `$TMPDIR` can be on the external drive, where the fixture would count as part of the real volume and a cleanup test would write to that drive's Trash.

Pull requests should describe the behaviour changed, the fixture or check that covers it, and any host-specific acceptance that remains unverified. A passing fixture suite does not establish live host behaviour.

## Releasing

A maintainer releases, in this order:

1. Choose the version `YYYY.M.N` and write it in the places that `AGENTS.md` lists. Add the entry to `CHANGELOG.md`: first what users must know before they upgrade, with "Breaking" where the contract number rises.
2. Run `npm run check` and the whole suite on macOS, and merge the pull request when every check is green.
3. Tag the merge commit on `main` with the version.
4. Publish the GitHub release for that tag from the changelog entry. If tags since the last published release have none, its text covers their changes as well.
