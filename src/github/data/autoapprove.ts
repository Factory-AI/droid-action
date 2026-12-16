import { z } from "zod";
import { AutoapproveError } from "../../core/autoapprove/types";
import { retryWithBackoff } from "../../utils/retry";
import type { Octokits } from "../api/client";

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RETRY_AFTER_MS = 60_000;

const PullRequestSchema = z.object({
  title: z.string(),
  head: z.object({ sha: z.string() }),
  base: z.object({ sha: z.string() }),
});

function retryAfterMs(error: Error): number | undefined {
  const response =
    "response" in error &&
    typeof error.response === "object" &&
    error.response !== null
      ? (error.response as { headers?: Record<string, unknown> })
      : undefined;
  const raw = response?.headers?.["retry-after"];
  if (typeof raw !== "string" && typeof raw !== "number") return undefined;
  const text = String(raw).trim();
  if (!text) return undefined;
  if (/^\d+$/u.test(text)) return Number(text) * 1000;
  const dateMs = Date.parse(text);
  if (Number.isNaN(dateMs)) return undefined;
  return Math.max(0, dateMs - Date.now());
}

/**
 * Reads the pull request facts Factory otherwise supplies, for an autoapprove
 * judge run offline. A request GitHub did not answer, or answered with a
 * server error or bounded 429 rate limit, is made up to three times.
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
          if (status === 429) {
            const waitMs = retryAfterMs(error);
            return waitMs === undefined || waitMs <= MAX_RETRY_AFTER_MS;
          }
          return status >= 500;
        },
        retryDelayMs: (error, defaultDelayMs) => {
          const waitMs = retryAfterMs(error);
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
