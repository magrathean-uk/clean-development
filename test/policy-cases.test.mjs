// One table of storage policies for both readers. Each row goes through loadConf(), context(), zsh and Bash, so that the
// shells and the command never send caches or work to different places. A new policy rule gets a row here.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { mk, plugin, sim } from "./helpers.mjs";
import { loadConf } from "../runtime/lib/conf.mjs";
import { context, VOLUME_ID_FILE } from "../runtime/lib/storage.mjs";

const ENV_ZSH = path.join(plugin, "machine", "env.zsh");
const SHELLS = ["/bin/zsh", "/bin/bash"];
const ID = "3F2504E0-4F89-11D3-9A0C-0305E82C3301";
// Shells that run at the same time finish sooner; the wait is long, because a loaded machine starts them slowly.
const shellRun = (shell, args, options) => new Promise((resolve, reject) => {
  const child = spawn(shell, args, { ...options, stdio: ["ignore", "pipe", "pipe"], timeout: 30000 });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", (data) => { stdout += data; });
  child.stderr.setEncoding("utf8").on("data", (data) => { stderr += data; });
  child.on("error", reject).on("close", (status, signal) => resolve({ status, signal, stdout, stderr }));
});
const sourced = async (s, shell, script) => {
  const r = await shellRun(shell, ["-c", `. "$1"; ${script}`, "fixture", ENV_ZSH], { cwd: s.root, env: { ...s.env, DEV_ENV_INSPECT_ONLY: "1" } });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};

// A row changes the sample policy of a fixture with a connected drive: `add` is appended, or `arrange(s)` does more. `s`
// has the fixture's home, vol, int and ext. A row is valid, and external with the work root of the sample, unless it says:
//   error   the policy is invalid, for this reason; routing is then internal
//   layout  a layout error, which leaves routing alone
//   mode, root, work   what a valid policy selects instead (functions of s for paths; work null: no work root)
const away = (s) => { s.env.DEV_STORAGE_VOLUME_TEST = "absent"; };
const homeWork = (s) => path.join(s.home, "dev", "work");
const internal = { mode: "internal", root: (s) => s.int, work: homeWork };
const rewrite = (s, change) => fs.writeFileSync(s.config, change(fs.readFileSync(s.config, "utf8")));
const invalid = (error, ...lines) => lines.map((line) => ({ name: String(line), add: line, error }));
const layoutError = (error, ...lines) => lines.map((line) => ({ name: line, add: line, layout: error }));

const files = [
  { name: "the sample" },
  { name: "a missing file", arrange: (s) => { fs.unlinkSync(s.config); away(s); }, ...internal, missing: true },
  { name: "a link whose target is gone", arrange: (s) => { fs.unlinkSync(s.config); fs.symlinkSync("gone", s.config); away(s); }, ...internal, missing: true },
  { name: "an empty file", arrange: (s) => { rewrite(s, () => ""); away(s); }, ...internal, missing: true },
  { name: "only comments", arrange: (s) => { rewrite(s, () => "# nothing set\n\n"); away(s); }, ...internal, missing: true },
  { name: "an unreadable file", skip: process.getuid() === 0 && "root can read every file", arrange: (s) => fs.chmodSync(s.config, 0), error: /cannot be read \(EACCES\)/ },
  { name: "a byte order mark before a comment", arrange: (s) => rewrite(s, (text) => `\uFEFF${text}`), error: /byte order mark/ },
  { name: "a byte order mark before a setting", arrange: (s) => rewrite(s, (text) => `\uFEFFBIG_DOWNLOAD_GB=5\n${text}`), error: /byte order mark/ },
  { name: "carriage returns at the line ends", arrange: (s) => rewrite(s, (text) => text.replaceAll("\n", "\r\n")) },
  { name: "no line break at the end", arrange: (s) => { rewrite(s, (text) => `${text}INTERNAL_ROOT=$HOME/last`); away(s); }, ...internal, root: (s) => path.join(s.home, "last") },
  { name: "omitted keys that depend on others", arrange: (s) => rewrite(s, () => `EXTERNAL_VOLUME=External\nEXTERNAL_ROOT=${s.vol}/dev\n`) }
];

