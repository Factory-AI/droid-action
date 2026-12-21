#!/usr/bin/env bash
# Droid review of a Bitbucket Cloud pull request outside Bitbucket
# Pipelines, for Factory's hosted runs: bitbucket/droid-review.sh with its two
# droid exec passes split around a session the caller runs.
#
#   /bin/bash /path/to/droid-action/bitbucket/run-review.sh before     # before the session
#   /bin/bash /path/to/droid-action/bitbucket/run-review.sh validate   # after the session, also when it failed
#   /bin/bash /path/to/droid-action/bitbucket/run-review.sh after      # after validate, also when it failed
#
# Run before from the target repository's clone. It runs
# bitbucket-prepare.ts, which opens the review (tracking comment, build
# status) and writes the session's prompt to
# $RUNNER_TEMP/droid-prompts/droid-prompt.txt. $RUNNER_TEMP/bitbucket-review/
# state then holds the model prepare chose in its REVIEW_MODEL= and
# REASONING_EFFORT= lines, and the review base in its REVIEW_BASE_SHA= line:
# run the session's droid with that commit as FACTORY_REVIEW_BASE_REF (40
# zeros when it is empty, a commit that never resolves), as validate runs the
# validator's, so neither reads REVIEW.md from the change under review.
# before then fetches the pull request's source branch, from the fork for a
# fork, into refs/droid/pr-head, waiting up to BITBUCKET_PR_REF_WAIT_SECONDS
# (default 60) for BITBUCKET_COMMIT to arrive, and checks that commit out,
# detached, in the same clone. validate writes the validator prompt with
# bitbucket-prepare-validator.ts and runs the validator pass. after posts the
# review with bitbucket-post-review.ts and closes it with
# bitbucket-update-comment-link.ts.
#
# Every part needs RUNNER_TEMP (an absolute directory only this run uses),
# the same in each. before and after need BITBUCKET_WORKSPACE,
# BITBUCKET_REPO_SLUG, BITBUCKET_PR_ID, BITBUCKET_COMMIT (the head the event
# was sent for), BITBUCKET_RUN_ID, REVIEW_STATUS_KEY, REVIEW_STATUS_NAME and
# DROID_BITBUCKET_TOKEN, the same in both; validate never gets the token, and
# unsets it if it does. Git in before authenticates with the GIT_CONFIG_*
# variables the caller sets (an http.extraheader), never with credentials in
# the clone's config or remote URL. before also needs FACTORY_API_KEY and
# SESSION_FACTORY_DIR, and reads DROID_TRIGGER_COMMENT_ID (set for a
# `@droid review` comment run), DROID_BOT_LOGIN, REVIEW_MODEL,
# REASONING_EFFORT and the review settings: each .factory/review.yaml key in
# upper case (AUTOMATIC_REVIEW, AUTOMATIC_SECURITY_REVIEW, REVIEW_DEPTH,
# REVIEW_DRAFTS, REVIEW_IGNORE_PATHS, REVIEW_SEVERITY_THRESHOLD,
# SECURITY_SEVERITY_THRESHOLD and the rest). A nonblank value overrides the
# file; a blank one leaves the file's value. To clear a list, such as
# REVIEW_IGNORE_PATHS, set it to [] or off. SECURITY_SEVERITY_THRESHOLD applies
# only to explicitly graded security findings, not the usual ungraded ones.
# before and after read FACTORY_SKIP_FORK_STATUS and
# REVIEW_JOB_URL, the link shown with the review, which after can change (to
# link the session, say). validate needs FACTORY_API_KEY and
# SESSION_FACTORY_ENV, and runs the droid on its PATH with
# FACTORY_ENV=$SESSION_FACTORY_ENV. after posts a review only with
# VALIDATE_RESULT=succeeded, which says validate exited 0. When the session
# failed, set SESSION_ERROR_MESSAGE, why, in validate and after: validate then
# skips the validator, and after closes the review with that reason. When
# validate failed without writing its own error, set VALIDATE_ERROR_MESSAGE,
# why, in after. SESSION_ERROR_CODE and VALIDATE_ERROR_CODE count as a
# failure too, and after passes them on to classify it in the tracking
# comment (VALIDATE_ERROR_CODE only when validate wrote no error of its own).
#
# before exits 78 when there is nothing to review (a draft without
# review_drafts, automatic review off for a run no comment asked for, or a
# pull request that moved on from BITBUCKET_COMMIT): skip the session then;
# validate and after do nothing. Any other non-zero exit is a failure;
# $RUNNER_TEMP/bitbucket-review/before-error then holds the reason, unless
# before failed setting itself up. Run after even when before failed or was
# stopped: it closes a review before left open, and its build status FAILED.
#
# Run the session and validate from the target repository's clone that
# before prepared, with the pull request head checked out.
#
# Run before and after as root and the session and validate as SESSION_USER,
# with droid-action and RUNNER_TEMP in directories only root can change, and
# RUNNER_TEMP one SESSION_USER can enter, both outside the clone.
# before hands the clone and the prompts over to SESSION_USER after its git
# work. after runs no git in the clone and reads what the session wrote as
# SESSION_USER.
#
# Start run-review.sh as an absolute bash given the script's absolute path
# (/bin/bash /path/to/droid-action/bitbucket/run-review.sh before), never
# through its shebang, which looks bash up in PATH, with a PATH of absolute
# directories outside the clone. before and after refuse a PATH or HOME in
# the clone before running any command.
set -uo pipefail
unset CDPATH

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
    echo "usage: $0 before|validate|after" >&2
    exit 2
    ;;
