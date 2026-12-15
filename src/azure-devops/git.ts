import type { GitRunner } from "../utils/git";

export class CommitNotAvailableError extends Error {
  constructor(sha: string) {
    super(
      `commit ${sha} is not available in the checkout; set \`fetchDepth: 0\` on the ` +
        '`checkout: self` step (and clear any "Shallow fetch" override in the pipeline settings).',
    );
    this.name = "CommitNotAvailableError";
  }
}

function run(git: GitRunner, args: string[], what: string): string {
  const result = git(args);
  if (result.status !== 0) {
    throw new Error(`git ${what} failed: ${result.stderr.trim()}`);
  }
  return result.stdout;
}

function hasCommit(git: GitRunner, sha: string): boolean {
  return git(["cat-file", "-e", `${sha}^{commit}`]).status === 0;
}

export function ensureCommit(git: GitRunner, sha: string): void {
  if (!hasCommit(git, sha)) {
    throw new CommitNotAvailableError(sha);
  }
}

export function mergeBase(git: GitRunner, a: string, b: string): string {
  return run(git, ["merge-base", a, b], "merge-base").trim();
}

/**
 * Unified diff of the PR as Azure DevOps shows it: the iteration's source
 * commit against the merge base with the target.
 */
export function diffCommits(
  git: GitRunner,
  base: string,
  head: string,
  options: { fixedFormat?: boolean } = {},
) {
  return run(
    git,
    [
      "-c",
      "core.quotePath=false",
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--find-renames",
      // The diff parsers expect a/ and b/ and a diff --git block per file
      // for the whole tree, and anchors need the blobs' own lines, whatever
      // diff.noprefix, diff.mnemonicPrefix, diff.relative, diff.submodule,
      // diff.ignoreSubmodules or textconv driver the clone sets.
      ...(options.fixedFormat
        ? [
            "--src-prefix=a/",
            "--dst-prefix=b/",
            "--no-relative",
            "--no-textconv",
            "--submodule=short",
            "--ignore-submodules=none",
          ]
        : []),
      base,
      head,
    ],
    "diff",
  );
}

// A submodule fetch would inherit the token's header and could send it to
// another host.
const FETCH = ["fetch", "--no-tags", "--no-recurse-submodules", "--quiet"];

/**
 * Fetches the pull request head into refs of the review's own, first by SHA,
 * then through the merge ref, which also carries a fork's commits. The merge
 * ref can trail a push, so each attempt waits a little longer. `authEnv`
 * goes to the fetches only.
 */
export async function fetchPullRequestHead(
  git: GitRunner,
  pullRequestId: number,
  headSha: string,
  options: {
    authEnv?: Record<string, string>;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<void> {
  const sleep =
    options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const attempts = 4;
  const refs = `refs/droid-review/pull/${pullRequestId}`;
  const errors: string[] = [];
  for (let attempt = 1; attempt <= attempts; attempt++) {
    for (const refspec of [
      `+${headSha}:${refs}/head`,
      `refs/pull/${pullRequestId}/merge`,
    ]) {
      const result = git([...FETCH, "origin", refspec], options.authEnv);
      if (result.status !== 0) errors.push(result.stderr.trim());
      if (hasCommit(git, headSha)) {
        run(git, ["update-ref", `${refs}/head`, headSha], "update-ref");
        return;
      }
    }
    if (attempt < attempts) await sleep(2000 * attempt);
  }
  throw new Error(
    `Could not fetch pull request head ${headSha} after ${attempts} attempts` +
      (errors.length ? `: ${errors.at(-1)}` : "."),
  );
}

/**
 * Settings that turn off every filter driver the git config defines, so a
 * checkout runs no clean, smudge or process command that a pull request's
 * .gitattributes selects. Filtered files, LFS ones included, are checked
 * out as stored.
 */
export function disableFilterDrivers(git: GitRunner): Array<[string, string]> {
  const result = git([
    "config",
    "-z",
    "--get-regexp",
    "^filter\\..+\\.(clean|smudge|process|required)$",
  ]);
  // Exit status 1: no such setting.
  if (result.status === 1) return [];
  if (result.status !== 0) {
    throw new Error(`git config failed: ${result.stderr.trim()}`);
  }
  const drivers = new Set(
    result.stdout
      .split("\0")
      .filter(Boolean)
      .map((record) => {
        const key = record.split("\n", 1)[0]!;
        return key.slice("filter.".length, key.lastIndexOf("."));
      }),
  );
  return [...drivers].flatMap(
    (driver): Array<[string, string]> => [
      [`filter.${driver}.clean`, ""],
      [`filter.${driver}.smudge`, ""],
      [`filter.${driver}.process`, ""],
      [`filter.${driver}.required`, "false"],
    ],
  );
}

/**
 * Fetches a commit the clone may not have, such as a target branch commit
 * pushed after the clone was made. ensureCommit reports one still missing.
 */
export function fetchMissingCommit(
  git: GitRunner,
  sha: string,
  authEnv?: Record<string, string>,
): void {
  if (hasCommit(git, sha)) return;
  git([...FETCH, "origin", sha], authEnv);
}

/**
 * The PR build checks out the merge commit, whose line numbers can differ
 * from the source branch; the review anchors to source-branch lines.
 */
export function checkoutDetached(git: GitRunner, sha: string): void {
  run(git, ["checkout", "--quiet", "--detach", sha], "checkout");
}
