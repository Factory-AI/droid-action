import type { Octokit } from "@octokit/rest";

// GitHub returns 30 runs or jobs per page by default. A matrix build easily
// has more jobs than that, and a failure on a later page must still be seen.
const PER_PAGE = 100;
// Bounds a pathological head (hundreds of re-runs) without truncating any
// realistic PR: 10 pages is 1,000 runs or jobs.
const MAX_PAGES = 10;

/** Conclusions that mean the run or job did not pass and needs attention. */
const FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "startup_failure"]);

type Run = {
  id: number;
  name?: string | null;
  status: string | null;
  conclusion: string | null;
  html_url: string;
  created_at: string;
};

type Step = { name: string; number: number; conclusion: string | null };

type Job = {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  html_url: string | null;
  steps?: Step[];
};

type RunStatus = NonNullable<
  Parameters<Octokit["actions"]["listWorkflowRunsForRepo"]>[0]
>["status"];

export type CiStatusSummary = {
  total_runs: number;
  failed: number;
  passed: number;
  pending: number;
  cancelled: number;
  /** Completed with `neutral`, `skipped`, `action_required` or `stale`. */
  other: number;
};

export function summarizeWorkflowRuns(runs: Run[]): CiStatusSummary {
  const summary: CiStatusSummary = {
    total_runs: runs.length,
    failed: 0,
    passed: 0,
    pending: 0,
    cancelled: 0,
    other: 0,
  };
  for (const run of runs) {
    if (run.status !== "completed") summary.pending++;
    else if (run.conclusion === "success") summary.passed++;
    else if (FAILED_CONCLUSIONS.has(run.conclusion ?? "")) summary.failed++;
    else if (run.conclusion === "cancelled") summary.cancelled++;
    else summary.other++;
  }
  return summary;
}

export async function getCiStatus(
  client: Octokit,
  options: {
    owner: string;
    repo: string;
    pullNumber: number;
    status?: RunStatus;
  },
) {
  const { data: pr } = await client.pulls.get({
    owner: options.owner,
    repo: options.repo,
    pull_number: options.pullNumber,
  });
  let pages = 0;
  const runs = (await client.paginate(
    client.actions.listWorkflowRunsForRepo,
    {
      owner: options.owner,
      repo: options.repo,
      head_sha: pr.head.sha,
      per_page: PER_PAGE,
      ...(options.status && { status: options.status }),
    },
    (response, done) => {
      if (++pages >= MAX_PAGES) done();
      return response.data;
    },
  )) as Run[];
  return {
    summary: summarizeWorkflowRuns(runs),
    runs: runs.map((run) => ({
      id: run.id,
      name: run.name,
      status: run.status,
      conclusion: run.conclusion,
      html_url: run.html_url,
      created_at: run.created_at,
    })),
  };
}

export async function getWorkflowRunDetails(
  client: Octokit,
  options: { owner: string; repo: string; runId: number },
) {
  let pages = 0;
  const jobs = (await client.paginate(
    client.actions.listJobsForWorkflowRun,
    {
      owner: options.owner,
      repo: options.repo,
      run_id: options.runId,
      per_page: PER_PAGE,
    },
    (response, done) => {
      if (++pages >= MAX_PAGES) done();
      return response.data;
    },
  )) as Job[];
  return {
    jobs: jobs.map((job) => ({
      id: job.id,
      name: job.name,
      status: job.status,
      conclusion: job.conclusion,
      html_url: job.html_url,
      failed_steps: (job.steps ?? [])
        .filter((step) => FAILED_CONCLUSIONS.has(step.conclusion ?? ""))
        .map((step) => ({ name: step.name, number: step.number })),
    })),
  };
}
