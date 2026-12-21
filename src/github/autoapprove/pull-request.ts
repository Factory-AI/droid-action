import { z } from "zod";
import { AutoapproveError } from "../../core/autoapprove/types";
import { retryWithBackoff } from "../../utils/retry";
import type { Octokits } from "../api/client";

const REQUEST_TIMEOUT_MS = 30_000;

const RepositorySchema = z.object({
  id: z.number().int().positive().optional(),
  full_name: z.string().min(1).optional(),
});
const RefSchema = z.object({ repo: RepositorySchema.nullish() });
const EventPullRequestSchema = z.object({
  pull_request: z.object({
    number: z.number(),
    head: RefSchema,
    base: RefSchema.optional(),
  }),
});

type Repository = z.infer<typeof RepositorySchema> | null | undefined;

function headOrigin(head: Repository, base: Repository, repo: string) {
  // GitHub sends null for a deleted fork. Missing fields on an abbreviated
  // webhook are different: assess must get the full record from GitHub.
  if (head === null) return "fork";
  const name = repo.toLowerCase();
  if (
    (head?.full_name && head.full_name.toLowerCase() !== name) ||
    (base?.full_name && base.full_name.toLowerCase() !== name)
  )
    return "fork";
  if (head?.id && base?.id) return head.id === base.id ? "same" : "fork";
  if (head?.full_name && base?.full_name) return "same";
  return "unknown";
}

export function isForkEvent(event: unknown, pr: number, repo: string): boolean {
  const pull = EventPullRequestSchema.safeParse(event).data?.pull_request;
  return (
    pull?.number === pr &&
    headOrigin(pull.head.repo, pull.base?.repo, repo) === "fork"
  );
}

const CommitRefSchema = RefSchema.extend({ sha: z.string() });
const PullRequestSchema = z.object({
  title: z.string(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  changed_files: z.number().int().nonnegative(),
  head: CommitRefSchema,
  base: CommitRefSchema,
});

/**
 * Verifies the head repository independently of Factory and reads the PR
 * facts needed for an offline judgment.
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
        shouldRetry: (error) =>
          !("status" in error) || Number(error.status) >= 500,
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
  const pullRequest = PullRequestSchema.safeParse(data).data;
  const origin = headOrigin(
    pullRequest?.head.repo,
    pullRequest?.base.repo,
    `${repository.owner}/${repository.repo}`,
  );
  if (origin === "fork") {
    throw new AutoapproveError(
      "cross_repository_head",
      "Refusing to judge a fork or deleted pull request head",
    );
  }
  if (!pullRequest || origin !== "same") {
    throw new AutoapproveError(
      "pr_metadata_unavailable",
      "Could not verify that the pull request head belongs to the base repository",
    );
  }
  return {
    headSha: pullRequest.head.sha,
    baseSha: pullRequest.base.sha,
    pullRequest: {
      title: pullRequest.title,
      additions: pullRequest.additions,
      deletions: pullRequest.deletions,
      changedFiles: pullRequest.changed_files,
    },
  };
}
