# Droid PR autoapprove

> Preview. The inputs, outputs and behavior of this sub-action can change
> without notice, and Factory only answers it for repositories and workflows
> it has been set up to trust.

This sub-action asks Factory whether a pull request should be assessed for
auto-approval, runs the judge Factory serves against the pull request's exact
head commit, and hands the answer back to Factory. Factory decides the outcome
and publishes it on the pull request. The action itself holds no judging rules:
the judge's instructions, tools and settings arrive from Factory at run time
and are never printed to the job log.

## Security

**Never use autoapprove with `pull_request_target`.** The judge can install
dependencies, build and run tests with the Factory API key and a read-only
GitHub token. Only enable it for authors you trust with those credentials.

- The action refuses to judge cross-repository (fork) or deleted heads.
  A maintainer's `@droid autoapprove` or `@droid review` comment runs in
  the base repository's context, not the fork's. Running fork code there
  would expose the base repository's credentials. Known forks are skipped
  before begin. Before fetching code, the action verifies the assigned head
  and repository with GitHub, including for comments and dispatches. If it
  cannot verify them, it reports a failed assessment without running the judge.
- Use a dedicated ephemeral Linux runner with root or passwordless `sudo`
  for the trusted steps only, and run the job on the runner itself, not in a
  container. The judge and each cited check run as a new unprivileged user
  that has no `sudo`. That user can write only its own workspace and a
  `/tmp` of its own. Everything else on the runner is read-only to it,
  including directories that any user may normally write, such as
  `/usr/local/bin` on GitHub-hosted images, so it cannot leave a file for a
  later step to run. The runner kills that user's processes and verifies
  that none is left before using its output. Missing isolation fails the
  assessment (`isolation_unavailable`), as it does in a container job, where
  the runner may not change mounts.
- In the full action, a review that runs before the assessment in the same
  job runs its sessions the same way: as a new unprivileged user that reads
  the checkout, the action and the system, and writes only its own home and a
  copy of the review's prompt directory. Such a session cannot read the job's
  identity token out of another process, change the files later steps run, or
  leave a process behind for them. A runner that cannot do this fails the
  review instead of running the session as the job's user. A review that
  runs in two passes fails too, because its first session is given the token
  the review is posted with, which could approve the pull request: a code
  review on a Droid CLI older than 1.36.0, and every security-only review
  (`@droid security`, or `automatic_security_review` without
  `automatic_review`). The `review` and `security` sub-actions do not isolate
  their sessions, so do not run them before `autoapprove` in the same job.
- This does not restrict network access, prevent resource exhaustion, or
  protect credentials deliberately given to a session. A session also reads
  what any user of the runner may read: files readable by all outside the
  job's home directory, the runner's temporary directory and `/tmp`, and the
  names and command lines of other processes, though not their environment
  or memory.

## How a run goes

1. **Begin.** The action tells Factory which pull request and run this is.
   Factory answers `skip`, `hold` or `judge`. For `skip` and `hold` the
   action stops there and succeeds.
2. **Judge.** For `judge`, the action installs the Droid CLI, mints a
   read-only GitHub token, fetches the exact base and head commits into a
   private repository, and runs one `droid exec` session over a temporary
   workspace that holds the diff, the changed-file list, the head checked out
   at a detached HEAD, and the default branch's
   `.factory/pr-risk/guidelines.md` when the repository has one. The
   changed-file list and its counts are computed from the same two commits
   as the diff; it names at most 3,000 files and counts the rest. The
   repository is fetched from GitHub on every run, whatever the job checked
   out, as a blobless clone: the whole history's commits and directories,
   and the files of the head. Git fetches an older version of a file with
   the read-only token when a command first reads it, which makes
   `git blame` slow on a large repository.
3. **Settle.** The action reports the judged head and the judge's answer to
   Factory. The answer includes `brief`, `details`, any declared `scores`
   and a boolean `verdict` unless the judge sets `"verdictField": "omitted"`.
   With that setting and `"scores": {}`, the answer is `level`, `brief`
   and `details`. The level must be `minimal`, `low`, `medium`, `high`
   or `critical`. With declared scores, Factory derives the level instead.
   A run that produced no answer is reported too, with a short reason, so
   the head is marked unavailable instead of keeping a stale result.

### Re-checking an earlier verdict

