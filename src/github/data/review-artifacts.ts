import { execFileSync } from "child_process";
import { readFileSync } from "fs";
import { writeFile, mkdir, readFile } from "fs/promises";
import { createHash } from "crypto";
import type { Octokits } from "../api/client";
import type { ReviewArtifacts } from "../../create-prompt/types";
import { retryWithBackoff } from "../../utils/retry";
import { ghAuthenticatedGit } from "./pr-checkout";
import {
  reviewConfigFromEnvironment,
  shouldIgnoreReviewPath,
} from "../../core/review/config";
import {
  changedFindingCandidates,
  identicalReviewDiffSkipReason,
} from "../../core/review/incremental";
import {
  fetchImmutableReviewDiff,
  finishReviewLifecycle,
  type prepareReviewLifecycle,
  readReviewLifecycle,
  saveReviewLifecycle,
  savePreparedPriorDiff,
  stateFindings,
} from "../operations/review-lifecycle";
import { redactCredentials } from "../../utils/redact-credentials";
import {
  normalizePatchPath,
  pathsFromDiffHeader,
} from "../../core/review/validated/diff";
import { record } from "../../core/review/validated/finding";
import { prepareReviewBaseRef } from "../../core/review/base-ref";
import { createGitRunner, type GitRunner } from "../../utils/git";
import {
  collectCommentPages,
  createCommentTrust,
  trustedComments,
} from "./comment-trust";

const DIFF_MAX_BUFFER = 50 * 1024 * 1024; // 50MB buffer for large diffs

/**
 * The PR head's merge base with `refs/remotes/origin/<baseRef>` when a shallow
 * clone already holds it as the full history would, or undefined after
 * logging why not. Git computes a merge base in a shallow clone over the
 * history it has, so it is the full history's only when no shallow boundary
 * sits between either side and that merge base: then a cut hides no newer
 * common ancestor. The ref must also be at `baseSha`, the PR's base commit,
 * since fetching the base branch would otherwise move it, and
 * `incrementalBaseSha` must be present, since unshallowing would otherwise
 * bring it. A clone that does not show all this, such as actions/checkout's
 * depth-1 clone, takes the fetches as before.
 */
function shallowCloneMergeBase(
  git: GitRunner,
  headRevision: string,
  baseRef: string,
  {
    baseSha,
    incrementalBaseSha,
  }: { baseSha?: string; incrementalBaseSha?: string },
): string | undefined {
  const run = (args: string[]) => {
    const result = git(args);
    if (result.status !== 0) {
      throw new Error(`git ${args[0]} failed: ${result.stderr.trim()}`);
    }
    return result.stdout.trim();
  };
  const declined = (reason: string) => {
    console.log(`The shallow clone may lack the merge base (${reason})`);
    return undefined;
  };
  if (!baseSha) return declined("the PR's base commit is unknown");
  try {
    const base = `refs/remotes/origin/${baseRef}`;
    const baseTip = run(["rev-parse", "--verify", `${base}^{commit}`]);
    if (baseTip.toLowerCase() !== baseSha.toLowerCase()) {
      return declined(`${base} is at ${baseTip}, not the PR's base ${baseSha}`);
    }
    if (
      incrementalBaseSha &&
      git(["cat-file", "-e", `${incrementalBaseSha}^{commit}`]).status !== 0
    ) {
      return declined("it lacks the previously reviewed commit");
    }
    const mergeBase = run(["merge-base", headRevision, base]);
    const boundaries = new Set(
      readFileSync(run(["rev-parse", "--git-path", "shallow"]), "utf8")
        .split("\n")
        .filter(Boolean),
    );
    const cut = run(["rev-list", headRevision, base, `^${mergeBase}`])
      .split("\n")
      .find((commit) => boundaries.has(commit));
    if (cut) return declined(`a shallow boundary at ${cut} is above it`);
    return mergeBase;
  } catch (error) {
    return declined(error instanceof Error ? error.message : String(error));
  }
}
/**
 * Compute the PR diff and store it on disk.
 *
 * Tries git merge-base first (requires sufficient history). When that
 * fails (e.g. shallow clone without unshallow support) it falls back
 * to `gh pr diff` which always works.
 *
 * `headRevision` is the git revision holding the PR head (default `HEAD`).
 * Null means the head commit is not available locally, so only
 * `gh pr diff` is tried.
 */
