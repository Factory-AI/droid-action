"""Offline numeric collector. Explicit directories only; never runs Droid or reads transcripts."""
import argparse
from datetime import datetime, timezone
from decimal import Decimal, localcontext
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import secrets

FIELDS = {
    "inputTokens": "input_tokens",
    "cacheCreationTokens": "cache_creation_input_tokens",
    "cacheReadTokens": "cache_read_input_tokens",
    "outputTokens": "output_tokens",
    "thinkingTokens": "thinking_tokens",
    "factoryCredits": "factory_credits",
}
PHASES = {"candidate", "security", "validator", "risk_primary", "risk_shadow", "worker"}
OUTCOMES = {"success", "failure", "timeout", "cancelled"}
PROFILE = ("binary_sha256", "settings_sha256", "tools_sha256", "plugins_sha256")
MAX_BYTES = 4 * 1024 * 1024


def now():
    return datetime.now(timezone.utc).isoformat()


def load_bytes(data):
    def reject(_):
        raise ValueError("nonfinite_json")

    def unique_members(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError("duplicate_json_member")
            result[key] = value
        return result

    return json.loads(data, parse_float=Decimal, parse_constant=reject,
                      object_pairs_hook=unique_members)


def counter_bytes(path):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), "rb") as stream:
        data = stream.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise ValueError("oversized_record")
    return data


def encode(value):
    """Keep decimal counter precision, including values beyond binary float precision."""
    if isinstance(value, Decimal):
        if not value.is_finite():
            raise ValueError("nonfinite_json")
        return str(value)
    if isinstance(value, dict):
        return "{" + ",".join(json.dumps(k) + ":" + encode(v) for k, v in value.items()) + "}"
    if isinstance(value, list):
        return "[" + ",".join(encode(v) for v in value) + "]"
    return json.dumps(value, allow_nan=False)


def write_private(path, value):
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
    with os.fdopen(os.open(path, flags, 0o600), "w") as stream:
        stream.write(encode(value) + "\n")


def numeric(value):
    return (type(value) is int and value >= 0) or (
        type(value) is Decimal and value.is_finite() and value >= 0
    )


def add(values):
    values = list(values)
    if all(type(v) is int for v in values):
        return sum(values)
    decimals = [Decimal(v) for v in values]
    with localcontext() as context:
        context.prec = max(28, max(v.adjusted() for v in decimals)
                           - min(v.as_tuple().exponent for v in decimals)
                           + len(str(len(values))) + 3)
        return sum(decimals, Decimal(0))


def inventory(roots):
    """Hashes only. Returned paths/identities are PRIVATE, never receipt fields."""
    files, issues = {}, set()
    normalized = sorted(set(str(Path(root)) for root in roots))
    for root in normalized:
        if not Path(root).is_absolute() or Path(root).is_symlink():
            issues.add("unsafe_inventory_root")
            continue
        if not Path(root).exists():
            continue
        if not Path(root).is_dir():
            issues.add("invalid_inventory_root")
            continue
        for directory, dirs, names in os.walk(root, followlinks=False,
                                              onerror=lambda _: issues.add("inventory_read_failed")):
            for name in list(dirs):
                if (Path(directory) / name).is_symlink():
                    dirs.remove(name)
                    issues.add("inventory_symlink")
            for name in names:
                if not name.endswith(".settings.json"):
                    continue
                path = Path(directory) / name
                if path.is_symlink():
                    issues.add("inventory_symlink")
                    continue
                try:
                    data = counter_bytes(path)
                    files[str(path)] = hashlib.sha256(data).hexdigest()
                except (OSError, ValueError):
                    issues.add("inventory_record_unreadable")
    return {"schema_version": 1, "roots": normalized, "files": files,
            "issues": sorted(issues), "observed_at": now()}


def snapshot(roots):
    state = inventory(roots)
    state["salt"] = secrets.token_hex(32)
    return state


def stamp(value):
    if not isinstance(value, str):
        raise ValueError()
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.utcoffset() is None:
        raise ValueError()
    return parsed


def graph(records):
    """Adapted from TASK27: validate closure, then sum each inclusive root ONCE."""
    parents = {}
    for parent, settings in records.items():
        if not isinstance(settings, dict):
            raise ValueError("unsupported_record_schema")
        if not isinstance(settings.get("tokenUsage"), dict) or not isinstance(
            settings.get("inclusiveTokenUsage"), dict
        ):
            raise ValueError("unsupported_record_schema")
        children = settings.get("childInclusiveTokenUsageBySessionId", {})
        if not isinstance(children, dict):
            raise ValueError("unsupported_record_schema")
        for child, usage in children.items():
            if child not in records:
                raise ValueError("missing_descendant")
            if child in parents or child == parent or not isinstance(usage, dict):
                raise ValueError("invalid_parentage")
            parents[child] = parent
    for node in records:
        seen = set()
        while node in parents:
            if node in seen:
                raise ValueError("graph_cycle")
            seen.add(node)
            node = parents[node]
    roots = set(records) - set(parents)
    if not roots:
        raise ValueError("no_native_roots")
    usage = {}
    for key, label in FIELDS.items():
        valid = True
        for settings in records.values():
            own, inclusive = settings["tokenUsage"], settings["inclusiveTokenUsage"]
            children = settings.get("childInclusiveTokenUsageBySessionId", {})
            values = [own.get(key), inclusive.get(key), *(u.get(key) for u in children.values())]
            if not all(numeric(v) for v in values):
                valid = False
                break
            if inclusive[key] != add([own[key], *(u[key] for u in children.values())]):
                valid = False
                break
            if any(u[key] != records[c]["inclusiveTokenUsage"].get(key)
                   for c, u in children.items()):
                valid = False
                break
        usage[label] = add(records[r]["inclusiveTokenUsage"][key] for r in roots) if valid else None
    return usage, parents, roots


