#!/usr/bin/env bash
# The PR risk judge outside GitHub Actions: risk/action.yml's assess step for
# a caller that asks Factory itself whether to judge, and reports the result.
#
#   github/run-risk.sh prepare   # once the caller has written the plan
#   github/run-risk.sh judge     # writes the result
#
# Both need RUNNER_TEMP (an absolute path only this run uses), the same in
# each. The caller writes the plan Factory answered a judge request with to
# $RUNNER_TEMP/pr-risk/plan.json before prepare. judge leaves
# $RUNNER_TEMP/pr-risk-judge/result.json, also when no verdict was produced;
# a judge that was killed, or could not start, leaves none.
#
# prepare installs droid-action's dependencies. To keep the judge, which runs
# pull request code, away from the plan's directory and from droid-action, run
# prepare as root with SESSION_USER set to the user judge runs as, and
# droid-action and RUNNER_TEMP in directories only root can change: the plan
# then stays root's, readable by SESSION_USER's group, and SESSION_USER owns
# only $RUNNER_TEMP/pr-risk-judge.
#
# judge needs GH_TOKEN (a token that reads the plan's repository, its pull
# requests, issues, checks and statuses, and nothing else: the judge session
# is given it) and FACTORY_API_KEY, and runs the droid on its PATH.
# RISK_JUDGE_API_BASE_URL points the judge session at another Factory API
# host. It fetches the commits it judges into an empty repository of its own,
# without file contents git does not read, so no checkout is needed, and exits
# 0 whenever it wrote a result.
#
# A caller whose own session is the judge runs no judge part. It sets, in
# prepare, RISK_PROMPT_PATH ($RUNNER_TEMP/pr-risk/prompt.txt), RISK_WORKSPACE
# ($RUNNER_TEMP/pr-risk-judge/checkout), GH_TOKEN as above, and
# SESSION_FACTORY_DIR, the Factory config directory of the session's droid.
# prepare then also fetches the commits into RISK_WORKSPACE, builds the
# judge's evidence, merges the served judge's settings into
# SESSION_FACTORY_DIR, and writes the session's instructions to
# RISK_PROMPT_PATH, which stays root's like the plan. GH_TOKEN is used for
# the fetch only: the session is not given it, so git in RISK_WORKSPACE can
# read the head's files and not fetch what prepare did not. The session,
# started in RISK_WORKSPACE as SESSION_USER, follows the instructions and
# ends by running
#
#   github/run-risk.sh finish    # checks the answer and writes the result
#
# as they tell it to. When prepare fails after the plan was read, it leaves a
# failed result and exits non-zero.
set -uo pipefail

PART="${1:-}"
case "$PART" in
  prepare | judge | finish | prepare-session) ;;
  *)
    echo "usage: $0 prepare|judge|finish" >&2
    exit 2
    ;;
esac
: "${RUNNER_TEMP:?must be a directory only this run uses}"
DROID_ACTION_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
# shellcheck source=SCRIPTDIR/../lib/factory-run.sh
. "$DROID_ACTION_DIR/lib/factory-run.sh" || exit 1

PLAN_DIR="$RUNNER_TEMP/pr-risk"
JUDGE_DIR="$RUNNER_TEMP/pr-risk-judge"
# What a judging session's result holds besides its answer: root's, like the
# plan, so the answer cannot change it.
FRAME_PATH="$PLAN_DIR/session-frame.json"

