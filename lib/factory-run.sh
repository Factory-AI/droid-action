#!/usr/bin/env bash
# Sourced with DROID_ACTION_DIR set to the droid-action checkout, and
# SESSION_USER to the user the session runs as (default: the current user).

SESSION_USER="${SESSION_USER:-$(id -un)}"
SPLIT_USERS=false
if [ "$SESSION_USER" != "$(id -un)" ]; then SPLIT_USERS=true; fi
# install_bun pins the SHA-256 of this version's builds.
BUN_VERSION=1.2.11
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

# Installs bun from its GitHub release, downloading into the directory $1,
# without running any script from the network, and only a build whose SHA-256
# matches the one pinned here.
install_bun() {
  command -v bun >/dev/null 2>&1 && return
  local build sum
  case "$(uname -sm)" in
    "Linux x86_64")
      # As bun's installer does, CPUs without AVX2 get the baseline build.
      if grep -q avx2 /proc/cpuinfo; then
        build=linux-x64 sum=e481258190f8930a915ff52b5a0717b83d8f29dbd188294c9d45e37464dcf9e0
      else
        build=linux-x64-baseline sum=fa854c8daf814d8f8a41a875d14794a52904f2be18d6072450c1b526952d8aa8
      fi
      ;;
    "Linux aarch64")
      build=linux-aarch64 sum=ac863aad053ef69d1d0f60d89ab313c61dccaaa962b2c4d7436c3efdba9595bb
      ;;
    *)
      echo "No bun build is pinned for $(uname -sm); put bun $BUN_VERSION on PATH." >&2
      return 1
      ;;
  esac
  echo "Installing bun $BUN_VERSION ($build)"
  curl --retry 5 --retry-delay 2 -fsSL -o "$1/bun.zip" \
    "https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION/bun-$build.zip" &&
    echo "$sum  $1/bun.zip" | sha256sum -c --quiet - &&
    mkdir -p "$HOME/.bun/bin" && unzip -joq "$1/bun.zip" "bun-$build/bun" -d "$HOME/.bun/bin"
}
