/**
 * Fetch the diff and write the three review artifacts (pr.diff,
 * existing_comments.json, pr_description.txt) the review prompts read from
 * disk. Only comments from the verified posting account are model context.
 */

import { writeReviewArtifacts } from "../../core/review/artifacts/write";
import type { ReviewArtifactPaths } from "../../core/review/artifacts/types";
import {
  normalizePatchPath,
  pathsFromDiffHeader,
} from "../../core/review/validated/diff";
import { isOwnComment } from "../operations/tracking-comment";
import type {
  BitbucketClient,
  BitbucketComment,
  BitbucketDiff,
  BitbucketPullRequest,
} from "../types";

export type BitbucketReviewArtifacts = ReviewArtifactPaths & {
  diffTruncated: boolean;
};

export function buildDescriptionContent(pr: BitbucketPullRequest): string {
  return `Title: ${pr.title}\n\n${pr.description}\n`;
}

/**
 * The path a `diff --git` line names. Both halves name the same path unless
 * the file was renamed, and that path may itself contain " b/".
 */
function headerPath(line: string): string | null {
  const value = line.slice("diff --git ".length);
  const half = (value.length - 1) / 2;
  if (
    Number.isInteger(half) &&
    value.startsWith("a/") &&
    value.slice(half, half + 3) === " b/" &&
    value.slice(2, half) === value.slice(half + 3)
  ) {
    return value.slice(2, half);
  }
  const paths = pathsFromDiffHeader(line);
  return paths.newPath ?? paths.oldPath;
}

/** `diff` without the files `ignored` matches, and the paths it dropped. */
export function withoutIgnoredFiles(
  diff: string,
  ignored: (filePath: string) => boolean,
): { diff: string; skipped: string[] } {
  const skipped: string[] = [];
  const kept = diff.split(/(?=^diff --git )/m).filter((block) => {
    const headers = block.split("\n@@", 1)[0]!;
    const oldHeader = /^--- (.+)$/m.exec(headers)?.[1];
    const newHeader = /^\+\+\+ (.+)$/m.exec(headers)?.[1];
    const filePath =
      (newHeader ? normalizePatchPath(newHeader) : null) ??
      (oldHeader ? normalizePatchPath(oldHeader) : null) ??
      headerPath(headers.split("\n", 1)[0]!);
    if (!filePath || !ignored(filePath)) return true;
    skipped.push(filePath);
    return false;
  });
  return { diff: kept.join(""), skipped };
}

export async function computeReviewArtifacts(opts: {
  client: BitbucketClient;
  pr: BitbucketPullRequest;
  comments: BitbucketComment[];
  postingAccountId: string | null;
  outDir: string;
  /** Files to leave out of the diff the review sees. */
  ignorePath?: (filePath: string) => boolean;
  /** A diff already fetched; fetched here when absent. */
  diff?: BitbucketDiff;
}): Promise<BitbucketReviewArtifacts> {
  const { client, pr, comments, postingAccountId, outDir, ignorePath } = opts;
  const diff = opts.diff ?? (await client.getDiff());
  let text = diff.text;
  if (ignorePath) {
    const filtered = withoutIgnoredFiles(text, ignorePath);
    text = filtered.diff;
    if (filtered.skipped.length > 0) {
      console.log(
        `Left ${filtered.skipped.length} file(s) matching review_ignore_paths out of the review.`,
      );
    }
  }
  const paths = await writeReviewArtifacts(
    outDir,
    {
      diff: text,
      comments: comments.filter((comment) =>
        isOwnComment(comment, postingAccountId),
      ),
      description: buildDescriptionContent(pr),
    },
    {
      diff: "pr.diff",
      comments: "existing_comments.json",
      description: "pr_description.txt",
    },
  );
  return { ...paths, diffTruncated: diff.truncated };
}
