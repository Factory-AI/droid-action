import { BitbucketCloudClient } from "./cloud";
import { BitbucketDataCenterClient } from "./datacenter";
import type { BitbucketAuth } from "./http";
import type { BitbucketClient } from "../types";
import { checkReviewHead } from "../operations/review-head";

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