const syntax = [
  { name: "ASCII white space around a setting", add: " \t\v\fBIG_DOWNLOAD_GB=5\f\v\t " },
  { name: "a no-break space belongs to the value", arrange: away, add: (s) => `INTERNAL_ROOT=${s.int}\u00a0`, ...internal, root: (s) => `${s.int}\u00a0` },
  { name: "a line separator inside a quoted value", add: 'HOME_DOT_ALLOW=".a\u2028.b"' },
  ...invalid(/not KEY=value/, "no setting", "lower=1", "\u00a0# a no-break space before a comment"),
  ...invalid(/command substitution/, "INTERNAL_ROOT=$(id)", "INTERNAL_ROOT=`id`", "INTERNAL_ROOT='$(id)'"),
  ...invalid(/unterminated quote/, 'INTERNAL_ROOT="/open', "INTERNAL_ROOT='/open", 'INTERNAL_ROOT="', "INTERNAL_ROOT='"),
  ...invalid(/unquoted value contains spaces/, "INTERNAL_ROOT=/two words", "INTERNAL_ROOT=/a\ttab"),
  ...invalid(/invalid \$\{\.\.\.\} reference/, "LAB_ROOT=${5}", "LAB_ROOT=${LAB"),
  ...invalid(/unknown variable/, "LAB_ROOT=/x/${UNKNOWN}", "LAB_ROOT=/x/$UNKNOWN", 'DEV_RULE="text"\nLAB_ROOT=/x/$DEV_RULE', "INTERNAL_ROOT=$SD_VOLUME"),
  ...invalid(/unknown policy key/, "UNKNOWN_POLICY_KEY=present"),
  { name: "a dollar sign before a digit is text", add: (s) => `LAB_ROOT=${s.vol}/dev/lab$1` },
  { name: "a dollar sign at the end is text", add: (s) => `LAB_ROOT=${s.vol}/dev/lab$` },
  { name: "single quotes keep a dollar sign", arrange: away, add: (s) => `INTERNAL_ROOT='${s.home}/$HOME'`, ...internal, root: (s) => `${s.home}/$HOME` },
  { name: "shell characters in quotes are text", add: 'HOME_DOT_ALLOW="safe; exit 1 & * ?"' },
  { name: "a quoted path with spaces", arrange: away, add: 'INTERNAL_ROOT="$HOME/my caches"', ...internal, root: (s) => path.join(s.home, "my caches") },
  { name: "the last value of a path counts", arrange: away, add: "INTERNAL_ROOT=$HOME/one\nINTERNAL_ROOT=${INTERNAL_ROOT}/two", ...internal, root: (s) => path.join(s.home, "one", "two") },
  { name: "slashes are tidied", arrange: away, add: (s) => `INTERNAL_ROOT=${s.home}//dev/machine//cache/`, ...internal }
];

const NUMBERS = ["DEPS_CAP_GB", "DEPS_MIN_IDLE_HOURS", "EXTERNAL_BUILD_DAYS", "EXTERNAL_PRUNE_EVERY_DAYS", "INTERNAL_BUILD_IDLE_HOURS",
  "SESSION_STALE_HOURS", "BIG_DOWNLOAD_GB", "INTERNAL_MIN_FREE_GB"];
const values = [
  ...invalid(/must be a non-negative plain decimal/, ...NUMBERS.map((key) => `${key}=many`), "DEPS_CAP_GB=1.2.3", "DEPS_CAP_GB=1e3", "DEPS_CAP_GB=-1", "DEPS_CAP_GB=", "DEPS_CAP_GB=."),
  { name: "numbers with and without a fraction", add: NUMBERS.map((key, i) => `${key}=${["0", "1000000", "1.5", "5.", ".5"][i % 5]}`).join("\n") },
  { name: "keys that only older releases read", add: 'STORAGE_CONF_VERSION=1\nSD_VOLUME=Card\nDEV_TOP_ALLOW="machine source"\nHOME_DOT_ALLOW=".cache .ssh"\nHOME_DOTFILE_ALLOW=".zshrc"' },
  ...invalid(/EXTERNAL_VOLUME must be one volume name/, "EXTERNAL_VOLUME=", "EXTERNAL_VOLUME=a/b", "EXTERNAL_VOLUME=.", "EXTERNAL_VOLUME=.."),
  ...["EXTERNAL_ROOT", "EXTERNAL_CACHE", "INTERNAL_ROOT", "LAB_ROOT", "MODELS_ROOT", "DEV_EXTERNAL"].flatMap((key) =>
    invalid(new RegExp(`${key} must be absolute without \\. or \\.\\. components`), `${key}=relative/path`, `${key}=`, `${key}=\${EXTERNAL_ROOT}/../dev/x`, `${key}=\${EXTERNAL_ROOT}/./x`)),
  ...invalid(/EXTERNAL_ROOT must be below \/Volumes\/External/, "EXTERNAL_ROOT=/elsewhere/dev", (s) => `EXTERNAL_ROOT=${s.vol}2/dev`),
  ...invalid(/EXTERNAL_CACHE must be below EXTERNAL_ROOT/, "EXTERNAL_CACHE=${EXTERNAL_ROOT}", (s) => `EXTERNAL_CACHE=${s.vol}/cache`),
  ...invalid(/DEV_EXTERNAL must be below \/Volumes\/External/, "DEV_EXTERNAL=/elsewhere/dev", (s) => `DEV_EXTERNAL=${s.vol}2/dev`),
  { name: "EXTERNAL_ROOT may refer to DEV_EXTERNAL", add: (s) => {
    mkdir(s.vol, "dev", "machine", "cache");
    return `DEV_EXTERNAL=${s.vol}/dev\nEXTERNAL_ROOT=\${DEV_EXTERNAL}/machine\nEXTERNAL_CACHE=\${EXTERNAL_ROOT}/cache`;
  }, root: (s) => path.join(s.vol, "dev", "machine", "cache"), work: (s) => path.join(s.vol, "dev", "work") }
];

