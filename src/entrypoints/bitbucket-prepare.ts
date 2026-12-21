#!/usr/bin/env bun

/**
 * Prepare step of the Bitbucket review (Cloud and Data Center).
 *
 *   1. Resolve the pull request from the CI environment; skip when this is
 *      not a pull-request build, automatic review is off, or the PR is a
 *      draft.
 *   2. Create or reuse the sticky tracking comment and, when enabled, mark
 *      the `droid-review` build status in progress. This happens before the
 *      diff is fetched so a failure from here on shows up on the PR.
 *   3. Write the review artifacts, resolve review depth, write the Pass-1
 *      prompt, the env shim, and the state file the later steps read.
 */

import { spawnSync } from "child_process";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import * as fs from "fs/promises";
import * as path from "path";
import {
  BitbucketContextError,
  parseBitbucketContext,
  type BuildStatusIdentity,
  type ParsedBitbucketContext,
} from "../bitbucket/context";
import { BitbucketCloudClient } from "../bitbucket/api/cloud";
import { loadBitbucketReviewConfig } from "../bitbucket/operations/review-config";
import {
  automaticReviewSkipReason,
  ReviewConfigError,
  shouldIgnoreReviewPath,
  type ReviewUxConfig,
} from "../core/review/config";
import {
  bitbucketGitAuthEnv,
  isUnexpandedReference,
  resolveBitbucketAuth,
  withoutBitbucketCredentials,
} from "../bitbucket/token";
import {
  createBitbucketClient,
  checkReviewHead,
  ReviewHeadError,
  type BitbucketTarget,
} from "../bitbucket/api/client";
import {
  buildTrackingCommentBody,
  findOwnTrackingComment,
  isOwnComment,
  isTrackingComment,
} from "../bitbucket/operations/tracking-comment";
import {
  computeReviewArtifacts,
  withoutIgnoredFiles,
} from "../bitbucket/data/review-artifacts";
import { prepareReviewGuidelines } from "../core/review/artifacts/guidelines";
import {
  prepareReviewBaseRef,
  REVIEW_BASE_REF_ENV,
} from "../core/review/base-ref";
import { createGitRunner } from "../utils/git";
import {
  generateBitbucketCandidatesPrompt,
  type BitbucketReviewPromptContext,
} from "../bitbucket/prompts";
import {
  candidatesFilePath,
  isBitbucketHosted,
  promptFilePath,
  promptsDir,
  resolvedEnvShimPath,
  validatedFilePath,
  writeState,
  type BitbucketPrepareState,
} from "../bitbucket/state";
import type {
  BitbucketBuildStatus,
  BitbucketClient,
  BitbucketComment,
  BitbucketDiff,
  BitbucketPullRequest,
} from "../bitbucket/types";
import { resolveReviewConfig } from "../utils/review-depth";
import { applyModelPolicyFallback } from "../utils/model-policy";
import {
  buildReviewSessionTag,
  type ReviewPass,
} from "../utils/review-session-tag";
import { setupDroidSettings } from "../../base-action/src/setup-droid-settings";
import { downgradeUnsupportedTierAlias } from "./gitlab-prepare";

export class MissingFactoryApiKeyError extends Error {
  constructor() {
    super(
      isBitbucketHosted()
        ? "Missing FACTORY_API_KEY. Check the hosted runner's Factory API key configuration."
        : "Missing FACTORY_API_KEY. Add your Factory API key as a secured CI variable named FACTORY_API_KEY.",
    );
    this.name = "MissingFactoryApiKeyError";
  }
}

export function targetFromContext(
  ctx: ParsedBitbucketContext,
  prId: number,
): BitbucketTarget {
  return ctx.variant === "cloud"
    ? {
        variant: "cloud",
        apiUrl: ctx.apiUrl,
        workspace: ctx.workspace,
        repoSlug: ctx.repoSlug,
        prId,
      }
    : {
        variant: "datacenter",
        serverUrl: ctx.serverUrl,
        projectKey: ctx.projectKey,
        repoSlug: ctx.repoSlug,
        prId,
      };
}

