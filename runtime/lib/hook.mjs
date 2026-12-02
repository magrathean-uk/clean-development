// SessionStart context only. Reads routing and free space without creating state or probing writes.
import { homeDir, loadConf } from "./conf.mjs";
import { detect, freeBytes } from "./storage.mjs";
import { formatGiB } from "./format.mjs";
import { checkLayout } from "./layout.mjs";
import { laneSegment } from "./lanes.mjs";

// Cheap layout checks only (top-level entries, README drift, Git repositories two levels deep); never fails the line.
function layoutNote(env) {
  try {
    const n = checkLayout(env, { cheap: true }).findings.length;
    return n ? `; layout: ${n} finding${n === 1 ? "" : "s"}, run clean-development layout --check` : "";
  } catch { return ""; }
}

export function contextText(env = process.env, freeOf = freeBytes, cwd = process.cwd()) {
  const conf = loadConf(env);
  const decision = detect(conf, env, { probe: false, create: false });
  const free = freeOf(decision.root) ?? freeOf(decision.mode === "internal" ? homeDir(env) : conf.mountPoint);
  const policy = conf.valid ? "" : "; storage.conf problems: using internal defaults";
  const layout = conf.valid ? layoutNote(env) : "";
  return `clean-development: mode=${decision.mode}; root=${decision.root}; free=${formatGiB(free)}${policy}${layout}${laneSegment(cwd)}`.replace(/[\r\n]/g, " ");
}
