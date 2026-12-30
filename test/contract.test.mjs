import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { cli, hook, mk, plugin, sim, snapshot } from "./helpers.mjs";
import { loadConf, VERSION } from "../runtime/lib/conf.mjs";
import { installPackage } from "../installer.mjs";

const self = fileURLToPath(import.meta.url);
const contractFile = process.env.CLEAN_DEV_CONTRACT_FILE || path.join(plugin, "CONTRACT.md");
const source = () => fs.readFileSync(contractFile, "utf8");
const sorted = (values) => [...values].sort();
const equalSet = (actual, expected, label) => assert.deepEqual(sorted(actual), sorted(expected), label);

// Deliberately small grammar: exact ## headings, text fences and pipe tables, no Markdown renderer.
function section(text, name) {
  const chunks = text.replaceAll("\r\n", "\n").split(/^## /m).slice(1);
  const matches = chunks.filter((chunk) => chunk.split("\n")[0].trim() === name);
  assert.equal(matches.length, 1, `contract section: ${name}`);
  return matches[0].slice(matches[0].indexOf("\n") + 1);
}
function fence(text, name) {
  const block = section(text, name).match(/^```text\n([\s\S]*?)^```\s*$/gm);
  assert.equal(block?.length, 1, `contract text fence: ${name}`);
  return block[0].replace(/^```text\n/, "").replace(/^```\s*$/m, "").trimEnd() + "\n";
}
function table(text, name, columns) {
  const lines = section(text, name).split("\n").filter((line) => line.trim().startsWith("|"));
  assert.ok(lines.length > 2, `contract table: ${name}`);
  const cells = lines.map((line) => {
    assert.match(line.trim(), /^\|.*\|$/, `contract row: ${name}`);
    const values = line.trim().slice(1, -1).split("|").map((v) => v.trim().replace(/^`(.*)`$/, "$1"));
    assert.equal(values.length, columns, `contract columns: ${name}`);
    assert.ok(values.every(Boolean), `contract empty cell: ${name}`);
    return values;
  });
  assert.ok(cells[1].every((v) => /^:?-{3,}:?$/.test(v)), `contract separator: ${name}`);
  const rows = cells.slice(2);
  equalSet(new Set(rows.map((row) => row.slice(0, columns - 1).join("/"))), rows.map((row) => row.slice(0, columns - 1).join("/")), `contract duplicate row: ${name}`);
  return rows;
}
const entries = (name) => Object.fromEntries(table(source(), name, 2));
function checkShapes(samples) {
  const fields = entries("JSON fields");
  for (const [name, objects] of Object.entries(samples)) {
    assert.ok(fields[name], `contract JSON object: ${name}`);
    assert.ok(objects.length, `unexercised JSON object: ${name}`);
    const tokens = fields[name].split(",").map((s) => s.trim());
    const allowed = tokens.map((s) => s.replace(/\?$/, ""));
    assert.equal(new Set(allowed).size, allowed.length, `duplicate JSON field: ${name}`);
    for (const object of objects) {
      for (const key of Object.keys(object)) assert.ok(allowed.includes(key), `contract JSON ${name}: unexpected ${key}`);
      for (const token of tokens.filter((s) => !s.endsWith("?"))) assert.ok(Object.hasOwn(object, token), `contract JSON ${name}: missing ${token}`);
    }
    equalSet(new Set(objects.flatMap(Object.keys)), allowed, `contract JSON ${name}: field coverage`);
  }
}
function json(run, status = 0) {
  assert.equal(run.status, status, run.stdout + run.stderr);
  return JSON.parse(status === 3 ? run.stderr : run.stdout);
}
function fixture(mounted = false, parent = "") {
  const s = sim({ mounted, parent });
  const tmp = path.join(s.root, "terminal-tmp");
  fs.mkdirSync(tmp);
  s.env.TMPDIR = tmp;
  return s;
}
function routed(s, overrides = {}, load = true) {
  const script = (load ? '. "$1"; ' : '') + '"$2" -e \'process.stdout.write(JSON.stringify(process.env))\'';
  const run = spawnSync("/bin/zsh", ["-f", "-c", script, "contract", path.join(plugin, "machine/env.zsh"), process.execPath], {
    cwd: s.root, env: { ...s.env, ...overrides }, encoding: "utf8", timeout: 15000
  });
  return json(run);
}
function cleanupFixture() {
  const s = fixture();
  const clock = mk(path.join(s.root, "clock.mjs"), `import fs from "node:fs";
Date.now = () => ${Date.now() + 40 * 86400000};
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  if (from === process.env.CONTRACT_FAIL_MOVE) throw Object.assign(new Error("fixture move failure"), { code: "EXDEV" });
  return rename(from, to);
};\n`);
  s.env.NODE_OPTIONS = `--import=${pathToFileURL(clock).href}`;
  s.candidate = path.join(s.home, "dev/work", "jobs/contract/done");
  mk(path.join(s.candidate, ".done"));
  mk(path.join(s.candidate, "file"), "12345");
  fs.mkdirSync(path.join(s.home, "dev/source/contract"), { recursive: true }); // jobs need a known repository
  return s;
}
function installer(s, args) {
  return spawnSync(process.execPath, [path.join(plugin, "installer.mjs"), ...args], { cwd: s.root, env: s.env, encoding: "utf8", timeout: 30000 });
}

// Inventory actual inputs rather than freezing a second list of user settings in the test.
function packageSources() {
  const files = ["machine/env.zsh", "machine/colima", "install.sh", "installer.mjs", "install-lock.mjs"];
  function visit(dir) {
    for (const entry of fs.readdirSync(path.join(plugin, dir), { withFileTypes: true })) {
      const name = path.posix.join(dir, entry.name);
      if (entry.isDirectory()) visit(name); else if (entry.isFile()) files.push(name);
    }
  }
  visit("runtime");
  return Object.fromEntries(files.map((name) => [name, fs.readFileSync(path.join(plugin, name), "utf8")]));
}
const uncomment = (text, shell = false) => text.split("\n")
  .filter((line) => !line.trimStart().startsWith(shell ? "#" : "//")).join("\n");
const tokens = (text, pattern) => [...text.matchAll(pattern)].map((m) => m[1] || m[2]);
function shellReads(text) {
  return tokens(uncomment(text, true), /\$(?:\{#?([A-Za-z_][A-Za-z_0-9]*)|([A-Za-z_][A-Za-z_0-9]*))/g);
}
function jsReads(text) {
  const code = uncomment(text).replaceAll("env.zsh", ""); // the file, not a variable called zsh
  const names = tokens(code, /(?<![\w.$/"'])(?:process\.)?env\s*(?:\.\s*([A-Za-z_][A-Za-z_0-9]*)|\[\s*["']([A-Za-z_][A-Za-z_0-9]*)["']\s*\])/g);
  for (const [, fields] of code.matchAll(/\{([^{}]+)\}\s*=\s*(?:process\.)?env\b/g)) {
    for (const field of fields.split(",")) {
      const match = field.trim().match(/^([A-Za-z_][A-Za-z_0-9]*)(?:\s*[:=]|\s*$)/);
      assert.ok(match, `untracked destructured environment read: ${field.trim()}`);
      names.push(match[1]);
    }
  }
  return names;
}
// env.zsh keeps the value of a policy key KEY in __cd_c_KEY, because the host can use the ordinary name itself.
const shellPolicyReads = (text) => shellReads(text).map((name) => name.replace(/^__cd_c_/, ""));
function policyKeys(files) {
  const shell = files["machine/env.zsh"].match(/case "\$__cd_k" in\s*([\s\S]*?)\)\s*;;/);
  assert.ok(shell, "storage shell key inventory");
  const shellKeys = shell[1].replace(/\\\s*\n/g, "").split("|").map((s) => s.trim());
  const conf = files["runtime/lib/conf.mjs"];
  const declaration = conf.match(/const keys = new Set\(\[([\s\S]*?)\]\)/);
  assert.ok(declaration, "storage runtime key inventory");
  const runtimeKeys = tokens(declaration[1], /"([A-Z][A-Z_0-9]*)"/g);
  for (const [, name] of declaration[1].matchAll(/\.\.\.(?:Object\.keys\()?([A-Z_]+)\)?/g)) {
    const block = conf.match(new RegExp(`const ${name} = ([\\[{])([\\s\\S]*?)[\\]}];`));
    assert.ok(block, `storage key group ${name}`);
    runtimeKeys.push(...tokens(block[2], block[1] === "{" ? /\b([A-Z][A-Z_0-9]*)\s*:/g : /"([A-Z][A-Z_0-9]*)"/g));
  }
  equalSet(new Set(shellKeys), new Set(runtimeKeys), "storage accepted keys in shell and runtime");
  return new Set(runtimeKeys);
}
function activePolicyKeys(files, accepted) {
  const shell = files["machine/env.zsh"];
  const start = shell.indexOf("# The runtime computes dependent defaults");
  assert.ok(start >= 0, "storage shell use boundary");
  const used = new Set(shellPolicyReads(shell.slice(start)).filter((name) => accepted.has(name)));
  const conf = uncomment(files["runtime/lib/conf.mjs"]);
  const runtime = Object.entries(files).filter(([name]) => name.startsWith("runtime/")).map(([, text]) => uncomment(text)).join("\n");
  const properties = new Set(tokens(runtime, /\b(?:conf|\w+\.conf)\s*(?:\.\s*([A-Za-z_][A-Za-z_0-9]*)|\[\s*["']([A-Za-z_][A-Za-z_0-9]*)["']\s*\])/g));
  const consumers = Object.entries(files).filter(([name]) => name.startsWith("runtime/") && name !== "runtime/lib/conf.mjs")
    .map(([, text]) => uncomment(text)).join("\n");
  for (const property of tokens(consumers, /\.\s*([A-Za-z_][A-Za-z_0-9]*)|\[\s*["']([A-Za-z_][A-Za-z_0-9]*)["']\s*\]/g)) properties.add(property);
  const mapping = new Map([...conf.matchAll(/\b([A-Za-z_][A-Za-z_0-9]*)\s*:\s*v(?:\.([A-Z][A-Z_0-9]*)|\[\s*["']([A-Z][A-Z_0-9]*)["']\s*\])/g)].map((m) => [m[2] || m[3], m[1]]));
  for (const key of tokens(conf, /\bv(?:\.([A-Z][A-Z_0-9]*)|\[\s*["']([A-Z][A-Z_0-9]*)["']\s*\])/g)) {
    if (!mapping.has(key) || properties.has(mapping.get(key))) used.add(key);
  }
  for (const property of properties) {
    const key = property.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase();
    if (accepted.has(key)) used.add(key);
    for (const [name, field] of mapping) if (field === property) used.add(name);
  }
  return used;
}
function checkInputContract(text, files) {
  const accepted = policyKeys(files), active = activePolicyKeys(files, accepted);
  const settings = table(text, "Storage settings", 3);
  const documented = new Set(settings.map(([name]) => name));
  assert.equal(documented.size, settings.length, "contract duplicate storage setting");
  const ignoredText = section(text, "Storage settings").split(/^### Ignored\s*$/m);
  assert.equal(ignoredText.length, 2, "storage ignored list");
  const ignoredNames = tokens(ignoredText[1], /`([A-Z][A-Z_0-9]*)`/g), ignored = new Set(ignoredNames);
  assert.equal(ignored.size, ignoredNames.length, "contract duplicate ignored storage key");
  for (const name of active) assert.ok(documented.has(name), `contract storage settings: undocumented ${name}`);
  for (const name of documented) assert.ok(active.has(name), `contract storage settings: unread ${name}`);
  equalSet(ignored, [...accepted].filter((name) => !active.has(name)), "contract ignored storage keys");
  const home = "/contract-fixture-home", defaults = loadConf({ HOME: home }, { text: "" });
  assert.ok(defaults.valid, "storage runtime defaults are valid");
  for (const [name, value] of settings) {
    const field = Object.hasOwn(defaults, name) ? name : name.toLowerCase().replace(/_([a-z])/g, (_, c) => c.toUpperCase());
    assert.ok(Object.hasOwn(defaults, field), `contract storage default field: ${name}`);
    // "none" documents an empty list; list values compare as space-separated text.
    const expanded = value === "none" ? "" : value.replaceAll("${EXTERNAL_VOLUME}", defaults.externalVolume)
      .replaceAll("${EXTERNAL_ROOT}", defaults.externalRoot).replaceAll("$HOME", home);
    const actual = defaults[field] instanceof Set || Array.isArray(defaults[field]) ? [...defaults[field]].join(" ") : String(defaults[field]);
    assert.equal(expanded, actual, `contract storage default: ${name}`);
  }

  const reads = new Set();
  for (const [name, code] of Object.entries(files)) {
    const shell = !name.endsWith(".mjs");
    for (const input of shell ? shellReads(code) : jsReads(code)) reads.add(input);
    if (!shell) for (const [, index] of uncomment(code).matchAll(/(?<![\w.$/"'])(?:process\.)?env\s*\[\s*([^\]]+)\s*\]/g)) {
      assert.ok(/^["'][A-Za-z_][A-Za-z_0-9]*["']$/.test(index.trim()) || (name === "runtime/lib/report.mjs" && index.trim() === "name"),
        `untracked dynamic environment read: ${name} [${index.trim()}]`);
    }
  }
  const cacheList = files["runtime/lib/report.mjs"].match(/const CACHE_VARIABLES = \[([\s\S]*?)\]/);
  assert.ok(cacheList, "runtime cache variable inventory");
  for (const name of tokens(cacheList[1], /"([A-Za-z_][A-Za-z_0-9]*)"/g)) reads.add(name);
  // These are shell locals, values that the shell itself provides, and fault-injection controls, not user settings.
  const nonUser = new Set(["n", "node", "path_node", "major", "minor", "src", "rt", "c", "d", "self", "real", "candidates",
    "ZSH_VERSION", "EUID", "DEV_STORAGE_VOLUME_TEST", "CLEAN_DEV_COLIMA", "CLEAN_DEV_PROBE_RETRY_MS", "CLEAN_DEV_HOOK_WAIT_MS",
    "CLEAN_DEV_TEST_STATFS_TYPE", "CLEAN_DEV_TEST_STOP_AT"]);
  const variables = new Set(table(text, "User variables", 2).map(([name]) => name));
  const exports = new Set(table(text, "Routing exports", 2).map(([name]) => name));
  for (const name of reads) {
    if (name.startsWith("__") || nonUser.has(name) || accepted.has(name)) continue;
    assert.ok(variables.has(name) || exports.has(name), `contract user variables: undocumented ${name}`);
  }
  for (const name of variables) assert.ok(reads.has(name), `contract user variables: unread ${name}`);
}

test("contract user variables and storage settings follow source reads", () => {
  checkInputContract(source(), packageSources());
});

test("contract storage path defaults agree with a fixture shell", () => {
  const s = fixture(), files = packageSources(), shell = files["machine/env.zsh"];
  fs.unlinkSync(s.config);
  const marker = "\n__cd_host drop", end = shell.lastIndexOf(marker);
  assert.ok(end >= 0, "shell storage capture point");
  const start = shell.indexOf("# The runtime computes dependent defaults");
  const names = [...activePolicyKeys(files, policyKeys(files))].filter((name) => shellPolicyReads(shell.slice(start)).includes(name));
  assert.ok(names.includes("LAB_ROOT") && names.includes("DEV_EXTERNAL"), names.join());
  assert.deepEqual(shellReads(shell).filter((name) => policyKeys(files).has(name)), [], "the ordinary names of the host are never read as policy");
  const capture = `\nprintf '%s\\n' ${names.map((name) => `"$__cd_c_${name}"`).join(" ")}\n`;
  const file = mk(path.join(s.root, "capture-env.zsh"), shell.slice(0, end) + capture + shell.slice(end));
  const run = spawnSync("/bin/zsh", ["-f", file], {
    cwd: s.root, env: { ...s.env, DEV_ENV_INSPECT_ONLY: "1" }, encoding: "utf8", timeout: 15000
  });
  assert.equal(run.status, 0, run.stderr);
  const defaults = loadConf({ HOME: s.home }, { text: "" });
  const values = names.map((name) => defaults[name.toLowerCase().replace(/_([a-z])/g, (_, c) => c.toUpperCase())]);
  assert.deepEqual(run.stdout.trimEnd().split("\n"), values, "contract shell storage defaults");
});

test("contract input inventory rejects missing and unread entries", () => {
  const text = source(), files = packageSources();
  const reject = (label, fn, diagnostic) => assert.throws(fn, (error) => {
    assert.match(error.message, diagnostic);
    console.log(`negative ${label}: ${error.message.split("\n")[0]}`);
    return true;
  });
  reject("new user variable", () => checkInputContract(text, { ...files, "install.sh": files["install.sh"] + '\n: "${CLEAN_DEV_FUTURE:-}"\n' }), /undocumented CLEAN_DEV_FUTURE/);
  reject("bracket user variable", () => checkInputContract(text, { ...files, "installer.mjs": files["installer.mjs"] + '\nprocess.env["CLEAN_DEV_FUTURE"];\n' }), /undocumented CLEAN_DEV_FUTURE/);
  reject("destructured user variable", () => checkInputContract(text, { ...files, "installer.mjs": files["installer.mjs"] + '\nconst { CLEAN_DEV_FUTURE: future } = process.env;\n' }), /undocumented CLEAN_DEV_FUTURE/);
  reject("dynamic user variable", () => checkInputContract(text, { ...files, "installer.mjs": files["installer.mjs"] + '\nenv[untracked];\n' }), /untracked dynamic environment read/);
  reject("unread user variable", () => checkInputContract(text.replace("| CLEAN_DEV_NODE |", "| CLEAN_DEV_MISSING | Unused. |\n| CLEAN_DEV_NODE |"), files), /unread CLEAN_DEV_MISSING/);
  reject("new storage read", () => checkInputContract(text, { ...files, "runtime/lib/hook.mjs": files["runtime/lib/hook.mjs"] + "\nconf.BIG_DOWNLOAD_GB;\n" }), /undocumented BIG_DOWNLOAD_GB/);
  reject("aliased storage read", () => checkInputContract(text, { ...files, "runtime/lib/hook.mjs": files["runtime/lib/hook.mjs"] + "\npolicy.BIG_DOWNLOAD_GB;\n" }), /undocumented BIG_DOWNLOAD_GB/);
  reject("unknown storage read", () => checkInputContract(text, { ...files, "runtime/lib/conf.mjs": files["runtime/lib/conf.mjs"].replace("const v = parsed.values;", 'const v = parsed.values; if (v["FUTURE_STORAGE"]) warnings.push("future");') }), /undocumented FUTURE_STORAGE/);
  reject("unread storage key", () => checkInputContract(text.replace("| MODELS_ROOT | /Volumes/${EXTERNAL_VOLUME}/models |", "| MISSING_ROOT | none | Unused. |\n| MODELS_ROOT | /Volumes/${EXTERNAL_VOLUME}/models |"), files), /unread MISSING_ROOT/);
  reject("extra ignored key", () => checkInputContract(text.replace("### Ignored\n", "### Ignored\n`MISSING_STORAGE` "), files), /contract ignored storage keys/);
  reject("storage default", () => checkInputContract(text.replace("| MODELS_ROOT | /Volumes/${EXTERNAL_VOLUME}/models |", "| MODELS_ROOT | /Volumes/${EXTERNAL_VOLUME}/modelz |"), files), /contract storage default: MODELS_ROOT/);
});

// Parser boundary tests also make accidental table/fence omissions fail clearly.
test("contract parser delimiters and malformed input", () => {
  const minimal = "## A\n```text\nhello\n```\n\n| Name | Value |\n| --- | --- |\n| one | two |\n";
  assert.equal(fence(minimal.replaceAll("\n", "\r\n"), "A"), "hello\n");
  assert.deepEqual(table(minimal, "A", 2), [["one", "two"]]);
  for (const broken of [minimal.replace("## A", "## B"), minimal + minimal,
    minimal.replace("```\n\n", "\n\n")]) assert.throws(() => fence(broken, "A"));
  for (const broken of [minimal.replace("| one | two |", "| one | |"), minimal + "| one | other |\n",
    minimal.replace("| one | two |", "| one | two | extra |"), minimal.replace("| --- | --- |", "| x | y |")]) assert.throws(() => table(broken, "A", 2));
  console.log("negative parser: rejected missing/duplicate sections, open fence, empty/extra cells, duplicate row and bad separator");
});

test("contract CLI usage and option inventory", () => {
  const s = fixture(), text = source();
  for (const args of [[], ["help"], ["--help"], ["-h"], ["unknown", "--write", "--help"]]) {
    const run = cli(s, args);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, fence(text, "CLI usage"), "contract CLI usage");
  }
  const run = installer(s, ["--help"]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, fence(text, "Installer usage"), "contract installer usage");
  const cliSource = fs.readFileSync(path.join(plugin, "runtime/bin/clean-development.mjs"), "utf8");
  const installSource = fs.readFileSync(path.join(plugin, "installer.mjs"), "utf8");
  const flags = (s) => new Set(s.match(/--[a-z][a-z-]*|(?<!\w)-h\b/g));
  equalSet(flags(cliSource), flags(section(text, "CLI usage")), "contract CLI flags");
  const installerCases = [...installSource.matchAll(/case "(-[^\"]+)":/g)].map((m) => m[1]);
  equalSet(new Set(installerCases), flags(section(text, "Installer usage")), "contract installer flags");
  const dir = path.join(s.cwd, "-directory"); fs.mkdirSync(dir);
  assert.equal(cli(s, ["init", "--", "-directory"]).status, 0);
});

test("contract exit codes and their causes from success, failure and retry fixture runs", () => {
  const s = fixture(), codes = new Set(), causes = entries("Exit codes");
  // cause: the words in the table that promise this result, so that a code cannot be documented with another meaning.
  const expect = (run, code, cause, message) => {
    assert.equal(run.status, code, run.stdout + run.stderr);
    if (message) assert.match(run.stderr + run.stdout, message);
    assert.ok(causes[code]?.includes(cause), `contract exit codes: ${code} does not say "${cause}"`);
    codes.add(String(run.status));
  };
  expect(cli(s, ["version"]), 0, "Successful operation");
  expect(cli(s, ["help"]), 0, "help");
  s.env = routed(s);
  expect(cli(s, ["report", "--check"]), 0, "Successful operation");
  const normal = s.env.npm_config_cache;
  s.env.npm_config_cache = path.join(s.home, "escaped");
  expect(cli(s, ["report", "--check"]), 1, "report check with a routing", /outside root/);
  expect(cli(s, ["report"]), 0, "full report");
  s.env.npm_config_cache = normal;
  expect(cli(s, ["report", "--check"]), 0, "Successful operation");
  const policy = fs.readFileSync(s.config);
  fs.writeFileSync(s.config, "UNKNOWN_KEY=1\n");
  expect(cli(s, ["report", "--check"]), 1, "policy problem", /unknown policy key/);
  for (const args of [["cleanup"], ["cleanup", "--apply", "wrong"], ["layout", "--check"], ["layout", "--write-readmes"]])
    expect(cli(s, args), 2, "invalid policy or layout for cleanup and layout", /invalid storage policy/);
  fs.writeFileSync(s.config, `${policy}DEV_LAYOUT="source unknown Code"\n`);
  expect(cli(s, ["report", "--check"]), 1, "policy problem", /layout class of source/);
  expect(cli(s, ["cleanup"]), 2, "invalid policy or layout for cleanup and layout", /invalid layout/);
  fs.writeFileSync(s.config, `${policy}DEV_LAYOUT="source keep Code"\n`);
  expect(cli(s, ["layout", "--check"]), 1, "layout check", /unknown-entry|not in the layout/);
  const readme = mk(path.join(s.home, "dev/README.md"), "written by hand\n");
  expect(cli(s, ["layout", "--write-readmes"]), 1, "README or dev root was left alone", /content of its own/);
  assert.equal(fs.readFileSync(readme, "utf8"), "written by hand\n");
  fs.unlinkSync(s.config);
  expect(cli(s, ["cleanup", "--apply", "wrong"]), 3, "a missing or empty storage.conf", /is missing or has no settings/);
  fs.writeFileSync(s.config, policy);
  expect(cli(s, ["lanes", "--check"]), 1, "lanes check", /no \.clean-development\.json/);
  expect(cli(s, ["init", "--write"]), 0, "Successful operation");
  const file = path.join(s.cwd, ".clean-development.json"), before = fs.readFileSync(file);
  expect(cli(s, ["init", "--write"]), 1, "init kept an existing file", /exists; retaining/);
  assert.deepEqual(fs.readFileSync(file), before);
  fs.writeFileSync(file, "{bad");
  for (const args of [["init"], ["init", "--write"]]) expect(cli(s, args), 1, "the file is not valid", /is not valid/);
  for (const [args, cause] of [[["unknown"], "Unknown command"], [["version", "--unknown"], "invalid arguments"], [["cleanup", "--project"], "invalid arguments"],
    [["cleanup", "--skip", "1"], "invalid arguments"], [["init", path.join(s.root, "absent")], "a folder for init or lanes that does not exist"],
    [["lanes", "--project", path.join(s.root, "absent")], "a folder for init or lanes that does not exist"]]) expect(cli(s, args), 2, cause);
  expect(cli(s, ["cleanup", "--apply"]), 3, "a missing list ID", /needs a list id/);
  expect(cli(s, ["cleanup", "--apply", "wrong"]), 3, "a rescan with another ID", /list changed or id does not match/);
  const hurried = { ...s, env: { ...s.env, CLEAN_DEV_CLEANUP_BUDGET_S: "0" } };
  expect(cli(hurried, ["cleanup"]), 0, "an incomplete preview", /incomplete: time budget reached/);
  expect(cli(hurried, ["cleanup", "--apply", "wrong"]), 3, "an incomplete rescan", /rescan incomplete/);
  // A lock that another run holds passes by itself; one that cannot be taken does not, so it has another code.
  const heldLockf = mk(path.join(s.root, "held-lockf"), "#!/bin/sh\nexit 75\n");
  fs.chmodSync(heldLockf, 0o755);
  for (const command of ["cleanup", "report"]) {
    expect(cli({ ...s, env: { ...s.env, CLEAN_DEV_LOCKF: heldLockf } }, [command]), 75, "another cleanup or full report holds the scan lock",
      /^clean-development: busy: another run holds .*scan\.lock$/m);
    expect(cli({ ...s, env: { ...s.env, CLEAN_DEV_LOCKF: path.join(s.root, "absent") } }, [command]), 2, "a scan lock that cannot be taken", /refusing to run unlocked/);
  }
  const moving = cleanupFixture(), list = json(cli(moving, ["cleanup", "--json"]));
  moving.env.CONTRACT_FAIL_MOVE = moving.candidate;
  expect(cli(moving, ["cleanup", "--apply", list.id, "--json"]), 1, "Cleanup apply had an item or manifest failure", /EXDEV/);
  delete moving.env.CONTRACT_FAIL_MOVE;
  expect(cli(moving, ["cleanup", "--apply", list.id, "--json"]), 0, "Successful operation");
  expect(hook(s, "stop", "claude"), 0, "Every hook event");
  expect(installer(s, ["--rollback"]), 2, "Installer: option errors only", /needs a transaction ID/);
  expect(installer(s, ["--harness", "other"]), 2, "Installer: option errors only", /--harness needs claude or codex/);
  expect(installer(s, ["--rollback", "missing"]), 1, "Installer: any refusal", /no committed transaction/);
  expect(installer(s, ["--recover", "missing"]), 1, "Installer: any refusal", /no unfinished transaction/);
  // Relocate only system Node candidates in fixture copies; never hide or change host tools.
  const quote = (v) => "'" + v.replaceAll("'", "'\\''") + "'";
  for (const name of ["clean-development", "cd-hook"]) {
    const launcher = fs.readFileSync(path.join(plugin, "runtime/bin", name), "utf8")
      .replaceAll("/opt/homebrew/bin/node", quote(path.join(s.root, "missing-homebrew-node")))
      .replaceAll("/usr/local/bin/node", quote(path.join(s.root, "missing-local-node")));
    mk(path.join(s.root, "launchers", name), launcher);
  }
  for (const [name, args, code, cause] of [["clean-development", ["version"], 127, "found no supported Node.js"], ["cd-hook", ["session-start", "claude"], 0, "Every hook event"]]) {
    const run = spawnSync("/bin/sh", [path.join(s.root, "launchers", name), ...args], {
      cwd: s.root, env: { HOME: s.home, PATH: path.join(s.root, "no-node-on-path") }, encoding: "utf8", timeout: 15000
    });
    expect(run, code, cause, /Node.js 22.0 or later not found/);
  }
  // The suite may run as root in a container; install.sh refuses that first, so the fixture answers for another user.
  const id = mk(path.join(s.root, "stand-in/id"), "#!/bin/sh\necho 501\n");
  fs.chmodSync(id, 0o755);
  expect(spawnSync("/bin/sh", [path.join(plugin, "install.sh"), "--help"], {
    cwd: s.root, env: { ...s.env, PATH: `${path.dirname(id)}:/usr/bin:/bin`, CLEAN_DEV_NODE: path.join(s.root, "missing-node") }, encoding: "utf8", timeout: 15000
  }), 1, "no supported Node.js", /CLEAN_DEV_NODE is not executable/);
  equalSet(codes, Object.keys(causes), "contract exit codes");
});

test("contract report JSON includes all populated and unavailable branches", () => {
  const samples = { report: [], drive: [], measurement: [], sessions: [], routing: [], home: [] };
  for (const mounted of [true, false]) {
    const s = fixture(mounted);
    if (!mounted) {
      // A known cache folder that holds a storage root, and one that is a link.
      fs.appendFileSync(s.config, "INTERNAL_ROOT=$HOME/.cache/clean-development\n");
      mk(path.join(s.root, "elsewhere/package"));
      fs.mkdirSync(path.join(s.home, "Library/Caches"), { recursive: true });
      fs.symlinkSync(path.join(s.root, "elsewhere"), path.join(s.home, "Library/Caches/pip"));
    }
    s.env = routed(s);
    fs.mkdirSync(path.join(s.env.DEVCACHE, "scratch/c-0123456789ab"), { recursive: true });
    mk(path.join(s.home, ".npm/cache"));
    mk(path.join(s.home, "dev/machine/state/clean-development/homes.txt"),
      `home ${s.home}/current claude ${VERSION} 123456abcdef 234567abcdef running-older\n`+
      `home ${s.home}/behind codex 0.7.1 - -\n`);
    s.env.npm_config_cache = path.join(s.home, "escaped");
    // In internal mode the absent external root supplies the error measurement shape.
    const before = snapshot(s.root);
    for (const [args, env] of [[["report", "--json"], {}], [["report", "--json"], { CLEAN_DEV_REPORT_BUDGET_S: "0" }], [["report", "--json", "--check"], {}]]) {
      const result = json(cli({ ...s, env: { ...s.env, ...env } }, args), args.includes("--check") ? 1 : 0);
      if (args.includes("--check")) assert.equal(result.sessions, null); else samples.sessions.push(result.sessions);
      samples.report.push(result); samples.drive.push(...result.drives);
      samples.measurement.push(...result.roots, ...result.caches); samples.routing.push(...result.routing);
      samples.home.push(...result.homes);
      if (args.includes("--check")) for (const name of ["roots", "drives", "caches"]) assert.deepEqual(result[name], []);
    }
    assert.deepEqual(snapshot(s.root), before);
  }
  checkShapes(samples);
});

test("contract cleanup JSON includes preview, move, failure and refusal branches", () => {
  const samples = { preview: [], item: [], apply: [], moved: [], failed: [], volume: [], refused: [] };
  const s = cleanupFixture();
  let result = json(cli(s, ["cleanup", "--json"]));
  samples.preview.push(result); samples.item.push(...result.items);
  assert.equal(result.items.length, 1);
  const before = snapshot(s.root);
  samples.refused.push(json(cli(s, ["cleanup", "--apply", "wrong", "--json"]), 3));
  assert.deepEqual(snapshot(s.root), before);
  for (const skip of ["0", "1,1", "2", "1,"]) assert.equal(cli(s, ["cleanup", "--apply", result.id, "--skip", skip]).status, 2);
  s.env.CONTRACT_FAIL_MOVE = s.candidate;
  const failed = json(cli(s, ["cleanup", "--apply", result.id, "--json"]), 1);
  samples.apply.push(failed); samples.failed.push(...failed.failed);
  delete s.env.CONTRACT_FAIL_MOVE;
  const skipped = json(cli(s, ["cleanup", "--apply", result.id, "--skip", "1", "--json"]));
  assert.deepEqual(skipped.moved, []); samples.apply.push(skipped);
  const moved = json(cli(s, ["cleanup", "--apply", result.id, "--json"]));
  samples.apply.push(moved); samples.moved.push(...moved.moved); samples.volume.push(...moved.volumes);
  assert.equal(moved.moved.length, 1);
  assert.ok(moved.moved[0].destination.startsWith(s.home + "/.Trash/"));
  assert.ok(fs.existsSync(moved.moved[0].manifest));
  samples.refused.push(json(cli(s, ["cleanup", "--apply", result.id, "--json"]), 3));
  mk(path.join(s.home, "dev/source/broken/.clean-development.json"), "{bad");
  result = json(cli(s, ["cleanup", "--json"]));
  assert.ok(result.skipped.length); samples.preview.push(result);
  // An incomplete preview has no id.
  const incomplete = json(cli({ ...s, env: { ...s.env, CLEAN_DEV_CLEANUP_BUDGET_S: "0" } }, ["cleanup", "--json"]));
  assert.equal(incomplete.id, null); samples.preview.push(incomplete);
  checkShapes(samples);
});

test("contract lanes JSON includes runners, fallbacks and a missing command", () => {
  const s = fixture();
  mk(path.join(s.cwd, ".clean-development.json"), JSON.stringify({ schemaVersion: 2, lanes: {
    test: { host: "linux", cmd: "make test" }, build: { host: "windows", cmd: "make" }, ui: { host: "mac", cmd: "make ui", reason: "needs a screen" } } }));
  mk(path.join(s.home, ".config/clean-development/runners.json"), JSON.stringify({ linux: ["one {project} -- {cmd}", "two"], windows: ["no $HOME"] }));
  const result = json(cli(s, ["lanes", "--json"]));
  assert.deepEqual(result.lanes.map((lane) => [lane.runner, lane.command === null, lane.fallbacks.length]), [[true, false, 1], [false, true, 0], [false, false, 0]]);
  const ok = json(cli(s, ["lanes", "--check", "--json"]));
  fs.unlinkSync(path.join(s.cwd, ".clean-development.json"));
  const none = json(cli(s, ["lanes", "--check", "--json"]), 1);
  checkShapes({ lanes: [result, json(cli(s, ["lanes", "--json"]))], lane: result.lanes, "lanes-check": [ok, none] });
});

test("contract installer preview JSON includes an unfinished transaction and an unreadable receipt", () => {
  const s = fixture(), first = installPackage(plugin, s.env, { dryRun: true });
  assert.equal(first.pending, null);
  const receipt = mk(path.join(s.home, "dev/machine/state/clean-development/installations/2026-01-01T00-00-00-000Z-a/receipt.json"),
    JSON.stringify({ id: "2026-01-01T00-00-00-000Z-a", status: "activating", files: [] }));
  const unfinished = installPackage(plugin, s.env, { dryRun: true });
  assert.equal(unfinished.pending.receipt, receipt);
  assert.match(unfinished.pending.recover, /--recover 2026-01-01T00-00-00-000Z-a$/);
  fs.writeFileSync(receipt, "{bad");
  const unreadable = installPackage(plugin, s.env, { dryRun: true });
  assert.equal(unreadable.pending.recover, null);
  checkShapes({ "install-preview": [first, unfinished, unreadable], pending: [unfinished.pending, unreadable.pending] });
});

test("contract routing export inventory and values in fixture shells", { skip: process.getuid?.() === 0 && "env.zsh creates nothing in a root shell" }, () => {
  const spec = entries("Routing exports"), observed = new Set();
  for (const mounted of [true, false]) for (const agent of [true, false]) {
    const s = fixture(mounted), ids = agent ? { CODEX_THREAD_ID: "019a2b3c-4d5e-7f60-8a9b-c0d1e2f3a4b5" } : {};
    const before = routed(s, ids, false);
    const result = routed(s, ids), R = mounted ? s.ext : s.int, M = path.join(s.home, "dev/machine");
    const key = agent ? "x-c0d1e2f3a4b5" : "shell";
    // zsh adds its own bookkeeping independently of env.zsh.
    for (const name of Object.keys(result)) if (!["PWD", "OLDPWD", "SHLVL", "_"].includes(name) && result[name] !== before[name]) observed.add(name);
    if (Object.hasOwn(result, "TMPDIR")) observed.add("TMPDIR");
    for (const [name, expression] of Object.entries(spec)) {
      if (name === "CLEAN_DEV_SCRATCH" && !agent) { assert.equal(result[name], undefined); continue; }
      let expected;
      switch (name) {
        case "CLEAN_DEV_VERSION": expected = VERSION; break;
        case "CLEAN_DEV_MODE": expected = mounted ? "external" : "internal"; break;
        case "CLEAN_DEV_STAMP": expected = `${mounted ? "external" : "internal"}|${R}|${agent ? key : ""}`; break;
        case "CLEAN_DEV_WORK": expected = mounted ? path.join(s.vol, "dev") : path.join(s.home, "dev/work"); break;
        case "DEV_EXTERNAL": case "DEVDRIVE": expected = path.join(s.vol, "dev"); break;
        case "CLEAN_DEV_LAYOUT_VARS": expected = ""; break;
        case "CLEAN_DEV_SCRATCH": expected = path.join(R, "scratch", key); break;
        case "TMPDIR": expected = agent ? path.join(R, "scratch", key, "tmp") : s.env.TMPDIR.startsWith("/Volumes/")
          ? spawnSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }).stdout.trim() : s.env.TMPDIR; break;
        case "PATH": expected = `${M}/bin:/usr/bin:/bin`; break;
        default: expected = expression.replace(/\bLAB_ROOT\b/g, `${s.vol}/dev/lab`).replace(/\bMODELS_ROOT\b/g, `${s.vol}/models`)
          .replace(/\bEXTERNAL_VOLUME\b/g, "External").replace(/\bH\b/g, s.home).replace(/\bM\b/g, M).replace(/\bR\b/g, R).replace(/\bK\b/g, key);
      }
      assert.equal(result[name], expected, `contract routing ${name}`);
    }
  }
  equalSet(observed, Object.keys(spec), "contract routing exports");
  const s = fixture();
  for (const [id, accepted] of [["KEY1", false], ["12345678901", false], ["maintree0001", true],
    ["é123456789012", false], ["bad/123456789012", false], ["aaaaaaaa-to-be-unset", false],
    ["placeholder-123456789012", false], ["123456789012-STUB", false], ["123456789012_null_id", false],
    ["myplaceholder123", true], ["id-MixedCase123", true], ["123456789012-Stub", true]]) {
    const env = routed(s, { CODEX_THREAD_ID: id });
    assert.equal(!!env.CLEAN_DEV_SCRATCH, accepted, `agent id ${id}`);
    assert.equal(cli({ ...s, env }, ["report", "--check"]).status, 0);
  }
  const id = "019a2b3c-4d5e-7f60-8a9b-c0d1e2f3a4b5";
  assert.equal(routed(s, { CODEX_THREAD_ID: id, CLAUDE_CODE_SESSION_ID: "KEY1" }).CLEAN_DEV_SCRATCH, undefined);
  assert.match(routed(s, { CODEX_THREAD_ID: id, CLAUDE_CODE_SESSION_ID: "" }).CLEAN_DEV_SCRATCH, /x-c0d1e2f3a4b5$/);
  assert.match(routed(s, { CODEX_THREAD_ID: id, CLAUDE_CODE_SESSION_ID: id }).CLEAN_DEV_SCRATCH, /c-c0d1e2f3a4b5$/);
  const before = snapshot(s.root);
  routed(s, { DEV_ENV_INSPECT_ONLY: "1", CODEX_THREAD_ID: "inspect123456789" });
  assert.deepEqual(snapshot(s.root), before);
});

test("contract schema keys and types for both project versions", () => {
  const schema = JSON.parse(fs.readFileSync(path.join(plugin, "schemas/project-config.schema.json")));
  const rows = table(source(), "Project schema", 3);
  equalSet(schema.oneOf.map((s) => String(s.properties.schemaVersion.const)), ["1", "2"], "contract schema versions");
  for (const branch of schema.oneOf) {
    const version = String(branch.properties.schemaVersion.const);
    assert.equal(branch.type, "object"); assert.equal(branch.additionalProperties, false);
    assert.deepEqual(branch.required, ["schemaVersion"]);
    const expected = Object.fromEntries(rows.filter(([v]) => v === "both" || v === version).map(([, key, type]) => [key, type]));
    const actual = Object.fromEntries(Object.entries(branch.properties).map(([key, p]) => [key,
      p.const !== undefined ? "integer (const 1 or 2 matching version)" : p.type === "array" ? `array of ${p.items.type}` : p.type || "any"]));
    assert.deepEqual(actual, expected, `contract schema v${version}`);
  }
});

test("contract hook command, envelope and context branches", () => {
  const command = fence(source(), "Hook command").trim();
  for (const harness of ["claude", "codex"]) {
    const fragment = JSON.parse(fs.readFileSync(path.join(plugin, `fragments/${harness}-hooks.json`)));
    assert.deepEqual(Object.keys(fragment.hooks), ["SessionStart"]);
    const [group] = fragment.hooks.SessionStart, [handler] = group.hooks;
    assert.deepEqual([fragment.hooks.SessionStart.length, group.hooks.length], [1, 1]);
    // Open sessions keep the command they started with, so it may not name a version.
    assert.ok(handler.command.startsWith('"$HOME/dev/machine/runtime/clean-development/active/bin/cd-hook" '), handler.command);
    assert.equal(handler.command, command.replace("<claude|codex>", harness), "contract hook command");
    assert.equal(handler.timeout, 30); assert.equal(group.matcher, "startup|resume|clear|compact|fork");
    const s = fixture(), before = snapshot(s.root);
    for (const event of ["stop", "session-end", "unknown"]) {
      const result = hook(s, event, harness); assert.equal(result.status, 0); assert.equal(result.stdout, "");
    }
    const result = hook(s, "session-start", harness), data = json(result);
    assert.equal(result.stdout.trim().split("\n").length, 1);
    equalSet(Object.keys(data), ["hookSpecificOutput"], "hook envelope");
    equalSet(Object.keys(data.hookSpecificOutput), ["hookEventName", "additionalContext"], "hook output");
    assert.equal(data.hookSpecificOutput.hookEventName, "SessionStart");
    assert.equal(fence(source(), "Hook context").trim(), "clean-development: mode=<mode>; root=<root>; free=<N GiB|Unavailable>");
    assert.match(data.hookSpecificOutput.additionalContext, new RegExp(`^clean-development: mode=internal; root=${s.int.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}; free=(?:[0-9.]+ GiB|Unavailable)$`));
    assert.deepEqual(snapshot(s.root), before);
    fs.appendFileSync(s.config, "\nINTERNAL_MIN_FREE_GB=999999999\n");
    // Low space adds no cleanup offer: every chat would act on it at once.
    assert.doesNotMatch(json(hook(s, "session-start", harness)).hookSpecificOutput.additionalContext, /cleanup available/);
    fs.writeFileSync(s.config, "INVALID_KEY=1\n");
    assert.match(json(hook(s, "session-start", harness)).hookSpecificOutput.additionalContext, /; storage\.conf is invalid, external storage disabled: run clean-development report --check$/);
    assert.equal(json(hook({ ...s, env: { ...s.env, HOME: "/" } }, "session-start", harness)).hookSpecificOutput.additionalContext, "clean-development: storage context unavailable");
  }
});

test("contract install layout, records, locks and rollback paths", { skip: process.platform !== "darwin" && "Installer locks require Darwin APFS" }, () => {
  // A folder on the way may have the name of a placeholder: the temporary folder of a Mac is called T.
  const s = fixture(false, "V/T/F/I"), spec = entries("Install layout"), M = path.join(s.home, "dev/machine");
  // So the placeholders are filled in before H and M become real paths.
  const at = (name, ids = {}) => {
    assert.ok(spec[name], `contract install entry: ${name}`);
    return spec[name].replace(/\b[VTFI]\b/g, (key) => ({ V: VERSION, ...ids })[key] ?? key)
      .replace(/^H(?=\/|$)/, () => s.home).replace(/^M(?=\/|$)/, () => M);
  };
  const parent = path.join(s.root, "source"), src = path.join(parent, "clean-development");
  fs.mkdirSync(parent); fs.mkdirSync(src);
  // A fixture package excludes host sidecars, then declares every optional target explicitly.
  for (const name of ["runtime", "machine", "scripts", "fragments"]) fs.cpSync(path.join(plugin, name), path.join(src, name), { recursive: true });
  for (const name of ["installer.mjs", "install-lock.mjs"]) fs.copyFileSync(path.join(plugin, name), path.join(src, name));
  const sidecars = ["machine/env.private.zsh", "machine/clean-env-allow.list", "machine/clean-development/codex-homes.list",
    "machine/clean-development/claude-settings.list", "machine/clean-development/claude-profiles.list", "clean-development/machine/colima"];
  for (const relative of sidecars.filter((p) => !p.endsWith("/colima"))) fs.chmodSync(mk(path.join(parent, relative), "# fixture\n"), 0o600);
  fs.chmodSync(mk(path.join(parent, ".clean-development-private-sidecars.json"), JSON.stringify({ schemaVersion: 1, sidecars })), 0o600);
  fs.unlinkSync(s.config); // Exercise the source-policy installation path too, in internal mode only.
  for (const harness of ["claude", "codex"]) fs.mkdirSync(path.dirname(at(harness)), { recursive: true }); // a hook goes only where the harness has its folder
  mk(at("cli"), "previous launcher\n");
  let staged, held;
  const installed = installPackage(src, s.env, { config: true, onPhase: (phase) => {
    if (phase === "staged") {
      staged = fs.readdirSync(path.dirname(at("release"))).find((name) => name.includes(".installing-"));
      held = fs.existsSync(at("install-lock"));
    }
  } });
  const receipt = JSON.parse(fs.readFileSync(installed.receipt)), T = receipt.id;
  assert.equal(installed.runtime, at("release"), "contract release path");
  for (const entry of ["rollback-installer", "rollback-lock-module"]) {
    assert.ok(fs.existsSync(at(entry)), `contract installed ${entry}`);
    assert.ok(fs.statSync(at(entry)).isFile(), `contract installed ${entry}`);
  }
  assert.equal(installed.receipt, at("receipt", { T }), "contract receipt path");
  assert.equal(installed.rollbackRecord, at("record", { T, F: "none" }), "contract rollback path");
  assert.equal(path.join(path.dirname(installed.runtime), staged), at("staging", { T }), "contract staging path");
  assert.ok(held); assert.equal(fs.existsSync(at("install-lock")), false);
  const targets = ["cli", "hook", "environment", "policy", "claude", "codex", ...Object.keys(spec).filter((name) => name.startsWith("optional-"))];
  equalSet(installed.files, targets.map((name) => at(name)), "contract activation paths");
  for (const target of targets) assert.ok(fs.statSync(at(target)).isFile(), `contract installed ${target}`);
  assert.ok(fs.existsSync(at("backup", { T, I: "0" })));
  assert.ok(fs.lstatSync(path.dirname(path.dirname(at("hook")))).isDirectory());
  assert.ok(fs.readFileSync(at("hook"), "utf8").includes(`rt='${at("release")}'`));
  for (const sub of ["deps", "builds", "scratch"]) assert.ok(fs.statSync(path.join(s.int, sub)).isDirectory());
  const recordText = fs.readFileSync(installed.rollbackRecord, "utf8");
  assert.match(recordText, /Source commit: unavailable \(source is not a Git checkout\)/);
  assert.ok(recordText.includes(`'${at("rollback-installer")}' --rollback '${T}'`));
  const again = installPackage(src, s.env, { config: true, recordDir: path.join(s.root, "custom-records") });
  assert.equal(path.dirname(again.rollbackRecord), path.join(s.root, "custom-records"));
  assert.notEqual(installed.receipt, again.receipt);
  // Check the guard/log location while a deliberately stranded dead legacy lock is recovered.
  mk(at("install-lock"), JSON.stringify({ pid: 2147483647, token: "contract-dead-owner", acquiredAt: new Date().toISOString() }));
  const run = spawnSync(process.execPath, [path.join(src, "installer.mjs"), "--rollback", JSON.parse(fs.readFileSync(again.receipt)).id], {
    cwd: s.root, env: s.env, encoding: "utf8", timeout: 30000
  });
  assert.equal(run.status, 0, run.stderr); assert.match(run.stderr, /install.lock recovered explicitly/);
  checkShapes({ install: [installed, again], recovery: [JSON.parse(run.stdout)] });
  assert.ok(fs.existsSync(at("log"))); assert.equal(fs.existsSync(at("recovery-lock")), false);
  const retry = spawnSync(process.execPath, [path.join(src, "installer.mjs"), "--rollback", JSON.parse(fs.readFileSync(again.receipt)).id], {
    cwd: s.root, env: s.env, encoding: "utf8", timeout: 30000
  });
  assert.equal(retry.status, 1); assert.match(retry.stderr, /no committed transaction/);
});

test("contract negative fixture copies reject each kind of drift", async () => {
  const mutations = [
    ["CLI usage", "  version\n", "  changed-version\n", "CLI usage"],
    ["exit codes", "| 3 | Cleanup", "| 4 | Cleanup", "exit codes"],
    ["exit codes", "| 75 | Busy: another cleanup or full report holds the scan lock;", "| 75 | The scan lock cannot be taken;", "exit codes: 75 does not say"],
    ["report JSON", "| report | mode,", "| report | renamed_mode,", "JSON report: unexpected mode"],
    ["report JSON", "sessions, homes, warnings, errors |", "sessions, warnings, errors |", "JSON report: unexpected homes"],
    ["report JSON", "| home | path,", "| home | renamed_path,", "JSON home: unexpected path"],
    ["cleanup JSON", "| preview | mode,", "| preview | renamed_mode,", "JSON preview: unexpected mode"],
    ["lanes JSON", "| lane | name,", "| lane | renamed_name,", "JSON lane: unexpected name"],
    ["installer preview JSON", "| pending | id,", "| pending | renamed_id,", "JSON pending: unexpected id"],
    ["routing export", "| DEVCACHE | R |", "| RENAMED_CACHE | R |", "routing RENAMED_CACHE"],
    ["schema keys", "| 2 | heavy |", "| 2 | renamed_heavy |", "schema v2"],
    ["hook command", "cd-hook\" session-start <", "cd-hook\" renamed-start <", "hook command"],
    ["install layout", "| cli | M/bin/clean-development |", "| cli | M/bin/renamed-cli |", "activation paths"],
    ["install layout", "| rollback-lock-module | M/runtime/clean-development/V/install-lock.mjs |",
      "| rollback-lock-module | M/runtime/clean-development/V/missing-lock.mjs |", "contract installed rollback-lock-module"]
  ];
  const check = async ([pattern, from, to, diagnostic]) => {
    if (pattern === "install layout" && process.platform !== "darwin") return;
    if (pattern === "routing export" && process.getuid?.() === 0) return; // that test is skipped as root
    const s = fixture(), original = source();
    assert.ok(original.includes(from), `mutation anchor: ${pattern}`);
    const file = mk(path.join(s.root, "CONTRACT.md"), original.replace(from, to));
    const childEnv = { ...process.env, CLEAN_DEV_CONTRACT_FILE: file };
    delete childEnv.NODE_TEST_CONTEXT; // A fresh test runner, not Node's inherited child-test context.
    const run = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--test", `--test-name-pattern=contract ${pattern}`, self], {
        cwd: s.root, env: childEnv, stdio: ["ignore", "pipe", "pipe"], timeout: 90000
      });
      let stdout = "", stderr = "";
      child.stdout.setEncoding("utf8").on("data", (data) => { stdout += data; });
      child.stderr.setEncoding("utf8").on("data", (data) => { stderr += data; });
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, stdout, stderr }));
    });
    assert.equal(run.status, 1, `negative ${pattern}: expected test failure\n${run.stdout}\n${run.stderr}`);
    assert.ok(run.stdout.includes(diagnostic), `negative ${pattern}: wrong failure\n${run.stdout}`);
    console.log(`negative drift ${pattern}: exit ${run.status}; ${diagnostic}`);
  };
  // Each mutation has a fixture of its own and runs in a process of its own, so a few run at a time.
  const queue = [...mutations];
  await Promise.all(Array.from({ length: 4 }, async () => { while (queue.length) await check(queue.shift()); }));
});

const guard = (s, ...args) => spawnSync(process.execPath, [path.join(plugin, "scripts/check-standalone.mjs"), ...args], {
  cwd: s.root, env: s.env, encoding: "utf8", timeout: 15000
});
// A package of the required documents only, with this contract. The parent folder is no repository.
function guardFixture() {
  const s = fixture(), top = path.join(s.root, "outer"), root = path.join(top, "clean-development");
  for (const name of ["README.md", "AGENTS.md", "CONTRIBUTING.md"]) mk(path.join(root, name), "# Text\n");
  mk(path.join(root, "CONTRACT.md"), source());
  return { s, top, root };
}

test("contract and every other file pass the standalone guard, which refuses each of its forms", () => {
  const { s, root } = guardFixture(), good = guard(s, root);
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /ok \(4 files\)/);
  const forms = [["source-path", "cd ~/dev/source/thing"], ["package-prefix", "see clean-development/docs/usage.md"],
    ["marketplace-manifest", "edit marketplace.json"], ["root-bin-path", "run `bin/tool`"], ["mirror-claim", "This is mirrored from elsewhere"],
    ["person", "decided by G, later"], ["private-tool", "hostman-run x"], ["private-tool", "win-run x"], ["private-tool", "The monorepo installer copies it"]];
  const lines = forms.map(([, line]) => line).join("\n");
  // Not only documents: scripts, policies and the skill ship as well. One run names every line that it refuses.
  const expected = [], restore = [];
  for (const name of ["CONTRACT.md", "machine/storage.conf", "runtime/lib/x.mjs", "skills/clean-development/SKILL.md"]) {
    const file = path.join(root, name), before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    mk(file, `${before ?? ""}\n${lines}\n`);
    const first = (before ?? "").split("\n").length + 1;
    forms.forEach(([form], i) => expected.push(`${name}:${first + i}: ${form}`));
    restore.push(() => { if (before === null) fs.unlinkSync(file); else fs.writeFileSync(file, before); });
  }
  const bad = guard(s, root), [head, ...found] = bad.stderr.trimEnd().split("\n");
  assert.equal(bad.status, 1, bad.stderr);
  assert.equal(head, `check-standalone: ${expected.length} problem(s)`);
  equalSet(found.map((line) => line.split(": ").slice(0, 2).join(": ")), expected, "refused lines");
  restore.forEach((undo) => undo());
  mk(path.join(root, "test/x.mjs"), lines);
  assert.equal(guard(s, root).status, 0, "the forms in a test");
  // The folder of all checkouts is a rule of cleanup, not somebody's path.
  mk(path.join(root, "docs/x.md"), "Repositories lie in ~/dev/source, or elsewhere.\n");
  assert.equal(guard(s, root).status, 0);
  const required = ["README.md", "AGENTS.md", "CONTRIBUTING.md", "CONTRACT.md"];
  for (const name of required) fs.unlinkSync(path.join(root, name));
  const missing = guard(s, root);
  assert.equal(missing.status, 1);
  for (const name of required) assert.ok(missing.stderr.includes(`${name}: missing`), name);
});

test("the standalone guard reads a containing repository only when it is asked to", () => {
  const { s, top, root } = guardFixture();
  mk(path.join(top, "README.md"), "The public copy is mirrored from here.\n");
  mk(path.join(top, "docs/restore.md"), "Mirrored to the public copy.\n");
  mk(path.join(top, ".claude-plugin", "marketplace.json"), JSON.stringify({ name: "example-private" }));
  fs.appendFileSync(path.join(root, "CONTRACT.md"), "\nprivate example-private reference\n");
  assert.equal(guard(s, root).status, 0);
  const asked = guard(s, root, "--containing-repository");
  assert.equal(asked.status, 1);
  assert.match(asked.stderr, /^CONTRACT\.md:\d+: private-marketplace: /m);
  assert.match(asked.stderr, /^README\.md:1: mirror-claim: /m);
  assert.doesNotMatch(asked.stderr, /restore\.md/);
  assert.match(guard(s, root, "--containing-repository", "docs/restore.md", "absent.md").stderr, /^docs\/restore\.md:1: mirror-claim: [^]*^/m);
  assert.match(guard(s, root, "--containing-repository", "absent.md").stderr, /^absent\.md: missing/m);
  assert.equal(guard(s, root, "--other").status, 2);
});

test("contract layout JSON includes checked and skipped roots, findings, info and notes", () => {
  const s = fixture(false);
  fs.appendFileSync(s.config, ['DEV_LAYOUT="source keep Code"', 'DEV_EXTERNAL_LAYOUT="lab keep Lab"', ""].join("\n"));
  fs.mkdirSync(path.join(s.home, "dev/source"), { recursive: true });
  fs.symlinkSync(path.join(s.home, "dev/source"), path.join(s.home, "dev/source-link"));
  const result = json(cli(s, ["layout", "--check", "--json"]), 1);
  assert.ok(result.notes.length && result.info.length && result.findings.length);
  assert.deepEqual(result.roots.map((r) => r.checked), [true, false]);
  checkShapes({ layout: [result], "layout-root": result.roots, "layout-finding": [...result.findings, ...result.info] });
});
