// Fixtures shared by the clean-up tests: a home with a work folder, project claims and aged runs.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { NO_MAINTENANCE, mk, sim } from "../helpers.mjs";

export const DAY = 86400000;
export const future = () => Date.now() + 40 * DAY;
export function setup(mounted = true) {
  const s = sim({ mounted });
  // The work root comes from policy: DEV_EXTERNAL names a folder that does not exist, so it is ~/dev/work in both modes.
  fs.appendFileSync(s.config, `DEV_EXTERNAL=${s.vol}/no-dev-root\n`);
  s.work = path.join(s.home, "dev", "work");
  fs.mkdirSync(s.work, { recursive: true });
  // Only the jobs of a known repository are ever offered; most tests use jobs/project.
  for (const dir of [s.ext, s.int, path.join(s.home, "dev", "source", "project")]) fs.mkdirSync(dir, { recursive: true });
  return s;
}
export function folder(p) { mk(path.join(p, "nested", "file"), "12345"); return p; }
export function claim(s, name, config) {
  return declare(path.join(s.home, "dev", "source", name), config);
}
// A declaration holds only relative paths, so give it a link for each absolute target.
export function declare(project, config) {
  if (typeof config !== "string") {
    fs.mkdirSync(project, { recursive: true });
    let index = 0;
    config = { schemaVersion: 2, ...config };
    for (const key of ["buildDirs", "depDirs"]) {
      if (!config[key]) continue;
      config[key] = config[key].map((value) => {
        if (!path.isAbsolute(value)) return value;
        const link = `claim-${index++}`;
        fs.symlinkSync(value, path.join(project, link));
        return link;
      });
    }
  }
  mk(path.join(project, ".clean-development.json"), typeof config === "string" ? config : JSON.stringify(config));
  return project;
}
// A finished job for the repository `name`, which gets a folder in ~/dev/source.
export function doneJob(s, name, job = "done", work = s.work) {
  fs.mkdirSync(path.join(s.home, "dev", "source", name), { recursive: true });
  const p = folder(path.join(work, "jobs", name, job));
  mk(path.join(p, ".done"), "");
  return p;
}
export const paths = (result, kind) => result.items.filter((r) => !kind || r.kind === kind).map((r) => r.path);
export function snapshot(root) {
  const entries = [];
  function visit(p) {
    if (p.endsWith(path.join("state", "clean-development"))) return;
    const s = fs.lstatSync(p);
    entries.push([path.relative(root, p), s.mode, s.size, s.mtimeMs, s.ctimeMs,
      s.isSymbolicLink() ? fs.readlinkSync(p) : s.isFile() ? fs.readFileSync(p).toString("base64") : null]);
    if (s.isDirectory()) for (const name of fs.readdirSync(p).sort()) visit(path.join(p, name));
  }
  visit(root);
  return entries;
}

export function git(s, dir, ...args) {
  const run = spawnSync("git", ["-C", dir, ...NO_MAINTENANCE, "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", env: {
    ...s.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid"
  } });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
}

// A repository with one commit on main.
export function repository(s, dir = path.join(s.home, "dev", "source", "repo")) {
  fs.mkdirSync(dir, { recursive: true });
  git(s, dir, "init", "-q", "-b", "main");
  mk(path.join(dir, "tracked"), "original");
  git(s, dir, "add", "tracked");
  git(s, dir, "commit", "-qm", "fixture");
  return dir;
}

// Runs change once during an apply: directly after the first item (a job or a declared folder) has moved, and so before the
// checks of the next one.
export function afterFirstMove(t, change) {
  const { renameSync } = fs;
  let changed = false;
  t.mock.method(fs, "renameSync", (from, to) => { renameSync(from, to); if (!changed) { changed = true; change(); } });
}

// Age fixtures without changing the real filesystem clock or weakening production age checks.
export function futureCli(s) {
  const loader = mk(path.join(s.root, "clock.mjs"), `Date.now = () => ${future()};\n`);
  s.env.NODE_OPTIONS = `--import=${pathToFileURL(loader).href}`;
  return s;
}
