import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  redactDeep,
  secretValuesFromEnv,
} from "../../utils/redact-credentials";
import {
  createAutoapproveEvidenceWorkspace,
  REMOVE_WORKSPACE_OPTIONS,
  removeAutoapproveEvidenceWorkspace,
} from "./evidence/workspace";
import {
  buildJudgeEnvironment,
  runAutoapproveJudge,
  type RunAutoapproveJudgeOptions,
} from "./judge";
import { rerunCitedChecks } from "./checks";
import { describeFailure } from "./plan";
import type { AutoapproveVerdict } from "./verdict";
import {
  AutoapproveError,
  failureReason,
  type AutoapproveEvidenceWorkspace,
  type AutoapproveIncremental,
  type AutoapproveJudgeAttempt,
  type AutoapprovePlan,
  type AutoapproveSettleResult,
} from "./types";

export type AssessPullRequestOptions = {
  plan: AutoapprovePlan;
  /** The local clone for offline origin discovery. */
  repoDir?: string;
  /** Read-only token for the fetch and the judge's `gh`. */
  githubToken: string | undefined;
  githubServerUrl?: string;
  /** Overrides the API host of the judge session only. */
  judgeApiBaseUrl?: string;
  droidBinary?: string;
  env?: NodeJS.ProcessEnv;
  executeDroid?: RunAutoapproveJudgeOptions["executeDroid"];
};

/** What one assessment leaves to settle. */
export type AutoapproveAssessment = {
  result: AutoapproveSettleResult;
  shadow?: AutoapproveSettleResult;
};

/**
 * Judges the planned head and returns what to settle. Never throws: a run
 * that produced no verdict is itself a result, settled as `failed` under a
 * short reason so the head is not left looking unassessed.
 *
 * A plan whose incremental re-check is in shadow mode is judged afresh as
 * usual, and the re-check runs alongside in its own workspace. Its result is
 * returned as `shadow`; a failure there never touches the primary result.
 */
export async function assessPullRequest(
  options: AssessPullRequestOptions,
): Promise<AutoapproveAssessment> {
  const { plan } = options;
  const shadowed =
    plan.incremental?.mode === "shadow" ? plan.incremental : undefined;
  const primaryIncremental = shadowed ? undefined : plan.incremental;
  const primary = await prepareJudgment(options, primaryIncremental);
  // One after the other: the second copies what the first fetched.
  const shadow =
    shadowed && "prepared" in primary
      ? await prepareJudgment(
          options,
          shadowed,
          primary.prepared.evidence.headTreeDir,
        )
      : undefined;
  const [result, shadowResult] = await Promise.all([
    finishJudgment(options, primary),
    shadow ? finishJudgment(options, shadow) : undefined,
  ]);
  return {
    result,
    ...(shadowResult ? { shadow: shadowResult } : {}),
  };
}

type PreparedJudgment = Awaited<
  ReturnType<typeof createAutoapproveEvidenceWorkspace>
> & { token: string; incremental?: AutoapproveIncremental };

type JudgmentStart = { startedAt: number } & (
  | { prepared: PreparedJudgment }
  | { failure: unknown }
);

async function prepareJudgment(
  options: AssessPullRequestOptions,
  incremental: AutoapproveIncremental | undefined,
  seedFrom?: string,
): Promise<JudgmentStart> {
  const { plan } = options;
  const startedAt = Date.now();
  try {
    const token = options.githubToken;
    if (!token) {
      throw new AutoapproveError(
        "github_token_missing",
        "No GitHub token is available to read the pull request",
      );
    }
    const built = await createAutoapproveEvidenceWorkspace(
      {
        repo: plan.repo,
        prNumber: plan.pr,
        title: plan.pullRequest.title,
        baseSha: plan.baseSha,
        headSha: plan.headSha,
      },
      {
        repoDir: options.repoDir,
        githubServerUrl: options.githubServerUrl,
        githubToken: token,
        priorDeclines: plan.priorDeclines,
        incremental,
        seedFrom,
      },
    );
    return { startedAt, prepared: { ...built, token, incremental } };
  } catch (failure) {
    return { startedAt, failure };
  }
}

async function removeWorkspace(
  evidence: AutoapproveEvidenceWorkspace,
): Promise<void> {
  try {
    await removeAutoapproveEvidenceWorkspace(evidence);
  } catch (error) {
    // By now the judge has answered (or thrown on its own); a workspace
    // that cannot be deleted must not turn that answer into a failure.
    console.warn(
      `Autoapprove evidence workspace cleanup failed: ${describeFailure(error)}`,
    );
  }
}

