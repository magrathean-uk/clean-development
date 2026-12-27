#!/usr/bin/python3 -I
"""Merge a clean-development hooks fragment into Claude settings.json or Codex hooks.json.
Usage: merge-hooks.py FRAGMENT TARGET [--dry-run | --print]
Replaces managed runtime handlers in place, preserving unrelated positional identities. An entry that already runs the
current command is left as it is, with the matcher and timeout its user chose.
Missing SessionStart handlers are appended; stale managed Stop and SessionEnd handlers are removed.
Other keys/hooks are kept. A change that would part a Codex hook from its stored positional state requires manual review.
Real writes preserve a private recovery copy and receipt; --dry-run describes the change and --print prints the merged
file, and neither writes."""
import argparse
from decimal import Decimal
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile
import uuid

try:
    import tomllib
except ImportError:  # Python < 3.11 (macOS /usr/bin/python3 is 3.9): positional checks then refuse
    tomllib = None

OLD = re.compile(r"Application Support/clean-development|/runtime/clean-development/|/clean-development/runtime/")
BOM = "\ufeff"


def check_shape(doc):
    """Refuse a document whose hooks this merge cannot read, and name the place. A null hooks counts as missing."""
    def require(value, kind, name, place):
        if not isinstance(value, kind):
            raise ValueError(f"{place} must be {name}")
    require(doc, dict, "an object", "the top level")
    hooks = {} if doc.get("hooks") is None else doc["hooks"]
    require(hooks, dict, "an object", "hooks")
    for event, groups in hooks.items():
        require(groups, list, "an array", f"hooks.{event}")
        for gi, group in enumerate(groups):
            require(group, dict, "an object", f"hooks.{event}[{gi}]")
            handlers = group.get("hooks", [])
            require(handlers, list, "an array", f"hooks.{event}[{gi}].hooks")
            for hi, handler in enumerate(handlers):
                require(handler, dict, "an object", f"hooks.{event}[{gi}].hooks[{hi}]")


def merge_document(original, fragment):
    """Replace managed handlers in place, so unrelated Codex positional IDs stay stable. Returns the merged
    document and, for each kind of change, the event of every handler it applies to."""
    check_shape(original)
    doc = json.loads(json.dumps(original))
    if doc.get("hooks") is None:
        doc["hooks"] = {}
    hooks = doc["hooks"]
    changes = {"added": [], "updated": [], "removed": []}
    for event, groups in fragment["hooks"].items():
        if len(groups) != 1 or len(groups[0].get("hooks", [])) != 1:
            raise ValueError("release fragment topology changed; review handler identity mapping")
        desired_group = groups[0]
        desired = desired_group["hooks"][0]
        found = []
        for gi, group in enumerate(hooks.get(event, [])):
            for hi, handler in enumerate(group.get("hooks", [])):
                if OLD.search(str(handler.get("command", ""))):
                    invocation = re.fullmatch(r"(?:'([^']+)'|\"([^\"]+)\"|([^\s]+)) (session-start|stop|session-end) (claude|codex)", str(handler.get("command", "")))
                    expected_action = {"SessionStart": "session-start", "Stop": "stop", "SessionEnd": "session-end"}.get(event)
                    if (handler.get("type") != "command" or not invocation or invocation[4] != expected_action
                            or not (invocation[1] or invocation[2] or invocation[3]).endswith("/bin/cd-hook")):
                        raise ValueError("customized managed command requires review: " + event)
                    found.append((gi, hi))
        if len(found) > 1:
            raise ValueError("duplicate managed handlers require review: " + event)
        if not found:
            hooks.setdefault(event, []).append(json.loads(json.dumps(desired_group)))
            changes["added"].append(event)
            continue
        gi, hi = found[0]
        group = hooks[event][gi]
        if group["hooks"][hi]["command"] == desired["command"]:
            continue
        if len(group["hooks"]) > 1 and group.get("matcher") != desired_group.get("matcher"):
            raise ValueError("shared matcher change would affect unrelated handlers: " + event)
        group["hooks"][hi] = {**group["hooks"][hi], **desired}
        for key, value in desired_group.items():
            if key != "hooks":
                group[key] = value
        changes["updated"].append(event)
    for event, groups in list(hooks.items()):
        if event in fragment["hooks"] or not any(OLD.search(str(h.get("command", ""))) for g in groups for h in g.get("hooks", [])):
            continue
        kept_groups = []
        for group in groups:
            if not any(OLD.search(str(h.get("command", ""))) for h in group.get("hooks", [])):
                kept_groups.append(group)
                continue
            kept = []
            for handler in group.get("hooks", []):
                command = str(handler.get("command", ""))
                if not OLD.search(command):
                    kept.append(handler)
                    continue
                invocation = re.fullmatch(r"(?:'([^']+)'|\"([^\"]+)\"|([^\s]+)) (stop|session-end) (claude|codex)", command)
                expected = {"Stop": "stop", "SessionEnd": "session-end"}.get(event)
                if (handler.get("type") != "command" or not invocation or invocation[4] != expected
                        or not (invocation[1] or invocation[2] or invocation[3]).endswith("/bin/cd-hook")):
                    raise ValueError("customized managed command requires review: " + event)
                changes["removed"].append(event)
            if kept or not group.get("hooks"):
                kept_groups.append({**group, "hooks": kept})
        if kept_groups:
            hooks[event] = kept_groups
        else:
            del hooks[event]
    return doc, changes