const protectedFolders = [
  ...invalid(/INTERNAL_ROOT contains the protected folder/, "INTERNAL_ROOT=/", "INTERNAL_ROOT=//", "INTERNAL_ROOT=$HOME/dev"),
  ...invalid(/INTERNAL_ROOT is the protected folder/, ...["", "/dev/machine", "/dev/source", "/dev/machine/state", "/dev/machine/toolchains"].map((p) => `INTERNAL_ROOT=$HOME${p}`),
    "INTERNAL_ROOT=$LAB_ROOT", "INTERNAL_ROOT=$MODELS_ROOT"),
  ...invalid(/INTERNAL_ROOT is inside the protected folder/, ...["/dev/source", "/dev/machine/state", "/dev/machine/toolchains"].map((p) => `INTERNAL_ROOT=$HOME${p}/cache`),
    "INTERNAL_ROOT=$LAB_ROOT/cache", "INTERNAL_ROOT=$MODELS_ROOT/cache"),
  ...invalid(/EXTERNAL_CACHE contains the protected folder/, "LAB_ROOT=$EXTERNAL_CACHE/lab", "MODELS_ROOT=$EXTERNAL_CACHE/models"),
  ...invalid(/EXTERNAL_CACHE is inside the protected folder/, "LAB_ROOT=$EXTERNAL_ROOT", "MODELS_ROOT=$EXTERNAL_ROOT"),
  ...invalid(/INTERNAL_ROOT and EXTERNAL_CACHE must not overlap/, "INTERNAL_ROOT=$EXTERNAL_CACHE", "INTERNAL_ROOT=$EXTERNAL_CACHE/internal", "INTERNAL_ROOT=$EXTERNAL_ROOT")
];

