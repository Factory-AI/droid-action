import * as fs from "fs/promises";
import * as path from "path";
import { execFileSync } from "child_process";
import * as core from "@actions/core";
import { createOctokit, type Octokits } from "../api/client";
import type { ParsedGitHubContext } from "../context";
import { DROID_APP_BOT_ID } from "../bot-identity";
import { githubJobUrl } from "../api/config";
import {
  decodeFindingMarker,
  decodeReviewState,
  encodeReviewState,
  findReviewSummaryRange,
  hasSummaryMarker,
  hasReviewSessionMarker,
  reviewSummaryDelimiters,
  summaryMarker,
  stripReviewSessionMarkers,
  type ReviewState,
} from "../../core/review/markers";
import { planIncrementalReview } from "../../core/review/incremental";
import {
  parseReviewErrorCode,
  renderCheckRun,
  renderReviewSummary,
  renderReviewStateNote,
  renderStepSummary,
  ReviewOutputBudgetError,
  unlistedFindingCount,
} from "../../core/review/render";
import type { ReviewErrorCode } from "../../core/review/render/error-codes";
import type {
  CheckRunInput,
  ReviewRenderInput,
} from "../../core/review/render/types";
import type { ReviewFinding } from "../../core/review/validated/types";
import { normalizeFinding } from "../../core/review/validated/finding";
import { redactCredentials } from "../../utils/redact-credentials";
import {
  createReviewCheck,
  hasOtherReviewCheck,
  optionalGitHubOperation,
  reviewCheckConclusion,
  reviewCheckExternalId,
  reviewCheckName,
  updateReviewCheck,
} from "./review-checks";
import {
  reviewCheckNameFromEnvironment,
  reviewConfigFromEnvironment,
} from "../../core/review/config";
import { fitReviewOutput } from "../../core/review/render/budget";
import {
  fixedReplyBody,
  proseFreeState,
} from "../../core/review/state-retention";
import { isManualReviewRequest } from "../utils/review-intent";
import { retryWithBackoff } from "../../utils/retry";
import { isPermissionError } from "./review-checks";

export type DroidReviewThread = {
  nodeId: string;
  commentId: number;
  body: string;
  path: string;
  line: number | null;
  side?: "LEFT" | "RIGHT";
  startLine?: number | null;
  resolved: boolean;
  url: string;
  findingId: string;
  comments: Array<{
    id: number;
    body: string;
    /** Written by the identity this run trusts as Droid. */
    byDroid?: boolean;
    author?: { id?: number; login: string };
  }>;
  /** Whether Droid, not a person, resolved the thread. */
  resolvedByDroid?: boolean;
};
export type ReviewLifecycleRun = {
  owner: string;
  repo: string;
  prNumber: number;
  commentId: number;
  head: string;
  runId?: string;
  runAttempt?: string;
  base?: string;
  state: ReviewState;
  previousBody?: string;
  automatic: boolean;
  securityOnly: boolean;
  startedAt: string;
  checkId?: number;
  warned?: boolean;
  skipReason?: string;
  incrementalBaseSha?: string;
  eligibleFixedIds?: string[];
  reaction?: {
    id: number;
    targetId: number;
    kind: "issue" | "issue_comment" | "review_comment";
  };
  steps: NonNullable<CheckRunInput["steps"]>;
  renderInput?: ReviewRenderInput;
  completed?: boolean;
  stepSummaryWritten?: boolean;
  superseded?: boolean;
  pullRequest?: { title: string; body: string; baseSha: string };
  previousState?: ReviewState;
  full?: boolean;
};

const SUPERSEDED_SKIP_REASON = "Superseded by a newer review or PR head.";

type TakeoverState = {
  sameHead: boolean;
  currentSummaryState?: ReviewState;
  preservedBlocking?: boolean;
};
const takeoverState = new WeakMap<ReviewLifecycleRun, TakeoverState>();

export function preservedBlockingVerdict(run: ReviewLifecycleRun): boolean {
  return takeoverState.get(run)?.preservedBlocking === true;
}

export function isSupersededReviewPostOutput(
  value: string | undefined,
): boolean {
  return value === "superseded" || value === "superseded_blocking";
}

export type ReviewSessionIdentity = Readonly<{
  runId: string;
  runAttempt?: string;
}>;

function validatedRunAttempt(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new Error("Invalid trusted workflow run attempt.");
  return value;
}

