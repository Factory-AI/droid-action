import * as core from "@actions/core";
import * as github from "@actions/github";
import { describeFailure, parseFlag } from "../core/autoapprove/plan";
import { AUTOAPPROVE_OFF_REPLY } from "../core/review/triggers/parse-command";
import {
  isAutoapproveEnabled,
  parseRunMode,
  resolveRunPlan,
  runCapabilitiesFor,
  type RunPlan,
  type RunSelector,
} from "../github/autoapprove/run-plan";
import type { Octokits } from "../github/api/client";
import { isEntityContext, type GitHubContext } from "../github/context";
import type { ParsedGitHubContext } from "../github/context";
import { extractCommandFromContext } from "../github/utils/command-parser";
import { replyToPullRequestComment } from "../github/operations/comments/reply";

export type AutoapproveRunInputs = {
  /** Only the full action has autoapprove steps; the prepare sub-action has none. */
  available: boolean;
  automaticApprove: boolean;
  run: RunSelector;
  autoapprovePrNumber: string;
};

export const AUTOAPPROVE_OFF_WARNING_TITLE =
  "Autoapprove is off in GitHub Actions";
export const AUTOAPPROVE_OFF_WARNING =
  "Autoapprove in GitHub Actions is off until the judge runs as a separate user: nothing is assessed, approved or dismissed, and no judge token is minted. The review is not affected.";

/**
 * Reads the inputs that decide what runs. `run` is parsed whenever autoapprove
 * steps are available (the full action), so an invalid value fails the run
 * whatever autoapprove does.
 */
export function readAutoapproveRunInputs(
  env: NodeJS.ProcessEnv = process.env,
): AutoapproveRunInputs {
  const available = parseFlag(env.AUTOAPPROVE_STEPS_AVAILABLE);
  if (!available)
    return {
      available,
      automaticApprove: false,
      run: { kind: "auto" },
      autoapprovePrNumber: "",
    };

  return {
    available,
    automaticApprove: parseFlag(env.AUTOMATIC_APPROVE),
    run: parseRunMode(env.RUN_MODE),
    autoapprovePrNumber: env.AUTOAPPROVE_PR_NUMBER?.trim() ?? "",
  };
}

/**
 * Whether the workflow asks for autoapprove: automatic_approve, a `run` value
 * that names it, or a dispatch's autoapprove_pr_number.
 */
export function autoapproveRequested(
  inputs: AutoapproveRunInputs,
  eventName: string,
): boolean {
  return (
    inputs.available &&
    (isAutoapproveEnabled(inputs.automaticApprove, inputs.run) ||
      (eventName === "workflow_dispatch" && inputs.autoapprovePrNumber !== ""))
  );
}

export type CiRunPlan = Pick<RunPlan, "review" | "reason"> & {
  autoapprove: false;
  autoapproveManual: false;
  /** The assessment the event asked for, which this run refused. */
  refusedAutoapprove: "automatic" | "manual" | false;
};

/**
 * The run plan for this event. It never assesses: in GitHub Actions the judge
 * would run pull request code in the job that holds the credentials that
 * report its verdict, so autoapprove stays off there until the judge runs as
 * a separate user. Factory's hosted runs judge through
 * github/run-autoapprove.sh and never plan here. Without `requests`, or where
 * the action has no autoapprove steps, comment commands and
 * autoapprove_pr_number are ignored.
 */
export function planRun(
  context: GitHubContext,
  inputs: AutoapproveRunInputs,
  { requests = true }: { requests?: boolean } = {},
): CiRunPlan {
  requests &&= inputs.available;
  const payload = context.payload as
    | { pull_request?: { draft?: boolean } }
    | undefined;
  const plan = resolveRunPlan({
    automaticApprove: inputs.automaticApprove,
    run: inputs.run,
    // The parsed context reads pull_request_target as pull_request, but
    // autoapprove must refuse it.
    eventName:
      github.context.eventName === "pull_request_target"
        ? github.context.eventName
        : context.eventName,
    eventAction: context.eventAction,
    isPR: isEntityContext(context) && context.isPR,
    isDraft: payload?.pull_request?.draft === true,
    command: requests
      ? (extractCommandFromContext(context) ?? undefined)
      : undefined,
    autoapprovePrNumber: requests ? inputs.autoapprovePrNumber : undefined,
  });
  const refusedAutoapprove = !plan.autoapprove
    ? false
    : plan.autoapproveManual
      ? "manual"
      : "automatic";
  return {
    review: plan.review,
    autoapprove: false,
    autoapproveManual: false,
    reason: refusedAutoapprove
      ? `${plan.reason}; autoapprove refused: it is off in GitHub Actions until the judge runs as a separate user`
      : plan.reason,
    refusedAutoapprove,
  };
}

/** Writes the plan as step outputs. Only a plan from planRun, which never assesses, is accepted. */
export function publishRunPlan(plan: CiRunPlan): void {
  core.setOutput("run_review", plan.review);
  core.setOutput("run_autoapprove", String(plan.autoapprove));
  core.setOutput("autoapprove_manual", String(plan.autoapproveManual));
  core.setOutput("run_reason", plan.reason);
  core.setOutput("run_capabilities", runCapabilitiesFor(plan).join(","));
  console.log(`Run plan: ${plan.reason}`);
}

/** Tells the requester why their PR comment's assessment did not start. */
export async function replyAutoapproveOff(
  octokit: Octokits,
  context: ParsedGitHubContext,
): Promise<void> {
  try {
    await replyToPullRequestComment({
      octokit,
      ...context.repository,
      prNumber: context.entityNumber,
      commentId: 0,
      body: AUTOAPPROVE_OFF_REPLY,
      type: "issue",
    });
  } catch (error) {
    core.warning(
      `Could not reply to the autoapprove request: ${describeFailure(error)}`,
    );
  }
}
