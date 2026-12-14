import {
  redactDeep,
  secretValuesFromEnv,
} from "../../utils/redact-credentials";
import { removeCheckoutCredentials } from "./evidence/credentials";
import {
  createPrRiskEvidenceWorkspace,
  removePrRiskEvidenceWorkspace,
} from "./evidence/workspace";
import {
  buildJudgeEnvironment,
  runPrRiskJudge,
  type RiskJudgeSessionOutcome,
  type RunPrRiskJudgeOptions,
} from "./judge";
import { rerunCitedChecks } from "./checks";
import { describeFailure } from "./plan";
import type { PrRiskVerdict } from "./verdict";
import {
  RiskError,
  VALID_DROID_SESSION_ID,
  failureReason,
  type PrRiskEvidenceWorkspace,
  type RiskIncremental,
  type RiskJudgeAttempt,
  type RiskPlan,
  type RiskSessionModeInput,
  type RiskSettleResult,
} from "./types";

export type AssessPullRequestOptions = {
  plan: RiskPlan;
  /** A checkout of the repository; the exact base and head are fetched into it. */
  repoDir: string;
  /** Read-only token for the fetch and the judge's `gh`. */
  githubToken: string | undefined;
  /**
   * Leaves the git credentials `repoDir` is configured with where they are.
   * Only for a clone that belongs to whoever runs the judge; a job's checkout
   * always has them removed before the judge starts.
   */
  keepCheckoutCredentials?: boolean;
  /** Overrides the API host of the judge session only. */
  judgeApiBaseUrl?: string;
  droidBinary?: string;
  /**
   * Eligible Pass 2 validator session ID from the same PR and comparison's full
   * review run. Forked only for non-incremental primary judgments when PR
   * comparison and CLI versions match and `riskSessionMode !== "standalone"`.
   */
  resumeSessionId?: string;
  /** Pull request number reviewed by the candidate validator session. */
  reviewPrNumber?: number;
  /** Head commit SHA reviewed by the candidate validator session. */
  reviewHeadSha?: string;
  /** Base commit SHA reviewed by the candidate validator session. */
  reviewBaseSha?: string;
  /** Frozen review CLI version string from freeze-review-cli. */
  reviewCliVersion?: string;
  /** True when the review pass ran with a custom path_to_droid_executable. */
  reviewCliCustom?: boolean;
  /** Pre-resolved risk CLI version string so version-skew checks do not shell out twice. */
  riskCliVersion?: string;
  /** Caller-selected session mode ("auto" | "standalone"). */
  riskSessionMode?: RiskSessionModeInput;
  /** Receives the primary judge's final session mode once the judge runs. */
  onSessionOutcome?: (outcome: RiskJudgeSessionOutcome) => void;
  env?: NodeJS.ProcessEnv;
  executeDroid?: RunPrRiskJudgeOptions["executeDroid"];
};

/** What one assessment leaves to settle. */
type RiskAssessment = {
  result: RiskSettleResult;
  shadow?: RiskSettleResult;
};

/**
 * Resolves whether the primary judgment should fork Pass 2 or run standalone,
 * enforcing the incremental/mode/comparison/CLI-version-skew guards.
 */
function resolvePrimaryForkSelection(
  options: AssessPullRequestOptions,
  incremental: RiskIncremental | undefined,
): { resumeSessionId?: string; preForkFallbackReason?: string } {
  const candidate = options.resumeSessionId?.trim();
  const validCandidate =
    candidate && VALID_DROID_SESSION_ID.test(candidate) ? candidate : undefined;

  if (options.riskSessionMode === "standalone") {
    return { preForkFallbackReason: "mode_standalone" };
  }
  if (incremental) {
    return validCandidate ? { preForkFallbackReason: "incremental_judge" } : {};
  }
  if (!validCandidate) {
    return {};
  }
  if (
    (options.reviewPrNumber !== undefined &&
      options.reviewPrNumber !== options.plan.pr) ||
    (options.reviewHeadSha !== undefined &&
      options.reviewHeadSha.trim() !== options.plan.headSha) ||
    (options.reviewBaseSha !== undefined &&
      options.reviewBaseSha.trim() !== options.plan.baseSha)
  ) {
    console.warn(
      "Skipping in-session risk judge fork because reviewed PR or comparison differs from the risk assignment; running standalone.",
    );
    return { preForkFallbackReason: "comparison_mismatch" };
  }
  if (options.reviewCliCustom) {
    console.warn(
      "Skipping in-session risk judge fork because review used a custom Droid CLI; running standalone.",
    );
    return { preForkFallbackReason: "cli_version_skew" };
  }
  const reviewVersion = options.reviewCliVersion?.trim() ?? "";
  const riskVersion = options.riskCliVersion?.trim() ?? "";
  if (!reviewVersion || !riskVersion || reviewVersion !== riskVersion) {
    console.warn(
      `Skipping in-session risk judge fork due to CLI version skew (review=${reviewVersion || "unknown"}, risk=${riskVersion || "unknown"}); running standalone.`,
    );
    return { preForkFallbackReason: "cli_version_skew" };
  }
  return { resumeSessionId: validCandidate };
}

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
): Promise<RiskAssessment> {
  const { plan } = options;
  const shadowed =
    plan.incremental?.mode === "shadow" ? plan.incremental : undefined;
  const primaryIncremental = shadowed ? undefined : plan.incremental;
  const primary = await prepareJudgment(options, primaryIncremental);
  // Prepared one after the other: both fetch into the same checkout.
  const shadow =
    shadowed && "prepared" in primary
      ? await prepareJudgment(options, shadowed)
      : undefined;
  const forkSelection = resolvePrimaryForkSelection(
    options,
    primaryIncremental,
  );
  const [result, shadowResult] = await Promise.all([
    finishJudgment(options, primary, {
      ...forkSelection,
      onSessionOutcome: options.onSessionOutcome,
    }),
    // Shadow re-checks always run standalone and never overwrite primary session metadata.
    shadow ? finishJudgment(options, shadow, {}) : undefined,
  ]);
  return { result, ...(shadowResult ? { shadow: shadowResult } : {}) };
}

