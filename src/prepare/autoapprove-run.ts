import * as core from "@actions/core";
import { reviewConfigFromEnvironment } from "../core/review/config";
import { describeFailure, parseFlag } from "../core/autoapprove/plan";
import {
  isAutoapproveEnabled,
  parseRunMode,
  resolveRunPlan,
  runCapabilitiesFor,
  type RunCapability,
  type RunPlan,
  type RunSelector,
} from "../github/autoapprove/run-plan";
import type { Octokits } from "../github/api/client";
import { isEntityContext, type GitHubContext } from "../github/context";
import type { ParsedGitHubContext } from "../github/context";
import { addEyesReaction } from "../github/operations/review-lifecycle";
import { extractCommandFromContext } from "../github/utils/command-parser";
import { replyToPullRequestComment } from "../github/operations/comments/reply";

export type AutoapproveRunInputs = {
  /** Only the full action has autoapprove steps; the prepare sub-action has none. */
  available: boolean;
  /** Configured automatic_autoapprove (or deprecated automatic_risk_assessment / risk_assessment). */
  automaticAutoapprove: boolean;
  run: RunSelector;
  autoapprovePrNumber: string;
};

export const ID_TOKEN_WARNING_TITLE =
  "Autoapprove skipped: needs id-token: write";
export const ID_TOKEN_REPLY =
  "Autoapprove couldn't start: the workflow job needs `permissions: id-token: write`.";

export const WORKFLOW_DIFFERS_WARNING_TITLE =
  "Autoapprove skipped: workflow file differs from the default branch";

const DEPRECATED_ACTION_INPUTS: ReadonlyArray<readonly [string, string]> = [
  ["risk_factory_api_key", "autoapprove_factory_api_key"],
  ["risk_api_base_url", "autoapprove_api_base_url"],
  ["risk_judge_api_base_url", "autoapprove_judge_api_base_url"],
  ["risk_dry_run", "autoapprove_dry_run"],
  ["risk_manual", "autoapprove_manual"],
  ["risk_session_mode", "autoapprove_session_mode"],
];

function warnDeprecatedActionInputs(env: NodeJS.ProcessEnv): void {
  const raw = env.ALL_INPUTS?.trim();
  if (!raw) return;
  let allInputs: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    allInputs = parsed as Record<string, unknown>;
  } catch {
    return;
  }
  for (const [deprecated, canonical] of DEPRECATED_ACTION_INPUTS) {
    const value = allInputs[deprecated];
    if (typeof value === "string" && value.trim() !== "") {
      core.warning(`${deprecated} is deprecated; use ${canonical}`);
    }
  }
}

/**
 * Reads the inputs that decide what runs. `run` is parsed whenever autoapprove
 * steps are available (the full action); effective autoapprove enablement is
 * computed via `isAutoapproveEnabled(inputs.automaticAutoapprove, inputs.run)`
 * in runtime selection and planning.
 */
export function readAutoapproveRunInputs(
  env: NodeJS.ProcessEnv = process.env,
): AutoapproveRunInputs {
  const available =
    parseFlag(env.AUTOAPPROVE_STEPS_AVAILABLE) ||
    parseFlag(env.RISK_STEPS_AVAILABLE);
  if (!available)
    return {
      available,
      automaticAutoapprove: false,
      run: { kind: "auto" },
      autoapprovePrNumber: "",
    };

  const deprecatedAutoRisk = env.AUTOMATIC_RISK_ASSESSMENT?.trim() ?? "";
  if (deprecatedAutoRisk)
    core.warning(
      "automatic_risk_assessment is deprecated; use automatic_autoapprove",
    );

  const deprecatedRiskAssessment = env.RISK_ASSESSMENT?.trim() ?? "";
  if (deprecatedRiskAssessment)
    core.warning("risk_assessment is deprecated; use automatic_autoapprove");

  const deprecatedPrNumber = env.RISK_PR_NUMBER?.trim() ?? "";
  if (deprecatedPrNumber)
    core.warning("risk_pr_number is deprecated; use autoapprove_pr_number");

  warnDeprecatedActionInputs(env);

  const run = parseRunMode(env.RUN_MODE, {
    onDeprecatedCapability: (alias, canonical) =>
      core.warning(`run: ${alias} is deprecated; use ${canonical}`),
  });
  const automaticAutoapprove =
    parseFlag(env.AUTOMATIC_AUTOAPPROVE) ||
    parseFlag(deprecatedAutoRisk) ||
    parseFlag(deprecatedRiskAssessment);
  return {
    available,
    automaticAutoapprove,
    run,
    autoapprovePrNumber:
      env.AUTOAPPROVE_PR_NUMBER?.trim() || deprecatedPrNumber,
  };
}

/** Whether autoapprove is enabled via flag or explicit `run:` selector. */
export function autoapproveEnabledForInputs(
  inputs: AutoapproveRunInputs,
): boolean {
  return (
    inputs.available &&
    isAutoapproveEnabled(inputs.automaticAutoapprove, inputs.run)
  );
}

