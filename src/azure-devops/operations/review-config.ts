import {
  parseReviewConfigYaml,
  resolveReviewUxConfig,
  reviewInputsFromEnvironment,
  REVIEW_CONFIG_PATH,
  type ReviewUxConfig,
} from "../../core/review/config";
import { FULL_COMMIT_SHA } from "../../utils/git";
import type { AzureDevopsClient } from "../api/client";
import { shortRefName } from "../context";
import type { AdoPullRequest } from "../types";

/** Git paths use slash separators. A backslash is a literal filename character. */
export function shouldIgnoreGitPath(
  filePath: string,
  config: ReviewUxConfig,
): boolean {
  return config.review_ignore_paths.some((pattern) =>
    new Bun.Glob(pattern).match(filePath),
  );
}

/**
 * Configuration is read through the API at the target branch's commit, never
 * from the checkout, which holds the change under review.
 */
export async function loadAzureDevopsReviewConfig(
  client: AzureDevopsClient,
  pr: AdoPullRequest,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ReviewUxConfig> {
  const branch = shortRefName(pr.targetRefName);
  const commitId = branch ? await client.getBranchCommitId(branch) : null;
  if (!commitId || !FULL_COMMIT_SHA.test(commitId)) {
    throw new Error(
      `Cannot determine the commit of target branch ${JSON.stringify(branch)} for ${REVIEW_CONFIG_PATH}`,
    );
  }
  let fileConfig: Record<string, unknown> = {};
  const item = await client.getItemAtCommit(REVIEW_CONFIG_PATH, commitId);
  if (item) {
    if (item.gitObjectType !== "blob" || item.isSymLink) {
      throw new Error(
        `${REVIEW_CONFIG_PATH} must be a regular file on the target branch, not a symlink or submodule`,
      );
    }
    if (typeof item.content !== "string") {
      throw new Error("Azure DevOps returned no configuration content.");
    }
    fileConfig = parseReviewConfigYaml(item.content);
  }
  const inputs = reviewInputsFromEnvironment(env);
  // Hosted admission is separate from the repository's security default.
  delete inputs.automatic_review;
  // Azure's flag inputs are case-insensitive; shared config is strict.
  for (const key of [
    "automatic_security_review",
    "review_drafts",
    "security_block_on_critical",
    "security_block_on_high",
  ]) {
    inputs[key] = inputs[key]?.toLowerCase();
  }
  return resolveReviewUxConfig({ fileConfig, inputs });
}
