"""Test-only numeric stage observation. Never changes review or validator outputs."""
from datetime import datetime, timezone
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import sys
import time
import urllib.request

TEMP = Path(os.environ["RUNNER_TEMP"])
PRIVATE = TEMP / "task27-candidate-fingerprints.json"
spec = importlib.util.spec_from_file_location(
    "native", Path(__file__).with_name("task27-native-usage.py")
)
native = importlib.util.module_from_spec(spec)
spec.loader.exec_module(native)


def now():
    return datetime.now(timezone.utc).isoformat()


def write(name, value):
    (TEMP / name).write_text(json.dumps(value, sort_keys=True, indent=2) + "\n")


def head(value):
    if not re.fullmatch(r"[a-fA-F0-9]{40}|[a-fA-F0-9]{64}", value or ""):
        raise ValueError("Missing complete immutable head")
    return value.lower()


def live_head():
    repo = os.environ["GITHUB_REPOSITORY"]
    number = os.environ["TASK27_PR"]
    if repo != "Factory-AI/droid-action" or not number.isdigit():
        raise ValueError("Unexpected test repository or PR")
    request = urllib.request.Request(
        f"https://api.github.com/repos/{repo}/pulls/{number}",
        headers={"Authorization": "Bearer " + os.environ["GITHUB_TOKEN"],
                 "Accept": "application/vnd.github+json",
                 "User-Agent": "task27-native-measurement"},
    )
    with urllib.request.urlopen(request, timeout=20) as response:
        return head(json.load(response)["head"]["sha"])


def records():
    result = {}
    for file in native.paths() - set(json.loads(native.STATE.read_text())):
        p = Path(file)
        if p.stat().st_size > 4 * 1024 * 1024:
            raise ValueError("Oversized native settings")
        identity = p.name.removesuffix(".settings.json")
        if identity in result:
            raise ValueError("Duplicate native identity")
        result[identity] = json.loads(p.read_text())
    return result


def fingerprints(items):
    # Private IDs and numeric graph hashes stay on the runner, never in artifacts.
    return {
        identity: hashlib.sha256(json.dumps(
            {key: value.get(key) for key in
             ["tokenUsage", "inclusiveTokenUsage", "childInclusiveTokenUsageBySessionId"]},
            sort_keys=True, separators=(",", ":")
        ).encode()).hexdigest()
        for identity, value in items.items()
    }


def capture(stage):
    native.report()
    receipt = json.loads(native.OUTPUT.read_text())
    receipt.update(stage=stage, observed_at=now(),
                   run_id=int(os.environ["GITHUB_RUN_ID"]),
                   run_attempt=int(os.environ["GITHUB_RUN_ATTEMPT"]))
    write(f"task27-{stage}.json", receipt)
    if stage == "candidates":
        frozen = fingerprints(records())
        write(PRIVATE.name, frozen)
        receipt["prepared_head"] = head(os.environ["TASK27_PREPARED_HEAD"])
        write("task27-candidates.json", receipt)
        if receipt["status"] != "complete":
            raise RuntimeError("Candidate counters incomplete; refusing measurement barrier")
    else:
        attribution = {"method": "total_minus_candidates", "status": "unknown",
                       "derived_usage": None, "new_roots": None,
                       "candidate_graph_unchanged": False,
                       "native_zero_receipt": False}
        try:
            candidate = json.loads((TEMP / "task27-candidates.json").read_text())
            old = json.loads(PRIVATE.read_text())
            items = records()
            current = fingerprints(items)
            if not old or not all(current.get(k) == v for k, v in old.items()):
                raise ValueError()
            attribution["candidate_graph_unchanged"] = True
            if receipt["status"] != "complete" or candidate["status"] != "complete":
                raise ValueError()
            new = {k: v for k, v in items.items() if k not in old}
            new_usage, new_roots = native.totals(new) if new else (None, 0)
            derived = {}
            for key, total in receipt["usage"].items():
                prior = candidate["usage"][key]
                if total is None or prior is None:
                    derived[key] = None
                elif not native.numeric(total - prior):
                    raise ValueError()
                else:
                    derived[key] = total - prior
                    if new and new_usage[key] != derived[key]:
                        raise ValueError()
                    if not new and derived[key] != 0:
                        raise ValueError()
            attribution.update(status="derived_complete", derived_usage=derived,
                               new_roots=new_roots)
        except Exception:
            pass
        write("task27-stage-difference.json", attribution)


def barrier():
    prepared = head(os.environ["TASK27_PREPARED_HEAD"])
    stale = os.environ["TASK27_WAIT_FOR_ADVANCE"] == "true"
    result = {"prepared_head": prepared, "wait_for_advance": stale,
              "started_at": now(), "released_at": None,
              "observed_live_head": None, "api_reads": 0, "complete": False}
    deadline = time.monotonic() + 300
    try:
        while True:
            result["api_reads"] += 1
            observed = live_head()
            result["observed_live_head"] = observed
            if (stale and observed != prepared) or (not stale and observed == prepared):
                result.update(complete=True, released_at=now())
                break
            if not stale or time.monotonic() >= deadline:
                raise RuntimeError("Expected live-head transition was not observed")
            # Cadence only; release is proved by the real API SHA, not elapsed time.
            time.sleep(2)
    finally:
        write("task27-barrier.json", result)


def facts():
    allowed = {"", "true", "false", "success", "failure", "cancelled", "skipped"}
    result = {"observed_at": now(),
              "prepared_head": head(os.environ["TASK27_PREPARED_HEAD"])}
    for key in ["candidate_outcome", "candidate_conclusion", "validator_outcome",
                "validator_conclusion", "validator_should_run", "validator_superseded",
                "post_outcome", "review_posted", "automatic", "security_only"]:
        value = os.environ.get("TASK27_" + key.upper(), "")
        result[key] = value if value in allowed else "unknown"
    try:
        result["final_live_head"] = live_head()
    except Exception:
        result["final_live_head"] = None
    write("task27-step-facts.json", result)


if __name__ == "__main__":
    command = sys.argv[1]
    if command == "snapshot":
        native.STATE.write_text(json.dumps(sorted(native.paths())))
    elif command in {"candidates", "total"}:
        capture(command)
    elif command == "barrier":
        barrier()
    elif command == "facts":
        facts()
    else:
        raise ValueError("Unknown observation command")
