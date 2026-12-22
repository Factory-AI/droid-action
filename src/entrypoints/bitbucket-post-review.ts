#!/usr/bin/env bun

/**
 * Posting step: reads `review_validated.json` (Pass 2), posts approved
 * findings as inline comments, and writes `review_post_results.json` for
 * the tracking comment. `parseValidatedReview` is the trust boundary: only
 * entries explicitly marked approved with a usable anchor can post.
 */

import * as fs from "fs/promises";
import * as path from "path";
import { createBitbucketClient } from "../bitbucket/api/client";
import {
  checkReviewHead,
  ReviewHeadError,
} from "../bitbucket/operations/review-head";
import { resolvePostTarget } from "./bitbucket-prepare";
import { resolveBitbucketAuth } from "../bitbucket/token";
import { postReview } from "../bitbucket/operations/post-review";
import type { BitbucketClient } from "../bitbucket/types";
import {
  candidatesFilePath,
  isBitbucketHosted,
  postResultsFilePath,
  readState,
  writeState,
  validatedFilePath,
} from "../bitbucket/state";
import {
  buildUnifiedDiffIndex,
  type FileLineIndex,
} from "../core/review/validated/diff";
import {
  InvalidValidatedReviewError,
  parseValidatedReview,
  type ReviewFinding,
} from "../core/review/validated/parse";
import { parseBitbucketContext } from "../bitbucket/context";
import {
  InvalidCandidateEnvelopeError,
  readCandidateComments,
} from "../core/review/artifacts/candidates";
import { parseHostedValidatedReview } from "../core/review/validated/hosted";
import { SECURITY_SEVERITY_RANK } from "../core/review/validated/finding";
import {
  shouldIgnoreGitPath,
  type ReviewUxConfig,
} from "../core/review/config";
import type { ReviewPostResults } from "../core/review/tracking/types";

/**
 * Bitbucket Cloud places an inline comment on the pull request's current
 * diff. If commits landed during the review, the reviewed line numbers can
 * point at different code, so the findings must not anchor inline.
 */
