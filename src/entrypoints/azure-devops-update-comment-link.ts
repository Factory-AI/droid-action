#!/usr/bin/env bun

/**
 * Final step: rewrites the sticky tracking thread with the outcome, the
 * posting counts from `review_post_results.json`, and pass telemetry.
 *
 * Env: DROID_SUCCESS ("false" on failure), DROID_ERROR_FILE (read only
 * if it is a regular file, then capped and redacted: the review passes can
 * rewrite the prompts directory it lives in),
 * DROID_PASS1_LOG / DROID_PASS2_LOG, DROID_ERROR_CODE (hosted runs; used
 * only when it is exactly a known error code), plus the auth vars.
 *
 * Hosted runs target AZURE_DEVOPS_ORG_URL, AZURE_DEVOPS_PROJECT_ID,
 * AZURE_DEVOPS_REPOSITORY_ID and AZURE_DEVOPS_PR_ID, with AZURE_DEVOPS_HEAD_SHA
 * identifying the admitted head. Pipelines use SYSTEM_COLLECTIONURI (or
 * SYSTEM_TEAMFOUNDATIONCOLLECTIONURI), SYSTEM_TEAMPROJECTID (or SYSTEM_TEAMPROJECT),
 * BUILD_REPOSITORY_ID and SYSTEM_PULLREQUEST_PULLREQUESTID.
 * Edit the state file's thread only after checking that this identity wrote
 * it and, in hosted runs, that it still carries this run's marker.
 */

import {
  AzureDevopsClient,
  ReviewHeadCheckError,
  TrackingOwnershipLost,
} from "../azure-devops/api/client";
import { azureDevopsApiVersion } from "../azure-devops/api/config";
import {
  azureDevopsSecretValues,
  isAzureDevopsHosted,
  setupAzureDevopsAuth,
} from "../azure-devops/token";
import {
  buildTrackingCommentBody,
  createTrackingThread,
  ownRunTrackingComment,
  resolveOwnTrackingThread,
  resolveTrackingOwner,
  trackingRunMarker,
} from "../azure-devops/operations/tracking-thread";
import {
  resolvePostTarget,
  type AzureDevopsPostTarget,
} from "../azure-devops/operations/post-target";
import {
  postReviewStatus,
  reviewHeadCheck,
} from "../azure-devops/operations/review-status";

import { redactSecrets } from "../utils/redact-credentials";
import {
  parseReviewErrorCode,
  type ReviewErrorCode,
} from "../core/review/render";
import {
  postResultsFilePath,
  promptsDir,
  readState,
  skipMovedReview,
  type AzureDevopsPrepareState,
} from "../azure-devops/paths";
import { collectExecTelemetry } from "../gitlab/data/exec-telemetry";
import { readReviewPostOutcome } from "../core/review/tracking/results";
import type { ReviewPostOutcome } from "../core/review/tracking/types";
import { readErrorDetails } from "../gitlab/operations/error-details";
import * as path from "path";

export async function run(
  deps: {
    env?: NodeJS.ProcessEnv;
    fetch?: (url: string, init: RequestInit) => Promise<Response>;
  } = {},
): Promise<string | null> {
  const env = deps.env ?? process.env;
  const state = await readState(env);
  // Prepare saves the name before the pending request, even if that request fails.
  const statusName = isAzureDevopsHosted(env) ? state?.reviewStatusName : null;
  const hasTrackingThread = Boolean(
    state?.shouldRunReview && state.trackingThreadId && state.trackingCommentId,
  );
  if (!state || !state.pullRequestId || (!hasTrackingThread && !statusName)) {
    console.log("No tracking thread to update.");
    return null;
  }

  const target = resolvePostTarget(state, env);
  const success = env.DROID_SUCCESS !== "false";
  // The backend links a different page in each part (the automation in
  // before, the session in after), so after's own REVIEW_JOB_URL wins.
  const jobUrl =
    (isAzureDevopsHosted(env) && env.REVIEW_JOB_URL?.trim()) || state.buildUrl;
  const client = new AzureDevopsClient({
    checkHead: reviewHeadCheck(env, state.headSha),
    collectionUri: target.collectionUri,
    project: target.project,
    repositoryId: target.repositoryId,
    auth: setupAzureDevopsAuth(env),
    apiVersion: azureDevopsApiVersion(env),
    fetch: deps.fetch,
  });

  let review: ReviewPostOutcome | null = null;
  try {
    review = await readReviewPostOutcome(postResultsFilePath(env));
  } catch (error) {
    if (isAzureDevopsHosted(env)) {
      throw new Error(
        "Invalid hosted review_post_results.json: could not read the result.",
      );
    }
    console.warn(
      "Ignoring unreadable review_post_results.json:",
      error instanceof Error ? error.message : error,
    );
  }

  // No file is expected on a failure before posting. An existing result must
  // identify the admitted commit before reporting either terminal outcome.
  if (
    isAzureDevopsHosted(env) &&
    (success || review !== null) &&
    review?.headSha?.toLowerCase() !== env.AZURE_DEVOPS_HEAD_SHA!.toLowerCase()
  ) {
    throw new Error(
      "Invalid hosted review_post_results.json: missing or mismatched headSha.",
    );
  }

  let body: string | null = null;
  let trackingError: unknown = null;
  if (hasTrackingThread) {
    try {
      body = await updateTrackingThread(env, state, target, client, {
        success,
        jobUrl,
        review,
      });
    } catch (error) {
      if (error instanceof ReviewHeadCheckError) {
        if (error.stale) {
          await skipMovedReview(state, env);
          return null;
        }
        throw error;
      }
      // The status still has to leave pending.
      if (!statusName) throw error;
      trackingError = error;
    }
  }
  if (statusName) {
    const outcome = success ? "succeeded" : "failed";
    const posted = await postReviewStatus(
      client,
      target.pullRequestId,
      {
        name: statusName,
        iterationId: state.iterationId,
        targetUrl: jobUrl,
      },
      outcome,
    );
    if (posted)
      console.log(`Set pull request status ${statusName} to ${outcome}.`);
    else await skipMovedReview(state, env);
  }
  if (trackingError) throw trackingError;
  return body;
}

