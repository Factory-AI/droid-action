import type { Octokits } from "../api/client";
import {
  parseReviewErrorCode,
  ReviewOutputBudgetError,
  type ReviewErrorCode,
} from "../../core/review/render";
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

/**
 * Classifies non-CLI action errors (GitHub API status errors, budget errors,
 * or explicitly tagged errors) into a structured {@link ReviewErrorCode}.
 */
export function classifyActionErrorCode(
  error: unknown,
): ReviewErrorCode | undefined {
  if (error instanceof ReviewOutputBudgetError) {
    return error.errorCode;
  }
  if (error && typeof error === "object" && "errorCode" in error) {
    const explicit = parseReviewErrorCode(
      (error as { errorCode?: unknown }).errorCode,
    );
    if (explicit) return explicit;
  }
  if (error && typeof error === "object" && "status" in error) {
    const status = (error as { status?: unknown }).status;
    if (status === 429 || (status === 403 && isRateLimitError(error))) {
      return "rate_limit";
    }
    if (status === 401 || status === 403) {
      return "permission_denied";
    }
  }
  return undefined;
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

export async function createReviewCheck(options: {
  octokit: Octokits;
  owner: string;
  repo: string;
  head: string;
  runId?: string;
  runAttempt?: string;
  securityOnly?: boolean;
  enabled?: boolean;
  jobUrl?: string;
  warn: (message: string) => void;
}): Promise<{ id: number; appId?: number } | undefined> {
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
  if (response) return { id: response.data.id, appId: response.data.app?.id };
}

export function completedReviewMarker(
  prNumber: number,
  head: string,
  publisher: string,
) {
  return `<!-- droid-reviewed:v1 pr=${prNumber} head=${head} publisher=${encodeURIComponent(publisher.toLowerCase())} -->`;
}

type CheckPage<T> = { nodes: T[]; pageInfo: { hasNextPage: boolean } };

type ReviewHistoryPage = {
  pageInfo: { hasPreviousPage: boolean; startCursor: string | null };
  nodes: Array<{
    commit: {
      oid: string;
      checkSuites: CheckPage<{
        checkRuns: CheckPage<{ summary: string | null }>;
      }>;
    } | null;
  }>;
};

const reviewHistoryQuery = `query DroidReviewHistory(
  $owner: String!, $repo: String!, $prNumber: Int!,
  $appId: Int!, $checkName: String!, $before: String
) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $prNumber) {
      timelineItems(last: 50, before: $before, itemTypes: [PULL_REQUEST_COMMIT, HEAD_REF_FORCE_PUSHED_EVENT]) {
        pageInfo { hasPreviousPage startCursor }
        nodes {
          ... on PullRequestCommit { commit { ...reviewChecks } }
          ... on HeadRefForcePushedEvent { commit: beforeCommit { ...reviewChecks } }
        }
      }
    }
  }
}
fragment reviewChecks on Commit {
  oid
  checkSuites(first: 5, filterBy: {appId: $appId, checkName: $checkName}) {
    pageInfo { hasNextPage }
    nodes {
      checkRuns(first: 10, filterBy: {checkName: $checkName, checkType: ALL, status: COMPLETED}) {
        pageInfo { hasNextPage }
        nodes { summary }
      }
    }
  }
}`;

/** A check name alone is not proof of a review: another app or PR can share it. */
export async function previousReviewCheckHead(
  octokit: Octokits,
  target: {
    owner: string;
    repo: string;
    prNumber: number;
    securityOnly: boolean;
  },
  appId: number | undefined,
  publisher: string | undefined,
  warn: (message: string) => void,
): Promise<string | undefined> {
  if (!appId || !publisher) return undefined;
  const { owner, repo, prNumber } = target;
  const checkName = reviewCheckName(target.securityOnly);
  let before: string | undefined;
  for (;;) {
    const page: ReviewHistoryPage | undefined = await optionalGitHubOperation(
      async () => {
        const { repository } = await octokit.graphql<{
          repository: { pullRequest: { timelineItems: ReviewHistoryPage } };
        }>(reviewHistoryQuery, {
          owner,
          repo,
          prNumber,
          checkName,
          appId,
          before,
        });
        return repository.pullRequest.timelineItems;
      },
      warn,
    );
    if (!page) return undefined;
    for (const { commit } of page.nodes) {
      if (!commit) continue;
      const marker = completedReviewMarker(prNumber, commit.oid, publisher);
      if (
        commit.checkSuites.nodes.some((suite) =>
          suite.checkRuns.nodes.some((check) =>
            check.summary?.startsWith(marker),
          ),
        )
      )
        return commit.oid;
      const suites = commit.checkSuites;
      if (
        suites.pageInfo.hasNextPage ||
        suites.nodes.some((suite) => suite.checkRuns.pageInfo.hasNextPage)
      ) {
        // REST flattens all matching suites and runs into one paginated list.
        for (let index = 1; ; index++) {
          const result = await optionalGitHubOperation(
            () =>
              octokit.rest.checks.listForRef({
                owner,
                repo,
                ref: commit.oid,
                app_id: appId,
                check_name: checkName,
                status: "completed",
                filter: "all",
                per_page: 100,
                page: index,
              }),
            warn,
          );
          if (!result) break;
          if (
            result.data.check_runs.some((check) =>
              check.output.summary?.startsWith(marker),
            )
          )
            return commit.oid;
          if (
            index * 100 >= result.data.total_count ||
            !result.data.check_runs.length
          )
            break;
        }
      }
    }
    if (!page.pageInfo.hasPreviousPage || !page.pageInfo.startCursor)
      return undefined;
    before = page.pageInfo.startCursor;
  }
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
}): Promise<boolean> {
  if (!options.checkId) return false;
  const written = await optionalGitHubOperation(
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
  return written !== undefined;
}
