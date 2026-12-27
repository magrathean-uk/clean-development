import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { cli, mk, plugin, runtime, sim } from "./helpers.mjs";
import { CACHE_VARIABLES, DEFAULT_LOCATIONS, report, reportText } from "../runtime/lib/report.mjs";
import { walk } from "../runtime/lib/fsutil.mjs";
import { formatBytes, formatGiB } from "../runtime/lib/format.mjs";
import { VERSION } from "../runtime/lib/conf.mjs";

// Content and metadata snapshot, deliberately excluding atime (reads may update it).
export function snapshot(root) {
  const entries = [];
  function visit(p) {
    // report (not --check) takes the machine-wide lock for its run: the lock file, and so the state folder's own
    // size and times, are not report output.
    if (path.basename(p) === "scan.lock") return;
    const s = fs.lstatSync(p), state = p.endsWith(path.join("state", "clean-development"));
    entries.push([path.relative(root, p), s.mode, state ? null : s.size, state ? null : s.mtimeMs, state ? null : s.ctimeMs,
      s.isSymbolicLink() ? fs.readlinkSync(p) : s.isFile() ? fs.readFileSync(p).toString("base64") : null]);
    if (s.isDirectory()) for (const name of fs.readdirSync(p).sort()) visit(path.join(p, name));
  }
  visit(root);
  return entries;
}

function routed(s, mounted) {
  const root = mounted ? s.ext : s.int;
  fs.mkdirSync(root, { recursive: true });
  return { ...s.env, ...Object.fromEntries(CACHE_VARIABLES.map((name) => [name, path.join(root, "deps", name)])),
    DEVCACHE: root, CLEAN_DEVELOPMENT_ROOT: root, TMPDIR: "/var/folders/terminal/T/" };
}

// The same shell as an agent session: its key is the last 12 characters of the ID, as in env.zsh.
function agent(env, harness = "CODEX_THREAD_ID", id = "019a2b3c-4d5e-7f60-8a9b-c0d1e2f3a4b5") {
  const key = `${harness === "CODEX_THREAD_ID" ? "x" : "c"}-${id.slice(-12)}`, scratch = path.join(env.DEVCACHE, "scratch", key);
  return { ...env, [harness]: id, CLEAN_DEV_SCRATCH: scratch, CLEAN_DEV_BUILDS: path.join(env.DEVCACHE, "builds", key), TMPDIR: path.join(scratch, "tmp") };
}

function restartSidecar(file, reasons) {
  return JSON.stringify({ inventorySha256: createHash("sha256").update(fs.readFileSync(file)).digest("hex"), reasons });
}

test("report shows recorded restart reasons and behind homes without changing check status or writing", () => {
  const s = sim(); s.env = routed(s, true);
  assert.deepEqual(report(s.env).homes, []);
  assert.doesNotMatch(cli(s, ["report", "--check"]).stdout, /agent homes:|^restart /m);
  const file = mk(path.join(s.home, "dev/machine/state/clean-development/homes.txt"), [
    `home ${s.home}/.claude claude ${VERSION} 123456abcdef 234567abcdef`,
    `home ${s.home}/account with spaces codex 0.7.1 - -`,
    `home ${s.home}/numbered/1 claude ${VERSION} 123456abcdef 234567abcdef running-older`,
    `home ${s.home}/numbered/2 claude disabled - -`,
    `home ${s.home}/numbered/3 claude absent - -`
  ].join("\r\n") + "\r\n");
  const reasons = ["skill-text", "skill-text", "none", "none", "none"];
  mk(path.join(path.dirname(file), "homes-restarts.json"), restartSidecar(file, reasons));
  const before = snapshot(s.root);
  for (const check of [[], ["--check"]]) {
    const result = cli(s, ["report", "--json", ...check]);
    assert.equal(result.status, 0, result.stderr);
    const homes = JSON.parse(result.stdout).homes;
    assert.equal(homes.length, 5);
    assert.equal(homes[1].path, `${s.home}/account with spaces`);
    assert.equal(homes[2].runningOlder, true);
    assert.equal(homes[0].runningOlder, false);
    assert.deepEqual(homes.map((home) => home.restartReason), reasons);
    const text = cli(s, ["report", ...check]);
    assert.equal(text.status, 0, text.stderr);
    assert.ok(text.stdout.includes(`agent homes: 2/5 current (${VERSION})`));
    for (const row of ["account with spaces: 0.7.1", "numbered/1: "+VERSION+" running-older", "numbered/2: disabled", "numbered/3: absent"])
      assert.ok(text.stdout.includes(row), text.stdout);
    assert.deepEqual(text.stdout.split("\n").filter((line) => line.startsWith("restart ")), [
      `restart ${s.home}/.claude skill-text`,
      `restart ${s.home}/account with spaces skill-text`,
      `restart ${s.home}/numbered/1 none`,
      `restart ${s.home}/numbered/2 none`,
      `restart ${s.home}/numbered/3 none`
    ]);
  }
  assert.deepEqual(snapshot(s.root), before);
});

test("report uses unknown for unavailable restart metadata and reads it after repair", () => {
  const s = sim(); s.env = routed(s, true);
  const file = mk(path.join(s.home, "dev/machine/state/clean-development/homes.txt"),
    `home /fixture claude ${VERSION} - - running-older\n`);
  const sidecar = path.join(path.dirname(file), "homes-restarts.json");
  const stale = restartSidecar(file, ["skill-text"]);
  // Same home and row count, but a different inventory snapshot.
  fs.writeFileSync(file, `home /fixture claude ${VERSION} 123456abcdef - running-older\n`);
  const expectUnknown = (scenario, current = 1) => {
    const result = cli(s, ["report", "--check"]);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes(`agent homes: ${current}/1 current`));
    assert.match(result.stdout, /^restart \/fixture unknown$/m);
    assert.equal(report(s.env, { check: true }).homes[0].restartReason, "unknown");
    console.log(`negative restart sidecar (${scenario}): exit ${result.status}; restart /fixture unknown`);
  };
  expectUnknown("missing");
  fs.mkdirSync(sidecar);
  expectUnknown("directory");
  fs.rmdirSync(sidecar);
  for (const [scenario, contents] of [
    ["stale", stale], ["invalid JSON", "{"], ["short", restartSidecar(file, [])],
    ["invalid reason", restartSidecar(file, ["reboot"])]
  ]) {
    fs.writeFileSync(sidecar, contents);
    expectUnknown(scenario);
  }
  fs.writeFileSync(file, "home /fixture claude 1.0.0 - - running-older restart=skill-text\n");
  expectUnknown("1.0.0 inventory before refresh", 0);
  fs.writeFileSync(file, `home /fixture claude ${VERSION} 123456abcdef - running-older\n`);
  fs.writeFileSync(sidecar, restartSidecar(file, ["skill-text"]));
  const repaired = cli(s, ["report", "--check"]);
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.match(repaired.stdout, /^restart \/fixture skill-text$/m);
});

