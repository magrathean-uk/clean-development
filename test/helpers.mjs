// Every fixture, including its simulated external volume, stays under explicit session scratch.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Fixtures get the same modes on every machine. With a mask of 002 the made-up folders would be open to the group, and the
// installer would rightly warn about that in a test that expects no such warning.
process.umask(0o022);

export const plugin = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const runtime = path.join(plugin, "runtime");
// Tests that need files of a containing private repository run only when CLEAN_DEV_TEST_PRIVATE_SOURCE=1 asks for them.
// Asked for and not there is an error, so that such a run cannot pass by skipping everything.
export const privateSourceEnabled = process.env.CLEAN_DEV_TEST_PRIVATE_SOURCE === "1";
export const needsPrivateSource = privateSourceEnabled ? false : "needs the private source; set CLEAN_DEV_TEST_PRIVATE_SOURCE=1";
let privateMap = null;
function privateTestMap() {
  if (!privateSourceEnabled) return null;
  if (privateMap) return privateMap;
  const root = path.dirname(plugin), marker = path.join(root, "machine", "env.private.zsh");
  if (!fs.lstatSync(marker).isFile()) throw new Error(`${marker} is not a regular file`);
  const mapFile = path.join(root, "machine", "clean-development", "private-test-sources.json");
  const map = JSON.parse(fs.readFileSync(mapFile, "utf8"));
  if (!map || typeof map !== "object" || Array.isArray(map)) throw new Error(`${mapFile} must hold an object`);
  return privateMap = map;
}
export function privateTestValue(name) {
  const value = privateTestMap()?.[name];
  return typeof value === "string" ? value : null;
}
export function privateTestSource(name) {
  const relative = privateTestValue(name);
  if (relative === null) return null;
  if (path.isAbsolute(relative) || relative.split(/[\\/]/).includes("..")) throw new Error(`private test source ${name} must be a path below the containing repository`);
  const file = path.join(path.dirname(plugin), relative);
  if (!fs.existsSync(file)) throw new Error(`private test source ${name} is missing: ${file}`);
  return file;
}
// A fixture on a real mounted volume would count as part of it, and a cleanup test would use that drive's Trash.
// Only the beginning of the real path counts: a fixture has a folder called Volumes of its own.
export function refuseMountedVolume(dir) {
  let existing = path.resolve(dir), rest = "";
  while (!fs.existsSync(existing)) { rest = path.join(path.basename(existing), rest); existing = path.dirname(existing); }
  const real = path.join(fs.realpathSync.native(existing), rest);
  if (real.startsWith("/Volumes/")) throw new Error(`CLEAN_DEV_TEST_DIR is on a mounted volume (${real}); use a folder on the internal disk, such as one from mktemp -d /tmp/cdt.XXXXXX`);
}
// parent: an extra folder name between CLEAN_DEV_TEST_DIR and the fixture (fixture paths must not affect results).
// cwd: the working folder of the commands below. It is a checkout of its own, because the lookup of a project would
// otherwise go on into a repository that holds CLEAN_DEV_TEST_DIR. Only a test of that lookup runs a command elsewhere.
// linkedHome: HOME is reached through a symbolic link above it; `realHome` is the same folder without the link.
export function sim({ mounted = true, parent = "", volume = "External", linkedHome = false } = {}) {
  if (!process.env.CLEAN_DEV_TEST_DIR || !path.isAbsolute(process.env.CLEAN_DEV_TEST_DIR)) throw new Error("CLEAN_DEV_TEST_DIR must be absolute scratch");
  const base = path.join(process.env.CLEAN_DEV_TEST_DIR, parent);
  refuseMountedVolume(base);
  fs.mkdirSync(base, { recursive: true });
  const root = fs.realpathSync(fs.mkdtempSync(path.join(base, "safety-")));
  const realHome = path.join(root, linkedHome ? "real-users" : "", "home");
  if (linkedHome) { fs.mkdirSync(realHome, { recursive: true }); fs.symlinkSync("real-users", path.join(root, "users")); }
  const home = linkedHome ? path.join(root, "users", "home") : realHome;
  const vol = path.join(root, "Volumes", volume), cwd = path.join(root, "checkout");
  fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
  fs.mkdirSync(path.join(home, "dev", "machine", "state", "clean-development"), { recursive: true });
  if (mounted) fs.mkdirSync(path.join(vol, "dev", "cache"), { recursive: true });
  const config = path.join(home, "dev", "machine", "storage.conf");
  fs.writeFileSync(config, fs.readFileSync(path.join(plugin, "machine", "storage.conf"), "utf8")
    .replace(/^EXTERNAL_VOLUME=.*$/m, `EXTERNAL_VOLUME=${volume}`)
    .replace(/^EXTERNAL_ROOT=.*$/m, `EXTERNAL_ROOT=${vol}/dev`)
    .replace(/^LAB_ROOT=.*$/m, `LAB_ROOT=${vol}/dev/lab`)
    .replace(/^MODELS_ROOT=.*$/m, `MODELS_ROOT=${vol}/models`));
  const env = { HOME: home, PATH: "/usr/bin:/bin", CLEAN_DEV_BACKGROUND: "1", DEV_STORAGE_VOLUME_TEST: mounted ? "mounted" : "absent",
    // A loaded machine may need longer to start the hook's second process than a user would want to wait.
    CLEAN_DEV_HOOK_WAIT_MS: "10000" };
  if (process.platform === "linux") env.CLEAN_DEV_LOCKF = path.join(plugin, "test", "support", "linux-lockf");
  return { root, cwd, home, realHome, vol, config, env,
    ext: path.join(vol, "dev", "cache"), int: path.join(home, "dev", "machine", "cache") };
}
export function hook(s, event, harness, input = {}) {
  return spawnSync(process.execPath, [path.join(runtime, "bin", "cd-hook.mjs"), event, harness], {
    input: JSON.stringify(input), cwd: s.cwd, env: s.env, encoding: "utf8", timeout: 15000 });
}
export function cli(s, args) {
  return spawnSync(process.execPath, [path.join(runtime, "bin", "clean-development.mjs"), ...args], {
    cwd: s.cwd, env: s.env, encoding: "utf8", timeout: 15000 });
}
// For every fixture call of git: a commit may start housekeeping that goes on in the background and changes .git while a
// test compares it.
export const NO_MAINTENANCE = ["-c", "maintenance.auto=false"];
export function mk(p, text = "sentinel") { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; }

