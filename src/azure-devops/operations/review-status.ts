import type { AzureDevopsClient } from "../api/client";
import type { AdoPullRequestStatusState } from "../types";

const DESCRIPTIONS: Record<AdoPullRequestStatusState, string> = {
  pending: "Droid is reviewing this pull request.",
  succeeded: "Droid finished reviewing this pull request.",
  failed: "Droid could not finish reviewing this pull request.",
};

/** Hosted runs report on the pull request under the status name they were given. */
export function postReviewStatus(
  client: AzureDevopsClient,
  pullRequestId: number,
  status: {
    name: string;
    iterationId: number | null;
    targetUrl: string | null;
  },
  state: AdoPullRequestStatusState,
): Promise<unknown> {
  return client.createPullRequestStatus(pullRequestId, {
    state,
    description: DESCRIPTIONS[state],
    ...(status.targetUrl ? { targetUrl: status.targetUrl } : {}),
    context: { genre: "factory", name: status.name },
    ...(status.iterationId !== null ? { iterationId: status.iterationId } : {}),
  });
}
