#!/usr/bin/env bun

/**
 * Posts the findings Pass 2 approved as Azure DevOps PR threads.
 * `parseValidatedReview` is the trust boundary: only entries explicitly
 * marked "approved" with a usable anchor are posted.
 */

import * as fs from "fs/promises";
import { replaceReviewFile } from "../core/review/artifacts/replace";
import * as path from "path";
import {
  AzureDevopsClient,
  ReviewHeadCheckError,
} from "../azure-devops/api/client";
import { azureDevopsApiVersion } from "../azure-devops/api/config";
import { setupAzureDevopsAuth } from "../azure-devops/token";
import { postReview } from "../azure-devops/operations/post-review";
import { resolvePostTarget } from "../azure-devops/operations/post-target";
import { reviewHeadCheck } from "../azure-devops/operations/review-status";
import {
  candidatesFilePath,
  postResultsFilePath,
  readState,
  skipMovedReview,
  validatedFilePath,
} from "../azure-devops/paths";
import type { AdoIterationChange } from "../azure-devops/types";
import { readCandidateComments } from "../core/review/artifacts/candidates";
import {
  buildUnifiedDiffIndex,
  type FileLineIndex,
} from "../core/review/validated/diff";
import { parseHostedValidatedReview } from "../core/review/validated/hosted";
import {
  InvalidValidatedReviewError,
  parseValidatedReview,
} from "../core/review/validated/parse";
import { shouldIgnoreReviewPath } from "../core/review/config";
import { isAzureDevopsHosted } from "../azure-devops/token";
import type { ReviewPostResults } from "../core/review/tracking/types";

class SkipPersistenceError extends Error {}