test("report keeps the valid inventory rows and names the lines it could not read", () => {
  const s = sim(); s.env = routed(s, true);
  const file = path.join(s.home, "dev/machine/state/clean-development/homes.txt");
  for (const line of ["home /fixture unknown 1.0.0 - -", "home /fixture claude 1.0.0 bad -",
    "home /fixture claude 1.0.0 - - unknown", "home /fixture claude 1.0.0 -",
    "home /fixture claude 1.0.0 - - restart=unknown", "home /fixture claude 1.0.0 - - restart=none restart=skill-text"]) {
    mk(file, `home /first claude ${VERSION} - -\n\n${line}\nhome /last codex 1.0.0 - -\n`);
    mk(path.join(path.dirname(file), "homes-restarts.json"), restartSidecar(file, ["none", "none", "skill-text"]));
    const run = cli(s, ["report", "--check", "--json"]);
    assert.equal(run.status, 0, run.stderr);
    const result = JSON.parse(run.stdout);
    assert.deepEqual(result.homes.map((h) => [h.path, h.restartReason]), [["/first", "none"], ["/last", "skill-text"]]);
    assert.deepEqual(result.warnings, [`${file} line 3: not a valid agent home row, left out`]);
  }
  // The rest of the check still counts.
  assert.equal(cli({ ...s, env: { ...s.env, GOCACHE: s.home } }, ["report", "--check"]).status, 1);
  fs.unlinkSync(file); fs.mkdirSync(file);
  const unreadable = cli(s, ["report", "--check"]);
  assert.equal(unreadable.status, 0, unreadable.stderr);
  assert.match(unreadable.stdout, /^warning: .*homes\.txt cannot be read \(EISDIR\)/m);
});

