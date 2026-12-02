import hashlib
import io
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
import zipfile

import capture
import inspection
import native_usage as native
import seal


class InspectionTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.root.chmod(0o700)
        self.observer = self.root / "observer"
        self.observer.mkdir(mode=0o700)
        self.cert = self.root / "public.pem"
        self.key = self.root / "local-only.key"

    def tool(self, command):
        (self.observer / "root.events.jsonl").write_text(json.dumps({"phase": "validator"}) + "\n")
        (self.observer / "root.stdout").write_text(json.dumps({
            "type": "tool_call", "toolId": "Execute",
            "session_id": "DO-NOT-EXPORT-IDENTITY", "parameters": {"command": command},
        }) + "\n" + json.dumps({"type": "tool_result", "output": "DO-NOT-EXPORT-RESULT"}) + "\n")

    def test_only_relevant_arguments_no_result_identity_or_raw_stream(self):
        self.tool("python3 copy.py review_candidates.json review_validated.json")
        minimized = inspection.minimize(self.observer)
        self.assertEqual(len(minimized["calls"]), 1)
        serialized = native.encode(minimized)
        self.assertNotIn("DO-NOT-EXPORT", serialized)
        self.assertIn("copy.py", serialized)

    def test_auth_environment_network_dumps_are_omitted_not_redacted_into_claim(self):
        for command in (
            "env > review_validated.json",
            "printenv; cp review_candidates.json review_validated.json",
            "curl -H Authorization:bearer review_validated.json",
            "cat /proc/self/environ > review_validated.json",
            "cat ~/.factory/settings.json > review_validated.json",
        ):
            self.tool(command)
            minimized = inspection.minimize(self.observer)
            self.assertEqual(minimized["calls"], [])
            self.assertEqual(minimized["generation_strategy"], "unknown")
            self.assertIn("sensitive_or_unnecessary_call_omitted", minimized["issues"])

    def test_real_openssl_gcm_roundtrip_authentication_and_size_gate(self):
        result = subprocess.run([
            "/usr/bin/openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
            "-subj", "/CN=synthetic-offline-test", "-keyout", str(self.key), "-out", str(self.cert),
        ], stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=15)
        self.assertEqual(result.returncode, 0)
        self.key.chmod(0o600)
        source = self.root / "review_validated.json"
        source.write_text('{"comments":[],"synthetic":"PRIVATE"}')
        capture.freeze_private(self.root, [str(source)])
        output = self.root / "sealed.der"
        receipt = seal.seal(self.root, self.cert, hashlib.sha256(self.cert.read_bytes()).hexdigest(), output)
        self.assertNotIn(b"PRIVATE", output.read_bytes())
        self.assertEqual(output.stat().st_mode & 0o777, 0o600)
        def decrypt(path):
            return subprocess.run([
                "/usr/bin/openssl", "cms", "-decrypt", "-binary", "-inform", "DER",
                "-in", str(path), "-recip", str(self.cert), "-inkey", str(self.key),
            ], capture_output=True, timeout=15)
        clear = decrypt(output)
        self.assertEqual(clear.returncode, 0)
        with zipfile.ZipFile(io.BytesIO(clear.stdout)) as archive:
            self.assertEqual(archive.namelist(), ["review_validated.json", "manifest.json"])
            self.assertEqual(archive.read("review_validated.json"), source.read_bytes())
        damaged = self.root / "tampered.der"
        data = bytearray(output.read_bytes())
        data[-1] ^= 1
        damaged.write_bytes(data)
        self.assertNotEqual(decrypt(damaged).returncode, 0)
        self.assertEqual(receipt["ciphertext_sha256"], hashlib.sha256(output.read_bytes()).hexdigest())
        previous = inspection.MAX_BUNDLE
        try:
            inspection.MAX_BUNDLE = 1
            with self.assertRaisesRegex(ValueError, "size"):
                seal.seal(self.root, self.cert, receipt["certificate_sha256"], self.root / "oversized.der")
            self.assertFalse((self.root / "oversized.der").exists())
        finally:
            inspection.MAX_BUNDLE = previous
        with self.assertRaisesRegex(ValueError, "digest"):
            seal.seal(self.root, self.cert, "0" * 64, self.root / "wrong-key.der")
        self.assertFalse((self.root / "wrong-key.der").exists())


if __name__ == "__main__":
    unittest.main()
