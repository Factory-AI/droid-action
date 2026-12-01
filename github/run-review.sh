#!/usr/bin/env bash
# Droid on a GitHub event outside GitHub Actions: action.yml with its model
# step replaced by a session the caller runs.
#
#   github/run-review.sh before     # before the session
#   github/run-review.sh validate   # after the session, also when it failed
#   github/run-review.sh after      # after validate, also when it failed
#
# before runs prepare.ts on the event. The session's prompt is
# $RUNNER_TEMP/droid-prompts/droid-prompt.txt. For a review and for
# `@droid security --full`, the REVIEW_MODEL= and REASONING_EFFORT= lines of
# $RUNNER_TEMP/github-review/state hold the model prepare chose. validate runs
# a review's validator pass, and after posts the review and closes the Droid
# Review check. For `@droid fix`, a question in a Droid finding's thread,
# `@droid fill` and `@droid security --full`, the session writes its result
# where the prompt says, and after publishes it.
#
# Every part needs GITHUB_REPOSITORY (owner/repo), GITHUB_RUN_ID and
# RUNNER_TEMP (an absolute path only this run uses), the same in each, and
# GITHUB_TOKEN: in before, with checks and pull requests write and contents
# read; in after, also contents write, to publish a command's result; in
# validate, read-only, as its droid exec can read this environment. before
# also needs GITHUB_EVENT_NAME, GITHUB_EVENT_PATH and GITHUB_ACTOR as GitHub
# Actions sets them, and takes action.yml's inputs as the environment variables
# its prepare step sets (AUTOMATIC_REVIEW, REVIEW_DEPTH...). validate needs
# FACTORY_API_KEY and runs the droid on its PATH. after posts a review only
# with VALIDATE_RESULT=succeeded, which says validate exited 0.
#
# before exits 78 when prepare skipped or finished the event: skip the session
# then; validate and after do nothing. Any other non-zero exit is a failure,
# which the check reports once before has opened it. Run after even when
# before failed or was stopped: it closes a check before left open.
#
# The write token stays in before and after. To keep the session away from it
# and from what after runs, set SESSION_USER to the user the session and
# validate run as, and run before and after as root (Linux only), with
# droid-action and RUNNER_TEMP in directories only root can change (sticky
# ones aside) that SESSION_USER can read. before hands the clone and the
# session's files over to SESSION_USER after its git work. As SESSION_USER, it
# copies the review droids into ~/.factory/droids for a review, and installs
# the security-engineer plugin for a full security scan. after runs no git in
# the clone and reads what the session wrote as SESSION_USER. Root runs only
# droid-action, bun from its HOME (installed from bun's release after checking
# its SHA-256 when missing), and the git, gh, curl and unzip on its PATH.
set -uo pipefail

PART="${1:-}"
case "$PART" in
  before | validate | after) ;;
  *)
    echo "usage: $0 before|validate|after" >&2
    exit 2
    ;;
esac
: "${GITHUB_REPOSITORY:?must be owner/repo}" "${GITHUB_TOKEN:?is required}" \
  "${GITHUB_RUN_ID:?is required}" \
  "${RUNNER_TEMP:?must be a directory only this run uses}"
if [ "$PART" = before ]; then
  : "${GITHUB_EVENT_NAME:?must be the name of the GitHub event}" \
    "${GITHUB_EVENT_PATH:?must be a file holding the event payload}" \
    "${GITHUB_ACTOR:?must be the login that sent the event}"
fi
SESSION_USER="${SESSION_USER:-$(id -un)}"
SPLIT_USERS=false
if [ "$SESSION_USER" != "$(id -un)" ]; then SPLIT_USERS=true; fi

DROID_ACTION_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
# install_bun pins the SHA-256 of this version's builds.
BUN_VERSION=1.2.11
PROMPTS_DIR="$RUNNER_TEMP/droid-prompts"
# Written by before and after only.
STATE_DIR="$RUNNER_TEMP/github-review"
STATE_FILE="$STATE_DIR/state"
EVENT_FILE="$STATE_DIR/event.json"
BEFORE_DIR="$STATE_DIR/before"
ERROR_FILE="$PROMPTS_DIR/github-review-error"
SESSION_FILE_MAX_BYTES=$((16 * 1024 * 1024))
WORK_DIR=
REVIEW_OPEN=false
NOTHING_TO_REVIEW=78