export function reviewLifecycleFilePath(): string {
  return (
    process.env.REVIEW_LIFECYCLE_PATH ||
    path.join(
      process.env.RUNNER_TEMP || "/tmp",
      "droid-prompts",
      "review_lifecycle.json",
    )
  );
}
export async function saveReviewLifecycle(
  run: ReviewLifecycleRun,
): Promise<void> {
  const file = reviewLifecycleFilePath();
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, redactCredentials(JSON.stringify(run, null, 2)));
}
export async function readReviewLifecycle(): Promise<ReviewLifecycleRun | null> {
  try {
    return JSON.parse(await fs.readFile(reviewLifecycleFilePath(), "utf8"));
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    )
      return null;
    throw error;
  }
}
export function authoritativeReviewTarget(
  env: NodeJS.ProcessEnv = process.env,
): { owner: string; repo: string; prNumber: number; head: string } {
  const owner = env.REPO_OWNER;
  const repo = env.REPO_NAME;
  const prNumber = Number(env.PR_NUMBER);
  const head = env.REVIEW_HEAD_SHA;
  if (
    !owner ||
    !repo ||
    !/^[A-Za-z0-9_.-]+$/.test(owner) ||
    !/^[A-Za-z0-9_.-]+$/.test(repo) ||
    !Number.isSafeInteger(prNumber) ||
    prNumber < 1 ||
    !head ||
    !/^[a-f0-9]{7,64}$/i.test(head)
  ) {
    throw new Error(
      "Immutable review target outputs are missing or invalid; refusing to mutate review metadata.",
    );
  }
  return { owner, repo, prNumber, head };
}
/** The local file is a cache, never authority to choose API targets or thread dispositions. */
export async function loadBoundReviewLifecycle(
  octokit: Octokits,
  reviewSession?: ReviewSessionIdentity,
  options: { checkOnly?: boolean } = {},
): Promise<ReviewLifecycleRun | null> {
  const runId = reviewSession?.runId ?? process.env.GITHUB_RUN_ID;
  const runAttempt = validatedRunAttempt(
    reviewSession?.runAttempt || process.env.GITHUB_RUN_ATTEMPT,
  );
  const expectedCheckExternalId = reviewCheckExternalId(
    runId || "",
    runAttempt || "1",
  );
  let cached: ReviewLifecycleRun | null;
  try {
    cached = await readReviewLifecycle();
  } catch {
    cached = null;
  }
  if (!cached && !process.env.REVIEW_HEAD_SHA) return null;
  const target = authoritativeReviewTarget();
  if (
    cached &&
    (cached.owner !== target.owner ||
      cached.repo !== target.repo ||
      cached.prNumber !== target.prNumber ||
      cached.head !== target.head)
  )
    throw new Error(
      "Review lifecycle target disagrees with immutable preparation outputs; refusing to post.",
    );
  const run: ReviewLifecycleRun = {
    ...cached,
    ...target,
    runId,
    runAttempt,
    commentId: 0,
    checkId: undefined,
    reaction: undefined,
    state: { head: "", findings: [] },
    completed: false,
    stepSummaryWritten: Boolean(cached?.stepSummaryWritten),
    base: process.env.REVIEW_BASE_SHA,
    startedAt: process.env.REVIEW_STARTED_AT || new Date().toISOString(),
    incrementalBaseSha: process.env.REVIEW_INCREMENTAL_BASE_SHA || undefined,
    automatic: process.env.REVIEW_AUTOMATIC === "true",
    securityOnly: process.env.REVIEW_SECURITY_ONLY === "true",
    renderInput: undefined,
    eligibleFixedIds: undefined,
    skipReason: undefined,
    superseded: false,
    previousState: undefined,
    pullRequest: undefined,
    full: undefined,
    steps: Array.isArray(cached?.steps)
      ? cached.steps
          .filter(
            (step) =>
              step &&
              typeof step.name === "string" &&
              ["pending", "running", "completed", "failed"].includes(
                step.status,
              ),
          )
          .slice(0, 20)
      : [],
  };
  const warn = lifecycleWarning(run);
  const commentId = Number(process.env.REVIEW_COMMENT_ID);
  if (Number.isSafeInteger(commentId) && commentId > 0) {
    const comment = await optionalGitHubOperation(
      () =>
        octokit.rest.issues.getComment({
          owner: target.owner,
          repo: target.repo,
          comment_id: commentId,
        }),
      warn,
    );
    const viewer = await viewerLogin(octokit);
    if (comment) {
      const trusted = trustedAuthor(comment.data.user, viewer);
      const samePullRequest = comment.data.issue_url.endsWith(
        `/issues/${target.prNumber}`,
      );
      const marked = hasSummaryMarker(comment.data.body || "");
      if (trusted && samePullRequest && marked) {
        if (!options.checkOnly) run.commentId = commentId;
        run.state = decodeReviewState(comment.data.body || "") ?? {
          head: "",
          findings: [],
        };
        run.previousState = run.state;
        run.previousBody = comment.data.body
          ? stripReviewSessionMarkers(comment.data.body)
          : undefined;
        if (
          reviewConfigFromEnvironment().review_summary !== "off" &&
          !hasSession(comment.data.body || "", run, "active")
        ) {
          run.completed = hasSession(comment.data.body || "", run, "completed");
          run.superseded = !run.completed;
        }
      } else if (!options.checkOnly) {
        if (!trusted)
          throw new Error(
            `The prepared summary comment ${commentId} was written by ${comment.data.user?.login ?? "an unknown user"}, not by Droid.`,
          );
        if (!samePullRequest)
          throw new Error(
            `The prepared summary comment ${commentId} belongs to ${comment.data.issue_url}, not to PR #${target.prNumber}.`,
          );
        throw new Error(
          `The prepared summary comment ${commentId} has no summary marker for the ${reviewCheckName(run.securityOnly)} check; set the same REVIEW_CHECK_NAME in before and after.`,
        );
      }
    }
  }
  const checkId = Number(process.env.REVIEW_CHECK_ID);
  if (
    Number.isSafeInteger(checkId) &&
    checkId > 0 &&
    reviewConfigFromEnvironment().review_check_run
  ) {
    // A shared summary is not evidence that this run's check has finished.
    if (run.completed) run.superseded = true;
    run.completed = false;
    const check = await optionalGitHubOperation(
      () =>
        checkClient(octokit).rest.checks.get({
          owner: target.owner,
          repo: target.repo,
          check_run_id: checkId,
        }),
      warn,
    );
    if (check) {
      if (check.data.head_sha !== target.head)
        throw new Error(
          `The prepared check run ${checkId} is on commit ${check.data.head_sha}, not on the reviewed commit ${target.head}.`,
        );
      if (!expectedCheckExternalId)
        throw new Error(
          `The prepared check run ${checkId} cannot be bound to this workflow run because the run ID is unknown.`,
        );
      if (check.data.external_id !== expectedCheckExternalId)
        throw new Error(
          `The prepared check run ${checkId} belongs to workflow run ${check.data.external_id}, not to ${expectedCheckExternalId}.`,
        );
      const expectedNames = [
        ...new Set([reviewCheckName(false), reviewCheckName(true)]),
      ];
      if (!expectedNames.includes(check.data.name))
        throw new Error(
          `The prepared check run ${checkId} is named ${check.data.name}, not ${expectedNames.join(" or ")}; set the same REVIEW_CHECK_NAME in before and after.`,
        );
      run.checkId = checkId;
      // A configured name is the same for both kinds of run, so only the
      // default names tell a security-only check apart.
      if (reviewCheckName(false) !== reviewCheckName(true))
        run.securityOnly = check.data.name === reviewCheckName(true);
      run.completed = check.data.status === "completed";
    }
  }
  const reactionId = Number(process.env.REVIEW_REACTION_ID);
  const reactionTarget = Number(process.env.REVIEW_REACTION_TARGET);
  const reactionKind = process.env.REVIEW_REACTION_KIND;
  if (
    Number.isSafeInteger(reactionId) &&
    reactionId > 0 &&
    Number.isSafeInteger(reactionTarget) &&
    reactionTarget > 0 &&
    (reactionKind === "issue" ||
      reactionKind === "issue_comment" ||
      reactionKind === "review_comment")
  )
    run.reaction = {
      id: reactionId,
      targetId: reactionTarget,
      kind: reactionKind,
    };
  const pr = await optionalGitHubOperation(
    () =>
      octokit.rest.pulls.get({
        owner: target.owner,
        repo: target.repo,
        pull_number: target.prNumber,
      }),
    warn,
  );
  if (pr) {
    if (pr.data.head.sha !== target.head) run.superseded = true;
    run.pullRequest = {
      title: pr.data.title,
      body: pr.data.body || "",
      baseSha: pr.data.base.sha,
    };
  } else run.pullRequest = undefined;
  if (run.incrementalBaseSha !== run.state.head)
    run.incrementalBaseSha = undefined;
  return run;
}
/** Fetch a diff between immutable commits, never trust the model-writable on-disk artifact for resolution decisions. */
export async function fetchImmutableReviewDiff(
  octokit: Octokits,
  target: {
    owner: string;
    repo: string;
    base: string;
    head: string;
    direct?: boolean;
  },
): Promise<string> {
  if (
    !/^[a-f0-9]{7,64}$/i.test(target.base) ||
    !/^[a-f0-9]{7,64}$/i.test(target.head)
  )
    throw new Error("Review diff requires immutable base and head SHAs.");
  if (target.direct) {
    try {
      return execFileSync(
        "git",
        [
          "--no-replace-objects",
          "--no-pager",
          "diff",
          "--no-ext-diff",
          "--no-textconv",
          `${target.base}..${target.head}`,
        ],
        {
          encoding: "utf8",
          maxBuffer: 50 * 1024 * 1024,
          stdio: "pipe",
        },
      );
    } catch {
      // GitHub's comparison diff is three-dot. It is equivalent to the
      // required previous-tree diff only when the previous head is an ancestor.
      const comparison = await octokit.rest.repos.compareCommitsWithBasehead({
        owner: target.owner,
        repo: target.repo,
        basehead: `${target.base}...${target.head}`,
      });
      if (comparison.data.merge_base_commit?.sha !== target.base)
        throw new Error(
          "The previous reviewed tree is unavailable; refusing three-dot fixed eligibility.",
        );
    }
  }
  const response = await octokit.rest.repos.compareCommitsWithBasehead({
    owner: target.owner,
    repo: target.repo,
    basehead: `${target.base}...${target.head}`,
    mediaType: { format: "diff" },
  });
  const diff: unknown = response.data;
  if (typeof diff !== "string")
    throw new Error("GitHub did not return an immutable review diff.");
  return diff;
}
/**
 * Keeps the previous reviewed head's diff to this head, as preparation
 * computed it, for a posting step that runs no git: GitHub compares three-dot,
 * which cannot stand for the previous tree after a rebase. Only when
 * REVIEW_PRIOR_DIFF_PATH names a file the review session cannot write, as
 * posting trusts it for fixed eligibility.
 */
