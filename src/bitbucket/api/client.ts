import { BitbucketCloudClient } from "./cloud";
import { BitbucketDataCenterClient } from "./datacenter";
import type { BitbucketAuth } from "./http";
import type { BitbucketClient, BitbucketPullRequest } from "../types";

export class ReviewHeadError extends Error {
  readonly moved: boolean;
  readonly closed: boolean;
  constructor(reason: boolean | "closed", cause?: unknown) {
    super(
      reason === "closed"
        ? "The pull request is no longer open."
        : reason
          ? "The pull request head moved."
          : "Could not read the Bitbucket pull request head.",
      { cause },
    );
    this.moved = reason === true;
    this.closed = reason === "closed";
  }
}

export async function checkReviewHead(
  client: BitbucketClient,
  prId: number,
  expected: string,
  snapshot?: BitbucketPullRequest,
  requireOpen = false,
): Promise<void> {
  if (
    !(client instanceof BitbucketCloudClient) ||
    !/^[a-f0-9]{40}$/i.test(expected)
  )
    throw new ReviewHeadError(false);
  const admitted = expected.toLowerCase();
  try {
    const pr =
      snapshot ?? (await client.getPullRequest({ resolveCommits: false }));
    if (pr.id !== prId) throw new ReviewHeadError(false);
    if (requireOpen && pr.state !== "OPEN") {
      if (
        pr.state === "MERGED" ||
        pr.state === "DECLINED" ||
        pr.state === "SUPERSEDED"
      )
        throw new ReviewHeadError("closed");
      throw new ReviewHeadError(false);
    }
    const head = pr.headSha?.toLowerCase();
    if (!head || !/^(?:[a-f0-9]{12}|[a-f0-9]{40})$/.test(head))
      throw new ReviewHeadError(false);
    // An abbreviation can disprove a match, never authorize a write.
    if (!admitted.startsWith(head)) throw new ReviewHeadError(true);
    if (head.length === 40) return;
    const full = (await client.getPullRequestHead(head))?.toLowerCase();
    if (!full || !/^[a-f0-9]{40}$/.test(full) || !full.startsWith(head))
      throw new ReviewHeadError(false);
    if (full !== admitted) throw new ReviewHeadError(true);
  } catch (error) {
    if (error instanceof ReviewHeadError) throw error;
    throw new ReviewHeadError(false, error);
  }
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
  options: {
    retryDelayMs?: number;
    hostedHead?: string;
    requireOpen?: boolean;
  } = {},
): BitbucketClient {
  if (target.variant === "cloud") {
    const expected = options.hostedHead;
    const client: BitbucketCloudClient = new BitbucketCloudClient({
      ...target,
      auth,
      ...options,
      beforeWrite: expected
        ? () =>
            checkReviewHead(
              client,
              target.prId,
              expected,
              undefined,
              options.requireOpen,
            )
        : undefined,
    });
    return client;
  }
  return new BitbucketDataCenterClient({ ...target, auth, ...options });
}
