import {
  MAX_REVIEW_CONFIG_BYTES,
  parseReviewConfigYaml,
  resolveReviewUxConfig,
  reviewInputsFromEnvironment,
  ReviewConfigError,
  REVIEW_CONFIG_PATH,
  type ReviewUxConfig,
} from "../../core/review/config";
import type { BitbucketCloudClient } from "../api/cloud";

/**
 * The review settings of a hosted run: defaults, then the target branch's
 * `.factory/review.yaml`, then the automation's settings from the
 * environment. The file is read at the target branch's commit through the
 * API, never from the checkout, which holds the change under review.
 */
export async function loadBitbucketReviewConfig(
  client: BitbucketCloudClient,
  targetBranch: string,
): Promise<ReviewUxConfig> {
  const sha = await client.getBranchHead(targetBranch);
  if (!sha || !/^[0-9a-f]{40}$/i.test(sha)) {
    throw new Error(
      `Cannot determine the commit of target branch ${targetBranch} to read ${REVIEW_CONFIG_PATH} from.`,
    );
  }
  let fileConfig: Record<string, unknown> = {};
  const meta = await client.getFileMeta(REVIEW_CONFIG_PATH, sha);
  if (meta) {
    if (
      meta.type !== "commit_file" ||
      meta.attributes.includes("link") ||
      meta.attributes.includes("subrepository")
    ) {
      throw new ReviewConfigError(
        "it must be a regular file on the target branch, not a symlink, submodule or directory",
      );
    }
    if (meta.size !== undefined && meta.size > MAX_REVIEW_CONFIG_BYTES)
      throw new ReviewConfigError("file exceeds 64 KiB");
    const raw = await client.getFileAtRef(REVIEW_CONFIG_PATH, sha);
    if (raw === null) {
      throw new ReviewConfigError("the file's contents could not be read");
    }
    fileConfig = parseReviewConfigYaml(raw);
  }
  return resolveReviewUxConfig({
    // Hosted runs review automatically unless the file or the automation
    // turns it off. Security review runs only when asked; the schema would
    // otherwise follow automatic_review.
    fileConfig: {
      automatic_review: true,
      automatic_security_review: false,
      ...fileConfig,
    },
    inputs: reviewInputsFromEnvironment(),
  });
}