export async function computeAndStoreDiff(
  baseRef: string,
  tempDir: string,
  options?: {
    githubToken?: string;
    prNumber?: number;
    headRevision?: string | null;
    /** The PR's base commit, which `refs/remotes/origin/<baseRef>` must be at for a shallow clone to skip the fetches. */
    baseSha?: string;
    incrementalBaseSha?: string;
    onDiff?: (diff: string) => void;
    onRangeSelected?: (base: string, incremental: boolean) => void;
  },
): Promise<string> {
  const promptsDir = `${tempDir}/droid-prompts`;
  await mkdir(promptsDir, { recursive: true });
  const headRevision =
    options?.headRevision === undefined ? "HEAD" : options.headRevision;

  let diff: string;
  try {
    if (headRevision === null) {
      throw new Error("PR head commit is not available locally");
    }
    const githubToken = options?.githubToken;
    const gitFetch = (args: string[]) =>
      execFileSync("git", githubToken ? ghAuthenticatedGit(args) : args, {
        encoding: "utf8",
        stdio: "pipe",
        env: githubToken
          ? { ...process.env, GH_TOKEN: githubToken }
          : process.env,
      });

    const incrementalBaseSha =
      options?.incrementalBaseSha &&
      /^[a-f0-9]{7,64}$/i.test(options.incrementalBaseSha)
        ? options.incrementalBaseSha
        : undefined;
    const localGit = createGitRunner(process.cwd(), {
      env: { GIT_NO_LAZY_FETCH: "1" },
    });
    const shallow =
      localGit(["rev-parse", "--is-shallow-repository"]).stdout.trim() ===
      "true";
    const provenMergeBase = shallow
      ? shallowCloneMergeBase(localGit, headRevision, baseRef, {
          baseSha: options?.baseSha,
          incrementalBaseSha,
        })
      : undefined;
    if (provenMergeBase) {
      console.log(
        `The shallow clone already holds the merge base with ${baseRef}; skipping unshallow and the base branch fetch`,
      );
    } else {
      // Unshallow the repo if it's a shallow clone (needed for merge-base)
      try {
        if (shallow) gitFetch(["fetch", "--unshallow"]);
        console.log("Unshallowed repository");
      } catch {
        console.log("Repository already has full history");
      }

      // Fetch the base branch (it may not exist locally yet)
      try {
        // refs/heads/ keeps a branch name that starts with "-" from reading
        // as an option.
        gitFetch([
          "fetch",
          "origin",
          `refs/heads/${baseRef}:refs/remotes/origin/${baseRef}`,
        ]);
        console.log(`Fetched base branch: ${baseRef}`);
      } catch {
        console.log(
          `Base branch fetch skipped (may already exist): ${baseRef}`,
        );
      }
    }

    let incrementalBase: string | undefined;
    if (incrementalBaseSha) {
      try {
        execFileSync(
          "git",
          ["cat-file", "-e", `${incrementalBaseSha}^{commit}`],
          {
            encoding: "utf8",
            stdio: "pipe",
          },
        );
        incrementalBase = incrementalBaseSha;
      } catch {
        console.log(
          "The previous reviewed commit is unavailable; reviewing the full PR.",
        );
      }
    }
    let headMergeBase = provenMergeBase;
    const fullMergeBase = () =>
      (headMergeBase ??= execFileSync(
        "git",
        ["merge-base", headRevision, `refs/remotes/origin/${baseRef}`],
        { encoding: "utf8" },
      ).trim());
    const previousHead = incrementalBase;
    if (previousHead) {
      // Merging the base branch in (GitHub's "Update branch") or rebasing
      // onto it moves the PR's merge base. The previous head then lacks
      // upstream commits the current head has, and previous..head would
      // present other people's changes as the PR's new work.
      try {
        const previousMergeBase = execFileSync(
          "git",
          ["merge-base", previousHead, `refs/remotes/origin/${baseRef}`],
          { encoding: "utf8", stdio: "pipe" },
        ).trim();
        if (previousMergeBase !== fullMergeBase()) {
          console.log(
            `The merge base with ${baseRef} moved since ${previousHead.slice(0, 7)} was reviewed (the base branch was merged in or the branch was rebased); reviewing the full PR.`,
          );
          incrementalBase = undefined;
        }
      } catch {
        console.log(
          `Could not find the merge base of ${previousHead.slice(0, 7)} with ${baseRef}; reviewing the full PR.`,
        );
        incrementalBase = undefined;
      }
    }
    const mergeBase = incrementalBase ?? fullMergeBase();

    diff = execFileSync(
      "git",
      ["--no-pager", "diff", `${mergeBase}..${headRevision}`],
      { encoding: "utf8", maxBuffer: DIFF_MAX_BUFFER },
    );
    options?.onRangeSelected?.(mergeBase, !!incrementalBase);
  } catch {
    // Fallback: use gh CLI to get the diff (works even with shallow clones)
    // Retry since gh CLI can have transient rate-limit or network failures
    if (options?.githubToken && options?.prNumber) {
      console.log(
        "Git merge-base failed, falling back to gh pr diff for PR diff",
      );
      diff = await retryWithBackoff(
        () =>
          Promise.resolve(
            execFileSync("gh", ["pr", "diff", String(options.prNumber)], {
              encoding: "utf8",
              maxBuffer: DIFF_MAX_BUFFER,
              env: { ...process.env, GH_TOKEN: options.githubToken },
            }),
          ),
        { maxAttempts: 3, initialDelayMs: 3000, maxDelayMs: 15000 },
      );
      options?.onRangeSelected?.("", false);
    } else {
      throw new Error(
        "Git merge-base failed and no fallback credentials provided",
      );
    }
  }

  const diffPath = `${promptsDir}/pr.diff`;
  options?.onDiff?.(diff);
  await writeFile(diffPath, redactCredentials(diff));
  console.log(`Stored PR diff (${diff.length} bytes) at ${diffPath}`);
  return diffPath;
}