esac
: "${RUNNER_TEMP:?must be a directory only this run uses}"
# Entrypoints start in a directory of their own, not the caller's.
case "$RUNNER_TEMP" in
  /*) ;;
  *) echo "RUNNER_TEMP must be an absolute path." >&2 && exit 1 ;;
esac
if [ "$PART" != validate ]; then
  : "${BITBUCKET_WORKSPACE:?must be the workspace slug}" \
    "${BITBUCKET_REPO_SLUG:?must be the target repository slug}" \
    "${BITBUCKET_PR_ID:?must be the pull request id}" \
    "${BITBUCKET_COMMIT:?must be the pull request head sha}" \
    "${BITBUCKET_RUN_ID:?is required}" \
    "${REVIEW_STATUS_KEY:?is required}" \
    "${REVIEW_STATUS_NAME:?is required}" \
    "${DROID_BITBUCKET_TOKEN:?is required}"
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
    *$'\n'*) echo "PATH and HOME must not hold a newline." >&2 && exit 1 ;;
  esac
  case ":$PATH:" in
    *::*) echo "PATH must not hold an empty entry, which names the current directory." >&2 && exit 1 ;;
  esac
  IFS=: read -r -a path_entries <<<"$PATH"
  # lib/factory-run.sh puts $HOME/.bun/bin first on PATH.
  for entry in "${path_entries[@]}" "${HOME:-/}" ${HOME:+"$HOME/.bun/bin"}; do
    case "$entry" in
      /*) ;;
      *) echo "PATH and HOME must hold absolute directories only, not $entry." >&2 && exit 1 ;;
    esac
    # Check the longest existing prefix. The missing suffix must not
    # change its ancestry.
    rest=
    while [ ! -d "$entry" ]; do
      [ ! -L "$entry" ] ||
        { echo "PATH and HOME must not hold a link to a missing directory, as $entry is." >&2 && exit 1; }
      rest="/${entry##*/}$rest"
      entry="${entry%/*}"
      entry="${entry:-/}"
    done
    case "$rest/" in
      */./* | */../*) echo "PATH and HOME must not hold . or .. where a directory does not exist yet, as $entry$rest does." >&2 && exit 1 ;;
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
case "$PART" in
  before)
    : "${SESSION_FACTORY_DIR:?must be the Factory config directory the session droid reads}"
    ;;
  validate) unset DROID_BITBUCKET_TOKEN DROID_BITBUCKET_USERNAME DROID_BITBUCKET_API_TOKEN ;;
esac
# validate reads the prepared run as the session user.
umask 022
DROID_ACTION_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
# shellcheck source=SCRIPTDIR/../lib/factory-run.sh
. "$DROID_ACTION_DIR/lib/factory-run.sh" || exit 1

PROMPTS_DIR="$RUNNER_TEMP/droid-prompts"
# Written by before and after only.
STATE_DIR="$RUNNER_TEMP/bitbucket-review"
STATE_FILE="$STATE_DIR/state"
PREPARED_FILE="$STATE_DIR/prepare-state.json"
SHIM_FILE="$STATE_DIR/resolved-env.sh"
DIFF_FILE="$STATE_DIR/pr.diff"
BEFORE_DIR="$STATE_DIR/before"
BEFORE_ERROR_FILE="$STATE_DIR/before-error"
# Written by after once the review is posted, so a retry only closes it.
POSTED_FILE="$STATE_DIR/review_post_results.json"
# Written by after once the review is closed, so a replay changes nothing.
CLOSED_FILE="$STATE_DIR/closed"
# Written by validate, as the session user.
ERROR_FILE="$PROMPTS_DIR/bitbucket-review-error"
PR_REF=refs/droid/pr-head
VALIDATOR_TOOLS="Read,Grep,Glob,LS,Execute,Edit,Create,ApplyPatch,Skill"
NO_REVIEW_BASE=0000000000000000000000000000000000000000
WORK_DIR=
# The prepared state of a review this part opened and has yet to close.
PENDING_STATE=
# Removed once that review is closed, and kept until then so a later after
# can retry.
RECOVERY_DIR=
# The caller's code for why the review failed, for the finalizer.
ERROR_CODE=

export BITBUCKET_HOSTED=true DROID_ACTION_DIR
export DROID_PROMPT_FILE="$PROMPTS_DIR/droid-prompt.txt"
export REVIEW_CANDIDATES_PATH="$PROMPTS_DIR/review_candidates.json"
export REVIEW_VALIDATED_PATH="$PROMPTS_DIR/review_validated.json"

use_work_dir() {
  [ -d "$1" ] || exit 1
  WORK_DIR="$1"
}

# Runs droid-action's entrypoint $1 through BUN_RUN, so neither bunfig.toml
# nor .env is read from the clone. Leading arguments go to env(1), where any
# user can read them in /proc: the token stays in the environment.
run_entrypoint() {
  local file="$1"
  shift
  env "$@" TMPDIR="$WORK_DIR" "${BUN_RUN[@]}" "$DROID_ACTION_DIR/src/entrypoints/$file"
}

fail() {
  if [ "$PART" = after ]; then
    # Session and validator errors belong in the redacted tracking comment.
    echo "Bitbucket review failed." >&2
  else
    [ -z "$1" ] || echo "$1" >&2
  fi
  if [ "$PART" = validate ]; then
    printf '%s\n' "${1:-The validator pass failed.}" >"$ERROR_FILE"
  else
    if [ "$PART" = before ]; then printf '%s\n' "$1" >"$BEFORE_ERROR_FILE"; fi
    if [ -n "$WORK_DIR" ]; then printf '%s\n' "$1" >"$WORK_DIR/error"; fi
  fi
  exit 1
}

# Whether the prepared state $1 records a tracking comment, which says the
# review was opened.
opened() {
  grep -q '"trackingCommentId": [0-9]' "$1" 2>/dev/null
}

# Brings the tracking comment and build status of the review opened with the
# prepared state $2 to their final state, successful when $1 is true.
finalize() {
  run_entrypoint bitbucket-update-comment-link.ts DROID_STATE_FILE="$2" \
    DROID_SUCCESS="$1" DROID_ERROR_FILE="$WORK_DIR/error" \
    REVIEW_POST_RESULTS_PATH="$WORK_DIR/review_post_results.json" \
    DROID_PASS1_LOG="$WORK_DIR/no-pass-log" DROID_PASS2_LOG="$WORK_DIR/no-pass-log" \
    DROID_ERROR_CODE="$ERROR_CODE"
}

finish() {
  local code=$?
  # SIGTERM may run this trap while prepare has opened a review but before
  # its caller has recorded PENDING_STATE. Leave recovery to after.
  if [ "$PART" = before ] && [ -z "$PENDING_STATE" ] && opened "$BEFORE_DIR/prepare-state.json"; then
    WORK_DIR=
  fi
  if [ "$code" -ne 0 ] && [ "$code" -ne "$NOTHING_TO_REVIEW" ] && [ -n "$PENDING_STATE" ]; then
    if finalize false "$PENDING_STATE"; then
      if [ -n "$RECOVERY_DIR" ]; then rm -rf "$RECOVERY_DIR"; fi
      if [ "$PART" = after ]; then : >"$CLOSED_FILE"; fi
    else
      echo "warning: could not close the review" >&2
      # after closes it from what before left.
      if [ "$PART" = before ]; then WORK_DIR=; fi
    fi
  fi
  if [ -n "$WORK_DIR" ]; then rm -rf "$WORK_DIR"; fi
  exit "$code"
}
trap finish EXIT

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

# Exits after closing the review bitbucket-prepare.ts opened, if it got that
# far, from what it left in $BEFORE_DIR.
close_stopped_before() {
  if opened "$BEFORE_DIR/prepare-state.json"; then
    PENDING_STATE="$BEFORE_DIR/prepare-state.json"
    RECOVERY_DIR="$BEFORE_DIR"
    local error
    error="$(head -c 2000 "$BEFORE_ERROR_FILE" 2>/dev/null)"
    fail "${error:-Droid was stopped while preparing the review; nothing was posted.}"
  fi
  rm -rf "$BEFORE_DIR"
  echo "before was stopped before it opened a review; nothing to do."
  exit 0
}

# The URL of repository $1 (workspace/slug) next to the clone's origin, which
# names the target repository.
repo_url() {
  local origin target="$BITBUCKET_WORKSPACE/$BITBUCKET_REPO_SLUG"
  origin="$(git remote get-url origin)" || return 1
  origin="${origin%/}"
  origin="${origin%.git}"
  local lower_origin lower_target
  lower_origin="$(printf '%s' "$origin" | tr '[:upper:]' '[:lower:]')"
  lower_target="$(printf '%s' "$target" | tr '[:upper:]' '[:lower:]')"
  case "$lower_origin" in
    */"$lower_target") ;;
    *) return 1 ;;
  esac
  printf '%s%s.git' "${origin:0:$((${#origin} - ${#target}))}" "$1"
}

