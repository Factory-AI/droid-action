import { FULL_COMMIT_SHA } from "../utils/git";
import { DEFAULT_REVIEW_CHECK_NAME } from "../core/review/config";
import { isAzureDevopsHosted, isUnexpandedMacro } from "./token";
import {
  detectHosting,
  normalizeCollectionUri,
  type AzureDevopsHosting,
} from "./api/config";

/**
 * Normalized view of the Azure Pipelines predefined variables a PR build
 * exposes. Azure Pipelines turns `System.PullRequest.PullRequestId` into
 * the env var `SYSTEM_PULLREQUEST_PULLREQUESTID`, and so on.
 */
export type ParsedAzureDevopsContext = {
  collectionUri: string;
  hosting: AzureDevopsHosting;
  project: { id: string | null; name: string };
  repository: {
    id: string;
    name: string;
    provider: string | null;
    webUrl: string;
  };
  build: {
    id: string | null;
    number: string | null;
    reason: string | null;
    url: string | null;
    jobId: string | null;
    jobUrl: string | null;
    jobAttempt: string | null;
    sourceVersion: string | null;
    sourcesDirectory: string | null;
  };
  pullRequest: {
    id: number;
    sourceBranch: string | null;
    targetBranch: string | null;
    sourceCommitId: string | null;
    isFork: boolean;
    webUrl: string;
  } | null;
  user: { name: string | null; email: string | null };
  /** Set when Factory runs the review outside Azure Pipelines (AZURE_DEVOPS_HOSTED=true). */
  hosted: HostedAzureDevopsSettings | null;
  inputs: {
    automaticReview: boolean;
    automaticSecurityReview: boolean;
    reviewDepth: string;
    reviewModel: string;
    reasoningEffort: string;
    includeSuggestions: boolean;
    reviewDrafts: boolean;
    securityBlockOnCritical: boolean;
    securityBlockOnHigh: boolean;
    settings: string;
  };
};

export type HostedAzureDevopsSettings = {
  /** The `@droid review` comment that started a manual run, if any. */
  triggerCommentId: string | null;
  /** The identity id the bot token must act as, when the caller names one. */
  botId: string | null;
  statusName: string;
};

function optional(env: NodeJS.ProcessEnv, name: string): string | null {
  const value = env[name]?.trim();
  if (!value || isUnexpandedMacro(value)) return null;
  return value;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = optional(env, name);
  if (!value) {
    throw new Error(
      isAzureDevopsHosted(env)
        ? `Missing required hosted Azure DevOps environment variable: ${name}.`
        : `Missing required Azure Pipelines variable: ${name}. Are you running inside an Azure Pipelines job?`,
    );
  }
  return value;
}

function flag(env: NodeJS.ProcessEnv, name: string, fallback: boolean) {
  const value = optional(env, name)?.toLowerCase();
  if (value === undefined || value === null) return fallback;
  return value === "true";
}

function parseInputs(
  env: NodeJS.ProcessEnv,
): ParsedAzureDevopsContext["inputs"] {
  const automaticReview = flag(env, "AUTOMATIC_REVIEW", true);
  return {
    automaticReview,
    automaticSecurityReview: flag(
      env,
      "AUTOMATIC_SECURITY_REVIEW",
      isAzureDevopsHosted(env) ? false : automaticReview,
    ),
    reviewDepth: optional(env, "REVIEW_DEPTH") ?? "deep",
    reviewModel: optional(env, "REVIEW_MODEL") ?? "",
    reasoningEffort: optional(env, "REASONING_EFFORT") ?? "",
    includeSuggestions: flag(env, "INCLUDE_SUGGESTIONS", true),
    reviewDrafts: flag(env, "REVIEW_DRAFTS", false),
    securityBlockOnCritical: flag(env, "SECURITY_BLOCK_ON_CRITICAL", true),
    securityBlockOnHigh: flag(env, "SECURITY_BLOCK_ON_HIGH", false),
    settings: optional(env, "DROID_SETTINGS") ?? "",
  };
}

