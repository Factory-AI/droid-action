#!/usr/bin/env bash
# Droid review of a GitLab merge request outside GitLab CI, for Factory's
# hosted GitLab runs: the GitLab CI template's job with its two droid exec
# passes split around a session the caller runs.
#
#   gitlab/run-review.sh before     # before the session
#   gitlab/run-review.sh validate   # after the session, also when it failed
#   gitlab/run-review.sh after      # after validate, also when it failed
#
# Run before from the target project's clone. It runs gitlab-prepare.ts,
# which opens the review (summary note, commit status) and writes the
# session's prompt to $RUNNER_TEMP/droid-prompts/droid-prompt.txt; the
# REVIEW_MODEL= and REASONING_EFFORT= lines of $RUNNER_TEMP/gitlab-review/state
# hold the model it chose (the last line wins). before then fetches
# refs/merge-requests/<iid>/head from the target project into refs/droid/mr-head,
# waiting up to GITLAB_MR_REF_WAIT_SECONDS (default 60) for it to reach
# GITLAB_HEAD_SHA, and checks it out, detached, in the same clone: fork and
# same-project merge requests take the same path. validate writes the
# validator prompt with gitlab-prepare-validator.ts and runs the validator
# pass. after posts the review with gitlab-post-review.ts and closes it with
# gitlab-update-comment-link.ts.
#
# Every part needs RUNNER_TEMP (an absolute directory only this run uses),
# the same in each. before and after need GITLAB_API_URL, GITLAB_PROJECT_ID,
# GITLAB_MR_IID and GITLAB_TOKEN; validate never gets the token, and unsets
# it if it does. before also needs GITLAB_RUN_ID, GITLAB_PROJECT_PATH,
# GITLAB_HEAD_SHA, GITLAB_EVENT_NAME (merge_request or note), GITLAB_ACTOR and
# SESSION_FACTORY_DIR, and DROID_TRIGGER_NOTE_ID for a note. before and after
# take the review settings as the template's variables (AUTOMATIC_REVIEW,
# REVIEW_DEPTH, REVIEW_SUMMARY...), the same in both, as every job step gets
# them in GitLab CI. As in the GitHub action, AUTOMATIC_SECURITY_REVIEW=true
# with AUTOMATIC_REVIEW=false runs a security-only review of a merge_request
# event; left unset, AUTOMATIC_SECURITY_REVIEW follows AUTOMATIC_REVIEW.
# before also reads DROID_BOT_LOGIN, ALLOWED_BOTS and
# GITLAB_MR_REF_WAIT_SECONDS, and both read REVIEW_STATUS_NAME,
# REVIEW_JOB_URL, GITLAB_STATUS_SEND_REF and FACTORY_SKIP_FORK_STATUS. The
# session's Factory profile, including any droid settings, is the caller's
# to set up. validate needs FACTORY_API_KEY and SESSION_FACTORY_ENV, and runs
# the droid on its PATH with FACTORY_ENV=$SESSION_FACTORY_ENV.
# after posts a review only with VALIDATE_RESULT=succeeded, which says
# validate exited 0. When the session failed, set SESSION_ERROR_MESSAGE, why,
# in validate and after: validate then skips the validator, and after closes
# the review with that reason. When validate failed without writing its own
# error, set VALIDATE_ERROR_MESSAGE, why, in after. after attempts for one
# RUNNER_TEMP run one at a time: one that overlaps another waits for it, up to
# GITLAB_AFTER_LOCK_WAIT_SECONDS (default 900), and fails without posting
# anything if that runs out.
#
# before exits 78 when there is nothing to review (a draft without
# review_drafts, both automatic reviews off, a command that is not a review, a
# command it answered, or a merge request that moved on from GITLAB_HEAD_SHA):
# skip the session then; validate and after do nothing.
# Any other non-zero exit is a failure; $RUNNER_TEMP/gitlab-review/before-error
# then holds the reason, unless before failed setting itself up. Run after
# even when before failed or was stopped: it closes a review before left open,
# and keeps what it needs to try again until it has.
#
# Run before and after as root and the session and validate as SESSION_USER,
# with droid-action and RUNNER_TEMP in directories only root can change.
# before hands the clone and the prompts over to SESSION_USER after its git
# work. after runs no git in the clone and reads what the session wrote as
# SESSION_USER.
set -uo pipefail

