export type HostedGitlabSettings = {
  /** The merge request head the event was sent for. */
  headSha: string | null;
  botLogin: string | null;
  allowedBots: string[];
};

export type ParsedGitlabContext = {
  serverUrl: string;
  apiUrl: string;
  /** Set when Factory runs the review outside GitLab CI (GITLAB_HOSTED=true). */
  hosted: HostedGitlabSettings | null;
  pipelineId: string | null;
  pipelineUrl: string | null;
  jobId: string | null;
  jobUrl: string | null;
  pipelineSource: string | null;
  project: {
    id: string;
    path: string;
    pathWithNamespace: string;
    webUrl: string;
  };
  mr: {
    iid: number;
    sourceBranchSha: string | null;
    targetBranchSha: string | null;
    diffBaseSha: string | null;
    title: string | null;
  } | null;
  commit: {
    sha: string;
    branch: string | null;
    tag: string | null;
  };
  user: {
    login: string | null;
    name: string | null;
    email: string | null;
  };
  inputs: {
    automaticReview: boolean;
    automaticSecurityReview: boolean;
    triggerPhrase: string;
    reviewDepth: string;
    reviewModel: string;
    reasoningEffort: string;
    fillModel: string;
    securityModel: string;
    securitySeverityThreshold: string;
    securityBlockOnCritical: boolean;
    securityBlockOnHigh: boolean;
    securityNotifyTeam: string;
    securityScanSchedule: boolean;
    securityScanDays: number;
    settings: string;
  };
};

/**
 * Factory's hosted GitLab runs set these instead of GitLab CI's variables.
 * In hosted mode a CI variable is never read, so a stray one in the runner's
 * environment cannot pick the project or merge request.
 */
const HOSTED_EQUIVALENTS = {
  CI_SERVER_URL: "GITLAB_SERVER_URL",
  CI_API_V4_URL: "GITLAB_API_URL",
  CI_PROJECT_ID: "GITLAB_PROJECT_ID",
  CI_PROJECT_PATH: "GITLAB_PROJECT_PATH",
  CI_MERGE_REQUEST_IID: "GITLAB_MR_IID",
  CI_MERGE_REQUEST_SOURCE_BRANCH_SHA: "GITLAB_HEAD_SHA",
  CI_COMMIT_SHA: "GITLAB_HEAD_SHA",
  CI_JOB_ID: "GITLAB_RUN_ID",
  CI_JOB_URL: "REVIEW_JOB_URL",
  CI_PIPELINE_URL: "REVIEW_JOB_URL",
  GITLAB_USER_LOGIN: "GITLAB_ACTOR",
} as const;

export type GitlabCiVariable =
  | keyof typeof HOSTED_EQUIVALENTS
  | "CI_PROJECT_NAME"
  | "CI_PROJECT_URL"
  | "CI_PIPELINE_ID"
  | "CI_PIPELINE_SOURCE"
  | "CI_COMMIT_BRANCH"
  | "CI_COMMIT_TAG"
  | "CI_MERGE_REQUEST_TARGET_BRANCH_SHA"
  | "CI_MERGE_REQUEST_DIFF_BASE_SHA"
  | "CI_MERGE_REQUEST_TITLE"
  | "GITLAB_USER_NAME"
  | "GITLAB_USER_EMAIL";

export function isGitlabHosted(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.GITLAB_HOSTED === "true";
}

/** The variable read for `name`: its hosted equivalent (if any) in hosted mode. */
function variableName(
  name: GitlabCiVariable,
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (!isGitlabHosted(env)) return name;
  return name in HOSTED_EQUIVALENTS
    ? HOSTED_EQUIVALENTS[name as keyof typeof HOSTED_EQUIVALENTS]
    : undefined;
}

/** A GitLab CI variable, or its hosted equivalent (if any) in hosted mode. */
export function gitlabVariable(
  name: GitlabCiVariable,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const variable = variableName(name, env);
  const value = variable ? env[variable] : undefined;
  return value ? value : undefined;
}

/**
 * The run ID a Factory Fix link names: the GitLab CI job's. A hosted run's
 * ID is Factory's own, which the link does not accept.
 */
export function factoryFixRunId(): string | undefined {
  return isGitlabHosted() ? undefined : gitlabVariable("CI_JOB_ID");
}