test("report inventories both mode roots, drives and escaped caches without writes", () => {
  for (const mounted of [true, false]) {
    const s = sim({ mounted });
    s.env = routed(s, mounted);
    mk(path.join(s.int, "deps", "internal"), "123");
    if (mounted) mk(path.join(s.ext, "builds", "external"), "12345");
    mk(path.join(s.home, ".npm", "cache"), "1234567");
    mk(path.join(s.home, "Library", "Caches", "pip", "cache"), "1234");
    mk(path.join(s.home, "Library", "Developer", "Xcode", "DerivedData", "cache"));
    const defaults = ["go/pkg/mod", "Library/pnpm/store", "Library/Caches/org.swift.swiftpm"].map((name) => path.join(s.home, name));
    for (const item of defaults) mk(path.join(item, "cache"), "12");
    if (mounted) mk(path.join(s.vol, ".cache", "escaped"), "123456789");
    const before = snapshot(s.root);
    const result = report(s.env);
    assert.equal(result.mode, mounted ? "external" : "internal");
    assert.equal(result.roots[0].bytes, 3);
    assert.equal(result.roots[1].bytes, mounted ? 5 : null);
    assert.equal(typeof result.drives[0].free, "number");
    assert.equal(typeof result.drives[1].free, mounted ? "number" : "object");
    assert.equal(result.routing.length, 0);
    assert.ok(result.caches.some((c) => c.path === path.join(s.home, ".npm") && c.bytes === 7));
    assert.ok(result.caches.some((c) => c.path.endsWith("Library/Caches/pip")));
    assert.ok(result.caches.some((c) => c.path.endsWith("Xcode/DerivedData")));
    for (const item of defaults) assert.ok(result.caches.some((c) => c.path === item && c.bytes === 2), item);
    if (mounted) assert.ok(result.caches.some((c) => c.path === path.join(s.vol, ".cache")));
    assert.match(reportText(result), /internal free: [\d,.]+ (?:B|KiB|MiB|GiB|TiB|PiB)/);
    assert.match(reportText(result), mounted ? /^external cache: [\d,.]+ [KM]?i?B \(/m : /^external free: not connected \(.*\)$/m);
    assert.match(reportText(result), mounted ? /^external free: [\d,.]+ /m : /^external cache: not connected \(.*\)$/m);
    assert.deepEqual(result.drives.map((d) => d.mounted), [true, mounted]);
    for (const args of [["report"], ["report", "--json"], ["report", "--check"]]) {
      const run = cli(s, args);
      assert.equal(run.status, 0, run.stderr);
    }
    assert.deepEqual(snapshot(s.root), before);
  }
});

test("report marks measurements incomplete when the time budget is zero", () => {
  const s = sim(), env = { ...s.env, DEVCACHE: s.ext, CLEAN_DEV_REPORT_BUDGET_S: "0" };
  mk(path.join(s.int, "large", "file"), "12345");
  for (let i = 0; i < 300; i++) mk(path.join(s.int, "large", `entry-${i}`), "x");
  mk(path.join(s.ext, "large", "file"), "67890");
  mk(path.join(s.home, ".npm", "file"), "cache data");
  const result = report(env);
  for (const item of [...result.roots, ...result.caches]) {
    assert.equal(item.bytes, null, item.path);
    assert.match(item.error, /incomplete.*time budget/i, item.path);
    assert.ok(reportText(result).includes(item.path));
    assert.ok(reportText(result).includes(item.error));
  }
  assert.ok(result.caches.some((item) => item.path === path.join(s.home, ".npm")));
  const json = cli({ ...s, env }, ["report", "--json"]);
  assert.equal(json.status, 0, json.stderr);
  const parsed = JSON.parse(json.stdout);
  assert.ok([...parsed.roots, ...parsed.caches].every((item) => item.bytes === null && /incomplete.*time budget/.test(item.error)));
  const text = cli({ ...s, env }, ["report"]);
  assert.equal(text.status, 0, text.stderr);
  assert.ok(text.stdout.includes(path.join(s.home, ".npm")));
  assert.match(text.stdout, /incomplete: report time budget reached/);
  const check = cli({ ...s, env }, ["report", "--check", "--json"]);
  assert.equal(check.status, 0, check.stderr);
  assert.deepEqual(JSON.parse(check.stdout).roots, []);
  assert.deepEqual(JSON.parse(check.stdout).caches, []);
});

test("one slow folder keeps its lower bound and leaves time for the others", (t) => {
  const s = sim({ mounted: false });
  mk(path.join(s.home, ".cache/a"), "12345");
  mk(path.join(s.home, ".cache/slow/file"), "1");
  mk(path.join(s.home, ".npm/file"), "1234567");
  mk(path.join(s.int, "deps/file"), "123");
  const openDir = fs.opendirSync, readDir = fs.readdirSync;
  // Give the files of .cache a fixed order, and make one of its folders slower than its share of the time.
  t.mock.method(fs, "opendirSync", (item, ...args) => {
    if (item === path.join(s.home, ".cache")) {
      const names = readDir(item).sort();
      return { readSync: () => (names.length ? { name: names.shift() } : null), closeSync() {} };
    }
    if (item === path.join(s.home, ".cache/slow")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700);
    return openDir(item, ...args);
  });
  const result = report({ ...s.env, CLEAN_DEV_REPORT_BUDGET_S: "3" });
  const [slow, npm] = result.caches;
  assert.deepEqual([slow.path, slow.bytes, slow.count, slow.error], [path.join(s.home, ".cache"), 5, 3, "incomplete: report time budget reached"]);
  assert.ok(slow.allocated > 0);
  assert.deepEqual([npm.bytes, npm.error], [7, undefined]);
  assert.deepEqual([result.roots[0].bytes, result.roots[0].error], [3, undefined]);
  const text = reportText(result);
  assert.match(text, /^cache outside root: at least [\d.]+ KiB \(incomplete: report time budget reached\) \(.*\.cache\)$/m);
  assert.match(text, /CLEAN_DEV_REPORT_BUDGET_S/);
});

test("the text shows the space on the disk and the JSON the file lengths as well", () => {
  const s = sim({ mounted: false }), file = mk(path.join(s.int, "deps/file"), "x".repeat(200000));
  fs.linkSync(file, path.join(s.int, "deps/linked"));
  const sparse = mk(path.join(s.int, "deps/sparse"), "");
  fs.truncateSync(sparse, 50 * 1024 * 1024);
  const [internal] = report(s.env).roots;
  assert.equal(internal.bytes, 2 * 200000 + 50 * 1024 * 1024);
  assert.ok(internal.allocated >= 200000 && internal.allocated < 2 * 200000 + 60000, String(internal.allocated));
  assert.match(reportText(report(s.env)), /^internal cache: [\d.]+ KiB \(/m);
});

test("known caches: a link counts by its target, and an error is shown", (t) => {
  const s = sim(), other = path.join(s.root, "other-disk");
  mk(path.join(other, "npm/file"), "1234567");
  mk(path.join(s.int, "deps/pip/file"), "1");
  fs.mkdirSync(path.join(s.home, "Library/Caches"), { recursive: true });
  const link = (target, name) => fs.symlinkSync(target, path.join(s.home, name));
  link(path.join(other, "npm"), ".npm");
  link(path.join(other, "gone"), ".cache");
  // Both roots count, not only the one in use, and a missing target counts by where it would be.
  link(path.join(s.int, "deps/pip"), "Library/Caches/pip");
  link(path.join(s.ext, "deps/yarn"), "Library/Caches/Yarn");
  const lstat = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (item, ...args) => {
    if (item === path.join(s.home, "node_modules")) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return lstat(item, ...args);
  });
  const result = report(s.env), [cache, npm, modules] = result.caches;
  assert.equal(result.caches.length, 3);
  assert.deepEqual(cache, { path: path.join(s.home, ".cache"), target: path.join(other, "gone"), bytes: null, error: "ENOENT" });
  assert.deepEqual([npm.path, npm.target, npm.bytes], [path.join(s.home, ".npm"), path.join(other, "npm"), 7]);
  assert.deepEqual(modules, { path: path.join(s.home, "node_modules"), bytes: null, error: "EACCES" });
  const text = reportText(result);
  assert.ok(text.includes(`cache outside root: broken link (${cache.path} -> ${cache.target})`), text);
  assert.ok(text.includes(`(${npm.path} -> ${npm.target})`));
  assert.ok(text.includes(`cache outside root: no permission (${modules.path})`));
});

test("a known cache that holds a storage root is measured without it", () => {
  const s = sim({ mounted: false }), root = path.join(s.home, ".cache/clean-development");
  fs.writeFileSync(s.config, fs.readFileSync(s.config, "utf8").replace(/^INTERNAL_ROOT=.*$/m, "INTERNAL_ROOT=$HOME/.cache/clean-development"));
  mk(path.join(root, "deps/file"), "1234567890");
  mk(path.join(s.home, ".cache/uv/file"), "123");
  const result = report(s.env);
  assert.equal(result.root, root);
  assert.equal(result.roots[0].bytes, 10);
  assert.deepEqual(result.caches.map((c) => [c.path, c.bytes, c.count, c.without]), [[path.join(s.home, ".cache"), 3, 3, [root]]]);
  assert.ok(reportText(result).includes(`(${path.join(s.home, ".cache")}, without ${root})`));
});

test("a hard-linked file counts once in one measurement and again in every other row", () => {
  const s = sim({ mounted: false }), cache = path.join(s.home, ".cache"), root = path.join(cache, "clean-development"), size = 262144;
  const file = mk(path.join(cache, "a/file"), "x".repeat(size));
  for (const copy of [path.join(cache, "b/file"), path.join(s.home, ".npm/file")]) {
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.linkSync(file, copy);
  }
  fs.mkdirSync(root, { recursive: true });
  const measure = () => report(s.env).caches;
  const [whole] = measure();
  // With the storage root inside, the same folder takes several walks.
  fs.writeFileSync(s.config, fs.readFileSync(s.config, "utf8").replace(/^INTERNAL_ROOT=.*$/m, "INTERNAL_ROOT=$HOME/.cache/clean-development"));
  const [split, npm] = measure();
  assert.deepEqual([whole.without, split.without], [undefined, [root]]);
  assert.deepEqual([whole.bytes, split.bytes, npm.bytes], [2 * size, 2 * size, size]);
  assert.equal(split.allocated, whole.allocated - fs.lstatSync(root).blocks * 512);
  assert.ok(split.allocated >= size && split.allocated < 2 * size, String(split.allocated));
  assert.ok(npm.allocated >= size, String(npm.allocated));
});

test("every cache that env.zsh routes has its default location in the list", () => {
  const shell = fs.readFileSync(path.join(plugin, "machine/env.zsh"), "utf8");
  const routes = [...shell.matchAll(/^\s*__cd_route (\w+) "([^"]+)"/gm)].map((m) => ({ name: m[1], place: m[2] }));
  assert.ok(routes.length > 20, "routes in env.zsh");
  for (const { name } of routes) assert.ok(CACHE_VARIABLES.includes(name), `the check reads ${name}`);
  const caches = routes.filter(({ place }) => /\/(?:deps\/.+|builds\/DerivedData)$/.test(place)).map(({ name }) => name);
  assert.deepEqual(caches.sort(), Object.keys(DEFAULT_LOCATIONS).sort());
});

test("report counts the folders of agent sessions that have been unchanged for two weeks", (t) => {
  const s = sim(), keys = { old: "c-0123456789ab", recent: "x-0123456789ab", own: "x-c0d1e2f3a4b5" };
  s.env = agent(routed(s, true));
  mk(path.join(s.ext, "scratch", keys.old, "tmp/file"), "12345");
  mk(path.join(s.int, "builds", keys.old, "file"), "123");
  mk(path.join(s.ext, "scratch", keys.own, "tmp/file"), "1");
  mk(path.join(s.ext, "builds/shell/file"), "1");
  const recent = mk(path.join(s.ext, "builds", keys.recent, "file"), "1");
  // ctime cannot be set, so the clock moves on instead; the recent folder gets a file time close to it.
  const now = Date.now() + 20 * 86400000;
  fs.utimesSync(recent, now / 1000, now / 1000 - 86400);
  t.mock.method(Date, "now", () => now);
  const result = report(s.env), { sessions } = result;
  assert.deepEqual([sessions.count, sessions.bytes, sessions.error], [2, 8, undefined]);
  assert.ok(sessions.allocated > 0 && sessions.oldest < now - 14 * 86400000);
  assert.match(reportText(result), /^old agent folders: 2 unchanged for 14 days, .*, oldest \d{4}-\d\d-\d\d$/m);
  assert.match(reportText(result), /Remove them by hand/);
  assert.equal(report(s.env, { check: true }).sessions, null);
  t.mock.restoreAll();
  assert.equal(report(s.env).sessions.count, 0);
  assert.doesNotMatch(reportText(report(s.env)), /old agent folders/);
});

test("a file that old agent folders share counts once, and never for a folder that is left out", (t) => {
  const s = sim({ mounted: false }), size = 262144, folder = (key) => path.join(s.int, "scratch", key);
  const file = mk(path.join(folder("c-aaaaaaaaaaaa"), "a"), "x".repeat(size));
  for (const key of ["c-bbbbbbbbbbbb", "c-cccccccccccc"]) {
    fs.mkdirSync(folder(key));
    fs.linkSync(file, path.join(folder(key), "a"));
  }
  const now = Date.now() + 20 * 86400000, recent = mk(path.join(folder("c-aaaaaaaaaaaa"), "z"), "1");
  fs.utimesSync(recent, now / 1000, now / 1000 - 86400);
  t.mock.method(Date, "now", () => now);
  // The recent folder is read first, and its shared file before the entry that shows that it is in use.
  const openDir = fs.opendirSync, readDir = fs.readdirSync;
  t.mock.method(fs, "opendirSync", (item) => {
    const entries = readDir(item, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)), dir = openDir(item);
    return { readSync: () => entries.shift() ?? null, closeSync: () => dir.closeSync() };
  });
  const { sessions } = report(s.env);
  assert.deepEqual([sessions.count, sessions.bytes, sessions.error], [2, 2 * size, undefined]);
  assert.ok(sessions.allocated >= size && sessions.allocated < 2 * size, String(sessions.allocated));
});

