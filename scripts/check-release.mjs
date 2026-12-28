// Read-only release consistency check; also works in the standalone clean-development subtree.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { VERSION } from "../runtime/lib/conf.mjs";
import { IGNORED_RELEASE_NAME } from "../runtime/lib/release.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url))), errors = [];
const text = (p) => fs.readFileSync(path.join(root, p), "utf8");
for (const p of ["package.json", "plugin.json", ".claude-plugin/plugin.json", ".codex-plugin/plugin.json"]) {
  if (JSON.parse(text(p)).version !== VERSION) errors.push(`${p}: version differs`);
}
if (text("runtime/VERSION").trim() !== VERSION) errors.push("runtime/VERSION differs");
if (!text("machine/env.zsh").includes(`export CLEAN_DEV_VERSION=${VERSION}\n`)) errors.push("env.zsh version differs");
if (!text("machine/env.zsh").startsWith(`# Clean Development ${VERSION} `)) errors.push("env.zsh header version differs");
if (!text("runtime/lib/conf.mjs").startsWith(`// clean-development ${VERSION}: `)) errors.push("runtime/lib/conf.mjs header version differs");
if (!text("skills/clean-development/SKILL.md").split("\n").includes(`# Clean Development ${VERSION}`)) errors.push("skills/clean-development/SKILL.md: heading version differs");
for (const harness of ["claude", "codex"]) {
  const doc = JSON.parse(text(`fragments/${harness}-hooks.json`));
  for (const [event, groups] of Object.entries(doc.hooks)) for (const group of groups) for (const hook of group.hooks) {
    if (hook.command !== `\"$HOME/dev/machine/runtime/clean-development/active/bin/cd-hook\" ${event === "SessionStart" ? "session-start" : event === "SessionEnd" ? "session-end" : "stop"} ${harness}`) errors.push(`${harness} fragment must use the portable version-less active/bin/cd-hook command`);
    if (event === "Stop" && hook.async === true) errors.push(`${harness} Stop must be synchronous`);
  }
}
// These files check the version of Node before anything else can run, so each of them has to state the minimum itself.
const minimum = JSON.parse(text("package.json")).engines.node.replace(/^>=\s*/, "");
const STATED = [/Node(?:\.js)? (?:>= ?)?(\d+)()\.(\d+)/g, /-gt (\d+) .*?-eq (\d+) .*?-ge (\d+)/g, /major < (\d+) .*?major === (\d+) .*?minor < (\d+)/g];
for (const p of ["install.sh", "runtime/bin/clean-development", "runtime/lib/launch.mjs", "installer.mjs"]) {
  const stated = STATED.flatMap((form) => [...text(p).matchAll(form)]);
  if (!stated.length) errors.push(`${p}: no check for the minimum Node.js version found`);
  for (const [found, major, same, minor] of stated)
    if (`${major}.${minor}` !== minimum || (same && same !== major)) errors.push(`${p}: package.json asks for Node.js ${minimum}, this file says: ${found}`);
}
// The installer refuses other bytes under a version that is installed already, so once a version has its tag these files
// must stay as they are there. Without Git or the tag there is nothing to compare, and a repository that only contains this
// package has tags of its own.
const RELEASED = ["runtime", "installer.mjs", "install-lock.mjs"];
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
const git = (...args) => spawnSync("git", ["--no-optional-locks", "-C", root, ...args], { env: gitEnv, encoding: "utf8" });
const prefix = git("rev-parse", "--show-prefix");
if (prefix.status === 0 && !prefix.stdout.trim()) for (const tag of [VERSION, `v${VERSION}`]) {
  if (git("rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`).status !== 0) continue;
  // Git leaves out what .gitignore names, but the installer copies the folder with everything in it except .DS_Store.
  const others = (...flags) => git("ls-files", "-z", "--others", ...flags, "--exclude-standard", "--", ...RELEASED);
  const changed = git("diff", "--name-only", "-z", `refs/tags/${tag}`, "--", ...RELEASED), added = others(), hidden = others("--ignored");
  const failed = [changed, added, hidden].find((r) => r.status !== 0);
  if (failed) errors.push(`cannot compare with the tag ${tag}: ${failed.stderr.trim()}`);
  const names = (...results) => [...new Set(results.flatMap((r) => r.stdout.split("\0")).filter((file) => file && !file.split("/").includes(IGNORED_RELEASE_NAME)))];
  const files = names(changed, added), ignored = names(hidden);
  if (files.length) errors.push(`changed since the tag ${tag}, so this needs a new version: ${files.join(", ")}`);
  if (ignored.length) errors.push(`not in the tag ${tag} and ignored by Git, but the installer would copy it, so remove it: ${ignored.join(", ")}`);
}
if (errors.length) { console.error(errors.join("\n")); process.exitCode = 1; }
else console.log(`release ${VERSION}: runtime, environment, manifests, skill, hook fragments and minimum Node.js version agree`);
