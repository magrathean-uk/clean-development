<!-- clean-development-policy:v7 (public source: magrathean-uk/clean-development/docs/policy-snippet.md) -->
## Storage reference

The installed `env.zsh` (default location: `~/dev/machine/env.zsh`) selects storage and routes Clean Development's cache variables while preserving host toolchain and application homes. `$CLEAN_DEV_MODE` identifies the shell's external or internal storage mode. In agent shells `$TMPDIR` identifies session scratch; `$CLEAN_DEV_BUILDS` identifies build output; cache paths are exposed through the tool-specific environment variables.

`.clean-development.json` uses schema v2 to describe project build and dependency directories, which `clean-development cleanup --project <dir>` can offer.

Scratch and build output is disposable, not the sole home of unfinished work, rollback data or evidence; promote important files into durable project storage. `clean-development report` shows free space and routing problems. Worktrees and jobs in `$CLEAN_DEV_WORK` can hold unsaved work: clear them only through `clean-development cleanup`, never by hand. It only lists candidates; run `cleanup --apply <id>` after the user's yes. Moved items sit in the Trash until the user empties it. Honour approved machine-policy overrides; do not reset them during installation.

SessionStart gives the current mode, root and available space, and names a problem with the policy, the layout or the lanes. Low space does not trigger a cleanup offer. A running process keeps its existing storage paths if a drive disappears. Start a fresh shell and run `clean-development report --check` before restarting work on the fallback.