const ACTOR_PROFILE_FIELDS = [
  "url",
  "html_url",
  "avatar_url",
  "gravatar_id",
  "followers_url",
  "following_url",
  "gists_url",
  "starred_url",
  "subscriptions_url",
  "organizations_url",
  "repos_url",
  "events_url",
  "received_events_url",
] as const;

function compactActor(actor: Record<string, unknown>): Record<string, unknown> {
  const result = { ...actor };
  for (const field of ACTOR_PROFILE_FIELDS) delete result[field];
  return result;
}

// Strip only profile decoration from the prompt copy, not from the API data.
function compactCommentForPrompt(comment: unknown): unknown {
  const data = record(comment);
  if (!data) return comment;
  const result = { ...data };
  const user = record(result.user);
  if (user) result.user = compactActor(user);
  const app = record(result.performed_via_github_app);
  const owner = record(app?.owner);
  if (app && owner) {
    result.performed_via_github_app = {
      ...app,
      owner: compactActor(owner),
    };
  }
  const sourceReactions = record(result.reactions);
  if (sourceReactions) {
    const reactions = { ...sourceReactions };
    delete reactions.url;
    result.reactions = reactions;
  }
  return result;
}

async function storeTrustedCommentContext(
  octokit: Octokits,
  owner: string,
  repo: string,
  prNumber: number,
  tempDir: string,
  forFill: boolean,
  trust = createCommentTrust(octokit.rest, owner, repo),
): Promise<string> {
  const promptsDir = `${tempDir}/droid-prompts`;
  await mkdir(promptsDir, { recursive: true });

  const [issueComments, reviewComments, reviews] = await Promise.all([
    collectCommentPages((pagination) =>
      octokit.rest.issues.listComments({
        owner,
        repo,
        issue_number: prNumber,
        ...pagination,
      }),
    ),
    forFill
      ? []
      : collectCommentPages((pagination) =>
          octokit.rest.pulls.listReviewComments({
            owner,
            repo,
            pull_number: prNumber,
            ...pagination,
          }),
        ),
    forFill
      ? collectCommentPages((pagination) =>
          octokit.rest.pulls.listReviews({
            owner,
            repo,
            pull_number: prNumber,
            ...pagination,
          }),
        )
      : [],
  ]);
  const [trustedIssues, trustedInline, trustedReviews] = await Promise.all([
    trustedComments(issueComments, ({ user }) => user, trust),
    trustedComments(reviewComments, ({ user }) => user, trust),
    trustedComments(
      reviews.filter(({ body, state }) => state !== "PENDING" && body?.trim()),
      ({ user }) => user,
      trust,
    ),
  ]);
  const comments = forFill
    ? {
        issueComments: trustedIssues.map(({ id, body }) => ({ id, body })),
        reviews: trustedReviews.map(({ id, body, state }) => ({
          id,
          body,
          state,
        })),
      }
    : {
        issueComments: trustedIssues.map(compactCommentForPrompt),
        reviewComments: trustedInline.map(compactCommentForPrompt),
      };

  const commentsPath = `${promptsDir}/${forFill ? "fill_comments.json" : "existing_comments.json"}`;
  await writeFile(
    commentsPath,
    redactCredentials(JSON.stringify(comments, null, 2)),
    { mode: 0o600 },
  );
  console.log(`Stored verified comment context at ${commentsPath}`);
  return commentsPath;
}

