// Display values and shell commands. Machine records retain their original precision.
export const UNAVAILABLE = "Unavailable";

export function formatBytes(bytes) {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return UNAVAILABLE;
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let value = bytes, unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  const maximumFractionDigits = unit === 0 ? 0 : 1;
  return `${value.toLocaleString("en-GB", { maximumFractionDigits })} ${units[unit]}`;
}

export function formatGiB(bytes) {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return UNAVAILABLE;
  const value = bytes / (1024 ** 3);
  return `${value.toFixed(value < 10 ? 1 : 0)} GiB`;
}

// The caller supplies a width only for a terminal. Redirected output stays unpadded.
export function formatRows(rows, { width } = {}) {
  const labels = rows.map((row) => `${row.label}:`);
  const labelWidth = Math.max(0, ...labels.map((label) => label.length));
  return rows.map((row, index) => {
    const label = labels[index];
    if (!width) return `${label} ${row.value}`;
    if (width < 60 || labelWidth + 1 + row.value.length > width) return `${label}\n  ${row.value}`;
    return `${label.padEnd(labelWidth)} ${row.value}`;
  });
}

// Control, line-break and bidirectional characters in a name are shown as \u000a and so on, so that a name can neither
// look like another line of the output nor reach the terminal as an escape code. A backslash that already begins such
// a sequence is escaped too, so that two different names never look the same.
export const visible = (text) => String(text).replace(
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]|\\(?=u[0-9a-f]{4})/g,
  (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

// One literal shell word, even when empty.
export const quote = (s) => `'${s.replaceAll("'", "'\\''")}'`;