test("the search for old agent folders stops at its deadline", (t) => {
  const s = sim({ mounted: false }), scratch = path.join(s.int, "scratch"), builds = path.join(s.int, "builds");
  mk(path.join(scratch, "c-0123456789ab/file"), "12345");
  for (let i = 0; i < 20; i++) mk(path.join(builds, `c-0123456789${i + 10}`, "file"), "1");
  const now = Date.now() + 20 * 86400000, error = "incomplete: report time budget reached";
  t.mock.method(Date, "now", () => now);
  let clock = 0;
  const reads = [], opened = [], openDir = fs.opendirSync, readDir = fs.readdirSync;
  t.mock.method(performance, "now", () => clock);
  // The clock stands still except while the builds folder is listed: there each entry takes a second.
  t.mock.method(fs, "opendirSync", (item, ...args) => {
    opened.push(item);
    const dir = openDir(item, ...args);
    if (item !== builds) return dir;
    const listing = reads.push(0) - 1;
    return { readSync: () => { clock += 1000; reads[listing]++; return dir.readSync(); }, closeSync: () => dir.closeSync() };
  });
  t.mock.method(fs, "readdirSync", (item, ...args) => { opened.push(item); return readDir(item, ...args); });
  const run = (seconds) => report({ ...s.env, CLEAN_DEV_REPORT_BUDGET_S: seconds }).sessions;
  // Three measurements share the time, because there is no cache outside the roots, so this one has 4 of 12 seconds.
  const partial = run("12");
  assert.deepEqual([partial.count, partial.bytes, partial.error, reads[0]], [1, 5, error, 4]);
  assert.ok(partial.allocated > 0 && partial.oldest !== null);
  opened.length = 0;
  assert.deepEqual(run("0"), { count: 0, bytes: 0, allocated: 0, oldest: null, error });
  assert.deepEqual(opened.filter((item) => item.startsWith(s.int)), []);
  // With enough time the same folders are all counted.
  const full = run("1000");
  assert.deepEqual([full.count, full.bytes, full.error], [21, 25, undefined]);
});