PART="${1:-}"
case "$PART" in
  before | validate | after) ;;
  *)
    echo "usage: $0 before|validate|after" >&2
    exit 2
    ;;
esac
: "${RUNNER_TEMP:?must be a directory only this run uses}"
if [ "$PART" != validate ]; then
  : "${GITLAB_API_URL:?must be the GitLab API base, e.g. https://gitlab.com/api/v4}" \
    "${GITLAB_PROJECT_ID:?must be the target project id}" \
    "${GITLAB_MR_IID:?must be the merge request iid}" \
    "${GITLAB_TOKEN:?is required}"
fi
case "$PART" in
  before)
    : "${GITLAB_RUN_ID:?is required}" \
      "${GITLAB_PROJECT_PATH:?must be the target project path}" \
      "${GITLAB_HEAD_SHA:?must be the merge request head sha}" \
      "${GITLAB_EVENT_NAME:?must be merge_request or note}" \
      "${GITLAB_ACTOR:?must be the username that sent the event}" \
      "${SESSION_FACTORY_DIR:?must be the Factory config directory the session droid reads}"
    ;;
  validate) unset GITLAB_TOKEN OVERRIDE_GITLAB_TOKEN ;;
esac
# validate reads the prepared run as the session user.
umask 022
DROID_ACTION_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
# shellcheck source=SCRIPTDIR/../lib/factory-run.sh
. "$DROID_ACTION_DIR/lib/factory-run.sh" || exit 1

PROMPTS_DIR="$RUNNER_TEMP/droid-prompts"
# Written by before and after only.
STATE_DIR="$RUNNER_TEMP/gitlab-review"
STATE_FILE="$STATE_DIR/state"
PREPARED_FILE="$STATE_DIR/prepare-state.json"
SHIM_FILE="$STATE_DIR/resolved-env.sh"
BEFORE_DIR="$STATE_DIR/before"
BEFORE_ERROR_FILE="$STATE_DIR/before-error"
# Written by after once the review is posted, so a retry only closes it.
POSTED_FILE="$STATE_DIR/review_post_results.json"
# Written by after once the review is closed, so a replay changes nothing.
CLOSED_FILE="$STATE_DIR/closed"
# Written by validate, as the session user.
ERROR_FILE="$PROMPTS_DIR/gitlab-review-error"
MR_REF=refs/droid/mr-head
VALIDATOR_TOOLS="Read,Grep,Glob,LS,Execute,Edit,Create,ApplyPatch,Skill"
WORK_DIR=
# The prepared state of a review this part opened and has yet to close.
PENDING_STATE=
# Removed once the pending review is closed: what after closes it from.
RECOVERY_DIR=

export GITLAB_HOSTED=true DROID_ACTION_DIR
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

# The string value of "$1" in the JSON gitlab-prepare.ts wrote to $2.
json_string() {
  sed -n "s/^  \"$1\": \"\\(.*\\)\",\\{0,1\\}\$/\\1/p" "$2" | head -n 1
}

fail() {
  [ -z "$1" ] || echo "$1" >&2
  if [ "$PART" = validate ]; then
    printf '%s\n' "${1:-The validator pass failed.}" >"$ERROR_FILE"
  else
    if [ "$PART" = before ]; then printf '%s\n' "$1" >"$BEFORE_ERROR_FILE"; fi
    if [ -n "$WORK_DIR" ]; then printf '%s\n' "$1" >"$WORK_DIR/error"; fi
  fi
  exit 1
}

# Brings the summary note, commit status and award of the review opened with
# the prepared state $2 to their final state, successful when $1 is true.
finalize() {
  local head="${DROID_REVIEW_HEAD_SHA:-}"
  if [ -z "$head" ]; then head="$(json_string headSha "$2")"; fi
  run_entrypoint gitlab-update-comment-link.ts DROID_STATE_FILE="$2" \
    DROID_SUCCESS="$1" DROID_ERROR_FILE="$WORK_DIR/error" \
    DROID_REVIEW_HEAD_SHA="$head" \
    REVIEW_POST_RESULTS_PATH="$WORK_DIR/review_post_results.json" \
    DROID_PASS1_LOG="$WORK_DIR/no-pass-log" DROID_PASS2_LOG="$WORK_DIR/no-pass-log"
}

