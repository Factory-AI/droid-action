export const GITHUB_API_URL =
  process.env.GITHUB_API_URL || "https://api.github.com";
export const GITHUB_SERVER_URL =
  process.env.GITHUB_SERVER_URL || "https://github.com";

// github/run-review.sh runs outside Actions, so its caller names the page
// for the run in REVIEW_JOB_URL.
export function githubJobUrl(
  owner: string,
  repo: string,
  runId: string | undefined,
) {
  return (
    process.env.REVIEW_JOB_URL ||
    `${GITHUB_SERVER_URL}/${owner}/${repo}/actions/runs/${runId}`
  );
}
