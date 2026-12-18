#!/usr/bin/env bun

/**
 * Prepare the Droid action by checking trigger conditions, verifying human actor,
 * and creating the initial tracking comment
 */

import * as core from "@actions/core";
import { setupGitHubToken } from "../github/token";
import { isPullRequestEventName } from "../github/autoapprove/run-plan";
import { appTokenPermissionsFor } from "../github/token-permissions";
import { extractCommandFromContext } from "../github/utils/command-parser";
import { isNewBodyCommand } from "../github/utils/review-intent";
import { checkWritePermissions } from "../github/validation/permissions";
import { checkHumanActor } from "../github/validation/actor";
import { createOctokit } from "../github/api/client";
import {
  parseGitHubContext,
  isEntityContext,
  type GitHubContext,
} from "../github/context";
import { shouldTriggerTag } from "../tag";
import { prepare } from "../prepare";
import { collectActionInputsPresence } from "./collect-inputs";
import { classifyActionErrorCode } from "../github/operations/review-checks";
import { initializeReviewConfig } from "../prepare/review-config";
import {
  AUTOAPPROVE_RUNTIME_KINDS,
  freezeReviewRuntime,
  RUN_SUMMARY_RUNTIME_KINDS,
} from "../prepare/review-runtime";
import {
  acknowledgeAutoapproveRequest,
  autoapproveEnabledForInputs,
  autoapproveRuntimeNeeded,
  planRun,
  publishRunPlan,
  readAutoapproveRunInputs,
  replyAutoapproveNeedsIdToken,
  warnAutoapproveSkippedForWorkflow,
  type AutoapproveRunInputs,
} from "../prepare/autoapprove-run";