export function fetchAndStoreComments(
  octokit: Octokits,
  owner: string,
  repo: string,
  prNumber: number,
  tempDir: string,
  trust?: ReturnType<typeof createCommentTrust>,
) {
  return storeTrustedCommentContext(
    octokit,
    owner,
    repo,
    prNumber,
    tempDir,
    false,
    trust,
  );
}

export async function fetchAndStoreFillComments(
  octokit: Octokits,
  owner: string,
  repo: string,
  prNumber: number,
  tempDir: string,
): Promise<string | undefined> {
  try {
    return await storeTrustedCommentContext(
      octokit,
      owner,
      repo,
      prNumber,
      tempDir,
      true,
    );
  } catch {
    console.warn(
      "Could not prepare verified PR comments and reviews for fill; continuing without them.",
    );
    return undefined;
  }
}

export async function storeDescription(
  title: string,
  body: string,
  tempDir: string,
): Promise<string> {
  const promptsDir = `${tempDir}/droid-prompts`;
  await mkdir(promptsDir, { recursive: true });

  const content = `# ${title}\n\n${body}`;
  const descriptionPath = `${promptsDir}/pr_description.txt`;
  await writeFile(descriptionPath, redactCredentials(content));
  console.log(
    `Stored PR description (${content.length} bytes) at ${descriptionPath}`,
  );
  return descriptionPath;
}

/**
 * Pre-compute all review artifacts (diff, comments, description) in parallel,
 * and make the base commit's REVIEW.md files available to the review passes
 * (see `prepareReviewBaseRef`).
 */
