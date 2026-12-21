#!/usr/bin/env bash
# Droid review of an Azure Repos pull request outside Azure Pipelines, called
# by Factory one part at a time through azure-devops/run-review.sh:
#
#   azure-devops/run-review.sh before     # before the session
#   azure-devops/run-review.sh validate   # after the session, also when it failed
#   azure-devops/run-review.sh after      # after validate, also when it failed
#
# before prepares the pull request in the clone it runs in (the target
# repository): it reads the target branch's .factory/review.yaml through the
# API, adds the head to the clone as refs/droid-review/pull/<id>/head and
# checks it out, sets the pull request status
# REVIEW_STATUS_NAME (default "Droid Review") to pending, opens the tracking
# thread and writes the session's prompt to
# $RUNNER_TEMP/droid-prompts/droid-prompt.txt. The REVIEW_MODEL= and
# REASONING_EFFORT= lines of $RUNNER_TEMP/azure-devops-review/state hold the
# model to run the session with, and its REVIEW_BASE_SHA= line the commit to
# run the session's droid with as FACTORY_REVIEW_BASE_REF (40 zeros when
# empty), so REVIEW.md is never read from the change under review. validate
# runs the validator pass, and after posts the findings, updates the tracking
# thread and sets the status to succeeded or failed. Every run on a pull
# request reuses its one tracking thread, and before marks it with a random
# id of its own; after edits it only while it still carries that marker, so
# a run that ends after a newer one started leaves the thread to that run.
#
# Every part needs RUNNER_TEMP, an absolute path outside the clone that only
# this run uses, the same in each; droid-action must be outside the clone
# too. RUNNER_TEMP and its ancestors must be traversable by SESSION_USER.
# before and after also need AZURE_DEVOPS_PAT, the bot account's token, AZURE_DEVOPS_ORG_URL (https), AZURE_DEVOPS_PROJECT_ID,
# AZURE_DEVOPS_REPOSITORY_ID, AZURE_DEVOPS_PR_ID and AZURE_DEVOPS_HEAD_SHA
# (exactly the id and the full SHA, with nothing around them),
# and take AZURE_DEVOPS_RUN_ID and REVIEW_JOB_URL. before also takes
# REVIEW_STATUS_NAME, DROID_BOT_LOGIN (the bot's identity id, which must be
# the token's), DROID_TRIGGER_COMMENT_ID (set for an `@droid review` run,
# which reviews drafts and runs when AUTOMATIC_REVIEW is false) and the
# review settings (AUTOMATIC_REVIEW, REVIEW_DEPTH...), which only before
# reads; after takes them from before's state. before also needs
# SESSION_FACTORY_DIR.
# validate needs FACTORY_API_KEY and
# SESSION_FACTORY_ENV, and fails when given an Azure
# DevOps token (AZURE_DEVOPS_PAT, SYSTEM_ACCESSTOKEN, AZURE_DEVOPS_EXT_PAT). after posts the review only with
# VALIDATE_RESULT=succeeded. When the session failed, set
# SESSION_ERROR_MESSAGE (and optionally SESSION_ERROR_CODE) in validate and
# after; when validate failed without writing its own error, set
# VALIDATE_ERROR_MESSAGE (and optionally VALIDATE_ERROR_CODE) in after. An
# error code only picks fixed advice in the tracking thread, and only when it
# is exactly one droid-action knows; none of its text is posted.
#
# before exits 78 when there is nothing to review (a pull request that is not
# active, a draft, automatic review turned off, a head the pull request has
# moved on from, no changed files or only ignored files):
# skip the session then; validate and after do nothing. Once a head change
# is detected, no further writes are made, including tracking edits. An
# existing pending status or running comment can remain until a newer run.
# Any other non-zero exit is a failure, and
# $RUNNER_TEMP/azure-devops-review/before-error then holds the reason, unless
# before failed setting itself up. Run after even when before failed: if
# before saved the status name and the head is current, after tries to set
# the status to failed, even if the pending request failed.
#
# The token stays in before and after: pass it to them in the environment
# only, never in a git config file, a remote URL or a credential store.
# before fetches with it into a new repository that reads no other git
# config, from AZURE_DEVOPS_ORG_URL and the pull request's project and
# repository names; validate fails when GIT_CONFIG_* holds a header. The
# clone is only read with the token's process alive; no fetch runs in it.
# before fails when the clone's git config, in any scope or included file
# (with SESSION_USER set, also that user's global config), holds the token.
# The clone must be a full clone, not a partial one, with a clean work tree:
# before indexes the pull request's commits into it from a pack and checks
# the head out as SESSION_USER, running no hooks, fsmonitor, filter drivers
# or submodule updates, so the session sees LFS pointers. With
# SESSION_USER set, run before and after as root, as github/run-review.sh
# describes, in a clone that is not a linked worktree. The caller makes the
# clone in this run, before any session runs, and never reuses it: its config
# and work tree are treated as hostile, but its objects are read as the
# repository's. It must not be a sparse checkout (before checks only the
# core.sparseCheckout setting, not the index), and its path must not hold
# a newline. No part takes a variable that points git at another repository
# (the list in GIT_LOCATION_VARS below). The caller makes the clone over the
# network or with --no-hardlinks, so none of its files is a hard link to a
# file outside it: with SESSION_USER set, before gives every file in the clone
# to that user. The caller makes the clone with no system or global git
# config, so no filter runs and Git LFS files are pointers in it.
#
# With the token present, root runs git on the clone only to read config or
# resolve paths, never to read its index or objects (every git command there
# reads which branch HEAD names, as git does when it opens a repository):
#   before (this script): git config --list --includes and, with SESSION_USER
#     set, that user's git config --global --list --includes (the token
#     check); git config core.sparseCheckout; git rev-parse --show-toplevel,
#     and with SESSION_USER set --absolute-git-dir and --git-common-dir.
#   before (prepare): git config --get-regexp for a partial clone; git
#     rev-parse --is-shallow-repository; git rev-parse --git-path objects.
# A config read follows the clone's includes. The fetch's bare repository
# borrows the clone's objects, but lists none of its refs.
# Everything else that touches the clone (resolving the ref HEAD names, for
# the fetch to negotiate from, without reading any object; the pack index;
# the ref; the checkout) runs as SESSION_USER with an empty environment.
# after runs no git on the clone.
#
# Trust boundary: what the hosted caller sets (the environment, root's HOME
# and PATH directories, RUNNER_TEMP and the paths it passes) is trusted to
# follow this contract, and the checks on it guard against a mistake, not an
# attacker. What is treated as hostile is the clone's config, the clone's
# work tree and the content under review.
#
# Start run-review.sh as an absolute bash given the script's absolute path
# (/bin/bash /path/to/droid-action/azure-devops/run-review.sh before), never
# through its shebang, which looks bash up in PATH, with a PATH of absolute
# directories outside the clone. before and after refuse a PATH or HOME in
# the clone before running any command. run-review.sh runs this script with
# that same bash; nothing else runs it.
set -uo pipefail
unset CDPATH

