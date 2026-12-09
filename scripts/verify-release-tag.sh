#!/usr/bin/env bash
# Fails unless <tag> is an annotated tag carrying an SSH signature from a key in
# <allowed-signers-file>, and the signer's principal is the tagger's email.
# GitLab and GitHub only show "Verified" when the signing key's account owns the
# tagger email, so a valid signature from the wrong identity is still rejected.
set -euo pipefail

usage="usage: verify-release-tag.sh <tag> <allowed-signers-file>"
tag="${1:?$usage}"
signers="${2:?$usage}"

fail() {
  echo "::error title=Release tag not verified::$tag: $*"
  exit 1
}

[[ -f "$signers" ]] || fail "allowed signers file '$signers' not found"
grep -Eq '^[[:space:]]*[^#[:space:]]' "$signers" ||
  fail "no allowed signers configured in '$signers'"

ref="refs/tags/$tag"
git rev-parse -q --verify "$ref" >/dev/null || fail "tag does not exist locally"

type="$(git cat-file -t "$ref")"
[[ "$type" == "tag" ]] ||
  fail "is a lightweight tag (points at a $type); release tags must be annotated and signed"

git cat-file -p "$ref" | grep -q -- '-----BEGIN SSH SIGNATURE-----' ||
  fail "has no SSH signature"

tagger_email="$(git for-each-ref --format='%(taggeremail)' "$ref")"
tagger_email="${tagger_email#<}"
tagger_email="${tagger_email%>}"
[[ -n "$tagger_email" ]] || fail "has no tagger email"

if ! output="$(git -c gpg.ssh.allowedSignersFile="$signers" verify-tag "$tag" 2>&1)"; then
  printf '%s\n' "$output"
  fail "signature does not verify against '$signers'"
fi
printf '%s\n' "$output"

grep -qF "Good \"git\" signature for $tagger_email with " <<<"$output" ||
  fail "signed by a key that is not registered for the tagger email <$tagger_email>"

echo "$tag: annotated, SSH-signed by <$tagger_email>"