async function finishJudgment(
  options: AssessPullRequestOptions,
  start: JudgmentStart,
): Promise<AutoapproveSettleResult> {
  const { plan } = options;
  const env = options.env ?? process.env;
  const attempts: AutoapproveJudgeAttempt[] = [];
  const { startedAt } = start;
  try {
    if ("failure" in start) throw start.failure;
    const { snapshot, evidence, incrementalFallback, token, incremental } =
      start.prepared;
    let checksRepo: string | undefined;
    try {
      // Preserve the fetched repository before the judge can change its Git
      // config, index or objects. Only enforced re-checks can cite checks.
      if (incremental?.mode === "enforce" && evidence.incremental) {
        checksRepo = await mkdtemp(join(tmpdir(), "autoapprove-checks-repo-"));
        await cp(join(evidence.headTreeDir, ".git"), join(checksRepo, ".git"), {
          recursive: true,
        });
      }
      let attemptStartedAt = Date.now();
      const verdict = await runAutoapproveJudge(snapshot, {
        judge: plan.judge,
        evidence,
        incremental,
        env: buildJudgeEnvironment(
          {
            group: plan.judge.group,
            repo: plan.repo,
            githubToken: token,
            apiBaseUrl: options.judgeApiBaseUrl,
          },
          env,
        ),
        droidBinary: options.droidBinary,
        executeDroid: options.executeDroid,
        onAttempt: (attempt) => {
          const now = Date.now();
          attempts.push({ ...attempt, durationMs: now - attemptStartedAt });
          attemptStartedAt = now;
        },
      });
      const [first, ...rest] = attempts;
      if (!first) {
        throw new AutoapproveError(
          "unexpected",
          "The judge answered without a recorded attempt",
        );
      }
      // Only an enforced run that may be approved is published on the strength
      // of its checks (an explicit decline is not; an omitted verdict is
      // decided by Factory from scores or a level, so verify its checks).
      const checkRuns =
        checksRepo && verdict.verdict !== false && verdict.checks?.length
          ? await rerunCitedChecks({
              repoDir: checksRepo,
              headSha: plan.headSha,
              evidence,
              checks: verdict.checks,
              env,
            })
          : undefined;
      return {
        status: "judged",
        baseSha: plan.baseSha,
        judgeSha256:
          evidence.incremental && incremental?.judgeSha256
            ? incremental.judgeSha256
            : plan.judge.sha256,
        snapshotHash: evidence.snapshotHash,
        guidelinesBlobSha: evidence.guidelinesBlobSha,
        listedFiles: snapshot.files.length,
        attempts: [first, ...rest],
        durationMs: Date.now() - startedAt,
        verdict: redactVerdict(verdict, { ...env, GH_TOKEN: token }),
        ...(incremental
          ? {
              mode: evidence.incremental ? "incremental" : "full",
              priorHeadSha: incremental.priorHeadSha,
              ...(incremental.priorAssessmentId
                ? { priorAssessmentId: incremental.priorAssessmentId }
                : {}),
              ...(incrementalFallback ? { incrementalFallback } : {}),
            }
          : {}),
        ...(checkRuns ? { checkRuns } : {}),
      };
    } finally {
      await removeWorkspace(evidence);
      if (checksRepo) {
        await rm(checksRepo, REMOVE_WORKSPACE_OPTIONS).catch((error) =>
          console.warn(
            `Autoapprove checks repository cleanup failed: ${describeFailure(error)}`,
          ),
        );
      }
    }
  } catch (error) {
    const reason = failureReason(error);
    console.warn(
      `Autoapprove assessment failed (${reason}): ${describeFailure(error)}`,
    );
    return {
      status: "failed",
      reason,
      ...(attempts.length > 0 ? { attempts } : {}),
      durationMs: Date.now() - startedAt,
    };
  }
}

/**
 * The judge's answer without the job's credentials. The session holds the
 * Factory key and the read token and runs pull request code, which can get
 * them quoted in an answer that Factory then publishes.
 */
function redactVerdict(
  verdict: AutoapproveVerdict,
  env: NodeJS.ProcessEnv,
): Record<string, unknown> {
  const secrets = secretValuesFromEnv(undefined, env);
  return Object.fromEntries(
    Object.entries(verdict).map(([key, value]) => [
      key,
      redactDeep(value, secrets),
    ]),
  );
}
