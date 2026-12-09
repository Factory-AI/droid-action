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
# judge needs GITHUB_REPOSITORY (owner/repo), GH_TOKEN (a token that reads the
# repository, its pull requests, issues, checks and statuses, and nothing
# else: the judge session is given it) and FACTORY_API_KEY, and runs the droid
# on its PATH. RISK_JUDGE_API_BASE_URL points the judge session at another
# Factory API host. It fetches the commits it judges into an empty repository
# of its own, so no checkout is needed, and exits 0 whenever it wrote a result.
set -uo pipefail

PART="${1:-}"
case "$PART" in
  prepare | judge) ;;
  *)
    echo "usage: $0 prepare|judge" >&2
    exit 2
    ;;
esac
: "${RUNNER_TEMP:?must be a directory only this run uses}"
DROID_ACTION_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
# shellcheck source=SCRIPTDIR/../lib/factory-run.sh
. "$DROID_ACTION_DIR/lib/factory-run.sh" || exit 1

PLAN_DIR="$RUNNER_TEMP/pr-risk"
JUDGE_DIR="$RUNNER_TEMP/pr-risk-judge"

prepare() {
  [ -f "$PLAN_DIR/plan.json" ] || {
    echo "No plan at $PLAN_DIR/plan.json." >&2
    exit 1
  }
  if [ "$SPLIT_USERS" = true ]; then
    check_owned "$DROID_ACTION_DIR" && check_owned "$RUNNER_TEMP" || exit 1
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
}

judge() {
  : "${GITHUB_REPOSITORY:?must be owner/repo}" "${GH_TOKEN:?is required}" \
    "${FACTORY_API_KEY:?is required}"
  install_bun "$JUDGE_DIR" || exit 1
  # Empty: risk-assess.ts fetches the exact base and head with GH_TOKEN, which
  # therefore never enters the repository's configuration.
  git init -q "$JUDGE_DIR/checkout" &&
    git -C "$JUDGE_DIR/checkout" remote add origin \
      "https://github.com/$GITHUB_REPOSITORY.git" || exit 1
  cd "$JUDGE_DIR" || exit 1
  # An allow-list, as in risk/action.yml: the judge session is handed only
  # what risk-assess.ts picks from it.
  exec env -i PATH="$PATH" HOME="$HOME" TMPDIR="$JUDGE_DIR" \
    GH_TOKEN="$GH_TOKEN" FACTORY_API_KEY="$FACTORY_API_KEY" \
    RISK_JUDGE_API_BASE_URL="${RISK_JUDGE_API_BASE_URL:-}" \
    GITHUB_WORKSPACE="$JUDGE_DIR/checkout" \
    RISK_PLAN_PATH="$PLAN_DIR/plan.json" RISK_RESULT_PATH="$JUDGE_DIR/result.json" \
    "${BUN_RUN[@]}" "$DROID_ACTION_DIR/src/entrypoints/risk-assess.ts"
}

"$PART"
