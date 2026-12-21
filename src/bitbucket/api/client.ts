import { BitbucketCloudClient } from "./cloud";
import { BitbucketDataCenterClient } from "./datacenter";
import type { BitbucketAuth } from "./http";
import type { BitbucketClient, BitbucketPullRequest } from "../types";

export class ReviewHeadError extends Error {
  constructor(
    readonly moved: boolean,
    cause?: unknown,
  ) {
    super(
      moved
        ? "The pull request head moved."
        : "Could not read the Bitbucket pull request head.",
      { cause },
    );
  }
}

export async function checkReviewHead(
  client: BitbucketClient,
  prId: number,
  expected: string,
  snapshot?: BitbucketPullRequest,
): Promise<void> {
  let pr: BitbucketPullRequest;
  try {
    if (!(client instanceof BitbucketCloudClient))
      throw new Error("Expected Bitbucket Cloud.");
    pr = snapshot ?? (await client.getPullRequest({ resolveBase: false }));
  } catch (error) {
    throw new ReviewHeadError(false, error);
  }
  const head = pr.headSha;
  if (
    pr.id !== prId ||
    typeof head !== "string" ||
    !/^(?:[a-f0-9]{12}|[a-f0-9]{40})$/i.test(head)
  ) {
    throw new ReviewHeadError(false);
  }
  // An unresolved Cloud abbreviation can disprove a match, never authorize a write.
  if (!expected.startsWith(head.toLowerCase())) throw new ReviewHeadError(true);
  if (head.length !== 40) throw new ReviewHeadError(false);
}

/** Repository coordinates, as persisted in the prepare state file. */
export type BitbucketTarget =
  | {
      variant: "cloud";
      apiUrl: string;
      workspace: string;
      repoSlug: string;
      prId: number;
    }
  | {
      variant: "datacenter";
      serverUrl: string;
      projectKey: string;
      repoSlug: string;
      prId: number;
    };

export function createBitbucketClient(
  target: BitbucketTarget,
  auth: BitbucketAuth,
  options: { retryDelayMs?: number; hostedHead?: string } = {},
): BitbucketClient {
  if (target.variant === "cloud") {
    const expected = options.hostedHead;
    const client: BitbucketCloudClient = new BitbucketCloudClient({
      ...target,
      auth,
      ...options,
      beforeWrite: expected
        ? () => checkReviewHead(client, target.prId, expected)
        : undefined,
    });
    return client;
  }
  return new BitbucketDataCenterClient({ ...target, auth, ...options });
}
