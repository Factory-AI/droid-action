"""Explicit-root native observer adapter. No network, Droid, discovery or output repair."""
import argparse
import hashlib
import os
from pathlib import Path
import re
import stat

import native_usage as native


def private_directory(path):
    value = Path(path)
    info = value.lstat()
    if (not value.is_absolute() or value.resolve() != value or not stat.S_ISDIR(info.st_mode)
            or stat.S_IMODE(info.st_mode) != 0o700 or info.st_uid != os.getuid()):
        raise ValueError("unsafe_private_directory")
    return value


def read_starts(directory):
    directory = private_directory(directory)
    starts, issues = [], []
    terminal = True
    paths = set(directory.glob("*.events.jsonl"))
    paths.update(directory / (path.name.removesuffix(".incomplete") + ".events.jsonl")
                 for path in directory.glob("*.incomplete"))
    for path in sorted(paths):
        identity = path.name.removesuffix(".events.jsonl")
        canonical_identity = bool(re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", identity))
        if not canonical_identity:
            identity = "incomplete_" + hashlib.sha256(path.name.encode()).hexdigest()
        events, data, malformed = [], None, not canonical_identity
        try:
            data = native.counter_bytes(path)
            malformed |= not data.endswith(b"\n")
            for line in data.splitlines():
                try:
                    item = native.load_bytes(line)
                    if (not isinstance(item, dict) or type(item.get("schema_version")) is not int
                            or item["schema_version"] != 1 or item.get("start_id") != identity
                            or not isinstance(item.get("event"), str)
                            or item["event"] not in {"prepared", "spawn", "session", "close", "spawn_error"}):
                        raise ValueError()
                    events.append(item)
                except (ValueError, TypeError, KeyError):
                    malformed = True
                    break  # Keep the verified prefix, never pick a first/last conflicting value.
        except (OSError, ValueError):
            malformed = True

        kinds = [item.get("event") for item in events]
        def unique(kind):
            selected = [item for item in events if item.get("event") == kind]
            return selected[0] if len(selected) == 1 else {}
        def positive(value):
            return value if type(value) is int and value > 0 else None
        def timestamp(value):
            try:
                native.stamp(value)
                return value
            except (ValueError, TypeError, AttributeError):
                return None
        prepare, close, spawned, session_event = (unique(kind) for kind in ("prepared", "close", "spawn", "session"))
        try:
            path.with_name(path.name.removesuffix(".events.jsonl") + ".incomplete").lstat()
            pending = True
        except FileNotFoundError:
            pending = False
        except OSError:
            pending = True
        durable = prepare.get("durability_protocol") == "pending-marker-v1" and not pending
        session = session_event.get("session_id")
        session = session if isinstance(session, str) and session else None
        signal = close.get("signal")
        signal = signal if isinstance(signal, str) and re.fullmatch(r"SIG[A-Z0-9]{1,16}", signal) else None
        code = close.get("code")
        code = code if type(code) is int else None
        closed = bool(close) and bool(kinds) and kinds[-1] == "close"
        ordered = bool(kinds) and kinds[0] == "prepared"
        ordered &= all(kinds.count(kind) <= 1 for kind in ("prepared", "spawn", "session", "close", "spawn_error"))
        ordered &= all(kind in {"prepared", "spawn", "session", "close", "spawn_error"} for kind in kinds)
        if spawned and session_event:
            ordered &= kinds.index("spawn") < kinds.index("session")
        times = [timestamp(item.get("at")) for item in events]
        chronological = all(times) and all(native.stamp(times[i]) <= native.stamp(times[i + 1])
                                           for i in range(len(times) - 1))
        valid = (not malformed and durable and ordered and chronological and closed
                 and close.get("capture_ok") is True and (code is not None or signal is not None)
                 and bool(prepare) and bool(spawned) and bool(session) and "spawn_error" not in kinds)
        terminal &= not malformed and closed
        if not valid:
            issues.append("incomplete_start")
        outcome = ("unknown" if not close else "failure" if close.get("turn_limit_hit") is True
                   else "cancelled" if signal else "success" if code == 0 else "failure")
        settings = {}
        for label, parent in (("workspace", prepare.get("cwd")), ("home", prepare.get("home"))):
            if not isinstance(parent, str):
                settings[label] = None
                continue
            supplied = prepare.get("settings")
            supplied = supplied if isinstance(supplied, list) else []
            matching = [item for item in supplied if isinstance(item, dict)
                        and item.get("path") == str(Path(parent) / ".factory" / "settings.json")]
            hashes = {native.digest(item.get("sha256")) for item in matching}
            settings[label] = hashes.pop() if len(hashes) == 1 else None
        phase = prepare.get("phase")
        reason = prepare.get("reason")
        starts.append({
            "start_id": identity, "session_id": session,
            "phase": phase if isinstance(phase, str) and phase in native.PHASES else "unknown",
            "attempt": positive(prepare.get("attempt")), "started_at": timestamp(prepare.get("at")),
            "ended_at": timestamp(close.get("at")), "outcome": outcome,
            "observed": {
                "source": "common-native-process-observer", "record_status": "complete" if valid else "incomplete",
                "durability_pending": pending, "durability_protocol_observed": prepare.get("durability_protocol") == "pending-marker-v1",
                "record_sha256": hashlib.sha256(data).hexdigest() if data is not None else None,
                "retry_attempt": positive(prepare.get("retry_attempt")),
                "reason": reason if isinstance(reason, str) and reason in {"native", "legacy_alias"} else "unknown",
                **{name: native.digest(prepare.get(name)) for name in ("binary_sha256", "prompt_sha256", "args_sha256")},
                "settings_input_sha256": settings, "spawn_observed": bool(spawned),
                "terminal": {"observed": bool(close), "exit_code": code, "signal": signal,
                             "turn_limit_hit": close.get("turn_limit_hit") if type(close.get("turn_limit_hit")) is bool else None,
                             "capture_ok": close.get("capture_ok") if type(close.get("capture_ok")) is bool else None},
            },
        })
    return {"schema_version": 1, "complete": bool(starts) and not issues,
            "terminal": bool(starts) and terminal, "starts": starts,
            "observer_issues": sorted(set(issues))}


def freeze_private(state, extras):
    """Only explicit native review artifacts and sanitized numeric receipt, never HOME/sessions."""
    destination = state / "inspection"
    destination.mkdir(mode=0o700)
    manifest = {"schema_version": 1, "files": [], "missing": []}
    allowed = {"review_candidates.json", "review_validated.json", "receipt.json", "validator-tools.json"}
    for supplied in extras:
        source = Path(supplied)
        if not source.is_absolute() or source.name not in allowed:
            raise ValueError("unsupported_private_evidence")
        if not source.exists():
            manifest["missing"].append(source.name)
            continue
        data = native.counter_bytes(source)
        output = destination / source.name
        with os.fdopen(os.open(output, os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_WRONLY, 0o600), "wb") as stream:
            stream.write(data)
        manifest["files"].append({"name": output.name, "bytes": len(data),
                                  "sha256": hashlib.sha256(data).hexdigest()})
    native.write_private(state / "inspection-manifest.json", manifest)
    return manifest


def finish(state, roots, pins, extras):
    before = native.load_bytes(native.counter_bytes(state / "before.json"))
    ledger = read_starts(state / "observer")
    native.write_private(state / "starts.json", ledger)
    after = native.inventory(roots)
    native.write_private(state / "after.json", after)
    after_bytes = (native.encode(after) + "\n").encode()
    try:
        supplied_pins = native.load_bytes(native.counter_bytes(Path(pins)))
    except (OSError, ValueError):
        supplied_pins = None
    receipt = native.collect(before, roots, ledger, supplied_pins,
                             inventory_snapshot=native.load_bytes(after_bytes))
    receipt["consumed_inventory_sha256"] = hashlib.sha256(after_bytes).hexdigest()
    receipt["observer_issues"] = ledger["observer_issues"]
    receipt["observed_starts"] = [
        {"id": public["id"], "session": public["session"], "phase": public["phase"],
         "attempt": public["attempt"], "outcome": public["outcome"],
         "started_at": private["started_at"], "ended_at": private["ended_at"], **private["observed"]}
        for private, public in zip(ledger["starts"], receipt["starts"])
    ]
    # Two stable reads are a race check, not proof of terminal model/child completion.
    verified = native.inventory(roots)
    try:
        persisted_matches = native.counter_bytes(state / "after.json") == after_bytes
    except (OSError, ValueError):
        persisted_matches = False
    if (any(after[key] != verified[key] for key in ("schema_version", "roots", "files", "issues"))
            or not persisted_matches):
        receipt["issues"].append("native_records_changed_during_finish")
        receipt["status"] = "unknown"
        receipt["usage"] = {key: None for key in receipt["usage"]}
        receipt["counter_status"] = {key: "unknown" for key in receipt["counter_status"]}
    receipt["capture_adapter_sha256"] = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
    native.write_private(state / "receipt.json", receipt)
    if extras:
        import inspection
        tools = state / "validator-tools.json"
        native.write_private(tools, inspection.minimize(state / "observer"))
        freeze_private(state, [*extras, str(state / "receipt.json"), str(tools)])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("begin", "finish"))
    parser.add_argument("--state-dir", required=True)
    parser.add_argument("--session-roots", nargs="+", required=True)
    parser.add_argument("--pins")
    parser.add_argument("--private-artifacts", nargs="*", default=[])
    args = parser.parse_args()
    state = private_directory(args.state_dir)
    if not all(Path(root).is_absolute() for root in args.session_roots):
        parser.error("explicit absolute session roots required")
    if args.mode == "begin":
        (state / "observer").mkdir(mode=0o700)
        native.write_private(state / "before.json", native.snapshot(args.session_roots))
    else:
        if not args.pins or not Path(args.pins).is_absolute():
            parser.error("finish requires absolute pins path")
        finish(state, args.session_roots, args.pins, args.private_artifacts)


if __name__ == "__main__":
    main()