async function headChangedReason(
  client: BitbucketClient,
  reviewedSha: string | null,
): Promise<string | null> {
  if (!reviewedSha) return null;
  let current: string | null;
  try {
    current = (await client.getPullRequest()).headSha;
  } catch (error) {
    console.warn(
      `Could not re-check the pull request head before posting: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
  if (
    !current ||
    current.startsWith(reviewedSha) ||
    reviewedSha.startsWith(current)
  ) {
    return null;
  }
  return `reviewed at commit ${reviewedSha.slice(0, 12)}; the pull request has changed since`;
}

/** Why `config` keeps an approved comment from being posted, if it does. */
function droppedReason(
  path: string,
  finding: ReviewFinding,
  config: ReviewUxConfig,
): string | null {
  if (shouldIgnoreGitPath(path, config)) {
    return "the path matches review_ignore_paths";
  }
  if (
    Number(finding.severity.slice(1)) >
    Number(config.review_severity_threshold.slice(1))
  ) {
    return `${finding.severity} is below review_severity_threshold ${config.review_severity_threshold}`;
  }
  // Applies only to a finding with a security severity. The Bitbucket passes
  // report security findings as "[P1] [security] Title" with no such level,
  // so today only review_severity_threshold filters them.
  if (
    finding.security &&
    finding.securitySeverity &&
    SECURITY_SEVERITY_RANK[finding.securitySeverity] >
      SECURITY_SEVERITY_RANK[config.security_severity_threshold]
  ) {
    return `security severity ${finding.securitySeverity} is below security_severity_threshold ${config.security_severity_threshold}`;
  }
  return null;
}

async function candidateCount(): Promise<number> {
  try {
    return (await readCandidateComments(candidatesFilePath())).length;
  } catch (error) {
    throw new InvalidValidatedReviewError(
      error instanceof InvalidCandidateEnvelopeError
        ? "expected a review candidate array."
        : "could not read the review candidates.",
    );
  }
}

class IncompletePreparationError extends Error {}

export async function run(
  options: { retryDelayMs?: number } = {},
): Promise<void | "not-published"> {
  const state = await readState();
  if (!state) {
    throw new Error(
      "bitbucket-post-review: no state file; did bitbucket-prepare run?",
    );
  }
  if (!state.shouldRunReview) {
    console.log(
      `Review was skipped (${state.reason ?? "unknown"}); nothing to post.`,
    );
    return isBitbucketHosted() ? "not-published" : undefined;
  }
  if (state.validatorSkippedReason) {
    throw new Error(
      `bitbucket-post-review: Pass 1 did not produce valid review candidates ` +
        `(${state.validatorSkippedReason}); nothing was validated or posted.`,
    );
  }
  if (!state.target) {
    throw new Error(
      "bitbucket-post-review: state is missing the pull request target",
    );
  }

  const hosted = isBitbucketHosted();
  if (hosted && !state.reviewConfig)
    throw new IncompletePreparationError(
      "Missing or incomplete hosted review settings.",
    );
  // A hosted run passes its own copies of what the session wrote and of
  // the diff prepare fetched, kept where the session cannot write. Any
  // other run reads the paths prepare saved.
  const validatedPath =
    (hosted && process.env.REVIEW_VALIDATED_PATH) ||
    (state.validatedPath ?? validatedFilePath());
  const diffPath = (hosted && process.env.REVIEW_DIFF_PATH) || state.diffPath;
  let raw: string;
  try {
    raw = await fs.readFile(validatedPath, "utf8");
  } catch {
    if (hosted) {
      throw new InvalidValidatedReviewError(
        "could not read the validated review.",
      );
    }
    throw new Error(
      `bitbucket-post-review: Pass 2 did not write ${validatedPath}; ` +
        "refusing to report a successful review with no posted findings.",
    );
  }
  const parsed = hosted
    ? parseHostedValidatedReview(raw, {
        candidateCount: await candidateCount(),
        headSha: state.headSha ?? "",
      })
    : parseValidatedReview(raw);
  console.log(
    `Validated review: ${parsed.approvedCount} approved, ${parsed.rejectedCount} rejected, ` +
      `${parsed.skipped.length} unusable.`,
  );

  // A hosted run's settings, as prepare resolved them.
  const config = hosted ? state.reviewConfig : null;
  const approved = config
    ? parsed.approved.filter((comment, index) => {
        // Hosted approvals all have anchors, so findings and comments align.
        const reason = droppedReason(
          comment.path,
          parsed.findings[index]!,
          config,
        );
        if (reason)
          console.log(`Not posting a finding on ${comment.path}: ${reason}.`);
        return !reason;
      })
    : parsed.approved;

  // The diff artifact from prepare is exactly what the passes reviewed.
  let index: Map<string, FileLineIndex> | null = null;
  if (diffPath && (!hosted || approved.length > 0)) {
    try {
      index = buildUnifiedDiffIndex(await fs.readFile(diffPath, "utf8"));
    } catch (error) {
      console.warn(
        `Could not read the diff artifact; posting without a line index: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const ctx = parseBitbucketContext();
  const target = resolvePostTarget(state, ctx);
  const client = createBitbucketClient(target, resolveBitbucketAuth(), {
    ...options,
    hostedHead: ctx.hosted?.headSha,
  });
  const diffRefs =
    state.baseSha && state.headSha
      ? { fromHash: state.baseSha, toHash: state.headSha }
      : null;
  const inlineBlockedReason =
    !hosted && approved.length > 0 && !client.pinsAnchorsToCommits
      ? await headChangedReason(client, state.headSha)
      : null;
  if (inlineBlockedReason) console.warn(inlineBlockedReason);
  let result;
  try {
    if (ctx.hosted) {
      if (state.headSha?.toLowerCase() !== ctx.hosted.headSha)
        throw new ReviewHeadError(true);
      if (!approved.length)
        await checkReviewHead(client, target.prId, ctx.hosted.headSha);
    }
    result = await postReview({
      client,
      comments: approved,
      index,
      diffRefs,
      inlineBlockedReason,
    });
  } catch (error) {
    if (!(error instanceof ReviewHeadError)) throw error;
    // The launcher also receives the outcome independently of this write.
    await writeState({
      ...state,
      shouldRunReview: false,
      trackingCommentId: null,
      buildStatus: false,
      reason: error.moved ? "head-moved" : "head-unreadable",
    }).catch(() => {
      console.warn("Could not save the head check outcome.");
    });
    if (!error.moved) throw error;
    console.log("Skipping review: could not confirm the reviewed head.");
    return "not-published";
  }

  const results: ReviewPostResults = {
    ...(ctx.hosted && { headSha: ctx.hosted.headSha }),
    posted: result.posted,
    fallbackPosted: result.fallbackPosted,
    approved: parsed.approvedCount - (parsed.approved.length - approved.length),
    rejected: parsed.rejectedCount,
    failed: result.failures.length,
    skipped: parsed.skipped.length,
    summaryBody: parsed.summaryBody,
    failures: result.failures,
  };
  const resultsPath = postResultsFilePath();
  await fs.mkdir(path.dirname(resultsPath), { recursive: true });
  await fs.writeFile(resultsPath, JSON.stringify(results, null, 2));
  console.log(
    `Posted ${results.posted}/${approved.length} inline comments ` +
      `(${results.fallbackPosted} as regular comments) on PR #${state.prId}.`,
  );

  if (hosted && results.failed > 0) {
    throw new Error(
      `bitbucket-post-review: ${results.failed} of ${approved.length} approved findings could not be posted.`,
    );
  }
  if (
    approved.length > 0 &&
    results.posted === 0 &&
    results.fallbackPosted === 0
  ) {
    throw new Error(
      `bitbucket-post-review: all ${approved.length} approved comments failed to post. ` +
        `First error: ${results.failures[0]?.error ?? "unknown"}`,
    );
  }
}

if (import.meta.main) {
  run()
    .then((outcome) => {
      if (outcome === "not-published") process.exit(78);
    })
    .catch((error) => {
      if (
        isBitbucketHosted() &&
        (error instanceof ReviewHeadError ||
          error instanceof IncompletePreparationError)
      ) {
        console.error(error.message);
        process.exit(error instanceof ReviewHeadError ? 66 : 65);
      }
      if (isBitbucketHosted() && error instanceof InvalidValidatedReviewError) {
        console.error(
          "bitbucket-post-review failed: invalid hosted validator output.",
        );
        process.exit(65);
      }
      console.error(
        "bitbucket-post-review failed:",
        error instanceof Error ? error.message : error,
      );
      process.exit(1);
    });
}