def digest(value, length=64):
    return value if isinstance(value, str) and re.fullmatch(f"[a-f0-9]{{{length}}}", value) else None


def collect(before, roots, ledger, pins, *, inventory_snapshot=None):
    """Consume one inventory; caller-supplied snapshots never trigger a second inventory."""
    after = inventory(roots) if inventory_snapshot is None else inventory_snapshot
    expected_roots = sorted(set(str(Path(root)) for root in roots))
    allowed_issues = {"unsafe_inventory_root", "invalid_inventory_root", "inventory_symlink",
                      "inventory_record_unreadable", "inventory_read_failed"}
    if (not isinstance(after, dict) or type(after.get("schema_version")) is not int
            or after["schema_version"] != 1 or after.get("roots") != expected_roots
            or not isinstance(after.get("files"), dict)
            or not all(isinstance(path, str) and Path(path).is_absolute()
                       and any(Path(path).is_relative_to(root) for root in expected_roots)
                       and digest(value) for path, value in after.get("files", {}).items())
            or not isinstance(after.get("issues"), list)
            or any(not isinstance(issue, str) or issue not in allowed_issues for issue in after.get("issues", []))):
        after = {"schema_version": 1, "roots": expected_roots, "files": {},
                 "issues": ["inventory_snapshot_invalid"], "observed_at": None}
    before = before if isinstance(before, dict) else {}
    issues = set(after["issues"])
    if before.get("issues"):
        issues.add("baseline_inventory_incomplete")
    if type(before.get("schema_version")) is not int or before["schema_version"] != 1 or before.get("roots") != after["roots"]:
        issues.add("baseline_mismatch")
    salt = digest(before.get("salt"))
    if not salt:
        issues.add("baseline_salt_missing")
        salt = secrets.token_hex(32)

    def alias(value):
        if not isinstance(value, str) or not value:
            return None
        return "s_" + hmac.new(bytes.fromhex(salt), value.encode(), hashlib.sha256).hexdigest()[:24]

    old = before.get("files", {})
    if not isinstance(old, dict) or not all(isinstance(p, str) for p in old):
        old = {}
        issues.add("baseline_mismatch")
    if any(after["files"].get(path) != value for path, value in old.items()):
        issues.add("preexisting_record_changed_or_missing")
    records, record_digests = {}, {}
    old_ids = {Path(p).name.removesuffix(".settings.json") for p in old}
    for path in sorted(set(after["files"]) - set(old)):
        identity = Path(path).name.removesuffix(".settings.json")
        if identity in records or identity in old_ids:
            issues.add("duplicate_or_reused_identity")
            continue
        try:
            data = counter_bytes(path)
            if hashlib.sha256(data).hexdigest() != after["files"][path]:
                raise ValueError()
            records[identity] = load_bytes(data)
            record_digests[identity] = after["files"][path]
        except (OSError, ValueError):
            issues.add("native_record_unreadable")
    empty = {label: None for label in FIELDS.values()}
    observed, parents, root_ids = dict(empty), {}, set()
    try:
        observed, parents, root_ids = graph(records)
    except (ValueError, KeyError, TypeError, ArithmeticError) as error:
        reason = str(error)
        issues.add(reason if reason in {
            "unsupported_record_schema", "missing_descendant", "invalid_parentage",
            "graph_cycle", "no_native_roots",
        } else "unsupported_record_schema")

    if not isinstance(ledger, dict):
        ledger = {}
    if type(ledger.get("schema_version")) is not int or ledger["schema_version"] != 1 or ledger.get("complete") is not True:
        issues.add("start_observation_incomplete")
    if ledger.get("terminal") is not True:
        issues.add("terminal_evidence_missing")
    starts = ledger.get("starts", [])
    if not isinstance(starts, list):
        starts = []
        issues.add("unsupported_start_schema")
    public_starts, joined, start_ids = [], set(), set()
    for item in starts:
        if not isinstance(item, dict):
            issues.add("unsupported_start_schema")
            continue
        identity = item.get("session_id")
        start_id = item.get("start_id")
        if not alias(start_id) or start_id in start_ids:
            issues.add("duplicate_or_missing_start_identity")
        start_ids.add(start_id if isinstance(start_id, str) else "")
        if not isinstance(identity, str) or identity not in records or identity in joined:
            issues.add("unmatched_or_duplicate_start")
        if isinstance(identity, str):
            joined.add(identity)
        parent = item.get("parent_session_id")
        if not isinstance(identity, str) or parents.get(identity) != parent:
            issues.add("start_parent_mismatch")
        phase = item.get("phase")
        phase = phase if isinstance(phase, str) and phase in PHASES else "unknown"
        outcome = item.get("outcome")
        outcome = outcome if isinstance(outcome, str) and outcome in OUTCOMES else "unknown"
        attempt = item.get("attempt")
        if phase == "unknown" or outcome == "unknown" or type(attempt) is not int or attempt < 1:
            issues.add("start_metadata_incomplete")
        try:
            if not (stamp(before["observed_at"]) <= stamp(item.get("started_at"))
                    <= stamp(item.get("ended_at")) <= stamp(after["observed_at"])):
                raise ValueError()
        except (ValueError, KeyError, TypeError):
            issues.add("start_outside_capture_or_time_unknown")
        public_starts.append({"id": alias(start_id), "session": alias(identity), "parent": alias(parent),
                              "phase": phase, "outcome": outcome,
                              "attempt": attempt if type(attempt) is int and attempt >= 1 else None})
    if not root_ids.issubset(joined):
        issues.add("unobserved_root_start")

    if not isinstance(pins, dict):
        issues.add("pins_input_unreadable")
        pins = {}
    public_pins = {key: digest(pins.get(key), 40 if key == "action_commit" else 64)
                   for key in ("action_commit", "caller_sha256", "case_sha256")}
    provenance_complete = all(public_pins.values())
    profiles = pins.get("sessions", {})
    profiles = profiles if isinstance(profiles, dict) else {}
    nodes = []
    for identity, settings in sorted(records.items()):
        profile = profiles.get(identity, {})
        profile = profile if isinstance(profile, dict) else {}
        safe_profile = {key: digest(profile.get(key)) for key in PROFILE}
        version = profile.get("cli_version")
        safe_profile["cli_version"] = version if isinstance(version, str) and re.fullmatch(
            r"\d+\.\d+\.\d+", version
        ) else None
        provenance_complete &= all(safe_profile.values())
        node = {"id": alias(identity), "parent": alias(parents.get(identity)),
                "profile": safe_profile, "profile_origin": "supplied-unverified",
                "counter_record_sha256": record_digests[identity]}
        children = settings.get("childInclusiveTokenUsageBySessionId", {}) if isinstance(settings, dict) else None
        node["reported_children"] = [
            {"id": alias(child), "inclusive": {
                public: values.get(key) if isinstance(values, dict) and numeric(values.get(key)) else None
                for key, public in FIELDS.items()}}
            for child, values in sorted(children.items())
        ] if isinstance(children, dict) else None
        for source, label in (("tokenUsage", "own"), ("inclusiveTokenUsage", "inclusive")):
            values = settings.get(source, {}) if isinstance(settings, dict) else {}
            values = values if isinstance(values, dict) else {}
            node[label] = {public: values.get(key) if numeric(values.get(key)) else None
                           for key, public in FIELDS.items()}
        nodes.append(node)
    closure_complete = not issues
    usage = observed if closure_complete else dict(empty)
    required = [v for k, v in usage.items() if k != "thinking_tokens"]
    return {"schema_version": 1,
            "status": "complete" if closure_complete and all(v is not None for v in required) else "unknown",
            "issues": sorted(issues),
            "counter_status": {key: "known" if value is not None else "unknown" for key, value in usage.items()},
            "usage": usage, "observed_root_usage_not_complete_total": observed,
            "root_sessions": len(root_ids) if root_ids else None,
            "nodes": nodes, "starts": public_starts, "pins": public_pins,
            "provenance_status": "provided" if provenance_complete and nodes else "unknown",
            "collector_sha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
            "semantics": "native-inclusive-roots-once; thinking-in-output; input-buckets-disjoint"}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("snapshot", "report"))
    parser.add_argument("--roots", nargs="+", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--before")
    parser.add_argument("--starts")
    parser.add_argument("--pins")
    args = parser.parse_args()
    if not all(Path(p).is_absolute() for p in [*args.roots, args.out]):
        parser.error("Use explicit absolute paths")
    if args.mode == "snapshot":
        value = snapshot(args.roots)
    else:
        if not all(args.__dict__[key] and Path(args.__dict__[key]).is_absolute()
                   for key in ("before", "starts", "pins")):
            parser.error("report needs absolute --before, --starts and --pins")
        def read_input(path):
            try:
                return load_bytes(Path(path).read_bytes())
            except (OSError, ValueError):
                return None
        value = collect(read_input(args.before), args.roots,
                        read_input(args.starts), read_input(args.pins))
    write_private(args.out, value)


if __name__ == "__main__":
    main()