finish() {
  local code=$? keep=false
  if [ "$code" -ne 0 ] && [ "$code" -ne "$NOTHING_TO_REVIEW" ] && [ -n "$PENDING_STATE" ]; then
    if ! finalize false "$PENDING_STATE"; then
      echo "warning: could not close the review; run after again to retry." >&2
      keep=true
    elif [ "$PART" = after ]; then
      : >"$CLOSED_FILE"
    fi
  fi
  if [ "$keep" = false ] && [ -n "$RECOVERY_DIR" ]; then rm -rf "$RECOVERY_DIR"; fi
  # before's work directory is what after closes the review from.
  if [ -n "$WORK_DIR" ] && { [ "$keep" = false ] || [ "$PART" != before ]; }; then
    rm -rf "$WORK_DIR"
  fi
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

# Exits after closing the review gitlab-prepare.ts opened, if it got that far,
# from what it left in $BEFORE_DIR: before was stopped, or could not close it.
close_stopped_before() {
  RECOVERY_DIR="$BEFORE_DIR"
  if grep -q '"shouldRunReview": true' "$BEFORE_DIR/prepare-state.json" 2>/dev/null; then
    cp "$BEFORE_DIR/prepare-state.json" "$WORK_DIR/prepare-state.json" || exit 1
    # gitlab-prepare.ts writes it as soon as the review has an award to undo.
    # shellcheck disable=SC1091
    if [ -f "$BEFORE_DIR/resolved-env.sh" ]; then . "$BEFORE_DIR/resolved-env.sh"; fi
    PENDING_STATE="$WORK_DIR/prepare-state.json"
    local reason
    reason="$(head -c 2000 "$BEFORE_ERROR_FILE" 2>/dev/null)"
    fail "${reason:-Droid was stopped while preparing the review; nothing was posted.}"
  fi
  echo "before was stopped before it opened a review; nothing to do."
  exit 0
}

# Fetches the merge request's head from the target project into $MR_REF,
# with the token in an HTTP header that only this git process sees, until it
# is GITLAB_HEAD_SHA: GitLab updates the ref a little after a push.
fetch_mr_head() {
  local wait="${GITLAB_MR_REF_WAIT_SECONDS:-60}" deadline head='' auth remaining
  deadline=$((SECONDS + 10#$wait))
  auth="$(printf 'oauth2:%s' "$GITLAB_TOKEN" | base64 | tr -d '\n')"
  while :; do
    remaining=$((deadline - SECONDS))
    # A stalled connection gets the rest of the wait, and at least one try.
    if GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.extraheader \
      GIT_CONFIG_VALUE_0="Authorization: Basic $auth" GIT_TERMINAL_PROMPT=0 \
      timeout -k 5 "$((remaining > 10 ? remaining : 10))" \
      git fetch -q --no-tags origin "+refs/merge-requests/$GITLAB_MR_IID/head:$MR_REF"; then
      head="$(git rev-parse -q --verify "$MR_REF^{commit}")"
      if [ "$head" = "$GITLAB_HEAD_SHA" ]; then return 0; fi
    fi
    remaining=$((deadline - SECONDS))
    [ "$remaining" -gt 0 ] || break
    sleep "$((remaining < 5 ? remaining : 5))"
  done
  fail "refs/merge-requests/$GITLAB_MR_IID/head did not reach $GITLAB_HEAD_SHA within ${wait}s (it is at ${head:-nothing fetched})."
}

# The session gets the clone: no credential header may stay in its config.
drop_credential_config() {
  local keys key
  # Exit status 1 only means there is no such key.
  keys="$(git config --local --name-only --get-regexp '^http\..*extraheader$')"
  case $? in 0 | 1) ;; *) return 1 ;; esac
  for key in $(printf '%s\n' "$keys" | sort -u); do
    git config --local --unset-all "$key" || return 1
  done
}

before() {
  if [ "$SPLIT_USERS" = true ]; then
    check_owned "$DROID_ACTION_DIR" && check_owned "$RUNNER_TEMP" || exit 1
  fi
  # New directories, so nothing another user left in them is written through.
  mkdir "$STATE_DIR" "$PROMPTS_DIR" && mkdir -m 700 "$BEFORE_DIR" || exit 1
  use_work_dir "$BEFORE_DIR"
  install_bun "$WORK_DIR" && (cd "$DROID_ACTION_DIR" && bun install --frozen-lockfile) || exit 1
  case "$GITLAB_EVENT_NAME" in
    merge_request) ;;
    note)
      [ -n "${DROID_TRIGGER_NOTE_ID:-}" ] || fail "A note event needs DROID_TRIGGER_NOTE_ID."
      ;;
    *) fail "gitlab/run-review.sh does not run $GITLAB_EVENT_NAME events." ;;
  esac
  case "${GITLAB_MR_REF_WAIT_SECONDS:-60}" in
    '' | *[!0-9]*) fail "GITLAB_MR_REF_WAIT_SECONDS must be a whole number of seconds." ;;
  esac
  # The session gets the clone's config, and the token goes in a header.
  if git config --local --get-regexp '^remote\..*url$' 2>/dev/null | grep -qi 'https\{0,1\}://[^/]*@'; then
    fail "The clone's remote URL holds credentials; clone without them."
  fi

  local prepared="$WORK_DIR/prepare-state.json"
  run_entrypoint gitlab-prepare.ts DROID_STATE_FILE="$prepared" \
    DROID_RESOLVED_ENV_FILE="$WORK_DIR/resolved-env.sh"
  local status=$?
  if grep -q '"shouldRunReview": true' "$prepared" 2>/dev/null; then
    PENDING_STATE="$prepared"
  fi
  [ "$status" -eq 0 ] ||
    fail "Preparing the review failed with exit status $status; see the run's log."
  if [ -z "$PENDING_STATE" ]; then
    echo "Nothing to review: $(json_string reason "$prepared")."
    exit "$NOTHING_TO_REVIEW"
  fi
  # shellcheck disable=SC1091
  . "$WORK_DIR/resolved-env.sh" || fail "gitlab-prepare.ts left no resolved settings."
  [ "${DROID_REVIEW_HEAD_SHA:-}" = "$GITLAB_HEAD_SHA" ] ||
    fail "The merge request's head moved from $GITLAB_HEAD_SHA to ${DROID_REVIEW_HEAD_SHA:-an unknown commit} before the review started; a newer run reviews it."

  fetch_mr_head
  git -c advice.detachedHead=false checkout -q --detach "$MR_REF" ||
    fail "Could not check out $GITLAB_HEAD_SHA in the clone."
  drop_credential_config ||
    fail "Could not remove credential headers from the clone's git config."
  copy_review_droids ||
    fail "Could not copy the review droids into $SESSION_FACTORY_DIR/droids."
  if [ "$SPLIT_USERS" = true ]; then
    # Git is done, so the session may have the clone and its files.
    chown -R "$SESSION_USER:" -- "$PROMPTS_DIR" "$(git rev-parse --show-toplevel)" ||
      fail "Could not hand the clone and prompts over to $SESSION_USER."
  fi
  if ! {
    printf 'REVIEW_MODEL=%s\nREASONING_EFFORT=%s\n' \
      "${RESOLVED_MODEL:-}" "${RESOLVED_REASONING_EFFORT:-}" >"$WORK_DIR/state" &&
      cp -- "$prepared" "$PREPARED_FILE" &&
      cp -- "$WORK_DIR/resolved-env.sh" "$SHIM_FILE" &&
      mv -- "$WORK_DIR/state" "$STATE_FILE"
  }; then
    fail "Could not save the prepared run."
  fi
  echo "Ready for the session: prompt $DROID_PROMPT_FILE."
}

