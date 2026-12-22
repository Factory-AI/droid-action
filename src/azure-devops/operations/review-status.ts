import {
  ReviewHeadCheckError,
  type AzureDevopsClient,
  type AzureDevopsClientOptions,
} from "../api/client";
import { isAzureDevopsHosted } from "../token";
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

export function reviewHeadCheck(
  env: NodeJS.ProcessEnv,
  preparedHead: string | null | undefined,
  { requireActive = false }: { requireActive?: boolean } = {},
): AzureDevopsClientOptions["checkHead"] {
  if (!isAzureDevopsHosted(env)) return null;
  const admitted = env.AZURE_DEVOPS_HEAD_SHA?.toLowerCase();
  return async (client, pullRequestId) =>
    !!admitted &&
    preparedHead?.toLowerCase() === admitted &&
    (await readReviewHead(client, pullRequestId, requireActive)) === admitted;
}

async function readReviewHead(
  client: AzureDevopsClient,
  pullRequestId: number,
  requireActive: boolean,
) {
  const pr = await client.getPullRequest(pullRequestId);
  if (pr?.pullRequestId !== pullRequestId || (requireActive && !pr.status)) {
    throw new Error("Azure DevOps did not return the requested pull request.");
  }
  if (requireActive && pr.status !== "active") return null;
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
    name: string;
    iterationId: number | null;
    targetUrl: string | null;
  },
  state: AdoPullRequestStatusState,
): Promise<boolean> {
  try {
    await client.createPullRequestStatus(pullRequestId, {
      state,
      description: DESCRIPTIONS[state],
      ...(status.targetUrl ? { targetUrl: status.targetUrl } : {}),
      context: { genre: "factory", name: status.name },
      ...(status.iterationId !== null
        ? { iterationId: status.iterationId }
        : {}),
    });
    return true;
  } catch (error) {
    if (error instanceof ReviewHeadCheckError && error.stale) return false;
    throw error;
  }
}
