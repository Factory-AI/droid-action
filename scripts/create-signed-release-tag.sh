#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C GIT_NO_REPLACE_OBJECTS=1

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

[[ $# == 3 ]] || fail "Usage: bash $0 vMAJOR.MINOR.PATCH COMMIT_OID OPENPGP_PRIMARY_FINGERPRINT"
tag=$1
target=$2
fingerprint=$3

[[ $tag =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] ||
  fail 'expected vMAJOR.MINOR.PATCH (not a floating alias)'
# A 40-digit hexadecimal string can be an abbreviation in a SHA-256 repo.
# Requiring the canonical commit ID also rejects annotated tag object IDs.
if [[ ! $target =~ ^([a-f0-9]{40}|[a-f0-9]{64})$ ]] ||
  ! resolved=$(git rev-parse --verify --quiet "$target^{commit}") ||
  [[ $resolved != "$target" ]]; then
  fail 'expected a full commit object ID in this checkout (lowercase hex)'
fi
[[ $fingerprint =~ ^([A-F0-9]{40}|[A-F0-9]{64})$ ]] ||
  fail 'expected an OpenPGP primary key fingerprint in uppercase hex'

ref="refs/tags/$tag"
if git show-ref --verify --quiet "$ref"; then
  fail "tag already exists: $ref"
fi

# Never force or publish a tag. Use only an already-approved signing key.
git -c gpg.format=openpgp tag --sign --local-user "$fingerprint" \
  --message "droid-action $tag" -- "$tag" "$target" ||
  fail 'failed to sign release tag'

verification_error="verification failed; do not publish the local $ref"
if ! object=$(git rev-parse --verify --quiet "$ref^{tag}") ||
  ! peeled=$(git rev-parse --verify --quiet "$object^{commit}") ||
  [[ $peeled != "$target" ]]; then
  fail "$verification_error"
fi
if ! status=$(git verify-tag --raw "$object" 2>&1); then
  fail "$verification_error"
fi

# VALIDSIG includes both the actual signing key and the primary fingerprint.
# Check the primary so an authorized key can use a dedicated signing subkey.
if ! awk -v fingerprint="$fingerprint" '
  $1 == "[GNUPG:]" && $2 == "VALIDSIG" && $12 == fingerprint { valid++ }
  $1 == "[GNUPG:]" && $2 ~ /^(EXPSIG|EXPKEYSIG|REVKEYSIG)$/ { bad++ }
  END { exit !(valid == 1 && !bad) }
' <<<"$status"; then
  fail "$verification_error"
fi

printf 'Verified local tag: %s\nTag object: %s\nCommit: %s\nSigner primary fingerprint: %s\n' \
  "$tag" "$object" "$peeled" "$fingerprint"