/**
 * Factory's hosted runs name the pull request with variables of their own and
 * never read Azure Pipelines' variables, so a stray one in the runner's
 * environment cannot pick the repository or pull request.
 */
function parseHostedContext(env: NodeJS.ProcessEnv): ParsedAzureDevopsContext {
  const collectionUri = normalizeCollectionUri(
    required(env, "AZURE_DEVOPS_ORG_URL"),
  );
  // Every request sends the token's Basic header to this URL.
  let protocol = "";
  try {
    protocol = new URL(collectionUri).protocol;
  } catch {
    // Not a URL at all; refused below.
  }
  if (protocol !== "https:") {
    throw new Error(
      `AZURE_DEVOPS_ORG_URL must be an https URL, not ${collectionUri}.`,
    );
  }
  const projectId = required(env, "AZURE_DEVOPS_PROJECT_ID");
  const repositoryId = required(env, "AZURE_DEVOPS_REPOSITORY_ID");
  // Taken as given, untrimmed: before uses these same values in git refs.
  // parseInt would read "7junk" as 7; no Pipelines run vouches for the value.
  required(env, "AZURE_DEVOPS_PR_ID");
  const prIdRaw = env.AZURE_DEVOPS_PR_ID!;
  if (!/^[1-9]\d{0,9}$/.test(prIdRaw)) {
    throw new Error("AZURE_DEVOPS_PR_ID must be a positive pull request id.");
  }
  const prId = Number(prIdRaw);
  required(env, "AZURE_DEVOPS_HEAD_SHA");
  const headSha = env.AZURE_DEVOPS_HEAD_SHA!.toLowerCase();
  if (!FULL_COMMIT_SHA.test(headSha)) {
    throw new Error("AZURE_DEVOPS_HEAD_SHA must be a full commit SHA.");
  }
  const repoWebUrl = `${collectionUri}/${encodeURIComponent(projectId)}/_git/${encodeURIComponent(repositoryId)}`;
  return {
    collectionUri,
    hosting: detectHosting(collectionUri),
    project: { id: projectId, name: projectId },
    repository: {
      id: repositoryId,
      name: repositoryId,
      provider: null,
      webUrl: repoWebUrl,
    },
    build: {
      id: optional(env, "AZURE_DEVOPS_RUN_ID"),
      number: null,
      reason: null,
      url: optional(env, "REVIEW_JOB_URL"),
      jobId: null,
      jobUrl: null,
      jobAttempt: null,
      sourceVersion: null,
      sourcesDirectory: null,
    },
    pullRequest: {
      id: prId,
      sourceBranch: null,
      targetBranch: null,
      sourceCommitId: headSha,
      isFork: false,
      webUrl: `${repoWebUrl}/pullrequest/${prId}`,
    },
    user: { name: null, email: null },
    hosted: {
      triggerCommentId: optional(env, "DROID_TRIGGER_COMMENT_ID"),
      botId: optional(env, "DROID_BOT_LOGIN"),
      statusName:
        optional(env, "REVIEW_STATUS_NAME") ?? DEFAULT_REVIEW_CHECK_NAME,
    },
    inputs: parseInputs(env),
  };
}

