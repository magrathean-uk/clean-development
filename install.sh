#!/bin/sh
# Source-only entry. --dry-run never creates directories, probes storage or invokes integration helpers.
set -eu
# As root this would run a Node from the user's own folders and leave the user's settings files owned by root.
[ "$(id -u)" != 0 ] || { echo "install.sh: do not run this as root; run it again without sudo (nothing was changed)" >&2; exit 1; }
src=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
node_ok() { [ -x "$1" ] && "$1" --version 2>/dev/null | { IFS=v. read -r _ major minor _ && { [ "$major" -gt 20 ] || { [ "$major" -eq 20 ] && [ "$minor" -ge 12 ]; }; }; } 2>/dev/null; }
node=""
if [ -n "${CLEAN_DEV_NODE:-}" ]; then
  case "$CLEAN_DEV_NODE" in /*) ;; *) echo "install.sh: CLEAN_DEV_NODE must be an absolute path" >&2; exit 1 ;; esac
  [ -x "$CLEAN_DEV_NODE" ] || { echo "install.sh: CLEAN_DEV_NODE is not executable: $CLEAN_DEV_NODE" >&2; exit 1; }
  node_ok "$CLEAN_DEV_NODE" || { echo "install.sh: CLEAN_DEV_NODE must be Node.js 20.12 or later: $CLEAN_DEV_NODE" >&2; exit 1; }
  node=$CLEAN_DEV_NODE
else
  for n in "$HOME/dev/machine/toolchains/node/current/bin/node" "$HOME/.local/bin/node" /opt/homebrew/bin/node /usr/local/bin/node; do
    if node_ok "$n"; then node=$n; break; fi
  done
  path_node=$(command -v node 2>/dev/null || true)
  if [ -z "$node" ] && [ -n "$path_node" ]; then
    if node_ok "$path_node"; then
      # A version manager puts a shim on PATH that chooses a version by the current folder. The installed command must not
      # depend on that, so the program behind it is recorded. A path that is Node itself, or a link to it such as
      # Homebrew's, stays as it is: it survives an upgrade.
      node=$("$path_node" -p 'const real = require("fs").realpathSync, [, path] = process.argv; real(path) === real(process.execPath) ? path : process.execPath' "$path_node" 2>/dev/null) \
        && [ -x "$node" ] || node=$path_node
    else
      # What it says shows a version that a version manager has pinned for this folder.
      { echo "install.sh: cannot use $path_node from PATH; its answer to --version:"; "$path_node" --version 2>&1 | head -n 3; } >&2
    fi
  fi
  [ -n "$node" ] || { echo "install.sh: Node.js 20.12 or later not found; install a supported Node on PATH or set CLEAN_DEV_NODE to its absolute path" >&2; exit 1; }
fi
CLEAN_DEV_NODE="$node"
export CLEAN_DEV_NODE
exec "$node" "$src/installer.mjs" "$@"
