#!/usr/bin/env bun

import { createOctokit } from "../github/api/client";
import * as fs from "fs/promises";
import {
  updateCommentBody,
  type CommentUpdateInput,
} from "../github/operations/comment-logic";
import {
  parseGitHubContext,
  isPullRequestReviewCommentEvent,
  isEntityContext,
} from "../github/context";
import { githubJobUrl } from "../github/api/config";

import { updateDroidComment } from "../github/operations/comments/update-droid-comment";
import { fetchDroidComment } from "../github/operations/comments/fetch-droid-comment";
import { readReviewPostOutcome } from "../core/review/tracking/results";
import { parsePrValidationRunType } from "../run-type";
import {
  finishReviewLifecycle,
  finishSupersededReviewLifecycle,
  isSupersededReviewPostOutput,
  loadBoundReviewLifecycle,
  selectStepError,
} from "../github/operations/review-lifecycle";
import {
  parseReviewErrorCode,
  type ReviewErrorCode,
} from "../core/review/render";
import { isPermissionError } from "../github/operations/review-checks";
import { redactCredentials } from "../utils/redact-credentials";

export async function readReviewPostResults() {
  const filePath =
    process.env.REVIEW_POST_RESULTS_PATH ||
    `${process.env.RUNNER_TEMP || "/tmp"}/droid-prompts/review_post_results.json`;
  const results = await readReviewPostOutcome(filePath);
  if (!results) {
    console.log(`No review post-results file at ${filePath}; omitting counts.`);
  }
  return results;
}

