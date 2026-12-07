import type { Octokits } from "../api/client";
import type {
  ReviewFinding,
  ReviewSeverity,
} from "../../core/review/validated/types";
import { retryWithBackoff } from "../../utils/retry";
import {
  DEFAULT_REVIEW_CHECK_NAME,
  DEFAULT_SECURITY_REVIEW_CHECK_NAME,
  reviewCheckNameFromEnvironment,
} from "../../core/review/config";

export type ReviewCheckConclusion = "success" | "neutral" | "failure";
export type ReviewCheckPolicy = {
  failOnSeverity?: string;
  securityBlockOnCritical?: boolean;
  securityBlockOnHigh?: boolean;
};

export function reviewCheckConclusion(
  findings: ReviewFinding[],
  policy: ReviewCheckPolicy = {},
  failed = false,
): ReviewCheckConclusion {
  // In Actions the failed job shows the failure beside a neutral check;
  // github/run-review.sh has no such job, so the check has to show it.
  if (failed)
    return process.env.FACTORY_AUTOMATION === "true" ? "failure" : "neutral";
  const rank: Record<ReviewSeverity, number> = { P0: 0, P1: 1, P2: 2 };
  const threshold = policy.failOnSeverity?.toUpperCase();
  const open = findings.filter(
    (finding) => finding.state !== "resolved" && finding.state !== "dismissed",
  );
  const blocking = open.some((finding) => {
    if (
      (threshold === "P0" || threshold === "P1" || threshold === "P2") &&
      rank[finding.severity] <= rank[threshold]
    )
      return true;
    if (!finding.security) return false;
    const securitySeverity = finding.securitySeverity;
    return (
      (policy.securityBlockOnCritical !== false &&
        securitySeverity === "critical") ||
      (policy.securityBlockOnHigh === true &&
        (securitySeverity === "critical" || securitySeverity === "high"))
    );
  });
  return blocking ? "failure" : open.length > 0 ? "neutral" : "success";
}

export function isPermissionError(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("status" in error)) return false;
  if (error.status === 401 || error.status === 404) return true;
  return error.status === 403 && !isRateLimitError(error);
}

// GitHub returns 403 (not just 429) for primary and secondary rate limits:
// https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api#exceeding-the-rate-limit
function isRateLimitError(error: object): boolean {
  const { message, response } = error as {
    message?: unknown;
    response?: { headers?: Record<string, unknown> };
  };
  return (
    response?.headers?.["x-ratelimit-remaining"] === "0" ||
    response?.headers?.["retry-after"] !== undefined ||
    /rate limit/i.test(String(message))
  );
}

/** A shared per-run callback deduplicates warnings across checks, reactions, and threads. */
export async function optionalGitHubOperation<T>(
  operation: () => Promise<T>,
  warn: (message: string) => void,
  maxAttempts = 3,
): Promise<T | undefined> {
  try {
    return await retryWithBackoff(operation, {
      maxAttempts,
      initialDelayMs: 250,
      maxDelayMs: 1000,
      shouldRetry: (error) => !isPermissionError(error),
    });
  } catch {
    warn(
      "Droid could not update all review metadata. Check token permissions (checks: write and pull-requests: write). The review result is unchanged.",
    );
    return undefined;
  }
}

export function reviewCheckName(securityOnly?: boolean): string {
  return (
    reviewCheckNameFromEnvironment() ??
    (securityOnly
      ? DEFAULT_SECURITY_REVIEW_CHECK_NAME
      : DEFAULT_REVIEW_CHECK_NAME)
  );
}

/**
 * Whether `head` has a check named like this run's other than `exceptId`,
 * completed or not. Not knowing counts as yes, so a skipped run never hides a
 * check it could not see.
 */
export async function hasOtherReviewCheck(options: {
  octokit: Octokits;
  owner: string;
  repo: string;
  head: string;
  securityOnly?: boolean;
  exceptId?: number;
  warn: (message: string) => void;
}): Promise<boolean> {
  try {
    const { data } = await options.octokit.rest.checks.listForRef({
      owner: options.owner,
      repo: options.repo,
      ref: options.head,
      check_name: reviewCheckName(options.securityOnly),
      filter: "all",
      per_page: 100,
    });
    return data.check_runs.some((check) => check.id !== options.exceptId);
  } catch {
    options.warn(
      "Droid could not list this commit's checks, so the skipped review left them as they were.",
    );
    return true;
  }
}