export async function run() {
  let context: GitHubContext | undefined;
  let autoapproveInputs: AutoapproveRunInputs | undefined;
  let runPlanPublished = false;
  try {
    collectActionInputsPresence();

    // Parse GitHub context first to enable mode detection
    context = parseGitHubContext();

    // Cleanup must be available even when authentication is followed by an
    // authorization failure, a missing trigger, or a preparation error.
    await freezeReviewRuntime();
    autoapproveInputs = readAutoapproveRunInputs();
    // Freeze the optional full-action run_summary publisher in isolation so a
    // summary-only build/write failure never blocks mandatory review setup.
    if (autoapproveInputs.available) {
      try {
        await freezeReviewRuntime(RUN_SUMMARY_RUNTIME_KINDS);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        core.warning(
          `Could not freeze optional run_summary publisher (non-fatal): ${message}`,
        );
      }
    }
    // The autoapprove steps run after the review's model session, so their
    // scripts are frozen with the review's.
    if (autoapproveRuntimeNeeded(autoapproveInputs, context.eventName)) {
      await freezeReviewRuntime(AUTOAPPROVE_RUNTIME_KINDS);
    }

    const plannedRun = planRun(context, autoapproveInputs);
    if (plannedRun.autoapproveManual && !isEntityContext(context)) {
      // A dispatch's autoapprove request reviews nothing, has no actor to
      // check and no comment to answer, and the autoapprove steps mint their
      // own token. So none is minted here.
      publishRunPlan(plannedRun);
      runPlanPublished = true;
      core.setOutput("contains_trigger", "false");
      console.log("This run does not review, skipping the review steps");
      return;
    }

    // Only the full action narrows its token. The prepare sub-action hands the
    // token to the caller's later steps, which may push or merge with it.
    const githubToken = await setupGitHubToken(
      process.env.SCOPE_APP_TOKEN === "true"
        ? appTokenPermissionsFor(context)
        : undefined,
      {
        onWorkflowValidationSkip: () =>
          warnAutoapproveSkippedForWorkflow(plannedRun),
        // With autoapprove on, the catch below publishes the run plan before
        // it fails the step.
        throwOnFailure: autoapproveEnabledForInputs(autoapproveInputs),
      },
    );
    core.setOutput("github_token", githubToken);
    const octokit = createOctokit(githubToken);

    // Step 3: Check write permissions (only for entity contexts)
    if (isEntityContext(context)) {
      // Check if github_token was provided as input (not from app)
      const githubTokenProvided = !!process.env.OVERRIDE_GITHUB_TOKEN;
      const hasWritePermissions = await checkWritePermissions(
        octokit.rest,
        context,
        context.inputs.allowedNonWriteUsers,
        githubTokenProvided,
      );
      if (!hasWritePermissions) {
        throw Object.assign(
          new Error("Actor does not have write permissions to the repository"),
          { errorCode: "permission_denied" as const },
        );
      }
    }

    await initializeReviewConfig(context, octokit);

    // After the write check: a comment's autoapprove request is a manual request.
    const plan = planRun(context, autoapproveInputs);
    if (plan.autoapproveManual && isEntityContext(context)) {
      // Tag mode checks this before it acts on any other command.
      await checkHumanActor(octokit.rest, context);
    }
    const published = publishRunPlan(plan);
    runPlanPublished = true;

    if (plan.review === "off") {
      // The same exit as a run with no trigger, so every review step skips.
      core.setOutput("contains_trigger", "false");
      if (isEntityContext(context) && context.eventName === "issue_comment") {
        if (published.autoapproveManual)
          await acknowledgeAutoapproveRequest(octokit, context);
        else if (plan.autoapproveManual && published.idTokenMissing)
          await replyAutoapproveNeedsIdToken(octokit, context);
      }
      console.log("This run does not review, skipping the review steps");
      return;
    }
    if (plan.review === "manual") {
      context.inputs.manualReview = true;
    } else if (
      autoapproveInputs.run.kind === "explicit" &&
      autoapproveInputs.run.capabilities.includes("review") &&
      !context.inputs.automaticReview &&
      isPullRequestEventName(context.eventName)
    ) {
      // A new fill request takes precedence in review-only workflows. A
      // persistent mention must not suppress automatic reviews on later pushes.
      const command = extractCommandFromContext(context);
      const fillRequested =
        !autoapproveInputs.run.capabilities.includes("autoapprove") &&
        command?.command === "fill" &&
        isNewBodyCommand(context, command);
      context.inputs.automaticReview = !fillRequested;
    }

    // Check trigger conditions
    const containsTrigger = shouldTriggerTag(context);

    console.log(`Trigger result: ${containsTrigger}`);

    // Set output for action.yml to check
    core.setOutput("contains_trigger", containsTrigger.toString());

    if (!containsTrigger) {
      console.log("No trigger found, skipping remaining steps");
      return;
    }

    // Step 5: Use the new modular prepare function
    const result = await prepare({
      context,
      octokit,
      githubToken,
    });

    // MCP config is handled by individual modes (tag/agent) and included in their droid_args output

    // Pass MCP tool config downstream for registration
    if (result?.mcpTools) {
      core.setOutput("mcp_tools", result.mcpTools);
    }
  } catch (error) {
    core.setOutput("prepare_failed", "true");
    if (context && autoapproveInputs && !runPlanPublished) {
      // The autoapprove steps still run after a failed prepare, so Factory is
      // told the run failed and holds the assessment instead of leaving an
      // approval of an older commit standing. No manual request is made: the
      // failure may be the requester's write check.
      publishRunPlan(planRun(context, autoapproveInputs, { requests: false }));
    }
    const errorMessage = error instanceof Error ? error.message : String(error);
    const errorCode = classifyActionErrorCode(error);
    core.setFailed(`Prepare step failed with error: ${errorMessage}`);
    // Also output the clean error message and code for the action to capture
    if (errorCode) {
      core.setOutput("prepare_error_code", errorCode);
    }
    core.setOutput("prepare_error", errorMessage);
    process.exit(1);
  }
}

if (import.meta.main) {
  run();
}