def moved_positions(original, merged):
    """Old and new (event, group, handler) position of each unrelated handler that merge_document moved by removing stale
    entries, as {old: new}. It keeps unrelated handlers in order, so the two lists pair up. Events are spelled as in
    _state_position."""
    def unrelated(doc):
        return [(event.replace("_", "").lower(), str(gi), str(hi)) for event, groups in (doc.get("hooks") or {}).items()
                for gi, group in enumerate(groups) for hi, handler in enumerate(group.get("hooks", []))
                if not OLD.search(str(handler.get("command", "")))]
    return {before: after for before, after in zip(unrelated(original), unrelated(merged)) if before != after}


def _state_position(key):
    """The (event, group, handler) of a Codex state key; Codex writes the event as session_end, hooks.json as SessionEnd."""
    event, group, handler = key.strip().rsplit(":", 3)[1:]
    return event.replace("_", "").lower(), group, handler


def _hook_file(key):
    """The hooks.json a Codex state key names. Codex trims keys (codex-rs/hooks/src/config_rules.rs); newer releases
    may prefix file:. The rest is <path>:<event>:<group>:<handler>."""
    key = key.strip()
    if key.startswith("file:"):
        key = key[len("file:"):]
    parts = key.rsplit(":", 3)
    return parts[0] if len(parts) == 4 else None


def _same_file(spelling, target):
    """Codex does not expand relative or ~ keys, so only absolute spellings can name TARGET; .. and symlinked
    ancestors are aliases of the same file."""
    if not spelling or not os.path.isabs(spelling):
        return False
    return (os.path.normpath(spelling) == os.path.normpath(str(target.absolute()))
            or os.path.realpath(spelling) == os.path.realpath(target))


def check_positional_state(config, target, moved):
    """Raise ValueError when Codex config.toml holds state (hooks.state, keyed by position) that a merge into TARGET would
    detach from its hook or hand to another one. MOVED is what moved_positions returns. The file is read as exact TOML
    (tomllib), so any spelling reads the same, and never executed. State that cannot be read exactly is a refusal too."""
    if not config.exists():
        return
    if tomllib is None:
        raise ValueError(f"reading {config} exactly needs Python 3.11 or later (tomllib); rerun with a supported Python interpreter")
    review = "review the positional preferences in it before changing hooks.json"
    try:
        data = tomllib.loads(config.read_text(encoding="utf-8"))
    except (tomllib.TOMLDecodeError, UnicodeDecodeError) as error:
        raise ValueError(f"cannot read {config}: {error}; {review}") from error
    hooks = data.get("hooks", {})
    state = hooks.get("state", {}) if isinstance(hooks, dict) else None
    if not isinstance(state, dict):
        raise ValueError(f"cannot read hooks.state in {config}: not a table; {review}")
    left, taken = set(), set()
    for key, value in state.items():
        if not _same_file(_hook_file(key), target):
            continue
        name = ":".join(key.strip().rsplit(":", 3)[1:])
        if not isinstance(value, dict):
            raise ValueError(f"cannot read the hooks.state entry {name} in {config}: not a table; {review}")
        if value and _state_position(key) in moved:
            left.add(name)
        # Trust is bound to a hash, so it cannot pass to another hook. A switch such as enabled = false would.
        if set(value) - {"trusted_hash"} and _state_position(key) in moved.values():
            taken.add(name)
    todo = "; remove the old Stop/SessionEnd entries from hooks.json, review the moved hooks in Codex, then retry"
    if left:
        raise ValueError("removing old clean-development entries would move Codex hooks away from their stored positional trust or preferences: "
                         + ", ".join(sorted(left)) + todo)
    if taken:
        raise ValueError("removing old clean-development entries would move Codex hooks to a position with stored positional disablement/preferences: "
                         + ", ".join(sorted(taken)) + todo)


def kept_float(token):
    """The number that TOKEN stands for. Refuses one so close to zero that it would be written back as another one."""
    value = float(token)
    lost = re.search("[1-9]", re.split("[eE]", token)[0]) if value == 0 else abs(value) < sys.float_info.min and Decimal(token) != Decimal(repr(value))
    if lost:
        raise ValueError(f"the number {token} is too close to zero and would change when the file is written")
    return value