export async function computeReviewArtifacts(opts: {
  baseRef: string;
  tempDir: string;
  octokit: Octokits;
  owner: string;
  repo: string;
  prNumber: number;
  title: string;
  body: string;
  githubToken?: string;
  headRevision?: string | null;
  incrementalBaseSha?: string;
  /** The PR's base commit, exported to the review passes as FACTORY_REVIEW_BASE_REF. */
  reviewBaseSha?: string;
  commentTrust?: ReturnType<typeof createCommentTrust>;
  priorSummary?: Pick<
    Awaited<ReturnType<typeof prepareReviewLifecycle>>,
    "state" | "priorSummaryAuthor"
  >;
}): Promise<ReviewArtifacts> {
  let originalDiff: string | undefined;
  let actualBase = "";
  let incrementalUsed = false;
  const commentTrust =
    opts.commentTrust ??
    createCommentTrust(opts.octokit.rest, opts.owner, opts.repo);
  const [diffPath, commentsPath, descriptionPath] = await Promise.all([
    computeAndStoreDiff(opts.baseRef, opts.tempDir, {
      githubToken: opts.githubToken,
      prNumber: opts.prNumber,
      headRevision: opts.headRevision,
      baseSha: opts.reviewBaseSha,
      incrementalBaseSha: opts.incrementalBaseSha,
      onDiff: (diff) => {
        originalDiff = diff;
      },
      onRangeSelected: (base, incremental) => {
        actualBase = base;
        incrementalUsed = incremental;
      },
    }),
    fetchAndStoreComments(
      opts.octokit,
      opts.owner,
      opts.repo,
      opts.prNumber,
      opts.tempDir,
      commentTrust,
    ),
    storeDescription(opts.title, opts.body, opts.tempDir),
  ]);
  // After the diff, which may have used the API alone: the passes read
  // REVIEW.md from this commit whichever way the diff was computed.
  const token = opts.githubToken;
  prepareReviewBaseRef(
    createGitRunner(
      process.cwd(),
      token ? { args: ghAuthenticatedGit([]), env: { GH_TOKEN: token } } : {},
    ),
    opts.reviewBaseSha,
    { branch: opts.baseRef },
  );
  // Tests and legacy callers may provide a virtual filesystem writer.
  let rawDiff: string | undefined;
  try {
    rawDiff = await readFile(diffPath, "utf8");
  } catch {
    return { diffPath, commentsPath, descriptionPath };
  }
  const config = reviewConfigFromEnvironment();
  const skipped: Array<{ path: string; reason: string }> = [];
  const reviewed: string[] = [];
  const filtered = (originalDiff ?? rawDiff)
    .split(/(?=^diff --git )/m)
    .filter((block) => {
      const headers = block.split("\n@@", 1)[0]!;
      const oldHeader = /^--- (.+)$/m.exec(headers)?.[1];
      const newHeader = /^\+\+\+ (.+)$/m.exec(headers)?.[1];
      const paths = pathsFromDiffHeader(headers.split("\n", 1)[0]!);
      const filePath =
        (newHeader ? normalizePatchPath(newHeader) : paths.newPath) ??
        (oldHeader ? normalizePatchPath(oldHeader) : paths.oldPath);
      if (!filePath) return true;
      if (shouldIgnoreReviewPath(filePath, config)) {
        skipped.push({
          path: redactCredentials(filePath),
          reason: "ignored by review_ignore_paths",
        });
        return false;
      }
      reviewed.push(redactCredentials(filePath));
      return true;
    })
    .join("");
  await writeFile(diffPath, redactCredentials(filtered));
  await writeFile(
    `${opts.tempDir}/droid-prompts/review_files.json`,
    JSON.stringify({ reviewed, skipped }),
  );
  const lifecycle = await readReviewLifecycle();
  if (lifecycle) {
    lifecycle.base = actualBase || lifecycle.base;
    if (!incrementalUsed) lifecycle.incrementalBaseSha = undefined;
    const previous = stateFindings(lifecycle.state);
    let priorDiff = incrementalUsed ? rawDiff : undefined;
    if (
      priorDiff === undefined &&
      /^[a-f0-9]{7,64}$/i.test(lifecycle.state.head)
    ) {
      try {
        priorDiff = await fetchImmutableReviewDiff(opts.octokit, {
          owner: opts.owner,
          repo: opts.repo,
          base: lifecycle.state.head,
          head: lifecycle.head,
          direct: true,
        });
      } catch {
        /* No fixed eligibility without the actual prior-head diff. */
      }
    }
    if (priorDiff !== undefined)
      await savePreparedPriorDiff(
        { base: lifecycle.state.head, head: lifecycle.head },
        priorDiff,
      );
    const changedFindings =
      priorDiff === undefined
        ? []
        : changedFindingCandidates(previous, priorDiff);
    lifecycle.eligibleFixedIds = changedFindings.map((finding) => finding.id);
    const openFindings = previous.filter(
      (finding) =>
        finding.state !== "resolved" && finding.state !== "dismissed",
    );
    const changedFindingIndexes: number[] = [];
    let nextOpenIndex = 0;
    for (const finding of changedFindings) {
      const index = openFindings.indexOf(finding, nextOpenIndex);
      if (index < 0) break;
      changedFindingIndexes.push(index);
      nextOpenIndex = index + 1;
    }
    // Never guess by ID if a future selector stops returning ordered references.
    const canIndexChangedFindings =
      changedFindingIndexes.length === changedFindings.length;
    const priorSummary = opts.priorSummary;
    const showPriorFindings =
      priorSummary &&
      redactCredentials(JSON.stringify(priorSummary.state)) ===
        JSON.stringify(lifecycle.state) &&
      (await commentTrust(priorSummary.priorSummaryAuthor));
    await writeFile(
      `${opts.tempDir}/droid-prompts/review_prior_findings.json`,
      redactCredentials(
        JSON.stringify(
          {
            head: lifecycle.head,
            ...(showPriorFindings
              ? {
                  reviewedHead: lifecycle.state.head,
                  openFindings,
                  ...(canIndexChangedFindings
                    ? { changedFindingIndexes }
                    : { changedFindings }),
                  eligibleFixedIds: lifecycle.eligibleFixedIds,
                }
              : {
                  openFindings: [],
                  changedFindingIndexes: [],
                  eligibleFixedIds: [],
                }),
          },
          null,
          2,
        ),
      ),
    );
    const diffHash = createHash("sha256").update(rawDiff).digest("hex");
    const skipReason = identicalReviewDiffSkipReason({
      full: lifecycle.full,
      incrementalUsed,
      empty: !rawDiff.trim(),
      hash: diffHash,
      previousHash: lifecycle.state.diffHash,
      previousHead: lifecycle.state.head,
    });
    if (skipReason) {
      lifecycle.skipReason = skipReason;
      await saveReviewLifecycle(lifecycle);
      await finishReviewLifecycle({
        octokit: opts.octokit,
        run: lifecycle,
        input: {
          state: "skipped",
          skipReason: lifecycle.skipReason,
          head: lifecycle.head,
          previousHead: lifecycle.state.head,
          previousBody: lifecycle.previousBody,
        },
      });
    }
  }
  return { diffPath, commentsPath, descriptionPath };
}