test("report skips vanished entries and counts unreadable ones, while a plain walk stays strict", (t) => {
  const s = sim(), gone = path.join(s.int, "gone"), denied = path.join(s.int, "denied");
  mk(path.join(s.int, "kept"), "12345");
  const lstat = fs.lstatSync;
  // The entry disappears after its folder was listed and before it is read.
  t.mock.method(fs, "lstatSync", (item, ...args) => {
    if (item === gone) fs.unlinkSync(gone);
    if (item === denied) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return lstat(item, ...args);
  });
  mk(gone, "123");
  const vanished = report(s.env).roots[0];
  assert.equal(fs.existsSync(gone), false);
  assert.equal(vanished.bytes, 5);
  assert.equal(vanished.count, 2);
  assert.equal(vanished.error, undefined);
  mk(gone, "123");
  assert.throws(() => walk(s.int), { code: "ENOENT" });
  mk(denied, "123");
  const partial = report(s.env).roots[0];
  assert.equal(partial.bytes, 5);
  assert.equal(partial.error, "incomplete: 1 entries could not be read");
  assert.throws(() => walk(s.int), { code: "EACCES" });
});

test("report counts a folder that cannot be listed and keeps an error on the root itself", (t) => {
  const s = sim(), closed = path.join(s.int, "closed");
  mk(path.join(s.int, "kept"), "12345");
  mk(path.join(closed, "file"), "123");
  const openDir = fs.opendirSync;
  let refused = closed, code = "EPERM";
  t.mock.method(fs, "opendirSync", (item, ...args) => {
    if (item === refused) throw Object.assign(new Error("denied"), { code });
    return openDir(item, ...args);
  });
  const partial = report(s.env).roots[0];
  assert.equal(partial.bytes, 5);
  assert.equal(partial.error, "incomplete: 1 entries could not be read");
  // A folder that was replaced by a file after its lstat has vanished; it is not unreadable.
  code = "ENOTDIR";
  assert.equal(report(s.env).roots[0].error, undefined);
  code = "EPERM";
  refused = s.int;
  assert.deepEqual(report(s.env).roots[0], { name: "internal", path: s.int, bytes: null, error: "EPERM" });
});

test("report measures the target of a linked cache root under its configured path", () => {
  const s = sim({ mounted: false }), target = path.join(s.root, "real-cache");
  mk(path.join(target, "deps", "file"), "x".repeat(4321));
  fs.symlinkSync(target, s.int);
  const root = report(s.env).roots[0];
  assert.equal(root.path, s.int);
  assert.equal(root.bytes, 4321);
  fs.rmSync(target, { recursive: true });
  assert.deepEqual(report(s.env).roots[0], { name: "internal", path: s.int, bytes: null, error: "ENOENT" });
});

test("report closes each directory before opening a nested directory", (t) => {
  const s = sim();
  mk(path.join(s.int, "one/two/three/file"), "12345");
  const openDir = fs.opendirSync;
  let open = 0;
  t.mock.method(fs, "opendirSync", (item) => {
    if (open) throw Object.assign(new Error("directory descriptor limit"), { code: "EMFILE" });
    const dir = openDir(item);
    open++;
    return {
      readSync: () => dir.readSync(),
      closeSync() { dir.closeSync(); open--; }
    };
  });
  const internal = report(s.env).roots[0];
  assert.equal(internal.bytes, 5, internal.error);
  assert.equal(internal.count, 5);
  assert.equal(open, 0);
});

test("report cancellation releases the lock and its relayed child", { skip: process.platform !== "darwin" }, async () => {
  const s = sim(), marker = path.join(s.root, "scan-started");
  mk(path.join(s.int, "file"), "data");
  const loader = mk(path.join(s.root, "slow.mjs"), `import fs from "node:fs";
const original = fs.opendirSync;
fs.opendirSync = (item, ...args) => {
  if (item === ${JSON.stringify(s.int)}) {
    fs.writeFileSync(${JSON.stringify(marker)}, String(process.pid));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 8000);
  }
  return original(item, ...args);
};\n`);
  const taskpolicy = mk(path.join(s.root, "taskpolicy"), '#!/bin/sh\nshift\nexec "$@"\n');
  fs.chmodSync(taskpolicy, 0o755);
  const env = { ...s.env, CLEAN_DEV_BACKGROUND: "", CLEAN_DEV_TASKPOLICY: taskpolicy,
    NODE_OPTIONS: `--import=${pathToFileURL(loader).href}` };
  const child = spawn(process.execPath, [path.join(runtime, "bin", "clean-development.mjs"), "report", "--json"], {
    cwd: s.root, env, stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "", stderr = "", childPid;
  child.stdout.on("data", (data) => { stdout += data; });
  child.stderr.on("data", (data) => { stderr += data; });
  const done = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code, signal) => resolve({ code, signal }));
  });
  try {
    const until = Date.now() + 10000;
    while (!fs.existsSync(marker)) {
      if (Date.now() > until) throw new Error("report did not begin measuring");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    childPid = Number(fs.readFileSync(marker, "utf8"));
    assert.notEqual(childPid, child.pid);
    const lock = path.join(s.home, "dev/machine/state/clean-development/scan.lock");
    const probe = () => spawnSync("/usr/bin/lockf", ["-k", "-s", "-t", "0", lock, "/usr/bin/true"]).status;
    assert.equal(probe(), 75, "report holds the scan lock while measuring");
    child.kill("SIGTERM");
    assert.deepEqual(await done, { code: 143, signal: null });
    assert.equal(stdout, "");
    assert.equal(probe(), 0, `scan lock not released: ${stderr}`);
    assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" });
    childPid = undefined;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    if (childPid) try { process.kill(childPid, "SIGKILL"); } catch { /* already exited */ }
  }
});