export function parseAzureDevopsContext(
  env: NodeJS.ProcessEnv = process.env,
): ParsedAzureDevopsContext {
  if (isAzureDevopsHosted(env)) return parseHostedContext(env);
  const collectionUri = normalizeCollectionUri(
    optional(env, "SYSTEM_COLLECTIONURI") ??
      required(env, "SYSTEM_TEAMFOUNDATIONCOLLECTIONURI"),
  );
  const projectName = required(env, "SYSTEM_TEAMPROJECT");
  const projectSegment = encodeURIComponent(projectName);
  const repositoryId = required(env, "BUILD_REPOSITORY_ID");
  const repositoryName = optional(env, "BUILD_REPOSITORY_NAME") ?? repositoryId;
  const repoWebUrl = `${collectionUri}/${projectSegment}/_git/${encodeURIComponent(repositoryName)}`;

  const buildId = optional(env, "BUILD_BUILDID");
  const jobId = optional(env, "SYSTEM_JOBID");
  const buildUrl = buildId
    ? `${collectionUri}/${projectSegment}/_build/results?buildId=${encodeURIComponent(buildId)}`
    : null;
  const jobUrl =
    buildUrl && jobId
      ? `${buildUrl}&view=logs&j=${encodeURIComponent(jobId)}`
      : null;

  const prIdRaw = optional(env, "SYSTEM_PULLREQUEST_PULLREQUESTID");
  const prId = prIdRaw ? Number.parseInt(prIdRaw, 10) : NaN;
  const pullRequest =
    Number.isInteger(prId) && prId > 0
      ? {
          id: prId,
          sourceBranch: optional(env, "SYSTEM_PULLREQUEST_SOURCEBRANCH"),
          targetBranch: optional(env, "SYSTEM_PULLREQUEST_TARGETBRANCH"),
          sourceCommitId: optional(env, "SYSTEM_PULLREQUEST_SOURCECOMMITID"),
          isFork: flag(env, "SYSTEM_PULLREQUEST_ISFORK", false),
          webUrl: `${repoWebUrl}/pullrequest/${prId}`,
        }
      : null;

  return {
    collectionUri,
    hosting: detectHosting(collectionUri),
    project: { id: optional(env, "SYSTEM_TEAMPROJECTID"), name: projectName },
    repository: {
      id: repositoryId,
      name: repositoryName,
      provider: optional(env, "BUILD_REPOSITORY_PROVIDER"),
      webUrl: repoWebUrl,
    },
    build: {
      id: buildId,
      number: optional(env, "BUILD_BUILDNUMBER"),
      reason: optional(env, "BUILD_REASON"),
      url: buildUrl,
      jobId,
      jobUrl,
      jobAttempt: optional(env, "SYSTEM_JOBATTEMPT"),
      sourceVersion: optional(env, "BUILD_SOURCEVERSION"),
      sourcesDirectory: optional(env, "BUILD_SOURCESDIRECTORY"),
    },
    pullRequest,
    user: {
      name: optional(env, "BUILD_REQUESTEDFOR"),
      email: optional(env, "BUILD_REQUESTEDFOREMAIL"),
    },
    hosted: null,
    inputs: parseInputs(env),
  };
}

/** Why this build must not run a review, or null when it should. */
export function reviewSkipReason(ctx: ParsedAzureDevopsContext): string | null {
  if (ctx.hosted) {
    // Pipelines' checks guard secrets it withholds from fork builds; a hosted
    // run's fork trust is the caller's. `@droid review` runs regardless.
    return ctx.inputs.automaticReview || ctx.hosted.triggerCommentId
      ? null
      : "automatic-review-disabled";
  }
  if (ctx.build.reason !== "PullRequest" || !ctx.pullRequest) {
    return `not-pull-request-build (Build.Reason=${ctx.build.reason ?? "unset"})`;
  }
  if (ctx.repository.provider && ctx.repository.provider !== "TfsGit") {
    return `unsupported-repository-provider (${ctx.repository.provider})`;
  }
  if (ctx.pullRequest.isFork) {
    // Pipelines withhold secrets from fork PR builds, and the job token
    // cannot be trusted with fork code either.
    return "fork-pull-request";
  }
  if (!ctx.inputs.automaticReview) {
    return "automatic-review-disabled";
  }
  return null;
}

/** Strips `refs/heads/` for display. */
export function shortRefName(ref: string | null | undefined): string {
  if (!ref) return "";
  return ref.replace(/^refs\/heads\//, "");
}