validate() {
  # after then finds this run's outcome only.
  rm -f "$ERROR_FILE" "$REVIEW_VALIDATED_PATH"
  use_work_dir "$(mktemp -d)"
  load_prepared
  if [ -n "${SESSION_ERROR_MESSAGE:-}" ]; then
    echo "The review session failed; skipping the validator pass."
    exit 0
  fi
  local name
  for name in FACTORY_API_KEY SESSION_FACTORY_ENV; do
    [ -n "${!name:-}" ] || fail "$name is required for the validator pass."
  done
  install_bun "$WORK_DIR" || fail "Could not install bun."
  # A copy: the validator prompt step records a skip in its state file.
  cp -- "$PREPARED_FILE" "$WORK_DIR/prepare-state.json" ||
    fail "Could not read the prepared run."
  run_entrypoint gitlab-prepare-validator.ts DROID_STATE_FILE="$WORK_DIR/prepare-state.json" ||
    fail "Could not write the validator prompt."
  if grep -q '"validatorSkippedReason"' "$WORK_DIR/prepare-state.json"; then
    fail "The review session did not write valid candidates to $REVIEW_CANDIDATES_PATH."
  fi
  local -a args=(exec -f "$DROID_PROMPT_FILE" --enabled-tools "$VALIDATOR_TOOLS"
    --output-format stream-json --skip-permissions-unsafe)
  if [ -n "${RESOLVED_MODEL:-}" ]; then args+=(--model "$RESOLVED_MODEL"); fi
  if [ -n "${RESOLVED_REASONING_EFFORT:-}" ]; then
    args+=(--reasoning-effort "$RESOLVED_REASONING_EFFORT")
  fi
  if [ -n "${DROID_SESSION_TAG_VALIDATOR:-}" ]; then args+=(--tag "$DROID_SESSION_TAG_VALIDATOR"); fi
  # Only an allowlisted environment reaches the validator, kept out of
  # env(1)'s arguments, which any user can read.
  local factory_env="$SESSION_FACTORY_ENV"
  (
    keep='^(PATH|HOME|FACTORY_API_KEY|FACTORY_API_BASE_URL)$'
    for name in $(compgen -e); do
      [[ "$name" =~ $keep ]] || unset "$name"
    done
    export FACTORY_ENV="$factory_env" FACTORY_DROID_AUTO_UPDATE_ENABLED=false
    exec droid "${args[@]}"
  ) || fail "The validator pass failed with exit status $?."
  [ -s "$REVIEW_VALIDATED_PATH" ] ||
    fail "The validator pass did not write $REVIEW_VALIDATED_PATH."
}

