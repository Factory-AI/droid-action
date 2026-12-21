#!/usr/bin/env bun

/**
 * Posts the findings Pass 2 approved as Azure DevOps PR threads.
 * `parseValidatedReview` is the trust boundary: only entries explicitly
 * marked "approved" with a usable anchor are posted.
 */

import * as fs from "fs/promises";
import * as path from "path";
import { AzureDevopsClient } from "../azure-devops/api/client";
import { azureDevopsApiVersion } from "../azure-devops/api/config";
import { setupAzureDevopsAuth } from "../azure-devops/token";
import { postReview } from "../azure-devops/operations/post-review";
import { resolvePostTarget } from "../azure-devops/operations/post-target";
import { readReviewHead } from "../azure-devops/operations/review-status";
import {
  candidatesFilePath,
  postResultsFilePath,
  readCandidateComments,
  readState,
  writeState,
  validatedFilePath,
} from "../azure-devops/paths";
import type { AdoIterationChange } from "../azure-devops/types";
import {
  buildUnifiedDiffIndex,
  type FileLineIndex,
} from "../core/review/validated/diff";
import { parseValidatedReview } from "../core/review/validated/parse";
import { shouldIgnoreReviewPath } from "../core/review/config";
import { isAzureDevopsHosted } from "../azure-devops/token";
import type { ReviewPostResults } from "../core/review/tracking/types";

async function candidateCount(file: string): Promise<number> {
  try {
    return (await readCandidateComments(file)).length;
  } catch {
    throw new Error(
      `azure-devops-post-review: could not read the review candidates from ${file}.`,
    );
  }
}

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
  try {
    raw = await fs.readFile(validatedPath, "utf8");
  } catch {
    throw new Error(
      `azure-devops-post-review: Pass 2 did not write ${validatedPath}; ` +
        "refusing to report a successful review with no posted findings.",
    );
  }
  const parsed = parseValidatedReview(raw);
  // The session writes the result; it may name only the head prepared.
  if (
    hosted &&
    (parsed.conflictingCommitIds ||
      (parsed.commitId && parsed.commitId !== state.headSha?.toLowerCase()))
  ) {
    throw new Error(
      "azure-devops-post-review: the validated review names a commit other than the prepared head; refusing to post it.",
    );
  }
  if (hosted) {
    // The validator answers each candidate once. Fewer results leave some
    // unvalidated, which the review would report as found nothing; more are
    // findings no candidate proposed.
    const candidates = await candidateCount(candidatesFilePath(env));
    const results = (JSON.parse(raw) as { results: unknown[] }).results.length;
    if (results < candidates) {
      throw new Error(
        `azure-devops-post-review: the validator answered ${results} of ${candidates} candidates; refusing to report the review complete.`,
      );
    }
    if (results > candidates) {
      throw new Error(
        `azure-devops-post-review: the validator returned ${results} results for ${candidates} candidates; refusing to post findings no candidate proposed.`,
      );
    }
  }
  console.log(
    `Validated review: ${parsed.approvedCount} approved, ` +
      `${parsed.rejectedCount} rejected, ${parsed.skipped.length} unusable.`,
  );

  const client = new AzureDevopsClient({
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
  // A finding can spell a path as Azure DevOps or Windows does, or with
  // . and .. segments.
  const ignoredPath = (p: string) =>
    reviewConfig !== null &&
    reviewConfig !== undefined &&
    shouldIgnoreReviewPath(
      path.posix.normalize(p.replace(/\\/g, "/")).replace(/^\/+/, ""),
      reviewConfig,
    );
  // A LEFT finding on a rename anchors to the old path; a RIGHT one is on
  // the new file, which prepare reviewed.
  const comments = parsed.approved.filter(
    (comment) =>
      !ignoredPath(comment.path) &&
      !(
        comment.side === "LEFT" &&
        comment.old_path &&
        ignoredPath(comment.old_path)
      ),
  );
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

  const isCurrent = async () => {
    const head = env.AZURE_DEVOPS_HEAD_SHA!.toLowerCase();
    return (
      state.headSha?.toLowerCase() === head &&
      (await readReviewHead(client, pullRequestId)) === head
    );
  };
  const result = await postReview({
    client,
    pullRequestId,
    iterationId,
    changes,
    diffIndex,
    comments,
    isCurrent: hosted ? isCurrent : undefined,
  });
  if (result.stale || (hosted && !comments.length && !(await isCurrent()))) {
    // A skipped post must not look like a successful review to the
    // finalizer, even if the branch moves back to the admitted head.
    const reason = "could not confirm the reviewed head";
    await writeState(
      { ...state, shouldRunReview: false, reviewStatusName: null, reason },
      env,
    );
    console.log(`Skipping review threads: ${reason}.`);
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
  await fs.writeFile(resultsPath, JSON.stringify(results, null, 2));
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
  // Approved findings the parser could not use, such as one with no line.
  const unusable =
    parsed.approvedCount - parsed.approved.length - parsed.outsideDiff.length;
  if (unusable > 0 && hosted) {
    throw new Error(
      `azure-devops-post-review: ${unusable} approved finding(s) had no usable path, body or line and could not be posted.`,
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
  run().catch((error) => {
    console.error("azure-devops-post-review failed:", error);
    process.exit(1);
  });
}
