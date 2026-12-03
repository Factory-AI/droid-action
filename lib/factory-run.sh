#!/usr/bin/env bash
# Sourced with DROID_ACTION_DIR set to the droid-action checkout, and
# SESSION_USER to the user the session runs as (default: the current user).

SESSION_USER="${SESSION_USER:-$(id -un)}"
SPLIT_USERS=false
if [ "$SESSION_USER" != "$(id -un)" ]; then SPLIT_USERS=true; fi
# install_bun pins the SHA-512 of this version's builds.
BUN_VERSION=1.4.5
SESSION_FILE_MAX_BYTES=$((16 * 1024 * 1024))
# A before part's exit code for a run with nothing to do: the caller skips the
# session.
NOTHING_TO_REVIEW=78
export PATH="$HOME/.bun/bin:$PATH"
# "${BUN_RUN[@]}" FILE runs droid-action's FILE from the current directory,
# reading neither bunfig.toml nor .env from there. Pass tokens in the
# environment, not as arguments: any user can read a command line in /proc.
BUN_RUN=(bun --config=/dev/null --env-file=/dev/null run)

check_owned() {
  local dir owner mode
  dir="$(realpath -e -- "$1")" || return 1
  if [ "$dir" != "$1" ]; then
    echo "Give $1 as $dir, without symbolic links, when SESSION_USER is set." >&2
    return 1
  fi
  while :; do
    read -r owner mode <<<"$(stat -c '%u %a' -- "$dir")"
    if { [ "$owner" != 0 ] && [ "$owner" != "$(id -u)" ]; } ||
      { ((8#$mode & 8#22)) && ! ((8#$mode & 8#1000)); }; then
      echo "Only root may be able to change $dir when SESSION_USER is set." >&2
      return 1
    fi
    [ "$dir" = / ] && return
    dir="$(dirname -- "$dir")"
  done
}

# Runs a command as SESSION_USER, with none of this environment: the session
# user can read the environments of its own processes.
as_session_user() {
  if [ "$SPLIT_USERS" = true ]; then
    env -i PATH="$PATH" runuser -u "$SESSION_USER" -- "$@"
  else
    "$@"
  fi
}

# Prints the session's file $1, read as SESSION_USER for at most 30 seconds
# and $2 bytes, so a FIFO or a link to a device cannot stall after or fill
# its disk.
read_session_file() {
  as_session_user timeout 30 head -c "$2" -- "$1"
}

# The droids review prompts can ask for, such as the security-reviewer
# subagent, copied into the HOME sh sees as the session user.
copy_review_droids() {
  # shellcheck disable=SC2016
  as_session_user sh -c 'mkdir -p "$HOME/.factory/droids" && cp -r "$1/." "$HOME/.factory/droids/"' \
    sh "$DROID_ACTION_DIR/.factory/droids"
}

# Prints the SHA-512 of file $1, with coreutils or, on macOS, shasum.
sha512_of() {
  if command -v sha512sum >/dev/null 2>&1; then
    sha512sum -- "$1"
  else
    shasum -a 512 -- "$1"
  fi | cut -d ' ' -f 1
}

# Installs bun from its GitHub release, downloading into the directory $1,
# without running any script from the network, and only a build whose SHA-512
# matches the one pinned here. The build is the one bun's installer picks.
install_bun() {
  command -v bun >/dev/null 2>&1 && return
  local build sum staged
  case "$(uname -sm)" in
    "Linux x86_64") build=linux-x64 ;;
    "Linux aarch64" | "Linux arm64") build=linux-aarch64 ;;
    "Darwin arm64") build=darwin-aarch64 ;;
    "Darwin x86_64")
      # A shell running under Rosetta 2 gets the native build.
      if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null)" = 1 ]; then
        build=darwin-aarch64
      else
        build=darwin-x64
      fi
      ;;
    *)
      echo "No bun build is pinned for $(uname -sm); put bun $BUN_VERSION on PATH." >&2
      return 1
      ;;
  esac
  if [ "${build%%-*}" = linux ] && [ -f /etc/alpine-release ]; then
    build="$build-musl"
  fi
  # x64 CPUs without AVX2 get the baseline build.
  case "$build" in
    linux-x64*) grep -q avx2 /proc/cpuinfo || build="$build-baseline" ;;
    darwin-x64) sysctl -a 2>/dev/null | grep machdep.cpu | grep -q AVX2 || build="$build-baseline" ;;
  esac
  case "$build" in
    linux-x64) sum=c1973e0ad1aa564e174a878f717360f6b081ada9e146e87fa4b25ddefaa9075453953e251951fa9952392db25306ab343b6c45e9a46bce7ee4e840f2be3fe000 ;;
    linux-x64-baseline) sum=b235cdf43041774eba6df37420b0de87ff6346feda821a9fd695987881bfa479f0198b1ace17f68dbd849bb0bc193e4398211c5f3c0e9475b358397bc29b6659 ;;
    linux-aarch64) sum=8ae714c3e180c5a20adbf5d08ae3b323dcd69e2a1fa7689a3762bdaf573f5f9b6f50ecd3fc8b7222d1d9a307730a013a1a497805e8f3ce43feae37ecc2c7c88f ;;
    linux-x64-musl) sum=f876474d279ed3e67a80cac088448a8d4b14a5bf27b16120dd9330051ab14f24a0d68e1bc0b10b96187cec36862c58ea688207bd53a6ee2f3994b89b8775aded ;;
    linux-x64-musl-baseline) sum=f85e8a57a51da256df562ea0c930cc9abfb79308bae038309295ea7aaa7e3b7d4f571daa3896763eaf450d7ebfae109c93cfc510bf247d3baad8a645c3719de1 ;;
    linux-aarch64-musl) sum=ecb37be9ef5db222b417b6170ff7b4c0b37d2e8ee510754d997305cae1ddb150eb12f07a8e63d4c0a8089bf4b59964e7103c7e6eef5d1effe2d9ba5d2d641964 ;;
    darwin-x64) sum=794e639c3538388e380d7a368f753627e134ec66741f1f3100b143c79489d2560367d35941a8c90bf2c209f735e29608e4ba8f005cc28234c0b155f80826cbc9 ;;
    darwin-x64-baseline) sum=34314534f0224e383f88a3f7626559a6cb40bfdb8f97bc46dd31477d7e891f82c3d9a26412736c0113c4093963e87f5406669f72ce5933cd6a18c093a022339f ;;
    darwin-aarch64) sum=0e072324c49e79ab090cfca08bb761ef4fff55c7df1cbcd8629789b588d81e610d05184c94772947d2ae4c7b112ed51771acc1f8f575a432c1aeebe83eae73cb ;;
  esac
  echo "Installing bun $BUN_VERSION ($build)"
  curl --retry 5 --retry-delay 2 -fsSL -o "$1/bun.zip" \
    "https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION/bun-$build.zip" || return 1
  if [ "$(sha512_of "$1/bun.zip")" != "$sum" ]; then
    echo "The bun $BUN_VERSION download ($build) does not match its pinned SHA-512 (needs sha512sum or shasum)." >&2
    return 1
  fi
  # Staged beside its destination and renamed into place, so a concurrent run
  # never finds a partly written bun and a failed extraction leaves none.
  staged="$HOME/.bun/bin/.bun-$$"
  mkdir -p "$HOME/.bun/bin" &&
    unzip -pq "$1/bun.zip" "bun-$build/bun" >"$staged" &&
    chmod 755 "$staged" &&
    mv -f "$staged" "$HOME/.bun/bin/bun" ||
    { rm -f "$staged"; return 1; }
}
