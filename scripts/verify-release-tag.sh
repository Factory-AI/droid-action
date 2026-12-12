#!/usr/bin/env bash
# Fails unless <tag> is an annotated tag, signed under that same name, whose SSH
# signature verifies against <allowed-signers-file> for the tagger's own email.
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

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
git cat-file tag "$ref" >"$work/tag"

# Any ref can point at an older signed tag object, so the name inside the signed
# object has to match the ref being released.
signed_name="$(awk '/^$/ { exit } /^tag / { print substr($0, 5); exit }' "$work/tag")"
[[ "$signed_name" == "$tag" ]] ||
  fail "points at a tag object signed as '$signed_name', not '$tag'"

sig_start='-----BEGIN SSH SIGNATURE-----'
grep -qxF -- "$sig_start" "$work/tag" || fail "has no SSH signature"
awk -v s="$sig_start" '$0 == s { exit } { print }' "$work/tag" >"$work/payload"
awk -v s="$sig_start" '$0 == s { on = 1 } on { print }' "$work/tag" >"$work/signature"

tagger_email="$(git for-each-ref --format='%(taggeremail)' "$ref")"
tagger_email="${tagger_email#<}"
tagger_email="${tagger_email%>}"
[[ -n "$tagger_email" ]] || fail "has no tagger email"

if ! output="$(git -c gpg.ssh.allowedSignersFile="$signers" verify-tag "$ref" 2>&1)"; then
  printf '%s\n' "$output"
  fail "signature does not verify against '$signers'"
fi

# git reports the first principal that matches the key, which may not be the
# tagger when one key is listed under several emails, so check the tagger directly.
if ! output="$(ssh-keygen -Y verify -f "$signers" -I "$tagger_email" -n git \
  -s "$work/signature" <"$work/payload" 2>&1)"; then
  printf '%s\n' "$output"
  fail "signed by a key that is not registered for the tagger email <$tagger_email>"
fi
printf '%s\n' "$output"

echo "$tag: annotated, SSH-signed by <$tagger_email>"
