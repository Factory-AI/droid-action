"""Seal the bounded private inspection allowlist using installed OpenSSL CMS AES-256-GCM."""
import argparse
import fcntl
import hashlib
import io
import os
from pathlib import Path
import subprocess
import zipfile

import capture
import inspection
import native_usage as native


def seal(state, certificate, certificate_sha256, output, openssl="/usr/bin/openssl"):
    state = capture.private_directory(state)
    certificate = Path(certificate)
    output = Path(output)
    if not certificate.is_absolute() or not output.is_absolute() or output.exists():
        raise ValueError("invalid_sealed_output_or_certificate")
    certificate_bytes = native.counter_bytes(certificate)
    if hashlib.sha256(certificate_bytes).hexdigest() != certificate_sha256:
        raise ValueError("certificate_digest_mismatch")
    manifest_path = state / "inspection-manifest.json"
    manifest = native.load_bytes(native.counter_bytes(manifest_path))
    buffer = io.BytesIO()
    total = 0
    names = set()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for item in manifest["files"]:
            name = item["name"]
            if name not in {"review_candidates.json", "review_validated.json", "receipt.json", "validator-tools.json"} or name in names:
                raise ValueError("unexpected_inspection_member")
            names.add(name)
            data = native.counter_bytes(state / "inspection" / name)
            total += len(data)
            if total > inspection.MAX_BUNDLE or hashlib.sha256(data).hexdigest() != item["sha256"]:
                raise ValueError("inspection_size_or_integrity")
            archive.writestr(name, data)
        archive.writestr("manifest.json", native.encode(manifest))
    if len(buffer.getbuffer()) > inspection.MAX_BUNDLE:
        raise ValueError("inspection_size")
    # OpenSSL receives plaintext on stdin; no plaintext ZIP or key is written by CI.
    if not hasattr(os, "memfd_create") or not hasattr(fcntl, "F_ADD_SEALS"):
        raise ValueError("immutable_certificate_transport_unavailable")
    certificate_fd = os.memfd_create("task32-verified-public-certificate", os.MFD_CLOEXEC | os.MFD_ALLOW_SEALING)
    try:
        offset = 0
        while offset < len(certificate_bytes):
            offset += os.write(certificate_fd, certificate_bytes[offset:])
        fcntl.fcntl(certificate_fd, fcntl.F_ADD_SEALS,
                    fcntl.F_SEAL_WRITE | fcntl.F_SEAL_GROW | fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_SEAL)
        os.lseek(certificate_fd, 0, os.SEEK_SET)
        if os.read(certificate_fd, len(certificate_bytes) + 1) != certificate_bytes:
            raise ValueError("immutable_certificate_copy_mismatch")
        os.lseek(certificate_fd, 0, os.SEEK_SET)
        descriptor = os.open(output, os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_WRONLY, 0o600)
        try:
            with os.fdopen(descriptor, "wb") as stream:
                result = subprocess.run(
                    [openssl, "cms", "-encrypt", "-aes-256-gcm", "-binary", "-outform", "DER",
                     "-recip", f"/proc/self/fd/{certificate_fd}"],
                    input=buffer.getvalue(), stdout=stream, stderr=subprocess.PIPE, timeout=30,
                    pass_fds=(certificate_fd,),
                )
            if result.returncode:
                raise ValueError("encryption_failed")
        except Exception:
            output.unlink(missing_ok=True)
            raise
    finally:
        os.close(certificate_fd)
    receipt = {"schema_version": 1, "cipher": "OpenSSL-CMS-AuthEnvelopedData-AES-256-GCM",
               "certificate_sha256": certificate_sha256, "plaintext_bytes": total,
               "ciphertext_bytes": output.stat().st_size,
               "ciphertext_sha256": hashlib.sha256(output.read_bytes()).hexdigest(),
               "sealer_sha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest()}
    native.write_private(output.with_suffix(output.suffix + ".receipt.json"), receipt)
    return receipt


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--state-dir", required=True)
    parser.add_argument("--certificate", required=True)
    parser.add_argument("--certificate-sha256", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    seal(args.state_dir, args.certificate, args.certificate_sha256, args.out)


if __name__ == "__main__":
    main()