hosted_refuse() {
  echo "$2" >&2 || :
  exit "$1"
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

PART="${1:-}"
case "$PART" in
  before | validate | after) ;;
  *)
    echo "usage: azure-devops/run-review.sh before|validate|after" >&2
    exit 2
    ;;
esac
# Variables that point git at another repository, index or object store
# than the one each command names. Every part runs git only on the clone or
# on a repository of its own, so none may be set, whatever the part.
GIT_LOCATION_VARS=(GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE
  GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_NAMESPACE
  GIT_SHALLOW_FILE GIT_GRAFT_FILE GIT_REPLACE_REF_BASE GIT_CEILING_DIRECTORIES)
for name in "${GIT_LOCATION_VARS[@]}"; do
  [ -z "${!name+set}" ] || hosted_refuse 1 "$name must not be set: every part runs git on the clone or on a repository of its own."
done
unset name
: "${RUNNER_TEMP:?must be a directory only this run uses}"
# Entrypoints start in a directory of their own, not the caller's.
case "$RUNNER_TEMP" in
  /*) ;;
  *) hosted_refuse 1 "RUNNER_TEMP must be an absolute path." ;;
esac
if [ "$PART" != validate ]; then
  : "${AZURE_DEVOPS_PAT:?must be the token of the bot account}"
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
  case "$PATH${HOME:-}" in
    *$'\n'*) hosted_refuse 1 "PATH and HOME must not hold a newline." ;;
  esac
  case ":$PATH:" in
    *::*) hosted_refuse 1 "PATH must not hold an empty entry, which names the current directory." ;;
  esac
  IFS=: read -r -a path_entries <<<"$PATH"
  if [ "$PART" = before ]; then
    droid_bin=/usr/local/bin
    path_entries+=("$droid_bin")
  fi
  # lib/factory-run.sh puts $HOME/.bun/bin first on PATH.
  for entry in "${path_entries[@]}" "${HOME:-/}" ${HOME:+"$HOME/.bun/bin"}; do
    case "$entry" in
      /*) ;;
      *) hosted_refuse 1 "PATH and HOME must hold absolute directories only, not $entry." ;;
    esac
    # Check the longest existing prefix. The missing suffix must not
    # change its ancestry.
    rest=
    while [ ! -d "$entry" ]; do
      [ ! -L "$entry" ] ||
        hosted_refuse 1 "PATH and HOME must not hold a link to a missing directory, as $entry is."
      rest="/${entry##*/}$rest"
      entry="${entry%/*}"
      entry="${entry:-/}"
    done
    case "$rest/" in
      */./* | */../*) hosted_refuse 1 "PATH and HOME must not hold . or .. where a directory does not exist yet, as $entry$rest does." ;;
    esac
    # Resolve symlinks before .., just as command lookup does.
    entry="$(cd -P -- "$entry" && pwd -P)" || exit 1
    if [ -n "$top" ] && inside_directory "$entry" "$top"; then
      echo "PATH and HOME must be outside the clone, not $entry$rest." >&2
      exit 1
    fi
  done
  unset top path_entries entry rest
fi
if [ "$PART" = before ]; then
  : "${SESSION_FACTORY_DIR:?must be the Factory config directory the session droid reads}"
fi
DROID_ACTION_DIR="$(cd -P -- "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)" || exit 1
# shellcheck source=SCRIPTDIR/../lib/factory-run.sh
. "$DROID_ACTION_DIR/lib/factory-run.sh" || exit 1

export AZURE_DEVOPS_HOSTED=true
PROMPTS_DIR="$RUNNER_TEMP/droid-prompts"
# Written by before and after only.
STATE_DIR="$RUNNER_TEMP/azure-devops-review"
STATE_FILE="$STATE_DIR/state"
BEFORE_ERROR_FILE="$STATE_DIR/before-error"
# Written by validate, as the session user.
ERROR_FILE="$PROMPTS_DIR/azure-devops-review-error"
export DROID_STATE_FILE="$STATE_DIR/prepare.json"
export DROID_PROMPT_FILE="$PROMPTS_DIR/droid-prompt.txt"
export REVIEW_CANDIDATES_PATH="$PROMPTS_DIR/review_candidates.json"
export REVIEW_VALIDATED_PATH="$PROMPTS_DIR/review_validated.json"
export REVIEW_POST_RESULTS_PATH="$STATE_DIR/review_post_results.json"
WORK_DIR=

# Pass tokens in the environment, not as arguments: any user can read a
# command line in /proc.
run_entrypoint() {
  local file="$1"
  shift
  # In the work directory: nothing started here takes its program, config or
  # directory from the clone.
  (cd -P -- "$WORK_DIR" &&
    env "$@" TMPDIR="$WORK_DIR" "${BUN_RUN[@]}" "$DROID_ACTION_DIR/src/entrypoints/$file")
}

fail() {
  echo "$1" >&2
  case "$PART" in
    before) printf '%s\n' "$1" >"$BEFORE_ERROR_FILE" ;;
    validate) printf '%s\n' "$1" >"$ERROR_FILE" ;;
  esac
  exit 1
}

finish() {
  local code=$?
  [ -z "$WORK_DIR" ] || rm -rf "$WORK_DIR"
  exit "$code"
}
trap finish EXIT

load_state() {
  local name
  for name in REVIEW_MODEL REASONING_EFFORT REVIEW_BASE_SHA DROID_SESSION_TAG_VALIDATOR; do
    export "$name=$(sed -n "s/^$name=//p" "$STATE_FILE" | tail -n 1)"
  done
}

# Whatever key, file or scope holds it, the session could read the token
# there. Only the command scope, this process's own environment, is skipped.
# A config git cannot read counts as holding it.
token_in_git_config() {
  local pat="$AZURE_DEVOPS_PAT" basic home records="$WORK_DIR/git-config" scope entry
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

# Indexes the pack prepare wrote ($3, read through this shell's stdin) into
# the clone $1 and checks out the head $2 there, as the session user and with
# none of this environment, running no hook, fsmonitor, filter driver (LFS
# included) or submodule update, whatever config names them. Nothing that
# negotiates or runs a transport runs in the clone.
checkout_head() {
  local home made_home='' key driver status
  local -A seen=()
  home="$(getent passwd "$SESSION_USER" | cut -d: -f6)"
  if [ -z "$home" ]; then
    if [ "$SPLIT_USERS" = true ]; then
      # Never root's.
      home="$(mktemp -d -p "$STATE_DIR")" && made_home="$home" && chmod 755 "$home" || return 1
    else
      home="$HOME"
    fi
  fi
  local ref="refs/droid-review/pull/$AZURE_DEVOPS_PR_ID/head"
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
  # By the full ref: a branch named like the SHA would win over the SHA.
  as_session_user "${git[@]}" index-pack --stdin <"$3" >/dev/null &&
    as_session_user "${git[@]}" update-ref "$ref" "$2" &&
    as_session_user "${git[@]}" checkout --quiet --detach --no-recurse-submodules "$ref" -- &&
    [ "$(as_session_user "${git[@]}" rev-parse --verify --quiet 'HEAD^{commit}')" = "$2" ]
  status=$?
  [ -z "$made_home" ] || rm -rf "$made_home"
  return "$status"
}

# An Authorization header the session user could read in validate's
# environment in /proc. Any http.*.extraheader counts, whatever it holds.
header_in_git_environment() {
  local count="${GIT_CONFIG_COUNT:-0}" i key
  # git reads the count as decimal; bash arithmetic would read 010 as octal.
  [[ $count =~ ^(0|[1-9][0-9]*)$ ]] || return 0
  for ((i = 0; i < count; i++)); do
    key="GIT_CONFIG_KEY_$i"
    key="${!key:-}"
    [[ ${key,,} == http.*extraheader ]] && return 0
  done
  [[ ${GIT_CONFIG_PARAMETERS:-} != *[Ee][Xx][Tt][Rr][Aa][Hh][Ee][Aa][Dd][Ee][Rr]* ]] || return 0
  return 1
}

before() {
  if [ "$SPLIT_USERS" = true ]; then
    check_owned "$DROID_ACTION_DIR" && check_owned "$RUNNER_TEMP" || exit 1
  fi
  # validate reads the state as the session user, whatever umask the caller set.
  umask 022
  # New directories, so nothing another user left in them is written through.
  # The work directory is in the state directory, which the session can
  # never change, whatever TMPDIR is.
  mkdir "$STATE_DIR" "$PROMPTS_DIR" && WORK_DIR="$(mktemp -d -p "$STATE_DIR")" || exit 1
  # As given, as prepare takes them: the head's ref is named after the id.
  [[ ${AZURE_DEVOPS_PR_ID:-} =~ ^[1-9][0-9]{0,9}$ ]] ||
    fail "AZURE_DEVOPS_PR_ID must be a positive pull request id, with nothing around it."
  [[ ${AZURE_DEVOPS_HEAD_SHA:-} =~ ^([0-9a-fA-F]{40}|[0-9a-fA-F]{64})$ ]] ||
    fail "AZURE_DEVOPS_HEAD_SHA must be a full commit SHA, with nothing around it."
  # Nothing below writes git config, so this holds until the session starts.
  ! token_in_git_config ||
    fail "The clone's git config holds the Azure DevOps token, or could not be read; pass the token to before and after in the environment only."
  # The clone is handed to the session user whole, and after must still own
  # its state.
  local clone runner_temp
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
  # No package scripts: droid-action has none, and none may run with the
  # token in this process's environment.
  install_bun "$WORK_DIR" && (cd -P -- "$DROID_ACTION_DIR" &&
    env -u AZURE_DEVOPS_PAT -u GIT_CONFIG_COUNT -u GIT_CONFIG_PARAMETERS bun install --frozen-lockfile --ignore-scripts) || exit 1

  # The SHA the clone's HEAD names, which the token's fetch negotiates from so
  # it sends only what the clone lacks. Only the ref is resolved: reading the
  # commit could make git fetch it from a promisor remote the clone's config
  # names, as this process, which has the token. prepare uses the SHA only
  # when the fetch's bare repository has that commit, or a tag that peels to
  # one. The session user
  # resolves it, with none of this environment; the clone is not its own yet,
  # hence safe.directory. Without it the fetch still works.
  local clone_head
  clone_head="$(as_session_user env -i PATH="$PATH" git --no-pager --no-replace-objects \
    -c safe.directory="$clone" -C "$clone" rev-parse --verify --quiet HEAD 2>/dev/null)" ||
    clone_head=

  # The pull request's commits, which prepare writes and checkout_head
  # indexes into the clone.
  local pack="$WORK_DIR/review.pack"
  # Root's PATH leaves out /usr/local/bin, where computers keep droid, which
  # prepare asks which models it can run.
  PATH="$PATH:$droid_bin" run_entrypoint azure-devops-prepare.ts \
    DROID_ACTION_DIR="$DROID_ACTION_DIR" DROID_ERROR_FILE="$BEFORE_ERROR_FILE" \
    DROID_RESOLVED_ENV_FILE="$WORK_DIR/resolved-env.sh" DROID_REVIEW_PACK="$pack" \
    DROID_CLONE_DIR="$clone" DROID_CLONE_HEAD="$clone_head"
  local status=$?
  if [ "$status" -ne 0 ]; then
    [ -s "$BEFORE_ERROR_FILE" ] ||
      printf 'Preparing the review failed with exit status %s.\n' "$status" >"$BEFORE_ERROR_FILE"
    exit 1
  fi
  if ! grep -q '"shouldRunReview": true' "$DROID_STATE_FILE"; then
    echo "Nothing to review."
    exit "$NOTHING_TO_REVIEW"
  fi

  # shellcheck disable=SC1091
  . "$WORK_DIR/resolved-env.sh" || fail "Could not read the review settings prepare chose."
  copy_review_droids ||
    fail "Could not copy the review droids into $SESSION_FACTORY_DIR/droids."
  cp "$PROMPTS_DIR/pr.diff" "$STATE_DIR/" ||
    fail "Could not keep a copy of the pull request diff for posting."
  printf '%s\n' "REVIEW_MODEL=${RESOLVED_MODEL:-}" \
    "REASONING_EFFORT=${RESOLVED_REASONING_EFFORT:-}" \
    "REVIEW_BASE_SHA=${FACTORY_REVIEW_BASE_REF:-}" \
    "DROID_SESSION_TAG_VALIDATOR=${DROID_SESSION_TAG_VALIDATOR:-}" >"$WORK_DIR/state" ||
    fail "Could not save the prepared run."
  if [ "$SPLIT_USERS" = true ]; then
    chown -R "$SESSION_USER:" -- "$PROMPTS_DIR" "$clone" ||
      fail "Could not hand the clone and prompts over to $SESSION_USER."
  fi
  # The pack stays in the work directory, which only this user can read.
  checkout_head "$clone" "${AZURE_DEVOPS_HEAD_SHA,,}" "$pack" ||
    fail "Could not check out the pull request head."
  rm -f "$pack"
  mv "$WORK_DIR/state" "$STATE_FILE" || fail "Could not save the prepared run."
  echo "Ready for the session: prompt $DROID_PROMPT_FILE."
}

copy_review_artifact() {
  local file="review_$1.json" size
  # A truncated JSON prefix can be valid. Probe one byte past the limit.
  if ! read_session_file "$PROMPTS_DIR/$file" "$((SESSION_FILE_MAX_BYTES + 1))" \
    >"$WORK_DIR/$file" 2>/dev/null; then
    rm -f "$WORK_DIR/$file" || exit 1
    return 1
  fi
  size="$(wc -c <"$WORK_DIR/$file")" || fail "Could not measure $file."
  [ "$size" -le "$SESSION_FILE_MAX_BYTES" ] || fail "$file exceeds the size limit."
}

validate() {
  # validate runs as the session user, which can read this process's initial
  # environment in /proc however early a token is unset, and the bot's
  # token can write to the pull request.
  local token
  for token in AZURE_DEVOPS_PAT SYSTEM_ACCESSTOKEN AZURE_DEVOPS_EXT_PAT; do
    [ -z "${!token:-}" ] || fail "$token must not be passed to validate; only before and after take the token."
  done
  ! header_in_git_environment ||
    fail "GIT_CONFIG_* must not pass validate an http.extraheader; only before and after take the token."
  # after then finds this run's outcome only, and no results the validator
  # did not write.
  rm -f "$ERROR_FILE" "$REVIEW_VALIDATED_PATH" || fail "Could not remove an earlier validator result."
  if [ ! -f "$STATE_FILE" ]; then
    echo "No prepared run ($STATE_FILE is missing); nothing to do."
    exit 0
  fi
  load_state
  if [ -n "${SESSION_ERROR_MESSAGE:-}" ] || [ -n "${SESSION_ERROR_CODE:-}" ]; then
    echo "The review session failed; skipping the validator pass."
    exit 0
  fi
  local name
  for name in FACTORY_API_KEY SESSION_FACTORY_ENV; do
    [ -n "${!name:-}" ] || fail "$name is required for the validator pass."
  done
  WORK_DIR="$(mktemp -d)" || exit 1
  WORK_DIR="$(cd -P -- "$WORK_DIR" && pwd -P)" || exit 1
  [ -e "$REVIEW_CANDIDATES_PATH" ] || fail "The review session did not write review_candidates.json."
  [ -f "$REVIEW_CANDIDATES_PATH" ] || fail "review_candidates.json must be a regular file."
  copy_review_artifact candidates || fail "Could not read review_candidates.json."
  install_bun "$WORK_DIR" || fail "Could not install bun."
  run_entrypoint azure-devops-prepare-validator.ts DROID_ERROR_FILE="$ERROR_FILE" \
    REVIEW_CANDIDATES_PATH="$WORK_DIR/review_candidates.json" || {
    [ -s "$ERROR_FILE" ] || fail "Could not prepare the validator pass."
    exit 1
  }

  local -a args=(exec -f "$DROID_PROMPT_FILE"
    --enabled-tools "Read,Grep,Glob,LS,Execute,Edit,Create,ApplyPatch,Skill"
    --output-format stream-json --skip-permissions-unsafe)
  if [ -n "$REVIEW_MODEL" ]; then args+=(--model "$REVIEW_MODEL"); fi
  if [ -n "$REASONING_EFFORT" ]; then args+=(--reasoning-effort "$REASONING_EFFORT"); fi
  if [ -n "$DROID_SESSION_TAG_VALIDATOR" ]; then args+=(--tag "$DROID_SESSION_TAG_VALIDATOR"); fi
  run_validator "${args[@]}" 2>&1 || fail "The validator pass failed."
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

after() {
  # The session could have planted git config that runs commands, in the
  # clone or a parent directory, and after needs neither.
  export GIT_DIR=/dev/null
  if [ ! -f "$DROID_STATE_FILE" ]; then
    echo "No prepared run ($DROID_STATE_FILE is missing); nothing to do."
    exit 0
  fi
  if [ "$SPLIT_USERS" = true ]; then
    check_owned "$DROID_ACTION_DIR" && check_owned "$STATE_DIR" || exit 1
  fi
  # As before's, in the state directory rather than TMPDIR.
  WORK_DIR="$(mktemp -d -p "$STATE_DIR")" && cd -P -- "$WORK_DIR" || exit 1
  local error='' code=''
  if [ ! -f "$STATE_FILE" ]; then
    # before failed or was stopped. Only a status it set or a thread it
    # opened needs closing.
    if ! grep -q -e '"reviewStatusName": "' -e '"shouldRunReview": true' "$DROID_STATE_FILE"; then
      echo "before ended before it set a status; nothing to do."
      exit 0
    fi
    error="$(head -c 2000 "$BEFORE_ERROR_FILE" 2>/dev/null)"
    error="${error:-Droid was stopped while preparing the review.}"
  elif [ -n "${SESSION_ERROR_MESSAGE:-}" ] || [ -n "${SESSION_ERROR_CODE:-}" ]; then
    error="${SESSION_ERROR_MESSAGE:-The review session failed.}"
    code="${SESSION_ERROR_CODE:-}"
  elif [ -z "${VALIDATE_RESULT:-}" ]; then
    error="VALIDATE_RESULT is required to post the review."
  elif [ "$VALIDATE_RESULT" != succeeded ]; then
    # Read as SESSION_USER: root would follow a link the session planted.
    error="$(read_session_file "$ERROR_FILE" 2000 2>/dev/null)"
    error="${error:-${VALIDATE_ERROR_MESSAGE:-The validator pass failed.}}"
    code="${VALIDATE_ERROR_CODE:-}"
  else
    local name
    for name in validated candidates; do
      # The poster classifies missing files as invalid output (EX_DATAERR).
      copy_review_artifact "$name" || continue
    done
    run_entrypoint azure-devops-post-review.ts \
      REVIEW_VALIDATED_PATH="$WORK_DIR/review_validated.json" \
      REVIEW_CANDIDATES_PATH="$WORK_DIR/review_candidates.json" \
      REVIEW_DIFF_PATH="$STATE_DIR/pr.diff" || {
      # Invalid validator output (EX_DATAERR) permits no terminal write.
      if [ "$?" -eq 65 ]; then exit 1; fi
      error="Posting the review failed; see the run log."
    }
  fi
  printf '%s\n' "$error" >"$WORK_DIR/error"
  local success=true
  if [ -n "$error" ]; then success=false; fi
  run_entrypoint azure-devops-update-comment-link.ts DROID_SUCCESS="$success" \
    DROID_ERROR_FILE="$WORK_DIR/error" DROID_ERROR_CODE="$code" DROID_PASS1_LOG="$WORK_DIR/no-log" \
    DROID_PASS2_LOG="$WORK_DIR/no-log" || {
    echo "Could not update the tracking thread or the pull request status." >&2
    exit 1
  }
  if [ -n "$error" ]; then
    echo "Azure DevOps review failed." >&2
    exit 1
  fi
}

"$PART"