# Fetches the pull request's source branch into $PR_REF until
# BITBUCKET_COMMIT is in the clone: Bitbucket has no pull request refs, and a
# branch can already be past the commit the event named.
fetch_pr_head() {
  local wait="${BITBUCKET_PR_REF_WAIT_SECONDS:-60}" deadline url remaining
  url="$(repo_url "$DROID_PR_SOURCE_REPO")" ||
    fail "The clone's origin does not name $BITBUCKET_WORKSPACE/$BITBUCKET_REPO_SLUG; clone the target repository."
  deadline=$((SECONDS + 10#$wait))
  # The first try gets at least 10 seconds, so even no wait makes one; a
  # retry gets only what is left of the wait.
  local limit=$((10#$wait > 10 ? 10#$wait : 10))
  while :; do
    GIT_TERMINAL_PROMPT=0 timeout -k 5 "$limit" \
      git fetch -q --no-tags "$url" "+refs/heads/$DROID_PR_SOURCE_BRANCH:$PR_REF"
    if git cat-file -e "$BITBUCKET_COMMIT^{commit}" 2>/dev/null; then return 0; fi
    remaining=$((deadline - SECONDS))
    [ "$remaining" -gt 0 ] || break
    sleep "$((remaining < 5 ? remaining : 5))"
    limit=$((deadline - SECONDS))
    [ "$limit" -gt 0 ] || break
  done
  return 1
}

# The session gets the clone: no credential header may stay in its config.
drop_credential_config() {
  local keys key
  # Even inactive conditional includes may hold credentials inside the clone.
  git config --local --no-includes --name-only --get-regexp '^include(if\..*)?\.path$' >/dev/null
  case $? in 1) ;; *) return 1 ;; esac
  # Exit status 1 only means there is no such key.
  keys="$(git config --local --name-only --get-regexp '^http\..*extraheader$')"
  case $? in 0 | 1) ;; *) return 1 ;; esac
  for key in $(printf '%s\n' "$keys" | sort -u); do
    git config --local --unset-all "$key" || return 1
  done
}

