"""Minimized private validator tool-call evidence; no transcript/result/environment export."""
import hashlib
import re
from pathlib import Path

import native_usage as native

MAX_STREAM = 16 * 1024 * 1024
MAX_BUNDLE = 12 * 1024 * 1024
DISALLOWED = re.compile(
    r"authorization|bearer\s|printenv|\benv\b|/proc/|\.ssh/|\.aws/|"
    r"github_token|factory_api_key|private.key|mcp\.json|settings\.json|"
    r"https?://|gh[pousr]_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}",
    re.IGNORECASE,
)


def minimize(observer):
    evidence, issues = [], set()
    for path in sorted(observer.glob("*.events.jsonl")):
        try:
            events = [native.load_bytes(line) for line in native.counter_bytes(path).splitlines()]
            if events[0].get("phase") != "validator":
                continue
            stream = path.with_name(path.name.removesuffix(".events.jsonl") + ".stdout")
            if stream.is_symlink() or stream.stat().st_size > MAX_STREAM:
                raise ValueError()
            # Read ONLY this observer's validator stdout, not native session/HOME trees.
            with stream.open("rb") as handle:
                data = handle.read(MAX_STREAM + 1)
            if len(data) > MAX_STREAM:
                raise ValueError()
            for line in data.splitlines():
                try:
                    item = native.load_bytes(line)
                except ValueError:
                    issues.add("unparseable_stream_line")
                    continue
                if not isinstance(item, dict) or item.get("type") != "tool_call":
                    continue
                name = item.get("toolId") or item.get("toolName") or item.get("name")
                arguments = item.get("parameters", item.get("arguments", item.get("input")))
                if name not in {"Execute", "Create", "Edit", "ApplyPatch", "Read"} or arguments is None:
                    issues.add("uninspected_tool_schema_or_tool")
                    continue
                encoded = native.encode(arguments)
                if "review_validated.json" not in encoded and "review_candidates.json" not in encoded:
                    continue
                if DISALLOWED.search(encoded):
                    issues.add("sensitive_or_unnecessary_call_omitted")
                    continue
                evidence.append({"tool": name, "arguments": arguments,
                                 "source_stream_sha256": hashlib.sha256(data).hexdigest(),
                                 "ordinal": len(evidence) + 1})
        except (OSError, ValueError, TypeError, KeyError, IndexError):
            issues.add("validator_stream_unavailable")
    # This never claims all work was observed, nor infers generation from file size.
    return {"schema_version": 1, "calls": evidence, "issues": sorted(issues),
            "generation_strategy": "requires_private_human_inspection" if evidence else "unknown"}
