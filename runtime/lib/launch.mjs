// The two small shell files that the installer writes outside the release: the command and the hook shim.
import path from "node:path";
import { machineDir, RELEASE_DIR, runtimeRoot, VERSION } from "./conf.mjs";

const shq = (s) => `'${s.replaceAll("'", "'\\''")}'`;
// The same line as in install.sh and in the release's launcher, which run without this module. It reads the version in the
// shell, because a second Node start would slow every command and every session start.
const NODE_OK = `node_ok() { [ -x "$1" ] && "$1" --version 2>/dev/null | { IFS=v. read -r _ major minor _ && { [ "$major" -gt 20 ] || { [ "$major" -eq 20 ] && [ "$minor" -ge 12 ]; }; }; } 2>/dev/null; }`;

export function hookShimText(env = process.env, version = VERSION) {
  if (!RELEASE_DIR.test(version)) throw new Error("invalid release version");
  return `#!/bin/sh\n# clean-development hook shim: lifecycle hooks must never fail the host when Node is unavailable.\n`
    + `case "\${1:-}" in stop|session-end) exit 0 ;; esac\n`
    + `rt=${shq(path.join(runtimeRoot(env), version))}\n[ -x "$rt/bin/cd-hook" ] || exit 0\n`
    + `cli=${shq(path.join(machineDir(env), "bin", "clean-development"))}\n[ -x "$cli" ] || exit 0\n"$cli" hook "$@" || :\nexit 0\n`;
}

// The installed command: the Node.js that ran the installer first, then the release's own launcher.
export function cliLauncherText(nodePath, release) {
  const node = shq(nodePath);
  const cli = shq(path.join(release, "bin", "clean-development.mjs")), fallback = shq(path.join(release, "bin", "clean-development"));
  return `#!/bin/sh\nnode=${node}\n${NODE_OK}\nif node_ok "$node"; then exec "$node" ${cli} "$@"; fi\nexec ${fallback} "$@"\n`;
}