async function updateTrackingThread(
  env: NodeJS.ProcessEnv,
  state: AzureDevopsPrepareState,
  target: AzureDevopsPostTarget,
  client: AzureDevopsClient,
  {
    success,
    jobUrl,
    review,
  }: {
    success: boolean;
    jobUrl: string | null;
    review: ReviewPostOutcome | null;
  },
): Promise<string | null> {
  const telemetry = await collectExecTelemetry({
    pass1LogPath:
      env.DROID_PASS1_LOG || path.join(promptsDir(env), "pass1-output.jsonl"),
    pass2LogPath:
      env.DROID_PASS2_LOG || path.join(promptsDir(env), "pass2-output.jsonl"),
  });

  const outcome = success ? "success" : "failure";
  const body = buildTrackingCommentBody({
    state: outcome,
    review,
    pipelineUrl: jobUrl,
    jobUrl: state.jobUrl,
    triggerUsername: state.triggeredBy,
    errorDetails: success ? null : await errorDetails(env),
    errorCode: success ? null : (telemetry.errorCode ?? callerErrorCode(env)),
    securityReviewRan: state.securityReviewEnabled,
    hosted: isAzureDevopsHosted(env),
    telemetry: {
      totalNumTurns: telemetry.totalNumTurns,
      totalDurationMs: telemetry.totalDurationMs,
      totalCostUsd: telemetry.totalCostUsd,
      pass1SessionId: telemetry.pass1?.sessionId ?? null,
      pass2SessionId: telemetry.pass2?.sessionId ?? null,
    },
  });

  if (isAzureDevopsHosted(env)) {
    // Not resolveTrackingOwner, which turns a failed request into "no
    // owner": this run could then never own its comment and would leave it
    // on running. The error fails after, once the status is set.
    const ownerId = await client.getAuthenticatedUserId();
    if (!ownerId) {
      throw new Error(
        "azure-devops-update-comment-link: Azure DevOps did not name the identity this token acts as.",
      );
    }
    const stillOwned = async () =>
      Boolean(
        await ownRunTrackingComment({
          client,
          pullRequestId: target.pullRequestId,
          ownerId,
          ref: {
            threadId: state.trackingThreadId,
            commentId: state.trackingCommentId,
          },
          runId: state.trackingRunId,
        }),
      );
    const marked = `${body}${trackingRunMarker(state.trackingRunId!)}\n`;
    try {
      await client.updateComment(
        target.pullRequestId,
        state.trackingThreadId!,
        state.trackingCommentId!,
        marked,
        stillOwned,
      );
    } catch (error) {
      if (!(error instanceof TrackingOwnershipLost)) throw error;
      console.log(
        "The tracking thread no longer carries this run's marker: a newer run on the pull request, or a person, has written it since. Leaving it as it is.",
      );
      return null;
    }
    console.log(
      `Updated tracking thread ${state.trackingThreadId} (state=${outcome}).`,
    );
    return marked;
  }
  const own = await resolveOwnTrackingThread({
    client,
    pullRequestId: target.pullRequestId,
    ownerId: await resolveTrackingOwner(client),
    hint: {
      threadId: state.trackingThreadId!,
      commentId: state.trackingCommentId!,
    },
  });
  if (!own) {
    const created = await createTrackingThread(
      client,
      target.pullRequestId,
      body,
    );
    console.log(
      `Created tracking thread ${created.threadId} (state=${outcome}).`,
    );
    return body;
  }
  await client.updateComment(
    target.pullRequestId,
    own.threadId,
    own.commentId,
    body,
  );
  console.log(`Updated tracking thread ${own.threadId} (state=${outcome}).`);
  return body;
}

/**
 * Hosted runs: the error code after was handed, only when it is exactly a
 * known one. It picks fixed advice; none of its text is posted.
 */
function callerErrorCode(env: NodeJS.ProcessEnv): ReviewErrorCode | null {
  const value = env.DROID_ERROR_CODE;
  if (!isAzureDevopsHosted(env) || value === undefined) return null;
  const code = parseReviewErrorCode(value);
  return code !== undefined && code === value ? code : null;
}

async function errorDetails(env: NodeJS.ProcessEnv): Promise<string | null> {
  const text = await readErrorDetails(
    env.DROID_ERROR_FILE || path.join(promptsDir(env), "droid-error.txt"),
    env,
  );
  // readErrorDetails knows the raw env values; this adds the encoded forms.
  return text === null
    ? null
    : redactSecrets(text, azureDevopsSecretValues(env));
}

if (import.meta.main) {
  run().catch((error) => {
    console.error("azure-devops-update-comment-link failed:", error);
    process.exit(1);
  });
}