export async function savePreparedPriorDiff(
  range: { base: string; head: string },
  diff: string,
): Promise<void> {
  const file = process.env.REVIEW_PRIOR_DIFF_PATH;
  if (file) await fs.writeFile(file, JSON.stringify({ ...range, diff }));
}
/** The diff savePreparedPriorDiff kept for exactly this range, if any. */
export async function readPreparedPriorDiff(range: {
  base: string;
  head: string;
}): Promise<string | undefined> {
  const file = process.env.REVIEW_PRIOR_DIFF_PATH;
  if (!file) return undefined;
  let saved: { base?: unknown; head?: unknown; diff?: unknown } | null;
  try {
    saved = JSON.parse(await fs.readFile(file, "utf8"));
  } catch {
    return undefined;
  }
  return saved?.base === range.base &&
    saved.head === range.head &&
    typeof saved.diff === "string"
    ? saved.diff
    : undefined;
}
export function lifecycleWarning(
  run: ReviewLifecycleRun,
): (message: string) => void {
  return (message) => {
    if (!run.warned) {
      run.warned = true;
      core.warning(message);
    }
  };
}
function checkClient(octokit: Octokits): Octokits {
  return process.env.WORKFLOW_GITHUB_TOKEN
    ? createOctokit(process.env.WORKFLOW_GITHUB_TOKEN)
    : octokit;
}
type CommentAuthor =
  | { id?: number; login?: string; type?: string }
  | null
  | undefined;