function list(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function parseHostedGitlabSettings(
  env: NodeJS.ProcessEnv = process.env,
): HostedGitlabSettings | null {
  if (!isGitlabHosted(env)) return null;
  return {
    headSha: env.GITLAB_HEAD_SHA || null,
    botLogin: env.DROID_BOT_LOGIN?.trim() || null,
    allowedBots: list(env.ALLOWED_BOTS),
  };
}

// GitLab names project, group and service-account bot users this way.
const GITLAB_BOT_USERNAME = /^(?:project|group)_\d+_bot(?:_[0-9a-f]+)?$/i;

/**
 * Why a hosted run sent by `actor` does nothing, or null when it runs:
 * Droid's own bot never triggers itself, and another bot user triggers a
 * run only when ALLOWED_BOTS names it (or is "*").
 */
export function hostedActorSkipReason(
  settings: HostedGitlabSettings,
  actor: { username: string; bot?: boolean } | null,
): string | null {
  if (!actor) return null;
  const username = actor.username.toLowerCase();
  if (settings.botLogin && username === settings.botLogin.toLowerCase())
    return `the event came from Droid's own bot user @${actor.username}`;
  const isBot = actor.bot === true || GITLAB_BOT_USERNAME.test(actor.username);
  if (!isBot) return null;
  const allowed = settings.allowedBots.map((bot) => bot.toLowerCase());
  if (allowed.includes("*") || allowed.includes(username)) return null;
  return `bot user @${actor.username} is not in ALLOWED_BOTS`;
}

function required(name: GitlabCiVariable): string {
  const value = gitlabVariable(name);
  if (!value) {
    const hosted = isGitlabHosted()
      ? variableName(name, process.env)
      : undefined;
    throw new Error(
      hosted
        ? `Missing required hosted GitLab environment variable: ${hosted}.`
        : `Missing required GitLab CI environment variable: ${name}. Are you running inside a GitLab CI job?`,
    );
  }
  return value;
}

function optional(name: GitlabCiVariable): string | null {
  return gitlabVariable(name) ?? null;
}

export function parseGitlabContext(): ParsedGitlabContext {
  const serverUrl = (optional("CI_SERVER_URL") || "https://gitlab.com").replace(
    /\/+$/,
    "",
  );
  const apiUrl = (optional("CI_API_V4_URL") || `${serverUrl}/api/v4`).replace(
    /\/+$/,
    "",
  );

  const projectId = required("CI_PROJECT_ID");
  const projectPath = required("CI_PROJECT_PATH");
  const projectName =
    optional("CI_PROJECT_NAME") || projectPath.split("/").pop()!;
  const projectUrl =
    optional("CI_PROJECT_URL") || `${serverUrl}/${projectPath}`;

  const mrIid = optional("CI_MERGE_REQUEST_IID");
  // parseInt would read "7junk" as 7, while the ref fetch and the finalizer
  // use the raw value; a hosted caller gets no CI runner to vouch for it.
  if (mrIid && isGitlabHosted() && !/^[1-9]\d*$/.test(mrIid))
    throw new Error("GITLAB_MR_IID must be a positive merge request IID.");
  const mr = mrIid
    ? {
        iid: parseInt(mrIid, 10),
        sourceBranchSha: optional("CI_MERGE_REQUEST_SOURCE_BRANCH_SHA"),
        targetBranchSha: optional("CI_MERGE_REQUEST_TARGET_BRANCH_SHA"),
        diffBaseSha: optional("CI_MERGE_REQUEST_DIFF_BASE_SHA"),
        title: optional("CI_MERGE_REQUEST_TITLE"),
      }
    : null;

  return {
    serverUrl,
    apiUrl,
    hosted: parseHostedGitlabSettings(),
    pipelineId: optional("CI_PIPELINE_ID"),
    pipelineUrl: optional("CI_PIPELINE_URL"),
    jobId: optional("CI_JOB_ID"),
    jobUrl: optional("CI_JOB_URL"),
    pipelineSource: optional("CI_PIPELINE_SOURCE"),
    project: {
      id: projectId,
      path: projectName,
      pathWithNamespace: projectPath,
      webUrl: projectUrl,
    },
    mr,
    commit: {
      sha: required("CI_COMMIT_SHA"),
      branch: optional("CI_COMMIT_BRANCH"),
      tag: optional("CI_COMMIT_TAG"),
    },
    user: {
      login: optional("GITLAB_USER_LOGIN"),
      name: optional("GITLAB_USER_NAME"),
      email: optional("GITLAB_USER_EMAIL"),
    },
    inputs: {
      automaticReview: process.env.AUTOMATIC_REVIEW === "true",
      automaticSecurityReview: process.env.AUTOMATIC_SECURITY_REVIEW === "true",
      triggerPhrase: process.env.TRIGGER_PHRASE ?? "@droid",
      reviewDepth: process.env.REVIEW_DEPTH ?? "deep",
      reviewModel: process.env.REVIEW_MODEL ?? "",
      reasoningEffort: process.env.REASONING_EFFORT ?? "",
      fillModel: process.env.FILL_MODEL ?? "",
      securityModel: process.env.SECURITY_MODEL ?? "",
      securitySeverityThreshold:
        process.env.SECURITY_SEVERITY_THRESHOLD ?? "medium",
      securityBlockOnCritical:
        process.env.SECURITY_BLOCK_ON_CRITICAL !== "false",
      securityBlockOnHigh: process.env.SECURITY_BLOCK_ON_HIGH === "true",
      securityNotifyTeam: process.env.SECURITY_NOTIFY_TEAM ?? "",
      securityScanSchedule: process.env.SECURITY_SCAN_SCHEDULE === "true",
      securityScanDays: Math.max(
        1,
        parseInt(process.env.SECURITY_SCAN_DAYS ?? "7", 10) || 7,
      ),
      settings: process.env.DROID_SETTINGS ?? "",
    },
  };
}

export function isMergeRequestContext(
  ctx: ParsedGitlabContext,
): ctx is ParsedGitlabContext & { mr: NonNullable<ParsedGitlabContext["mr"]> } {
  return ctx.mr !== null;
}