test("report --check fails in a shell that has not loaded the environment", () => {
  const s = sim(), row = { name: "DEVCACHE", value: "", reason: "environment not loaded; source ~/dev/machine/env.zsh in this shell" };
  for (const extra of [{}, { DEVCACHE: "" }]) {
    const bare = { ...s, env: { ...s.env, ...extra } };
    const run = cli(bare, ["report", "--check", "--json"]);
    assert.equal(run.status, 1, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout).routing, [row]);
    assert.equal(cli(bare, ["report"]).status, 0, "a full report exits 0 whatever it finds");
  }
  s.env.DEVCACHE = s.ext;
  assert.equal(cli(s, ["report", "--check"]).status, 0);
});

test("report --check fails when the attached drive has no cache folder and passes when the drive is away", () => {
  const s = sim();
  fs.rmdirSync(s.ext);
  s.env = routed(s, false);
  const attached = cli(s, ["report", "--check", "--json"]);
  assert.equal(attached.status, 1, attached.stderr);
  const result = JSON.parse(attached.stdout);
  assert.equal(result.mode, "internal");
  assert.equal(result.reason, `${s.ext} unusable (ENOENT)`);
  assert.deepEqual(result.routing, [{ name: "EXTERNAL_CACHE", value: s.ext,
    reason: `drive attached but not usable, using internal storage: ${result.reason}` }]);
  assert.equal(fs.existsSync(s.ext), false, "the check does not create the folder");
  const away = sim({ mounted: false });
  away.env = routed(away, false);
  const run = cli(away, ["report", "--check"]);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /^mode: internal; .*\ninternal because: test: volume treated as absent$/m);
  const external = sim();
  external.env = routed(external, true);
  assert.equal(Object.hasOwn(report(external.env), "reason"), false);
  assert.doesNotMatch(reportText(report(external.env)), /internal because/);
});

test("report --check rejects each escaped cache variable in terminal and agent shells", () => {
  const s = sim();
  for (const isAgent of [false, true]) {
    s.env = isAgent ? agent(routed(s, true)) : routed(s, true);
    assert.deepEqual(report(s.env).routing, []);
    for (const name of CACHE_VARIABLES) {
      const env = { ...s.env, [name]: path.join(s.home, "escaped") };
      assert.deepEqual(report(env, { check: true }).routing.map((r) => r.name), [name]);
    }
    s.env.npm_config_cache = path.join(s.home, ".npm");
    const before = snapshot(s.root);
    const run = cli(s, ["report", "--check"]);
    assert.equal(run.status, 1);
    assert.match(run.stdout, /routing: npm_config_cache=.*\(outside root; set outside env\.zsh, in a start-up file or by a parent process\)/);
    console.log(`negative routing (${isAgent ? "agent" : "terminal"}): exit ${run.status}; ${run.stdout.split("\n").find((line) => line.includes("npm_config_cache"))}`);
    assert.deepEqual(snapshot(s.root), before);
  }
});

test("a shell from before a mode change is told once to open a new shell, and a real override stays visible", () => {
  for (const mounted of [true, false]) {
    const s = sim({ mounted }), was = mounted ? "internal" : "external", is = mounted ? "external" : "internal";
    fs.mkdirSync(s.int, { recursive: true });
    s.env = { ...routed(s, !mounted), CLEAN_DEV_MODE: was, CLEAN_DEV_STAMP: `${was}|${mounted ? s.int : s.ext}|` };
    fs.rmSync(mounted ? s.int : s.vol, { recursive: true, force: true });
    s.env.PIP_CACHE_DIR = path.join(s.home, "mine");
    const run = cli(s, ["report", "--check"]);
    assert.equal(run.status, 1, run.stderr);
    const lines = run.stdout.trimEnd().split("\n");
    assert.equal(lines[0], `warning: this shell was started in ${was} mode, storage is now ${is}; open a new shell`);
    const rows = lines.filter((line) => line.startsWith("routing: "));
    assert.equal(rows.length, 2, run.stdout);
    assert.ok(rows[0].includes("DEVCACHE, ") && rows[0].includes("GOCACHE, "));
    assert.ok(rows[1].startsWith(`routing: PIP_CACHE_DIR=${s.env.PIP_CACHE_DIR} `));
    assert.equal(JSON.parse(cli(s, ["report", "--check", "--json"]).stdout).routing.length, CACHE_VARIABLES.length);
  }
  const s = sim(), old = path.join(s.vol, "dev/old-cache");
  s.env = { ...routed(s, true), DEVCACHE: old, CLEAN_DEV_MODE: "external" };
  assert.equal(report(s.env, { check: true }).warnings[0], `this shell was started with the cache root ${old}, which is now ${s.ext}; open a new shell`);
  // The stamp shows that the shell is current and that only the variable was changed afterwards.
  s.env.CLEAN_DEV_STAMP = `external|${s.ext}|`;
  const changed = report(s.env, { check: true });
  assert.deepEqual(changed.warnings, []);
  assert.match(changed.routing[0].reason, /set outside env\.zsh/);
});