export REPO_OWNER="${GITHUB_REPOSITORY%%/*}" REPO_NAME="${GITHUB_REPOSITORY#*/}"
export REVIEW_CANDIDATES_PATH="$PROMPTS_DIR/review_candidates.json"
export REVIEW_VALIDATED_PATH="$PROMPTS_DIR/review_validated.json"
export REVIEW_PRIOR_FINDINGS_PATH="$PROMPTS_DIR/review_prior_findings.json"
export REVIEW_LIFECYCLE_PATH="$STATE_DIR/review_lifecycle.json"
# The previous reviewed head's diff to this head, which prepare computes with
# git for posting: after runs no git.
export REVIEW_PRIOR_DIFF_PATH="$STATE_DIR/review_prior_diff.json"
export PATH="$HOME/.bun/bin:$PATH"

# What validate and after need from prepare.ts, as ENV_NAME=output_name. The
# other outputs stay in $WORK_DIR, which is deleted on exit: some hold the token.
STATE="DROID_EXEC_RUN_TYPE=droid_exec_run_type DROID_COMMENT_ID=droid_comment_id
PR_NUMBER=pr_number REVIEW_HEAD_SHA=review_head_sha REVIEW_BASE_SHA=review_base_sha
REVIEW_COMMENT_ID=review_comment_id REVIEW_CHECK_ID=review_check_id
REVIEW_STARTED_AT=review_started_at
REVIEW_INCREMENTAL_BASE_SHA=review_incremental_base_sha
REVIEW_REACTION_ID=review_reaction_id REVIEW_REACTION_TARGET=review_reaction_target
REVIEW_REACTION_KIND=review_reaction_kind REVIEW_AUTOMATIC=review_automatic
REVIEW_SECURITY_ONLY=review_security_only REVIEW_CONFIG_JSON=review_config_json
REVIEW_MODEL=review_model REASONING_EFFORT=review_reasoning_effort
COMMAND_MODE=command_mode COMMAND_OUTPUT_PATH=command_output_path
COMMAND_EXPECTED_HEAD=command_expected_head COMMAND_FIX_MODE=command_fix_mode
COMMAND_PR_NUMBER=command_pr_number COMMAND_ACTOR=command_actor
COMMAND_ROOT_COMMENT_ID=command_root_comment_id"

value() {
  awk -v key="$2" '
    delim == "" {
      i = index($0, "<<")
      if (i) { name = substr($0, 1, i - 1); delim = substr($0, i + 2); n = 0; text = "" }
      next
    }
    $0 == delim { if (name == key) found = text; delim = ""; next }
    { text = (n++ ? text "\n" : "") $0 }
    END { printf "%s", found }
  ' "$1"
}