def rendered(doc, present):
    """The bytes of DOC in the style of the PRESENT text: its byte order mark, indentation and line ends. Characters are
    written as they are; only a lone surrogate, which UTF-8 cannot hold, becomes an escape. A number too large for Python
    raises ValueError, because it would come back as the bare word Infinity."""
    indent = re.match(r'\s*\{\s*\n([ \t]+)"', present.removeprefix(BOM))
    text = json.dumps(doc, indent=indent[1] if indent else 2, ensure_ascii=False, allow_nan=False) + "\n"
    if "\r\n" in present:
        text = text.replace("\n", "\r\n")
    return ((BOM if present.startswith(BOM) else "") + text).encode("utf-8", "backslashreplace")


def plan(fragment, target):
    """Merge FRAGMENT into TARGET without writing. Returns the present bytes (None without a file), the merged bytes, which
    are the present ones when nothing changes, the changes and the moved positions."""
    if target.is_symlink() or (target.exists() and not target.is_file()):
        raise ValueError("refusing a linked or non-regular target")
    before = target.read_bytes() if target.exists() else None
    try:
        packaged = json.loads(fragment.read_bytes())
    except ValueError as error:
        raise ValueError(f"cannot read the packaged entries in {fragment}: {error}") from error
    try:
        present = "" if before is None else before.decode("utf-8")
    except UnicodeDecodeError as error:
        raise ValueError(f"not UTF-8 text: {error}") from error
    body = present.removeprefix(BOM)
    if before is not None and not body.strip():
        raise ValueError("the file is empty; delete it or write {} into it")
    try:
        original = {} if before is None else json.loads(body)
    except ValueError as error:
        raise ValueError(f"not valid JSON: {error}") from error
    doc, changes = merge_document(original, packaged)
    if doc == original:
        return before, before, changes, {}
    if before is not None:
        json.loads(body, parse_float=kept_float)
    moved = moved_positions(original, doc)
    if target.name == "hooks.json":
        check_positional_state(target.with_name("config.toml"), target, moved)
    return before, rendered(doc, present), changes, moved


def described(changes, moved):
    counts = (f"{len(events)} {kind}" + (f" ({', '.join(dict.fromkeys(events))})" if events else "") for kind, events in changes.items())
    return f"managed handlers: {', '.join(counts)}; " + (f"{len(moved)} other handler(s) change position" if moved else "other handlers keep their position")


def merge(args):
    target = args.target
    if not args.print and not target.parent.is_dir():
        raise ValueError("target parent must already exist")
    before, text, changes, moved = plan(args.fragment, target)
    if args.print:
        sys.stdout.buffer.write(text)
        return
    if text == before:
        print(f"{target}: unchanged")
        return
    if args.dry_run:
        print(f"{target}: preview, nothing written; {described(changes, moved)}")
        return
    mode = stat.S_IMODE(target.stat().st_mode) if before is not None else 0o600
    backup_dir = Path.home() / "dev/machine/state/clean-development/hook-backups" / str(uuid.uuid4())
    backup_dir.mkdir(mode=0o700, parents=True)
    if before is not None:
        backup = backup_dir / "original"
        with backup.open("xb") as out:
            os.chmod(backup, 0o600)
            out.write(before); out.flush(); os.fsync(out.fileno())
    receipt = {"target": str(target.absolute()), "status": "prepared", "originalMode": mode,
               "beforeHash": hashlib.sha256(before).hexdigest() if before is not None else None,
               "afterHash": hashlib.sha256(text).hexdigest()}
    (backup_dir / "receipt.json").write_text(json.dumps(receipt) + "\n")
    fd, temp = tempfile.mkstemp(dir=target.parent, prefix=".merge-")
    try:
        with os.fdopen(fd, "wb") as out:
            os.fchmod(out.fileno(), mode); out.write(text); out.flush(); os.fsync(out.fileno())
        if (target.read_bytes() if target.exists() else None) != before:
            raise ValueError("target changed after preview; retaining recovery copy")
        os.replace(temp, target)
    finally:
        Path(temp).unlink(missing_ok=True)
    receipt["status"] = "completed"
    (backup_dir / "receipt.json").write_text(json.dumps(receipt) + "\n")
    print(f"{target}: written; {described(changes, moved)}; recovery copy in {backup_dir}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("fragment", type=Path)
    parser.add_argument("target", type=Path)
    preview = parser.add_mutually_exclusive_group()
    preview.add_argument("--dry-run", action="store_true")
    preview.add_argument("--print", action="store_true")
    args = parser.parse_args()
    try:
        merge(args)
    except (OSError, ValueError) as error:
        print(f"merge-hooks: {args.target}: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
