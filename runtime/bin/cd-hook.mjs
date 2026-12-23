#!/usr/bin/env node
// Never reads stdin or writes state. All host hook invocations exit successfully.
// Gathering the context reads the external drive and the working folder, and nothing can interrupt a file system call on
// a drive that has stopped answering. A second process therefore gathers the text, and this one waits only so long.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const WAIT_MS = 800;
const GATHER = "gather-context"; // internal: the second process prints the bare text
const [event, harness] = process.argv.slice(2);

// Tests on a loaded machine may wait longer (only under DEV_STORAGE_VOLUME_TEST).
const waitMs = (env) => env.DEV_STORAGE_VOLUME_TEST && /^\d+$/.test(env.CLEAN_DEV_HOOK_WAIT_MS || "") ? Number(env.CLEAN_DEV_HOOK_WAIT_MS) : WAIT_MS;

// The context text, or null when gathering it failed or took too long. A blocked process may outlive its kill until the
// drive answers, so it is let go: neither it nor its pipe keeps this process waiting.
function gathered() {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), GATHER], { stdio: ["ignore", "pipe", "ignore"] });
    let text = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); child.unref(); child.stdout?.destroy(); resolve(null); }, waitMs(process.env));
    const done = (value) => { clearTimeout(timer); resolve(value); };
    child.stdout?.setEncoding("utf8").on("data", (data) => { text += data; });
    child.on("error", () => done(null));
    child.on("close", (code) => done(code === 0 && text ? text : null));
  });
}

if (event === GATHER) {
  try { process.stdout.write((await import("../lib/hook.mjs")).contextText()); } catch { process.exitCode = 1; }
} else if (event === "session-start" && ["claude", "codex"].includes(harness)) {
  let text = null;
  try { text = await gathered(); } catch { /* no second process: the line below says so */ }
  text ??= "clean-development: storage context unavailable";
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text } }) + "\n");
}