save_state() {
  local pair
  for pair in $STATE; do
    printf '%s=%s\n' "${pair%%=*}" "$(value "$1/prepare" "${pair#*=}")"
  done >"$2"
  # The effective depth (input or base config); the validator's model follows it.
  printf 'REVIEW_DEPTH=%s\n' "$(value "$1/env" REVIEW_DEPTH)" >>"$2"
  printf 'GITHUB_EVENT_NAME=%s\n' "${GITHUB_EVENT_NAME:-}" >>"$2"
}

load_state() {
  local pair name
  for pair in $STATE REVIEW_DEPTH= GITHUB_EVENT_NAME=; do
    name="${pair%%=*}"
    export "$name=$(sed -n "s/^$name=//p" "$1" | tail -n 1)"
  done
}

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

load_prepared() {
  local stopped=false
  if [ "$PART" = after ] && [ ! -f "$STATE_FILE" ] && [ -d "$BEFORE_DIR" ]; then
    stopped=true
  elif [ ! -f "$STATE_FILE" ]; then
    echo "No prepared run ($STATE_FILE is missing); nothing to do."
    exit 0
  fi
  if [ "$SPLIT_USERS" = true ]; then
    check_owned "$DROID_ACTION_DIR" && check_owned "$STATE_DIR" || exit 1
  fi
  if [ "$stopped" = true ]; then close_stopped_before; fi
  load_state "$STATE_FILE"
  if [ "$PART" = after ] && [ -n "$REVIEW_HEAD_SHA" ]; then REVIEW_OPEN=true; fi
}

# Exits after closing the check prepare.ts opened, if it got that far, from
# the outputs it left in $BEFORE_DIR, and deleting them: they hold the token.
close_stopped_before() {
  if [ -f "$BEFORE_DIR/prepare" ]; then
    save_state "$BEFORE_DIR" "$WORK_DIR/state"
    load_state "$WORK_DIR/state"
  fi
  rm -rf "$BEFORE_DIR"
  if [ -z "${REVIEW_HEAD_SHA:-}" ]; then
    echo "before was stopped before it opened a check; nothing to do."
    exit 0
  fi
  REVIEW_OPEN=true
  fail PREPARE_ERROR "Droid was stopped while preparing the review of $REVIEW_HEAD_SHA; nothing was posted."
}

use_work_dir() {
  [ -d "$1" ] || exit 1
  WORK_DIR="$1"
  export GITHUB_EVENT_PATH="$EVENT_FILE" GITHUB_ENV="$WORK_DIR/env"
  : >"$GITHUB_ENV"
}

# Runs an entrypoint the way action.yml does, from the current directory but
# with bun reading neither bunfig.toml nor .env from it, with its temporary
# files and outputs in $WORK_DIR. Leading arguments go to env(1), where any
# user can read them in /proc: pass the write token in the environment.
# @actions/core prints ::add-mask:: commands holding the token for the
# Actions runner; nothing reads them here, so they are dropped.
run_entrypoint() {
  local step="$1" file="$2"
  shift 2
  : >"$WORK_DIR/$step"
  env "$@" TMPDIR="$WORK_DIR" GITHUB_OUTPUT="$WORK_DIR/$step" \
    bun --config=/dev/null --env-file=/dev/null run "$DROID_ACTION_DIR/$file" |
    awk '!/^::add-mask::/ { print; fflush() }'
}

fail() {
  [ -z "$2" ] || echo "$2" >&2
  if [ "$PART" = validate ]; then
    printf '%s\n' "${2:-The validator pass failed.}" >"$ERROR_FILE"
  else
    export "$1=$2"
  fi
  exit 1
}

finish() {
  local code=$?
  if [ "$code" -ne 0 ] && [ "$code" -ne "$NOTHING_TO_REVIEW" ] && [ "$REVIEW_OPEN" = true ]; then
    run_entrypoint finalize src/entrypoints/github-review-lifecycle.ts \
      REVIEW_PHASE=finalize DROID_SUCCESS=false ||
      echo "warning: could not close the Droid Review check" >&2
  fi
  rm -rf "$WORK_DIR"
  exit "$code"
}
trap finish EXIT

# Installs bun from its GitHub release without running any script from the
# network, and only a build whose SHA-256 matches the one pinned here.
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
  curl --retry 5 --retry-delay 2 -fsSL -o "$WORK_DIR/bun.zip" \
    "https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION/bun-$build.zip" &&
    echo "$sum  $WORK_DIR/bun.zip" | sha256sum -c --quiet - &&
    mkdir -p "$HOME/.bun/bin" && unzip -joq "$WORK_DIR/bun.zip" "bun-$build/bun" -d "$HOME/.bun/bin"
}