Every begin request says the action can re-check an earlier verdict
(`capabilities: ["incremental", "isolated"]`). Factory may then answer `judge` with an
`incremental` block naming the prior head, its base and the prior verdict.
Next to the full evidence, the workspace then holds the pull request's own
diff as it stood at the prior head, the head-tree changes since the prior
head on every path whose own change moved (paths the base alone changed are
left out), and a focus list of those paths with their changed symbols,
importers in the head tree, related tests, and whether the prior verdict
named them. When that evidence cannot be built, the head is judged afresh and
the result says so (`mode: "full"`, `incrementalFallback`).

The prior verdict may be an approval or a decline (`prior.outcome`). After a
decline, Factory also sends the concerns it rested on (`prior.concerns`, each
with an id such as `c1`). A re-check answers with the usual verdict plus the
`checks` it ran (command, exit code, and the changed paths each covers) and,
after a decline, `resolvedConcerns` (a concern id and the code at this head
that resolves it). A full judgment, including one that fell back from an
incremental plan, answers without either key. Factory approves a re-check
only when a passing check
covers a path that changed since the prior head and, after a decline, every
concern is resolved.

- `mode: "enforce"`: the judge re-checks the prior verdict, and its answer is
  the result. Unless the answer explicitly declines (`verdict: false`),
  the action runs each check it cited
  again before settling, and Factory takes the exit codes from that run
  (`checkRuns`), never from the verdict. Each check runs from the root of a
  clean workspace laid out like the judge's: a fresh copy of the head at
  `evidence/head`, and the scripts the judge saved under `evidence/checks/`,
  where each mention of the judge's workspace names the clean one. Each
  check starts from the same pristine repository and saved files; no
  installed dependencies or other edits carry over. A check holds no token,
  so in a private repository it can read the head but not a file version
  the judge's run did not fetch. A check gets a fixed
  `PATH`, `LANG` when set, its own `HOME` and `TMPDIR`,
  `GIT_NO_REPLACE_OBJECTS=1` and `CI=true`, none of the job's credentials, and at most 5 minutes (10 for all
  of them). Its output is discarded. A command that names a file in the temp
  or home directory (a script the judge did not save), or a path built from
  a variable such as `$HOME/x`, is not run (`rejected`). The run stops at the first check that passes and covers a
  path that changed since the prior head.
- `mode: "shadow"`: the head is judged afresh as without the block, and the
  re-check runs at the same time in a second workspace. Its answer is sent
  as a separate `shadow` result, which Factory records but never publishes.
  A shadow failure never changes the main result, and a shadow answer too
  large to send is dropped before the main one is.

## Usage

```yaml
name: PR autoapprove
on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  workflow_dispatch:
    inputs:
      pr_number:
        description: Pull request to assess
        required: true

permissions:
  contents: read
  id-token: write

concurrency:
  group: pr-autoapprove-${{ github.event.pull_request.number || inputs.pr_number }}
  cancel-in-progress: true

jobs:
  autoapprove:
    runs-on: ubuntu-latest
    steps:
      - uses: Factory-AI/droid-action/autoapprove@main
        with:
          factory_api_key: ${{ secrets.FACTORY_API_KEY }}
          pr_number: ${{ inputs.pr_number }}
```

When the action runs after a review step in the same job, pass that step's
conclusion so Factory can tell whether the pull request is ready to assess:

```yaml
- uses: Factory-AI/droid-action/autoapprove@main
  if: ${{ !cancelled() }}
  with:
    factory_api_key: ${{ secrets.FACTORY_API_KEY }}
    review_outcome: ${{ steps.review.outcome }}
```

`review_base_sha` and `review_has_rules` are deprecated. Factory no longer
reads them, and ignores them when they are passed.

## Autoapprove settings

The action has no inputs for autoapprove settings. Whether Factory assesses a pull
request, and whether it may approve it, is decided by Factory from the rules
under the `rules` key of `.factory/review.yaml`, which it reads itself.
A pull request therefore cannot change the settings that judge it by editing
the workflow.

## Bundled with the review

The full action runs the same steps after its review when
`automatic_approve` is `true`, so one step does both:

```yaml
- uses: Factory-AI/droid-action@main
  with:
    factory_api_key: ${{ secrets.FACTORY_API_KEY }}
    automatic_review: true
    automatic_approve: true
```

Its `run` input chooses, per event, which capabilities run (`auto`, `all`, or a comma-separated list of `review`, `autoapprove`); naming `autoapprove` explicitly enables autoapprove without requiring `automatic_approve: true`. An `@droid autoapprove` comment, or a dispatch with `autoapprove_pr_number`, runs a manual assessment. The root README's "Autoapprove and run modes" section has the table.

