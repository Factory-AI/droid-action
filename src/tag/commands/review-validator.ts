import * as core from "@actions/core";
import type { GitHubContext } from "../../github/context";
import { isEntityContext } from "../../github/context";
import type { Octokits } from "../../github/api/client";
import { fetchPRBranchData } from "../../github/data/pr-fetcher";
import { fetchedForkHeadRef } from "../../github/data/pr-checkout";
import { loadReviewGuidelinesStoredForValidator } from "../../github/data/review-guidelines";
import { createPrompt } from "../../create-prompt";
import type { ReviewArtifacts } from "../../create-prompt/types";
import {
  normalizeDroidArgs,
  stripToolSelectionArgs,
} from "../../utils/parse-tools";
import type { PrepareResult } from "../../prepare/types";
import { generateReviewValidatorPrompt } from "../../create-prompt/templates/review-validator-prompt";
import { resolveReviewConfig } from "../../utils/review-depth";
import { applyModelPolicyFallback } from "../../utils/model-policy";
import { assertDroidRunType, DroidRunType } from "../../run-type";
import { githubReviewSessionTagArg } from "../../utils/review-session-tag";
import { authoritativeReviewTarget } from "../../github/operations/review-lifecycle";

export async function prepareReviewValidatorMode(options: {
  context: GitHubContext;
  octokit: Octokits;
  githubToken: string;
  trackingCommentId: number;
  runType?: DroidRunType;
}): Promise<PrepareResult & { validatorSuperseded?: true }> {
  const {
    context,
    octokit,
    trackingCommentId,
    runType = DroidRunType.Review,
  } = options;
  if (!isEntityContext(context) || !context.isPR) {
    throw new Error("review validator mode requires pull request context");
  }
  assertDroidRunType(runType, [
    DroidRunType.Default,
    DroidRunType.Review,
    DroidRunType.SecurityReview,
  ]);

  let preparedTarget: ReturnType<typeof authoritativeReviewTarget> | undefined;
  if (
    process.env.REVIEW_VALIDATOR_SKIP_OBSOLETE === "true" &&
    process.env.REVIEW_AUTOMATIC === "true" &&
    process.env.REVIEW_SECURITY_ONLY === "false" &&
    runType === DroidRunType.Review
  ) {
    try {
      preparedTarget = authoritativeReviewTarget();
    } catch {
      // Missing immutable metadata cannot authorize skipping existing work.
    }
  }

  const prData = await fetchPRBranchData({
    octokits: octokit,
    repository: {
      owner: context.repository.owner,
      repo: context.repository.repo,
    },
    prNumber: context.entityNumber,
  });

  const completeHead = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
  if (
    preparedTarget &&
    preparedTarget.owner === context.repository.owner &&
    preparedTarget.repo === context.repository.repo &&
    preparedTarget.prNumber === context.entityNumber &&
    completeHead.test(preparedTarget.head) &&
    typeof prData.headRefOid === "string" &&
    completeHead.test(prData.headRefOid) &&
    preparedTarget.head.toLowerCase() !== prData.headRefOid.toLowerCase()
  ) {
    const reason = "The live PR head no longer matches the prepared review.";
    core.notice(`${reason} Skipping the obsolete validator.`);
    return {
      commentId: trackingCommentId,
      branchInfo: {
        baseBranch: prData.baseRefName,
        droidBranch: prData.headRefName,
        currentBranch: prData.headRefName,
      },
      mcpTools: "",
      skipped: true,
      reason,
      validatorSuperseded: true,
    };
  }

  // The PR head (checked out, or fetched to a ref for a fork) and the review
  // artifacts (diff, comments, description) were prepared by the candidates
  // step earlier in this job. Reuse them from disk instead of recomputing.
  const tempDir = process.env.RUNNER_TEMP || "/tmp";
  const promptsDir = `${tempDir}/droid-prompts`;
  const reviewArtifacts: ReviewArtifacts = {
    diffPath: `${promptsDir}/pr.diff`,
    commentsPath: `${promptsDir}/existing_comments.json`,
    descriptionPath: `${promptsDir}/pr_description.txt`,
  };

  const reviewGuidelines = await loadReviewGuidelinesStoredForValidator({
    baseRef: prData.baseRefName,
    tempDir,
  });

  const includeSuggestions = process.env.INCLUDE_SUGGESTIONS !== "false";

  await createPrompt({
    githubContext: context,
    commentId: trackingCommentId,
    baseBranch: prData.baseRefName,
    droidBranch: prData.headRefName,
    prBranchData: {
      headRefName: prData.headRefName,
      headRefOid: prData.headRefOid,
      isFork: prData.isFork,
      headRevision: prData.isFork
        ? fetchedForkHeadRef(context.entityNumber)
        : "HEAD",
    },
    generatePrompt: generateReviewValidatorPrompt,
    reviewArtifacts,
    reviewGuidelines,
    includeSuggestions,
  });

  const rawUserArgs = process.env.DROID_ARGS || "";
  const normalizedUserArgs = stripToolSelectionArgs(
    normalizeDroidArgs(rawUserArgs),
  );

  // Pass 2 only writes review_validated.json; github-post-review.ts performs
  // the sole API write. Pass 2 gets no GitHub mutation tools, the action
  // steps that run it withhold GITHUB_TOKEN, and pass 1's MCP servers are
  // unregistered before it starts. It keeps `Execute` and runs as the job's
  // user, so this narrows what a prompt-injected diff can reach rather than
  // isolating it.
  const baseTools = [
    "Read",
    "Grep",
    "Glob",
    "LS",
    "Execute",
    "ApplyPatch",
    "Create",
    "Edit",
    "Skill",
  ];

  const allowedTools = Array.from(new Set(baseTools));
  const mcpTools = JSON.stringify({ mcpServers: {} });

  const droidArgParts: string[] = [];
  droidArgParts.push(`--enabled-tools "${allowedTools.join(",")}"`);
  droidArgParts.push(
    githubReviewSessionTagArg({ pass: "validator", runType, context }),
  );

  const { model, reasoningEffort, fallbackNote } =
    await applyModelPolicyFallback(
      resolveReviewConfig({
        reviewModel: process.env.REVIEW_MODEL?.trim(),
        reasoningEffort: process.env.REASONING_EFFORT?.trim(),
        reviewDepth: process.env.REVIEW_DEPTH?.trim(),
      }),
      { flowLabel: "code review", modelInputName: "review_model" },
    );

  if (model) {
    droidArgParts.push(`--model "${model}"`);
  }
  if (reasoningEffort) {
    droidArgParts.push(`--reasoning-effort "${reasoningEffort}"`);
  }
  if (fallbackNote) {
    core.setOutput("model_fallback_note", fallbackNote);
  }

  if (normalizedUserArgs) {
    droidArgParts.push(normalizedUserArgs);
  }

  core.setOutput("droid_args", droidArgParts.join(" ").trim());
  core.setOutput("mcp_tools", mcpTools);
  core.setOutput("review_pr_number", context.entityNumber.toString());
  core.setOutput("droid_comment_id", trackingCommentId.toString());

  return {
    commentId: trackingCommentId,
    branchInfo: {
      baseBranch: prData.baseRefName,
      droidBranch: prData.headRefName,
      currentBranch: prData.headRefName,
    },
    mcpTools,
  };
}
