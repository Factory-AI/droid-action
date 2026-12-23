#!/usr/bin/env bun

/**
 * Prepare the Droid action by checking trigger conditions, verifying human actor,
 * and creating the initial tracking comment
 */

import * as core from "@actions/core";
import { setupGitHubToken } from "../github/token";
import { isPullRequestEventName } from "../github/autoapprove/run-plan";
import { appTokenPermissionsFor } from "../github/token-permissions";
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
  freezeReviewRuntime,
  RUN_SUMMARY_RUNTIME_KINDS,
} from "../prepare/review-runtime";
import {
  AUTOAPPROVE_OFF_WARNING,
  AUTOAPPROVE_OFF_WARNING_TITLE,
  autoapproveRequested,
  planRun,
  publishRunPlan,
  readAutoapproveRunInputs,
  replyAutoapproveOff,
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
    if (autoapproveRequested(autoapproveInputs, context.eventName)) {
      core.warning(AUTOAPPROVE_OFF_WARNING, {
        title: AUTOAPPROVE_OFF_WARNING_TITLE,
      });
      // Tag mode answers the requests the plan does not take, such as one in
      // a review thread.
      context.inputs.autoapproveOff = true;
    }

    const plan = planRun(context, autoapproveInputs);
    // An @droid autoapprove comment is answered, after the checks tag mode
    // makes before it answers any command.
    const refusedComment =
      plan.refusedAutoapprove === "manual" && isEntityContext(context)
        ? context
        : undefined;
    if (plan.review === "off" && !refusedComment) {
      // Nothing to review and no one to answer, so no token is minted.
      publishRunPlan(plan);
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

    if (refusedComment) await checkHumanActor(octokit.rest, refusedComment);
    publishRunPlan(plan);
    runPlanPublished = true;

    if (plan.review === "off") {
      // The same exit as a run with no trigger, so every review step skips.
      core.setOutput("contains_trigger", "false");
      if (refusedComment) await replyAutoapproveOff(octokit, refusedComment);
      console.log("This run does not review, skipping the review steps");
      return;
    }
    if (plan.review === "manual") {
      context.inputs.manualReview = true;
    } else if (
      autoapproveInputs.run.kind === "explicit" &&
      autoapproveInputs.run.capabilities.includes("review") &&
      isPullRequestEventName(context.eventName)
    ) {
      // Selecting review enables it, but does not override the PR's automatic gates.
      context.inputs.automaticReview = true;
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
    if (context && autoapproveInputs && !runPlanPublished) {
      // The run summary still reports the plan. Commands are ignored: the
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
