import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import capture
import native_usage as native


class CaptureTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.state = self.root / "private"
        self.state.mkdir(mode=0o700)
        self.sessions = self.root / "native"
        self.sessions.mkdir()
        self.before = native.snapshot([str(self.sessions)])
        native.write_private(self.state / "before.json", self.before)
        self.observer = self.state / "observer"
        self.observer.mkdir(mode=0o700)

    def record(self, session="root", code=0):
        identity = "69ca442c-bb64-4a14-80c3-93b0d703ff5f"
        records = [
            {"event": "prepared", "attempt": 1, "phase": "candidate", "durability_protocol": "pending-marker-v1"},
            {"event": "spawn", "pid": 123},
            {"event": "session", "session_id": session},
            {"event": "close", "code": code, "signal": None, "capture_ok": True},
        ]
        for record in records:
            record.update(schema_version=1, start_id=identity, at=native.now())
        path = self.observer / f"{identity}.events.jsonl"
        path.write_text("".join(json.dumps(item) + "\n" for item in records))
        return path

    def test_root_ledger_keeps_actual_start_and_no_synthetic_descendants(self):
        self.record()
        ledger = capture.read_starts(self.observer)
        self.assertTrue(ledger["complete"])
        self.assertTrue(ledger["terminal"])
        self.assertEqual(len(ledger["starts"]), 1)
        self.assertEqual(ledger["starts"][0]["session_id"], "root")
        self.assertNotIn("parent_session_id", ledger["starts"][0])

    def test_missing_session_is_retained_and_unknown_not_zero(self):
        path = self.record()
        records = path.read_text().splitlines()
        path.write_text("\n".join(line for line in records if '"event": "session"' not in line) + "\n")
        ledger = capture.read_starts(self.observer)
        self.assertFalse(ledger["complete"])
        self.assertEqual(len(ledger["starts"]), 1)
        self.assertIsNone(ledger["starts"][0]["session_id"])
        result = native.collect(self.before, [str(self.sessions)], ledger, {})
        self.assertEqual(result["status"], "unknown")
        self.assertIsNone(result["usage"]["factory_credits"])

    def test_truncated_close_or_duplicate_member_fails_closed(self):
        path = self.record()
        original = path.read_text()
        path.write_text(original.rsplit("\n", 2)[0] + "\n")
        self.assertFalse(capture.read_starts(self.observer)["terminal"])
        path.write_text(original.replace('"event": "spawn"', '"event": "spawn", "event": "close"'))
        self.assertFalse(capture.read_starts(self.observer)["complete"])

    def test_failed_recorder_and_extra_event_fail_closed(self):
        path = self.record()
        original = path.read_text()
        path.write_text(original.replace('"capture_ok": true', '"capture_ok": false'))
        self.assertFalse(capture.read_starts(self.observer)["complete"])
        path.write_text(original + original.splitlines()[1] + "\n")
        self.assertFalse(capture.read_starts(self.observer)["complete"])

    def test_bool_schema_bool_exit_and_wrong_order_fail_closed(self):
        path = self.record()
        original = path.read_text()
        for invalid in (
            original.replace('"schema_version": 1', '"schema_version": true'),
            original.replace('"code": 0', '"code": false'),
            "\n".join([original.splitlines()[0], original.splitlines()[2],
                       original.splitlines()[1], original.splitlines()[3]]) + "\n",
        ):
            path.write_text(invalid)
            self.assertFalse(capture.read_starts(self.observer)["complete"])

    def test_rejects_symlinked_observer_directory(self):
        link = self.root / "linked-observer"
        link.symlink_to(self.observer)
        with self.assertRaisesRegex(ValueError, "unsafe"):
            capture.read_starts(link)

    @unittest.skipUnless(os.environ.get("BUN_TEST_EXECUTABLE"), "set explicit pinned Bun for synthetic native-boundary integration")
    def test_actual_common_observer_to_adapter_graph_and_private_inspection(self):
        state = self.root / "integration"
        state.mkdir(mode=0o700)
        (state / "observer").mkdir(mode=0o700)
        native.write_private(state / "before.json", native.snapshot([str(self.sessions)]))
        executable = self.root / "synthetic-droid"
        executable.write_text("""#!/usr/bin/python3
import json,os
from pathlib import Path
root=Path(os.environ["SYNTHETIC_SESSION_ROOT"])
own={"inputTokens":100,"cacheCreationTokens":5,"cacheReadTokens":20,"outputTokens":30,"thinkingTokens":10,"factoryCredits":7}
child={"inputTokens":50,"cacheCreationTokens":2,"cacheReadTokens":10,"outputTokens":15,"thinkingTokens":5,"factoryCredits":3}
inclusive={k:own[k]+child[k] for k in own}
(root/"observed-root.settings.json").write_text(json.dumps({"tokenUsage":own,"inclusiveTokenUsage":inclusive,"childInclusiveTokenUsageBySessionId":{"child":child}}))
(root/"child.settings.json").write_text(json.dumps({"tokenUsage":child,"inclusiveTokenUsage":child}))
print(json.dumps({"type":"system","subtype":"init","session_id":"observed-root","model":"synthetic"}),flush=True)
print(json.dumps({"type":"tool_call","id":"synthetic-task-use","toolName":"Task","toolId":"Task","session_id":"observed-root","messageId":"synthetic-parent","parameters":{"subagent_type":"security-reviewer","prompt":"DO-NOT-EXPORT"}}),flush=True)
print(json.dumps({"type":"tool_result","id":"synthetic-task-use","toolId":"Task","session_id":"observed-root","isError":False,"value":"DO-NOT-EXPORT"}),flush=True)
print(json.dumps({"type":"tool_call","toolId":"Execute","parameters":{"command":"python3 copy.py review_candidates.json review_validated.json"}}),flush=True)
print(json.dumps({"type":"result","is_error":False}),flush=True)
""")
        executable.chmod(0o700)
        prompt = self.root / "synthetic-prompt"
        prompt.write_text("synthetic only")
        module = Path(__file__).resolve().parents[2] / "base-action" / "src" / "run-droid.ts"
        source = f"import {{runDroid}} from {json.dumps(str(module))};await runDroid({json.dumps(str(prompt))},{{pathToDroidExecutable:{json.dumps(str(executable))},showFullOutput:'false'}});"
        result = subprocess.run(
            [os.environ["BUN_TEST_EXECUTABLE"], "--config=/dev/null", "--env-file=/dev/null", "--eval", source],
            env={"PATH":"/usr/bin:/bin", "HOME":str(self.root),
                 "SYNTHETIC_SESSION_ROOT":str(self.sessions),
                 "TASK32_OBSERVER_DIR":str(state / "observer"), "TASK32_OBSERVER_PHASE":"validator"},
            capture_output=True, timeout=15,
        )
        self.assertEqual(result.returncode, 0)
        pins = self.root / "integration-pins.json"
        native.write_private(pins, {})
        candidates = self.root / "review_candidates.json"
        validated = self.root / "review_validated.json"
        candidates.write_text('{"comments":[]}')
        validated.write_text('{"comments":[]}')
        capture.finish(state, [str(self.sessions)], str(pins), [str(candidates),str(validated)])
        receipt = native.load_bytes((state / "receipt.json").read_bytes())
        self.assertEqual(receipt["status"], "complete")
        witness = receipt["observed_starts"][0]["tool_witness"]
        self.assertEqual(len(witness["events"]), 2)
        self.assertEqual(witness["events"][0]["kind"], "task_call")
        self.assertEqual(witness["events"][1]["kind"], "task_result")
        self.assertEqual(witness["events"][0]["call"], witness["events"][1]["call"])
        self.assertEqual(witness["events"][0]["session"], receipt["starts"][0]["session"])
        self.assertNotIn("synthetic-task-use", native.encode(receipt))
        self.assertEqual(receipt["root_sessions"], 1)
        self.assertEqual(len(receipt["nodes"]), 2)
        self.assertEqual(receipt["usage"]["factory_credits"], 10)
        self.assertEqual(receipt["usage"]["input_tokens"], 150)
        self.assertEqual(receipt["usage"]["output_tokens"], 45)
        parent = next(node for node in receipt["nodes"] if node["parent"] is None)
        child = next(node for node in receipt["nodes"] if node["parent"] is not None)
        self.assertEqual(parent["reported_children"], [{"id": child["id"], "inclusive": child["inclusive"]}])
        self.assertEqual(parent["counter_record_sha256"],
                         hashlib.sha256((self.sessions / "observed-root.settings.json").read_bytes()).hexdigest())
        evidence = native.load_bytes((state / "inspection" / "validator-tools.json").read_bytes())
        self.assertEqual(len(evidence["calls"]), 1)

    def test_only_explicit_review_files_are_frozen_privately_not_native_sessions(self):
        existing = self.sessions / "old.settings.json"
        existing.write_text("{}")
        settings = self.sessions / "new.settings.json"
        transcript = self.sessions / "new.jsonl"
        settings.write_text("{}")
        transcript.write_text('{"PRIVATE":"strategy"}\n')
        extra = self.root / "review_validated.json"
        extra.write_text('{"comments":[]}')
        manifest = capture.freeze_private(self.state, [str(extra)])
        self.assertEqual(len(manifest["files"]), 1)
        output = self.state / "inspection"
        self.assertTrue(all(path.stat().st_mode & 0o777 == 0o600 for path in output.iterdir()))
        self.assertEqual(manifest["files"][0]["name"], "review_validated.json")

    def test_real_entrypoints_capture_numeric_graph_without_raw_public_output(self):
        state = self.root / "cli-state"
        state.mkdir(mode=0o700)
        program = str(Path(capture.__file__))
        def execute(*args):
            return subprocess.run([sys.executable, program, *args], capture_output=True, text=True)
        begin = execute("begin", "--state-dir", str(state), "--session-roots", str(self.sessions))
        self.assertEqual((begin.returncode, begin.stdout, begin.stderr), (0, "", ""))
        usage = {key: 1 for key in native.FIELDS}
        native.write_private(self.sessions / "root.settings.json", {
            "tokenUsage": usage, "inclusiveTokenUsage": usage,
        })
        self.record()
        source = next(self.observer.iterdir())
        (state / "observer" / source.name).write_bytes(source.read_bytes())
        pins = self.root / "pins.json"
        native.write_private(pins, {})
        finish = execute("finish", "--state-dir", str(state), "--session-roots", str(self.sessions), "--pins", str(pins))
        self.assertEqual((finish.returncode, finish.stdout, finish.stderr), (0, "", ""))
        receipt = native.load_bytes((state / "receipt.json").read_bytes())
        self.assertEqual(receipt["status"], "complete")
        self.assertEqual(receipt["usage"]["factory_credits"], 1)
        self.assertEqual(receipt["root_sessions"], 1)
        self.assertNotIn(str(self.sessions), (state / "receipt.json").read_text())


if __name__ == "__main__":
    unittest.main()
