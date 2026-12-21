import { RetryHeadCheckError, type AzureDevopsClient } from "../api/client";
import { FULL_COMMIT_SHA } from "../../utils/git";
import { selectIteration } from "../data/review-artifacts";
import type {
  AdoIteration,
  AdoPullRequest,
  AdoPullRequestStatusState,
} from "../types";

export function reviewHead(pr: AdoPullRequest, iterations: AdoIteration[]) {
  // lastMergeSourceCommit can lag a push. Without iteration tracking,
  // however, iterations need not follow pushes at all.
  if (iterations.some((it) => !Number.isSafeInteger(it?.id) || it.id <= 0)) {
    throw new Error("Azure DevOps returned an invalid iteration.");
  }
  const head =
    pr.supportsIterations !== false &&
    iterations.some((it) => it.sourceRefCommit?.commitId != null)
      ? selectIteration(iterations, null).sourceRefCommit?.commitId
      : pr.lastMergeSourceCommit?.commitId;
  if (typeof head !== "string" || !FULL_COMMIT_SHA.test(head)) {
    throw new Error("Azure DevOps did not return a usable pull request head.");
  }
  return head.toLowerCase();
}

export async function readReviewHead(
  client: AzureDevopsClient,
  pullRequestId: number,
) {
  const pr = await client.getPullRequest(pullRequestId);
  if (pr?.pullRequestId !== pullRequestId) {
    throw new Error("Azure DevOps did not return the requested pull request.");
  }
  const iterations =
    pr.supportsIterations === false
      ? []
      : await client.listIterations(pullRequestId, { strict: true });
  return reviewHead(pr, iterations);
}

const DESCRIPTIONS: Record<AdoPullRequestStatusState, string> = {
  pending: "Droid is reviewing this pull request.",
  succeeded: "Droid finished reviewing this pull request.",
  failed: "Droid could not finish reviewing this pull request.",
};

/** Hosted runs report on the pull request under the status name they were given. */
export async function postReviewStatus(
  client: AzureDevopsClient,
  pullRequestId: number,
  status: {
    headSha: string;
    name: string;
    iterationId: number | null;
    targetUrl: string | null;
  },
  state: AdoPullRequestStatusState,
): Promise<boolean> {
  try {
    await client.createPullRequestStatus(
      pullRequestId,
      {
        state,
        description: DESCRIPTIONS[state],
        ...(status.targetUrl ? { targetUrl: status.targetUrl } : {}),
        context: { genre: "factory", name: status.name },
        ...(status.iterationId !== null
          ? { iterationId: status.iterationId }
          : {}),
      },
      async () =>
        (await readReviewHead(client, pullRequestId)) === status.headSha,
    );
    return true;
  } catch (error) {
    if (error instanceof RetryHeadCheckError && error.stale) return false;
    throw error;
  }
}