test("terminal macOS TMPDIR passes; an agent's folders must be those of its own session", () => {
  const s = sim();
  s.env = routed(s, true);
  assert.equal(cli(s, ["report", "--check"]).status, 0);
  for (const harness of ["CODEX_THREAD_ID", "CLAUDE_CODE_SESSION_ID"]) {
    const own = agent(s.env, harness), other = agent(s.env, harness, "another-session-0001");
    assert.equal(cli({ ...s, env: own }, ["report", "--check"]).status, 0);
    for (const bad of ["/var/folders/terminal/T/", other.TMPDIR, path.join(s.ext, "deps", "tmp"), "relative/tmp", ""]) {
      const run = cli({ ...s, env: { ...own, TMPDIR: bad } }, ["report", "--json", "--check"]);
      assert.equal(run.status, 1);
      assert.deepEqual(JSON.parse(run.stdout).routing, [{ name: "TMPDIR", value: bad, reason: `not this session's temporary folder; expected ${own.TMPDIR}` }]);
    }
    // An agent started from another agent's shell inherits all three from it.
    const inherited = report({ ...other, [harness]: own[harness] }, { check: true }).routing;
    assert.deepEqual(inherited.map((r) => r.name), ["CLEAN_DEV_SCRATCH", "CLEAN_DEV_BUILDS", "TMPDIR"]);
  }
});

test("report --check examines the selected root and the routed folders without creating them", () => {
  const s = sim({ mounted: false });
  s.env = routed(s, false);
  const rows = () => report(s.env, { check: true }).routing;
  // Missing folders are fine as long as they can be created.
  fs.rmdirSync(s.int);
  assert.deepEqual(rows(), []);
  mk(s.int, "a file");
  assert.deepEqual(rows(), [{ name: "INTERNAL_ROOT", value: s.int, reason: "is not a folder" }]);
  fs.unlinkSync(s.int);
  const gone = path.join(s.home, "gone");
  fs.symlinkSync(gone, s.int);
  assert.deepEqual(rows(), [{ name: "INTERNAL_ROOT", value: s.int, reason: "is a broken link" }]);
  fs.unlinkSync(s.int);
  const file = mk(path.join(s.int, "deps/GOCACHE"), "a file");
  s.env.GOMODCACHE = path.join(file, "mod");
  assert.deepEqual(rows(), [{ name: "GOCACHE", value: file, reason: "is not a folder" },
    { name: "GOMODCACHE", value: s.env.GOMODCACHE, reason: `cannot be created: ${file} is not a folder` }]);
  assert.equal(cli(s, ["report", "--check"]).status, 1);
});

test("report --check fails when the selected root is not writable", { skip: process.getuid?.() === 0 && "root may write everywhere" }, () => {
  const s = sim({ mounted: false });
  s.env = routed(s, false);
  fs.chmodSync(s.int, 0o500);
  try {
    assert.deepEqual(report(s.env, { check: true }).routing, [{ name: "INTERNAL_ROOT", value: s.int, reason: "is not writable (no permission)" }]);
  } finally { fs.chmodSync(s.int, 0o700); }
});

test("report compares the work root of the shell with the policy", () => {
  const s = sim();
  s.env = routed(s, true);
  const { work } = report(s.env, { check: true });
  assert.ok(reportText(report(s.env, { check: true })).includes(`\nwork root: ${work}`));
  assert.deepEqual(report({ ...s.env, CLEAN_DEV_WORK: work }, { check: true }).routing, []);
  // A setting changed after this shell had started.
  fs.appendFileSync(s.config, `\nDEV_EXTERNAL=${s.vol}/other\n`);
  const now = path.join(s.vol, "other/work");
  fs.mkdirSync(now, { recursive: true });
  assert.deepEqual(report({ ...s.env, CLEAN_DEV_WORK: work }, { check: true }).routing,
    [{ name: "CLEAN_DEV_WORK", value: work, reason: `the work root is now ${now}; open a new shell` }]);
});

test("a layout error fails the check, and warnings do not", () => {
  const s = sim();
  s.env = { ...routed(s, true), CLEAN_DEV_VERSION: VERSION };
  assert.deepEqual(report(s.env, { check: true }).warnings, []);
  s.env.CLEAN_DEV_VERSION = "1.0.0";
  const old = cli(s, ["report", "--check"]);
  assert.equal(old.status, 0, old.stdout + old.stderr);
  assert.match(old.stdout, /^warning: this shell loaded env\.zsh of release 1\.0\.0, .*install\.sh --config/m);
  fs.appendFileSync(s.config, '\nDEV_LAYOUT="records nonsense Paperwork"\n');
  const run = cli(s, ["report", "--check"]);
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stdout, /^policy: .*layout class of records/m);
});

test("report detects relative paths, prefix lookalikes and redirected routed caches", () => {
  const s = sim();
  s.env = routed(s, true);
  const outside = path.join(s.root, "outside");
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(s.ext, "redirect"));
  // The target of this link is on a disk that is away: the link still leads out of the root.
  fs.symlinkSync(path.join(s.root, "away"), path.join(s.ext, "dangling"));
  for (const value of ["relative/cache", `${s.ext}-other/npm`, path.join(s.ext, "redirect", "missing"),
    path.join(s.ext, "dangling"), path.join(s.ext, "dangling", "npm")]) {
    assert.ok(report({ ...s.env, npm_config_cache: value }).routing.some((r) => r.name === "npm_config_cache" && r.reason.startsWith("outside root")), value);
  }
  for (const name of ["redirect", "dangling"]) fs.unlinkSync(path.join(s.ext, name));
  fs.symlinkSync(outside, path.join(s.ext, "link"));
  mk(path.join(outside, "large"), "not counted in root");
  assert.equal(report(s.env).roots[1].bytes, Buffer.byteLength(outside));
});

test("report rejects apply and unsupported arguments without writes", () => {
  const s = sim(), before = snapshot(s.root);
  for (const args of [["--apply"], ["--apply", "anything"], ["--unknown"], ["--project", s.home]]) {
    const run = cli(s, ["report", ...args]);
    assert.equal(run.status, 2);
    assert.match(run.stderr, /unknown argument:/);
    console.log(`negative report options: exit ${run.status}; ${run.stderr.trim()}`);
  }
  assert.deepEqual(snapshot(s.root), before);
});


test("report uses the supplied check option regardless of process arguments", () => {
  const s = sim(), argv = process.argv;
  try {
    process.argv = argv.slice(0, 2);
    assert.deepEqual(report(s.env, { check: true }).roots, []);
    process.argv.push("--check");
    assert.equal(report(s.env).roots.length, 2);
  } finally {
    process.argv = argv;
  }
});

