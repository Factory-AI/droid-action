"""Counts-only postprocessing of fresh native CLI settings, never transcripts."""
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

TOKENS = {
    "inputTokens": "input_tokens",
    "outputTokens": "output_tokens",
    "cacheReadTokens": "cache_read_input_tokens",
    "cacheCreationTokens": "cache_creation_input_tokens",
}
OPTIONAL = {"thinkingTokens": "thinking_tokens", "factoryCredits": "factory_credits"}
PUBLIC_MODELS = {
    "openai-latest-balanced", "openai-latest-fast", "openai-latest-strong",
    "gpt-6.1", "gpt-6.1-sol", "gpt-5.4", "gpt-5.3-codex", "gpt-5.2-codex",
    "gpt-5.2", "gpt-5.1-codex-max", "gpt-5.1-codex-mini", "gpt-5.1", "gpt-5",
}
STATE = Path(os.environ["RUNNER_TEMP"]) / "task23-before.json"
OUTPUT = Path(os.environ["RUNNER_TEMP"]) / "task23-native-usage.json"


def paths():
    roots = [Path.home() / ".factory" / "sessions"]
    roots += list(Path(os.environ["RUNNER_TEMP"]).glob("**/.factory/sessions"))
    return {
        str(p) for root in roots for p in root.glob("**/*.settings.json")
        if p.is_file() and not p.is_symlink()
    }


def numeric(value):
    return type(value) in (int, float) and math.isfinite(value) and value >= 0


def totals(records):
    """Include every fresh retry root once; child-inclusive totals are not added twice."""
    if not records:
        raise ValueError()
    parents = {}
    for parent, settings in records.items():
        own, inclusive = settings["tokenUsage"], settings["inclusiveTokenUsage"]
        children = settings.get("childInclusiveTokenUsageBySessionId", {})
        if not isinstance(children, dict):
            raise ValueError()
        for child, usage in children.items():
            if child not in records or child in parents or child == parent:
                raise ValueError()
            parents[child] = parent
            for key in TOKENS:
                if usage[key] != records[child]["inclusiveTokenUsage"][key]:
                    raise ValueError()
        for key in TOKENS:
            if not numeric(own[key]) or not numeric(inclusive[key]):
                raise ValueError()
            if inclusive[key] != own[key] + sum(c[key] for c in children.values()):
                raise ValueError()
    roots = set(records) - set(parents)
    for node in records:
        seen = set()
        while node in parents:
            if node in seen:
                raise ValueError()
            seen.add(node)
            node = parents[node]
    if not roots:
        raise ValueError()
    result = {
        label: sum(records[root]["inclusiveTokenUsage"][key] for root in roots)
        for key, label in TOKENS.items()
    }
    if not any(result.values()):
        raise ValueError()
    for key, label in OPTIONAL.items():
        values = [records[root]["inclusiveTokenUsage"].get(key) for root in roots]
        result[label] = sum(values) if all(numeric(v) for v in values) else None
    return result, len(roots)


def report():
    receipt = {
        "status": "unknown",
        "usage": {label: None for label in [*TOKENS.values(), *OPTIONAL.values()]},
        "root_sessions": None,
        "models": [],
        "models_complete": False,
        "cli_sha256": None,
        "cli_version": None,
        "action_commit": os.environ.get("TASK23_ACTION_SHA"),
        "review_outcome": os.environ.get("TASK23_REVIEW_OUTCOME", "unknown"),
    }
    try:
        fresh = paths() - set(json.loads(STATE.read_text()))
        records = {}
        for file in fresh:
            p = Path(file)
            if p.stat().st_size > 4 * 1024 * 1024:
                raise ValueError()
            identity = p.name.removesuffix(".settings.json")
            if identity in records:
                raise ValueError()
            records[identity] = json.loads(p.read_text())
        usage, roots = totals(records)
        models = [record.get("model") for record in records.values()]
        receipt["models"] = sorted({m for m in models if isinstance(m, str) and m in PUBLIC_MODELS})
        receipt["models_complete"] = all(isinstance(m, str) and m in PUBLIC_MODELS for m in models)
        if receipt["review_outcome"] == "success":
            receipt.update(status="complete", usage=usage, root_sessions=roots)
    except Exception:
        pass
    try:
        executable = shutil.which("droid")
        if executable:
            receipt["cli_sha256"] = hashlib.sha256(Path(executable).read_bytes()).hexdigest()
            env = dict(os.environ, FACTORY_DROID_AUTO_UPDATE_ENABLED="false")
            version = subprocess.run(
                [executable, "--version"], capture_output=True, text=True, timeout=15, env=env
            )
            match = re.fullmatch(r"\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?", version.stdout.strip())
            if version.returncode == 0 and match:
                receipt["cli_version"] = match.group()
    except Exception:
        pass
    # The receipt is deliberately constructed field-by-field, not a settings-file export.
    text = json.dumps(receipt, sort_keys=True, indent=2) + "\n"
    OUTPUT.write_text(text)
    print(text, end="")
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as summary:
        summary.write("### Native token counters\n```json\n" + text + "```\n")


if __name__ == "__main__":
    if sys.argv[1] == "snapshot":
        STATE.write_text(json.dumps(sorted(paths())))
    else:
        report()