# The session user must be able to enter $1 to read its prompts.
check_searchable() {
  if ! as_session_user test -x "$1"; then
    echo "SESSION_USER $SESSION_USER cannot enter $1." >&2
    return 1
  fi
}

# before hands the clone over to SESSION_USER, so neither droid-action nor
# RUNNER_TEMP may be inside it.
check_outside_clone() {
  local top dir bun_bin resolved
  top="$(realpath -e -- "$(git rev-parse --show-toplevel)")" || return 1
  # Only the clone itself changes ownership, not its ancestors.
  check_searchable "$(dirname -- "$top")" || return 1
  # factory-run.sh prepends this directory even before Bun is installed.
  bun_bin="$(realpath -m -- "$HOME/.bun/bin")" || return 1
  for dir in "$DROID_ACTION_DIR" "$RUNNER_TEMP" "$bun_bin"; do
    resolved="$(realpath -m -- "$dir")" || return 1
    if inside_directory "$resolved" "$top"; then
      echo "$dir is inside the clone, which before hands over to SESSION_USER." >&2
      return 1
    fi
  done
}

before() {
  if [ "$SPLIT_USERS" = true ]; then
    check_owned "$DROID_ACTION_DIR" && check_owned "$RUNNER_TEMP" &&
      check_searchable "$RUNNER_TEMP" && check_outside_clone || exit 1
  fi
  # New directories, so nothing another user left in them is written through.
  mkdir "$STATE_DIR" "$PROMPTS_DIR" && mkdir -m 700 "$BEFORE_DIR" || exit 1
  use_work_dir "$BEFORE_DIR"
  [[ "$BITBUCKET_COMMIT" =~ ^[[:xdigit:]]{40}$ ]] || fail "Expected a full Bitbucket commit SHA."
  # Leave room for SECONDS when computing the signed fetch deadline.
  [[ "${BITBUCKET_PR_REF_WAIT_SECONDS:-60}" =~ ^0*[0-9]{1,18}$ ]] ||
    fail "BITBUCKET_PR_REF_WAIT_SECONDS must be a whole number of seconds."
  install_bun "$WORK_DIR" && (cd "$DROID_ACTION_DIR" && bun install --frozen-lockfile) || exit 1
  # The session gets the clone's config, and the token goes in a header.
  if git config --local --get-regexp '^remote\..*url$' 2>/dev/null | grep -qi 'https\{0,1\}://[^/]*@'; then
    fail "The clone's remote URL holds credentials; clone without them."
  fi

  # A header the clone kept would go out next to the caller's in every fetch.
  drop_credential_config ||
    fail "The clone must have no local Git includes and allow removal of credential headers."
  local prepared="$WORK_DIR/prepare-state.json"
  run_entrypoint bitbucket-prepare.ts DROID_STATE_FILE="$prepared" \
    DROID_RESOLVED_ENV_FILE="$WORK_DIR/resolved-env.sh" \
    DROID_PREPARE_ERROR_FILE="$WORK_DIR/prepare-error" DROID_WORK_DIR="$PWD"
  local status=$?
  if opened "$prepared"; then PENDING_STATE="$prepared"; fi
  if [ "$status" -ne 0 ]; then
    local error
    error="$(head -c 2000 "$WORK_DIR/prepare-error" 2>/dev/null)"
    [ -n "$error" ] || error="Preparing the review failed with exit status $status; see the run's log."
    fail "$error"
  fi
  if ! grep -q '"shouldRunReview": true' "$prepared"; then
    echo "Nothing to review: $(sed -n 's/^  "reason": "\(.*\)",\{0,1\}$/\1/p' "$prepared")."
    exit "$NOTHING_TO_REVIEW"
  fi
  # shellcheck disable=SC1091
  . "$WORK_DIR/resolved-env.sh" || fail "bitbucket-prepare.ts left no resolved settings."

  fetch_pr_head
  local fetched=$?
  # A force push can make the admitted commit unreachable during fetch.
  TMPDIR="$WORK_DIR" "${BUN_RUN[@]}" "$DROID_ACTION_DIR/src/entrypoints/bitbucket-prepare.ts" --check-head
  local checked=$?
  if [ "$checked" -eq "$NOTHING_TO_REVIEW" ]; then exit "$NOTHING_TO_REVIEW"; fi
  if [ "$checked" -ne 0 ]; then
    # Never let recovery close the review after an unreadable head.
    PENDING_STATE=
    rm -f "$prepared"
    fail "Could not verify the pull request head after fetch."
  fi
  if [ "$fetched" -ne 0 ]; then
    fail "Branch $DROID_PR_SOURCE_BRANCH of $DROID_PR_SOURCE_REPO did not reach $BITBUCKET_COMMIT within ${BITBUCKET_PR_REF_WAIT_SECONDS:-60}s."
  fi
  git -c advice.detachedHead=false checkout -q --detach "$BITBUCKET_COMMIT" ||
    fail "Could not check out $BITBUCKET_COMMIT in the clone."
  cp -- "$PROMPTS_DIR/pr.diff" "$DIFF_FILE" ||
    fail "Could not keep a copy of the pull request diff for posting."
  copy_review_droids ||
    fail "Could not copy the review droids into $SESSION_FACTORY_DIR/droids."
  if [ "$SPLIT_USERS" = true ]; then
    # Git is done, so the session may have the clone and its files.
    chown -R "$SESSION_USER:" -- "$PROMPTS_DIR" "$(git rev-parse --show-toplevel)" ||
      fail "Could not hand the clone and prompts over to $SESSION_USER."
  fi
  if ! {
    printf 'REVIEW_MODEL=%s\nREASONING_EFFORT=%s\nREVIEW_BASE_SHA=%s\n' \
      "${RESOLVED_MODEL:-}" "${RESOLVED_REASONING_EFFORT:-}" \
      "${FACTORY_REVIEW_BASE_REF:-}" >"$WORK_DIR/state" &&
      cp -- "$prepared" "$PREPARED_FILE" &&
      cp -- "$WORK_DIR/resolved-env.sh" "$SHIM_FILE" &&
      mv -- "$WORK_DIR/state" "$STATE_FILE"
  }; then
    fail "Could not save the prepared run."
  fi
  echo "Ready for the session: prompt $DROID_PROMPT_FILE."
}

