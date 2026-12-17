#!/usr/bin/env bun

/**
 * Prepare the Droid action by checking trigger conditions, verifying human actor,
 * and creating the initial tracking comment
 */

import * as core from "@actions/core";
import { setupGitHubToken } from "../github/token";
import { appTokenPermissionsFor } from "../github/token-permissions";
import { checkWritePermissions } from "../github/validation/permissions";
import { createOctokit } from "../github/api/client";
import {
  parseGitHubContext,
  isEntityContext,
  isIssueCommentEvent,
  type GitHubContext,
} from "../github/context";
import { reviewInputsFromEnvironment } from "../core/review/config";
import { shouldTriggerTag } from "../tag";
import { prepare } from "../prepare";
import { collectActionInputsPresence } from "./collect-inputs";
import { classifyActionErrorCode } from "../github/operations/review-checks";
import { initializeReviewConfig } from "../prepare/review-config";
import { freezeReviewRuntime } from "../prepare/review-runtime";

function isDefiniteSkip(context: GitHubContext): boolean {
  if (!isIssueCommentEvent(context)) return false;
  if (context.isPR) {
    // Omitted flags can enable a review through the PR's trusted base config.
    const { automatic_review, automatic_security_review } =
      reviewInputsFromEnvironment();
    if (
      automatic_review?.trim() !== "false" ||
      automatic_security_review?.trim() !== "false"
    ) {
      return false;
    }
  }
  return !shouldTriggerTag(context);
}

async function run() {
  try {
    collectActionInputsPresence();

    // Parse GitHub context first to enable mode detection
    const context = parseGitHubContext();

    if (
      process.env.DROID_SKIP_UNRELATED_EVENTS === "true" &&
      isDefiniteSkip(context)
    ) {
      if (process.env.OVERRIDE_GITHUB_TOKEN) {
        core.setOutput("github_token", await setupGitHubToken());
      }
      // GitHub can evaluate step environment expressions even on skipped steps.
      core.setOutput("review_config_json", "{}");
      core.setOutput("contains_trigger", "false");
      console.log("No trigger found, skipping preparation");
      return;
    }

    // Cleanup must be available even when authentication is followed by an
    // authorization failure, a missing trigger, or a preparation error.
    await freezeReviewRuntime();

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