before() {
  if [ "$SPLIT_USERS" = true ]; then
    check_owned "$DROID_ACTION_DIR" && check_owned "$RUNNER_TEMP" || exit 1
  fi
  # New directories, so nothing another user left in them is written through.
  mkdir "$STATE_DIR" "$PROMPTS_DIR" && mkdir -m 700 "$BEFORE_DIR" &&
    cp -- "$GITHUB_EVENT_PATH" "$EVENT_FILE" || exit 1
  use_work_dir "$BEFORE_DIR"
  install_bun && (cd "$DROID_ACTION_DIR" && bun install --frozen-lockfile) || exit 1
  # `git clone --depth 1` fetches only the default branch, and gh pr checkout
  # cannot track a PR branch outside the fetch refspec.
  git config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*' || exit 1

  OVERRIDE_GITHUB_TOKEN="$GITHUB_TOKEN" run_entrypoint prepare src/entrypoints/prepare.ts \
    REVIEW_CONFIG_JSON= FACTORY_AUTOMATION=true
  local status=$?
  save_state "$WORK_DIR" "$WORK_DIR/state"
  load_state "$WORK_DIR/state"
  if [ -n "$REVIEW_HEAD_SHA" ]; then REVIEW_OPEN=true; fi
  if [ "$status" -ne 0 ]; then
    local error
    error="$(value "$WORK_DIR/prepare" prepare_error)"
    fail PREPARE_ERROR "${error:-Preparing the run failed with exit status $status.}"
  fi
  if [ "$(value "$WORK_DIR/prepare" contains_trigger)" != true ] ||
    [ "$(value "$WORK_DIR/prepare" steward_skipped)" = true ]; then
    echo "Nothing more to run for this $GITHUB_EVENT_NAME event."
    exit "$NOTHING_TO_REVIEW"
  fi

  local command_dir=
  if [ -n "$COMMAND_MODE" ]; then
    command_dir="$(dirname -- "$COMMAND_OUTPUT_PATH")"
  elif [ "$(value "$WORK_DIR/prepare" run_code_review)" = true ]; then
    run_entrypoint lifecycle src/entrypoints/github-review-lifecycle.ts REVIEW_PHASE=candidates
    # The security-reviewer subagent the candidates prompt can ask for, copied
    # into the HOME sh sees as the session user.
    # shellcheck disable=SC2016
    as_session_user sh -c 'mkdir -p "$HOME/.factory/droids" && cp -r "$1/." "$HOME/.factory/droids/"' \
      sh "$DROID_ACTION_DIR/.factory/droids" ||
      fail PREPARE_ERROR "Could not copy the review droids into $SESSION_USER's ~/.factory/droids."
    cp "$PROMPTS_DIR/pr.diff" "$STATE_DIR/" ||
      fail PREPARE_ERROR "Could not keep a copy of the PR diff for posting."
  else
    fail PREPARE_ERROR "github/run-review.sh does not run $DROID_EXEC_RUN_TYPE runs."
  fi
  if [ "$(value "$WORK_DIR/prepare" install_security_skills)" = true ]; then
    # Root's PATH leaves out /usr/local/bin, where computers keep droid.
    as_session_user env PATH="$PATH:/usr/local/bin" sh -c 'droid plugin marketplace add https://github.com/Factory-AI/factory-plugins 2>/dev/null
      droid plugin install security-engineer@factory-plugins --scope user' >/dev/null ||
      echo "warning: could not install the security-engineer plugin" >&2
  fi
  if [ "$SPLIT_USERS" = true ]; then
    # Git is done, so the session may have the clone and its files.
    chown -R "$SESSION_USER:" -- "$PROMPTS_DIR" "$(git rev-parse --show-toplevel)" \
      ${command_dir:+"$command_dir"} ||
      fail PREPARE_ERROR "Could not hand the clone and prompts over to $SESSION_USER."
  fi
  mv "$WORK_DIR/state" "$STATE_FILE" || fail PREPARE_ERROR "Could not save the prepared run."
  echo "Ready for the session: prompt $PROMPTS_DIR/droid-prompt.txt."
}

