import {
  AutoapproveError,
  type PullRequestAutoapproveFile,
  type PullRequestAutoapproveFileStatus,
} from "../types";
import { git, type GitRepo } from "./git";

// The diff and the changed-file list are both taken with these, so the two
// describe one comparison.
export const DIFF_OPTIONS = [
  "--no-ext-diff",
  "--no-textconv",
  "--find-renames",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];
// What `git diff --name-status` calls each change. Anything else, such as a
// file that became a symlink, is reported as changed.
const FILE_STATUSES: Record<string, PullRequestAutoapproveFileStatus> = {
  A: "added",
  D: "removed",
  M: "modified",
  R: "renamed",
  C: "copied",
};

/**
 * Lists every file that differs between two commits, with its line counts.
 * A binary file counts no lines.
 */
export async function listChangedFiles(
  from: string,
  to: string,
  repo: GitRepo,
): Promise<PullRequestAutoapproveFile[]> {
  const records = async (format: string) =>
    (
      await git(
        ["--no-pager", "diff", ...DIFF_OPTIONS, format, "-z", from, to],
        repo,
        { raw: true },
      )
    ).split("\0");

  // One record per file, `<added>\t<deleted>\t<path>`. A rename leaves the
  // path empty and gives the old and the new one as the next two records.
  const lines = new Map<string, { additions: number; deletions: number }>();
  const counts = await records("--numstat");
  for (let index = 0; index < counts.length; index++) {
    const count = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(counts[index] ?? "");
    if (!count) continue;
    let path = count[3];
    if (!path) {
      index += 2;
      path = counts[index];
    }
    if (path === undefined) continue;
    lines.set(path, {
      additions: Number(count[1]) || 0,
      deletions: Number(count[2]) || 0,
    });
  }

  // A status, then its path; a rename or a copy has the old path first.
  const files: PullRequestAutoapproveFile[] = [];
  const statuses = await records("--name-status");
  for (let index = 0; index < statuses.length; index++) {
    const letter = statuses[index]?.[0];
    if (!letter) continue;
    const previousFilename =
      letter === "R" || letter === "C" ? statuses[++index] : undefined;
    const filename = statuses[++index];
    const counted = filename === undefined ? undefined : lines.get(filename);
    if (filename === undefined || !counted) {
      throw new AutoapproveError(
        "pr_risk_inventory_unreadable",
        "Autoapprove could not list the changed files",
      );
    }
    files.push({
      filename,
      ...(previousFilename ? { previousFilename } : {}),
      status: FILE_STATUSES[letter] ?? "changed",
      ...counted,
    });
  }
  return files;
}