/**
 * Whether this run may run autoapprove, so prepare freezes the autoapprove
 * scripts. A dispatch with autoapprove_pr_number asks for an assessment
 * whatever the automatic setting says.
 */
export function autoapproveRuntimeNeeded(
  inputs: AutoapproveRunInputs,
  eventName: string,
): boolean {
  return (
    autoapproveEnabledForInputs(inputs) ||
    (inputs.available &&
      eventName === "workflow_dispatch" &&
      inputs.autoapprovePrNumber !== "")
  );
}

/**
 * The run plan for this event. Without `requests`, or where the action has
 * no autoapprove steps, comment commands and autoapprove_pr_number are
 * ignored, so no manual request is made.
 */
export function planRun(
  context: GitHubContext,
  inputs: AutoapproveRunInputs,
  { requests = true }: { requests?: boolean } = {},
): RunPlan {
  requests &&= inputs.available;
  const payload = context.payload as
    | { pull_request?: { draft?: boolean } }
    | undefined;
  return resolveRunPlan({
    automaticAutoapprove: inputs.automaticAutoapprove,
    run: inputs.run,
    eventName: context.eventName,
    eventAction: context.eventAction,
    isPR: isEntityContext(context) && context.isPR,
    isDraft: payload?.pull_request?.draft === true,
    command: requests
      ? (extractCommandFromContext(context) ?? undefined)
      : undefined,
    autoapprovePrNumber: requests ? inputs.autoapprovePrNumber : undefined,
  });
}

export type PublishedRunPlan = RunPlan & {
  /** Canonical ordered capabilities published after the OIDC check. */
  capabilities: readonly RunCapability[];
  /** The plan asked for an assessment the job cannot authenticate. */
  idTokenMissing: boolean;
};

/**
 * Writes the plan as step outputs and returns the plan the autoapprove steps
 * will follow. Without an OIDC token no read-only token can be minted for the
 * judge, dry run or not, so the assessment is skipped here with a warning;
 * the review and the job are unaffected.
 */
export function publishRunPlan(
  plan: RunPlan,
  env: NodeJS.ProcessEnv = process.env,
): PublishedRunPlan {
  const idTokenMissing =
    plan.autoapprove && !env.ACTIONS_ID_TOKEN_REQUEST_URL?.trim();
  if (idTokenMissing)
    core.warning(
      'Add "id-token: write" under the job\'s permissions so Factory can verify this run. The review is not affected.',
      { title: ID_TOKEN_WARNING_TITLE },
    );
  const autoapprove = plan.autoapprove && !idTokenMissing;
  const autoapproveManual = autoapprove && plan.autoapproveManual;
  const capabilities = runCapabilitiesFor({
    review: plan.review,
    autoapprove,
  });
  core.setOutput("run_review", plan.review);
  core.setOutput("run_autoapprove", String(autoapprove));
  core.setOutput("autoapprove_manual", String(autoapproveManual));
  core.setOutput("run_reason", plan.reason);
  core.setOutput("run_capabilities", capabilities.join(","));
  console.log(`Run plan: ${plan.reason}`);
  return {
    ...plan,
    capabilities,
    autoapprove,
    autoapproveManual,
    idTokenMissing,
  };
}

/**
 * Factory exchanges a token only for a workflow file that matches the default
 * branch's copy, and the action exits before begin when it does not. Without
 * this warning the only trace is the generic validation skip, which does not
 * say an assessment was wanted.
 */
export function warnAutoapproveSkippedForWorkflow(plan: RunPlan): void {
  if (!plan.autoapprove) return;
  core.warning("Workflow differs from default branch", {
    title: WORKFLOW_DIFFERS_WARNING_TITLE,
  });
}

/** Tells the requester why their PR comment's assessment did not start. */
export async function replyAutoapproveNeedsIdToken(
  octokit: Octokits,
  context: ParsedGitHubContext,
): Promise<void> {
  try {
    await replyToPullRequestComment({
      octokit,
      ...context.repository,
      prNumber: context.entityNumber,
      commentId: 0,
      body: ID_TOKEN_REPLY,
      type: "issue",
    });
  } catch (error) {
    core.warning(
      `Could not reply to the autoapprove request: ${describeFailure(error)}`,
    );
  }
}

/** Emits a deprecation warning when a PR comment triggered autoapprove with `@droid risk`. */
export function warnDeprecatedAutoapproveCommand(context: GitHubContext): void {
  if (!isEntityContext(context) || context.eventName !== "issue_comment")
    return;
  const command = extractCommandFromContext(context);
  if (command?.command === "autoapprove" && /\brisk\b/i.test(command.raw)) {
    core.warning("@droid risk is deprecated; use @droid autoapprove");
  }
}

/** The eyes reaction tag mode gives a command, for a comment's autoapprove request. */
export async function acknowledgeAutoapproveRequest(
  octokit: Octokits,
  context: ParsedGitHubContext,
): Promise<void> {
  const config = context.inputs.reviewConfig ?? reviewConfigFromEnvironment();
  if (!config.review_reactions || context.eventName !== "issue_comment") return;
  await addEyesReaction(octokit, context, (message) => core.warning(message));
}
