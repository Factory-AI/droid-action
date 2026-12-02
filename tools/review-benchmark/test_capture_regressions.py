import hashlib
from decimal import Decimal
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import capture
import native_usage as native
import seal


class AccountingRegressions(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.state = self.root / "private"
        self.state.mkdir(mode=0o700)
        self.sessions = self.root / "native"
        self.sessions.mkdir()
        native.write_private(self.state / "before.json", native.snapshot([str(self.sessions)]))
        self.observer = self.state / "observer"
        self.observer.mkdir(mode=0o700)
        self.pins = self.root / "pins.json"
        native.write_private(self.pins, {})
        self.identity = "69ca442c-bb64-4a14-80c3-93b0d703ff5f"
        self.path = self.observer / f"{self.identity}.events.jsonl"
        self.events = [
            {"event": "prepared", "attempt": 2, "retry_attempt": 1, "reason": "legacy_alias", "phase": "candidate",
             "durability_protocol": "pending-marker-v1",
             "binary_sha256": "a" * 64, "prompt_sha256": "b" * 64, "args_sha256": "c" * 64,
             "cwd": "/PRIVATE-WORKSPACE", "home": "/PRIVATE-HOME", "settings": [
                 {"path": "/PRIVATE-WORKSPACE/.factory/settings.json", "sha256": "d" * 64},
                 {"path": "/PRIVATE-HOME/.factory/settings.json", "sha256": "e" * 64},
             ]},
            {"event": "spawn", "pid": 123},
            {"event": "session", "session_id": "root"},
            {"event": "close", "code": 0, "signal": None, "capture_ok": True, "turn_limit_hit": False},
        ]
        for item in self.events:
            item.update(schema_version=1, start_id=self.identity, at=native.now())
        self.write_events()
        self.write_counter(1)

    def write_events(self):
        self.path.write_text("".join(json.dumps(item) + "\n" for item in self.events))

    def write_counter(self, count):
        usage = {key: count for key in native.FIELDS}
        (self.sessions / "root.settings.json").write_text(native.encode({
            "tokenUsage": usage, "inclusiveTokenUsage": usage,
        }))

    def finish(self):
        capture.finish(self.state, [str(self.sessions)], str(self.pins), [])
        return native.load_bytes((self.state / "receipt.json").read_bytes())

    def test_inventory_aba_never_accounts_middle_b_against_saved_a(self):
        real_inventory = native.inventory
        calls = []
        def racing_inventory(roots):
            count = [1, 2, 1][min(len(calls), 2)]
            self.write_counter(count)
            calls.append(count)
            return real_inventory(roots)
        with patch.object(native, "inventory", side_effect=racing_inventory):
            receipt = self.finish()
        self.assertEqual(receipt["observed_root_usage_not_complete_total"]["factory_credits"], 1)
        self.assertNotEqual((receipt["status"], receipt["usage"]["factory_credits"]), ("complete", 2))
        self.assertEqual(receipt["consumed_inventory_sha256"],
                         hashlib.sha256((self.state / "after.json").read_bytes()).hexdigest())

    def test_witness_with_invalid_before_types_keeps_native_subtotal_and_receipt(self):
        for bad in ([], None, True, "unsupported", {}, {"salt": 123}):
            with self.subTest(before_type=type(bad).__name__):
                fixture = AccountingRegressions()
                fixture.setUp()
                try:
                    fixture.write_counter(Decimal("7.875"))
                    (fixture.state / "before.json").write_text(native.encode(bad) + "\n")
                    fixture.events[-1]["tool_witness"] = {
                        "schema_version": 1, "scope": "root-stream-only",
                        "diff_target_configured": False, "read_calls_seen": 0,
                        "events": [], "issues": [],
                    }
                    fixture.write_events()
                    receipt = fixture.finish()
                    self.assertEqual(receipt["status"], "unknown")
                    self.assertEqual(receipt["observed_root_usage_not_complete_total"]["factory_credits"], Decimal("7.875"))
                    self.assertIsNone(receipt["usage"]["factory_credits"])
                    self.assertEqual(receipt["observed_starts"][0]["tool_witness"]["status"], "unknown")
                    self.assertEqual(receipt["observed_starts"][0]["tool_witness"]["issues"], ["tool_witness_salt_missing"])
                finally:
                    fixture.doCleanups()

    def test_inventory_issue_change_is_not_hidden_by_equal_file_hashes(self):
        real_inventory = native.inventory
        calls = []
        def issue_race(roots):
            value = real_inventory(roots)
            if calls:
                value["issues"] = ["inventory_read_failed"]
            calls.append(1)
            return value
        with patch.object(native, "inventory", side_effect=issue_race):
            receipt = self.finish()
        self.assertEqual(receipt["status"], "unknown")
        self.assertEqual(receipt["observed_root_usage_not_complete_total"]["factory_credits"], 1)
        self.assertIn("native_records_changed_during_finish", receipt["issues"])

    def test_inventory_readback_error_retains_known_subtotal_and_facts_as_unknown(self):
        read = native.counter_bytes
        def missing_snapshot(path):
            if Path(path) == self.state / "after.json":
                raise FileNotFoundError("PRIVATE-ERROR-DO-NOT-EXPORT")
            return read(path)
        with patch.object(native, "counter_bytes", side_effect=missing_snapshot):
            receipt = self.finish()
        self.assertEqual(receipt["status"], "unknown")
        self.assertIsNone(receipt["usage"]["factory_credits"])
        self.assertEqual(receipt["observed_root_usage_not_complete_total"]["factory_credits"], 1)
        self.assertEqual(receipt["nodes"][0]["own"]["factory_credits"], 1)
        self.assertEqual(receipt["observed_starts"][0]["binary_sha256"], "a" * 64)
        self.assertIn("native_records_changed_during_finish", receipt["issues"])
        self.assertNotIn("PRIVATE-ERROR", native.encode(receipt))

    def test_observed_projection_keeps_hashes_retry_and_terminal_facts_not_paths(self):
        receipt = self.finish()
        self.assertEqual(receipt["usage"]["factory_credits"], 1)
        self.assertEqual(receipt["provenance_status"], "unknown")
        observed = receipt["observed_starts"][0]
        self.assertEqual(observed["id"], receipt["starts"][0]["id"])
        self.assertEqual(observed["session"], receipt["starts"][0]["session"])
        self.assertEqual(observed["retry_attempt"], 1)
        self.assertEqual(observed["reason"], "legacy_alias")
        self.assertEqual(observed["binary_sha256"], "a" * 64)
        self.assertEqual(observed["prompt_sha256"], "b" * 64)
        self.assertEqual(observed["args_sha256"], "c" * 64)
        self.assertEqual(observed["settings_input_sha256"], {"workspace": "d" * 64, "home": "e" * 64})
        self.assertEqual(observed["terminal"]["exit_code"], 0)
        self.assertTrue(observed["terminal"]["capture_ok"])
        self.assertNotIn("PRIVATE-", native.encode(receipt))
        self.assertNotIn(self.identity, native.encode(receipt))

    def test_native_cap_with_zero_process_code_is_failed_phase_but_known_spend(self):
        self.events[-1]["turn_limit_hit"] = True
        self.write_events()
        self.assertEqual(capture.read_starts(self.observer)["starts"][0]["outcome"], "failure")
        receipt = self.finish()
        self.assertEqual(receipt["usage"]["factory_credits"], 1)
        self.assertEqual(receipt["observed_starts"][0]["terminal"]["exit_code"], 0)
        self.assertTrue(receipt["observed_starts"][0]["terminal"]["turn_limit_hit"])
        self.assertEqual(receipt["starts"][0]["outcome"], "failure")

    def test_truncation_retains_known_start_alias_attempt_and_observed_spend(self):
        self.path.write_text("".join(json.dumps(item) + "\n" for item in self.events[:-1]) + '{"event":')
        ledger = capture.read_starts(self.observer)
        self.assertEqual(len(ledger["starts"]), 1)
        self.assertEqual(ledger["starts"][0]["start_id"], self.identity)
        self.assertEqual(ledger["starts"][0]["attempt"], 2)
        self.assertFalse(ledger["terminal"])
        receipt = self.finish()
        self.assertEqual(receipt["status"], "unknown")
        self.assertEqual(receipt["observed_root_usage_not_complete_total"]["factory_credits"], 1)
        self.assertEqual(receipt["starts"][0]["attempt"], 2)
        self.assertIsNotNone(receipt["starts"][0]["id"])
        self.assertEqual(receipt["observed_starts"][0]["record_status"], "incomplete")
        self.assertEqual(receipt["observed_starts"][0]["binary_sha256"], "a" * 64)

    def test_unparseable_record_keeps_opaque_incomplete_tombstone(self):
        self.path.write_bytes(b'{"private":"DO-NOT-EXPORT",')
        ledger = capture.read_starts(self.observer)
        self.assertEqual(len(ledger["starts"]), 1)
        self.assertFalse(ledger["complete"])
        receipt = self.finish()
        self.assertEqual(len(receipt["starts"]), 1)
        self.assertIsNotNone(receipt["starts"][0]["id"])
        self.assertIsNone(receipt["starts"][0]["session"])
        self.assertNotIn("DO-NOT-EXPORT", native.encode(receipt))
        self.assertEqual(receipt["observed_root_usage_not_complete_total"]["factory_credits"], 1)

    def test_pending_marker_overrides_optimistic_close_and_retains_known_spend(self):
        (self.observer / f"{self.identity}.incomplete").write_bytes(b"")
        ledger = capture.read_starts(self.observer)
        self.assertFalse(ledger["complete"])
        receipt = self.finish()
        self.assertEqual(receipt["status"], "unknown")
        self.assertEqual(receipt["observed_root_usage_not_complete_total"]["factory_credits"], 1)
        self.assertEqual(receipt["observed_starts"][0]["record_status"], "incomplete")
        self.assertTrue(receipt["observed_starts"][0]["terminal"]["capture_ok"])
        self.assertTrue(receipt["observed_starts"][0]["durability_pending"])

    def test_orphan_pending_marker_retains_opaque_tombstone(self):
        self.path.unlink()
        (self.observer / f"{self.identity}.incomplete").write_bytes(b"")
        receipt = self.finish()
        self.assertEqual(receipt["status"], "unknown")
        self.assertEqual(len(receipt["observed_starts"]), 1)
        self.assertIsNotNone(receipt["observed_starts"][0]["id"])

    def test_independent_fractional_fixture_keeps_cost_outcome_provenance_and_truncated_attempt_separate(self):
        self.write_counter(Decimal("2.125"))
        self.events[-1]["turn_limit_hit"] = True
        self.write_events()
        second = self.observer / "69ca442c-bb64-4a14-80c3-93b0d703ff60.events.jsonl"
        events = [dict(item, start_id=second.name.removesuffix(".events.jsonl")) for item in self.events]
        events[0].update(attempt=3, retry_attempt=2, reason="native")
        events[2]["session_id"] = "failed-root"
        events[-1].update(code=3, turn_limit_hit=False)
        second.write_text("".join(native.encode(item) + "\n" for item in events))
        usage = dict.fromkeys(native.FIELDS, Decimal("3.25"))
        (self.sessions / "failed-root.settings.json").write_text(
            native.encode({"tokenUsage": usage, "inclusiveTokenUsage": usage}))
        profile = {key: "9" * 64 for key in native.PROFILE} | {"cli_version": "1.2.3"}
        self.pins.write_text(native.encode({
            "action_commit": "a" * 40, "caller_sha256": "b" * 64, "case_sha256": "c" * 64,
            "sessions": {"root": profile, "failed-root": profile},
        }))
        receipt = self.finish()
        self.assertEqual(receipt["usage"]["factory_credits"], Decimal("5.375"))
        self.assertEqual({row["outcome"] for row in receipt["starts"]}, {"failure"})
        self.assertEqual(receipt["provenance_status"], "provided")
        self.assertTrue(all(node["profile_origin"] == "supplied-unverified" for node in receipt["nodes"]))
        self.assertTrue(all(node["profile"]["binary_sha256"] == "9" * 64 for node in receipt["nodes"]))
        self.assertTrue(all(row["binary_sha256"] == "a" * 64 for row in receipt["observed_starts"]))
        second.write_bytes(second.read_bytes().removesuffix(b"\n"))
        ledger = capture.read_starts(self.observer)
        result = native.collect(native.load_bytes((self.state / "before.json").read_bytes()),
                                [str(self.sessions)], ledger, {})
        self.assertEqual(result["status"], "unknown")
        self.assertEqual(len(result["starts"]), 2)
        self.assertEqual(result["observed_root_usage_not_complete_total"]["factory_credits"], Decimal("5.375"))

    def test_missing_durability_protocol_cannot_attest_complete_capture(self):
        del self.events[0]["durability_protocol"]
        self.write_events()
        receipt = self.finish()
        self.assertEqual(receipt["status"], "unknown")
        self.assertEqual(receipt["observed_root_usage_not_complete_total"]["factory_credits"], 1)

    def test_malformed_optional_metadata_cannot_drop_known_start(self):
        self.events[0].update(phase={}, reason={}, settings=None)
        self.write_events()
        receipt = self.finish()
        self.assertEqual(len(receipt["observed_starts"]), 1)
        self.assertEqual(receipt["observed_starts"][0]["phase"], "unknown")
        self.assertEqual(receipt["observed_starts"][0]["reason"], "unknown")
        self.assertEqual(receipt["observed_root_usage_not_complete_total"]["factory_credits"], 1)


class CertificateBindingRegression(unittest.TestCase):
    def test_openssl_consumes_exact_verified_cert_even_if_original_path_is_swapped(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            root.chmod(0o700)
            original_run = subprocess.run
            certs, keys = [], []
            for name in ("a", "b"):
                cert, key = root / f"{name}.pem", root / f"{name}.key"
                result = original_run([
                    "/usr/bin/openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                    "-subj", f"/CN=synthetic-{name}", "-keyout", str(key), "-out", str(cert),
                ], capture_output=True, timeout=15)
                self.assertEqual(result.returncode, 0)
                key.chmod(0o600)
                certs.append(cert)
                keys.append(key)
            selected = root / "selected.pem"
            selected.write_bytes(certs[0].read_bytes())
            expected = hashlib.sha256(selected.read_bytes()).hexdigest()
            source = root / "review_validated.json"
            source.write_text('{"comments":[],"synthetic":"only"}')
            capture.freeze_private(root, [str(source)])
            output = root / "sealed.der"
            saw_immutable = []
            def swapping_run(command, **kwargs):
                selected.write_bytes(certs[1].read_bytes())
                for descriptor in kwargs.get("pass_fds", ()):
                    with self.assertRaises(OSError):
                        os.write(descriptor, b"cannot mutate sealed certificate")
                    saw_immutable.append(True)
                return original_run(command, **kwargs)
            with patch.object(seal.subprocess, "run", side_effect=swapping_run):
                receipt = seal.seal(root, selected, expected, output)
            def decrypt(index):
                return original_run([
                    "/usr/bin/openssl", "cms", "-decrypt", "-binary", "-inform", "DER", "-in", str(output),
                    "-recip", str(certs[index]), "-inkey", str(keys[index]),
                ], capture_output=True, timeout=15)
            self.assertEqual(decrypt(0).returncode, 0)
            self.assertNotEqual(decrypt(1).returncode, 0)
            self.assertTrue(saw_immutable)
            self.assertEqual(receipt["certificate_sha256"], expected)


if __name__ == "__main__":
    unittest.main()
