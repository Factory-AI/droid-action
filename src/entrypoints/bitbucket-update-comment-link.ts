#!/usr/bin/env bun

/**
 * Final step, run whether or not the review succeeded: render the final
 * tracking comment (status, summary, counts, telemetry) and, when enabled,
 * the final `droid-review` build status.
 *
 * Env: DROID_SUCCESS ("false" on failure), DROID_ERROR_FILE (read only if
 * it is a regular file, capped and redacted),
 * DROID_PASS1_LOG / DROID_PASS2_LOG, DROID_ERROR_CODE (hosted runs only: a
 * failure code the caller already knows, used over the one in the pass
 * logs), plus the credentials.
 */

import { createBitbucketClient } from "../bitbucket/api/client";
import { ReviewHeadError } from "../bitbucket/operations/review-head";
import { resolveBitbucketAuth } from "../bitbucket/token";
import {
  buildTrackingCommentBody,
  isOwnComment,
  isTrackingComment,
} from "../bitbucket/operations/tracking-comment";
import {
  isBitbucketHosted,
  postResultsFilePath,
  readState,
  writeState,
} from "../bitbucket/state";
import { collectExecTelemetry } from "../gitlab/data/exec-telemetry";
import { readErrorDetails } from "../gitlab/operations/error-details";
import { readReviewPostOutcome } from "../core/review/tracking/results";
import { parseReviewErrorCode } from "../core/review/render/error-codes";
import { reportBuildStatus, resolvePostTarget } from "./bitbucket-prepare";
import { parseBitbucketContext } from "../bitbucket/context";
import type { BitbucketClient } from "../bitbucket/types";

/**
 * The tracking comment to edit. The ID in state is only a hint, since the
 * review passes can rewrite the state file: it must be a top-level tracking
 * comment on this pull request, written by these credentials when the
 * server says who they are. Otherwise a new comment is posted.
 */
async function ownTrackingCommentId(
  client: BitbucketClient,
  postingAccountId: string | undefined,
  hintedId: number,
): Promise<number | null> {
  const [comments, currentUserId] = await Promise.all([
    client.listComments(),
    postingAccountId ?? client.getCurrentUserId(),
  ]);
  const hinted = comments.find((c) => c.id === hintedId);
  if (
    hinted &&
    isTrackingComment(hinted) &&
    (currentUserId === null || isOwnComment(hinted, currentUserId))
  ) {
    return hinted.id;
  }
  console.warn(
    `Comment ${hintedId} is not a Droid tracking comment these credentials wrote on this pull request; posting a new one instead.`,
  );
  return null;
}

export async function run(
  options: { retryDelayMs?: number } = {},
): Promise<void> {
  const state = await readState();
  if (
    isBitbucketHosted() &&
    process.env.DROID_SUCCESS === "true" &&
    (!state?.shouldRunReview ||
      !state.target ||
      !state.trackingCommentId ||
      !state.reviewConfig)
  ) {
    throw new Error(
      "Missing or incomplete hosted Bitbucket preparation state.",
    );
  }
  if (!state) {
    console.log("No droid state available; nothing to update.");
    return;
  }
  if (!state.target || !state.trackingCommentId) {
    console.log(
      `No tracking comment to update (reason: ${state.reason ?? "none"}).`,
    );
    return;
  }

  // Pass 1 exiting cleanly without usable candidates means nothing was
  // validated or posted; a passing droid-review build must not hide that.
  const skippedValidation = state.validatorSkippedReason
    ? `Pass 1 did not produce valid review candidates (${state.validatorSkippedReason}), so no findings were validated or posted.`
    : null;
  const success =
    process.env.DROID_SUCCESS !== "false" &&
    state.shouldRunReview &&
    !skippedValidation;
  const jobFailed = process.env.DROID_SUCCESS === "false";
  const errorDetails =
    (jobFailed && process.env.DROID_ERROR_FILE
      ? await readErrorDetails(process.env.DROID_ERROR_FILE)
      : null) ??
    (state.shouldRunReview
      ? skippedValidation
      : "The prepare step did not finish.");

  const telemetry = await collectExecTelemetry({
    pass1LogPath: process.env.DROID_PASS1_LOG || null,
    pass2LogPath: process.env.DROID_PASS2_LOG || null,
  });
  const ctx = parseBitbucketContext();
  let review = null;
  try {
    review = await readReviewPostOutcome(postResultsFilePath());
  } catch (error) {
    if (ctx.hosted) throw error;
    console.warn(
      `Ignoring unreadable post results: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (
    ctx.hosted &&
    (state.headSha?.toLowerCase() !== ctx.hosted.headSha ||
      ((success || review !== null) &&
        review?.headSha?.toLowerCase() !== ctx.hosted.headSha))
  ) {
    throw new Error(
      "Could not confirm the reviewed head from the hosted review state and results.",
    );
  }
  const postingAccountId = ctx.hosted ? state.postingAccountId : undefined;
  if (ctx.hosted && !postingAccountId) {
    throw new Error("Missing hosted Bitbucket posting identity.");
  }
  // A hosted run's after can link the session, which before could not.
  const jobUrl = (ctx.hosted ? ctx.buildUrl : null) ?? state.buildUrl;
  const body = buildTrackingCommentBody({
    state: success ? "success" : "failure",
    review,
    pipelineUrl: jobUrl,
    errorDetails,
    errorCode: success
      ? null
      : ((ctx.hosted
          ? parseReviewErrorCode(process.env.DROID_ERROR_CODE)
          : undefined) ?? telemetry.errorCode),
    hosted: ctx.hosted !== null,
    securityReviewRan: state.securityReviewEnabled,
    diffTruncated: state.diffTruncated === true,
    telemetry: {
      totalNumTurns: telemetry.totalNumTurns,
      totalDurationMs: telemetry.totalDurationMs,
      totalCostUsd: telemetry.totalCostUsd,
      pass1SessionId: telemetry.pass1?.sessionId ?? null,
      pass2SessionId: telemetry.pass2?.sessionId ?? null,
    },
  });

  const target = resolvePostTarget(state, ctx);
  const client = createBitbucketClient(target, resolveBitbucketAuth(), {
    ...options,
    hostedHead: ctx.hosted?.headSha,
  });
  const commentId = await ownTrackingCommentId(
    client,
    postingAccountId ?? undefined,
    state.trackingCommentId,
  );
  try {
    if (commentId === null) {
      const created = await client.createComment(body);
      if (ctx.hosted)
        await writeState({ ...state, trackingCommentId: created.id });
      console.log(
        `Posted tracking comment ${created.id} on PR #${target.prId} (${success ? "success" : "failure"}).`,
      );
    } else {
      await client.updateComment(commentId, body);
      console.log(
        `Updated tracking comment ${commentId} on PR #${target.prId} (${success ? "success" : "failure"}).`,
      );
    }

    if (state.buildStatus) {
      await reportBuildStatus(
        client,
        ctx.status,
        ctx.hosted?.headSha ?? state.headSha,
        jobUrl ?? state.prWebUrl,
        success ? "SUCCESSFUL" : "FAILED",
        success ? "Droid review finished" : "Droid review failed",
        state.sourceBranch,
        ctx.hosted !== null,
      );
    }
  } catch (error) {
    if (!(error instanceof ReviewHeadError && error.moved)) throw error;
    console.log("Skipping finalization: the pull request head moved.");
  }
}

if (import.meta.main) {
  run().catch((error) => {
    console.error(
      "bitbucket-update-comment-link failed:",
      error instanceof Error ? error.message : error,
    );
    process.exit(1);
  });
}
