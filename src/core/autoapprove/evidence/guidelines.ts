import { AUTOAPPROVE_GUIDELINES_REPO_PATH, AutoapproveError } from "../types";
import { git, type GitRepo } from "./git";

/**
 * Resolves the current tip of the remote's default branch. Guidelines come
 * from there rather than from the pull request's base commit, because a base
 * can be a branch its author controls (a stacked or retargeted pull request)
 * and GitHub's recorded base commit can lag behind the branch.
 */
export async function resolveDefaultBranchTip(repo: GitRepo): Promise<string> {
  const output = await git(["ls-remote", "--symref", "origin", "HEAD"], repo);
  const branch = /^ref: refs\/heads\/\S+\tHEAD$/m.test(output);
  const tip = /^([0-9a-f]{40}|[0-9a-f]{64})\tHEAD$/m.exec(output)?.[1];
  if (!branch || !tip) {
    throw new AutoapproveError(
      "pr_risk_default_branch_unresolved",
      "Autoapprove could not resolve the default branch",
    );
  }
  return tip;
}

/**
 * Reads the repository's autoapprove guidelines from one verified commit on the
 * default branch. The pull request's own commits are never read, so a pull
 * request cannot rewrite the policy it is judged against. `text` is null
 * when that commit has no such file or it is empty; `blobSha` is null only
 * when there is no file, since Factory compares it with the blob it reads
 * from GitHub.
 */
export async function readGuidelines(
  commit: string,
  repo: GitRepo,
): Promise<{ text: string | null; blobSha: string | null }> {
  const entry = await git(
    ["ls-tree", commit, "--", AUTOAPPROVE_GUIDELINES_REPO_PATH],
    repo,
  );
  if (!entry) return { text: null, blobSha: null };
  const [mode, type, blobSha = ""] = entry.split(/\s/);
  if (
    type !== "blob" ||
    (mode !== "100644" && mode !== "100755") ||
    !/^[0-9a-f]{40}$/.test(blobSha)
  ) {
    throw new AutoapproveError(
      "pr_risk_guidelines_invalid",
      "Autoapprove guidelines are not a regular file",
    );
  }
  const guidelines = await git(
    ["cat-file", "blob", `${commit}:${AUTOAPPROVE_GUIDELINES_REPO_PATH}`],
    repo,
  );
  return { text: guidelines || null, blobSha };
}
