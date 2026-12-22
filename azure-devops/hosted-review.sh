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
# before and after also need AZURE_DEVOPS_PAT, the bot account's token
# (printable ASCII without surrounding spaces), AZURE_DEVOPS_ORG_URL (https), AZURE_DEVOPS_PROJECT_ID,
# AZURE_DEVOPS_REPOSITORY_ID, AZURE_DEVOPS_PR_ID and AZURE_DEVOPS_HEAD_SHA
# (exactly the id and the full SHA, with nothing around them),
# and take AZURE_DEVOPS_RUN_ID and REVIEW_JOB_URL. before also takes
# REVIEW_STATUS_NAME, DROID_BOT_LOGIN (the bot's identity id, which must be
# the token's), DROID_TRIGGER_COMMENT_ID (set for an `@droid review` run,
# which reviews drafts and runs when AUTOMATIC_REVIEW is false) and the
# review settings (AUTOMATIC_REVIEW, REVIEW_DEPTH...), which only before
# reads; after takes them from before's state. before also needs
# SESSION_FACTORY_DIR.
# validate needs HOME, FACTORY_API_KEY and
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
# (see GIT_LOCATION_VARS in lib/hosted-review.sh). The caller makes the clone over the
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
# Trust boundary: the caller must give root-owned directories the session
# cannot write for root's HOME and PATH. The caller's environment, RUNNER_TEMP
# and other paths are trusted to follow this contract; the checks guard
# against mistakes. The clone's config, work tree and content under review
# are treated as hostile.
#
# Start run-review.sh as an absolute bash given the script's absolute path
# (/bin/bash /path/to/droid-action/azure-devops/run-review.sh before), never
# through its shebang, which looks bash up in PATH, with a PATH of absolute
# directories outside the clone. before and after refuse a PATH or HOME in
# the clone before running any command. run-review.sh runs this script with
# that same bash; nothing else runs it.
set -uo pipefail
unset CDPATH

PART="${1:-}"
case "$PART" in
  before | validate | after) ;;
  *)
    echo "usage: azure-devops/run-review.sh before|validate|after" >&2
    exit 2
    ;;
