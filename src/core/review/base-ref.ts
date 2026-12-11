import type { GitRunner } from "../../utils/git";
import { redactCredentials } from "../../utils/redact-credentials";

/**
 * Names the commit the Droid CLI reads REVIEW.md files from during a review.
 * Unset, it reads them from the working tree, which holds the change under
 * review, so the change could rewrite its own review rules.
 */
export const REVIEW_BASE_REF_ENV = "FACTORY_REVIEW_BASE_REF";

/**
 * A well-formed commit SHA no repository holds. The CLI cannot resolve it, so
 * it skips REVIEW.md instead of falling back to the working tree. The GitHub
 * workflows and github/run-review.sh hard-code the same value.
 */
export const UNRESOLVABLE_REVIEW_BASE_REF = "0".repeat(40);

const COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
// The CLI reads the commit with lazy fetching off, so checks for what is
// already local do too.
const LOCAL_ONLY = { GIT_NO_LAZY_FETCH: "1" };

/**
 * Makes the base commit and every REVIEW.md file in its tree readable
 * offline in the checkout `git` runs in, and returns the value to export as
 * FACTORY_REVIEW_BASE_REF. Run it while the job still holds its repository
 * credentials: the review passes run without them.
 *
 * Every outcome fails closed: the CLI reads REVIEW.md from the working tree
 * only when the variable is unset or empty, so this always returns a value.
 * Without a full commit SHA from the platform it returns
 * UNRESOLVABLE_REVIEW_BASE_REF. When the commit or a file cannot be fetched
 * it still returns the SHA. Either way the CLI skips REVIEW.md rather than
 * read the copy in the change under review. `branch` is the target branch,
 * fetched by name when the server refuses to send a commit by SHA.
 */
export function prepareReviewBaseRef(
  git: GitRunner,
  sha: string | null | undefined,
  options: { branch?: string | null } = {},
): string {
  if (!sha || !COMMIT_SHA.test(sha)) {
    console.warn(
      `No full base commit SHA for this review, so it skips REVIEW.md files rather than read them from the change under review (${REVIEW_BASE_REF_ENV}=${UNRESOLVABLE_REVIEW_BASE_REF}).`,
    );
    return UNRESOLVABLE_REVIEW_BASE_REF;
  }
  if (!hasObject(git, `${sha}^{commit}`) && !fetchCommit(git, sha, options)) {
    console.warn(
      `Could not fetch base commit ${sha}; the review skips REVIEW.md files.`,
    );
    return sha;
  }

  const tree = git(["ls-tree", "-r", "-z", sha]);
  if (tree.status !== 0) {
    console.warn(
      `Could not list base commit ${sha}: ${redactCredentials(tree.stderr.trim())}`,
    );
    return sha;
  }
  const blobs = reviewMdBlobs(tree.stdout);
  // Partial clones fetch a missing blob on first read.
  const missing = blobs.filter(
    (oid) => !hasObject(git, oid) && git(["cat-file", "-e", oid]).status !== 0,
  );
  if (missing.length > 0) {
    console.warn(
      `Could not fetch ${missing.length} of the ${blobs.length} REVIEW.md files in base commit ${sha}; the review skips them.`,
    );
  } else {
    console.log(
      `Base commit ${sha} and its ${blobs.length} REVIEW.md file(s) are available to the review.`,
    );
  }
  return sha;
}

function hasObject(git: GitRunner, object: string): boolean {
  return git(["cat-file", "-e", object], LOCAL_ONLY).status === 0;
}

function fetchCommit(
  git: GitRunner,
  sha: string,
  options: { branch?: string | null },
): boolean {
  // Deepening a full clone to one commit would make it shallow.
  const shallow =
    git(["rev-parse", "--is-shallow-repository"], LOCAL_ONLY).stdout.trim() ===
    "true";
  const refspecs = [
    sha,
    // refs/heads/ keeps a branch name that starts with "-" from reading as an
    // option.
    ...(options.branch ? [`refs/heads/${options.branch}`] : []),
  ];
  for (const refspec of refspecs) {
    const result = git([
      "fetch",
      "--no-tags",
      ...(shallow ? ["--depth=1"] : []),
      "origin",
      refspec,
    ]);
    if (result.status !== 0) {
      console.warn(
        `git fetch origin ${refspec} failed: ${redactCredentials(result.stderr.trim())}`,
      );
    }
    if (hasObject(git, `${sha}^{commit}`)) return true;
  }
  return false;
}

function reviewMdBlobs(lsTree: string): string[] {
  const blobs: string[] = [];
  for (const record of lsTree.split("\0")) {
    const tab = record.indexOf("\t");
    if (tab === -1) continue;
    const [, type, oid] = record.slice(0, tab).split(" ");
    const path = record.slice(tab + 1);
    if (
      type === "blob" &&
      oid &&
      (path === "REVIEW.md" || path.endsWith("/REVIEW.md"))
    ) {
      blobs.push(oid);
    }
  }
  return blobs;
}
