import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { cli, mk, runtime, sim } from "./helpers.mjs";
import { report, reportText } from "../runtime/lib/report.mjs";
import { walk } from "../runtime/lib/fsutil.mjs";
import { formatBytes, formatGiB } from "../runtime/lib/format.mjs";
import { VERSION } from "../runtime/lib/conf.mjs";

const CACHE_VARIABLES = [
  "DEVCACHE", "CLEAN_DEVELOPMENT_ROOT", "CLEAN_DEVELOPMENT_CACHE_ROOT", "CLEAN_DEVELOPMENT_BUILD_ROOT",
  "CLEAN_DEVELOPMENT_SCRATCH_ROOT", "CLEAN_DEV_BUILDS", "CLEAN_DEV_SCRATCH", "XCODE_DERIVED_DATA_PATH",
  "DEVLIBRARY", "SWIFTPM_SHARED_CACHE", "CLANG_MODULE_CACHE_PATH", "HOMEBREW_CACHE", "XDG_CACHE_HOME",
  "GOCACHE", "GOMODCACHE", "BUN_INSTALL_CACHE_DIR", "pnpm_config_store_dir", "npm_config_cache",
  "YARN_CACHE_FOLDER", "UV_CACHE_DIR", "PIP_CACHE_DIR", "HF_HUB_CACHE", "HF_ASSETS_CACHE", "TORCH_HOME",
  "NUGET_PACKAGES", "PYTHONPYCACHEPREFIX", "PLAYWRIGHT_BROWSERS_PATH"
];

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

test("report refuses malformed inventory trailing fields and retries after repair", () => {
  const s = sim(); s.env = routed(s, true);
  const file = mk(path.join(s.home, "dev/machine/state/clean-development/homes.txt"));
  for (const line of ["home /fixture unknown 1.0.0 - -", "home /fixture claude 1.0.0 bad -",
    "home /fixture claude 1.0.0 - - unknown", "home /fixture claude 1.0.0 -",
    "home /fixture claude 1.0.0 - - restart=unknown", "home /fixture claude 1.0.0 - - restart=none restart=skill-text"]) {
    fs.writeFileSync(file, line+"\n");
    const run = cli(s, ["report", "--check"]);
    assert.equal(run.status, 2);
    assert.match(run.stderr, /invalid agent home inventory line/);
    console.log(`negative home inventory: exit ${run.status}; ${run.stderr.trim()}`);
  }
  fs.writeFileSync(file, `home /fixture claude ${VERSION} - -\n`);
  assert.equal(cli(s, ["report", "--check"]).status, 0);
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
    assert.match(reportText(result), /external free:/);
    for (const args of [["report"], ["report", "--json"], ["report", "--check"]]) {
      const run = cli(s, args);
      assert.equal(run.status, 0, run.stderr);
    }
    assert.deepEqual(snapshot(s.root), before);
  }
});

