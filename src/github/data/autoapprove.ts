import { z } from "zod";
import { AutoapproveError } from "../../core/autoapprove/types";
import { parseRetryAfterMs, retryWithBackoff } from "../../utils/retry";
import type { Octokits } from "../api/client";
import { isRateLimitError } from "../operations/review-checks";

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RETRY_AFTER_MS = 60_000;

const PullRequestSchema = z.object({
  title: z.string(),
  head: z.object({ sha: z.string() }),
  base: z.object({ sha: z.string() }),
});

function responseHeaders(error: Error): Record<string, unknown> | undefined {
  if (
    !("response" in error) ||
    typeof error.response !== "object" ||
    error.response === null
  ) {
    return undefined;
  }
  return (error.response as { headers?: Record<string, unknown> }).headers;
}

function retryWaitHintMs(error: Error): number | undefined {
  const headers = responseHeaders(error);
  if (!headers) return undefined;
  let retryAfterMs: number | undefined;
  const retryAfter = headers["retry-after"];
  if (typeof retryAfter === "string" || typeof retryAfter === "number") {
    retryAfterMs = parseRetryAfterMs(retryAfter);
  }
  let resetMs: number | undefined;
  if (String(headers["x-ratelimit-remaining"] ?? "").trim() === "0") {
    const reset = headers["x-ratelimit-reset"];
    if (typeof reset === "string" || typeof reset === "number") {
      const text = String(reset).trim();
      if (/^\d+$/u.test(text)) {
        resetMs = Math.max(0, Number(text) * 1000 - Date.now());
      }
    }
  }
  if (retryAfterMs !== undefined && resetMs !== undefined) {
    return Math.max(retryAfterMs, resetMs);
  }
  return retryAfterMs ?? resetMs;
}

function isSecondaryRateLimitWithoutHint(error: Error): boolean {
  if (!("status" in error)) return false;
  const status = Number(error.status);
  return (
    (status === 403 || status === 429) &&
    /secondary rate limit/i.test(error.message)
  );
}

/**
 * Reads the pull request facts Factory otherwise supplies, for an autoapprove
 * judge run offline. A request GitHub did not answer, or answered with a
 * server error or bounded rate limit, is made up to three times.
 */
export async function fetchPullRequestAutoapproveSummary({
  octokits,
  repository,
  prNumber,
}: {
  octokits: Octokits;
  repository: { owner: string; repo: string };
  prNumber: number;
}) {
  let data: unknown;
  try {
    ({ data } = await retryWithBackoff(
      () =>
        octokits.rest.pulls.get({
          owner: repository.owner,
          repo: repository.repo,
          pull_number: prNumber,
          request: { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
        }),
      {
        maxAttempts: 3,
        initialDelayMs: 1000,
        maxDelayMs: 4000,
        // Octokit reports a request that got no answer as a 500, and a
        // request that timed out with no status at all.
        shouldRetry: (error) => {
          if (!("status" in error)) return true;
          const status = Number(error.status);
          const retryable =
            status === 429 ||
            status >= 500 ||
            (status === 403 && isRateLimitError(error));
          if (!retryable) return false;
          const waitMs = retryWaitHintMs(error);
          return waitMs === undefined || waitMs <= MAX_RETRY_AFTER_MS;
        },
        retryDelayMs: (error, defaultDelayMs) => {
          const waitMs =
            retryWaitHintMs(error) ??
            (isSecondaryRateLimitWithoutHint(error)
              ? MAX_RETRY_AFTER_MS
              : undefined);
          return waitMs === undefined
            ? defaultDelayMs
            : Math.min(Math.max(waitMs, defaultDelayMs), MAX_RETRY_AFTER_MS);
        },
      },
    ));
  } catch (error) {
    throw new AutoapproveError(
      "pr_metadata_unavailable",
      `GitHub did not return ${repository.owner}/${repository.repo}#${prNumber}: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }
  const pullRequest = PullRequestSchema.parse(data);
  return {
    headSha: pullRequest.head.sha,
    baseSha: pullRequest.base.sha,
    pullRequest: {
      title: pullRequest.title,
    },
  };
}