prepare() {
  [ -f "$PLAN_DIR/plan.json" ] || {
    echo "No plan at $PLAN_DIR/plan.json." >&2
    exit 1
  }
  if [ "$SPLIT_USERS" = true ]; then
    # The plan too, with every directory above it: a plan SESSION_USER could
    # replace would be the judge's to choose.
    check_owned "$DROID_ACTION_DIR" && check_owned "$PLAN_DIR/plan.json" || exit 1
    # The plan holds the judge Factory served: SESSION_USER reads it, and
    # nobody else on the machine does.
    chgrp -R -- "$(id -gn "$SESSION_USER")" "$PLAN_DIR" &&
      chmod 750 "$PLAN_DIR" && chmod 640 "$PLAN_DIR/plan.json" || exit 1
  fi
  mkdir -m 700 "$JUDGE_DIR" || exit 1
  install_bun "$JUDGE_DIR" && (cd "$DROID_ACTION_DIR" && bun install --frozen-lockfile) || exit 1
  rm -f "$JUDGE_DIR/bun.zip"
  if [ "$SPLIT_USERS" = true ]; then
    chown "$SESSION_USER:" "$JUDGE_DIR" || exit 1
  fi
  as_session_user test -w "$JUDGE_DIR" -a -r "$PLAN_DIR/plan.json" \
    -a -r "$DROID_ACTION_DIR/src/entrypoints/risk-assess.ts" || {
    echo "$SESSION_USER cannot reach $JUDGE_DIR, the plan or droid-action." >&2
    exit 1
  }
  if [ -n "${RISK_PROMPT_PATH:-}" ]; then
    prepare_session || exit 1
  fi
}

# The rest of prepare for a caller whose own session judges.
prepare_session() {
  : "${GH_TOKEN:?is required}" \
    "${SESSION_FACTORY_DIR:?must be the Factory config directory the session droid reads}"
  if [ "$RISK_PROMPT_PATH" != "$PLAN_DIR/prompt.txt" ] ||
    [ "${RISK_WORKSPACE:-}" != "$JUDGE_DIR/checkout" ]; then
    echo "RISK_PROMPT_PATH must be $PLAN_DIR/prompt.txt and RISK_WORKSPACE $JUDGE_DIR/checkout." >&2
    return 1
  fi
  local -a session_env=(PATH="$PATH" RUNNER_TEMP="$RUNNER_TEMP"
    SESSION_FACTORY_DIR="$SESSION_FACTORY_DIR")
  if [ "$SPLIT_USERS" = true ]; then
    session_env+=(HOME="$(getent passwd "$SESSION_USER" | cut -d: -f6)")
  fi
  # Git and the evidence are SESSION_USER's work, as in judge. The token goes
  # in on standard input: a command line can be read by any user in /proc.
  as_session_user env "${session_env[@]}" \
    bash "$DROID_ACTION_DIR/github/run-risk.sh" prepare-session <<<"$GH_TOKEN" || return 1
  # Read as SESSION_USER and written as root: root would follow a link, and
  # the session must not be able to change its instructions afterwards.
  local name
  for name in session-prompt.txt:"$RISK_PROMPT_PATH" session-frame.json:"$FRAME_PATH"; do
    if ! (umask 077 && read_session_file "$JUDGE_DIR/${name%%:*}" "$SESSION_FILE_MAX_BYTES" >"${name#*:}") ||
      [ ! -s "${name#*:}" ]; then
      echo "Could not keep ${name%%:*} for the session." >&2
      return 1
    fi
    if [ "$SPLIT_USERS" = true ]; then
      chgrp -- "$(id -gn "$SESSION_USER")" "${name#*:}" && chmod 640 "${name#*:}" || return 1
    fi
  done
  as_session_user rm -f "$JUDGE_DIR/session-prompt.txt" "$JUDGE_DIR/session-frame.json"
}

# Drops every exported variable and function but the variables named. An
# allow-list, as in risk/action.yml. Ahead of git, which GIT_DIR and its like
# would point elsewhere, and not through env(1), whose command line would
# show a credential to every user in /proc.
keep_environment() {
  local name keep=" $* "
  while read -r _ _ name; do unset -f "$name"; done < <(declare -Fx)
  for name in $(compgen -e); do
    case "$keep" in
      *" $name "*) ;;
      *) unset "$name" ;;
    esac
  done
}

