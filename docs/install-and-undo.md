# Install and undo Clean Development

This walkthrough starts in the checkout from the [README](../README.md#getting-started), after you have edited `machine/storage.conf`. If the workstation already uses Clean Development, the same rollback record restores its previous activation.

```sh
./install.sh --dry-run --config
./install.sh --config
"$HOME/dev/machine/bin/clean-development" version
```

Check that the dry run says `preview`, the installation says `committed` and the version equals the content of `runtime/VERSION`. Read the `notes` in the output. It also names the rollback record under `~/dev/machine/runtime/clean-development/rollback/`. Codex may hold back the new hook until you open `/hooks` in Codex and approve it.

Add the shell-source line from the [install guide](usage.md#install) to your startup file and keep track of where you added it. Then open a new shell and check its routing:

```sh
clean-development report --check
```

To undo the install, run the command in that record. It points to the installed installer and works after the source checkout has moved. Check for `rolled-back`. On a first install the command and the hook script are removed and the earlier hook settings are restored; a settings file that you edited since loses only the hook entry. After an upgrade the CLI should show the previous version. Remove the lines you added to your startup files if you are undoing a first install, then start a new shell. The [usage guide](usage.md#deactivate-an-installation) covers files in conflict and several installs.

We rehearsed this in fabricated Mac homes in both routing modes. The earlier hooks and shell behaviour were restored, and the cache data and immutable release directories stayed available.