export function reviewCheckExternalId(
  runId = process.env.GITHUB_RUN_ID,
  runAttempt = process.env.GITHUB_RUN_ATTEMPT || "1",
): string | undefined {
  return runId ? `${runId}:${runAttempt}` : undefined;
}

/**
 * Adopts an open review check that a hosted trigger already queued for this
 * run (`FACTORY_AUTOMATION=true`), matched by `name` and `external_id`, so
 * droid-action updates it in place instead of creating a duplicate. Returns
 * `undefined` when none is open or listing fails.
 */
export async function adoptReviewCheck(options: {
  octokit: Octokits;
  owner: string;
  repo: string;
  head: string;
  runId?: string;
  runAttempt?: string;
  securityOnly?: boolean;
}): Promise<number | undefined> {
  if (process.env.FACTORY_AUTOMATION !== "true") return undefined;
  const externalId = reviewCheckExternalId(options.runId, options.runAttempt);
  if (!externalId) return undefined;
  try {
    const checkName = reviewCheckName(options.securityOnly);
    const { data } = await options.octokit.rest.checks.listForRef({
      owner: options.owner,
      repo: options.repo,
      ref: options.head,
      check_name: checkName,
      filter: "all",
      per_page: 100,
    });
    const existing = data.check_runs.find(
      (check) =>
        check.name === checkName &&
        check.external_id === externalId &&
        check.status !== "completed",
    );
    return existing?.id;
  } catch {
    return undefined;
  }
}

export async function createReviewCheck(options: {
  octokit: Octokits;
  owner: string;
  repo: string;
  head: string;
  runId?: string;
  runAttempt?: string;
  securityOnly?: boolean;
  enabled?: boolean;
  adopt?: boolean;
  jobUrl?: string;
  warn: (message: string) => void;
}): Promise<number | undefined> {
  if (options.adopt !== false) {
    const adopted = await adoptReviewCheck(options);
    if (adopted !== undefined) return adopted;
  }
  if (options.enabled === false) return undefined;
  const externalId = reviewCheckExternalId(options.runId, options.runAttempt);
  if (!externalId) {
    options.warn(
      "Droid could not bind a check to this workflow run; no check was created.",
    );
    return undefined;
  }
  const response = await optionalGitHubOperation(
    () =>
      options.octokit.rest.checks.create({
        owner: options.owner,
        repo: options.repo,
        name: reviewCheckName(options.securityOnly),
        head_sha: options.head,
        external_id: externalId,
        status: "queued",
        ...(options.jobUrl ? { details_url: options.jobUrl } : {}),
        output: {
          title: "Queued…",
          summary: "Droid is waiting to gather PR context.",
        },
      }),
    () =>
      options.warn(
        "Droid could not confirm check creation. It may have succeeded remotely; creation was not retried and no unrelated check will be adopted.",
      ),
    1,
  );
  return response?.data.id;
}

export async function updateReviewCheck(options: {
  octokit: Octokits;
  owner: string;
  repo: string;
  checkId?: number;
  status: "in_progress" | "completed";
  conclusion?: ReviewCheckConclusion;
  title: string;
  summary: string;
  text?: string;
  jobUrl?: string;
  warn: (message: string) => void;
}): Promise<void> {
  if (!options.checkId) return;
  await optionalGitHubOperation(
    () =>
      options.octokit.rest.checks.update({
        owner: options.owner,
        repo: options.repo,
        check_run_id: options.checkId!,
        status: options.status,
        ...(options.jobUrl ? { details_url: options.jobUrl } : {}),
        ...(options.status === "completed"
          ? {
              conclusion: options.conclusion ?? "neutral",
              completed_at: new Date().toISOString(),
            }
          : {}),
        output: {
          title: options.title,
          summary: options.summary || "Droid Review",
          ...(options.text ? { text: options.text } : {}),
        },
      }),
    options.warn,
  );
}
