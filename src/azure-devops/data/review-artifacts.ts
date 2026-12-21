/**
 * Writes the three review artifacts (diff, existing comments, description)
 * that the shared Pass-1 / Pass-2 prompts read from disk.
 *
 * Azure DevOps has no REST endpoint that returns a unified diff, so the
 * diff comes from the pipeline's own checkout (`fetchDepth: 0`), using the
 * merge base and source commit of the PR iteration being reviewed.
 */

import { writeReviewArtifacts } from "../../core/review/artifacts/write";
import type { ReviewArtifactPaths } from "../../core/review/artifacts/types";
import { normalizeAzureIdentityId } from "../identity";
import type {
  AdoComment,
  AdoIteration,
  AdoPullRequest,
  AdoThread,
} from "../types";
import type { GitRunner } from "../../utils/git";
import {
  normalizePatchPath,
  pathsFromDiffHeader,
} from "../../core/review/validated/diff";
import { diffCommits, ensureCommit, mergeBase } from "../git";

export type ExistingComment = {
  threadId: number;
  status: string | null;
  filePath: string | null;
  line: number | null;
  side: "LEFT" | "RIGHT" | null;
  comments: Array<{
    id: number;
    author: string | null;
    content: string;
    publishedDate: string | null;
  }>;
};

/** Projects only the verified posting account's live, non-system comments. */
export function flattenThreads(
  threads: AdoThread[],
  postingAccountId: string | null,
): ExistingComment[] {
  const ownerId = normalizeAzureIdentityId(postingAccountId);
  if (!ownerId) return [];
  const isOwnComment = (comment: AdoComment) =>
    !comment.isDeleted &&
    comment.commentType !== "system" &&
    normalizeAzureIdentityId(comment.author?.id) === ownerId;
  const out: ExistingComment[] = [];
  for (const thread of threads) {
    if (thread.isDeleted) continue;
    const comments = (thread.comments ?? [])
      .filter(
        (c) =>
          isOwnComment(c) &&
          typeof c.content === "string" &&
          c.content.length > 0,
      )
      .map((c) => ({
        id: c.id,
        author: c.author?.displayName ?? c.author?.uniqueName ?? null,
        content: c.content!,
        publishedDate: c.publishedDate ?? null,
      }));
    if (comments.length === 0) continue;

    // A reply does not make the original author's thread context trusted.
    const root = thread.comments?.[0];
    const ownsRoot =
      root &&
      isOwnComment(root) &&
      (root.parentCommentId === undefined || root.parentCommentId === 0);
    const ctx = ownsRoot ? thread.threadContext : null;
    const right = ctx?.rightFileEnd ?? ctx?.rightFileStart;
    const left = ctx?.leftFileEnd ?? ctx?.leftFileStart;
    out.push({
      threadId: thread.id,
      status: ownsRoot ? (thread.status ?? null) : null,
      filePath: ctx?.filePath ? ctx.filePath.replace(/^\//, "") : null,
      line: right?.line ?? left?.line ?? null,
      side: right ? "RIGHT" : left ? "LEFT" : null,
      comments,
    });
  }
  return out;
}

export function buildDescriptionContent(pr: AdoPullRequest): string {
  return `Title: ${pr.title ?? ""}\n\n${pr.description ?? ""}\n`;
}

/**
 * The iteration to review: the one whose source commit is the commit this
 * build was queued for. Without that commit (older Server versions do not
 * set it), the latest one.
 */
export function selectIteration(
  iterations: AdoIteration[],
  sourceCommitId: string | null,
): AdoIteration {
  if (iterations.length === 0) {
    throw new Error("Pull request has no iterations");
  }
  const sorted = [...iterations].sort((a, b) => a.id - b.id);
  if (sourceCommitId) {
    // Retargeting adds an iteration with the same source commit and the new
    // target, so the latest match is the PR as the build sees it.
    const match = sorted.findLast(
      (it) =>
        it.sourceRefCommit?.commitId?.toLowerCase() ===
        sourceCommitId.toLowerCase(),
    );
    if (match) return match;
    // Reviewing another iteration would post findings against a commit this
    // build did not check out.
    throw new Error(
      `No pull request iteration has source commit ${sourceCommitId} ` +
        `(latest is iteration ${sorted[sorted.length - 1]!.id}); re-queue the build.`,
    );
  }
  return sorted[sorted.length - 1]!;
}

/** Merge base and head for an iteration, verified to exist locally. */
export function resolveDiffRange(
  git: GitRunner,
  iteration: AdoIteration,
): { base: string; head: string } {
  const head = iteration.sourceRefCommit.commitId;
  ensureCommit(git, head);
  const common = iteration.commonRefCommit?.commitId;
  if (common) {
    ensureCommit(git, common);
    return { base: common, head };
  }
  const target = iteration.targetRefCommit.commitId;
  ensureCommit(git, target, "target commit");
  return { base: mergeBase(git, target, head), head };
}

/**
 * Splits a unified diff into its files and drops the ones `isIgnored`
 * matches, by new path, or old path for a deletion.
 */
export function filterDiffFiles(
  diff: string,
  isIgnored: (filePath: string) => boolean,
): { diff: string; reviewed: number; ignored: number } {
  let reviewed = 0;
  let ignored = 0;
  const kept = diff
    // Not the m flag: it also breaks lines at U+2028 and U+2029, which a
    // file name can hold.
    .split(/(?<=^|\n)(?=diff --git )/)
    .filter((block) => {
      if (!block.startsWith("diff --git ")) return true;
      const filePath = diffBlockPath(block.split("\n@@", 1)[0]!);
      if (!filePath) return true;
      const skip = isIgnored(filePath);
      if (skip) ignored++;
      else reviewed++;
      return !skip;
    })
    .join("");
  return { diff: kept, reviewed, ignored };
}

/**
 * A file block's path, from the lines that name it unambiguously first: a
 * pure rename or a binary file has no ---/+++ lines, and a path with " b/"
 * in it splits the `diff --git` line in the wrong place.
 */
function diffBlockPath(headers: string): string | null {
  const lines = headers.split("\n");
  const after = (prefix: string) => {
    const value = lines
      .find((line) => line.startsWith(`${prefix} `))
      ?.slice(prefix.length + 1)
      .replace(/\r$/, "");
    return value ? value : null;
  };
  const field = (name: string) => {
    const value = after(name);
    if (value === null) return null;
    // Unprefixed, so only the quoting is undone.
    return value.startsWith('"')
      ? normalizePatchPath(`"b/${value.slice(1)}`)
      : value;
  };
  const patchPath = (marker: string) => {
    const value = after(marker);
    return value === null ? null : normalizePatchPath(value);
  };
  const line = headers.split("\n", 1)[0]!.slice("diff --git ".length);
  const half = (line.length - 1) / 2;
  const samePath =
    !line.startsWith('"') &&
    line[half] === " " &&
    line.startsWith("a/") &&
    line.slice(half + 1).startsWith("b/") &&
    line.slice(2, half) === line.slice(half + 3)
      ? line.slice(half + 3)
      : null;
  const paths = pathsFromDiffHeader(headers.split("\n", 1)[0]!);
  return (
    field("rename to") ??
    field("copy to") ??
    patchPath("+++") ??
    patchPath("---") ??
    samePath ??
    paths.newPath ??
    paths.oldPath
  );
}
export async function writeAzureDevopsReviewArtifacts(opts: {
  git: GitRunner;
  pr: AdoPullRequest;
  threads: AdoThread[];
  postingAccountId: string | null;
  range: { base: string; head: string };
  outDir: string;
  /** The diff, when the caller has already computed or filtered it. */
  diff?: string;
}): Promise<ReviewArtifactPaths> {
  return writeReviewArtifacts(
    opts.outDir,
    {
      diff:
        opts.diff ?? diffCommits(opts.git, opts.range.base, opts.range.head),
      comments: flattenThreads(opts.threads, opts.postingAccountId),
      description: buildDescriptionContent(opts.pr),
    },
    {
      diff: "pr.diff",
      comments: "existing_comments.json",
      description: "pr_description.txt",
    },
  );
}