const withId = (arrange) => (s) => { fs.appendFileSync(s.config, `EXTERNAL_VOLUME_ID=${ID}\n`); arrange(path.join(s.ext, VOLUME_ID_FILE), s); };
const drive = [
  { name: "the drive is away", arrange: away, ...internal },
  { name: "a folder that is no mount", arrange: (s) => { s.env.DEV_STORAGE_VOLUME_TEST = "strict"; }, ...internal },
  { name: "a folder that is no mount, without a test switch", arrange: (s) => { delete s.env.DEV_STORAGE_VOLUME_TEST; }, ...internal },
  { name: "the other name of the test switch", arrange: (s) => { s.env.DEV_STORAGE_VOLUME_TEST = "present"; } },
  { name: "a missing cache folder", arrange: (s) => fs.rmdirSync(s.ext), ...internal },
  { name: "a cache folder that is a link", arrange: (s) => { fs.renameSync(s.ext, path.join(s.vol, "real")); fs.symlinkSync("../real", s.ext); }, ...internal },
  { name: "a cache folder without write access", skip: process.getuid() === 0 && "root can write to every folder", arrange: (s) => fs.chmodSync(s.ext, 0o555), ...internal },
  ...invalid(/EXTERNAL_VOLUME_ID must be 8 to 64/, "EXTERNAL_VOLUME_ID=", "EXTERNAL_VOLUME_ID=1234567", "EXTERNAL_VOLUME_ID=under_score", 'EXTERNAL_VOLUME_ID="two words"', `EXTERNAL_VOLUME_ID=${"a".repeat(65)}`),
  { name: "the volume file holds the value", arrange: withId((file) => mk(file, `${ID}\nanything else\n`)) },
  { name: "the volume file has no line break", arrange: withId((file) => mk(file, ID)) },
  // The first line decides, however much follows it. 65,536 bytes is where the command once gave up.
  ...[65535, 65536, 65537, 300000].map((size) => ({ name: `the volume file has ${size} bytes`, arrange: withId((file) => mk(file, `${ID}\n`.padEnd(size, "note\n"))) })),
  { name: "a long volume file holds another value", arrange: withId((file) => mk(file, `${ID}0\n`.padEnd(70000, "x"))), ...internal },
  { name: "the volume file has a first line that only begins with the value", arrange: withId((file) => mk(file, ID.padEnd(70000, "x"))), ...internal },
  { name: "the volume file has the value and a carriage return", arrange: withId((file) => mk(file, `${ID}\r\n`)), ...internal },
  { name: "the volume file has only the beginning of the value", arrange: withId((file) => mk(file, ID.slice(0, -1))), ...internal },
  { name: "the volume file is empty", arrange: withId((file) => mk(file, "")), ...internal },
  { name: "the volume file is a folder", arrange: withId((file) => fs.mkdirSync(file)), ...internal },
  { name: "the volume file is missing", arrange: withId(() => {}), ...internal },
  { name: "the volume file holds another value", arrange: withId((file) => mk(file, `${ID}0\n`)), ...internal },
  { name: "the volume file has the value in its second line", arrange: withId((file) => mk(file, `\n${ID}\n`)), ...internal },
  { name: "the volume file is a link", arrange: withId((file, s) => fs.symlinkSync(mk(path.join(s.vol, "id"), `${ID}\n`), file)), ...internal }
];

const work = [
  { name: "beside the lab folder", add: (s) => `LAB_ROOT=${mkdir(s.vol, "place")}/lab`, work: (s) => path.join(s.vol, "place") },
  { name: "the lab folder's parent is missing", add: (s) => `LAB_ROOT=${s.vol}/missing/lab` },
  { name: "the lab folder lies at the top of the drive", add: (s) => `LAB_ROOT=${s.vol}/lab` },
  { name: "the lab folder is not on the drive", add: 'LAB_ROOT="$HOME/dev/travel lab"' },
  { name: "DEV_EXTERNAL moves it, even with the default value", add: (s) => `DEV_EXTERNAL=${s.vol}/dev`, work: (s) => path.join(s.vol, "dev", "work") },
  { name: "DEV_EXTERNAL at the top of the drive", add: (s) => `DEV_EXTERNAL=${s.vol}/`, work: (s) => path.join(s.vol, "work") },
  { name: "DEV_EXTERNAL while the drive is away", arrange: away, add: (s) => `DEV_EXTERNAL=${s.vol}/dev`, ...internal },
  { name: "a file in the place of the external work folder", add: (s) => { mk(path.join(s.vol, "dev", "work")); return `DEV_EXTERNAL=${s.vol}/dev`; }, work: homeWork },
  { name: "a file in the place of ~/dev/work", arrange: (s) => { mk(homeWork(s)); away(s); }, ...internal, work: null }
];
function mkdir(...parts) { const dir = path.join(...parts); fs.mkdirSync(dir, { recursive: true }); return dir; }

