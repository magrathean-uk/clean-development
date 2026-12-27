// SessionStart context only. Reads routing and free space without creating state or probing writes.
import { context, freeBytes } from "./storage.mjs";
import { formatGiB, visible } from "./format.mjs";
import { checkLayout } from "./layout.mjs";
import { laneSegment } from "./lanes.mjs";

function policyNote(conf) {
  if (!conf.valid) return "; storage.conf is invalid, external storage disabled: run clean-development report --check";
  return conf.policyMissing ? "; storage.conf missing: defaults apply" : "";
}

// Cheap layout checks only (top-level entries, README drift, Git repositories two levels deep); never fails the line.
function layoutNote(env, storage) {
  if (!storage.conf.valid) return "";
  if (storage.conf.layoutErrors.length) return "; layout: invalid, run clean-development layout --check";
  try {
    const n = checkLayout(env, { cheap: true, storage }).findings.length;
    return n ? `; layout: ${n} finding${n === 1 ? "" : "s"}, run clean-development layout --check` : "";
  } catch { return ""; }
}

// Only the lanes need the working folder. It may have been deleted under an open session; process.cwd() throws then.
function lanesNote(cwd) {
  try { return laneSegment(cwd ?? process.cwd()); } catch { return ""; }
}

export function contextText(env = process.env, freeOf = freeBytes, cwd) {
  const storage = context(env);
  const { conf, home, mode, root } = storage;
  const free = freeOf(root) ?? freeOf(mode === "internal" ? home : conf.mountPoint);
  return `clean-development: mode=${mode}; root=${visible(root)}; free=${formatGiB(free)}${policyNote(conf)}${layoutNote(env, storage)}${lanesNote(cwd)}`;
}