function sameTarget(a: BitbucketTarget, b: BitbucketTarget): boolean {
  const key = (t: BitbucketTarget) =>
    t.variant === "cloud"
      ? ["cloud", t.apiUrl, t.workspace, t.repoSlug, t.prId]
      : ["datacenter", t.serverUrl, t.projectKey, t.repoSlug, t.prId];
  return JSON.stringify(key(a)) === JSON.stringify(key(b));
}

/**
 * Where the post steps may write. The state file sits in a directory the
 * review passes can modify, so the pull request always comes from the CI
 * environment; a different target in state can only come from tampering.
 */
/**
 * Without a "who am I" answer (Cloud access tokens cannot call /2.0/user),
 * the author of the comment just created is the only trustworthy identity:
 * the server sets it, so no one can fake it with a pasted marker. Earlier
 * tracking comments by that same author are then removed, keeping one
 * tracking comment per pull request. Comments with replies stay, so no
 * conversation is lost.
 */
async function deleteStaleTrackingComments(
  client: BitbucketClient,
  comments: BitbucketComment[],
  created: BitbucketComment,
): Promise<void> {
  const replied = new Set(comments.map((c) => c.parentId));
  const stale = comments.filter(
    (c) =>
      c.id !== created.id &&
      !replied.has(c.id) &&
      isTrackingComment(c) &&
      isOwnComment(c, created.authorId),
  );
  for (const c of stale) {
    try {
      await client.deleteComment(c.id);
      console.log(`Deleted previous tracking comment ${c.id}`);
    } catch (error) {
      if (error instanceof ReviewHeadError) throw error;
      console.warn(
        `Could not delete previous tracking comment ${c.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

export function resolvePostTarget(
  state: { target: BitbucketTarget | null },
  ctx: ParsedBitbucketContext,
): BitbucketTarget {
  if (ctx.prId === null) {
    throw new Error(
      "The CI environment names no pull request; refusing to post.",
    );
  }
  const target = targetFromContext(ctx, ctx.prId);
  if (state.target && !sameTarget(state.target, target)) {
    throw new Error(
      `The state file names a different pull request than this build (${ctx.repoFullName ?? "unknown repo"} #${ctx.prId}); refusing to post.`,
    );
  }
  return target;
}

/**
 * Cloud abbreviates the PR head to 12 characters; prefer the CI's full SHA
 * when it is the same commit. Jenkins may build a merge commit instead, in
 * which case the PR's own head wins.
 */
export function resolveHeadSha(
  prHead: string | null,
  ciCommit: string | null,
): string | null {
  if (prHead && prHead.length >= 40) return prHead;
  if (ciCommit && (!prHead || ciCommit.startsWith(prHead))) return ciCommit;
  return prHead;
}

/**
 * The identity these credentials post as. A Cloud access token cannot ask
 * the server, so a hosted run takes it from DROID_BOT_LOGIN when set.
 */
async function botAccountId(
  client: BitbucketClient,
  ctx: ParsedBitbucketContext,
): Promise<string | null> {
  return ctx.hosted?.botLogin ?? (await client.getCurrentUserId());
}

/** A refused status is only logged. A failed hosted head check must escape. */
export async function reportBuildStatus(
  client: BitbucketClient,
  identity: BuildStatusIdentity,
  sha: string | null,
  url: string | null,
  state: BitbucketBuildStatus["state"],
  description: string,
  sourceBranch: string | null,
  hosted: boolean,
): Promise<void> {
  if (!sha || !url) {
    console.warn(
      "BUILD_STATUS is enabled but the commit SHA or a build/PR URL is unknown; not posting a build status.",
    );
    return;
  }
  // An abbreviated hash can 404 or, if ambiguous, land on another commit.
  if (!/^[0-9a-f]{40}$/i.test(sha)) {
    console.warn(
      `BUILD_STATUS is enabled but only the abbreviated commit ${sha} is known; not posting a build status.`,
    );
    return;
  }
  try {
    await client.setBuildStatus(sha, {
      key: identity.key,
      state,
      name: identity.name,
      url,
      description,
      ...(sourceBranch ? { ref: `refs/heads/${sourceBranch}` } : {}),
      ...(hosted && sourceBranch ? { refname: sourceBranch } : {}),
    });
  } catch (error) {
    if (error instanceof ReviewHeadError) throw error;
    console.warn(
      `Could not post the ${identity.key} build status: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function shellEscape(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

async function writeResolvedEnvShim(
  vars: Record<string, string | null>,
): Promise<void> {
  const filePath = resolvedEnvShimPath();
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const lines = [
    "# Generated by bitbucket-prepare; source this before droid exec.",
  ];
  for (const [k, v] of Object.entries(vars)) {
    lines.push(`export ${k}=${shellEscape(v ?? "")}`);
  }
  await fs.writeFile(filePath, lines.join("\n") + "\n");
}

export type PrepareDeps = {
  setupSettings?: (settings: string | undefined) => Promise<void>;
  /** Swap a tier alias the installed CLI does not know. */
  downgradeModel?: (model: string | undefined) => string | undefined;
  retryDelayMs?: number;
};

function defaultDowngrade(model: string | undefined): string | undefined {
  return downgradeUnsupportedTierAlias(model, (m) => {
    // Tool discovery must not load project MCP config as the hosted runner.
    const hosted = isBitbucketHosted();
    const cwd = hosted ? mkdtempSync(path.join(tmpdir(), "probe-")) : undefined;
    try {
      const result = spawnSync(
        "droid",
        ["exec", "--model", m, "--list-tools"],
        {
          cwd,
          encoding: "utf8",
          timeout: 60_000,
          env: withoutBitbucketCredentials(process.env, {
            dropGitConfig: hosted,
          }),
        },
      );
      return `${result.stdout ?? ""}${result.stderr ?? ""}`;
    } finally {
      if (cwd) rmSync(cwd, { recursive: true, force: true });
    }
  });
}

export async function run(
  deps: PrepareDeps = {},
): Promise<BitbucketPrepareState> {
  const ctx = parseBitbucketContext();
  const hosted = ctx.hosted;
  // A `@droid review` comment asks for this review; it is never automatic.
  const manual = hosted !== null && hosted.triggerCommentId !== null;

  const base: BitbucketPrepareState = {
    shouldRunReview: false,
    target: null,
    repoFullName: ctx.repoFullName,
    prId: ctx.prId,
    prWebUrl: null,
    trackingCommentId: null,
    headSha: ctx.commitSha,
    buildUrl: ctx.buildUrl,
    buildStatus: ctx.inputs.buildStatus,
    includeSuggestions: ctx.inputs.includeSuggestions,
    securityReviewEnabled: ctx.inputs.automaticSecurityReview,
    sourceBranch: null,
    targetBranch: null,
    promptPath: null,
    diffPath: null,
    commentsPath: null,
    descriptionPath: null,
    candidatesPath: null,
    validatedPath: null,
  };

  const skip = async (reason: string, message: string) => {
    console.log(message);
    const state = { ...base, reason };
    await writeState(state);
    return state;
  };

  if (ctx.prId === null) {
    return skip(
      "not-pull-request",
      "Not a pull request build; skipping Droid review.",
    );
  }
  // A hosted run decides once its settings are validated, below.
  if (!hosted && !ctx.inputs.automaticReview) {
    return skip(
      "automatic-review-disabled",
      "AUTOMATIC_REVIEW is disabled; skipping Droid review.",
    );
  }

  const auth = resolveBitbucketAuth();
  const target = targetFromContext(ctx, ctx.prId);
  const client = createBitbucketClient(target, auth, {
    retryDelayMs: deps.retryDelayMs,
    hostedHead: hosted?.headSha,
    requireOpen: true,
  });

  const pr: BitbucketPullRequest =
    hosted && client instanceof BitbucketCloudClient
      ? await client.getPullRequest({ resolveCommits: false })
      : await client.getPullRequest();
  const headSha = hosted?.headSha ?? resolveHeadSha(pr.headSha, ctx.commitSha);
  const statusUrl = ctx.buildUrl ?? pr.webUrl;
  base.target = target;
  base.prWebUrl = pr.webUrl;
  base.headSha = headSha;
  base.baseSha = pr.baseSha;
  base.sourceBranch = pr.sourceBranch;
  base.targetBranch = pr.targetBranch;
  const fork =
    !!pr.sourceRepoFullName &&
    pr.sourceRepoFullName.toLowerCase() !== ctx.repoFullName.toLowerCase();

  let reviewDepth = ctx.inputs.reviewDepth;
  let hostedConfig: ReviewUxConfig | null = null;
  let draftSkip: string | null =
    pr.draft && !ctx.inputs.reviewDrafts ? "draft" : null;
  if (hosted) {
    try {
      await checkReviewHead(client, ctx.prId, hosted.headSha, pr, true);
    } catch (error) {
      if (error instanceof ReviewHeadError && error.closed)
        return skip("pr-closed", error.message);
      if (!(error instanceof ReviewHeadError && error.moved)) throw error;
      return skip(
        "head-moved",
        `Pull request #${pr.id} moved on from ${hosted.headSha} to ${pr.headSha}; a newer run reviews it.`,
      );
    }
    if (!(client instanceof BitbucketCloudClient)) {
      throw new BitbucketContextError(
        "Hosted Bitbucket runs support Bitbucket Cloud only.",
      );
    }
    const config = await loadBitbucketReviewConfig(client, pr.targetBranch);
    hostedConfig = config;
    if (!config.automatic_review && !manual) {
      return skip(
        "automatic-review-disabled",
        "Automatic review is off for this repository; skipping Droid review.",
      );
    }
    reviewDepth = config.review_depth;
    base.securityReviewEnabled = config.automatic_security_review;
    draftSkip = automaticReviewSkipReason({
      config,
      draft: pr.draft,
      manual,
    });
  }
  // No build status for a skipped draft: marking it ready pushes no commit,
  // so a SUCCESSFUL status here would satisfy a required-builds check for a
  // pull request that was never reviewed.
  if (draftSkip) {
    return skip(
      "draft",
      `Pull request #${pr.id} is a draft; skipping Droid review.`,
    );
  }
  // A fork's commit status may not reach the pull request (hosted only).
  base.buildStatus =
    ctx.inputs.buildStatus && !(hosted?.skipForkStatus && fork);

  const factoryApiKey = process.env.FACTORY_API_KEY?.trim();
  if (!factoryApiKey || isUnexpandedReference(factoryApiKey)) {
    throw new MissingFactoryApiKeyError();
  }

  let hostedDiff: BitbucketDiff | undefined;
  if (hostedConfig) {
    const diff = await client.getDiff();
    const filtered = withoutIgnoredFiles(diff.text, (file) =>
      shouldIgnoreReviewPath(file, hostedConfig),
    );
    if (filtered.skipped.length > 0) {
      console.log(
        `Left ${filtered.skipped.length} file(s) matching review_ignore_paths out of the review.`,
      );
      if (!filtered.diff.trim())
        return skip(
          "all-files-ignored",
          "All changed files match review_ignore_paths.",
        );
    }
    hostedDiff = { ...diff, text: filtered.diff };
    if (pr.baseSha && client instanceof BitbucketCloudClient)
      base.baseSha = await client.resolveCommitOrKeep(pr.baseSha);
  }

  // A hosted session's droid settings are the caller's, in its own directory.
  if (!hosted) {
    try {
      await (deps.setupSettings ?? setupDroidSettings)(
        ctx.inputs.settings || undefined,
      );
    } catch (err) {
      console.warn(
        "Failed to set up droid settings; continuing with defaults:",
        err,
      );
    }
  }

  const securityReviewEnabled = base.securityReviewEnabled;
  const runningBody = buildTrackingCommentBody({
    state: "running",
    pipelineUrl: ctx.buildUrl,
    securityReviewRan: securityReviewEnabled,
  });

  const comments = await client.listComments();
  const currentUserId = await botAccountId(client, ctx);
  const existing = findOwnTrackingComment(comments, currentUserId);
  let trackingCommentId: number;
  let postingAccountId = currentUserId;
  let created: BitbucketComment | null = null;
  try {
    if (existing) {
      await client.updateComment(existing.id, runningBody);
      trackingCommentId = existing.id;
      console.log(`Reused tracking comment ${trackingCommentId}`);
    } else {
      created = await client.createComment(runningBody);
      trackingCommentId = created.id;
      postingAccountId = created.authorId ?? currentUserId;
      console.log(`Created tracking comment ${trackingCommentId}`);
    }
    // A hosted run saves the new comment before the cleanup, so a run stopped
    // during it can still close the comment; a CI run keeps its old order.
    const cleanUp = created && !currentUserId ? created : null;
    if (cleanUp && !hosted) {
      await deleteStaleTrackingComments(client, comments, cleanUp);
    }
    // Recorded right away so the final step can report a failure that
    // happens anywhere after this point.
    base.trackingCommentId = trackingCommentId;
    if (hosted) base.postingAccountId = postingAccountId;
    await writeState({ ...base, reason: "prepare-incomplete" });
    if (cleanUp && hosted) {
      await deleteStaleTrackingComments(client, comments, cleanUp);
    }

    if (base.buildStatus) {
      await reportBuildStatus(
        client,
        ctx.status,
        headSha,
        statusUrl,
        "INPROGRESS",
        "Droid is reviewing",
        pr.sourceBranch || null,
        hosted !== null,
      );
    }
  } catch (error) {
    if (!(error instanceof ReviewHeadError)) throw error;
    // Neither recovery nor a later return to the original head may close this run.
    base.trackingCommentId = null;
    base.buildStatus = false;
    if (error.closed) return skip("pr-closed", error.message);
    if (!error.moved) {
      await writeState({ ...base, reason: "head-unreadable" });
      throw error;
    }
    return skip("head-moved", error.message);
  }

  console.log("Computing review artifacts (diff, comments, description)...");
  const artifacts = await computeReviewArtifacts({
    client,
    pr,
    comments,
    postingAccountId,
    outDir: promptsDir(),
    diff: hostedDiff,
  });
  if (artifacts.diffTruncated) {
    console.warn(
      "WARNING: Bitbucket truncated the pull request diff (server diff size limit); the review covers only part of the changes.",
    );
    base.diffTruncated = true;
    await writeState({ ...base, reason: "prepare-incomplete" });
  }

  const reviewConfig = resolveReviewConfig({
    reviewModel: ctx.inputs.reviewModel,
    reasoningEffort: ctx.inputs.reasoningEffort,
    reviewDepth,
  });
  const resolved = await applyModelPolicyFallback(
    {
      ...reviewConfig,
      model: (deps.downgradeModel ?? defaultDowngrade)(reviewConfig.model),
    },
    { flowLabel: "code review", modelInputName: "REVIEW_MODEL" },
  );
  console.log(
    `Resolved review config: depth=${reviewDepth} => model=${resolved.model ?? "(org default)"} effort=${resolved.reasoningEffort ?? "(none)"}`,
  );
  if (resolved.fallbackNote) console.warn(resolved.fallbackNote);

  const sessionTag = (pass: ReviewPass): string =>
    JSON.stringify(
      buildReviewSessionTag({
        pass,
        reviewType: "code",
        platform: "bitbucket",
        repo: ctx.repoFullName,
        pr: pr.id,
        securityReview: securityReviewEnabled,
        runId: ctx.runId,
      }),
    );

  await writeResolvedEnvShim({
    RESOLVED_MODEL: resolved.model ?? null,
    RESOLVED_REASONING_EFFORT: resolved.reasoningEffort ?? null,
    DROID_SESSION_TAG_CANDIDATES: sessionTag("candidates"),
    DROID_SESSION_TAG_VALIDATOR: sessionTag("validator"),
    // What run-review.sh fetches.
    ...(hostedConfig
      ? {
          DROID_PR_SOURCE_BRANCH: pr.sourceBranch,
          DROID_PR_SOURCE_REPO: pr.sourceRepoFullName ?? ctx.repoFullName,
        }
      : {}),
    // Jenkins and Bamboo clones keep no credentials, so the fetch of a base
    // commit that is not local needs the API credential.
    [REVIEW_BASE_REF_ENV]: prepareReviewBaseRef(
      createGitRunner(
        process.env.DROID_WORK_DIR || process.cwd(),
        target.variant === "datacenter"
          ? { env: bitbucketGitAuthEnv(target.serverUrl, auth) }
          : {},
      ),
      base.baseSha,
      { branch: pr.targetBranch },
    ),
  });

  const reviewGuidelines = pr.targetBranch
    ? await prepareReviewGuidelines({
        ref: pr.targetBranch,
        promptsDir: promptsDir(),
        read: (filePath, ref) => client.getFileAtRef(filePath, ref),
      })
    : undefined;

  const promptCtx: BitbucketReviewPromptContext = {
    repoFullName: ctx.repoFullName,
    prId: pr.id,
    sourceBranch: pr.sourceBranch,
    targetBranch: pr.targetBranch,
    headSha: headSha ?? "",
    diffPath: artifacts.diffPath,
    commentsPath: artifacts.commentsPath,
    descriptionPath: artifacts.descriptionPath,
    candidatesPath: candidatesFilePath(),
    validatedPath: validatedFilePath(),
    includeSuggestions: ctx.inputs.includeSuggestions,
    securityReviewEnabled,
    diffTruncated: artifacts.diffTruncated,
    repoGuidelines: reviewGuidelines,
  };
  const prompt = generateBitbucketCandidatesPrompt(promptCtx);
  const promptPath = promptFilePath();
  await fs.mkdir(path.dirname(promptPath), { recursive: true });
  await fs.writeFile(promptPath, prompt);
  console.log(`Wrote Pass-1 candidates prompt to ${promptPath}`);

  const state: BitbucketPrepareState = {
    ...base,
    ...(hostedConfig && { reviewConfig: hostedConfig }),
    shouldRunReview: true,
    reason: undefined,
    promptPath,
    diffPath: artifacts.diffPath,
    commentsPath: artifacts.commentsPath,
    descriptionPath: artifacts.descriptionPath,
    candidatesPath: promptCtx.candidatesPath,
    validatedPath: promptCtx.validatedPath,
    reviewGuidelines: reviewGuidelines
      ? { source: reviewGuidelines.source, path: reviewGuidelines.path }
      : null,
  };
  await writeState(state);
  return state;
}

/**
 * Why prepare failed, for the hosted caller to report. Only errors whose
 * message is written for users: others can quote API responses.
 */
export async function writePrepareError(error: unknown): Promise<void> {
  const file = isBitbucketHosted()
    ? process.env.DROID_PREPARE_ERROR_FILE
    : undefined;
  if (!file) return;
  const message =
    error instanceof ReviewConfigError ||
    error instanceof BitbucketContextError ||
    error instanceof MissingFactoryApiKeyError
      ? error.message
      : "Preparing the review failed; see the run's log.";
  await fs.writeFile(file, message + "\n").catch(() => {});
}

async function checkFetchedHead() {
  const ctx = parseBitbucketContext();
  if (!ctx.hosted || ctx.prId === null)
    throw new Error("Expected a hosted Bitbucket pull request.");
  const client = createBitbucketClient(
    targetFromContext(ctx, ctx.prId),
    resolveBitbucketAuth(),
  );
  await checkReviewHead(client, ctx.prId, ctx.hosted.headSha, undefined, true);
}

if (import.meta.main) {
  const step = process.argv[2] === "--check-head" ? checkFetchedHead : run;
  step().catch(async (error) => {
    if (error instanceof ReviewHeadError && (error.moved || error.closed))
      process.exit(78);
    console.error(
      "bitbucket-prepare failed:",
      error instanceof Error ? error.message : error,
    );
    await writePrepareError(error);
    process.exit(1);
  });
}