const layout = [
  { name: "layout values are text", add: 'DEV_RULE="Budget $500 for ${HOME} and $HOME, or ${5}."' },
  { name: "every class", add: ["keep", "managed", "rebuild", "scratch"].map((cls) => `DEV_LAYOUT="${cls}-folder ${cls} Purpose with $5"`).join("\n") },
  { name: "one trailing slash of an ignored name", add: 'DEV_IGNORE="private/ *.key"' },
  ...layoutError(/unterminated quote/, 'DEV_RULE="open'),
  ...layoutError(/unquoted value contains spaces/, "DEV_RULE=two words"),
  ...layoutError(/command substitution/, 'DEV_RULE="no `commands` here"'),
  ...layoutError(/layout folder name/, 'DEV_LAYOUT="../up keep Escapes"'),
  ...layoutError(/layout class of odd must be keep, managed, rebuild, scratch/, 'DEV_LAYOUT="odd unknown Purpose"'),
  ...layoutError(/layout variable "DEV_\S+" of records is invalid/, 'DEV_LAYOUT="records keep DEV_Records Paperwork"', 'DEV_LAYOUT="records keep DEV_MY-REPOS Paperwork"', 'DEV_LAYOUT="records keep DEV_1 Paperwork"'),
  ...layoutError(/layout variable DEV_ENV_X is reserved/, 'DEV_LAYOUT="records keep DEV_ENV_X Paperwork"'),
  ...layoutError(/layout folder records is declared twice/, 'DEV_LAYOUT="records keep One"\nDEV_LAYOUT="records keep Two"'),
  ...layoutError(/layout variable DEV_RECORDS is named by two entries/, 'DEV_LAYOUT="records keep DEV_RECORDS One"\nDEV_EXTERNAL_LAYOUT="records keep DEV_RECORDS Two"'),
  ...layoutError(/entry "\S+" never matches/, 'DEV_IGNORE="records/private"', 'DEV_EXTERNAL_IGNORE="private//"', "DEV_IGNORE=/"),
  ...layoutError(/DEV_REPO_DIRS entry "\S+" must be one folder name/, 'DEV_REPO_DIRS="*"', 'DEV_REPO_DIRS="source/ours"', "DEV_REPO_DIRS=.."),
  ...layoutError(/DEV_SIZE_DIRS entry "\S+" must be/, 'DEV_SIZE_DIRS="records/.."', 'DEV_SIZE_DIRS="records/*.d"', "DEV_SIZE_DIRS=records//x"),
  ...["DEV_IGNORE", "DEV_EXTERNAL_IGNORE", "DEV_REPO_DIRS", "DEV_SIZE_DIRS"].flatMap((key) => layoutError(new RegExp(`${key} is set twice`), `${key}=one\n${key}=two`))
];

for (const [part, rows] of Object.entries({ "policy file": files, syntax, values, "protected folders": protectedFolders, drive, "work root": work, layout })) {
  for (const row of rows) test(`${part}: ${JSON.stringify(row.name)}`, { skip: row.skip || false }, async () => {
    const s = sim();
    row.arrange?.(s);
    if (row.add) fs.appendFileSync(s.config, `${typeof row.add === "function" ? row.add(s) : row.add}\n`);
    const conf = loadConf(s.env), expected = row.error ? internal : { mode: "external", root: () => s.ext, work: () => path.join(s.vol, "dev"), ...row };
    if (row.error) assert.match(conf.errors.join("\n"), row.error); else assert.deepEqual(conf.errors, []);
    assert.equal(conf.valid, !row.error);
    if (row.layout) assert.match(conf.layoutErrors.join("\n"), row.layout); else assert.deepEqual(conf.layoutErrors, []);
    assert.equal(conf.policyMissing, !!row.missing);
    const want = { mode: expected.mode, root: expected.root(s), work: expected.work?.(s) ?? null };
    const { mode, root, work: selected } = context(s.env);
    assert.deepEqual({ mode, root, work: selected }, want, "runtime");
    const printed = await Promise.all(SHELLS.map((shell) => sourced(s, shell, 'printf "%s|%s|%s" "$CLEAN_DEV_MODE" "$DEVCACHE" "${CLEAN_DEV_WORK-UNSET}"')));
    for (const [i, shell] of SHELLS.entries()) assert.equal(printed[i], `${want.mode}|${want.root}|${want.work ?? "UNSET"}`, shell);
  });
}

for (const shell of SHELLS) test(`${shell}: a managed folder exports its variable like every other class`, async () => {
  const s = sim();
  fs.appendFileSync(s.config, 'DEV_LAYOUT="work managed DEV_WORKSHOP Worktrees and jobs"\n');
  assert.equal(await sourced(s, shell, 'printf %s "$DEV_WORKSHOP"'), homeWork(s));
  assert.equal(loadConf(s.env).devLayout[0].variable, "DEV_WORKSHOP");
});

// Every policy key and the variables of the layout belong to the host as well. It can have made them read-only, which no
// file can undo, and the shell that loads env.zsh must go on.
const KEYS = ["EXTERNAL_VOLUME", "EXTERNAL_VOLUME_ID", "EXTERNAL_ROOT", "EXTERNAL_CACHE", "INTERNAL_ROOT", "LAB_ROOT", "MODELS_ROOT", "SD_VOLUME",
  "DEV_EXTERNAL", "STORAGE_CONF_VERSION", "DEV_TOP_ALLOW", "HOME_DOT_ALLOW", "HOME_DOTFILE_ALLOW", "DEV_DOT_ALLOW", "DEV_LAYOUT", "DEV_EXTERNAL_LAYOUT",
  "DEV_RULE", "DEV_IGNORE", "DEV_EXTERNAL_IGNORE", "DEV_REPO_DIRS", "DEV_SIZE_DIRS", ...NUMBERS];
