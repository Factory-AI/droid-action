# Droid PR autoapprove

> Preview. The inputs, outputs and behavior of this sub-action can change
> without notice, and Factory only answers it for repositories and workflows
> it has been set up to trust.

> **Off in GitHub Actions until the judge runs as a separate user.** In
> GitHub Actions this sub-action, and the full action's `automatic_approve`,
> assess, approve and dismiss nothing: they log a warning titled "Autoapprove
> is off in GitHub Actions", no judge runs and no token is minted. The judge
> runs pull request code, and in a job it runs as the same OS user as the
> credentials that report its verdict to Factory, so code in a pull request
> could change the verdict reported for it (see [Security](#security)). No
> input turns it back on. Autoapprove that Factory runs itself, outside
> GitHub Actions, is not affected. The rest of this page describes how an
> assessment runs when it is on.

This sub-action asks Factory whether a pull request should be assessed for
auto-approval, runs the judge Factory serves against the pull request's exact
head commit, and hands the answer back to Factory. Factory decides the outcome
and publishes it on the pull request. The action itself holds no judging rules:
the judge's instructions, tools and settings arrive from Factory at run time
and are never printed to the job log.

## Security

**Never use autoapprove with `pull_request_target`.** The action refuses to
assess on that event. The judge can install
dependencies, build and run tests with the Factory API key and a read-only
GitHub token. Only enable it for authors you trust with those credentials.
Factory must enable the repository and trust the workflow on the server.
Adding the action to a workflow does not grant approval rights.

- **Only the autoapprove job should have `id-token: write`.** OIDC proves
  which workflow file ran, not which code ran in the job. Any step in that
  job can request a token and call begin and settle directly. Run no repository
  or PR code in the job outside the judge and its cited checks. Do not run a
  local action, install project dependencies, build, or run the `review` or
  `security` sub-action before autoapprove. Even an earlier step can change
  the downloaded action before it starts. Use [separate jobs](#after-a-review).
- **Use a fresh, throwaway runner for every autoapprove job.** Do not reuse
  a self-hosted runner, its home, workspace or tool caches across runs. Avoid
  passwordless `sudo`. Do not run credentialed steps after this action in the
  same job: PR code can affect later steps and post-job hooks through runner
  files even without `GITHUB_ENV` or `GITHUB_PATH` in its environment.
- The action refuses to judge cross-repository (fork) or deleted heads.
  A maintainer's `@droid autoapprove` or `@droid review` comment runs in
  the base repository's context, not the fork's. Running fork code there
  would expose the base repository's credentials. Known forks are skipped
  before begin. Before fetching code, the action verifies the assigned head
  and repository with GitHub, including for comments and dispatches. If it
  cannot verify them, it reports a failed assessment without running the judge.
- **The judge and checks are not sandboxed.** They run as the job's OS user.
  A process that outlives them could read other processes' credentials or
  change the plan or result before settlement. A fresh home and restricted
  environment do not prevent this. Until the judge runs as a separate user,
  autoapprove in GitHub Actions is off.

## How a run goes

1. **Begin.** The action tells Factory which pull request and run this is.
   Factory answers `skip`, `hold` or `judge`. For `skip` and `hold` the
   action stops there and succeeds.
2. **Judge.** For `judge`, the action installs the Droid CLI, mints a
   read-only GitHub token, and fetches the exact base and head commits into
   a fresh blobless Git repository. Git downloads file contents as needed.
   The judge runs in a temporary workspace that holds the diff, the
   changed-file list, a detached checkout of the head and the default branch's
   `.factory/pr-risk/guidelines.md` when the repository has one. The
   changed-file list and its counts are computed from the same two commits
   as the diff; it names at most 3,000 files and counts the rest.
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
(`capabilities: ["incremental"]`). Factory may then answer `judge` with an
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
  clean workspace laid out like the judge's: a fresh checkout of the head at
  `evidence/head`, and the scripts the judge saved under `evidence/checks/`,
  where each mention of the judge's workspace names the clean one. Each
  check gets a separate copy of the repository saved before the judge ran.
  Neither Git configuration nor installed dependencies carry over from one
  check to the next. A check gets `PATH`, `LANG` when set, its own `HOME` and `TMPDIR`,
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

concurrency:
  group: pr-autoapprove-${{ github.event.pull_request.number || inputs.pr_number }}
  cancel-in-progress: true

jobs:
  autoapprove:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: Factory-AI/droid-action/autoapprove@main
        with:
          factory_api_key: ${{ secrets.FACTORY_API_KEY }}
          pr_number: ${{ inputs.pr_number }}
```

No `actions/checkout` step is needed. The action fetches the repository
named in the plan, not the job's checkout.

### After a review

If your PR workflow already has a `review` job, add this job alongside it.
Pass the job result, not files or caches from the review. Give the review
job its own GitHub token for review rather than `id-token: write`.

```yaml
jobs:
  # Keep your existing review job here.
  autoapprove:
    needs: review
    if: ${{ !cancelled() }}
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: Factory-AI/droid-action/autoapprove@main
        with:
          factory_api_key: ${{ secrets.FACTORY_API_KEY }}
          review_outcome: ${{ needs.review.result }}
```

`review_base_sha` and `review_has_rules` are deprecated. Factory no longer
reads them, and ignores them when they are passed.

### Manual requests by PR comment

The standalone action does not parse commands. Filter for a new comment on
a pull request and pass its issue number explicitly. For `issue_comment`,
before contacting Factory the action uses the workflow token to verify the
original actor is a human with write or admin access, even on reruns.
It does not honor review exceptions for bots or non-writers. `manual: true`
requests an assessment even for a draft, not an automatic approval.

```yaml
name: Request PR autoapprove
on:
  issue_comment:
    types: [created]

jobs:
  autoapprove:
    if: ${{ github.event.issue.pull_request && github.event.comment.body == '@droid autoapprove' }}
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: Factory-AI/droid-action/autoapprove@main
        with:
          factory_api_key: ${{ secrets.FACTORY_API_KEY }}
          pr_number: ${{ github.event.issue.number }}
          manual: true
```

## Autoapprove settings

The action has no inputs for autoapprove settings. Whether Factory assesses a pull
request, and whether it may approve it, is decided by Factory from the rules
under the `rules` key of `.factory/review.yaml`, which it reads itself.
A pull request therefore cannot change the settings that judge it by editing
the workflow.

## Bundled with the review

The full action accepts `automatic_approve: true` for bundled workflows,
and, like this sub-action, assesses nothing in GitHub Actions for now: an
`@droid autoapprove` comment gets a reply saying autoapprove in GitHub
Actions is off. **Bundled review and autoapprove share a job and OS user.**
Freezing scripts does not prevent a review process from outliving the review
or using the job's OIDC credentials. Use the [separate job](#after-a-review)
to keep review code out of the autoapprove job.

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
request of a `workflow_run` event, or from `pr_number`. A `workflow_run` event
that lists more than one pull request needs `pr_number`; without it, nothing is
assessed.

## Inputs

| Input                | Required | Default                       | Description                                                                             |
| -------------------- | -------- | ----------------------------- | --------------------------------------------------------------------------------------- |
| `factory_api_key`    | yes      |                               | Factory API key. Used for the begin and settle requests and by the judge session.       |
| `pr_number`          | no       | the event's pull request      | Pull request to assess.                                                                 |
| `review_outcome`     | no       |                               | Conclusion of the preceding review job: `success`, `failure`, `cancelled` or `skipped`. |
| `review_base_sha`    | no       |                               | Deprecated; Factory no longer reads it.                                                 |
| `review_has_rules`   | no       |                               | Deprecated; Factory no longer reads it.                                                 |
| `api_base_url`       | no       | `https://app.factory.ai`      | Factory API host that answers the begin and settle requests.                            |
| `judge_api_base_url` | no       | the Droid CLI's default       | Factory API host for the judge session only.                                            |
| `dry_run`            | no       | `false`                       | Tells Factory this is a dry run. A dry run needs `id-token: write` too.                 |
| `manual`             | no       | `true` on `workflow_dispatch` | Marks the run as an explicit request to assess.                                         |

## Outputs

| Output     | Description                                                                                                                                                                                                                                   |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `action`   | What Factory asked this run to do: `skip`, `hold` or `judge`.                                                                                                                                                                                 |
| `outcome`  | Set after a judge run: `approve`, `doNotApprove`, `unavailable`, `shadow` when the repository's rules keep approval off, `stale_head`, `skipped`, `unknown`, or `failed` when Factory could not be asked or the result could not be reported. |
| `head_sha` | The head commit Factory named for a `hold` or a `judge` run.                                                                                                                                                                                  |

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
- `contents: read`. For `issue_comment`, the workflow token must be able
  to read the actor's repository permission.
- The Factory Droid GitHub App installed on the repository.
- A throwaway Linux or macOS runner with `bash` and `git`. `gh` and `ripgrep` are used
  by the judge when present; on Linux the action installs whichever is
  missing.

## What the judge can reach

The judge session runs commands from the pull request (installs, builds,
tests), so the action limits what it is given:

- Assess starts with an explicit environment rather than inheriting job secrets.
  Every judge attempt gets a new `HOME` and `XDG_CONFIG_HOME` under the evidence
  workspace, not the job user's Droid hooks, MCP settings or instructions.
  The session receives the Factory API key and a GitHub token for `gh`.
- That GitHub token is minted for this run with read access to contents,
  pull requests, issues, checks and statuses, and is revoked when the run
  ends. The judge also uses it for Git history. The action does not pass
  the workflow token or a caller-supplied GitHub token to the session.
- The OIDC request credentials are removed from the step before the session
  starts.
- The judge's repository does not share Git configuration or objects with
  the job's checkout. The action no longer removes checkout credentials.
  Do not leave credentials or keys on disk: the job user can still read them.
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
`judge_timeout`, `judge_exec_failed`,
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
instead of its live head; both commits must be fetchable from the origin.
`--prior <file>` makes the run an enforced re-check of an earlier verdict:
the file is JSON with `headSha`, `baseSha`, `brief`, `details` and either
a boolean `verdict` or a risk `level`. It can also include `outcome`,
`concerns` and `reason`.