# Runs the validator pass with only an allowlisted environment, so no
# Bitbucket credential reaches it, kept out of env(1)'s arguments, which any
# user can read.
run_validator() {
  # Positional parameters cannot shadow inherited exports while clearing them.
  set -- "$SESSION_FACTORY_ENV" "${FACTORY_REVIEW_BASE_REF:-$NO_REVIEW_BASE}" \
    exec -f "$DROID_PROMPT_FILE" --enabled-tools "$VALIDATOR_TOOLS" \
    --output-format stream-json --skip-permissions-unsafe
  if [ -n "${RESOLVED_MODEL:-}" ]; then set -- "$@" --model "$RESOLVED_MODEL"; fi
  if [ -n "${RESOLVED_REASONING_EFFORT:-}" ]; then
    set -- "$@" --reasoning-effort "$RESOLVED_REASONING_EFFORT"
  fi
  if [ -n "${DROID_SESSION_TAG_VALIDATOR:-}" ]; then set -- "$@" --tag "$DROID_SESSION_TAG_VALIDATOR"; fi
  (
    for name in $(compgen -e); do
      case "$name" in
        PATH|HOME|FACTORY_API_KEY|FACTORY_API_BASE_URL) ;;
        *) unset "$name" || exit 1 ;;
      esac
    done
    export FACTORY_ENV="$1" FACTORY_DROID_AUTO_UPDATE_ENABLED=false FACTORY_REVIEW_BASE_REF="$2"
    shift 2
    exec droid "$@"
  )
}