test("report --check never scans caches or sizes roots; plain report still does", () => {
  const s = sim();
  s.env = routed(s, true);
  mk(path.join(s.ext, "deps", "sentinel"), "12345");
  const marker = path.join(s.root, "sizing-called");
  const guard = mk(path.join(s.root, "guard.mjs"), `import fs from "node:fs";
const forbidden = () => { fs.writeFileSync(${JSON.stringify(marker)}, "called"); throw new Error("sizing forbidden"); };
fs.readdirSync = forbidden;
fs.opendirSync = forbidden;
fs.statfsSync = forbidden;
`);
  s.env.NODE_OPTIONS = `--import=${pathToFileURL(guard).href}`;
  for (const args of [["report", "--check"], ["report", "--check", "--json"]]) {
    const run = cli(s, args);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(fs.existsSync(marker), false, "--check called sizing code");
    if (args.includes("--json")) {
      const result = JSON.parse(run.stdout);
      assert.deepEqual(result.roots, []);
      assert.deepEqual(result.drives, []);
      assert.deepEqual(result.caches, []);
    }
  }
  const full = cli(s, ["report", "--json"]);
  assert.equal(full.status, 0, full.stderr);
  assert.equal(fs.existsSync(marker), true, "guard must catch plain report sizing");
  assert.match(full.stdout, /sizing forbidden/);
  console.log("negative sizing guard: plain report reaches sizing forbidden; --check does not");
});


test("report and shell routing agree on agent ID boundaries and Claude precedence", () => {
  const s = sim();
  s.env = routed(s, true);
  const rejected = ["", "KEY1", "12345678901", "aaaaaaaa-to-be-unset", "placeholder-123456789012",
    "123456789012-STUB", "123456789012_null_id", "é123456789012", "bad/123456789012"];
  const accepted = ["maintree0001", "019a2b3c-4d5e-7f60-8a9b-c0d1e2f3a4b5", "myplaceholder123", "id-MixedCase123"];
  for (const harness of ["CODEX_THREAD_ID", "CLAUDE_CODE_SESSION_ID"]) {
    for (const [ids, accept] of [[rejected, false], [accepted, true]]) for (const id of ids) {
      const env = { ...s.env, [harness]: id }, result = report(env, { check: true });
      assert.equal(result.routing.some((r) => r.name === "TMPDIR"), accept, `${harness}=${id}`);
      // A rejected ID is named without its value; no ID at all is a terminal.
      assert.equal(result.warnings.length, id && !accept ? 1 : 0, `${harness}=${id}`);
      if (id && !accept) assert.ok(result.warnings[0].startsWith(`${harness} is set but rejected (`) && !result.warnings[0].includes(id), result.warnings[0]);
      if (id === "KEY1" || id === accepted[1]) {
        const run = cli({ ...s, env }, ["report", "--check"]);
        assert.equal(run.status, accept ? 1 : 0, run.stdout + run.stderr);
        console.log(`ID check ${harness}=${id}: exit ${run.status}`);
      }
      if (accept) assert.deepEqual(report(agent(s.env, harness, id), { check: true }).routing, [], `correct scratch: ${harness}=${id}`);
    }
  }
  const base = { ...s.env, CODEX_THREAD_ID: accepted[1] }, claude = report({ ...base, CLAUDE_CODE_SESSION_ID: "KEY1" }, { check: true });
  assert.equal(claude.routing.length, 0, "nonempty Claude ID takes precedence even if rejected");
  assert.match(claude.warnings[0], /shorter than 12 characters.*CODEX_THREAD_ID is not used/);
  assert.ok(report({ ...base, CLAUDE_CODE_SESSION_ID: "" }).routing.some((r) => r.name === "TMPDIR"), "empty Claude ID falls back to Codex");
});

test("report gives no external free space for a same-device folder that is not a mount", () => {
  const s = sim({ mounted: true }); delete s.env.DEV_STORAGE_VOLUME_TEST;
  const external = report(s.env).drives.find((d) => d.name === "external");
  assert.equal(external.free, null);
  assert.match(reportText(report(s.env)), /external free: not connected/);
});

test("report text aligns terminal values, stacks narrow rows and preserves complete paths", () => {
  assert.equal(formatBytes(1024 ** 4), "1 TiB");
  assert.equal(formatGiB(1024 ** 3), "1.0 GiB");
  assert.equal(formatGiB(10 * 1024 ** 3), "10 GiB");
  assert.equal(formatGiB(null), "Unavailable");
  const longPath = `/fixture/${"long-directory/".repeat(8)}cache`;
  const result = {
    mode: "internal", root: "/fixture/root", work: null,
    drives: [{ name: "internal", free: 1024 ** 3, path: "/fixture" },
      { name: "external", free: null, path: "/fixture/missing" }],
    roots: [{ name: "internal", path: longPath, bytes: 9000, allocated: 1536 }],
    routing: [{ name: "GOCACHE", value: "/fixture/\u001b[2Jcache\npolicy: none", reason: "outside root" }],
    caches: [{ path: "/fixture/cache", bytes: null, error: "incomplete: report time budget reached" }],
    sessions: null, homes: [], warnings: [], errors: []
  };
  const before = JSON.stringify(result);
  const wide = reportText(result, { width: 80 });
  assert.match(wide, /internal free:\s+1 GiB \(\/fixture\)/);
  assert.match(wide, /external free:\s+Unavailable \(\/fixture\/missing\)/);
  assert.ok(wide.includes(longPath));
  assert.ok(wide.includes("incomplete: report time budget reached"));
  const narrow = reportText(result, { width: 40 });
  assert.match(narrow, /internal free:\n  1 GiB/);
  assert.ok(narrow.includes(longPath));
  const redirected = reportText(result);
  assert.match(redirected, /internal free: 1 GiB \(\/fixture\)/);
  assert.match(redirected, /^internal cache: 1\.5 KiB/m);
  assert.match(redirected, /^work root: none usable$/m);
  assert.ok(redirected.includes("\\u001b[2Jcache\\u000apolicy: none"), "control characters are escaped");
  assert.equal(JSON.stringify(result), before);
});
