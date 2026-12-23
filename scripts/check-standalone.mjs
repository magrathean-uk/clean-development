#!/usr/bin/env node
// Guard: what this package ships must read correctly in the public repository on its own.
// Usage: node scripts/check-standalone.mjs [package-root] [--containing-repository [FILE...]]
// Checks every tracked text file line by line, except this script and test/, which hold the forms on purpose. Without Git
// it checks every file. With --containing-repository, for a repository that holds this package in a folder, it also looks
// for the name in that repository's marketplace manifest, and checks the named files there (default README.md) for the
// mirror claim.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url), args = process.argv.slice(2), flag = args.indexOf("--containing-repository");
const named = flag < 0 ? args : args.slice(0, flag), containing = flag >= 0;
if (named.length > 1 || args.some((arg, i) => arg.startsWith("--") && i !== flag)) {
  console.error("usage: check-standalone.mjs [package-root] [--containing-repository [FILE...]]");
  process.exit(2);
}
const pkg = resolve(named[0] ?? join(dirname(self), "..")), top = dirname(pkg);
const REQUIRED = ["README.md", "AGENTS.md", "CONTRIBUTING.md", "CONTRACT.md"];

const MIRROR = ["mirror-claim", /mirrored\s+(?:to|from|with)\b/i, "the public repository is not a mirror; changes reach it by pull request"];
// Each form: name, pattern, hint.
const FORMS = [
  // The folder itself is a rule of cleanup; a name below it is somebody's checkout.
  ["source-path", /~\/dev\/source\/[\w.-]/, "path of a personal checkout"],
  // A package-prefixed path: preceded by a backtick, space, bracket or pipe, not by a path character.
  ["package-prefix", /(?<![\w~./-])clean-development\/(?=[\w.<])/, "path with a clean-development/ prefix; paths are relative to the package root"],
  ["marketplace-manifest", /marketplace\.json/, "this package has no marketplace manifest"],
  // A backticked path starting with bin/: the package has runtime/bin/ and no bin/ directory.
  ["root-bin-path", /`bin\/[^`\s]*`/, "the package has runtime/bin/ and no bin/"],
  MIRROR,
  ["person", / by G\)|\bby G,/, "a person's initial; name the role"],
  ["private-tool", /hostman|win-run|monorepo installer/i, "a tool that readers cannot get; use a neutral example"]
];
// Lines that a form matches for a good reason: file, form, a text that the line holds.
const EXCEPTIONS = [
  // The key under which a containing repository lists the optional Colima script.
  ["installer.mjs", "package-prefix", '["clean-development/machine/colima", "colima"]']
];

if (containing) {
  const manifest = join(top, ".claude-plugin", "marketplace.json");
  const name = existsSync(manifest) ? JSON.parse(readFileSync(manifest, "utf8")).name : null;
  if (typeof name === "string" && name.trim()) FORMS.unshift(["private-marketplace",
    new RegExp(name.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "name of the containing repository or its marketplace"]);
}

function everyFile(dir) {
  return readdirSync(dir, { withFileTypes: true }).filter((entry) => ![".git", "node_modules"].includes(entry.name))
    .flatMap((entry) => entry.isDirectory() ? everyFile(join(dir, entry.name)) : entry.isFile() ? [join(dir, entry.name)] : []);
}
function packageFiles() {
  // Without the caller's GIT_ variables, which would name another repository.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  const git = spawnSync("git", ["-C", pkg, "ls-files", "-z"], { env, encoding: "utf8" });
  const tracked = git.status === 0 ? git.stdout.split("\0").filter(Boolean).map((file) => join(pkg, file)) : [];
  // Nothing tracked: the package is only unpacked, perhaps inside another repository.
  return tracked.length ? tracked.filter(existsSync) : everyFile(pkg);
}

const problems = REQUIRED.filter((file) => !existsSync(join(pkg, file))).map((file) => `${file}: missing`);
function scan(file, forms, base) {
  const text = readFileSync(file, "utf8"), shown = relative(base, file);
  if (text.includes("\0")) return false;
  text.split("\n").forEach((line, i) => {
    for (const [name, form, hint] of forms)
      if (form.test(line) && !EXCEPTIONS.some(([where, which, part]) => where === shown && which === name && line.includes(part)))
        problems.push(`${shown}:${i + 1}: ${name}: ${hint}`);
  });
  return true;
}
const count = packageFiles().filter((file) => {
  const path = relative(pkg, file);
  return path !== join("scripts", "check-standalone.mjs") && !path.startsWith(join("test", "/")) && scan(file, FORMS, pkg);
}).length;
if (containing) for (const file of args.length > flag + 1 ? args.slice(flag + 1) : ["README.md"]) {
  if (existsSync(join(top, file))) scan(join(top, file), [MIRROR], top); else problems.push(`${file}: missing in the containing repository`);
}

if (problems.length) {
  console.error(`check-standalone: ${problems.length} problem(s)\n${problems.join("\n")}`);
  process.exit(1);
}
console.log(`check-standalone: ok (${count} files)`);