validate() {
  # after then finds this run's outcome only: no earlier error, and no
  # results the validator did not write.
  rm -f "$ERROR_FILE" "$REVIEW_VALIDATED_PATH"
  use_work_dir "$(mktemp -d)"
  load_prepared
  if [ -n "$COMMAND_MODE" ]; then
    echo "@droid $COMMAND_MODE has no validator pass; nothing to do."
    exit 0
  fi
  [ -n "${FACTORY_API_KEY:-}" ] ||
    fail DROID_VALIDATOR_ERROR_MESSAGE "FACTORY_API_KEY is required for the validator pass."
  install_bun || fail DROID_VALIDATOR_ERROR_MESSAGE "Could not install bun."

  # As in action.yml, the validator gets no effort for the "default" label.
  local effort="$REASONING_EFFORT"
  if [ "$effort" = default ]; then effort=; fi
  run_entrypoint validator-prompt src/entrypoints/prepare-validator.ts REASONING_EFFORT="$effort" ||
    fail DROID_VALIDATOR_ERROR_MESSAGE "$(value "$WORK_DIR/validator-prompt" prepare_error)"
  if [ "$(value "$WORK_DIR/validator-prompt" validator_should_run)" = false ]; then
    fail DROID_VALIDATOR_ERROR_MESSAGE "The review session did not write valid candidates to $REVIEW_CANDIDATES_PATH."
  fi
  # An allowlisted environment, as in action.yml's validator step, so no
  # GitHub credential reaches the validator.
  local -a validator_env=(-i PATH="$PATH" HOME="$HOME" RUNNER_TEMP="$RUNNER_TEMP"
    FACTORY_API_KEY="$FACTORY_API_KEY" DROID_EXEC_RUN_TYPE="$DROID_EXEC_RUN_TYPE"
    FACTORY_DROID_AUTO_UPDATE_ENABLED=false
    INPUT_MAX_TURNS=40 INPUT_PROMPT_FILE="$PROMPTS_DIR/droid-prompt.txt"
    INPUT_DROID_ARGS="$(value "$WORK_DIR/validator-prompt" droid_args)"
    INPUT_MCP_TOOLS="$(value "$WORK_DIR/validator-prompt" mcp_tools)")
  if [ -n "${FACTORY_API_BASE_URL:-}" ]; then
    validator_env+=(FACTORY_API_BASE_URL="$FACTORY_API_BASE_URL")
  fi
  run_entrypoint validator base-action/src/index.ts "${validator_env[@]}" ||
    fail DROID_VALIDATOR_ERROR_MESSAGE "$(value "$WORK_DIR/validator" error_message)"
}

after() {
  use_work_dir "$(mktemp -d)"
  # The session could have planted git config that runs commands, in the
  # clone or a parent directory, and after needs neither.
  export GIT_DIR=/dev/null
  cd "$WORK_DIR" || exit 1
  load_prepared
  # Copies of what the session and validate wrote, read as SESSION_USER: root
  # would follow a link they planted to one of its own files.
  if [ -n "$COMMAND_MODE" ]; then
    # Without a result, the publisher replies that the session did not
    # finish. It refuses a result over 4 MiB, as a cut copy always is.
    local success=true
    read_session_file "$COMMAND_OUTPUT_PATH" "$SESSION_FILE_MAX_BYTES" >"$WORK_DIR/command_output" 2>/dev/null ||
      { rm -f "$WORK_DIR/command_output"; success=false; }
    # A full scan's commits, beside the result, where the publisher looks.
    read_session_file "$PROMPTS_DIR/security_report.bundle" "$SESSION_FILE_MAX_BYTES" \
      >"$WORK_DIR/security_report.bundle" 2>/dev/null
    run_entrypoint post src/entrypoints/github-post-command.ts \
      COMMAND_OUTPUT_PATH="$WORK_DIR/command_output" DROID_SUCCESS="$success"
    return
  fi
  local name
  for name in review_candidates.json review_validated.json; do
    read_session_file "$PROMPTS_DIR/$name" "$SESSION_FILE_MAX_BYTES" >"$WORK_DIR/$name" 2>/dev/null ||
      rm -f "$WORK_DIR/$name"
  done
  export REVIEW_CANDIDATES_PATH="$WORK_DIR/review_candidates.json" \
    REVIEW_VALIDATED_PATH="$WORK_DIR/review_validated.json" \
    REVIEW_DIFF_PATH="$STATE_DIR/pr.diff" \
    REVIEW_POST_RESULTS_PATH="$STATE_DIR/review_post_results.json"
  [ -n "${VALIDATE_RESULT:-}" ] ||
    fail DROID_VALIDATOR_ERROR_MESSAGE "VALIDATE_RESULT is required to post the review."
  if [ "$VALIDATE_RESULT" != succeeded ]; then
    local error
    error="$(read_session_file "$ERROR_FILE" 2000 2>/dev/null)"
    fail DROID_VALIDATOR_ERROR_MESSAGE "${error:-The validator pass failed.}"
  fi
  run_entrypoint lifecycle src/entrypoints/github-review-lifecycle.ts REVIEW_PHASE=validated
  run_entrypoint lifecycle src/entrypoints/github-review-lifecycle.ts REVIEW_PHASE=posted
  run_entrypoint post src/entrypoints/github-post-review.ts ||
    fail DROID_POST_ERROR_MESSAGE "$(value "$WORK_DIR/post" error_message)"
}

"$PART"