# Takes the run's after lock, held until this process exits: two attempts
# that both passed the closed and posted checks would both post the review.
lock_after() {
  [ -d "$STATE_DIR" ] || return 0
  if [ "$SPLIT_USERS" = true ]; then check_owned "$STATE_DIR" || exit 1; fi
  local wait="${GITLAB_AFTER_LOCK_WAIT_SECONDS:-900}"
  case "$wait" in
    '' | *[!0-9]*) fail "GITLAB_AFTER_LOCK_WAIT_SECONDS must be a whole number of seconds." ;;
  esac
  command -v flock >/dev/null 2>&1 || fail "after needs flock(1)."
  exec 9>>"$STATE_DIR/after.lock" || fail "Could not open $STATE_DIR/after.lock."
  flock -w "$((10#$wait))" 9 ||
    fail "Another after attempt for this run still held its lock after ${wait}s; nothing was posted."
}

after() {
  use_work_dir "$(mktemp -d)"
  # The session could have planted git config that runs commands, in the
  # clone or a parent directory, and after needs neither.
  export GIT_DIR=/dev/null
  cd "$WORK_DIR" || exit 1
  lock_after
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
  export REVIEW_VALIDATED_PATH="$WORK_DIR/review_validated.json" \
    DROID_PROMPT_FILE="$WORK_DIR/droid-prompt.txt"
  [ -z "${SESSION_ERROR_MESSAGE:-}" ] || fail "$SESSION_ERROR_MESSAGE"
  [ -n "${VALIDATE_RESULT:-}" ] || fail "VALIDATE_RESULT is required to post the review."
  if [ "$VALIDATE_RESULT" != succeeded ]; then
    local error
    error="$(read_session_file "$ERROR_FILE" 2000 2>/dev/null)"
    fail "${error:-${VALIDATE_ERROR_MESSAGE:-The validator pass failed.}}"
  fi
  # A copy, read as SESSION_USER: root would follow a link the session
  # planted to one of its own files.
  read_session_file "$PROMPTS_DIR/review_validated.json" "$SESSION_FILE_MAX_BYTES" \
    >"$REVIEW_VALIDATED_PATH" 2>/dev/null || rm -f "$REVIEW_VALIDATED_PATH"
  run_entrypoint gitlab-post-review.ts DROID_STATE_FILE="$PREPARED_FILE" \
    REVIEW_POST_RESULTS_PATH="$WORK_DIR/review_post_results.json" ||
    fail "Posting the review failed; see the run's log."
  PENDING_STATE=
  if [ -f "$WORK_DIR/review_post_results.json" ]; then
    cp -- "$WORK_DIR/review_post_results.json" "$POSTED_FILE.tmp" &&
      mv -- "$POSTED_FILE.tmp" "$POSTED_FILE"
  else
    : >"$POSTED_FILE"
  fi || echo "warning: could not record that the review was posted." >&2
  finalize true "$PREPARED_FILE" || {
    echo "Could not update the review's summary and status." >&2
    exit 1
  }
  : >"$CLOSED_FILE" || exit 1
}

"$PART"