The assessment starts once the review's steps have ended and its GitHub App
token is revoked. The review's model session has run with the pull request
checked out by then, so every autoapprove script runs from a copy bundled before
the review started, with the Bun that bundled it, after checking that
neither changed; nothing is run from the action's checkout or found on
`PATH`. If prepare fails, the action can still ask Factory to withdraw an
older approval, but accepts only `hold` or `skip`, never `judge`.
Factory is told how the review ended: `success`, `failure`, or `skipped` when the step
reviewed nothing, as on a `workflow_dispatch` that only asks for an
assessment, a run with the review turned off, or a draft. A cancelled run assesses nothing and is reported to Factory as
cancelled. On a comment left on a pull
request, that pull request is the one assessed.

The inputs are this sub-action's with an `autoapprove_` prefix: `autoapprove_pr_number`,
`autoapprove_api_base_url`, `autoapprove_judge_api_base_url`, `autoapprove_dry_run`,
`autoapprove_manual`. They apply
whatever `automatic_approve` says: turning automatic runs off still
leaves manual ones, which use them too. `factory_api_key` is shared with the
review unless `autoapprove_factory_api_key` is set, which only the autoapprove steps use
(for an `autoapprove_api_base_url` that does not accept the review's key). There is
no `review_outcome`, `review_base_sha` or `review_has_rules`. The outputs
are `run_capabilities`, `autoapprove_action`, `autoapprove_outcome`, `autoapprove_head_sha`,
and `run_output_path`. Everything else on this page
applies unchanged.

The pull request is taken from the `pull_request` event, from the pull
request of a `workflow_run` event, or from `pr_number`.

## Inputs

| Input                | Required | Default                       | Description                                                                                             |
| -------------------- | -------- | ----------------------------- | ------------------------------------------------------------------------------------------------------- |
| `factory_api_key`    | yes      |                               | Factory API key. Used for the begin and settle requests and by the judge session.                       |
| `pr_number`          | no       | the event's pull request      | Pull request to assess.                                                                                 |
| `review_outcome`     | no       |                               | Conclusion of the review step that ran before this one: `success`, `failure`, `cancelled` or `skipped`. |
| `review_base_sha`    | no       |                               | Deprecated; Factory no longer reads it.                                                                 |
| `review_has_rules`   | no       |                               | Deprecated; Factory no longer reads it.                                                                 |
| `api_base_url`       | no       | `https://app.factory.ai`      | Factory API host that answers the begin and settle requests.                                            |
| `judge_api_base_url` | no       | the Droid CLI's default       | Factory API host for the judge session only.                                                            |
| `dry_run`            | no       | `false`                       | Tells Factory this is a dry run. A dry run needs `id-token: write` too.                                 |
| `manual`             | no       | `true` on `workflow_dispatch` | Marks the run as an explicit request to assess.                                                         |

## Outputs

| Output     | Description                                                                                                                                                                           |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `action`   | What Factory asked this run to do: `skip`, `hold` or `judge`.                                                                                                                         |
| `outcome`  | Set after a judge run: `approve`, `doNotApprove`, `unavailable`, `stale_head`, `skipped`, `unknown`, or `failed` when Factory could not be asked or the result could not be reported. |
| `head_sha` | The head commit Factory named for a `hold` or a `judge` run.                                                                                                                          |

An autoapprove run never fails the job. When the outcome is `unavailable`, or
`failed` because Factory could not be asked or the result could not be
reported, the step passes with a warning; read `outcome` to act on it. The
one exception is a frozen script that is missing or was changed, which
fails the step. `stale_head` means the pull request moved on while it was being
judged; nothing is published and the run for the newer head owns the result.
`skipped` means Factory took the report and published nothing; the step
passes and the job log gives Factory's reason.
`unknown` means Factory answered with a status added after this version of
the action; the step passes with a warning, and an action Factory asks for
that this version does not know is likewise a `skip` with a warning.

## Requirements

- `id-token: write`. The job's OIDC token proves to Factory which workflow is
  asking, and is exchanged for the read-only GitHub token the judge uses.
- `contents: read` and the Factory Droid GitHub App installed on the repository.
- A Linux runner, kernel 5.12 or later, with `bash`, Git, Python 3,
  `useradd`/`userdel` and `setpriv`. Root, or passwordless `sudo`, must be
  able to mount, which it cannot in a container job. The action tries to
  install missing `gh` and `ripgrep` on apt-based runners.

## What the judge can reach

The judge session runs commands from the pull request (installs, builds,
tests), so the action limits what it is given:

- Assess starts with an explicit environment rather than inheriting job secrets.
  Every judge attempt gets a new `HOME` and `XDG_CONFIG_HOME` under the evidence
  workspace, not the job user's Droid hooks, MCP settings or instructions.
  The session receives the Factory API key and a GitHub token for `gh`.
- That GitHub token is minted for this run with read access to contents,
  pull requests, issues, checks and statuses, and is revoked when the run
  ends. Neither the workflow token nor any token input reaches the session,
  and a `GITHUB_TOKEN` or `GH_TOKEN` set in the job's environment is not
  read.
- The OIDC request credentials are removed from the step before the session
  starts.
- The job's home directory, the runner's temporary directory
  (`RUNNER_TEMP`) and `/tmp` are empty to the session. The plan and the
  result are kept there, and on GitHub-hosted runners so are the job
  checkout and the action's sources. A self-hosted runner that keeps those
  two elsewhere leaves them to file permissions: the session reads the files
  readable by all users. Where the checkout lies below a directory that
  other users cannot enter, the session sees that directory as empty apart
  from the checkout. The session sees the rest of the runner as
  installed, and read-only: the system, and tools an earlier step installed
  outside those directories, such as a tool cache under `/opt`. It is given
  Bun and Droid, and writes only its own workspace and temporary storage.
  It cannot create user namespaces, so a tool that sandboxes itself with
  one, such as a browser, must run without that sandbox. The checkout's Git
  config is never changed.

- The two steps that run after the judge (revoking the token and reporting
  to Factory) do not run from the action's checkout or look anything up on
  `PATH`. Each runs a copy of its script bundled before the judge started,
  after checking that neither the copy nor the Bun binary changed.

## Dry runs

`dry_run: true` is passed to Factory with every request. A dry run needs
`id-token: write` like any other run: the judge only runs with the read-only
token minted for it, never with the job's workflow token.

## When no verdict is produced

The assess step always leaves a result, and the settle step always reports
it. A cancelled run is reported as a failure with the reason `cancelled`,
whatever the judge left, so it never approves; Factory publishes nothing for
it once the pull request has moved to a newer commit or a newer run holds
the head. A failed result carries one short reason,
for example `github_token_missing`, `evidence_git_failed`,
`isolation_unavailable`, `judge_timeout`, `judge_exec_failed`,
`invalid_pr_risk_verdict`, `runner_died` or `unexpected`. The job log names
the reason; it never contains the judge's instructions or its answer.

## Running a judge offline

`src/entrypoints/autoapprove-assess.ts` can run a judge file against a pull request
without calling Factory's autoapprove endpoints, which is how a judge is tried out
before it is served:

```bash
export GH_TOKEN=...        # can read the pull request
export FACTORY_API_KEY=... # for the judge session

bun run src/entrypoints/autoapprove-assess.ts \
  --judge ./judge.json \
  --repo owner/name \
  --pr 123 \
  --repo-dir ../name \
  --out ./out
```

`--repo-dir` is a clone of the repository whose `origin` is GitHub; its git
configuration, credentials included, is left as it is. The judge
file is JSON with `skill` (the judge's instructions; the pull request
snapshot replaces `{{PR_SNAPSHOT_JSON}}` in it, or is appended when the
placeholder is absent), `enabledTools`, `settings` (written as the session's
settings file), `scores` (each score's name with its `[min, max]` range), and
optionally `group`, `timeoutSeconds`, and `verdictField` (`"omitted"` for a
judge that answers without a verdict). The result is written to
`<out>/autoapprove-result.json`, and the command exits non-zero when no verdict
was produced. `--droid-binary` selects a Droid CLI other than the one on
`PATH`; a relative path is taken from the directory the command is run in.
`FACTORY_API_BASE_URL` points the judge session at another host.

`--head <sha> --base <sha>` judge an earlier revision of the pull request
instead of its live head; both commits must already be in the clone.
`--prior <file>` makes the run an enforced re-check of an earlier verdict:
the file is JSON with `headSha`, `baseSha`, `brief`, `details` and either
a boolean `verdict` or a risk `level`. It can also include `outcome`,
`concerns` and `reason`.
