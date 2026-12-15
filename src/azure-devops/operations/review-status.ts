import type { AzureDevopsClient } from "../api/client";
import type { AzureDevopsPrepareState } from "../paths";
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
  status: NonNullable<AzureDevopsPrepareState["reviewStatus"]>,
  state: AdoPullRequestStatusState,
): Promise<unknown> {
  return client.createPullRequestStatus(pullRequestId, {
    state,
    description: DESCRIPTIONS[state],
    ...(status.targetUrl ? { targetUrl: status.targetUrl } : {}),
    context: { genre: "factory", name: status.name },
    iterationId: status.iterationId,
  });
}
