import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { parsePositiveInt } from "../../core/autoapprove/plan";
import {
  AUTOAPPROVE_RUNNER,
  AutoapproveError,
  AutoapproveReviewOutcomeSchema,
  CommitShaSchema,
  type AutoapproveBeginRequest,
  type AutoapproveReviewConfig,
  type AutoapproveReviewOutcome,
  type AutoapproveRun,
} from "../../core/autoapprove/types";

const PullRequestRefSchema = z.object({
  number: z.number().int().positive(),
  head: z.object({ sha: z.string() }).optional(),
  draft: z.boolean().optional(),
});

const EventSchema = z.object({
  pull_request: PullRequestRefSchema.optional(),
  issue: z
    .object({
      number: z.number().int().positive(),
      pull_request: z.object({}).optional(),
    })
    .optional(),
  workflow_run: z
    .object({
      head_sha: z.string().optional(),
      pull_requests: z.array(PullRequestRefSchema).optional(),
    })
    .optional(),
  inputs: z.record(z.unknown()).nullish(),
});

/** The review conclusion to report, or undefined for anything unrecognized. */
export function parseReviewOutcome(
  value: string | undefined,
): AutoapproveReviewOutcome | undefined {
  const parsed = AutoapproveReviewOutcomeSchema.safeParse(value?.trim());
  return parsed.success ? parsed.data : undefined;
}

/**
 * What the review's prepare step read of `.factory/review.yaml`, or
 * undefined unless it said both where and what: a run with half of it has
 * nothing to tell Factory.
 */
export function parseReviewConfig(
  baseSha: string | undefined,
  hasRules: string | undefined,
): AutoapproveReviewConfig | undefined {
  const sha = CommitShaSchema.safeParse(baseSha?.trim());
  const flag = hasRules?.trim();
  if (!sha.success || (flag !== "true" && flag !== "false")) return undefined;
  return { baseSha: sha.data, hasRules: flag === "true" };
}

function workDir(env: NodeJS.ProcessEnv): string {
  const temp = env.RUNNER_TEMP?.trim();
  if (!temp) {
    throw new AutoapproveError("runner_temp_missing", "RUNNER_TEMP is not set");
  }
  return join(temp, "pr-risk");
}

export function autoapprovePlanPath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return env.AUTOAPPROVE_PLAN_PATH?.trim() || join(workDir(env), "plan.json");
}

export function autoapproveResultPath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return (
    env.AUTOAPPROVE_RESULT_PATH?.trim() || join(workDir(env), "result.json")
  );
}

export async function readEvent(path: string | undefined): Promise<unknown> {
  if (!path) return {};
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return {};
  }
}

/**
 * The pull request this run is about, the head its event named, and whether
 * the event saw a draft. An explicit number wins; what the event saw is only
 * reported when the event is about that same pull request. Queued runs start
 * in any order, so the draft flag is the event's, not the live state: Factory
 * needs it to tell a late draft run from the run for a ready pull request.
 */
export function resolveTarget(
  prNumberInput: string | undefined,
  event: unknown,
  review?: Pick<AutoapproveBeginRequest, "reviewOutcome" | "reviewConfig">,
) {
  const parsed = EventSchema.safeParse(event);
  const payload = parsed.success ? parsed.data : {};
  const candidates = [
    ...(payload.pull_request ? [payload.pull_request] : []),
    ...(payload.workflow_run?.pull_requests ?? []).map((pullRequest) => ({
      number: pullRequest.number,
      head:
        pullRequest.head ??
        (payload.workflow_run?.head_sha
          ? { sha: payload.workflow_run.head_sha }
          : undefined),
    })),
  ];

  const explicit =
    prNumberInput?.trim() || String(payload.inputs?.pr_number ?? "");
  let match = candidates[0];
  let pr = match?.number;
  if (explicit) {
    const parsedPr = parsePositiveInt(explicit);
    if (parsedPr === undefined) {
      throw new AutoapproveError(
        "invalid_pr_number",
        "pr_number must be a positive integer",
      );
    }
    pr = parsedPr;
    match = candidates.find((candidate) => candidate.number === pr);
  } else if (candidates.length > 1) {
    // workflow_run lists every open pull request whose head is the run's
    // branch, and the review outcome belongs to only one of them.
    throw new AutoapproveError(
      "ambiguous_pr_number",
      `The event names more than one pull request (${candidates
        .map((candidate) => `#${candidate.number}`)
        .join(", ")}); set pr_number to choose one`,
    );
  }
  if (pr === undefined) return undefined;
  // A standalone dispatch can supply its own review without an event PR.
  // Never attribute a different event PR's review to an explicit target.
  if (
    (!match && candidates.length > 0) ||
    (payload.issue?.pull_request && payload.issue.number !== pr)
  )
    return { pr };
  const sha = match?.head?.sha;
  return {
    pr,
    ...review,
    ...(sha && CommitShaSchema.safeParse(sha).success
      ? { eventHeadSha: sha }
      : {}),
    ...(match && "draft" in match && match.draft === true
      ? { eventDraft: true }
      : {}),
  };
}

/** What this run can attest to about itself. */
export function buildAutoapproveRun(
  dryRun: boolean,
  env: NodeJS.ProcessEnv = process.env,
): AutoapproveRun {
  const runAttempt = Number(env.GITHUB_RUN_ATTEMPT);
  return {
    runner: AUTOAPPROVE_RUNNER,
    ...(env.GITHUB_EVENT_NAME ? { trigger: env.GITHUB_EVENT_NAME } : {}),
    ...(env.GITHUB_RUN_ID ? { runId: env.GITHUB_RUN_ID } : {}),
    ...(Number.isInteger(runAttempt) && runAttempt > 0 ? { runAttempt } : {}),
    dryRun,
  };
}
