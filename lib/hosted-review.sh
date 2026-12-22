#!/usr/bin/env bash
# Definitions only: the caller has not checked PATH yet.

# External commands only. Keep the caller's environment intact for Git reads.
without_hosted_credentials() (
  local name
  local -a args=(-u GIT_CONFIG_COUNT -u GIT_CONFIG_PARAMETERS)
  for name in "${HOSTED_TOKEN_VARS[@]}"; do args+=(-u "$name"); done
  for name in "${!GIT_CONFIG_KEY_@}" "${!GIT_CONFIG_VALUE_@}"; do
    if [[ $name =~ ^GIT_CONFIG_(KEY|VALUE)_[0-9]+$ ]]; then args+=(-u "$name"); fi
  done
  exec env "${args[@]}" "$@"
)

hosted_refuse() {
  echo "$1" >&2 || :
  exit 1
}

# Physical absolute paths can still spell the same directory differently.
# Use builtins only: PATH has not yet been checked.
inside_directory() {
  local dir="$1"
  while :; do
    [ "$dir" -ef "$2" ] && return 0
    [ "$dir" -ef / ] && return 1
    dir="${dir%/*}"
    dir="${dir:-/}"
  done
}

check_hosted_environment() {
  # Variables that point git at another repository, index or object store
  # than the one each command names. Every part runs git only on the clone or
  # on a repository of its own, so none may be set, whatever the part.
  GIT_LOCATION_VARS=(GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE
    GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_NAMESPACE
    GIT_SHALLOW_FILE GIT_GRAFT_FILE GIT_REPLACE_REF_BASE GIT_CEILING_DIRECTORIES)
  for name in "${GIT_LOCATION_VARS[@]}"; do
    [ -z "${!name+set}" ] || hosted_refuse "$name must not be set: every part runs git on the clone or on a repository of its own."
  done
  unset name
  : "${RUNNER_TEMP:?must be a directory only this run uses}"
  # Entrypoints start in a directory of their own, not the caller's.
  case "$RUNNER_TEMP" in
    /*) ;;
    *) hosted_refuse "RUNNER_TEMP must be an absolute path." ;;
  esac
}

check_hosted_paths() {
  # With the token in this environment, every command below is looked up in
  # PATH and reads its config from HOME, starting in the caller's directory,
  # the clone. So, using builtins only: no empty or relative PATH entry, and
  # neither PATH nor HOME inside the repository around this directory, now
  # or once the checkout has written the pull request's files.
  top="$(pwd -P)" || exit 1
  while [ ! "$top" -ef / ] && [ ! -e "$top/.git" ]; do
    top="${top%/*}"
    top="${top:-/}"
  done
  [ -e "$top/.git" ] || top=
  [ -n "${HOME:-}" ] || hosted_refuse "HOME must be set: lib/factory-run.sh puts \$HOME/.bun/bin on PATH."
  case "$PATH${HOME:-}" in
    *$'\n'*) hosted_refuse "PATH and HOME must not hold a newline." ;;
  esac
  case "${HOME:-}" in
    *:*) hosted_refuse "HOME must not hold a colon: lib/factory-run.sh puts \$HOME/.bun/bin on PATH." ;;
  esac
  case ":$PATH:" in
    *::*) hosted_refuse "PATH must not hold an empty entry, which names the current directory." ;;
  esac
  IFS=: read -r -a path_entries <<<"$PATH"
  if [ "$PART" = before ]; then
    droid_bin=/usr/local/bin
    path_entries+=("$droid_bin")
  fi
  # lib/factory-run.sh puts $HOME/.bun/bin first on PATH.
  for entry in "${path_entries[@]}" "$HOME" "$HOME/.bun/bin"; do
    case "$entry" in
      /*) ;;
      *) hosted_refuse "PATH and HOME must hold absolute directories only, not $entry." ;;
    esac
    # Check the longest existing prefix. The missing suffix must not
    # change its ancestry.
    rest=
    while [ ! -d "$entry" ]; do
      [ ! -L "$entry" ] ||
        hosted_refuse "PATH and HOME must not hold a link to a missing directory, as $entry is."
      rest="/${entry##*/}$rest"
      entry="${entry%/*}"
      entry="${entry:-/}"
    done
    case "$rest/" in
      */./* | */../*) hosted_refuse "PATH and HOME must not hold . or .. where a directory does not exist yet, as $entry$rest does." ;;
    esac
    # Resolve symlinks before .., just as command lookup does.
    entry="$(cd -P -- "$entry" && pwd -P)" || exit 1
    if [ -n "$top" ] && inside_directory "$entry" "$top"; then
      echo "PATH and HOME must be outside the clone, not $entry$rest." >&2
      exit 1
    fi
  done
  unset top path_entries entry rest
}

# Whatever key, file or scope holds it, the session could read the token
# there. Only the command scope, this process's own environment, is skipped.
# A config git cannot read counts as holding it.
token_in_git_config() {
  local pat="${!1}" basic home records="$WORK_DIR/git-config" scope entry
  # The token prepare uses, which it trims.
  pat="${pat#"${pat%%[![:space:]]*}"}"
  pat="${pat%"${pat##*[![:space:]]}"}"
  [ -n "$pat" ] || return 1
  basic="$(printf ':%s' "$pat" | base64 -w 0)" &&
    git --no-pager config --list -z --includes --show-scope >"$records" || return 0
  if [ "$SPLIT_USERS" = true ]; then
    # The session's git reads its own user's global config, not root's.
    # No entry counts as unreadable; an entry with no home has no global
    # config, as checkout_head gives it an empty HOME.
    home="$(getent passwd "$SESSION_USER")" || return 0
    home="$(cut -d: -f6 <<<"$home")"
    if [ -n "$home" ] && { [ -e "$home/.gitconfig" ] || [ -e "$home/.config/git/config" ]; }; then
      HOME="$home" XDG_CONFIG_HOME="$home/.config" \
        git --no-pager config --global --list -z --includes --show-scope >>"$records" || return 0
    fi
  fi
  # NUL-separated scope and entry pairs, so a value's newlines cannot pass
  # for a record of the command scope.
  while IFS= read -r -d '' scope && IFS= read -r -d '' entry; do
    [ "$scope" != command ] || continue
    [[ $entry == *"$pat"* || $entry == *"$basic"* ]] && return 0
    # A Basic credential with a user name before the token.
    while [[ $entry =~ [Bb][Aa][Ss][Ii][Cc][[:space:]]+([A-Za-z0-9+/]+=*) ]]; do
      [[ "$(printf '%s' "${BASH_REMATCH[1]}" | base64 -d 2>/dev/null | tr -d '\0')" == *"$pat"* ]] &&
        return 0
      entry="${entry#*"${BASH_REMATCH[0]}"}"
    done
  done <"$records"
  return 1
}

load_prepared() {
  if [ "$PART" = after ] && [ ! -f "$STATE_FILE" ] && [ -d "$BEFORE_DIR" ]; then
    if [ "$SPLIT_USERS" = true ]; then check_owned "$STATE_DIR" || exit 1; fi
    close_stopped_before
  fi
  if [ ! -f "$STATE_FILE" ]; then
    echo "No prepared run ($STATE_FILE is missing); nothing to do."
    exit 0
  fi
  if [ "$SPLIT_USERS" = true ]; then
    check_owned "$DROID_ACTION_DIR" && check_owned "$STATE_DIR" || exit 1
  fi
  # shellcheck disable=SC1090
  . "$SHIM_FILE" || exit 1
}

# The handoff includes sibling metadata even when worktreeConfig is disabled.
# Refuse unsafe siblings rather than changing another checkout's settings.
check_sibling_configs() {
  local git_dir common_dir worktrees sibling config keys
  git_dir="$(git rev-parse --absolute-git-dir)" || return 1
  common_dir="$(git rev-parse --path-format=absolute --git-common-dir)" || return 1
  [[ -d "$common_dir" && -x "$common_dir" ]] || return 1
  worktrees="$common_dir/worktrees"
  [ ! -L "$worktrees" ] || return 1
  # The main checkout uses the common directory as its worktree Git directory.
  {
    printf '%s\0' "$common_dir" || return 1
    if [ -e "$worktrees" ]; then
      [[ -d "$worktrees" && -r "$worktrees" && -x "$worktrees" ]] || return 1
      find "$worktrees" -mindepth 1 -maxdepth 1 -print0
    fi
  } |
    while IFS= read -r -d '' sibling; do
      [[ -d "$sibling" && ! -L "$sibling" && -r "$sibling" && -x "$sibling" ]] || return 1
      # The active checkout gets the normal --worktree cleanup.
      [ "$sibling" -ef "$git_dir" ] && continue
      config="$sibling/config.worktree"
      [ ! -L "$config" ] || return 1
      [ -e "$config" ] || continue
      [ -f "$config" ] && [ -r "$config" ] || return 1
      # Even an inactive include is unverifiable without reading another file.
      keys="$(git config --file "$config" --no-includes --name-only --list)" || return 1
      grep -E '^(http\..*extraheader|include(if\..*)?\.path)$' <<<"$keys" >/dev/null
      [ "$?" -eq 1 ] || return 1
    done
}

# The session gets the clone: no credential header may stay in its config.
drop_credential_config() {
  local scope keys key enabled
  local -a scopes=(--local)
  check_sibling_configs || return 1
  # Git rejects --worktree with multiple worktrees unless the extension is active.
  enabled="$(git config --local --type=bool --get extensions.worktreeConfig)"
  case $? in
    0) if [ "$enabled" = true ]; then scopes+=(--worktree); fi ;;
    1) ;; # Absent means local only.
    *) return 1 ;;
  esac
  for scope in "${scopes[@]}"; do
    keys="$(git config "$scope" --name-only --get-regexp '^http\..*extraheader$')"
    case $? in
      0) ;;
      1) continue ;; # No matching keys.
      *) return 1 ;;
    esac
    keys="$(printf '%s\n' "$keys" | sort -u)" || return 1
    while IFS= read -r key; do
      git config "$scope" --unset-all "$key" || return 1
    done <<<"$keys"
  done
}

check_hosted_clone() {
  # The clone is handed to the session user whole, and after must still own
  # its state.
  local runner_temp
  clone="$(git --no-pager rev-parse --show-toplevel)" || fail "Could not find the clone."
  runner_temp="$(cd -P -- "$RUNNER_TEMP" && pwd -P)" || fail "Could not resolve RUNNER_TEMP."
  if inside_directory "$runner_temp" "$clone"; then
    fail "RUNNER_TEMP must be outside the clone, which the session is given."
  fi
  # after runs these scripts with the token.
  if inside_directory "$DROID_ACTION_DIR" "$clone"; then
    fail "droid-action must be outside the clone, which the session is given."
  fi
  if [ "$SPLIT_USERS" = true ]; then
    # Only the clone is handed over, so the session needs its git directory
    # inside it; a linked worktree's lives in another repository.
    local git_dir common_dir
    {
      git_dir="$(git --no-pager rev-parse --absolute-git-dir)" &&
        common_dir="$(cd -P -- "$(git --no-pager rev-parse --git-common-dir)" && pwd -P)" &&
        [ ! -L "$clone/.git" ] &&
        [ "$git_dir" -ef "$clone/.git" ] && [ "$common_dir" -ef "$clone/.git" ]
    } ||
      fail "The clone's git directory must be its own .git when SESSION_USER is set; a linked worktree's is not handed over with it."
  fi
  # The session reviews the files the checkout writes, and a sparse checkout
  # leaves some of the pull request's out. Only the setting is read: root
  # with the token reads no index or objects in the clone, where a sparse
  # index can make git fetch from a remote the clone's config names.
  local sparse
  sparse="$(git --no-pager config --type=bool core.sparseCheckout 2>/dev/null)"
  if [ "$sparse" = true ]; then
    fail "The clone is a sparse checkout, which would leave files of the pull request out of the session's tree; use a full checkout."
  fi
}

# Indexes the optional pack ($3, read through this shell's stdin) into
# the clone $1 and checks out the head $2 there, as the session user and with
# none of this environment, running no hook, fsmonitor, filter driver (LFS
# included) or submodule update, whatever config names them. Nothing that
# negotiates or runs a transport runs in the clone.
checkout_head() {
  local home made_home='' key driver status
  local -A seen=()
  if [ "$SPLIT_USERS" = true ]; then
    home="$(getent passwd "$SESSION_USER" | cut -d: -f6)"
    if [ -z "$home" ]; then
      # Never root's.
      home="$(mktemp -d -p "$STATE_DIR")" && made_home="$home" && chmod 755 "$home" || return 1
    fi
  else
    home="$HOME"
  fi
  local ref="$4"
  # No pager: the clone's config could name a program for it, and before's
  # output may be a terminal. No replace refs: one for the head would make
  # checkout write another commit's tree.
  local -a git=(env -i PATH="$PATH" HOME="$home" git --no-pager --no-replace-objects -C "$1"
    -c core.hooksPath=/dev/null -c core.fsmonitor=false -c submodule.recurse=false)
  while IFS= read -r -d '' key; do
    driver="${key%%$'\n'*}"
    driver="${driver#filter.}"
    driver="${driver%.*}"
    [ -z "${seen[$driver]:-}" ] || continue
    seen[$driver]=1
    git+=(-c "filter.$driver.clean=" -c "filter.$driver.smudge="
      -c "filter.$driver.process=" -c "filter.$driver.required=false")
  done < <(as_session_user "${git[@]}" config -z --get-regexp '^filter\..+\.(clean|smudge|process|required)$')
  # A branch can match the SHA or full ref, but not a commit expression.
  { [ -z "$3" ] || as_session_user "${git[@]}" index-pack --stdin <"$3" >/dev/null; } &&
    as_session_user "${git[@]}" update-ref "$ref" "$2" &&
    as_session_user "${git[@]}" checkout --quiet --detach --no-recurse-submodules "$ref^{commit}" -- &&
    [ "$(as_session_user "${git[@]}" rev-parse --verify --quiet 'HEAD^{commit}')" = "$2" ]
  status=$?
  [ -z "$made_home" ] || rm -rf "$made_home"
  return "$status"
}

# An Authorization header the session user could read in validate's
# environment in /proc. Any http.*.extraheader counts, whatever it holds.
header_in_git_environment() {
  local count="${GIT_CONFIG_COUNT-0}" name key
  # Git accepts at most INT_MAX entries. Never loop up to a caller's count.
  [[ $count =~ ^(0|[1-9][0-9]{0,9})$ ]] && ((count <= 2147483647)) || return 0
  for name in "${!GIT_CONFIG_KEY_@}" "${!GIT_CONFIG_VALUE_@}"; do
    [[ $name =~ ^GIT_CONFIG_(KEY|VALUE)_([0-9]+)$ ]] || continue
    key="GIT_CONFIG_KEY_${BASH_REMATCH[2]}"
    key="${!key:-}"
    [[ ${key,,} == http.*extraheader ]] && return 0
  done
  [[ ${GIT_CONFIG_PARAMETERS:-} != *[Ee][Xx][Tt][Rr][Aa][Hh][Ee][Aa][Dd][Ee][Rr]* ]] || return 0
  return 1
}

reject_validator_credentials() {
  # validate runs as the session user, which can read this process's initial
  # environment in /proc however early a token is unset, and the bot's
  # token can write to the pull request.
  local token
  for token in "$@"; do
    [ -z "${!token:-}" ] || fail "$token must not be passed to validate; only before and after take the token."
  done
  ! header_in_git_environment ||
    fail "GIT_CONFIG_* must not pass validate an http.extraheader; only before and after take the token."
}

# 1: unreadable and removed, 2: cleanup failed, 3: measurement failed, 4: oversized.
copy_review_artifact() {
  local file="review_$1.json" size
  # A truncated JSON prefix can be valid. Probe one byte past the limit.
  if ! read_session_file "$PROMPTS_DIR/$file" "$((SESSION_FILE_MAX_BYTES + 1))" \
    >"$WORK_DIR/$file" 2>/dev/null; then
    rm -f "$WORK_DIR/$file" || return 2
    return 1
  fi
  size="$(wc -c <"$WORK_DIR/$file")" || return 3
  [ "$size" -le "$SESSION_FILE_MAX_BYTES" ] || return 4
}

# Runs droid with an allowlisted environment, so nothing else this part was
# given reaches the validator's droid, which runs with the session droid's
# settings.
run_validator() {
  # A new shell with an empty environment reads the kept values from fd 3,
  # so no name the caller exported survives and no secret is an argument,
  # which any user can read.
  # shellcheck disable=SC2016 # expanded by the new shell
  env -i "$BASH" -c '
    for name in PATH HOME FACTORY_API_KEY FACTORY_ENV FACTORY_REVIEW_BASE_REF FACTORY_API_BASE_URL; do
      IFS= read -r -d "" "$name" <&3 || exit 1
      export "${name?}"
    done
    exec 3<&-
    [ -n "$FACTORY_API_BASE_URL" ] || unset FACTORY_API_BASE_URL
    export FACTORY_DROID_AUTO_UPDATE_ENABLED=false
    exec droid "$@"
  ' validator "$@" 3< <(printf '%s\0' "$PATH:/usr/local/bin" "$HOME" "$FACTORY_API_KEY" \
    "$SESSION_FACTORY_ENV" "${REVIEW_BASE_SHA:-0000000000000000000000000000000000000000}" \
    "${FACTORY_API_BASE_URL:-}")
}
