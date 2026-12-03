#!/bin/sh
# Installs the droid CLI into a directory (default $HOME/.local/bin),
# downloading straight from Factory's release bucket. Nothing fetched from the
# network is run as a script.
#
#   sh lib/install-droid.sh [install-dir] [droid-version]
#
# droid-version empty (or the pinned version): the release pinned below,
# installed only if its SHA-512 matches the pin.
# droid-version "latest": the newest release, checked only against the .sha256
# published next to it, which proves nothing if that origin is compromised.
# Any other version fails: only pinned versions have a trusted hash.
#
# scripts/bump-droid-cli.ts rewrites the pin; it hashes each build itself
# rather than trusting the published .sha256.
set -eu

DROID_CLI_VERSION=1.26.0
DROID_CLI_SHA512_LINUX_X64=3d45ea4f2aca7a1ca260bb36e469101c24b334a89308a24a953ca612b740afe60efa2e69a9966f79ca2c6c3addca644bb2f7e423abc610af2a8628cab2691281
DROID_CLI_SHA512_LINUX_X64_BASELINE=92e06d8171b5b209edd99166ba9136fc01d2144a4bc4bdac92b95e56ccf525c75d0e31592397c47a67deb262a40a9a8ca91ccf89bed780fdae5dbc30444bf613
DROID_CLI_SHA512_LINUX_ARM64=e1189e1da67fe5e697ee7d347b3b197028786cfbd10508ec6496e0658133e15f3cc7a66ebb779566473eadfd90f5fa5341ff5acae38de246390e943e2a0c2486
DROID_CLI_SHA512_DARWIN_X64=61499d2f813b3fed5d8387b4faee9f4e082be8fa8c0f937a25615c3fbb72ae59e22495acde2eded1355a0e0ba5860bcafbef38cc3919054aa9f1ee9c77799e9c
DROID_CLI_SHA512_DARWIN_X64_BASELINE=9cadedf51652a166201c7215e9ef06c7665121b446358aab99b04bb9cb176e12a50f3acb1ebaab04566699fbb0c94c673b4a9a28f48c1d708133403c340a4d5d
DROID_CLI_SHA512_DARWIN_ARM64=d42469f22016b0243ae7cc631a94e0207d656e99e6e956100f4c3610326a3683689101f793e2ea2c337d8b2bbfc54425c1650d09d2b1c04186c84f5dfc6b74fc

RELEASES=https://downloads.factory.ai/factory-cli

fail() {
  echo "install-droid: $*" >&2
  exit 1
}

warn() {
  if [ "${GITHUB_ACTIONS:-}" = true ]; then
    echo "::warning title=Unpinned droid CLI::$*"
  else
    echo "WARNING: $*" >&2
  fi
}

# Picks the build the way Factory's installer does: x64 CPUs without AVX2 get
# the baseline build.
droid_target() {
  case "$(uname -s)" in
    Linux) os=linux ;;
    Darwin) os=darwin ;;
    *) return 1 ;;
  esac
  case "$(uname -m)" in
    x86_64 | amd64) arch=x64 ;;
    arm64 | aarch64) arch=arm64 ;;
    *) return 1 ;;
  esac
  if [ "$arch" = x64 ]; then
    if [ "$os" = linux ]; then
      grep -qi avx2 /proc/cpuinfo 2>/dev/null || arch=x64-baseline
    else
      sysctl -a 2>/dev/null | grep -q 'machdep.cpu.*AVX2' || arch=x64-baseline
    fi
  fi
  echo "$os/$arch"
}

# Prints the SHA-$1 digest of file $2; fails when no tool can compute it.
digest() {
  if command -v "sha${1}sum" >/dev/null 2>&1; then
    "sha${1}sum" "$2" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a "$1" "$2" | awk '{print $1}'
  else
    return 1
  fi
}