esac
case "${BASH_SOURCE[0]}" in
  */*) DROID_ACTION_DIR="${BASH_SOURCE[0]%/*}" ;;
  *) DROID_ACTION_DIR=. ;;
esac
DROID_ACTION_DIR="$(cd -P -- "$DROID_ACTION_DIR/.." && pwd -P)" || exit 1
{
  # shellcheck source=SCRIPTDIR/../lib/hosted-review.sh
  [ -f "$DROID_ACTION_DIR/lib/hosted-review.sh" ] &&
    [ -r "$DROID_ACTION_DIR/lib/hosted-review.sh" ] &&
    . "$DROID_ACTION_DIR/lib/hosted-review.sh"
} || {
  echo "Cannot load hosted review library." >&2 || :
  exit 1
}

# Azure PATs are ASCII. The shell's locale-dependent whitespace class and
# JavaScript's trim() must not produce different tokens for the same input.
check_hosted_pat() {
  local LC_ALL=C
  case "$AZURE_DEVOPS_PAT" in
    ' '* | *' ' | *[![:print:]]*)
      hosted_refuse "AZURE_DEVOPS_PAT must be printable ASCII without surrounding whitespace." ;;
  esac
}

check_hosted_environment
if [ "$PART" != validate ]; then
  : "${AZURE_DEVOPS_PAT:?must be the token of the bot account}"
  check_hosted_pat
  check_hosted_paths
fi
if [ "$PART" = before ]; then
  : "${SESSION_FACTORY_DIR:?must be the Factory config directory the session droid reads}"
fi
HOSTED_TOKEN_VARS=(AZURE_DEVOPS_PAT SYSTEM_ACCESSTOKEN AZURE_DEVOPS_EXT_PAT)
if [ "$PART" != validate ]; then
  # shellcheck source=SCRIPTDIR/../lib/factory-run.sh
  . "$DROID_ACTION_DIR/lib/factory-run.sh" || exit 1
fi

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
POSTED_FILE="$STATE_DIR/review_post_results.json"
PUBLICATION_PENDING="$STATE_DIR/publication-pending"
CLOSED_FILE="$STATE_DIR/closed"
export REVIEW_POST_RESULTS_PATH="$POSTED_FILE"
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

# The session gets all of .git, including metadata the active config omits.
# find -exec ... + propagates failed batches as well as traversal errors.
check_handoff_metadata() (
  cd -P -- "$1" || exit 1
  export LC_ALL=C
  # Pass patterns on stdin, never in a process argument. Only a complete
  # pattern write and grep's no-match exit allow the handoff.
  # shellcheck disable=SC2016
  find -P .git -path .git/objects -type d -prune -o -type f -exec "$BASH" -c '
    set -o pipefail
    patterns=("$AZURE_DEVOPS_PAT")
    # At each byte alignment keep only six-bit groups wholly inside the PAT,
    # independent of both the username before it and any bytes after it.
    for prefix in "" x xx; do
      encoded="$(printf "%s%s" "$prefix" "$AZURE_DEVOPS_PAT" | base64 -w 0)" || exit 1
      start=$(( (8 * ${#prefix} + 5) / 6 ))
      end=$(( 8 * (${#prefix} + ${#AZURE_DEVOPS_PAT}) / 6 ))
      (( end > start && ${#encoded} >= end )) || exit 1
      patterns+=("${encoded:start:end-start}")
    done
    printf "%s\n" "${patterns[@]}" | grep -Fl -f - -- "$@"
    [[ ${PIPESTATUS[0]} == 0 && ${PIPESTATUS[1]} == 1 ]]
  ' check-metadata {} + >/dev/null 2>&1
)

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
  ! token_in_git_config AZURE_DEVOPS_PAT ||
    fail "The clone's git config holds the Azure DevOps token, or could not be read; pass the token to before and after in the environment only."
  local clone
  check_hosted_clone
  if [ "$SPLIT_USERS" = true ]; then
    check_handoff_metadata "$clone" ||
      fail "Git metadata holds the Azure DevOps token or could not be read; refusing handoff."
  fi
  # No package scripts: droid-action has none, and none may run with the
  # token in this process's environment.
  install_bun "$WORK_DIR" && (cd -P -- "$DROID_ACTION_DIR" &&
    without_hosted_credentials bun install --frozen-lockfile --ignore-scripts) || exit 1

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
  checkout_head "$clone" "${AZURE_DEVOPS_HEAD_SHA,,}" "$pack" "refs/droid-review/pull/$AZURE_DEVOPS_PR_ID/head" ||
    fail "Could not check out the pull request head."
  rm -f "$pack"
  mv "$WORK_DIR/state" "$STATE_FILE" || fail "Could not save the prepared run."
  echo "Ready for the session: prompt $DROID_PROMPT_FILE."
}

copy_azure_review_artifact() {
  local file="review_$1.json"
  copy_review_artifact "$1" || case $? in
    1) return 1 ;;
    2) exit 1 ;;
    3) fail "Could not measure $file." ;;
    4) fail "$file exceeds the size limit." ;;
    *) exit 1 ;;
  esac
}

validate() {
  reject_validator_credentials "${HOSTED_TOKEN_VARS[@]}"
  # after then finds this run's outcome only, and no results the validator
  # did not write.
  rm -f "$ERROR_FILE" "$REVIEW_VALIDATED_PATH" || fail "Could not remove an earlier validator result."
  if [ ! -f "$STATE_FILE" ]; then
    echo "No prepared run ($STATE_FILE is missing); nothing to do."
    exit 0
  fi
  if [ -n "${SESSION_ERROR_MESSAGE:-}" ] || [ -n "${SESSION_ERROR_CODE:-}" ]; then
    echo "The review session failed; skipping the validator pass."
    exit 0
  fi
  local name
  for name in HOME FACTORY_API_KEY SESSION_FACTORY_ENV; do
    [ -n "${!name:-}" ] || fail "$name is required for the validator pass."
  done
  # shellcheck source=SCRIPTDIR/../lib/factory-run.sh
  . "$DROID_ACTION_DIR/lib/factory-run.sh" || exit 1
  load_state
  WORK_DIR="$(mktemp -d)" || exit 1
  WORK_DIR="$(cd -P -- "$WORK_DIR" && pwd -P)" || exit 1
  [ -e "$REVIEW_CANDIDATES_PATH" ] || fail "The review session did not write review_candidates.json."
  [ -f "$REVIEW_CANDIDATES_PATH" ] || fail "review_candidates.json must be a regular file."
  copy_azure_review_artifact candidates || fail "Could not read review_candidates.json."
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
  if [ -f "$CLOSED_FILE" ]; then
    echo "This run's review is already closed; nothing to do."
    exit 0
  fi
  if [ -f "$POSTED_FILE" ]; then
    # Older launchers also left a result after a failed post.
    [ -d "$PUBLICATION_PENDING" ] || fail "Cannot confirm publication; refusing to post again."
  elif [ -e "$PUBLICATION_PENDING" ]; then
    fail "Publication was interrupted or stopped; refusing to post again."
  elif [ ! -f "$STATE_FILE" ]; then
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
      copy_azure_review_artifact "$name" || continue
    done
    # A failed artifact copy has not started publication and can be retried.
    mkdir "$PUBLICATION_PENDING" && sync -f "$STATE_DIR" || exit 1
    # The poster can write a partial failure report before exiting nonzero.
    # Only promote its result to a receipt after a successful exit.
    REVIEW_POST_RESULTS_PATH="$WORK_DIR/review_post_results.json"
    run_entrypoint azure-devops-post-review.ts \
      REVIEW_VALIDATED_PATH="$WORK_DIR/review_validated.json" \
      REVIEW_CANDIDATES_PATH="$WORK_DIR/review_candidates.json" \
      REVIEW_DIFF_PATH="$STATE_DIR/pr.diff"
    case $? in
      "$NOTHING_TO_REVIEW")
        : >"$CLOSED_FILE" || exit 1
        exit 0 ;;
      0)
        [ -s "$REVIEW_POST_RESULTS_PATH" ] || fail "Missing publication results."
        mv -T -- "$REVIEW_POST_RESULTS_PATH" "$POSTED_FILE" || exit 1
        REVIEW_POST_RESULTS_PATH="$POSTED_FILE" ;;
      1) error="Posting the review failed; see the run log." ;;
      # Invalid output, an unverifiable head or an interrupted post.
      *) exit 1 ;;
    esac
  fi
  printf '%s\n' "$error" >"$WORK_DIR/error"
  local success=true
  if [ -n "$error" ]; then
    success=false
  else
    sync -f "$STATE_DIR" || exit 1
  fi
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
  : >"$CLOSED_FILE" || exit 1
}

"$PART"
