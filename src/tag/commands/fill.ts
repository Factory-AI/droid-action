import * as core from "@actions/core";
import type { GitHubContext } from "../../github/context";
import { fetchPRBranchData } from "../../github/data/pr-fetcher";
import { generateFillPrompt } from "../../create-prompt/templates/fill-prompt";
import { createPrompt } from "../../create-prompt";
import { prepareMcpTools } from "../../mcp/install-mcp-server";
import { createInitialComment } from "../../github/operations/comments/create-initial";
import { normalizeDroidArgs, parseAllowedTools } from "../../utils/parse-tools";
import { isEntityContext } from "../../github/context";
import type { Octokits } from "../../github/api/client";
import type { PrepareResult } from "../../prepare/types";
import { applyModelPolicyFallback } from "../../utils/model-policy";
import { assertDroidRunType, DroidRunType } from "../../run-type";
import { fetchAndStoreFillComments } from "../../github/data/review-artifacts";

type FillCommandOptions = {
  context: GitHubContext;
  octokit: Octokits;
  githubToken: string;
  trackingCommentId?: number;
  runType?: DroidRunType | null;
};

export async function prepareFillMode({
  context,
  octokit,
  githubToken,
  trackingCommentId,
  runType = DroidRunType.Fill,
}: FillCommandOptions): Promise<PrepareResult> {
  if (!isEntityContext(context)) {
    throw new Error("Fill command requires an entity event context");
  }

  if (!context.isPR) {
    throw new Error("Fill command is only supported on pull requests");
  }
  assertDroidRunType(runType, DroidRunType.Fill);

  const commentId =
    trackingCommentId ??
    (await createInitialComment(octokit.rest, context, "default", runType)).id;

  const prData = await fetchPRBranchData({
    octokits: octokit,
    repository: context.repository,
    prNumber: context.entityNumber,
  });

  const branchInfo = {
    baseBranch: prData.baseRefName,
    droidBranch: undefined,
    currentBranch: prData.headRefName,
  };
  const commentsPath = await fetchAndStoreFillComments(
    octokit,
    context.repository.owner,
    context.repository.repo,
    context.entityNumber,
    process.env.RUNNER_TEMP || "/tmp",
  );

  await createPrompt({
    githubContext: context,
    commentId,
    baseBranch: branchInfo.baseBranch,
    droidBranch: branchInfo.droidBranch,
    prBranchData: {
      headRefName: prData.headRefName,
      headRefOid: prData.headRefOid,
    },
    generatePrompt: (prepared) =>
      generateFillPrompt(prepared, undefined, commentsPath),
  });
  const rawUserArgs = process.env.DROID_ARGS || "";
  const normalizedUserArgs = normalizeDroidArgs(rawUserArgs);
  const userAllowedMCPTools = parseAllowedTools(normalizedUserArgs).filter(
    (tool) => tool.startsWith("github_") && tool.includes("___"),
  );

  const baseTools = [
    "Read",
    "Grep",
    "Glob",
    "LS",
    "Execute",
    "github_comment___update_droid_comment",
    "github_pr___update_pr_description",
  ];

  const allowedTools = Array.from(
    new Set([...baseTools, ...userAllowedMCPTools]),
  );

  const mcpTools = await prepareMcpTools({
    githubToken,
    owner: context.repository.owner,
    repo: context.repository.repo,
    droidCommentId: commentId.toString(),
    runType,
    allowedTools,
    mode: "tag",
    context,
  });

  const droidArgParts: string[] = [];
  droidArgParts.push(`--enabled-tools "${allowedTools.join(",")}"`);
  droidArgParts.push('--tag "droid-fill"');

  // Add model override if specified
  const { model: fillModel, fallbackNote } = await applyModelPolicyFallback(
    { model: process.env.FILL_MODEL?.trim() },
    { flowLabel: "PR description fill", modelInputName: "fill_model" },
  );
  if (fillModel) {
    droidArgParts.push(`--model "${fillModel}"`);
  }
  if (fallbackNote) {
    core.setOutput("model_fallback_note", fallbackNote);
  }

  if (normalizedUserArgs) {
    droidArgParts.push(normalizedUserArgs);
  }

  core.setOutput("droid_args", droidArgParts.join(" ").trim());
  core.setOutput("mcp_tools", mcpTools);

  return {
    commentId,
    branchInfo,
    mcpTools,
  };
}
