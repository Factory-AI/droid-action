/**
 * GitLab Pass-2 (validator) and single-pass review prompt adapters.
 *
 * Delegates to the platform-agnostic builder in
 * `src/core/review/prompts/validator.ts` after mapping the GitLab
 * context shape onto the shared `ReviewPromptContext`.
 *
 * GitLab uses `postingMode: "file"`: the review writes the validated JSON and
 * stops there. `src/entrypoints/gitlab-post-review.ts` posts the approved
 * findings through the GitLab REST API afterwards, so no pass is ever
 * given a tool that can write to the MR.
 */

import { generateFinalReviewPrompt } from "../../core/review/prompts/validator";
import type { ReviewPromptContext } from "../../core/review/prompts/types";
import { GITLAB_TERMINOLOGY } from "./terminology";
import type { GitlabReviewPromptContext } from "./types";

function gitlabFinalReviewContext(
  ctx: GitlabReviewPromptContext,
): ReviewPromptContext {
  return {
    reviewSettings: ctx.reviewSettings,
    priorFindingsPath: ctx.priorFindingsPath,
    terminology: GITLAB_TERMINOLOGY,
    postingMode: "file",
    entityNumber: ctx.mrIid,
    repoOrProject: ctx.projectPath,
    headRef: ctx.sourceBranch,
    headSha: ctx.headSha,
    baseRef: ctx.targetBranch,
    diffPath: ctx.diffPath,
    commentsPath: ctx.commentsPath,
    descriptionPath: ctx.descriptionPath,
    candidatesPath: ctx.candidatesPath,
    validatedPath: ctx.validatedPath,
    includeSuggestions: ctx.includeSuggestions,
    securityReviewEnabled: ctx.securityReviewEnabled,
    repoGuidelines: ctx.repoGuidelines,
  };
}

export function generateGitlabReviewValidatorPrompt(
  ctx: GitlabReviewPromptContext,
): string {
  return generateFinalReviewPrompt(gitlabFinalReviewContext(ctx), "validator");
}

export function generateGitlabSinglePassReviewPrompt(
  ctx: GitlabReviewPromptContext,
): string {
  return generateFinalReviewPrompt(gitlabFinalReviewContext(ctx), "full");
}
