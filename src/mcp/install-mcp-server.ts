import * as core from "@actions/core";
import { existsSync } from "fs";
import path from "path";
import { GITHUB_API_URL, GITHUB_SERVER_URL } from "../github/api/config";
import type { GitHubContext } from "../github/context";
import { isEntityContext } from "../github/context";
import { DroidRunType } from "../run-type";
import { parsePrCommentKind } from "../github/operations/comments/common";
import { Octokit } from "@octokit/rest";

// Droid starts MCP servers in the repository checkout. Without these flags Bun
// would load bunfig.toml (including preload scripts) and .env files from it
// into a server process that holds a GitHub token.
export const BUN_RUN_ARGS = [
  "--config=/dev/null",
  "--env-file=/dev/null",
  "run",
] as const;

type PrepareConfigParams = {
  githubToken: string;
  owner: string;
  repo: string;
  droidCommentId?: string;
  runType: DroidRunType | null;
  allowedTools: string[];
  mode: "tag";
  context: GitHubContext;
  securityReportTarget?: {
    sourceRevision: string;
    branch: string;
    baseBranch: string;
    author: string;
  };
};

async function checkActionsReadPermission(
  token: string,
  owner: string,
  repo: string,
): Promise<boolean> {
  try {
    const client = new Octokit({ auth: token, baseUrl: GITHUB_API_URL });

    // Try to list workflow runs - this requires actions:read
    // We use per_page=1 to minimize the response size
    await client.actions.listWorkflowRunsForRepo({
      owner,
      repo,
      per_page: 1,
    });

    return true;
  } catch (error: any) {
    // Check if it's a permission error
    if (
      error.status === 403 &&
      error.message?.includes("Resource not accessible")
    ) {
      return false;
    }

    // For other errors (network issues, etc), log but don't fail
    core.debug(`Failed to check actions permission: ${error.message}`);
    return false;
  }
}