// Include metadata as well as bytes: rewriting identical content is still a side effect.
export function snapshot(root) {
  const rows = [];
  function visit(item) {
    // A cleanup or report run takes the scan lock in the state folder. That file, and so the folder's own times, may
    // change; everything else in the folder is compared.
    if (item.endsWith(path.join("state", "clean-development", "scan.lock"))) return;
    const st = fs.lstatSync(item), state = item.endsWith(path.join("state", "clean-development"));
    rows.push([path.relative(root, item), st.mode, st.ino, state ? null : st.mtimeMs, state ? null : st.ctimeMs,
      st.isSymbolicLink() ? fs.readlinkSync(item) : st.isFile() ? fs.readFileSync(item).toString("base64") : null]);
    if (st.isDirectory()) for (const name of fs.readdirSync(item).sort()) visit(path.join(item, name));
  }
  visit(root); return rows;
}

// A fixture with a layout in storage.conf (both roots, ignore lists, repository and size folders, rules).
export function layoutSim({ mounted = true, extra = "", parent = "" } = {}) {
  const s = sim({ mounted, parent });
  fs.appendFileSync(s.config, [
    `DEV_EXTERNAL=${s.vol}/dev`,
    'DEV_LAYOUT="source keep DEV_SOURCE Code we write, one repository per folder"',
    'DEV_LAYOUT="records keep DEV_RECORDS Paperwork per project"',
    'DEV_LAYOUT="work scratch Scratch while the drive is away"',
    'DEV_LAYOUT="machine rebuild Tool plumbing | caches"',
    'DEV_EXTERNAL_LAYOUT="records keep Bulk evidence"',
    'DEV_EXTERNAL_LAYOUT="work scratch DEV_SCRATCHPAD Worktrees and jobs"',
    'DEV_EXTERNAL_LAYOUT="cache scratch Dependency caches"',
    'DEV_EXTERNAL_LAYOUT="lab keep Lab data"',
    'DEV_IGNORE="private*"',
    'DEV_EXTERNAL_IGNORE="private*"',
    'DEV_REPO_DIRS="source"',
    'DEV_SIZE_DIRS="records/*"',
    'DEV_RULE="Code we write goes in source/."',
    'DEV_RULE="Nothing else belongs at a root."',
    extra, ""].join("\n"));
  for (const d of ["source/app", "source/proj", "source/old", "records/app", "work"]) fs.mkdirSync(path.join(s.home, "dev", d), { recursive: true });
  if (mounted) for (const d of ["records", "work", "lab"]) fs.mkdirSync(path.join(s.vol, "dev", d), { recursive: true });
  return s;
}