export async function run() {
  try {
    const commentId = parseInt(process.env.DROID_COMMENT_ID!);
    const githubToken = process.env.GITHUB_TOKEN!;
    const triggerUsername = process.env.TRIGGER_USERNAME;

    const context = parseGitHubContext();

    // This script is only called for entity-based events
    if (!isEntityContext(context)) {
      throw new Error("update-comment-link requires an entity context");
    }

    const { owner, repo } = context.repository;

    const octokit = createOctokit(githubToken);
    const supersededPost = isSupersededReviewPostOutput(
      process.env.REVIEW_POSTED,
    );
    const lifecycle = await loadBoundReviewLifecycle(octokit, undefined, {
      checkOnly: supersededPost,
    });
    if (lifecycle) {
      if (!lifecycle.completed) {
        if (supersededPost) {
          if (lifecycle.checkId)
            await finishSupersededReviewLifecycle({
              octokit,
              run: lifecycle,
              preserveBlocking:
                process.env.REVIEW_POSTED === "superseded_blocking",
            });
        } else {
          const failed =
            process.env.DROID_SUCCESS === "false" ||
            process.env.PREPARE_SUCCESS === "false";
          const stepError = selectStepError(process.env);
          await finishReviewLifecycle({
            octokit,
            run: lifecycle,
            error: failed
              ? stepError.message ||
                "The review failed. Check the job log and retry with @droid review."
              : lifecycle.renderInput
                ? undefined
                : "The review stopped before validated results were posted.",
            errorCode: failed ? stepError.code : undefined,
          });
        }
      }
      return;
    }

    const jobUrl = githubJobUrl(owner, repo, process.env.GITHUB_RUN_ID);

    let comment;
    let isPRReviewComment = false;

    try {
      const result = await fetchDroidComment(octokit, {
        owner,
        repo,
        commentId,
        isPullRequestReviewCommentEvent:
          isPullRequestReviewCommentEvent(context),
      });
      comment = result.comment;
      isPRReviewComment = result.isPRReviewComment;
    } catch (finalError) {
      // Check if this is a 404 error (comment was deleted)
      const is404 =
        finalError instanceof Error &&
        "status" in finalError &&
        (finalError as { status: number }).status === 404;

      if (is404) {
        // Comment was deleted (possibly by user, spam filter, or another automation)
        // This is not a critical failure - the main review/action likely completed
        console.log(
          `⚠️ Comment ${commentId} no longer exists (404). Skipping update.`,
        );
        console.log(
          "This can happen if the comment was deleted by a user, spam filter, or another automation.",
        );
        return;
      }

      // For non-404 errors, log debug info and fail
      console.error("Failed to fetch comment. Debug info:");
      console.error(`Comment ID: ${commentId}`);
      console.error(`Event name: ${context.eventName}`);
      console.error(`Entity number: ${context.entityNumber}`);
      console.error(`Repository: ${context.repository.full_name}`);

      // Try to get the PR info to understand the comment structure
      try {
        const { data: pr } = await octokit.rest.pulls.get({
          owner,
          repo,
          pull_number: context.entityNumber,
        });
        console.log(`PR state: ${pr.state}`);
        console.log(`PR comments count: ${pr.comments}`);
        console.log(`PR review comments count: ${pr.review_comments}`);
      } catch {
        console.error("Could not fetch PR info for debugging");
      }

      throw finalError;
    }

    const currentBody = comment.body ?? "";

    const branchLink = "";
    const prLink = "";

    // Check if action failed and read output file for execution details
    let executionDetails: {
      cost_usd?: number;
      duration_ms?: number;
      duration_api_ms?: number;
    } | null = null;
    let actionFailed = false;
    let errorDetails: string | undefined;
    let errorCode: ReviewErrorCode | undefined;

    // First check if prepare step failed
    const prepareSuccess = process.env.PREPARE_SUCCESS !== "false";
    const prepareError = process.env.PREPARE_ERROR;
    const prepareErrorCode = parseReviewErrorCode(
      process.env.PREPARE_ERROR_CODE,
    );

    if (!prepareSuccess && (prepareError || prepareErrorCode)) {
      actionFailed = true;
      errorDetails = prepareError || undefined;
      errorCode = prepareErrorCode;
    } else {
      const droidStepError = selectStepError(process.env, {
        includePrepare: false,
      });
      if (process.env.DROID_SUCCESS === "false") {
        if (droidStepError.message) {
          errorDetails = droidStepError.message;
        }
        errorCode = droidStepError.code;
      }
      // Check for existence of output file and parse it if available
      try {
        const outputFile = process.env.OUTPUT_FILE;
        if (outputFile) {
          const fileContent = await fs.readFile(outputFile, "utf8");
          const outputData = JSON.parse(fileContent);

          // Output file is an array, get the last element which contains execution details
          if (Array.isArray(outputData) && outputData.length > 0) {
            const lastElement = outputData[outputData.length - 1];
            if (
              lastElement.type === "result" &&
              "cost_usd" in lastElement &&
              "duration_ms" in lastElement
            ) {
              executionDetails = {
                cost_usd: lastElement.cost_usd,
                duration_ms: lastElement.duration_ms,
                duration_api_ms: lastElement.duration_api_ms,
              };
            }
          }
        }

        // Check if the Droid action failed
        const droidSuccess = process.env.DROID_SUCCESS !== "false";
        actionFailed = !droidSuccess;
      } catch (error) {
        console.error(
          "Error reading output file:",
          redactCredentials(
            error instanceof Error ? error.message : String(error),
          ),
        );
        // If we can't read the file, check for any failure markers
        actionFailed = process.env.DROID_SUCCESS === "false";
      }
    }

    const review = await readReviewPostResults();

    // Prepare input for updateCommentBody function
    const commentInput: CommentUpdateInput = {
      currentBody,
      actionFailed,
      executionDetails,
      jobUrl,
      branchLink,
      prLink,
      branchName: undefined,
      triggerUsername,
      errorDetails,
      errorCode,
      notice: process.env.MODEL_FALLBACK_NOTE?.trim() || undefined,
      securityReviewRan: process.env.AUTOMATIC_SECURITY_REVIEW === "true",
      review,
      prCommentRunType: parsePrValidationRunType(
        process.env.DROID_EXEC_RUN_TYPE,
      ),
      prCommentKind: isPRReviewComment ? "inline-comment" : "issue-comment",
    };

    const updatedBody = updateCommentBody(commentInput);
    if (process.env.GITHUB_STEP_SUMMARY)
      await fs.appendFile(
        process.env.GITHUB_STEP_SUMMARY,
        `${redactCredentials(updatedBody)}\n`,
      );

    try {
      await updateDroidComment(octokit.rest, {
        owner,
        repo,
        commentId,
        body: updatedBody,
        isPullRequestReviewComment: isPRReviewComment,
      });
      console.log(
        `✅ Updated ${isPRReviewComment ? "PR review" : "issue"} comment ${commentId} with job link`,
      );
    } catch (updateError) {
      console.error(
        `Failed to update ${isPRReviewComment ? "PR review" : "issue"} comment:`,
        redactCredentials(
          updateError instanceof Error
            ? updateError.message
            : String(updateError),
        ),
      );
      throw updateError;
    }

    return;
  } catch (error) {
    const message = redactCredentials(
      error instanceof Error ? error.message : String(error),
    );
    if (isPermissionError(error)) {
      console.warn(
        `Droid could not update review metadata. Check pull-requests: write permissions. ${message}`,
      );
      return;
    }
    throw new Error(message);
  }
}

if (import.meta.main)
  run().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
