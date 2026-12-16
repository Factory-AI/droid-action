import { join } from "node:path";
import { z } from "zod";
import { parseFlag, parsePositiveInt } from "./autoapprove/plan";
import {
  parseDroidSessionId,
  type AutoapproveResultFile,
} from "./autoapprove/types";
import {
  resolveRunCapability,
  RUN_CAPABILITIES,
  type RunCapability,
} from "../github/autoapprove/run-plan";
import { envWithFallback } from "../utils/env";

export const DEFAULT_RUN_OUTPUT_FILENAME = "droid-run-output.json";

export const DroidRunOutputV2Schema = z.object({
  schemaVersion: z.literal(2),
  recordedAt: z.string().min(1),
  github: z.object({
    repository: z.string().min(1).nullable(),
    prNumber: z.number().int().positive().nullable(),
    eventName: z.string().min(1).nullable(),
    eventAction: z.string().min(1).nullable(),
    runId: z.string().min(1).nullable(),
    runAttempt: z.string().min(1).nullable(),
    headSha: z.string().min(1).nullable(),
    baseSha: z.string().min(1).nullable(),
  }),
  plan: z.object({
    runInput: z.string().min(1),
    capabilities: z.array(z.enum(RUN_CAPABILITIES)),
    automaticApprove: z.boolean(),
    autoapproveManual: z.boolean(),
    reason: z.string().min(1).nullable(),
  }),
  review: z.object({
    ran: z.boolean(),
    headSha: z.string().min(1).nullable(),
    baseSha: z.string().min(1).nullable(),
    securityOnly: z.boolean(),
    incremental: z.boolean(),
    incrementalBaseSha: z.string().min(1).nullable(),
    skipped: z.boolean(),
    posted: z.boolean(),
    cliVersion: z.string().min(1).nullable(),
    pass1Conclusion: z.string().min(1).nullable(),
    pass1SessionId: z.string().min(1).nullable(),
    validatorConclusion: z.string().min(1).nullable(),
    validatorSessionId: z.string().min(1).nullable(),
  }),
  autoapprove: z.object({
    ran: z.boolean(),
    beginAction: z.string().min(1).nullable(),
    outcome: z.string().min(1).nullable(),
    headSha: z.string().min(1).nullable(),
    baseSha: z.string().min(1).nullable(),
    cliVersion: z.string().min(1).nullable(),
    dryRun: z.boolean(),
    status: z.enum(["judged", "failed"]).nullable(),
    failureReason: z.string().min(1).nullable(),
    attemptCount: z.number().int().nonnegative().nullable(),
    judgeSessionIds: z.array(z.string().min(1)),
    durationMs: z.number().int().nonnegative().nullable(),
    verdictApproved: z.boolean().nullable(),
    scores: z.record(z.number()),
  }),
});

export type DroidRunOutputV2 = z.infer<typeof DroidRunOutputV2Schema>;

export type BuildDroidRunOutputInput = {
  env: NodeJS.ProcessEnv;
  autoapproveResult?: AutoapproveResultFile | null;
  now?: () => Date;
};

function nonEmpty(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function parseCapabilities(value: string | undefined): RunCapability[] {
  const trimmed = value?.trim();
  if (!trimmed) return [];
  const seen = new Set<RunCapability>();
  for (const part of trimmed.split(",")) {
    const resolved = resolveRunCapability(part.trim().toLowerCase());
    if (resolved) seen.add(resolved.capability);
  }
  return RUN_CAPABILITIES.filter((candidate) => seen.has(candidate));
}

function extractNumericScores(
  verdict: Record<string, unknown> | undefined,
): Record<string, number> {
  const raw = verdict?.scores;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const scores: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "number" && Number.isFinite(value)) {
      scores[key] = value;
    }
  }
  return scores;
}

export function resolveRunOutputPath(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const explicit = nonEmpty(env.RUN_OUTPUT_PATH);
  if (explicit) return explicit;
  const runnerTemp = nonEmpty(env.RUNNER_TEMP);
  return runnerTemp ? join(runnerTemp, DEFAULT_RUN_OUTPUT_FILENAME) : null;
}

/**
 * Builds the local-only structured end-of-run summary (metadata, IDs,
 * capabilities, outcomes, and numeric scores only; never prose or diffs).
 */
