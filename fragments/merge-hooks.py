#!/usr/bin/python3 -I
"""Merge a clean-development hooks fragment into Claude settings.json or Codex hooks.json.
Usage: merge-hooks.py FRAGMENT TARGET [--dry-run]
Replaces managed runtime handlers in place, preserving unrelated positional identities.
Missing SessionStart handlers are appended; stale managed Stop and SessionEnd handlers are removed.
Other keys/hooks are kept. Positional Codex preferences, and stored trust for a hook that a removal
would move, require manual review before changing hooks. Real writes preserve a private recovery copy and receipt; preview never writes."""
import argparse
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


def merge_document(original, fragment):
    """Replace managed handlers in place, so unrelated Codex positional IDs stay stable."""
    doc = json.loads(json.dumps(original))
    hooks = doc.setdefault("hooks", {})
    count = 0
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
            continue
        gi, hi = found[0]
        group = hooks[event][gi]
        if len(group["hooks"]) > 1 and group.get("matcher") != desired_group.get("matcher"):
            raise ValueError("shared matcher change would affect unrelated handlers: " + event)
        group["hooks"][hi] = {**group["hooks"][hi], **desired}
        for key, value in desired_group.items():
            if key != "hooks":
                group[key] = value
        count += 1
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
                count += 1
            if kept or not group.get("hooks"):
                kept_groups.append({**group, "hooks": kept})
        if kept_groups:
            hooks[event] = kept_groups
        else:
            del hooks[event]
    return doc, count


def moved_positions(original, merged):
    """Original (event, group, handler) positions of the unrelated handlers that merge_document moved by removing stale
    entries. It keeps unrelated handlers in order, so the two lists pair up. Events are spelled as in _state_position."""
    def unrelated(doc):
        return [(event.replace("_", "").lower(), str(gi), str(hi)) for event, groups in doc.get("hooks", {}).items()
                for gi, group in enumerate(groups) for hi, handler in enumerate(group.get("hooks", []))
                if not OLD.search(str(handler.get("command", "")))]
    return {before for before, after in zip(unrelated(original), unrelated(merged)) if before != after}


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


def positional_preferences(config, target, moved=None):
    """Exact TOML read (tomllib); never execute configuration. True: Codex holds positional preferences for TARGET
    (a hooks.state entry for it with fields other than trusted_hash, two keys Codex merges into one identity, or
    state that cannot be read), so hooks.json must not change without review. Any TOML spelling reads the same.
    Raises ValueError when a handler in MOVED (see moved_positions) has stored trust, which would stop matching it.
    Without MOVED (scripts/plan-hooks.py) it is worked out from TARGET and the release's Codex fragment."""
    if not config.exists():
        return False
    if tomllib is None:
        raise ValueError("reading Codex config.toml exactly needs Python 3.11 or later (tomllib); rerun with a supported Python interpreter")
    try:
        data = tomllib.loads(config.read_text())
    except (tomllib.TOMLDecodeError, UnicodeDecodeError):
        return True
    hooks = data.get("hooks", {})
    state = hooks.get("state", {}) if isinstance(hooks, dict) else None
    if not isinstance(state, dict):
        return True
    if moved is None:
        original = json.loads(target.read_bytes()) if target.exists() else {}
        fragment = json.loads(Path(__file__).with_name("codex-hooks.json").read_bytes())
        moved = moved_positions(original, merge_document(original, fragment)[0])
    seen, stranded = set(), set()
    for key, value in state.items():
        if not _same_file(_hook_file(key), target):
            continue
        if key.strip() in seen or not isinstance(value, dict) or set(value) - {"trusted_hash"}:
            return True
        seen.add(key.strip())
        if value and _state_position(key) in moved:
            stranded.add(":".join(key.strip().rsplit(":", 3)[1:]))
    if stranded:
        raise ValueError("removing old clean-development entries would move Codex hooks away from their stored positional trust: "
                         + ", ".join(sorted(stranded)) + "; remove the old Stop/SessionEnd entries from hooks.json, review the moved hooks in Codex, then retry")
    return False


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("fragment", type=Path)
    parser.add_argument("target", type=Path)
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    target = args.target
    if not target.parent.is_dir():
        raise ValueError("target parent must already exist")
    if target.is_symlink() or (target.exists() and not target.is_file()):
        raise ValueError("refusing a linked or non-regular target")
    before = target.read_bytes() if target.exists() else None
    frag = json.loads(args.fragment.read_text())
    original = json.loads(before) if before is not None else {}
    doc, removed = merge_document(original, frag)
    moved = moved_positions(original, doc)
    if target.name == "hooks.json" and doc != original and positional_preferences(target.with_name("config.toml"), target, moved):
        raise ValueError("Codex positional disablement/preferences exist; review/remap them explicitly before changing hooks.json")
    text = (json.dumps(doc, indent=2) + "\n").encode()
    if args.dry_run:
        positions = f"{len(moved)} unrelated handler(s) change position" if moved else "unrelated handler positions retained"
        print(f"would reconcile {removed} managed handler(s) in place; {positions}; no writes")
        return 0
    if text == before:
        print(f"{target}: unchanged")
        return 0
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
    print(f"{target}: reconciled {removed} managed handler(s) in place; recovery copy in {backup_dir}")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError) as error:
        print(f"merge-hooks: {error}", file=sys.stderr)
        sys.exit(1)
