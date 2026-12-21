#!/usr/bin/env bash
# The PR autoapprove judge outside GitHub Actions: autoapprove/action.yml's
# assess step for a caller that asks Factory itself whether to judge, and
# reports the result.
#
#   github/run-autoapprove.sh prepare   # once the caller has written the plan
#   github/run-autoapprove.sh judge     # writes the result
#
# Both need RUNNER_TEMP (an absolute path only this run uses), the same in
# each. The caller writes the plan Factory answered a judge request with to
# $RUNNER_TEMP/pr-risk/plan.json before prepare. judge leaves
# $RUNNER_TEMP/pr-risk-judge/result.json, also when no verdict was produced;
# a judge that was killed, or could not start, leaves none.
#
# Run both parts as the trusted runner (root or passwordless sudo).
# SESSION_USER is ignored: assess creates a fresh account for each command.
#
# judge needs GH_TOKEN (a token that reads the plan's repository, its pull
# requests, issues, checks and statuses, and nothing else: the judge session
# is given it) and FACTORY_API_KEY, and runs the droid on its PATH.
# AUTOAPPROVE_JUDGE_API_BASE_URL
# points the judge session at another Factory API host. It fetches the commits
# it judges into an empty repository of its own, so no checkout is needed, and
# exits 0 whenever it wrote a result.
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
  check_owned "$DROID_ACTION_DIR" && check_owned "$PLAN_DIR/plan.json" || exit 1
  chmod 700 "$PLAN_DIR" && chmod 600 "$PLAN_DIR/plan.json" || exit 1
  mkdir -m 700 "$JUDGE_DIR" || exit 1
  install_bun "$JUDGE_DIR" && (cd "$DROID_ACTION_DIR" && bun install --frozen-lockfile) || exit 1
  rm -f "$JUDGE_DIR/bun.zip"
}

judge() {
  check_owned "$DROID_ACTION_DIR" && check_owned "$PLAN_DIR/plan.json" && check_owned "$JUDGE_DIR" || exit 1
  : "${GH_TOKEN:?is required}" "${FACTORY_API_KEY:?is required}"
  # An allow-list, as in autoapprove/action.yml: the judge session is handed
  # only what autoapprove-assess.ts picks from it. Dropped here, ahead of git,
  # which GIT_DIR and its like would point elsewhere, and not through env(1),
  # whose command line would show both credentials to every user in /proc.
  local name repo
  while read -r _ _ name; do unset -f "$name"; done < <(declare -Fx)
  for name in $(compgen -e); do
    case "$name" in
      PATH | HOME | GH_TOKEN | FACTORY_API_KEY | AUTOAPPROVE_JUDGE_API_BASE_URL) ;;
      *) unset "$name" ;;
    esac
  done
  install_bun "$JUDGE_DIR" || exit 1
  export TMPDIR="$JUDGE_DIR" GITHUB_WORKSPACE="$JUDGE_DIR/checkout" \
    AUTOAPPROVE_PLAN_PATH="$PLAN_DIR/plan.json" AUTOAPPROVE_RESULT_PATH="$JUDGE_DIR/result.json"
  # The plan names the repository it is for: fetching any other would judge
  # one repository's commits as this one's.
  # shellcheck disable=SC2016
  repo="$(bun --config=/dev/null --env-file=/dev/null -e \
    'const { repo } = JSON.parse(require("fs").readFileSync(process.env.AUTOAPPROVE_PLAN_PATH, "utf8")); process.stdout.write(typeof repo === "string" ? repo : "")')"
  [[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || {
    echo "The plan at $AUTOAPPROVE_PLAN_PATH names no repository." >&2
    exit 1
  }
  # Empty: autoapprove-assess.ts fetches the exact base and head with GH_TOKEN,
  # which therefore never enters the repository's configuration.
  git init -q "$GITHUB_WORKSPACE" &&
    git -C "$GITHUB_WORKSPACE" remote add origin "https://github.com/$repo.git" || exit 1
  cd "$JUDGE_DIR" || exit 1
  exec "${BUN_RUN[@]}" "$DROID_ACTION_DIR/src/entrypoints/autoapprove-assess.ts"
}

"$PART"