validate() {
  # after then finds this run's outcome only.
  rm -f "$ERROR_FILE" "$REVIEW_VALIDATED_PATH" || fail "Could not clear previous validator output."
  use_work_dir "$(mktemp -d)"
  load_prepared
  if [ -n "${SESSION_ERROR_MESSAGE:-}" ] || [ -n "${SESSION_ERROR_CODE:-}" ]; then
    echo "The review session failed; skipping the validator pass."
    exit 0
  fi
  for name in FACTORY_API_KEY SESSION_FACTORY_ENV; do
    [ -n "${!name:-}" ] || fail "$name is required for the validator pass."
  done
  install_bun "$WORK_DIR" || fail "Could not install bun."
  # A copy: the validator prompt step records a skip in its state file.
  cp -- "$PREPARED_FILE" "$WORK_DIR/prepare-state.json" ||
    fail "Could not read the prepared run."
  run_entrypoint bitbucket-prepare-validator.ts DROID_STATE_FILE="$WORK_DIR/prepare-state.json" ||
    fail "Could not write the validator prompt."
  if grep -q '"validatorSkippedReason"' "$WORK_DIR/prepare-state.json"; then
    fail "The review session did not write valid candidates to $REVIEW_CANDIDATES_PATH."
  fi
  run_validator || fail "The validator pass failed with exit status $?."
  [[ -f "$REVIEW_VALIDATED_PATH" && ! -L "$REVIEW_VALIDATED_PATH" && -s "$REVIEW_VALIDATED_PATH" ]] ||
    fail "The validator pass did not write $REVIEW_VALIDATED_PATH."
}