type PreparedJudgment = Awaited<
  ReturnType<typeof createPrRiskEvidenceWorkspace>
> & { token: string; incremental?: RiskIncremental };

type JudgmentStart = { startedAt: number } & (
  | { prepared: PreparedJudgment }
  | { failure: unknown }
);

async function prepareJudgment(
  options: AssessPullRequestOptions,
  incremental: RiskIncremental | undefined,
): Promise<JudgmentStart> {
  const { plan } = options;
  const startedAt = Date.now();
  try {
    const token = options.githubToken;
    if (!token) {
      throw new RiskError(
        "github_token_missing",
        "No GitHub token is available to read the pull request",
      );
    }
    const built = await createPrRiskEvidenceWorkspace(
      {
        repo: plan.repo,
        prNumber: plan.pr,
        title: plan.pullRequest.title,
        baseSha: plan.baseSha,
        headSha: plan.headSha,
      },
      {
        repoDir: options.repoDir,
        githubToken: token,
        priorDeclines: plan.priorDeclines,
        incremental,
      },
    );
    if (!options.keepCheckoutCredentials) {
      try {
        await removeCheckoutCredentials(
          options.repoDir,
          built.evidence.headTreeDir,
        );
      } catch (error) {
        await removeWorkspace(built.evidence);
        throw error;
      }
    }
    return { startedAt, prepared: { ...built, token, incremental } };
  } catch (failure) {
    return { startedAt, failure };
  }
}

async function removeWorkspace(
  evidence: PrRiskEvidenceWorkspace,
): Promise<void> {
  try {
    await removePrRiskEvidenceWorkspace(evidence);
  } catch (error) {
    // By now the judge has answered (or thrown on its own); a workspace
    // that cannot be deleted must not turn that answer into a failure.
    console.warn(
      `PR risk evidence workspace cleanup failed: ${describeFailure(error)}`,
    );
  }
}

async function finishJudgment(
  options: AssessPullRequestOptions,
  start: JudgmentStart,
  session: {
    resumeSessionId?: string;
    preForkFallbackReason?: string;
    onSessionOutcome?: (outcome: RiskJudgeSessionOutcome) => void;
  },
): Promise<RiskSettleResult> {
  const { plan } = options;
  const env = options.env ?? process.env;
  const attempts: RiskJudgeAttempt[] = [];
  const { startedAt } = start;
  try {
    if ("failure" in start) throw start.failure;
    const { snapshot, evidence, incrementalFallback, token, incremental } =
      start.prepared;
    try {
      let attemptStartedAt = Date.now();
      const verdict = await runPrRiskJudge(snapshot, {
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
        resumeSessionId: session.resumeSessionId,
        preForkFallbackReason: session.preForkFallbackReason,
        onSessionOutcome: session.onSessionOutcome,
        executeDroid: options.executeDroid,
        onAttempt: (attempt) => {
          const now = Date.now();
          attempts.push({ ...attempt, durationMs: now - attemptStartedAt });
          attemptStartedAt = now;
        },
      });
      const [first, ...rest] = attempts;
      if (!first) {
        throw new RiskError(
          "unexpected",
          "The judge answered without a recorded attempt",
        );
      }
      // Only an enforced approval is published on the strength of its
      // checks, so only its checks are run again.
      const checkRuns =
        incremental?.mode === "enforce" &&
        evidence.incremental &&
        verdict.verdict &&
        verdict.checks?.length
          ? await rerunCitedChecks({
              repoDir: options.repoDir,
              headSha: plan.headSha,
              evidence,
              checks: verdict.checks,
              changedPaths: evidence.incremental.focus.paths.map(
                ({ path }) => path,
              ),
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
    }
  } catch (error) {
    const reason = failureReason(error);
    console.warn(
      `PR risk assessment failed (${reason}): ${describeFailure(error)}`,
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
  verdict: PrRiskVerdict,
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
