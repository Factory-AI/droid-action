import { spawnSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { quote as quoteShellArgs } from "shell-quote";
import { DroidRunType } from "../run-type";

/**
 * Every `droid exec` in the review pipeline has carried a bare
 * `--tag code-review`. The name stays the same so anything filtering on it
 * keeps working; the metadata below is what lets the warehouse identify a
 * review session and join the passes of one run without matching prompt text.
 */
export const REVIEW_SESSION_TAG_NAME = "code-review";

export type ReviewPass = "candidates" | "validator" | "full";
export type ReviewType = "code" | "security";
export type ReviewPlatform = "github" | "gitlab" | "bitbucket" | "azure-devops";

/**
 * Every value is a string: `droid exec` validates `--tag` metadata as a
 * string-to-string record and refuses to start on anything else, booleans
 * included.
 */
export type ReviewSessionTagMetadata = {
  pass: ReviewPass;
  reviewType: ReviewType;
  platform: ReviewPlatform;
  /** `owner/repo` on GitHub, `group/project` on GitLab. */
  repo: string;
  /** PR number on GitHub, MR iid on GitLab. */
  pr: string;
  /**
   * Code reviews only, on single-pass ("full") and both two-pass passes:
   * "true" when the review spawns the `security-reviewer` subagent. That
   * subagent's session carries only the CLI's `subagent` tag, so this is
   * the run-level record that part of the review's spend is security work.
   * Absent when `reviewType` is "security".
   */
  securityReview?: "true" | "false";
  /** `GITHUB_RUN_ID` / `CI_JOB_ID`; shared by both passes of one run. */
  runId?: string;
  /** `GITHUB_RUN_ATTEMPT`; re-runs of the same run id get distinct sessions. */
  runAttempt?: string;
  /** Full action runtime commit; absent when no supported provenance is available. */
  actionSha?: string;
};

export type ReviewSessionTag = {
  name: typeof REVIEW_SESSION_TAG_NAME;
  metadata: ReviewSessionTagMetadata;
};

export type ReviewSessionTagInput = {
  pass: ReviewPass;
  reviewType: ReviewType;
  platform: ReviewPlatform;
  repo: string;
  pr: number | string;
  securityReview: boolean;
  runId?: string | null;
  runAttempt?: string | null;
  actionSha?: string;
};

function fullCommitSha(value: string | undefined): string | undefined {
  return value?.length === 40 && /^[0-9a-f]+$/i.test(value)
    ? value.toLowerCase()
    : undefined;
}

/** Read only the dedicated action checkout, never a discovered parent repo. */
export function actionCheckoutSha(
  actionDir: string | undefined,
  reviewedDir?: string,
): string | undefined {
  if (!actionDir || !path.isAbsolute(actionDir)) return undefined;
  try {
    const root = realpathSync(actionDir);
    const gitEntry = lstatSync(path.join(root, ".git"));
    if (!gitEntry.isDirectory() && !gitEntry.isFile()) return undefined;
    if (reviewedDir && root === realpathSync(reviewedDir)) return undefined;

    function git(...args: string[]): string | undefined {
      const result = spawnSync("git", ["-C", root, "rev-parse", ...args], {
        // In particular, do not inherit GIT_DIR/GIT_WORK_TREE or provider credentials.
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          GIT_ALLOW_PROTOCOL: "",
          GIT_NO_LAZY_FETCH: "1",
          GIT_NO_REPLACE_OBJECTS: "1",
        },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 2000,
      });
      return result.status === 0 ? result.stdout.trimEnd() : undefined;
    }

    const topLevel = git("--show-toplevel");
    if (!topLevel || realpathSync(topLevel) !== root) return undefined;
    return fullCommitSha(git("--verify", "HEAD^{commit}"));
  } catch {
    // Missing or unreadable provenance must not prevent a review.
    return undefined;
  }
}

export function reviewTypeForRunType(
  runType: DroidRunType | null | undefined,
): ReviewType {
  return runType === DroidRunType.SecurityReview ? "security" : "code";
}

export function buildReviewSessionTag(
  input: ReviewSessionTagInput,
): ReviewSessionTag {
  const metadata: ReviewSessionTagMetadata = {
    pass: input.pass,
    reviewType: input.reviewType,
    platform: input.platform,
    repo: input.repo,
    pr: String(input.pr),
  };
  if (input.reviewType === "code") {
    metadata.securityReview = input.securityReview ? "true" : "false";
  }
  if (input.runId) {
    metadata.runId = input.runId;
  }
  if (input.runAttempt) {
    metadata.runAttempt = input.runAttempt;
  }
  const actionSha = fullCommitSha(input.actionSha);
  if (actionSha) metadata.actionSha = actionSha;
  return { name: REVIEW_SESSION_TAG_NAME, metadata };
}

/**
 * Renders the tag as a `--tag <json>` fragment for a `droid_args` string.
 * `droid_args` is split with shell-quote's `parse` before it reaches the CLI,
 * so quoting with the same library guarantees the JSON survives as one token.
 */
export function formatReviewSessionTagArg(tag: ReviewSessionTag): string {
  return `--tag ${quoteShellArgs([JSON.stringify(tag)])}`;
}

/**
 * The `--tag` fragment for a GitHub Actions review pass. The run attempt and
 * the security review flag are not part of the parsed context, so they
 * are read from the runner environment. SECURITY_REVIEW_ENABLED is the same
 * variable the prompt templates read, and it reaches the validator step
 * through GITHUB_ENV, so both passes of a run agree with the prompt.
 */
function githubReviewSessionTag(input: {
  pass: ReviewPass;
  runType: DroidRunType | null | undefined;
  context: {
    runId: string;
    repository: { owner: string; repo: string };
    entityNumber: number;
  };
}): ReviewSessionTag {
  return buildReviewSessionTag({
    pass: input.pass,
    reviewType: reviewTypeForRunType(input.runType),
    platform: "github",
    repo: `${input.context.repository.owner}/${input.context.repository.repo}`,
    pr: input.context.entityNumber,
    securityReview: process.env.SECURITY_REVIEW_ENABLED === "true",
    runId: input.context.runId,
    runAttempt: process.env.GITHUB_RUN_ATTEMPT,
    // The composite supplies its own requested ref. GitHub documents full
    // commit pins; its mutable selectors do not identify the archive commit.
    actionSha: process.env.DROID_GITHUB_ACTION_REF,
  });
}

export function githubReviewSessionTagArg(
  input: Parameters<typeof githubReviewSessionTag>[0],
) {
  return formatReviewSessionTagArg(githubReviewSessionTag(input));
}

export function prepareGitHubReviewPass({
  pass,
  runType,
  context,
  tools,
  model,
  reasoningEffort,
  extraArgs,
}: Parameters<typeof githubReviewSessionTag>[0] & {
  tools: string[];
  model?: string;
  reasoningEffort?: string;
  extraArgs: string;
}) {
  const tag = githubReviewSessionTag({ pass, runType, context });
  const args = [
    `--enabled-tools "${tools.join(",")}"`,
    formatReviewSessionTagArg(tag),
  ];
  if (model) args.push(`--model "${model}"`);
  if (reasoningEffort) args.push(`--reasoning-effort "${reasoningEffort}"`);
  if (extraArgs) args.push(extraArgs);
  return {
    args: args.join(" ").trim(),
    input: JSON.stringify({
      pass,
      tools,
      tag,
      model,
      reasoningEffort,
      extraArgs,
    }),
  };
}