post_review() {
  # A copy, read as SESSION_USER: root would follow a link the session
  # planted to one of its own files.
  local name copy size
  for name in validated candidates; do
    copy="$WORK_DIR/review_$name.json"
    # One extra byte distinguishes an exact fit from a valid JSON prefix.
    if ! read_session_file "$PROMPTS_DIR/review_$name.json" "$((SESSION_FILE_MAX_BYTES + 1))" \
      >"$copy" 2>/dev/null; then
      rm -f "$copy" || return 65
      continue
    fi
    size="$(wc -c <"$copy")" || return 65
    [ "$size" -le "$SESSION_FILE_MAX_BYTES" ] || return 65
  done
  run_entrypoint bitbucket-post-review.ts DROID_STATE_FILE="$PREPARED_FILE" \
    REVIEW_CANDIDATES_PATH="$WORK_DIR/review_candidates.json" \
    REVIEW_VALIDATED_PATH="$WORK_DIR/review_validated.json" REVIEW_DIFF_PATH="$DIFF_FILE" \
    REVIEW_POST_RESULTS_PATH="$WORK_DIR/review_post_results.json"
}

after() {
  if [ ! -d "$STATE_DIR" ]; then
    echo "No prepared run ($STATE_DIR is missing); nothing to do."
    exit 0
  fi
  if [ "$SPLIT_USERS" = true ]; then check_owned "$STATE_DIR" || exit 1; fi
  use_work_dir "$(mktemp -d "$STATE_DIR/after.XXXXXXXX")"
  # The session could have planted git config that runs commands, in the
  # clone or a parent directory, and after needs neither.
  export GIT_DIR=/dev/null
  cd "$WORK_DIR" || exit 1
  load_prepared
  if [ -f "$CLOSED_FILE" ]; then
    echo "This run's review is already closed; nothing to do."
    exit 0
  fi
  if [ -f "$POSTED_FILE" ]; then
    cp -- "$POSTED_FILE" "$WORK_DIR/review_post_results.json" || exit 1
    finalize true "$PREPARED_FILE" || exit 1
    : >"$CLOSED_FILE" || exit 1
    exit 0
  fi
  PENDING_STATE="$PREPARED_FILE"
  if [ -n "${SESSION_ERROR_MESSAGE:-}" ] || [ -n "${SESSION_ERROR_CODE:-}" ]; then
    ERROR_CODE="${SESSION_ERROR_CODE:-}"
    fail "${SESSION_ERROR_MESSAGE:-The review session failed.}"
  fi
  [ -n "${VALIDATE_RESULT:-}" ] || fail "VALIDATE_RESULT is required to post the review."
  if [ "$VALIDATE_RESULT" != succeeded ] || [ -n "${VALIDATE_ERROR_CODE:-}" ]; then
    local error
    error="$(read_session_file "$ERROR_FILE" 2000 2>/dev/null)"
    if [ -z "$error" ]; then ERROR_CODE="${VALIDATE_ERROR_CODE:-}"; fi
    fail "${error:-${VALIDATE_ERROR_MESSAGE:-The validator pass failed.}}"
  fi
  post_review
  local posted=$?
  # Invalid validator output must not authorize even failure updates.
  if [ "$posted" -eq 65 ]; then PENDING_STATE=; fi
  if [ "$posted" -ne 0 ]; then fail "Posting the review failed; see the run's log."; fi
  PENDING_STATE=
  if [ -f "$WORK_DIR/review_post_results.json" ]; then
    cp -- "$WORK_DIR/review_post_results.json" "$POSTED_FILE.tmp" &&
      mv -- "$POSTED_FILE.tmp" "$POSTED_FILE"
  else
    : >"$POSTED_FILE"
  fi || echo "warning: could not record that the review was posted." >&2
  finalize true "$PREPARED_FILE" || {
    echo "Could not update the review's tracking comment." >&2
    exit 1
  }
  : >"$CLOSED_FILE" || exit 1
}

"$PART"
