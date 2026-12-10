import { z } from "zod";
import { removeCheckoutCredentials } from "./evidence/credentials";
import { createPrRiskEvidenceWorkspace } from "./evidence/workspace";
import { parsePrRiskVerdictText } from "./judge";
import { renderPrRiskSkill } from "./snapshot";
import {
  CommitShaSchema,
  RiskError,
  RiskJudgeSchema,
  type RiskJudgeAttempt,
  type RiskPlan,
  type RiskSettleResult,
} from "./types";
import { describePrRiskContract } from "./verdict";

/** How many answers a judging session may hand in: the first and one retry. */
const MAX_SESSION_ANSWERS = 2;
/**
 * Why a plan that asked for a re-check was judged afresh: a session the
 * caller runs cannot be shown to have run the checks it cites.
 */
const SESSION_RECHECK_FALLBACK = "session_judge";

/**
 * What a judgment's result holds besides the judge's answer, kept from the
 * moment the evidence was built so the answer cannot change it.
 */
export const RiskSessionFrameSchema = z.object({
  startedAt: z.number().int().nonnegative(),
  baseSha: CommitShaSchema,
  judgeSha256: RiskJudgeSchema.shape.sha256,
  snapshotHash: z.string().min(1),
  guidelinesBlobSha: CommitShaSchema.nullable(),
  listedFiles: z.number().int().nonnegative(),
  scores: RiskJudgeSchema.shape.scores,
  verdictField: RiskJudgeSchema.shape.verdictField,
  /** Set when the plan asked for an enforced re-check of this verdict. */
  recheck: z
    .object({
      priorHeadSha: CommitShaSchema,
      priorAssessmentId: z.string().min(1).optional(),
    })
    .optional(),
});
export type RiskSessionFrame = z.infer<typeof RiskSessionFrameSchema>;

/**
 * Builds the evidence for a judge that is a session the caller runs, rather
 * than a `droid exec` this code starts, and returns that session's
 * instructions: the served skill over the same workspace, then how to hand
 * the answer in. Every head is judged afresh; a plan's re-check is not run.
 * The evidence workspace is left in place for the session.
 */
export async function prepareRiskSession(options: {
  plan: RiskPlan;
  /** An empty repository whose origin is the plan's; the commits are fetched into it. */
  repoDir: string;
  githubToken: string;
  /** Where the session writes its answer. */
  verdictPath: string;
  /** The command the session runs once it has. */
  finishCommand: string;
}): Promise<{ prompt: string; frame: RiskSessionFrame }> {
  const { plan } = options;
  const startedAt = Date.now();
  const { snapshot, evidence } = await createPrRiskEvidenceWorkspace(
    {
      repo: plan.repo,
      prNumber: plan.pr,
      title: plan.pullRequest.title,
      baseSha: plan.baseSha,
      headSha: plan.headSha,
    },
    {
      repoDir: options.repoDir,
      githubToken: options.githubToken,
      priorDeclines: plan.priorDeclines,
    },
  );
  await removeCheckoutCredentials(options.repoDir, evidence.headTreeDir);
  const { judge, incremental } = plan;
  const prompt = [
    renderPrRiskSkill(judge.skill, snapshot, evidence).trimEnd(),
    "",
    "## How to answer in this run",
    "",
    "Do not reply with the JSON object. Write it, and nothing else, to this file:",
    "",
    options.verdictPath,
    "",
    "It must have exactly these keys and no others:",
    describePrRiskContract(judge.scores, { verdictField: judge.verdictField }),
    "",
    "Then run this command, which checks the file and writes the run's result. Do not write the result file yourself.",
    "",
    options.finishCommand,
    "",
    "If the command names rules the file failed, correct the file and run the command once more. Do not invent evidence or change a judgment to satisfy the contract; restate the same verdict in the required shape. Your work is done when the command says the answer was recorded.",
    "",
  ].join("\n");
  return {
    prompt,
    frame: {
      startedAt,
      baseSha: plan.baseSha,
      judgeSha256: judge.sha256,
      snapshotHash: evidence.snapshotHash,
      guidelinesBlobSha: evidence.guidelinesBlobSha,
      listedFiles: snapshot.files.length,
      scores: judge.scores,
      verdictField: judge.verdictField,
      ...(incremental?.mode === "enforce"
        ? {
            recheck: {
              priorHeadSha: incremental.priorHeadSha,
              ...(incremental.priorAssessmentId
                ? { priorAssessmentId: incremental.priorAssessmentId }
                : {}),
            },
          }
        : {}),
    },
  };
}

/**
 * Checks the answer a judging session handed in. A valid one becomes the
 * run's result. An invalid one earns one retry, with the rules it failed;
 * a second ends the run as failed, as a judge that `droid exec` ran twice
 * would. `earlier` holds the attempts already made.
 */
export function settleRiskSession(input: {
  frame: RiskSessionFrame;
  /** The answer file's text, or undefined when the session wrote none. */
  answer: string | undefined;
  earlier: readonly RiskJudgeAttempt[];
  now?: number;
}): {
  attempts: RiskJudgeAttempt[];
  result?: RiskSettleResult;
  /** The rules a first invalid answer failed. */
  feedback?: string[];
} {
  const { frame } = input;
  const parsed =
    input.answer === undefined
      ? {
          invalidReason: "no_json" as const,
          retryFeedback: ["<root>: the answer file is missing"],
        }
      : parsePrRiskVerdictText(input.answer, frame.scores, {
          incremental: false,
          verdictField: frame.verdictField,
        });
  const attempt: RiskJudgeAttempt =
    "verdict" in parsed && parsed.verdict
      ? { valid: true }
      : {
          valid: false,
          invalidReason: parsed.invalidReason,
          ...(parsed.invalidPaths ? { invalidPaths: parsed.invalidPaths } : {}),
          ...(parsed.invalidCodes ? { invalidCodes: parsed.invalidCodes } : {}),
          retryFeedback: parsed.retryFeedback,
        };
  const [first, ...rest] = [...input.earlier, attempt];
  if (!first) throw new RiskError("unexpected", "No attempt was recorded");
  const attempts = [first, ...rest];
  const durationMs = Math.max(0, (input.now ?? Date.now()) - frame.startedAt);
  if ("verdict" in parsed && parsed.verdict) {
    return {
      attempts,
      result: {
        status: "judged",
        baseSha: frame.baseSha,
        judgeSha256: frame.judgeSha256,
        snapshotHash: frame.snapshotHash,
        guidelinesBlobSha: frame.guidelinesBlobSha,
        listedFiles: frame.listedFiles,
        attempts: [first, ...rest],
        durationMs,
        verdict: { ...parsed.verdict },
        ...(frame.recheck
          ? {
              mode: "full",
              ...frame.recheck,
              incrementalFallback: SESSION_RECHECK_FALLBACK,
            }
          : {}),
      },
    };
  }
  if (attempts.length < MAX_SESSION_ANSWERS) {
    return { attempts, feedback: parsed.retryFeedback };
  }
  return {
    attempts,
    result: {
      status: "failed",
      reason: "invalid_pr_risk_verdict",
      attempts,
      durationMs,
    },
  };
}
