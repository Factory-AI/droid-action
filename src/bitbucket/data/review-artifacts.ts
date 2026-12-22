/**
 * Fetch the diff and write the three review artifacts (pr.diff,
 * existing_comments.json, pr_description.txt) the review prompts read from
 * disk. Only comments from the verified posting account are model context.
 */

import { writeReviewArtifacts } from "../../core/review/artifacts/write";
import type { ReviewArtifactPaths } from "../../core/review/artifacts/types";
import { filterDiffFiles } from "../../core/review/artifacts/filter-diff";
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

/** `diff` without the files `ignored` matches, and the paths it dropped. */
export function withoutIgnoredFiles(
  diff: string,
  ignored: (filePath: string) => boolean,
): { diff: string; skipped: string[] } {
  const skipped: string[] = [];
  const kept = filterDiffFiles(diff, (file) => {
    if (!ignored(file)) return false;
    skipped.push(file);
    return true;
  });
  return { diff: kept.diff, skipped };
}

export async function computeReviewArtifacts(opts: {
  client: BitbucketClient;
  pr: BitbucketPullRequest;
  comments: BitbucketComment[];
  postingAccountId: string | null;
  outDir: string;
  /** A diff already fetched; fetched here when absent. */
  diff?: BitbucketDiff;
}): Promise<BitbucketReviewArtifacts> {
  const { client, pr, comments, postingAccountId, outDir } = opts;
  const diff = opts.diff ?? (await client.getDiff());
  const paths = await writeReviewArtifacts(
    outDir,
    {
      diff: diff.text,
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
