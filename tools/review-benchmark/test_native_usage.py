"""Synthetic-only tests. No host sessions, network, CLI or provider access."""
from datetime import datetime, timedelta, timezone
from decimal import Decimal
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SOURCE = Path(__file__).with_name("native_usage.py")
SPEC = importlib.util.spec_from_file_location("native_usage", SOURCE)
native = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(native)


class CollectorTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="task32-synthetic-")
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name) / "sessions"
        self.root.mkdir()
        self.before = native.snapshot([self.root])
        self.ledger = {"schema_version": 1, "complete": True, "terminal": True, "starts": []}
        self.pins = {"action_commit": "a" * 40, "caller_sha256": "b" * 64,
                     "case_sha256": "c" * 64, "sessions": {}}

    def record(self, identity, own=10, children=None):
        children = children or {}
        usage = lambda v: {key: v for key in native.FIELDS}
        value = {"tokenUsage": usage(own),
                 "inclusiveTokenUsage": usage(native.add([own, *children.values()])),
                 "childInclusiveTokenUsageBySessionId": {key: usage(v) for key, v in children.items()},
                 "private_prompt": "NEVER_EXPORT_THIS_SECRET"}
        (self.root / (identity + ".settings.json")).write_text(native.encode(value))
        self.pins["sessions"][identity] = {**{key: "d" * 64 for key in native.PROFILE},
                                           "cli_version": "1.2.3"}
        return value

    def start(self, identity, phase="candidate", attempt=1, outcome="success"):
        observed = datetime.now(timezone.utc).isoformat()
        self.ledger["starts"].append({"start_id": "private-start-" + str(len(self.ledger["starts"])),
                                      "session_id": identity, "phase": phase, "attempt": attempt,
                                      "outcome": outcome, "started_at": observed, "ended_at": observed})

    def receipt(self):
        return native.collect(self.before, [self.root], self.ledger, self.pins)

    def test_inclusive_child_and_grandchild_once(self):
        self.record("private-grandchild", 3)
        self.record("private-security", 2, {"private-grandchild": 3})
        self.record("private-root", 10, {"private-security": 5})
        self.start("private-root")
        result = self.receipt()
        self.assertEqual(result["status"], "complete")
        self.assertEqual(result["usage"]["factory_credits"], 15)
        self.assertEqual(result["root_sessions"], 1)
        self.assertEqual(len(result["nodes"]), 3)

    def test_failed_retry_and_validator_all_retained(self):
        for identity, cost, phase, attempt, outcome in [
            ("failed", 4, "candidate", 1, "failure"),
            ("retry", 7, "candidate", 2, "success"),
            ("validate", 3, "validator", 1, "success"),
        ]:
            self.record(identity, cost)
            self.start(identity, phase, attempt, outcome)
        self.assertEqual(self.receipt()["usage"]["factory_credits"], 14)

    def test_primary_shadow_and_strict_retry_roots(self):
        for identity, cost, phase, attempt in [
            ("primary", 3, "risk_primary", 1), ("strict", 5, "risk_primary", 2),
            ("shadow", 7, "risk_shadow", 1), ("shadow-strict", 11, "risk_shadow", 2),
        ]:
            self.record(identity, cost)
            self.start(identity, phase, attempt)
        self.assertEqual(self.receipt()["usage"]["factory_credits"], 26)

    def test_throw_before_attempt_persistence_is_unknown_not_free(self):
        self.record("known", 7)
        self.start("known")
        self.start(None, "risk_primary", outcome="timeout")
        result = self.receipt()
        self.assertEqual(result["status"], "unknown")
        self.assertIsNone(result["usage"]["factory_credits"])
        self.assertEqual(result["observed_root_usage_not_complete_total"]["factory_credits"], 7)
        self.assertEqual(len(result["starts"]), 2)

    def test_unobserved_root_or_incomplete_ledger_denies_total(self):
        self.record("root")
        self.assertIn("unobserved_root_start", self.receipt()["issues"])
        self.start("root")
        self.ledger["complete"] = False
        self.assertIsNone(self.receipt()["usage"]["factory_credits"])

    def test_missing_late_descendant_is_unknown(self):
        self.record("root", 10, {"missing-child": 5})
        self.start("root")
        self.assertIn("missing_descendant", self.receipt()["issues"])

    def test_cycle_and_duplicate_parent_are_unknown(self):
        self.record("a", 0, {"b": 10})
        self.record("b", 0, {"a": 10})
        self.start("a")
        self.assertIn("graph_cycle", self.receipt()["issues"])
        self.record("b", 10)
        self.record("c", 1, {"b": 10})
        self.assertIn("invalid_parentage", self.receipt()["issues"])

    def test_changed_preexisting_record_denies_total(self):
        self.record("existing")
        self.before = native.snapshot([self.root])
        self.record("existing", 12)
        self.record("root", 5)
        self.start("root")
        self.assertIn("preexisting_record_changed_or_missing", self.receipt()["issues"])

    def test_unchanged_preexisting_record_is_not_charged(self):
        self.record("existing", 100)
        self.before = native.snapshot([self.root])
        self.record("new", 5)
        self.start("new")
        self.assertEqual(self.receipt()["usage"]["factory_credits"], 5)

    def test_missing_credit_or_invalid_child_credit_is_unknown(self):
        value = self.record("root")
        self.start("root")
        del value["inclusiveTokenUsage"]["factoryCredits"]
        (self.root / "root.settings.json").write_text(json.dumps(value))
        self.assertIsNone(self.receipt()["usage"]["factory_credits"])
        self.assertEqual(self.receipt()["status"], "unknown")
        self.record("child", 5)
        value = self.record("root", 10, {"child": 5})
        value["childInclusiveTokenUsageBySessionId"]["child"]["factoryCredits"] = 6
        (self.root / "root.settings.json").write_text(json.dumps(value))
        self.assertIsNone(self.receipt()["usage"]["factory_credits"])

    def test_exact_decimal_precision_and_thinking_not_double_added(self):
        self.record("root", Decimal("0.123456789012345678901234567890123456789"))
        self.record("validator", Decimal("0.000000000000000000000000000000000000001"))
        self.start("root")
        self.start("validator", "validator")
        result = self.receipt()
        expected = Decimal("0.123456789012345678901234567890123456790")
        self.assertEqual(result["usage"]["factory_credits"], expected)
        self.assertEqual(native.load_bytes(native.encode(result))["usage"]["factory_credits"], expected)

    def test_explicit_native_zero_is_valid_but_empty_inventory_not_zero(self):
        self.assertIsNone(self.receipt()["usage"]["factory_credits"])
        self.record("root", 0)
        self.start("root", outcome="failure")
        self.assertEqual(self.receipt()["usage"]["factory_credits"], 0)

    def test_metadata_and_identity_never_exported(self):
        self.record("private-session-identity")
        self.start("private-session-identity")
        self.pins["untrusted"] = "NEVER_EXPORT_THIS_SECRET"
        result = native.encode(self.receipt())
        for forbidden in ("NEVER_EXPORT_THIS_SECRET", "private-session-identity",
                          "private-start-", self.tmp.name, "private_prompt"):
            self.assertNotIn(forbidden, result)

    def test_unknown_profile_is_not_model_or_settings_proof(self):
        self.record("root")
        self.start("root")
        self.pins["sessions"] = {}
        result = self.receipt()
        self.assertEqual(result["status"], "complete")
        self.assertEqual(result["provenance_status"], "unknown")

    def test_unsupported_schema_and_malformed_file_stay_unknown(self):
        self.start("root")
        path = self.root / "root.settings.json"
        for body in ('{"tokenUsage":null}', "{bad json", "[]"):
            path.write_text(body)
            self.assertEqual(self.receipt()["status"], "unknown")

    def test_running_unknown_and_out_of_window_starts_are_unknown(self):
        self.record("root")
        self.start("root")
        self.ledger["terminal"] = False
        self.assertIn("terminal_evidence_missing", self.receipt()["issues"])
        self.ledger["terminal"] = True
        self.ledger["starts"][0]["started_at"] = (
            datetime.now(timezone.utc) - timedelta(days=1)).isoformat()
        self.assertIn("start_outside_capture_or_time_unknown", self.receipt()["issues"])

    def test_leaf_omitted_child_map_preserves_prior_collector_semantics(self):
        value = self.record("root")
        del value["childInclusiveTokenUsageBySessionId"]
        (self.root / "root.settings.json").write_text(json.dumps(value))
        self.start("root")
        self.assertEqual(self.receipt()["status"], "complete")

    def test_malformed_witnesses_are_unknown_without_exporting_text(self):
        self.record("root")
        self.start("root")
        self.before["issues"] = ["NEVER_EXPORT_THIS_SECRET"]
        self.ledger["starts"].append({"start_id": [], "session_id": {},
                                      "phase": [], "outcome": {}})
        result = self.receipt()
        self.assertEqual(result["status"], "unknown")
        self.assertNotIn("NEVER_EXPORT_THIS_SECRET", native.encode(result))
        self.assertEqual(native.collect(None, [self.root], None, None)["status"], "unknown")

    def test_duplicate_start_binding_and_identity_are_unknown(self):
        self.record("root")
        self.start("root")
        self.ledger["starts"].append(dict(self.ledger["starts"][0]))
        result = self.receipt()
        self.assertIn("unmatched_or_duplicate_start", result["issues"])
        self.assertIn("duplicate_or_missing_start_identity", result["issues"])

    def test_observed_child_start_must_agree_with_native_parent(self):
        self.record("child", 5)
        self.record("root", 10, {"child": 5})
        self.start("root")
        self.start("child", "security")
        self.assertIn("start_parent_mismatch", self.receipt()["issues"])
        self.ledger["starts"][-1]["parent_session_id"] = "root"
        self.assertEqual(self.receipt()["usage"]["factory_credits"], 15)

    def test_boolean_schema_version_is_not_supported(self):
        self.record("root")
        self.start("root")
        self.ledger["schema_version"] = True
        self.assertEqual(self.receipt()["status"], "unknown")

    def test_symlink_and_oversized_metadata_are_not_silently_ignored(self):
        self.record("root")
        self.start("root")
        other = self.root / "extra.settings.json"
        other.symlink_to(self.root / "root.settings.json")
        self.assertIn("inventory_symlink", self.receipt()["issues"])
        other.unlink()
        other.write_bytes(b" " * (native.MAX_BYTES + 1))
        self.assertIn("inventory_record_unreadable", self.receipt()["issues"])

    def test_boolean_negative_and_nonfinite_counters_are_unknown(self):
        self.start("root")
        for value in (True, -1):
            record = self.record("root")
            record["inclusiveTokenUsage"]["factoryCredits"] = value
            (self.root / "root.settings.json").write_text(json.dumps(record))
            self.assertIsNone(self.receipt()["usage"]["factory_credits"])
        (self.root / "root.settings.json").write_text('{"tokenUsage":NaN}')
        self.assertEqual(self.receipt()["status"], "unknown")

    def test_opaque_aliases_stable_and_native_error_text_not_exported(self):
        self.record("root")
        self.start("root")
        first = self.receipt()
        self.assertEqual(first["nodes"][0]["id"], self.receipt()["nodes"][0]["id"])
        self.ledger["starts"][0]["outcome"] = "NEVER_EXPORT_THIS_SECRET"
        self.pins["sessions"]["root"]["cli_version"] = "1.2.3+NEVER_EXPORT_THIS_SECRET"
        result = self.receipt()
        self.assertNotIn("NEVER_EXPORT_THIS_SECRET", native.encode(result))
        self.assertEqual(result["provenance_status"], "unknown")

    def test_duplicate_members_rejected_at_all_depths_and_after_escape_decoding(self):
        samples = [
            '{"secret_key":1,"secret_key":2}',
            '{"secret_key":1,"secret_key":1}',
            r'{"secret_key":1,"\u0073ecret_key":2}',
            r'{"outer":[{"\u0061":1,"a":2}]}',
            '{"metadata":{"nested":{"secret_key":"secret_value","secret_key":2}}}',
            r'{"outer":{"\u00e9":1,"é":2}}',
        ]
        for sample in samples:
            with self.subTest(sample=sample):
                with self.assertRaises(ValueError) as error:
                    native.load_bytes(sample)
                self.assertEqual(str(error.exception), "duplicate_json_member")
                self.assertNotIn("secret", str(error.exception))

    def test_duplicate_native_counter_is_unknown_and_other_node_counters_survive(self):
        self.record("root", 10)
        path = self.root / "root.settings.json"
        body = path.read_text().replace(
            '"factoryCredits":10', '"factoryCredits":999,"factoryCredits":10', 1)
        path.write_text(body)
        self.record("other", 7)
        self.start("root")
        self.start("other", "validator")
        result = self.receipt()
        self.assertEqual(result["status"], "unknown")
        self.assertIsNone(result["usage"]["factory_credits"])
        self.assertTrue(any(node["own"]["factory_credits"] == 7 for node in result["nodes"]))

    def test_duplicate_external_witnesses_rejected_by_real_report_entrypoint(self):
        self.record("root", 9)
        self.start("root")
        originals = {"before": native.encode(self.before), "starts": native.encode(self.ledger),
                     "pins": native.encode(self.pins)}
        variants = [
            ("before", originals["before"].replace(
                '"schema_version":1', '"schema_version":0,"schema_version":1', 1)),
            ("starts", originals["starts"].replace(
                '"complete":true', '"complete":false,"complete":true', 1)),
            ("pins", originals["pins"].replace(
                '"case_sha256":', '"case_sha256":"NEVER_EXPORT_THIS_SECRET","case_sha256":', 1)),
            ("pins", originals["pins"].replace(
                '"binary_sha256":', '"binary_sha256":"bad","binary_sha256":', 1)),
            ("pins", originals["pins"][:-1] + r',"unused":[{"a":1,"\u0061":2}]}'),
        ]
        paths = {key: Path(self.tmp.name) / (key + ".json") for key in originals}
        for index, (changed, body) in enumerate(variants):
            with self.subTest(input=changed, variant=index):
                for key, path in paths.items():
                    path.write_text(body if key == changed else originals[key])
                out = Path(self.tmp.name) / ("duplicate-" + str(index) + ".json")
                process = subprocess.run(
                    [sys.executable, "-B", str(SOURCE), "report", "--roots", str(self.root),
                     "--before", str(paths["before"]), "--starts", str(paths["starts"]),
                     "--pins", str(paths["pins"]), "--out", str(out)],
                    check=True, capture_output=True, text=True)
                result = native.load_bytes(out.read_bytes())
                self.assertEqual(result["status"], "unknown")
                self.assertIsNone(result["usage"]["factory_credits"])
                self.assertEqual(result["observed_root_usage_not_complete_total"]["factory_credits"], 9)
                self.assertNotIn("NEVER_EXPORT_THIS_SECRET",
                                 out.read_text() + process.stdout + process.stderr)

    def test_non_json_constants_are_rejected_without_value_disclosure(self):
        for constant in ("NaN", "Infinity", "-Infinity"):
            for sample in (constant, '{"nested":[' + constant + ']}'):
                with self.subTest(constant=constant, nested=sample.startswith("{")):
                    with self.assertRaises(ValueError) as error:
                        native.load_bytes(sample)
                    self.assertEqual(str(error.exception), "nonfinite_json")

    def test_binary_float_rollup_mismatch_remains_unknown_without_tolerance(self):
        self.record("child", Decimal("0.2"))
        record = self.record("root", Decimal("0.1"), {"child": Decimal("0.2")})
        record["inclusiveTokenUsage"]["factoryCredits"] = Decimal("0.30000000000000004")
        (self.root / "root.settings.json").write_text(native.encode(record))
        self.start("root")
        result = self.receipt()
        self.assertEqual(result["status"], "unknown")
        self.assertIsNone(result["usage"]["factory_credits"])

    def test_cli_uses_only_explicit_temporary_roots_and_private_outputs(self):
        state = Path(self.tmp.name) / "before.json"
        subprocess.run([sys.executable, "-B", str(SOURCE), "snapshot", "--roots", str(self.root),
                        "--out", str(state)], check=True, capture_output=True)
        self.assertEqual(os.stat(state).st_mode & 0o777, 0o600)
        self.before = native.load_bytes(state.read_bytes())
        self.record("root", 9)
        self.start("root")
        ledger, pins, out = [Path(self.tmp.name) / name for name in ("starts.json", "pins.json", "out.json")]
        ledger.write_text(native.encode(self.ledger))
        pins.write_text(native.encode(self.pins))
        subprocess.run([sys.executable, "-B", str(SOURCE), "report", "--roots", str(self.root),
                        "--before", str(state), "--starts", str(ledger), "--pins", str(pins),
                        "--out", str(out)], check=True, capture_output=True)
        self.assertEqual(native.load_bytes(out.read_bytes())["usage"]["factory_credits"], 9)
        self.assertEqual(os.stat(out).st_mode & 0o777, 0o600)
        ledger.write_text("{malformed")
        out = Path(self.tmp.name) / "unknown.json"
        subprocess.run([sys.executable, "-B", str(SOURCE), "report", "--roots", str(self.root),
                        "--before", str(state), "--starts", str(ledger), "--pins", str(pins),
                        "--out", str(out)], check=True, capture_output=True)
        self.assertEqual(native.load_bytes(out.read_bytes())["status"], "unknown")


if __name__ == "__main__":
    unittest.main(verbosity=2)