require_digest_tool() {
  command -v "sha${1}sum" >/dev/null 2>&1 || command -v shasum >/dev/null 2>&1 ||
    fail "neither sha${1}sum nor shasum is available, so the droid CLI download cannot be verified"
}

dest="${1:-$HOME/.local/bin}"
requested="${2:-}"

target="$(droid_target)" ||
  fail "no droid CLI build is pinned for $(uname -sm); install droid yourself and set path_to_droid_executable (or put droid on PATH)"
command -v curl >/dev/null 2>&1 || fail "curl is required to download the droid CLI"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
trap 'exit 1' HUP INT TERM

fetch() {
  curl --proto '=https' --tlsv1.2 --retry 5 --retry-delay 2 --retry-all-errors \
    -fsSL -o "$2" "$1" || fail "download failed: $1"
}

case "$requested" in
  "" | "$DROID_CLI_VERSION")
    version=$DROID_CLI_VERSION
    case "$target" in
      linux/x64) expected=$DROID_CLI_SHA512_LINUX_X64 ;;
      linux/x64-baseline) expected=$DROID_CLI_SHA512_LINUX_X64_BASELINE ;;
      linux/arm64) expected=$DROID_CLI_SHA512_LINUX_ARM64 ;;
      darwin/x64) expected=$DROID_CLI_SHA512_DARWIN_X64 ;;
      darwin/x64-baseline) expected=$DROID_CLI_SHA512_DARWIN_X64_BASELINE ;;
      darwin/arm64) expected=$DROID_CLI_SHA512_DARWIN_ARM64 ;;
    esac
    require_digest_tool 512
    url="$RELEASES/releases/$version/$target/droid"
    echo "Installing droid CLI $version ($target), pinned by SHA-512"
    fetch "$url" "$work/droid"
    actual="$(digest 512 "$work/droid")" || fail "could not hash the droid CLI download"
    [ "$actual" = "$expected" ] ||
      fail "SHA-512 mismatch for $url: expected $expected, got $actual"
    ;;
  latest)
    require_digest_tool 256
    fetch "$RELEASES/LATEST" "$work/LATEST"
    version="$(tr -d '[:space:]' <"$work/LATEST")"
    printf '%s\n' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' ||
      fail "the published LATEST is not a release version: $version"
    url="$RELEASES/releases/$version/$target/droid"
    warn "droid_version is 'latest': installing droid CLI $version, checked only against the checksum published next to it. Leave droid_version empty to use the pinned, hash-verified release ($DROID_CLI_VERSION)."
    fetch "$url" "$work/droid"
    fetch "$url.sha256" "$work/droid.sha256"
    expected="$(awk 'NR == 1 {print tolower($1)}' "$work/droid.sha256")"
    printf '%s\n' "$expected" | grep -Eq '^[0-9a-f]{64}$' ||
      fail "the checksum published for $url is not a SHA-256"
    actual="$(digest 256 "$work/droid")" || fail "could not hash the droid CLI download"
    [ "$actual" = "$expected" ] ||
      fail "SHA-256 mismatch for $url: published $expected, got $actual"
    ;;
  *)
    fail "droid_version '$requested' has no pinned SHA-512 (this droid-action pins $DROID_CLI_VERSION). Leave droid_version empty for the pinned release, set it to 'latest' for the newest unpinned release, or install droid yourself and set path_to_droid_executable."
    ;;
esac

mkdir -p "$dest" || fail "could not create $dest"
# Staged on the destination filesystem so the final mv is a rename, which
# leaves no half-written droid on PATH.
staged="$(mktemp "$dest/.droid.XXXXXX")" || fail "could not write to $dest"
trap 'rm -f "$staged"; rm -rf "$work"' EXIT
{ cp "$work/droid" "$staged" && chmod 755 "$staged" && mv -f "$staged" "$dest/droid"; } ||
  fail "could not install droid into $dest"
echo "Installed droid CLI $version to $dest/droid"