# An empty repository at GITHUB_WORKSPACE for the plan's commits to be
# fetched into with GH_TOKEN, which therefore never enters its configuration.
init_workspace() {
  local repo
  # The plan names the repository it is for: fetching any other would judge
  # one repository's commits as this one's.
  # shellcheck disable=SC2016
  repo="$(bun --config=/dev/null --env-file=/dev/null -e \
    'const { repo } = JSON.parse(require("fs").readFileSync(process.env.RISK_PLAN_PATH, "utf8")); process.stdout.write(typeof repo === "string" ? repo : "")')"
  [[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || {
    echo "The plan at $RISK_PLAN_PATH names no repository." >&2
    return 1
  }
  git init -q "$GITHUB_WORKSPACE" &&
    git -C "$GITHUB_WORKSPACE" remote add origin "https://github.com/$repo.git" || return 1
  # A partial clone: commits and trees are fetched, and a file's content only
  # when git reads it, so a large repository's whole history is not downloaded
  # before the judge starts. Git asks the helper for a credential when it
  # fetches such content later, and the helper answers from the GH_TOKEN of
  # whoever runs git, the judge session included.
  # shellcheck disable=SC2016
  git -C "$GITHUB_WORKSPACE" config remote.origin.promisor true &&
    git -C "$GITHUB_WORKSPACE" config remote.origin.partialclonefilter blob:none &&
    git -C "$GITHUB_WORKSPACE" config credential.helper \
      '!f() { test "$1" = get && test -n "$GH_TOKEN" && printf "username=x-access-token\npassword=%s\n" "$GH_TOKEN"; }; f'
}

judge() {
  : "${GH_TOKEN:?is required}" "${FACTORY_API_KEY:?is required}"
  # The judge session is handed only what risk-assess.ts picks from these.
  keep_environment PATH HOME GH_TOKEN FACTORY_API_KEY RISK_JUDGE_API_BASE_URL
  install_bun "$JUDGE_DIR" || exit 1
  export TMPDIR="$JUDGE_DIR" GITHUB_WORKSPACE="$JUDGE_DIR/checkout" \
    RISK_PLAN_PATH="$PLAN_DIR/plan.json" RISK_RESULT_PATH="$JUDGE_DIR/result.json"
  init_workspace || exit 1
  cd "$JUDGE_DIR" || exit 1
  exec "${BUN_RUN[@]}" "$DROID_ACTION_DIR/src/entrypoints/risk-assess.ts"
}

# What prepare runs as SESSION_USER for a caller whose own session judges.
prepare_session_as_user() {
  local token runner_temp="$RUNNER_TEMP"
  IFS= read -r token
  export GH_TOKEN="$token"
  : "${GH_TOKEN:?is required}"
  keep_environment PATH HOME GH_TOKEN SESSION_FACTORY_DIR
  install_bun "$JUDGE_DIR" || exit 1
  export TMPDIR="$JUDGE_DIR" GITHUB_WORKSPACE="$JUDGE_DIR/checkout" \
    RISK_PLAN_PATH="$PLAN_DIR/plan.json" RISK_RESULT_PATH="$JUDGE_DIR/result.json" \
    RISK_SESSION_DIR="$JUDGE_DIR" RISK_VERDICT_PATH="$JUDGE_DIR/verdict.json" \
    RISK_FINISH_COMMAND="RUNNER_TEMP=$runner_temp bash $DROID_ACTION_DIR/github/run-risk.sh finish"
  init_workspace || exit 1
  cd "$JUDGE_DIR" || exit 1
  exec "${BUN_RUN[@]}" "$DROID_ACTION_DIR/src/entrypoints/risk-session.ts" prepare
}

finish() {
  keep_environment PATH HOME
  install_bun "$JUDGE_DIR" || exit 1
  export RISK_FRAME_PATH="$FRAME_PATH" RISK_VERDICT_PATH="$JUDGE_DIR/verdict.json" \
    RISK_ATTEMPTS_PATH="$JUDGE_DIR/attempts.json" RISK_RESULT_PATH="$JUDGE_DIR/result.json"
  cd "$JUDGE_DIR" || exit 1
  exec "${BUN_RUN[@]}" "$DROID_ACTION_DIR/src/entrypoints/risk-session.ts" finish
}

case "$PART" in
  prepare-session) prepare_session_as_user ;;
  *) "$PART" ;;
esac