test("report marks measurements incomplete when its shared time budget expires", () => {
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

test("report does not report a small slow measurement as complete", () => {
  const s = sim();
  mk(path.join(s.int, "file"), "12345");
  mk(path.join(s.ext, "file"), "67890");
  const original = fs.opendirSync;
  try {
    fs.opendirSync = (item, ...args) => {
      if (item === s.int) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      return original(item, ...args);
    };
    const result = report({ ...s.env, CLEAN_DEV_REPORT_BUDGET_S: "0.01" });
    assert.deepEqual(result.roots.map((item) => item.bytes), [null, null]);
    assert.ok(result.roots.every((item) => /incomplete.*time budget/.test(item.error)));
  } finally { fs.opendirSync = original; }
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
  assert.deepEqual(report(s.env).roots[0], { path: s.int, bytes: null, error: "EPERM" });
});

test("report measures the target of a linked cache root under its configured path", () => {
  const s = sim({ mounted: false }), target = path.join(s.root, "real-cache");
  mk(path.join(target, "deps", "file"), "x".repeat(4321));
  fs.symlinkSync(target, s.int);
  const root = report(s.env).roots[0];
  assert.equal(root.path, s.int);
  assert.equal(root.bytes, 4321);
  fs.rmSync(target, { recursive: true });
  assert.deepEqual(report(s.env).roots[0], { path: s.int, bytes: null, error: "ENOENT" });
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
  for (const agent of [false, true]) {
    s.env = routed(s, true);
    if (agent) Object.assign(s.env, { CODEX_THREAD_ID: "report-thread", CLEAN_DEV_SCRATCH: path.join(s.ext, "scratch", "own"),
      TMPDIR: path.join(s.ext, "scratch", "own", "tmp") });
    for (const name of CACHE_VARIABLES) {
      const env = { ...s.env, [name]: path.join(s.home, "escaped") };
      assert.ok(report(env).routing.some((r) => r.name === name), name);
    }
    s.env.npm_config_cache = path.join(s.home, ".npm");
    const before = snapshot(s.root);
    const run = cli(s, ["report", "--check"]);
    assert.equal(run.status, 1);
    assert.match(run.stdout, /routing: npm_config_cache=.*\(outside root\)/);
    console.log(`negative routing (${agent ? "agent" : "terminal"}): exit ${run.status}; ${run.stdout.split("\n").find((line) => line.includes("npm_config_cache"))}`);
    assert.deepEqual(snapshot(s.root), before);
  }
});

test("terminal macOS TMPDIR passes; agent TMPDIR must be its own scratch tmp", () => {
  const s = sim();
  s.env = routed(s, true);
  assert.equal(cli(s, ["report", "--check"]).status, 0);
  for (const harness of ["CODEX_THREAD_ID", "CLAUDE_CODE_SESSION_ID"]) {
    s.env[harness] = "report-session";
    s.env.CLEAN_DEV_SCRATCH = path.join(s.ext, "scratch", "own");
    for (const bad of ["/var/folders/terminal/T/", path.join(s.ext, "scratch", "other", "tmp"), path.join(s.ext, "deps", "tmp")]) {
      s.env.TMPDIR = bad;
      const run = cli(s, ["report", "--json", "--check"]);
      assert.equal(run.status, 1);
      assert.ok(JSON.parse(run.stdout).routing.some((r) => r.name === "TMPDIR"));
    }
    s.env.TMPDIR = path.join(s.env.CLEAN_DEV_SCRATCH, "tmp");
    assert.equal(cli(s, ["report", "--check"]).status, 0);
    delete s.env[harness];
  }
});

test("report detects relative paths, prefix lookalikes and redirected routed caches", () => {
  const s = sim();
  s.env = routed(s, true);
  const outside = path.join(s.root, "outside");
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(s.ext, "redirect"));
  for (const value of ["relative/cache", `${s.ext}-other/npm`, path.join(s.ext, "redirect", "missing")]) {
    assert.ok(report({ ...s.env, npm_config_cache: value }).routing.some((r) => r.name === "npm_config_cache"));
  }
  fs.symlinkSync(outside, path.join(s.ext, "link"));
  mk(path.join(outside, "large"), "not counted in root");
  assert.equal(report(s.env).roots[1].bytes, 2 * Buffer.byteLength(outside));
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
    for (const [ids, agent] of [[rejected, false], [accepted, true]]) for (const id of ids) {
      const env = { ...s.env, [harness]: id, CLEAN_DEV_SCRATCH: path.join(s.ext, "scratch", "own") };
      assert.equal(report(env).routing.some((r) => r.name === "TMPDIR"), agent, `${harness}=${id}`);
      if (id === "KEY1" || id === accepted[1]) {
        const run = cli({ ...s, env }, ["report", "--check"]);
        assert.equal(run.status, agent ? 1 : 0, run.stdout + run.stderr);
        console.log(`ID check ${harness}=${id}: exit ${run.status}`);
      }
      env.TMPDIR = path.join(env.CLEAN_DEV_SCRATCH, "tmp");
      assert.equal(report(env).routing.length, 0, `correct scratch: ${harness}=${id}`);
    }
  }
  const base = { ...s.env, CODEX_THREAD_ID: accepted[1] };
  assert.equal(report({ ...base, CLAUDE_CODE_SESSION_ID: "KEY1" }).routing.length, 0, "nonempty Claude ID takes precedence even if rejected");
  assert.ok(report({ ...base, CLAUDE_CODE_SESSION_ID: "" }).routing.some((r) => r.name === "TMPDIR"), "empty Claude ID falls back to Codex");
});

test("report gives no external free space for a same-device folder that is not a mount", () => {
  const s = sim({ mounted: true }); delete s.env.DEV_STORAGE_VOLUME_TEST;
  const external = report(s.env).drives.find((d) => d.name === "external");
  assert.equal(external.free, null);
  assert.match(reportText(report(s.env)), /external free: Unavailable/);
});

test("report text aligns terminal values, stacks narrow rows and preserves complete paths", () => {
  assert.equal(formatBytes(1024 ** 4), "1 TiB");
  assert.equal(formatGiB(1024 ** 3), "1.0 GiB");
  assert.equal(formatGiB(10 * 1024 ** 3), "10 GiB");
  assert.equal(formatGiB(null), "Unavailable");
  const longPath = `/fixture/${"long-directory/".repeat(8)}cache`;
  const result = {
    mode: "internal", root: "/fixture/root",
    drives: [{ name: "internal", free: 1024 ** 3, path: "/fixture" },
      { name: "external", free: null, path: "/fixture/missing" }],
    roots: [{ path: longPath, bytes: 1536 }], routing: [],
    caches: [{ path: "/fixture/cache", bytes: null, error: "incomplete: report time budget reached" }],
    homes: [], errors: []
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
  assert.match(redirected, /root: 1\.5 KiB/);
  assert.equal(JSON.stringify(result), before);
});