const MODES = [["/bin/zsh", "-f"], ["/bin/zsh", "-f", "-e", "-u"], ["/bin/bash"], ["/bin/bash", "-e", "-u"], ["/bin/bash", "--posix"], ["/bin/bash", "--posix", "-e"]];
for (const [shell, ...flags] of MODES) test(`read-only policy names of the host stop neither the shell nor the routing: ${[shell, ...flags].join(" ")}`, async () => {
  const args = (script) => [...flags, "-c", script, "fixture", ENV_ZSH];
  const options = (s) => ({ cwd: s.root, env: { ...s.env, TMPDIR: s.root } });
  const run = (s, script) => spawnSync(shell, args(script), { ...options(s), stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 30000 });
  const cases = [];
  for (const names of [[...KEYS, "DEV_RECORDS"], ["LAB_ROOT"], ["DEV_EXTERNAL"], ["DEV_RECORDS"]]) for (const value of ["host", "", "/host/path", "__cd_yes", "__cd_no"]) for (const extension of [false, true]) cases.push({ names, value, extension });
  const check = async ({ names, value, extension }) => {
    const s = sim(), label = `${names.length} names, ${JSON.stringify(value)}, ${extension}`;
    fs.appendFileSync(s.config, 'DEV_LAYOUT="records keep DEV_RECORDS Paperwork"\nDEPS_CAP_GB=5\n');
    // The private file still sees the policy under the ordinary names that are free.
    if (extension) mk(path.join(s.home, "dev/machine/env.private.zsh"), 'export SEEN="$MODELS_ROOT"\n');
    const show = 'printf "%s|" "$DEV_ENV_LOADED" "$CLEAN_DEV_MODE" "$DEVCACHE" "$CLEAN_DEV_WORK" "$DEVLAB" "$DEVDRIVE" "${SEEN-}"';
    const r = await shellRun(shell, args(`readonly ${names.map((name) => `${name}='${value}'`).join(" ")}; . "$1"; . "$1"; ${show}; printf "%s|" ${names.map((name) => `"$${name}"`).join(" ")}; echo end`), options(s));
    assert.equal(r.status, 0, `${label}: ${r.stderr}`);
    assert.equal(r.stderr, "", label);
    const seen = !extension ? "" : names.includes("MODELS_ROOT") ? value : path.join(s.vol, "models");
    assert.equal(r.stdout, `1|external|${s.ext}|${path.join(s.vol, "dev")}|${path.join(s.vol, "dev/lab")}|${path.join(s.vol, "dev")}|${seen}|${`${value}|`.repeat(names.length)}end\n`, label);
  };
  while (cases.length) await Promise.all(cases.splice(0, 4).map(check));
  // Free names behave as before: the host's value comes back and nothing of the policy stays behind.
  const s = sim();
  mk(path.join(s.home, "dev/machine/env.private.zsh"), "MODELS_ROOT=/mine\n");
  const r = run(s, 'LAB_ROOT=/host/lab; . "$1"; printf "%s|%s|%s|%s\\n" "$LAB_ROOT" "$MODELS_ROOT" "${EXTERNAL_ROOT-unset}" "$DEV_EXTERNAL"; set');
  assert.equal(r.stdout.split("\n", 1)[0], `/host/lab|/mine|unset|${s.vol}/dev`, r.stderr);
  assert.doesNotMatch(r.stdout, /^__cd_/m);
  // An integer variable takes no path. It keeps its number, and the private file sees the version of the policy only.
  fs.appendFileSync(s.config, "STORAGE_CONF_VERSION=1\n");
  mk(path.join(s.home, "dev/machine/env.private.zsh"), 'export SEEN="${STORAGE_CONF_VERSION-unset}"\n');
  const number = run(s, 'typeset -i DEPS_CAP_GB=5 LAB_ROOT=7 DEV_EXTERNAL=9; STORAGE_CONF_VERSION=8; . "$1"; printf "%s|" "$DEPS_CAP_GB" "$LAB_ROOT" "$DEV_EXTERNAL" "$DEVLAB" "$SEEN" "${STORAGE_CONF_VERSION-unset}"');
  assert.equal(number.stdout, `5|7|9|${s.vol}/dev/lab|1|unset|`, number.stderr);
  assert.equal(number.stderr, "");
});
