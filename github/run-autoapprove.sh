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
# AUTOAPPROVE_JUDGE_API_BASE_URL (or deprecated RISK_JUDGE_API_BASE_URL)
# points the judge session at another Factory API host. It fetches the commits
# it judges into an empty repository of its own, without file contents git
# does not read, so no checkout is needed, and exits 0 whenever it wrote a
# result.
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
    -a -r "$DROID_ACTION_DIR/src/entrypoints/autoapprove-assess.ts" || {
    echo "$SESSION_USER cannot reach $JUDGE_DIR, the plan or droid-action." >&2
    exit 1
  }
}

judge() {
  : "${GH_TOKEN:?is required}" "${FACTORY_API_KEY:?is required}"
  # An allow-list, as in autoapprove/action.yml: the judge session is handed
  # only what autoapprove-assess.ts picks from it. Dropped here, ahead of git,
  # which GIT_DIR and its like would point elsewhere, and not through env(1),
  # whose command line would show both credentials to every user in /proc.
  local name repo
  while read -r _ _ name; do unset -f "$name"; done < <(declare -Fx)
  for name in $(compgen -e); do
    case "$name" in
      PATH | HOME | GH_TOKEN | FACTORY_API_KEY | AUTOAPPROVE_JUDGE_API_BASE_URL | RISK_JUDGE_API_BASE_URL) ;;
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
  # A partial clone: commits and trees are fetched, and a file's content only
  # when git reads it, so a large repository's whole history is not downloaded
  # before the judge starts. Git asks the helper for a credential when it
  # fetches such content later, and the helper answers from the GH_TOKEN of
  # whoever runs git, the judge session included.
  # shellcheck disable=SC2016
  git -C "$GITHUB_WORKSPACE" config remote.origin.promisor true &&
    git -C "$GITHUB_WORKSPACE" config remote.origin.partialclonefilter blob:none &&
    git -C "$GITHUB_WORKSPACE" config credential.helper \
      '!f() { test "$1" = get && test -n "$GH_TOKEN" && printf "username=x-access-token\npassword=%s\n" "$GH_TOKEN"; }; f' || exit 1
  cd "$JUDGE_DIR" || exit 1
  exec "${BUN_RUN[@]}" "$DROID_ACTION_DIR/src/entrypoints/autoapprove-assess.ts"
}

"$PART"
