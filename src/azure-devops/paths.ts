import { randomUUID } from "crypto";
import * as fs from "fs/promises";
import * as path from "path";
import type { StoredReviewGuidelines } from "../core/review/artifacts/guidelines";
import type { ReviewUxConfig } from "../core/review/config";
import { redactSecrets } from "../utils/redact-credentials";
import { azureDevopsSecretValues, isAzureDevopsHosted } from "./token";

/**
 * Files shared by the Azure DevOps review steps. Each step is its own
 * process, so every path resolves from the same env vars. The defaults sit
 * under the agent temp directory, outside the checked-out PR, so a branch
 * cannot plant a symlink that redirects these writes.
 */

function tempRoot(env: NodeJS.ProcessEnv): string {
  return env.AGENT_TEMPDIRECTORY || env.TMPDIR || "/tmp";
}

export function promptFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return (
    env.DROID_PROMPT_FILE ||
    path.join(tempRoot(env), "droid-prompts", "droid-prompt.txt")
  );
}

export function promptsDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.dirname(promptFilePath(env));
}

export function stateFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return (
    env.DROID_STATE_FILE || path.join(promptsDir(env), ".droid-state.json")
  );
}

export function candidatesFilePath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return (
    env.REVIEW_CANDIDATES_PATH ||
    path.join(promptsDir(env), "review_candidates.json")
  );
}

/** The `comments` array of the candidates file Pass 1 wrote. */
export async function readCandidateComments(file: string): Promise<unknown[]> {
  const parsed: unknown = JSON.parse(await fs.readFile(file, "utf8"));
  const comments =
    parsed && typeof parsed === "object"
      ? (parsed as { comments?: unknown }).comments
      : undefined;
  if (!Array.isArray(comments)) {
    throw new Error("Missing or invalid 'comments' array in candidates");
  }
  return comments;
}

export function validatedFilePath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return (
    env.REVIEW_VALIDATED_PATH ||
    path.join(promptsDir(env), "review_validated.json")
  );
}

export function postResultsFilePath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return (
    env.REVIEW_POST_RESULTS_PATH ||
    path.join(promptsDir(env), "review_post_results.json")
  );
}

/** What the pipeline publishes as the `droid-debug-<attempt>` artifact. */
export function debugArtifactsDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return env.DROID_DEBUG_DIR || path.join(tempRoot(env), "droid-debug");
}

export function resolvedEnvShimPath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return (
    env.DROID_RESOLVED_ENV_FILE || path.join(promptsDir(env), "resolved-env.sh")
  );
}

export type AzureDevopsPrepareState = {
  shouldRunReview: boolean;
  reason?: string;
  collectionUri: string;
  project: string;
  repositoryId: string;
  repository: string;
  pullRequestId: number | null;
  iterationId: number | null;
  trackingThreadId: number | null;
  trackingCommentId: number | null;
  buildUrl: string | null;
  jobUrl: string | null;
  promptPath: string | null;
  resolvedModel: string | null;
  resolvedReasoningEffort: string | null;
  diffPath: string | null;
  commentsPath: string | null;
  descriptionPath: string | null;
  candidatesPath: string | null;
  validatedPath: string | null;
  sourceBranch: string | null;
  targetBranch: string | null;
  headSha: string | null;
  includeSuggestions: boolean;
  securityReviewEnabled: boolean;
  triggeredBy: string | null;
  /** Where Pass 1 stored the repository's review guidelines, if it found any. */
  reviewGuidelines?: StoredReviewGuidelines | null;
  /** Set when Pass 1 left no usable candidates, so Pass 2 never really ran. */
  validatorSkippedReason?: string;
  /** Hosted runs: the resolved `.factory/review.yaml` settings. */
  reviewConfig?: ReviewUxConfig | null;
  /** Hosted runs: the name of the pull request status prepare set to pending. */
  reviewStatusName?: string | null;
  /** Hosted runs: the random id this run marks the tracking comment with. */
  trackingRunId?: string | null;
};

export async function writeState(
  state: AzureDevopsPrepareState,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const filePath = stateFilePath(env);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const serialized = JSON.stringify(state, null, 2);
  if (isAzureDevopsHosted(env)) await replaceReviewFile(filePath, serialized);
  else await fs.writeFile(filePath, serialized);
}

export async function replaceReviewFile(filePath: string, serialized: string) {
  const partial = path.join(path.dirname(filePath), `${randomUUID()}.partial`);
  try {
    await fs.writeFile(partial, serialized);
    await fs.rename(partial, filePath);
  } catch (error) {
    await fs.rm(partial, { force: true }).catch(() => {});
    throw error;
  }
}

/** A later finalizer must not resume a skipped run even if the head moves back. */
export async function skipMovedReview(
  state: AzureDevopsPrepareState,
  env: NodeJS.ProcessEnv,
) {
  await writeState(
    {
      ...state,
      shouldRunReview: false,
      reviewStatusName: null,
      trackingThreadId: null,
      trackingCommentId: null,
      trackingRunId: null,
      reason: "could not confirm the reviewed head",
    },
    env,
  );
  console.log("Skipping review writes: could not confirm the reviewed head.");
}

/**
 * Hosted runs report why a step failed through the file DROID_ERROR_FILE
 * names, which the final step shows on the tracking thread.
 */
export async function writeHostedErrorFile(
  error: unknown,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (!isAzureDevopsHosted(env) || !env.DROID_ERROR_FILE) return;
  const message = error instanceof Error ? error.message : String(error);
  await fs
    .writeFile(
      env.DROID_ERROR_FILE,
      `${redactSecrets(message, azureDevopsSecretValues(env))}\n`,
    )
    .catch(() => {});
}

export async function readState(
  env: NodeJS.ProcessEnv = process.env,
): Promise<AzureDevopsPrepareState | null> {
  try {
    const raw = await fs.readFile(stateFilePath(env), "utf8");
    return JSON.parse(raw) as AzureDevopsPrepareState;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw error;
  }
}
