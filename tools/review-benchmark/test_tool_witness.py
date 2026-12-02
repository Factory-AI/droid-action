import copy
import hashlib
import hmac
import json
import unittest

import capture


class ToolWitnessTest(unittest.TestCase):
    def witness(self):
        return {
            "schema_version": 1, "scope": "root-stream-only",
            "diff_target_configured": True, "read_calls_seen": 1, "issues": [],
            "events": [{
                "kind": "task_call", "call_id": "PRIVATE-CALL", "identity_field": "id",
                "stream_session_id": "PRIVATE-ROOT", "message_id": "PRIVATE-MESSAGE",
                "observed_at": "2026-12-01T20:10:00.000Z",
                "security_role_requested": True,
            }, {
                "kind": "task_result", "call_id": "PRIVATE-CALL", "identity_field": "id",
                "stream_session_id": "PRIVATE-ROOT", "message_id": None,
                "observed_at": "2026-12-01T20:11:00.000Z",
                "call_observed": True, "is_error": False,
            }, {
                "kind": "diff_read", "call_id": "PRIVATE-READ", "identity_field": "toolUseId",
                "stream_session_id": "PRIVATE-ROOT", "message_id": None,
                "observed_at": "2026-12-01T20:12:00.000Z",
                "offset_present": True, "offset_argument": 12,
                "limit_present": False, "limit_argument": None,
            }],
        }

    def project(self, value):
        return capture.project_tool_witness(value, "ab" * 32)

    def test_hashes_source_identifiers_with_the_existing_counter_alias(self):
        result = self.project(self.witness())
        expected = "s_" + hmac.new(bytes.fromhex("ab" * 32), b"PRIVATE-CALL", hashlib.sha256).hexdigest()[:24]
        self.assertEqual(result["status"], "observed")
        self.assertEqual(len(result["events"]), 3)
        self.assertEqual(result["events"][0]["call"], expected)
        self.assertEqual(result["events"][1]["call"], expected)
        self.assertEqual(result["events"][0]["session"], result["events"][2]["session"])
        self.assertEqual(result["events"][2]["offset_argument"], 12)
        self.assertNotIn("PRIVATE-", json.dumps(result))
        self.assertNotIn("call_id", json.dumps(result))

    def test_unknown_version_bad_salt_and_missing_metadata_are_unknown_not_empty_work(self):
        value = self.witness()
        value["schema_version"] = True
        for bad in (None, {}, value):
            result = self.project(bad)
            self.assertEqual(result["status"], "unknown")
            self.assertTrue(result["issues"])
        self.assertEqual(capture.project_tool_witness(self.witness(), None)["status"], "unknown")

    def test_unknown_fields_and_issue_strings_never_escape(self):
        for mutate in (
            lambda v: v.update(secret="PRIVATE-SECRET"),
            lambda v: v["events"][0].update(prompt="PRIVATE-PROMPT"),
            lambda v: v.update(issues=["PRIVATE-UNSUPPORTED-ISSUE"]),
        ):
            value = self.witness()
            mutate(value)
            result = self.project(value)
            self.assertEqual(result["status"], "unknown")
            self.assertNotIn("PRIVATE-", json.dumps(result))

    def test_malformed_event_is_not_coerced_but_other_observed_facts_are_retained(self):
        value = self.witness()
        value["events"][2]["offset_argument"] = True
        result = self.project(value)
        self.assertEqual(result["status"], "unknown")
        self.assertEqual(len(result["events"]), 2)
        self.assertIn("invalid_tool_witness_event", result["issues"])

    def test_capped_and_unsupported_source_witnesses_remain_explicit(self):
        value = self.witness()
        value["issues"] = ["tool_witness_limit", "unrecognized_tool_schema"]
        result = self.project(value)
        self.assertEqual(result["status"], "unknown")
        self.assertEqual(result["issues"], value["issues"])
        oversized = self.witness()
        oversized["events"] = [copy.deepcopy(oversized["events"][0]) for _ in range(257)]
        self.assertEqual(self.project(oversized)["events"], [])

    def test_present_unsupported_source_facts_remain_unknown_with_other_observed_facts(self):
        value = self.witness()
        value["issues"] = ["unsupported_tool_fact"]
        value["events"][0].update(stream_session_id=None, message_id=None,
                                 security_role_requested=None, resume_requested=None)
        value["events"][1]["is_error"] = None
        result = self.project(value)
        self.assertEqual(result["status"], "unknown")
        self.assertEqual(result["issues"], ["unsupported_tool_fact"])
        self.assertEqual(len(result["events"]), 3)
        self.assertIsNone(result["events"][0]["security_role_requested"])
        self.assertIsNone(result["events"][1]["is_error"])
        self.assertEqual(result["events"][2]["offset_argument"], 12)
        self.assertNotIn("PRIVATE-", json.dumps(result))

    def test_null_required_task_facts_cannot_claim_supported_shape_even_without_writer_issue(self):
        for index, field in ((0, "security_role_requested"), (1, "is_error")):
            with self.subTest(field=field):
                value = self.witness()
                value["events"][index][field] = None
                result = self.project(value)
                self.assertEqual(result["status"], "unknown")
                self.assertEqual(result["issues"], ["unsupported_tool_fact"])
                self.assertEqual(len(result["events"]), 3)
                self.assertIsNone(result["events"][index][field])

    def test_scope_and_empty_read_arguments_do_not_become_child_or_full_file_coverage(self):
        value = self.witness()
        value["scope"] = "all-children"
        self.assertEqual(self.project(value)["status"], "unknown")
        result = self.project(self.witness())
        self.assertEqual(result["scope"], "root-stream-only")
        self.assertIsNone(result["events"][2]["limit_argument"])
        self.assertNotIn("full_file", result["events"][2])

    def test_resume_boolean_is_preserved_and_missing_is_unknown_not_fresh(self):
        value = self.witness()
        value["events"][0]["resume_requested"] = False
        result = self.project(value)
        self.assertEqual(result["status"], "observed")
        self.assertIs(result["events"][0]["resume_requested"], False)
        self.assertIsNone(self.project(self.witness())["events"][0]["resume_requested"])
        value["events"][0]["resume_requested"] = "false"
        result = self.project(value)
        self.assertEqual(result["status"], "unknown")
        self.assertEqual(len(result["events"]), 2)

    def test_new_witness_times_require_exact_ascii_utc_milliseconds_and_valid_calendar(self):
        for timestamp in (
            "2026-11-30§20:10:00,123456789+00:00",
            "2026-12-01X20:10:00.000Z", "2026-12-01界20:10:00.000Z",
            "2026-12-01T20:10:00.000000Z", "2026-12-01T20:10:00.0001Z",
            "2026-12-01T20:10:00.000+00:00", "2026-02-29T20:10:00.000Z",
            "2026-02-30T20:10:00.000Z", "2026-12-01T24:10:00.000Z",
            "2026-12-01T20:60:00.000Z", "2026-12-01T20:10:60.000Z",
            "２０２６-12-01T20:10:00.000Z",
        ):
            with self.subTest(timestamp=timestamp):
                value = self.witness()
                value["events"][0]["observed_at"] = timestamp
                result = self.project(value)
                self.assertEqual(result["status"], "unknown")
                self.assertEqual(len(result["events"]), 2)
                self.assertIn("invalid_tool_witness_event", result["issues"])
                self.assertNotIn(timestamp, json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    unittest.main()
