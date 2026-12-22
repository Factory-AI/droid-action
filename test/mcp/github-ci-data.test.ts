import { describe, expect, it } from "bun:test";
import { Octokit } from "@octokit/rest";
import {
  getCiStatus,
  getWorkflowRunDetails,
  summarizeWorkflowRuns,
} from "../../src/mcp/github-ci-data";

const API = "https://api.github.com";

/** Serves `items` in pages with GitHub's Link header, as the real API does. */
function pagedClient(
  path: string,
  key: "workflow_runs" | "jobs",
  items: unknown[],
  requests: string[],
) {
  const fetch = async (url: string) => {
    requests.push(url);
    const parsed = new URL(url);
    if (parsed.pathname === "/repos/o/r/pulls/7")
      return Response.json({ head: { sha: "abc123" } });
    if (parsed.pathname !== path) return new Response("{}", { status: 404 });
    const perPage = Number(parsed.searchParams.get("per_page") ?? 30);
    const page = Number(parsed.searchParams.get("page") ?? 1);
    const slice = items.slice((page - 1) * perPage, page * perPage);
    const headers: Record<string, string> = {
      "content-type": "application/json",
    };
    if (page * perPage < items.length) {
      parsed.searchParams.set("page", String(page + 1));
      headers.link = `<${parsed.toString()}>; rel="next"`;
    }
    return new Response(
      JSON.stringify({ total_count: items.length, [key]: slice }),
      { headers },
    );
  };
  return new Octokit({ baseUrl: API, request: { fetch } });
}

const run = (id: number, status: string, conclusion: string | null) => ({
  id,
  name: `workflow ${id}`,
  status,
  conclusion,
  html_url: `https://github.com/o/r/actions/runs/${id}`,
  created_at: "2026-12-01T00:00:00Z",
});

const job = (id: number, conclusion: string | null, steps: unknown[] = []) => ({
  id,
  name: `job ${id}`,
  status: "completed",
  conclusion,
  html_url: `https://github.com/o/r/actions/runs/1/job/${id}`,
  steps,
});

describe("summarizeWorkflowRuns", () => {
  it("counts every completed conclusion, not only success and failure", () => {
    expect(
      summarizeWorkflowRuns([
        run(1, "completed", "success"),
        run(2, "completed", "failure"),
        run(3, "completed", "timed_out"),
        run(4, "completed", "startup_failure"),
        run(5, "completed", "cancelled"),
        run(6, "completed", "skipped"),
        run(7, "completed", "action_required"),
        run(8, "in_progress", null),
        run(9, "queued", null),
      ]),
    ).toEqual({
      total_runs: 9,
      failed: 3,
      passed: 1,
      pending: 2,
      cancelled: 1,
      other: 2,
    });
  });
});

describe("getCiStatus", () => {
  it("reads every page of runs for the PR head", async () => {
    const runs = Array.from({ length: 130 }, (_, i) =>
      run(i + 1, "completed", i === 120 ? "timed_out" : "success"),
    );
    const requests: string[] = [];
    const client = pagedClient(
      "/repos/o/r/actions/runs",
      "workflow_runs",
      runs,
      requests,
    );

    const result = await getCiStatus(client, {
      owner: "o",
      repo: "r",
      pullNumber: 7,
    });

    expect(result.runs).toHaveLength(130);
    expect(result.summary).toMatchObject({
      total_runs: 130,
      passed: 129,
      failed: 1,
    });
    const listed = requests.filter((url) => url.includes("/actions/runs"));
    expect(listed).toHaveLength(2);
    expect(listed[0]).toContain("head_sha=abc123");
    expect(listed[0]).toContain("per_page=100");
  });

  it("passes the status filter through", async () => {
    const requests: string[] = [];
    const client = pagedClient(
      "/repos/o/r/actions/runs",
      "workflow_runs",
      [run(1, "completed", "failure")],
      requests,
    );
    await getCiStatus(client, {
      owner: "o",
      repo: "r",
      pullNumber: 7,
      status: "failure",
    });
    expect(requests.at(-1)).toContain("status=failure");
  });
});

describe("getWorkflowRunDetails", () => {
  it("finds a failed job past the first page of a matrix run", async () => {
    const jobs = Array.from({ length: 45 }, (_, i) =>
      i === 40
        ? job(i + 1, "failure", [
            { name: "Checkout", number: 1, conclusion: "success" },
            { name: "Test", number: 2, conclusion: "failure" },
          ])
        : job(i + 1, "success"),
    );
    jobs.push(
      job(46, "timed_out", [
        { name: "Build", number: 1, conclusion: "timed_out" },
      ]),
    );
    const requests: string[] = [];
    const client = pagedClient(
      "/repos/o/r/actions/runs/1/jobs",
      "jobs",
      jobs,
      requests,
    );

    const { jobs: details } = await getWorkflowRunDetails(client, {
      owner: "o",
      repo: "r",
      runId: 1,
    });

    expect(details).toHaveLength(46);
    expect(details.find((j) => j.id === 41)).toMatchObject({
      conclusion: "failure",
      failed_steps: [{ name: "Test", number: 2 }],
    });
    expect(details.find((j) => j.id === 46)).toMatchObject({
      status: "completed",
      conclusion: "timed_out",
      failed_steps: [{ name: "Build", number: 1 }],
    });
    expect(requests[0]).toContain("per_page=100");
  });

  it("stops after ten pages", async () => {
    const jobs = Array.from({ length: 1_200 }, (_, i) => job(i + 1, "success"));
    const requests: string[] = [];
    const client = pagedClient(
      "/repos/o/r/actions/runs/1/jobs",
      "jobs",
      jobs,
      requests,
    );
    const { jobs: details } = await getWorkflowRunDetails(client, {
      owner: "o",
      repo: "r",
      runId: 1,
    });
    expect(requests).toHaveLength(10);
    expect(details).toHaveLength(1_000);
  });
});