export function buildDroidRunOutput({
  env,
  autoapproveResult = null,
  now = () => new Date(),
}: BuildDroidRunOutputInput): DroidRunOutputV2 {
  const runCodeReview = parseFlag(env.SUMMARY_RUN_CODE_REVIEW);
  const reviewSkipped = parseFlag(env.SUMMARY_REVIEW_SKIPPED);
  const reviewPosted = parseFlag(env.SUMMARY_REVIEW_POSTED);
  const reviewHeadSha = nonEmpty(env.SUMMARY_REVIEW_HEAD_SHA);
  const reviewBaseSha = nonEmpty(env.SUMMARY_REVIEW_BASE_SHA);
  const incrementalBaseSha = nonEmpty(env.SUMMARY_REVIEW_INCREMENTAL_BASE_SHA);
  const pass1Conclusion = runCodeReview
    ? nonEmpty(env.SUMMARY_PASS1_CONCLUSION)
    : null;
  const pass1SessionId = runCodeReview
    ? (parseDroidSessionId(env.SUMMARY_PASS1_SESSION_ID) ?? null)
    : null;
  const validatorConclusion = runCodeReview
    ? nonEmpty(env.SUMMARY_VALIDATOR_CONCLUSION)
    : null;
  const validatorSessionId = runCodeReview
    ? (parseDroidSessionId(env.SUMMARY_VALIDATOR_SESSION_ID) ?? null)
    : null;
  const reviewRan =
    runCodeReview &&
    !reviewSkipped &&
    (pass1Conclusion !== null || validatorConclusion !== null || reviewPosted);

  const beginAction = nonEmpty(
    envWithFallback(
      env,
      "SUMMARY_AUTOAPPROVE_BEGIN_ACTION",
      "SUMMARY_RISK_BEGIN_ACTION",
    ),
  );
  const autoapproveOutcome = nonEmpty(
    envWithFallback(env, "SUMMARY_AUTOAPPROVE_OUTCOME", "SUMMARY_RISK_OUTCOME"),
  );
  const autoapproveHeadSha = nonEmpty(
    envWithFallback(
      env,
      "SUMMARY_AUTOAPPROVE_HEAD_SHA",
      "SUMMARY_RISK_HEAD_SHA",
    ),
  );
  const result = autoapproveResult?.result ?? null;
  const judged = result?.status === "judged" ? result : null;
  const failed = result?.status === "failed" ? result : null;
  const autoapproveBaseSha =
    judged?.baseSha ??
    nonEmpty(
      envWithFallback(
        env,
        "SUMMARY_AUTOAPPROVE_BASE_SHA",
        "SUMMARY_RISK_BASE_SHA",
      ),
    ) ??
    null;

  const judgeSessionIds =
    result?.attempts
      ?.map((attempt) => attempt.sessionId?.trim())
      .filter((id): id is string => Boolean(id)) ?? [];
  const verdictApproved =
    judged && typeof judged.verdict.verdict === "boolean"
      ? judged.verdict.verdict
      : null;

  const autoapproveRan =
    beginAction !== null || autoapproveOutcome !== null || result !== null;
  const summaryManualRaw = envWithFallback(
    env,
    "SUMMARY_AUTOAPPROVE_MANUAL",
    "SUMMARY_RISK_MANUAL",
  );

  const output: DroidRunOutputV2 = {
    schemaVersion: 2,
    recordedAt: now().toISOString(),
    github: {
      repository: nonEmpty(env.GITHUB_REPOSITORY),
      prNumber: parsePositiveInt(env.SUMMARY_PR_NUMBER) ?? null,
      eventName: nonEmpty(env.GITHUB_EVENT_NAME),
      eventAction: nonEmpty(env.GITHUB_EVENT_ACTION),
      runId: nonEmpty(env.GITHUB_RUN_ID),
      runAttempt: nonEmpty(env.GITHUB_RUN_ATTEMPT),
      headSha:
        autoapproveHeadSha ?? nonEmpty(env.SUMMARY_HEAD_SHA) ?? reviewHeadSha,
      baseSha:
        autoapproveBaseSha ?? nonEmpty(env.SUMMARY_BASE_SHA) ?? reviewBaseSha,
    },
    plan: {
      runInput: nonEmpty(env.SUMMARY_RUN_INPUT) ?? "auto",
      capabilities: parseCapabilities(env.SUMMARY_RUN_CAPABILITIES),
      automaticApprove: parseFlag(
        envWithFallback(
          env,
          "SUMMARY_AUTOMATIC_APPROVE",
          "SUMMARY_AUTOMATIC_RISK",
          "SUMMARY_RISK_ASSESSMENT",
        ),
      ),
      autoapproveManual:
        summaryManualRaw !== undefined
          ? parseFlag(summaryManualRaw)
          : env.GITHUB_EVENT_NAME?.trim() === "workflow_dispatch",
      reason: nonEmpty(env.SUMMARY_RUN_REASON),
    },
    review: {
      ran: reviewRan,
      headSha: reviewHeadSha,
      baseSha: reviewBaseSha,
      securityOnly: parseFlag(env.SUMMARY_REVIEW_SECURITY_ONLY),
      incremental: incrementalBaseSha !== null,
      incrementalBaseSha,
      skipped: reviewSkipped,
      posted: reviewPosted,
      cliVersion: nonEmpty(env.SUMMARY_REVIEW_CLI_VERSION),
      pass1Conclusion,
      pass1SessionId,
      validatorConclusion,
      validatorSessionId,
    },
    autoapprove: {
      ran: autoapproveRan,
      beginAction,
      outcome: autoapproveOutcome,
      headSha: autoapproveHeadSha,
      baseSha: autoapproveBaseSha,
      cliVersion: nonEmpty(autoapproveResult?.droidCliVersion),
      dryRun: parseFlag(
        envWithFallback(
          env,
          "SUMMARY_AUTOAPPROVE_DRY_RUN",
          "SUMMARY_RISK_DRY_RUN",
        ),
      ),
      status: result?.status ?? null,
      failureReason: failed?.reason ?? null,
      attemptCount: result?.attempts ? result.attempts.length : null,
      judgeSessionIds,
      durationMs: result?.durationMs ?? null,
      verdictApproved,
      scores: judged ? extractNumericScores(judged.verdict) : {},
    },
  };

  return DroidRunOutputV2Schema.parse(output);
}