export async function run(
  deps: {
    env?: NodeJS.ProcessEnv;
    fetch?: (url: string, init: RequestInit) => Promise<Response>;
  } = {},
): Promise<ReviewPostResults | null> {
  const env = deps.env ?? process.env;
  const state = await readState(env);
  if (!state) {
    throw new Error(
      "azure-devops-post-review: no state file; did azure-devops-prepare succeed?",
    );
  }
  if (!state.shouldRunReview) {
    console.log(
      `Review skipped (${state.reason ?? "unknown"}); nothing to post.`,
    );
    return null;
  }
  if (state.validatorSkippedReason) {
    console.log(
      `Pass 2 was skipped (${state.validatorSkippedReason}); nothing to post.`,
    );
    return null;
  }
  const target = resolvePostTarget(state, env);
  const pullRequestId = target.pullRequestId;
  const iterationId = state.iterationId;
  if (!state.pullRequestId || !iterationId) {
    throw new Error(
      "azure-devops-post-review: state is missing pullRequestId or iterationId",
    );
  }

  // A hosted after reads copies of what the session wrote, never the
  // session's own files, which the env names.
  const hosted = isAzureDevopsHosted(env);
  const validatedPath = hosted
    ? validatedFilePath(env)
    : (state.validatedPath ?? validatedFilePath(env));
  const diffPath = hosted
    ? (env.REVIEW_DIFF_PATH ?? state.diffPath)
    : state.diffPath;
  let raw: string;
  let candidateCount = 0;
  try {
    raw = await fs.readFile(validatedPath, "utf8");
    if (hosted)
      candidateCount = (await readCandidateComments(candidatesFilePath(env)))
        .length;
  } catch {
    if (hosted)
      throw new InvalidValidatedReviewError(
        "could not read the validated review or its candidates.",
      );
    throw new Error(
      `azure-devops-post-review: Pass 2 did not write ${validatedPath}; ` +
        "refusing to report a successful review with no posted findings.",
    );
  }
  const parsed = hosted
    ? parseHostedValidatedReview(raw, {
        candidateCount,
        headSha: env.AZURE_DEVOPS_HEAD_SHA!,
      })
    : parseValidatedReview(raw);
  console.log(
    `Validated review: ${parsed.approvedCount} approved, ` +
      `${parsed.rejectedCount} rejected, ${parsed.skipped.length} unusable.`,
  );

  const client = new AzureDevopsClient({
    checkHead: reviewHeadCheck(env, state.headSha),
    collectionUri: target.collectionUri,
    project: target.project,
    repositoryId: target.repositoryId,
    auth: setupAzureDevopsAuth(env),
    apiVersion: azureDevopsApiVersion(env),
    fetch: deps.fetch,
  });

  let diffIndex: Map<string, FileLineIndex> | null = null;
  if (diffPath) {
    try {
      diffIndex = buildUnifiedDiffIndex(await fs.readFile(diffPath, "utf8"));
    } catch (error) {
      console.warn(
        "Could not read the PR diff; posting without a line index:",
        error,
      );
    }
  }

  const reviewConfig = hosted ? state.reviewConfig : null;
  const comments = reviewConfig
    ? parsed.approved.filter(
        (comment) => !shouldIgnoreReviewPath(comment.path, reviewConfig),
      )
    : parsed.approved;
  const ignored = parsed.approved.length - comments.length;
  if (ignored) {
    console.log(
      `Dropped ${ignored} finding(s) on paths review_ignore_paths matches.`,
    );
  }

  let changes: AdoIterationChange[] = [];
  if (comments.length > 0) {
    try {
      changes = await client.listIterationChanges(pullRequestId, iterationId);
    } catch (error) {
      // Threads still anchor without changeTrackingId; Azure DevOps just
      // tracks them less precisely across later pushes.
      console.warn(
        "Could not fetch iteration changes; posting without changeTrackingId:",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  const result = await postReview({
    client,
    pullRequestId,
    iterationId,
    changes,
    diffIndex,
    comments,
  });
  if (
    result.stale ||
    (!comments.length && !(await client.isReviewCurrent(pullRequestId)))
  ) {
    try {
      await skipMovedReview(state, env);
    } catch (cause) {
      if (!hosted) throw cause;
      throw new SkipPersistenceError("Could not save the moved-head skip.", {
        cause,
      });
    }
    return null;
  }

  const results: ReviewPostResults = {
    ...(hosted && state.headSha && { headSha: state.headSha }),
    posted: result.posted,
    fallbackPosted: result.fallbackPosted,
    approved: parsed.approvedCount,
    rejected: parsed.rejectedCount,
    failed: result.failures.length,
    skipped: parsed.skipped.length + ignored,
    summaryBody: parsed.summaryBody,
    failures: result.failures,
  };
  const resultsPath = postResultsFilePath(env);
  await fs.mkdir(path.dirname(resultsPath), { recursive: true });
  const serialized = JSON.stringify(results, null, 2);
  if (hosted) {
    // The failure finalizer accepts an absent result, never a partial one.
    await replaceReviewFile(resultsPath, serialized);
  } else {
    // Preserve permissions on a precreated Pipelines output file.
    await fs.writeFile(resultsPath, serialized);
  }
  console.log(
    `Posted ${results.posted}/${comments.length} inline threads ` +
      `(${results.fallbackPosted} as general comments) on PR !${pullRequestId}.`,
  );

  if (
    comments.length > 0 &&
    results.posted === 0 &&
    results.fallbackPosted === 0
  ) {
    throw new Error(
      `azure-devops-post-review: all ${comments.length} approved comments failed to post. ` +
        `First error: ${results.failures[0]?.error ?? "unknown"}`,
    );
  }
  if (results.failed > 0 && hosted) {
    // No Pipelines agent reads the warning below, so the status says it.
    throw new Error(
      `azure-devops-post-review: ${results.failed} of ${comments.length} approved findings could not be posted. ` +
        `First error: ${results.failures[0]?.error ?? "unknown"}`,
    );
  }
  if (results.failed > 0) {
    // Some findings reached the PR, so the review is not a failure, but the
    // build should say it is incomplete so someone re-queues it.
    console.log(
      `##vso[task.logissue type=warning]${results.failed} of ${comments.length} approved findings could not be posted. ` +
        `First error: ${results.failures[0]?.error ?? "unknown"}`,
    );
    console.log("##vso[task.complete result=SucceededWithIssues;]");
  }
  return results;
}

if (import.meta.main) {
  try {
    const result = await run();
    if (result === null && isAzureDevopsHosted(process.env)) process.exit(78);
  } catch (error) {
    if (
      isAzureDevopsHosted(process.env) &&
      error instanceof ReviewHeadCheckError
    ) {
      console.error(
        "azure-devops-post-review failed: could not verify the pull request head.",
      );
      process.exit(66);
    }
    // The old state may still authorize writes if the branch moves back.
    if (error instanceof SkipPersistenceError) {
      console.error(error.message);
      process.exit(65);
    }
    if (
      isAzureDevopsHosted(process.env) &&
      error instanceof InvalidValidatedReviewError
    ) {
      console.error(
        "azure-devops-post-review failed: invalid hosted validator output.",
      );
      process.exit(65);
    }
    console.error("azure-devops-post-review failed:", error);
    process.exit(1);
  }
}
