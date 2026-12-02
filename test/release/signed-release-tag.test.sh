#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
create_tag="$root/scripts/create-signed-release-tag.sh"
work=$(mktemp -d)
cleanup() {
  for home in "$work/signer" "$work/verifier"; do
    GNUPGHOME="$home" gpgconf --kill gpg-agent || true
  done
  rm -r -- "$work"
}
trap cleanup EXIT

mkdir -m 700 "$work/signer" "$work/verifier"
export GNUPGHOME="$work/signer"
gpg --batch --pinentry-mode loopback --passphrase '' --quick-generate-key \
  'Disposable Release Test <release-test@example.invalid>' ed25519 cert 1d
fingerprint=$(gpg --batch --with-colons --list-keys | awk -F: '$1 == "fpr" { print $10; exit }')
gpg --batch --pinentry-mode loopback --passphrase '' --quick-add-key "$fingerprint" ed25519 sign 1d
subkey=$(gpg --batch --with-colons --list-keys "$fingerprint" | awk -F: '$1 == "sub" { subkey=1 } subkey && $1 == "fpr" { print $10; exit }')

cd -- "$work"
git init --quiet --object-format=sha1 source
cd source
git var GIT_COMMITTER_IDENT >/dev/null
git commit --quiet --no-gpg-sign --allow-empty -m 'Test release target'
target=$(git rev-parse HEAD)
git commit --quiet --no-gpg-sign --allow-empty -m 'Different test target'
other=$(git rev-parse HEAD)
tag=v14.1.0
ref=refs/tags/$tag
alternate=v14.2.0
alternate_ref=refs/tags/$alternate

reject() {
  local expected=$1
  shift
  if "$@" >"$work/error" 2>&1; then
    printf 'Expected rejection: %s\n' "$expected" >&2
    exit 1
  fi
  if ! grep -Fq -- "$expected" "$work/error"; then
    printf 'Wrong failure; expected: %s\n' "$expected" >&2
    return 1
  fi
  printf 'ok - rejects %s\n' "$expected"
}

reject 'expected vMAJOR.MINOR.PATCH' bash "$create_tag" v14 "$target" "$fingerprint"
reject 'expected a full commit object ID' bash "$create_tag" "$tag" HEAD "$fingerprint"
reject 'expected an OpenPGP primary key fingerprint' bash "$create_tag" "$tag" "$target" ''

GNUPGHOME="$work/verifier" reject 'failed to sign release tag' bash "$create_tag" "$tag" "$target" "$fingerprint"
! git show-ref --verify --quiet "$ref" || { echo "Tag was created without a key" >&2; exit 1; }

bash "$create_tag" "$tag" "$target" "$fingerprint"
object=$(git rev-parse "$ref")
[[ $(git cat-file -t "$object") == tag ]]
[[ $(git rev-parse "$ref^{commit}") == "$target" ]]
printf 'ok - signs the exact target with a signing subkey even when HEAD differs\n'

reject 'expected a full commit object ID' bash "$create_tag" v14.4.0 "$object" "$fingerprint"
reject 'expected a full commit object ID' bash "$create_tag" v14.4.0 "${target^^}" "$fingerprint"
reject 'tag already exists' bash "$create_tag" "$tag" "$other" "$fingerprint"
[[ $(git rev-parse "$ref") == "$object" ]]

reject 'verification failed; do not publish' bash "$create_tag" v14.3.0 "$other" "$subkey"
git verify-tag v14.3.0 >/dev/null 2>&1

git init --quiet --object-format=sha256 "$work/sha256"
(
  cd -- "$work/sha256"
  git commit --quiet --no-gpg-sign --allow-empty -m 'SHA-256 test release target'
  full=$(git rev-parse HEAD)
  [[ ${#full} == 64 ]]
  reject 'expected a full commit object ID' bash "$create_tag" "$tag" "${full:0:40}" "$fingerprint"
  ! git show-ref --verify --quiet "$ref" || { echo "Tag was created from an abbreviation" >&2; exit 1; }
  result=$(bash "$create_tag" "$tag" "$full" "$fingerprint")
  grep -Fxq "Commit: $full" <<<"$result"
  [[ $(git rev-parse "$ref^{commit}") == "$full" ]]
  git verify-tag "$ref" >/dev/null 2>&1
  printf 'ok - signs, verifies and reports the exact full SHA-256 commit ID\n'
)

bash "$create_tag" "$alternate" "$other" "$fingerprint"
git init --quiet --bare --object-format=sha1 "$work/official"
git -C "$work/official" fetch --quiet --no-tags "$work/source" "$ref:$ref"
git init --quiet --bare --object-format=sha1 "$work/customer"
git -C "$work/customer" fetch --quiet --no-tags "$work/official" "$ref:$ref"
gpg --batch --export "$fingerprint" >"$work/test-public-key.gpg"
export GNUPGHOME="$work/verifier"
reject "Can't check signature" env LC_ALL=C git -C "$work/customer" tag -v "$tag"
gpg --batch --import "$work/test-public-key.gpg"
for mirror in "$work/official" "$work/customer"; do
  [[ $(git -C "$mirror" rev-parse "$ref") == "$object" ]]
  [[ $(git -C "$mirror" rev-parse "$ref^{commit}") == "$target" ]]
  git -C "$mirror" tag -v "$tag" >/dev/null 2>&1
done
printf 'ok - both bare mirrors preserve the tag object and its verifiable signature\n'

# Model a changed mirror ref after the first verification. The alternate tag
# still verifies under the same key, but cannot match the published object ID.
git -C "$work/customer" fetch --quiet --no-tags "$work/source" "$alternate_ref:$alternate_ref"
alternate_object=$(git -C "$work/customer" rev-parse "$alternate_ref")
git -C "$work/customer" update-ref "$ref" "$alternate_object" "$object"
git -C "$work/customer" tag -v "$tag" >/dev/null 2>&1
[[ $(git -C "$work/customer" rev-parse "$ref^{tag}") != "$object" ]]
printf 'ok - the expected object ID detects replacement by another validly signed tag\n'