export async function prepareMcpTools(
  params: PrepareConfigParams,
): Promise<string> {
  const {
    githubToken,
    owner,
    repo,
    droidCommentId,
    runType,
    allowedTools,
    context,
    mode: _mode,
  } = params;
  try {
    const allowedToolsList = allowedTools || [];

    // GITHUB_ACTION_PATH points to either:
    // - The repo root when using the monolithic action (Factory-AI/droid-action@dev)
    // - A sub-action directory (e.g., review/) when using sub-actions
    // Detect which case by checking if src/ exists at the action path directly.
    const actionPath = process.env.GITHUB_ACTION_PATH || ".";
    const repoRoot = existsSync(path.join(actionPath, "src"))
      ? actionPath
      : path.resolve(actionPath, "..");

    const hasGitHubMcpTools = allowedToolsList.some((tool) =>
      tool.startsWith("github___"),
    );

    const hasInlineCommentTools = allowedToolsList.some((tool) =>
      tool.startsWith("github_inline_comment___"),
    );

    const hasGitHubPRTools = allowedToolsList.some((tool) =>
      tool.startsWith("github_pr___"),
    );

    // CI Steward runs on workflow_run, which is not an entity context, so the
    // pull request it is acting on arrives through the environment instead.
    const stewardPrNumber = process.env.STEWARD_PR_NUMBER;
    const isPullRequestRun =
      (isEntityContext(context) && context.isPR) || Boolean(stewardPrNumber);
    const pullRequestNumber =
      (isEntityContext(context) && context.isPR
        ? context.entityNumber?.toString()
        : undefined) ||
      stewardPrNumber ||
      "";
    const prCommentKind = parsePrCommentKind(process.env.DROID_PR_COMMENT_KIND);

    const baseMcpTools: { mcpServers: Record<string, unknown> } = {
      mcpServers: {},
    };

    baseMcpTools.mcpServers.github_comment = {
      command: "bun",
      args: [...BUN_RUN_ARGS, `${repoRoot}/src/mcp/github-comment-server.ts`],
      env: {
        GITHUB_TOKEN: githubToken,
        REPO_OWNER: owner,
        REPO_NAME: repo,
        ...(droidCommentId && { DROID_COMMENT_ID: droidCommentId }),
        ...(runType && { DROID_EXEC_RUN_TYPE: runType }),
        ...(prCommentKind && { DROID_PR_COMMENT_KIND: prCommentKind }),
        ...(stewardPrNumber && { STEWARD_PR_NUMBER: stewardPrNumber }),
        ...(process.env.STEWARD_RUN_ID && {
          STEWARD_RUN_ID: process.env.STEWARD_RUN_ID,
        }),
        ...(process.env.STEWARD_RUN_COUNT && {
          STEWARD_RUN_COUNT: process.env.STEWARD_RUN_COUNT,
        }),
        ...(process.env.STEWARD_RUN_SHA && {
          STEWARD_RUN_SHA: process.env.STEWARD_RUN_SHA,
        }),
        GITHUB_EVENT_NAME: process.env.GITHUB_EVENT_NAME || "",
        GITHUB_API_URL: GITHUB_API_URL,
      },
    };

    // Include inline comment server for PRs when requested via allowed tools
    if (isPullRequestRun && (hasGitHubMcpTools || hasInlineCommentTools)) {
      baseMcpTools.mcpServers.github_inline_comment = {
        command: "bun",
        args: [
          ...BUN_RUN_ARGS,
          `${repoRoot}/src/mcp/github-inline-comment-server.ts`,
        ],
        env: {
          GITHUB_TOKEN: githubToken,
          REPO_OWNER: owner,
          REPO_NAME: repo,
          PR_NUMBER: pullRequestNumber,
          ...(runType && { DROID_EXEC_RUN_TYPE: runType }),
          GITHUB_API_URL: GITHUB_API_URL,
        },
      };
    }

    const hasWorkflowToken = !!process.env.DEFAULT_WORKFLOW_TOKEN;
    const shouldIncludeCIServer = isPullRequestRun && hasWorkflowToken;

    if (shouldIncludeCIServer) {
      // Verify the token actually has actions:read permission
      const actuallyHasPermission = await checkActionsReadPermission(
        process.env.DEFAULT_WORKFLOW_TOKEN || "",
        owner,
        repo,
      );

      if (!actuallyHasPermission) {
        core.warning(
          "The github_ci MCP server requires 'actions: read' permission. " +
            "Please ensure your GitHub token has this permission. " +
            "See: https://docs.github.com/en/actions/security-guides/automatic-token-authentication#permissions-for-the-github_token",
        );
      }
      baseMcpTools.mcpServers.github_ci = {
        command: "bun",
        args: [...BUN_RUN_ARGS, `${repoRoot}/src/mcp/github-actions-server.ts`],
        env: {
          // Use workflow github token, not app token
          GITHUB_TOKEN: process.env.DEFAULT_WORKFLOW_TOKEN,
          REPO_OWNER: owner,
          REPO_NAME: repo,
          PR_NUMBER: pullRequestNumber,
          RUNNER_TEMP: process.env.RUNNER_TEMP || "/tmp",
        },
      };
    }

    const reportTarget =
      runType === DroidRunType.SecurityScan
        ? params.securityReportTarget
        : undefined;
    if (
      isEntityContext(context) &&
      hasGitHubPRTools &&
      (runType === DroidRunType.SecurityScan ? !!reportTarget : context.isPR)
    ) {
      baseMcpTools.mcpServers.github_pr = {
        command: "bun",
        args: [...BUN_RUN_ARGS, `${repoRoot}/src/mcp/github-pr-server.ts`],
        env: {
          GITHUB_TOKEN: githubToken,
          REPO_OWNER: owner,
          REPO_NAME: repo,
          PR_NUMBER: reportTarget ? "" : context.entityNumber?.toString() || "",
          ...(runType && { DROID_EXEC_RUN_TYPE: runType }),
          ...(reportTarget && {
            SECURITY_REPORT_SOURCE_REVISION: reportTarget.sourceRevision,
            SECURITY_REPORT_BRANCH: reportTarget.branch,
            SECURITY_REPORT_BASE_BRANCH: reportTarget.baseBranch,
            SECURITY_REPORT_AUTHOR: reportTarget.author,
            SECURITY_REPORT_ACTOR: context.actor,
            SECURITY_REPORT_TRIGGER_NUMBER: context.entityNumber.toString(),
            ...(context.inputs.reviewConfig?.review_labels === "blocking" && {
              SECURITY_REPORT_LABELS: "blocking",
            }),
          }),
        },
      };
    }

    if (hasGitHubMcpTools) {
      baseMcpTools.mcpServers.github = {
        command: "docker",
        args: [
          "run",
          "-i",
          "--rm",
          "-e",
          "GITHUB_PERSONAL_ACCESS_TOKEN",
          "-e",
          "GITHUB_HOST",
          "ghcr.io/github/github-mcp-server:sha-23fa0dd", // https://github.com/github/github-mcp-server/releases/tag/v0.17.1
        ],
        env: {
          GITHUB_PERSONAL_ACCESS_TOKEN: githubToken,
          GITHUB_HOST: GITHUB_SERVER_URL,
        },
      };
    }

    // Return only our GitHub servers config
    // User's config will be passed as separate --mcp-config flags
    return JSON.stringify(baseMcpTools, null, 2);
  } catch (error) {
    core.setFailed(`Install MCP server failed with error: ${error}`);
    process.exit(1);
  }
}