function trustedAuthor(author: CommentAuthor, viewer?: string): boolean {
  const login = process.env.DROID_BOT_LOGIN || viewer;
  return (
    author?.id === DROID_APP_BOT_ID ||
    (!!author?.login &&
      (author.login === login ||
        // GitHub's GraphQL API names a bot without the "[bot]" its REST API adds.
        (author.type === "Bot" && `${author.login}[bot]` === login)))
  );
}
export async function viewerLogin(
  octokit: Octokits,
): Promise<string | undefined> {
  try {
    const result = await octokit.graphql<{ viewer: { login: string } }>(
      "query DroidViewer { viewer { login } }",
    );
    return result.viewer.login;
  } catch {
    return undefined;
  }
}
function sessionMarker(
  run: ReviewLifecycleRun,
  state: "active" | "completed",
): string {
  return `<!-- droid-review-${state}:v1 head=${run.head} run=${run.runId}${run.runAttempt ? ` attempt=${run.runAttempt}` : ""} -->`;
}
function hasSession(
  body: string,
  run: ReviewLifecycleRun,
  state: "active" | "completed",
): boolean {
  // A legacy marker can only authenticate the first (or unknown legacy) attempt.
  return (
    hasReviewSessionMarker(body, sessionMarker(run, state)) ||
    (run.runAttempt === "1" &&
      hasReviewSessionMarker(
        body,
        sessionMarker({ ...run, runAttempt: undefined }, state),
      ))
  );
}
/** Revalidate within each write attempt. GitHub offers no atomic comment CAS. */
async function ownsReviewSummary(
  octokit: Octokits,
  run: ReviewLifecycleRun,
  allowCompleted = false,
): Promise<boolean> {
  if (run.superseded || !run.commentId || !run.runId) return false;
  const viewer = await viewerLogin(octokit);
  const pr = await octokit.rest.pulls.get({
    owner: run.owner,
    repo: run.repo,
    pull_number: run.prNumber,
  });
  run.pullRequest = {
    title: pr.data.title,
    body: pr.data.body || "",
    baseSha: pr.data.base.sha,
  };
  const comment = await octokit.rest.issues.getComment({
    owner: run.owner,
    repo: run.repo,
    comment_id: run.commentId,
  });
  const body = comment.data.body || "";
  const trustedSummary =
    trustedAuthor(comment.data.user, viewer) &&
    comment.data.issue_url.endsWith(`/issues/${run.prNumber}`) &&
    hasSummaryMarker(body);
  const owned =
    pr.data.head.sha === run.head &&
    trustedSummary &&
    (hasSession(body, run, "active") ||
      (allowCompleted && hasSession(body, run, "completed")));
  if (!owned) {
    run.superseded = true;
    takeoverState.set(run, {
      sameHead: pr.data.head.sha === run.head,
      ...(trustedSummary
        ? {
            currentSummaryState: decodeReviewState(body) ?? {
              head: "",
              findings: [],
            },
          }
        : {}),
    });
  }
  return owned;
}
export async function findReviewSummary(options: {
  octokit: Octokits;
  owner: string;
  repo: string;
  prNumber: number;
}) {
  const viewer = await viewerLogin(options.octokit);
  for (let page = 1; ; page++) {
    const response = await retryWithBackoff(
      () =>
        options.octokit.rest.issues.listComments({
          owner: options.owner,
          repo: options.repo,
          issue_number: options.prNumber,
          per_page: 100,
          page,
        }),
      {
        initialDelayMs: 250,
        maxDelayMs: 1000,
        shouldRetry: (error) => !isPermissionError(error),
      },
    );
    const comment = response.data.find(
      (comment) =>
        trustedAuthor(comment.user, viewer) &&
        hasSummaryMarker(comment.body || ""),
    );
    if (comment || response.data.length < 100) return comment;
  }
}
export async function listDroidThreads(options: {
  octokit: Octokits;
  owner: string;
  repo: string;
  prNumber: number;
  includeCommentAuthors?: boolean;
}): Promise<DroidReviewThread[]> {
  const viewer = await viewerLogin(options.octokit);
  type Author = {
    __typename?: string;
    login: string;
    databaseId?: number;
  } | null;
  const byDroid = (author: Author | undefined) =>
    trustedAuthor(
      author
        ? {
            id: author.databaseId,
            login: author.login,
            type: author.__typename,
          }
        : null,
      viewer,
    );
  type ThreadNode = {
    id: string;
    isResolved: boolean;
    resolvedBy?: Author;
    path: string;
    line: number | null;
    diffSide?: "LEFT" | "RIGHT";
    startLine?: number | null;
    comments: {
      pageInfo?: { hasNextPage: boolean; endCursor: string | null };
      nodes: Array<{
        databaseId: number;
        body: string;
        url: string;
        author: Author;
      }>;
    };
  };
  const threads: DroidReviewThread[] = [];
  let cursor: string | null = null;
  do {
    const result: {
      repository: {
        pullRequest: {
          reviewThreads: {
            nodes: ThreadNode[];
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
          };
        };
      };
    } = await options.octokit.graphql(
      `query DroidReviewThreads($owner:String!,$repo:String!,$number:Int!,$cursor:String) {
        repository(owner:$owner,name:$repo) { pullRequest(number:$number) {
          reviewThreads(first:100,after:$cursor) { nodes { id isResolved resolvedBy { __typename login ... on User { databaseId } } path line diffSide startLine comments(first:100) {
            nodes { databaseId body url author { __typename login ... on User { databaseId } ... on Bot { databaseId } } }
            pageInfo { hasNextPage endCursor }
          } } pageInfo { hasNextPage endCursor } }
        } }
      }`,
      {
        owner: options.owner,
        repo: options.repo,
        number: options.prNumber,
        cursor,
      },
    );
    const page = result.repository.pullRequest.reviewThreads;
    for (const node of page.nodes) {
      const root = node.comments.nodes[0];
      if (!root || !byDroid(root.author)) continue;
      const marker = decodeFindingMarker(root.body);
      if (!marker) continue;
      const toComment = (
        comment: Pick<
          ThreadNode["comments"]["nodes"][number],
          "databaseId" | "body" | "author"
        >,
      ) => ({
        id: comment.databaseId,
        body: comment.body,
        byDroid: byDroid(comment.author),
        ...(options.includeCommentAuthors && comment.author
          ? {
              author: {
                id: comment.author.databaseId,
                login: comment.author.login,
              },
            }
          : {}),
      });
      const comments = node.comments.nodes.map(toComment);
      let commentPage = node.comments.pageInfo;
      const seenCursors = new Set<string>();
      while (commentPage?.hasNextPage) {
        const after = commentPage.endCursor;
        if (!after || seenCursors.has(after))
          throw new Error(
            "GitHub did not provide a new review-comment page cursor.",
          );
        seenCursors.add(after);
        const next = await options.octokit.graphql<{
          node: {
            comments: {
              nodes: Array<
                Pick<
                  ThreadNode["comments"]["nodes"][number],
                  "databaseId" | "body" | "author"
                >
              >;
              pageInfo: { hasNextPage: boolean; endCursor: string | null };
            };
          };
        }>(
          `query DroidReviewThreadComments($id:ID!,$cursor:String!) {
            node(id:$id) { ... on PullRequestReviewThread { comments(first:100,after:$cursor) {
              nodes { databaseId body author { __typename login ... on User { databaseId } ... on Bot { databaseId } } } pageInfo { hasNextPage endCursor }
            } } }
          }`,
          { id: node.id, cursor: after },
        );
        comments.push(...next.node.comments.nodes.map(toComment));
        commentPage = next.node.comments.pageInfo;
      }
      threads.push({
        nodeId: node.id,
        commentId: root.databaseId,
        body: root.body,
        path: node.path,
        line: node.line,
        side: node.diffSide,
        startLine: node.startLine,
        resolved: node.isResolved,
        resolvedByDroid: node.isResolved && byDroid(node.resolvedBy),
        url: root.url,
        findingId: marker.id,
        comments,
      });
    }
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (cursor);
  return threads;
}
export async function resolveDroidThread(options: {
  octokit: Octokits;
  owner: string;
  repo: string;
  prNumber: number;
  thread: DroidReviewThread;
  head?: string;
  reply?: boolean;
}): Promise<void> {
  if (options.thread.resolved) return;
  const reply =
    options.reply !== false && options.head
      ? fixedReplyBody(options.head)
      : undefined;
  if (
    reply &&
    !options.thread.comments.some((comment) => comment.body === reply)
  ) {
    const response =
      await options.octokit.rest.pulls.createReplyForReviewComment({
        owner: options.owner,
        repo: options.repo,
        pull_number: options.prNumber,
        comment_id: options.thread.commentId,
        body: reply,
      });
    options.thread.comments.push({
      id: response.data.id,
      body: reply,
      byDroid: true,
    });
  }
  const result = await options.octokit.graphql<{
    resolveReviewThread: { thread: { isResolved: boolean } };
  }>(
    "mutation DroidResolveThread($id:ID!) { resolveReviewThread(input:{threadId:$id}) { thread { id isResolved } } }",
    { id: options.thread.nodeId },
  );
  if (result.resolveReviewThread?.thread?.isResolved !== true)
    throw new Error("GitHub did not confirm thread resolution.");
  options.thread.resolved = true;
}
export async function reopenDroidThread(options: {
  octokit: Octokits;
  thread: DroidReviewThread;
}): Promise<void> {
  if (!options.thread.resolved) return;
  const result = await options.octokit.graphql<{
    unresolveReviewThread: { thread: { isResolved: boolean } };
  }>(
    "mutation DroidReopenThread($id:ID!) { unresolveReviewThread(input:{threadId:$id}) { thread { id isResolved } } }",
    { id: options.thread.nodeId },
  );
  if (result.unresolveReviewThread?.thread?.isResolved !== false)
    throw new Error("GitHub did not confirm thread reopening.");
  options.thread.resolved = false;
}
export async function resolveAllDroidThreads(options: {
  octokit: Octokits;
  owner: string;
  repo: string;
  prNumber: number;
}): Promise<number> {
  const threads = await listDroidThreads(options);
  let resolved = 0;
  for (const thread of threads.filter((t) => !t.resolved)) {
    await resolveDroidThread({ ...options, thread });
    resolved++;
  }
  const summary = await findReviewSummary(options);
  if (summary?.body) {
    const state = decodeReviewState(summary.body);
    if (state) {
      state.findings = state.findings.map((finding) => ({
        ...finding,
        state: "dismissed",
      }));
      await options.octokit.rest.issues.updateComment({
        owner: options.owner,
        repo: options.repo,
        comment_id: summary.id,
        body: replaceState(summary.body, state),
      });
    }
  }
  return resolved;
}
function replaceState(body: string, state: ReviewState): string {
  return `${body.replace(/<!--\s*droid-review-state:v1[\s\S]*?-->/g, "").trim()}\n\n${encodeReviewState(state)}`;
}
export async function setReviewPaused(options: {
  octokit: Octokits;
  owner: string;
  repo: string;
  prNumber: number;
  paused: boolean;
}): Promise<void> {
  const comment = await findReviewSummary(options);
  const state = decodeReviewState(comment?.body || "") ?? {
    head: "",
    findings: [],
  };
  state.paused = options.paused;
  if (!options.paused) state.autoRunCount = 0;
  const body = replaceState(comment?.body || summaryMarker(), state);
  if (comment)
    await options.octokit.rest.issues.updateComment({
      owner: options.owner,
      repo: options.repo,
      comment_id: comment.id,
      body,
    });
  else
    await options.octokit.rest.issues.createComment({
      owner: options.owner,
      repo: options.repo,
      issue_number: options.prNumber,
      body,
    });
}
async function createEyes(
  octokit: Octokits,
  context: ParsedGitHubContext,
  run: ReviewLifecycleRun,
  enabled: boolean,
): Promise<void> {
  if (!enabled) return;
  const target =
    "comment" in context.payload
      ? context.payload.comment.id
      : context.entityNumber;
  const kind =
    context.eventName === "pull_request_review_comment"
      ? "review_comment"
      : context.eventName === "issue_comment"
        ? "issue_comment"
        : "issue";
  const response = await optionalGitHubOperation(
    () =>
      kind === "review_comment"
        ? octokit.rest.reactions.createForPullRequestReviewComment({
            owner: run.owner,
            repo: run.repo,
            comment_id: target,
            content: "eyes",
          })
        : kind === "issue_comment"
          ? octokit.rest.reactions.createForIssueComment({
              owner: run.owner,
              repo: run.repo,
              comment_id: target,
              content: "eyes",
            })
          : octokit.rest.reactions.createForIssue({
              owner: run.owner,
              repo: run.repo,
              issue_number: target,
              content: "eyes",
            }),
    lifecycleWarning(run),
  );
  // 200 means the token user already had this shared reaction, not a new run-owned award.
  if (response?.status === 201)
    run.reaction = { id: response.data.id, kind, targetId: target };
}
export async function prepareReviewLifecycle(options: {
  octokit: Octokits;
  context: ParsedGitHubContext;
  headSha: string;
  runAttempt?: string;
  baseSha?: string;
  securityOnly?: boolean;
  full?: boolean;
  trackingCommentId?: number;
  skipReason?: string | null;
}): Promise<{
  commentId: number;
  state: ReviewState;
  incrementalBaseSha?: string;
  skipReason?: string;
  run: ReviewLifecycleRun;
  priorSummaryAuthor?: { id: number; login: string } | null;
}> {
  // Capture before any awaited operation, never recover identity from the cache.
  const runAttempt = validatedRunAttempt(
    options.runAttempt ?? process.env.GITHUB_RUN_ATTEMPT,
  );
  const { owner, repo } = options.context.repository;
  let existing;
  let lookupFailed = false;
  try {
    existing = await findReviewSummary({
      octokit: options.octokit,
      owner,
      repo,
      prNumber: options.context.entityNumber,
    });
  } catch {
    lookupFailed = true;
  }
  const state = decodeReviewState(existing?.body || "") ?? {
    head: "",
    findings: [],
  };
  const config =
    options.context.inputs.reviewConfig ?? reviewConfigFromEnvironment();
  const automatic = !isManualReviewRequest(
    options.context,
    options.securityOnly ? "security" : "code",
  );
  const plan = planIncrementalReview({
    state,
    head: options.headSha,
    full: options.full,
    automatic,
    incremental: config.review_incremental,
    maxAutoRuns: config.review_max_auto_runs,
  });
  const run: ReviewLifecycleRun = {
    owner,
    repo,
    prNumber: options.context.entityNumber,
    commentId: existing?.id || options.trackingCommentId || 0,
    head: options.headSha,
    runId: options.context.runId,
    runAttempt,
    base: options.baseSha || process.env.REVIEW_BASE_SHA,
    state,
    previousBody: existing?.body
      ? stripReviewSessionMarkers(existing.body)
      : undefined,
    automatic,
    securityOnly: !!options.securityOnly,
    full: options.full,
    startedAt: new Date().toISOString(),
    steps: [],
    ...plan,
    ...(options.skipReason ? { skipReason: options.skipReason } : {}),
  };
  const warn = lifecycleWarning(run);
  if (lookupFailed)
    warn(
      "Droid could not read review metadata. Check pull-requests: write permissions; this review will continue without incremental memory.",
    );
  const jobUrl = reviewJobUrl(run);
  // A skipped run completes its check as neutral. On a head that already has
  // a Droid Review check, that check would become the latest and hide the
  // other one's result from branch protection, so the run creates none there.
  const leaveChecksAlone =
    !!run.skipReason &&
    config.review_check_run &&
    (await hasOtherReviewCheck({
      octokit: checkClient(options.octokit),
      owner,
      repo,
      head: run.head,
      securityOnly: run.securityOnly,
      warn,
    }));
  if (!leaveChecksAlone)
    run.checkId = await createReviewCheck({
      octokit: checkClient(options.octokit),
      owner,
      repo,
      head: run.head,
      runId: run.runId,
      runAttempt: run.runAttempt || "1",
      securityOnly: run.securityOnly,
      enabled: config.review_check_run,
      jobUrl,
      warn,
    });
  await createEyes(
    options.octokit,
    options.context,
    run,
    config.review_reactions && config.review_summary !== "off",
  );
  const input: ReviewRenderInput = {
    state: run.skipReason ? "skipped" : "in_progress",
    head: run.head,
    base: run.base,
    jobUrl,
    depth: config.review_depth,
    startedAt: run.startedAt,
    previousBody: run.previousBody,
    previousHead: state.head,
    reviewState: state,
    skipReason: run.skipReason,
  };
  const rendered = renderReviewSummary(input);
  const body = `${config.review_summary === "description" ? renderReviewStateNote(state) : rendered}\n\n${sessionMarker(run, "active")}`;
  // If the lookup failed we can't tell whether a summary already exists, so
  // creating one could duplicate it.
  const response =
    config.review_summary === "off" || (lookupFailed && !run.commentId)
      ? undefined
      : await optionalGitHubOperation<{ data: { id: number } }>(
          () =>
            run.commentId
              ? options.octokit.rest.issues.updateComment({
                  owner,
                  repo,
                  comment_id: run.commentId,
                  body,
                })
              : options.octokit.rest.issues.createComment({
                  owner,
                  repo,
                  issue_number: run.prNumber,
                  body,
                }),
          warn,
        );
  if (response) run.commentId = response.data.id;
  if (config.review_summary === "description")
    await publishDescriptionSummary(options.octokit, run, input);
  for (const [key, value] of Object.entries({
    repo_owner: owner,
    repo_name: repo,
    pr_number: run.prNumber,
    review_head_sha: run.head,
    review_base_sha: run.base || "",
    review_comment_id: run.commentId,
    review_check_id: run.checkId || "",
    review_started_at: run.startedAt,
    review_incremental_base_sha: run.incrementalBaseSha || "",
    review_reaction_id: run.reaction?.id || "",
    review_reaction_target: run.reaction?.targetId || "",
    review_reaction_kind: run.reaction?.kind || "",
    review_automatic: String(run.automatic),
    review_security_only: String(run.securityOnly),
    review_skipped: String(!!run.skipReason),
  }))
    core.setOutput(key, value);
  await saveReviewLifecycle(run);
  if (run.skipReason)
    await finishReviewLifecycle({ octokit: options.octokit, run, input });
  else
    await advanceReviewLifecycle({
      octokit: options.octokit,
      run,
      name: "Gathering PR context",
    });
  return {
    commentId: run.commentId,
    state,
    priorSummaryAuthor: existing?.user,
    incrementalBaseSha: run.incrementalBaseSha,
    skipReason: run.skipReason,
    run,
  };
}
export async function advanceReviewLifecycle(options: {
  octokit: Octokits;
  run?: ReviewLifecycleRun;
  name: string;
  completedName?: string;
}): Promise<void> {
  const run = options.run ?? (await loadBoundReviewLifecycle(options.octokit));
  if (!run || run.completed) return;
  const elapsed = (Date.now() - Date.parse(run.startedAt)) / 1000;
  const previous = run.steps.at(-1);
  if (previous?.status === "running" && previous.name === options.name) return;
  if (previous?.status === "running") {
    previous.name =
      options.completedName ||
      previous.name.replace(/^Gathering /, "Gathered ");
    previous.status = "completed";
    previous.durationSeconds = Math.max(
      0,
      elapsed -
        run.steps
          .slice(0, -1)
          .reduce((sum, step) => sum + (step.durationSeconds || 0), 0),
    );
  }
  run.steps.push({ name: options.name, status: "running" });
  const output = renderCheckRun({
    state: "in_progress",
    phase: "in_progress",
    head: run.head,
    steps: run.steps,
  });
  await updateReviewCheck({
    octokit: checkClient(options.octokit),
    owner: run.owner,
    repo: run.repo,
    checkId: run.checkId,
    status: "in_progress",
    ...output,
    // A hosted run's before opens the check before its session exists, so
    // the link REVIEW_JOB_URL names can change between parts.
    jobUrl: reviewJobUrl(run),
    warn: lifecycleWarning(run),
  });
  await saveReviewLifecycle(run);
}
function reviewJobUrl(run: ReviewLifecycleRun): string {
  return githubJobUrl(run.owner, run.repo, run.runId);
}
/**
 * Picks the highest-priority failed step's error message together with that
 * same step's structured error code so message and code never get mismatched
 * across pipeline steps.
 */
export function selectStepError(
  env: NodeJS.ProcessEnv,
  options: { includePrepare?: boolean } = {},
): { message?: string; code?: ReviewErrorCode } {
  const candidates: Array<{ message?: string; code?: string }> = [
    {
      message: env.DROID_POST_ERROR_MESSAGE,
      code: env.DROID_POST_ERROR_CODE,
    },
    {
      message: env.DROID_VALIDATOR_ERROR_MESSAGE,
      code: env.DROID_VALIDATOR_ERROR_CODE,
    },
    {
      message: env.DROID_ERROR_MESSAGE,
      code: env.DROID_ERROR_CODE,
    },
    ...(options.includePrepare === false
      ? []
      : [
          {
            message: env.PREPARE_ERROR,
            code: env.PREPARE_ERROR_CODE,
          },
        ]),
  ];
  for (const candidate of candidates) {
    const message = candidate.message?.trim() || undefined;
    const code = parseReviewErrorCode(candidate.code);
    if (message || code) {
      return { message, code };
    }
  }
  return {};
}
/**
 * Returns false when no summary was rendered, the one rendered dropped or
 * capped the findings list, or no write that carries it succeeded, so the
 * caller can report findings that only the summary carries. A run that a
 * newer one took over returns true.
 */
/** Complete a superseded run's check/step summary using the lifecycle's skipped policy. */
export async function finishSupersededReviewLifecycle(options: {
  octokit: Octokits;
  run: ReviewLifecycleRun;
  preserveBlocking?: boolean;
}): Promise<void> {
  options.run.superseded = true;
  await finishReviewLifecycle({
    octokit: options.octokit,
    run: options.run,
    preserveBlocking: options.preserveBlocking,
  });
}
export async function finishReviewLifecycle(options: {
  octokit: Octokits;
  run?: ReviewLifecycleRun;
  input?: ReviewRenderInput;
  error?: string;
  errorCode?: ReviewErrorCode;
  preserveBlocking?: boolean;
}): Promise<boolean> {
  const run = options.run ?? (await loadBoundReviewLifecycle(options.octokit));
  if (!run || run.completed) return true;
  const failed = Boolean(options.error || options.errorCode);
  const prior = options.input ?? run.renderInput ?? { state: "failed" };
  let input: ReviewRenderInput = {
    ...prior,
    head: run.head,
    base: run.base,
    reviewState: run.state,
    durationSeconds: (Date.now() - Date.parse(run.startedAt)) / 1000,
    notice: process.env.MODEL_FALLBACK_NOTE?.trim() || undefined,
    ...(failed
      ? {
          state: "failed",
          error: options.error,
          errorCode: options.errorCode,
          jobUrl: prior.jobUrl ?? (run.runId ? reviewJobUrl(run) : undefined),
        }
      : {}),
    ...(run.superseded
      ? {
          state: "skipped",
          skipReason: SUPERSEDED_SKIP_REASON,
        }
      : {}),
  };
  // Only the GitHub Actions run page shows the job summary.
  const jobSummaryUrl =
    process.env.GITHUB_STEP_SUMMARY &&
    !process.env.REVIEW_JOB_URL &&
    run.runId &&
    unlistedFindingCount(input) > 0
      ? reviewJobUrl(run)
      : undefined;
  if (input.state === "failed") input.jobSummaryUrl = jobSummaryUrl;
  let stepInput = input;
  if (
    !failed &&
    !run.superseded &&
    ["clean", "findings"].includes(input.state) &&
    (run.securityOnly || process.env.SECURITY_REVIEW_ENABLED === "true") &&
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(run.head)
  )
    run.state.securityReviewedHead = run.head;
  const warn = lifecycleWarning(run);
  const config = reviewConfigFromEnvironment();
  const writesSummaryComment =
    !!run.commentId && !run.superseded && config.review_summary !== "off";
  const terminalBody = (rendered: string, value: ReviewRenderInput) =>
    fitReviewOutput(
      { ...value, reviewState: decodeReviewState(rendered) || run.state },
      (candidate) =>
        `${
          config.review_summary === "description"
            ? renderReviewStateNote(candidate.reviewState)
            : redactCredentials(renderReviewSummary(candidate))
        }\n\n${sessionMarker(run, "completed")}`,
    );
  let summarized = false;
  let body: string | undefined;
  try {
    const rendered = redactCredentials(renderReviewSummary(input));
    if (writesSummaryComment) body = terminalBody(rendered, input);
    summarized = true;
  } catch (error) {
    run.state = run.previousState || { head: "", findings: [] };
    const failedInput: ReviewRenderInput = {
      state: "failed",
      head: run.head,
      base: run.base,
      repositoryUrl: input.repositoryUrl,
      reviewState: run.state,
      findings: input.findings,
      error: redactCredentials(
        error instanceof Error
          ? error.message
          : "The rendered review exceeded the platform output limit.",
      ),
      ...(error instanceof ReviewOutputBudgetError
        ? { errorCode: error.errorCode }
        : {}),
      jobUrl: input.jobUrl,
      jobSummaryUrl,
    };
    // The job summary has room for the list that a smaller tier drops.
    stepInput = failedInput;
    // `input` takes each tier before it renders, so the check run below
    // still completes on the smallest failed input when none fits.
    for (const candidate of [
      failedInput,
      { ...failedInput, findings: undefined },
      {
        ...failedInput,
        repositoryUrl: undefined,
        findings: undefined,
        reviewState: proseFreeState(run.state),
      },
    ]) {
      input = candidate;
      try {
        const rendered = redactCredentials(renderReviewSummary(candidate));
        // A tier that fits only without the session marker would fail the
        // comment write below, so choose it by the exact comment body.
        if (writesSummaryComment) body = terminalBody(rendered, candidate);
        summarized = true;
        break;
      } catch {}
    }
    if (!summarized)
      core.warning(
        "Droid could not render a failed review summary; the summary comment was left unchanged.",
      );
  }
  // Written before the comment when the comment links to it; otherwise
  // deferred until after summary ownership revalidation so a late takeover
  // renders the skipped summary instead of stale review output.
  let stepListed = false;
  let stepSummaryAttempted = false;
  const writeStepSummary = async (): Promise<void> => {
    stepSummaryAttempted = true;
    if (!process.env.GITHUB_STEP_SUMMARY || run.stepSummaryWritten) return;
    let complete: string | undefined;
    if (stepInput.state === "failed")
      try {
        complete = renderStepSummary(stepInput, true);
      } catch {}
    try {
      await fs.appendFile(
        process.env.GITHUB_STEP_SUMMARY,
        `${redactCredentials(complete ?? renderStepSummary(input))}\n`,
      );
      stepListed = true;
      run.stepSummaryWritten = true;
    } catch {
      core.warning("Droid could not write the job step summary.");
    }
    if (
      input.jobSummaryUrl &&
      unlistedFindingCount(input) > 0 &&
      !(complete && stepListed)
    ) {
      input = { ...input, jobSummaryUrl: undefined };
      if (body !== undefined)
        try {
          body = terminalBody(
            redactCredentials(renderReviewSummary(input)),
            input,
          );
        } catch {
          body = undefined;
          core.warning(
            "Droid could not render the summary without its job summary link; the summary comment was left unchanged.",
          );
        }
    }
  };
  if (input.jobSummaryUrl) await writeStepSummary();
  let terminalWriteAttempted = false;
  // Summary-only findings count as listed only once a write carrying them
  // succeeds, the job step summary included; a newer run that took over the
  // summary owns them instead.
  let listed = false;
  const commentBody = body;
  if (commentBody !== undefined)
    listed = !!(await optionalGitHubOperation(async () => {
      if (
        !(await ownsReviewSummary(options.octokit, run, terminalWriteAttempted))
      )
        return;
      terminalWriteAttempted = true;
      return options.octokit.rest.issues.updateComment({
        owner: run.owner,
        repo: run.repo,
        comment_id: run.commentId,
        body: commentBody,
      });
    }, warn));
  if (summarized && !run.superseded && config.review_summary === "description")
    listed = await publishDescriptionSummary(options.octokit, run, input);
  const policy = {
    failOnSeverity: config.fail_on_severity,
    securityBlockOnCritical: config.security_block_on_critical,
    securityBlockOnHigh: config.security_block_on_high,
  };
  let otherReviewCheck: boolean | undefined;
  const checkOtherReview = async (onError: boolean): Promise<boolean> => {
    if (otherReviewCheck !== undefined) return otherReviewCheck;
    if (!run.checkId) return false;
    otherReviewCheck = await hasOtherReviewCheck({
      octokit: checkClient(options.octokit),
      owner: run.owner,
      repo: run.repo,
      head: run.head,
      securityOnly: run.securityOnly,
      exceptId: run.checkId,
      warn,
      onError,
    });
    return otherReviewCheck;
  };
  if (run.superseded && input.state !== "skipped") {
    const takeover = takeoverState.get(run);
    // A same-head run that skips review can claim the sticky summary without
    // creating a replacement check. Preserve validated blocking findings when
    // this check is still the sole review check on the head.
    const preserveBlockingOnSoleCheck =
      Boolean(run.checkId) &&
      Boolean(takeover?.sameHead) &&
      reviewCheckConclusion(prior.findings || [], policy) === "failure" &&
      !(await checkOtherReview(false));
    if (preserveBlockingOnSoleCheck) {
      takeoverState.set(run, {
        ...takeover,
        sameHead: true,
        preservedBlocking: true,
      });
    } else {
      const matchingCurrentState =
        takeover?.sameHead && takeover.currentSummaryState?.head === run.head
          ? takeover.currentSummaryState
          : undefined;
      run.state = matchingCurrentState ||
        run.previousState || { head: "", findings: [] };
      input = {
        ...input,
        state: "skipped",
        skipReason: SUPERSEDED_SKIP_REASON,
        reviewState: run.state,
      };
      stepInput = input;
    }
  }
  if (!stepSummaryAttempted) await writeStepSummary();
  const last = run.steps.at(-1);
  if (last?.status === "running") {
    last.status = failed ? "failed" : "completed";
    if (!failed && last.name === "Posting review") last.name = "Posted review";
    last.durationSeconds = Math.max(
      0,
      (input.durationSeconds || 0) -
        run.steps
          .slice(0, -1)
          .reduce((sum, step) => sum + (step.durationSeconds || 0), 0),
    );
  }
  // A validated blocking finding still blocks when the review or its summary
  // failed afterwards.
  let conclusion =
    reviewCheckConclusion(prior.findings || [], policy) === "failure"
      ? "failure"
      : reviewCheckConclusion(
          input.findings || [],
          policy,
          failed || input.state === "failed",
        );
  if (input.state === "skipped")
    // A check made before the run knew it would skip must not pass the head
    // over another Droid Review check while the findings it skipped to block.
    conclusion = options.preserveBlocking
      ? "failure"
      : run.checkId &&
          reviewCheckConclusion(stateFindings(run.state), policy) ===
            "failure" &&
          (await checkOtherReview(true))
        ? "failure"
        : "neutral";
  let output: ReturnType<typeof renderCheckRun>;
  try {
    output = renderCheckRun({
      ...input,
      phase: "completed",
      steps: run.steps,
    });
  } catch {
    core.warning("Droid could not render the review check details.");
    output = {
      title: input.state === "failed" ? "Review failed" : "Review finished",
      summary: "Droid could not render the details of this review.",
      text: "",
    };
  }
  if (
    config.review_summary === "off" &&
    !run.superseded &&
    input.findings?.some((finding) => finding.outside_diff)
  )
    try {
      output.text = fitReviewOutput(
        { ...input, reviewState: undefined, previousBody: undefined },
        (candidate) =>
          `${renderReviewSummary(candidate)}\n\n${renderCheckRun({ ...candidate, phase: "completed" }).text}`,
      );
      listed = true;
    } catch {
      core.warning(
        "Droid could not add findings without an inline comment to the review check.",
      );
    }
  const checkWritten = await updateReviewCheck({
    octokit: checkClient(options.octokit),
    owner: run.owner,
    repo: run.repo,
    checkId: run.checkId,
    status: "completed",
    conclusion,
    ...output,
    jobUrl: reviewJobUrl(run),
    warn,
  });
  if (config.review_summary === "off") listed &&= checkWritten;
  if (config.review_reactions && run.reaction && !run.superseded) {
    const { id, targetId, kind } = run.reaction;
    await optionalGitHubOperation(async () => {
      if (!(await ownsReviewSummary(options.octokit, run, true))) return;
      return kind === "review_comment"
        ? options.octokit.rest.reactions.deleteForPullRequestComment({
            owner: run.owner,
            repo: run.repo,
            comment_id: targetId,
            reaction_id: id,
          })
        : kind === "issue_comment"
          ? options.octokit.rest.reactions.deleteForIssueComment({
              owner: run.owner,
              repo: run.repo,
              comment_id: targetId,
              reaction_id: id,
            })
          : options.octokit.rest.reactions.deleteForIssue({
              owner: run.owner,
              repo: run.repo,
              issue_number: targetId,
              reaction_id: id,
            });
    }, warn);
    // Failures are explained by the summary above, not an ambiguous reaction.
    const content = input.state === "clean" ? "hooray" : undefined;
    if (content)
      await optionalGitHubOperation(async () => {
        if (!(await ownsReviewSummary(options.octokit, run, true))) return;
        return kind === "review_comment"
          ? options.octokit.rest.reactions.createForPullRequestReviewComment({
              owner: run.owner,
              repo: run.repo,
              comment_id: targetId,
              content,
            })
          : kind === "issue_comment"
            ? options.octokit.rest.reactions.createForIssueComment({
                owner: run.owner,
                repo: run.repo,
                comment_id: targetId,
                content,
              })
            : options.octokit.rest.reactions.createForIssue({
                owner: run.owner,
                repo: run.repo,
                issue_number: targetId,
                content,
              });
      }, warn);
  }
  run.completed = true;
  run.renderInput = input;
  await saveReviewLifecycle(run);
  // This run's findings are listed first, so one goes unlisted only when
  // they alone pass the row cap; older findings past it do not fail the step.
  const unlistedFromThisRun = unlistedFindingCount({
    ...input,
    findings: input.findings?.filter((finding) => finding.isNew !== false),
  });
  return (
    summarized &&
    input.findings === prior.findings &&
    (!!run.superseded ||
      ((listed || stepListed) &&
        (input.state !== "failed" || unlistedFromThisRun === 0)))
  );
}
export function stateFindings(state: ReviewState): ReviewFinding[] {
  return state.findings.flatMap((item) => {
    const finding =
      item.finding ??
      (item.path && (item.body || item.title)
        ? normalizeFinding({
            ...item,
            severity: item.sev,
            body: item.body || item.title,
          })
        : undefined);
    return finding
      ? [
          {
            ...finding,
            state: item.state,
            threadUrl: item.url || finding.threadUrl,
            threadId: item.threadId || item.thread || finding.threadId,
          },
        ]
      : [];
  });
}

/** Only exact top-level marker pairs own description text, one pair per check name. */
export function replaceReviewDescription(
  body: string,
  summary: string,
  checkName = reviewCheckNameFromEnvironment(),
): string {
  const range = findReviewSummaryRange(body, "github", checkName);
  const { start, end } = reviewSummaryDelimiters("github", checkName);
  const block = `${start}\n<a id="droid-review-summary"></a>\n\n${summary}\n${end}`;
  if (!range)
    return `${body}${body && !body.endsWith("\n\n") ? (body.endsWith("\n") ? "\n" : "\n\n") : ""}${block}`;
  return body.slice(0, range.start) + block + body.slice(range.end);
}
async function publishDescriptionSummary(
  octokit: Octokits,
  run: ReviewLifecycleRun,
  input: ReviewRenderInput,
): Promise<boolean> {
  return !!(await optionalGitHubOperation(async () => {
    if (!(await ownsReviewSummary(octokit, run, true))) return;
    const body = replaceReviewDescription(
      run.pullRequest!.body,
      renderReviewSummary(input),
    );
    return octokit.rest.pulls.update({
      owner: run.owner,
      repo: run.repo,
      pull_number: run.prNumber,
      body,
    });
  }, lifecycleWarning(run)));
}
