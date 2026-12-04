import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from "bun:test";
import * as core from "@actions/core";
import { mkdtemp, mkdir, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import type { Octokits } from "../../src/github/api/client";
import { createMockContext } from "../mockContext";
import { normalizeFinding } from "../../src/core/review/validated/finding";
import {
  SUMMARY_MARKER,
  encodeReviewState,
  summaryMarker,
} from "../../src/core/review/markers";
import {
  finishReviewLifecycle,
  loadBoundReviewLifecycle,
  prepareReviewLifecycle,
  replaceReviewDescription,
} from "../../src/github/operations/review-lifecycle";

const HEAD = "a".repeat(40);
const BASE = "c".repeat(40);
const NAME = "Droid Review (ab12cd34)";
const OTHER = "Droid Review (ffff0000)";
const BOT = { id: 138933559, login: "factory-droid[bot]" };

const finding = (id: string) =>
  normalizeFinding({
    id,
    title: `Finding ${id}`,
    severity: "P1",
    path: "src/x.ts",
    line: 1,
    body: "Requests hang when the timeout is absent.",
  });
const summary = (marker: string, id: string) =>
  `${marker}\n${encodeReviewState({
    head: "b".repeat(40),
    findings: [{ id, sev: "P1", state: "open", finding: finding(id) }],
  })}`;

function fakeGitHub(initial: Array<{ id: number; body: string }>) {
  const comments = initial.map((comment) => ({ ...comment }));
  const checks: any[] = [];
  const comment = (id: number) => {
    const found = comments.find((c) => c.id === id);
    if (!found) throw Object.assign(new Error("Not Found"), { status: 404 });
    return found;
  };
  const octokit = {
    rest: {
      issues: {
        listComments: async () => ({
          data: comments.map((c) => ({ ...c, user: BOT })),
        }),
        getComment: async ({ comment_id }: any) => ({
          data: {
            ...comment(comment_id),
            issue_url: "https://api.github.com/repos/o/r/issues/7",
            user: BOT,
          },
        }),
        createComment: async ({ body }: any) => {
          comments.push({ id: 100 + comments.length, body });
          return { data: { id: comments.at(-1)!.id } };
        },
        updateComment: async ({ comment_id, body }: any) => {
          comment(comment_id).body = body;
          return { data: { id: comment_id } };
        },
      },
      checks: {
        create: async (input: any) => {
          checks.push({ ...input, id: 50 + checks.length });
          return { data: { id: checks.at(-1).id } };
        },
        get: async ({ check_run_id }: any) => ({
          data: checks.find((check) => check.id === check_run_id),
        }),
        update: async ({ check_run_id, status }: any) => {
          checks.find((check) => check.id === check_run_id).status = status;
          return { data: {} };
        },
        listForRef: async ({ ref, check_name }: any) => ({
          data: {
            check_runs: checks.filter(
              (check) => check.head_sha === ref && check.name === check_name,
            ),
          },
        }),
      },
      reactions: {
        createForIssue: async () => ({ status: 201, data: { id: 60 } }),
        deleteForIssue: async () => ({ data: {} }),
      },
      pulls: {
        get: async () => ({
          data: {
            head: { sha: HEAD },
            base: { sha: BASE },
            title: "t",
            body: "",
          },
        }),
      },
    },
    graphql: async () => ({ viewer: { login: BOT.login } }),
  } as unknown as Octokits;
  return { octokit, comments, checks };
}

describe("review check names", () => {
  let savedEnv: NodeJS.ProcessEnv;
  let directory: string;
  let outputs: Record<string, string>;
  beforeEach(async () => {
    savedEnv = { ...process.env };
    for (const key of Object.keys(process.env))
      if (
        /^(?:REVIEW_|DROID_|REPO_|PR_NUMBER|SECURITY_|WORKFLOW_GITHUB)/.test(
          key,
        )
      )
        delete process.env[key];
    directory = await mkdtemp(join(tmpdir(), "review-check-name-"));
    await mkdir(join(directory, "droid-prompts"));
    Object.assign(process.env, {
      RUNNER_TEMP: directory,
      GITHUB_RUN_ID: "123",
      GITHUB_RUN_ATTEMPT: "1",
      REPO_OWNER: "o",
      REPO_NAME: "r",
      PR_NUMBER: "7",
    });
    outputs = {};
    spyOn(core, "setOutput").mockImplementation((name, value) => {
      outputs[name] = String(value);
    });
    spyOn(core, "warning").mockImplementation(() => {});
  });
  afterEach(async () => {
    mock.restore();
    for (const key of Object.keys(process.env))
      if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    await rm(directory, { recursive: true, force: true });
  });

  const prepare = (octokit: Octokits, runId: string, securityOnly = false) => {
    process.env.GITHUB_RUN_ID = runId;
    return prepareReviewLifecycle({
      octokit,
      context: createMockContext({
        eventName: "pull_request",
        isPR: true,
        entityNumber: 7,
        runId,
        repository: { owner: "o", repo: "r", full_name: "o/r" },
        inputs: { ...createMockContext().inputs, reviewConfig: undefined },
      }),
      headSha: HEAD,
      baseSha: BASE,
      securityOnly,
    });
  };
  const stateIds = (state: { findings: Array<{ id: string }> }) =>
    state.findings.map((item) => item.id);

  it.each([false, true])(
    "creates and later accepts the check under the configured name (security-only: %p)",
    async (securityOnly) => {
      process.env.REVIEW_CHECK_NAME = NAME;
      const github = fakeGitHub([]);
      await prepare(github.octokit, "123", securityOnly);
      expect(github.checks.map((check) => check.name)).toEqual([NAME]);

      for (const [name, value] of Object.entries(outputs))
        process.env[name.toUpperCase()] = value;
      const run = await loadBoundReviewLifecycle(github.octokit);
      expect(run?.checkId).toBe(github.checks[0].id);
      expect(run?.securityOnly).toBe(securityOnly);
    },
  );

  it("keeps each check's summary comment and findings apart", async () => {
    const github = fakeGitHub([
      { id: 10, body: summary(SUMMARY_MARKER, "f-legacy") },
      { id: 11, body: summary(summaryMarker(OTHER), "f-other") },
    ]);
    const untouched = github.comments.map((c) => c.body);

    process.env.REVIEW_CHECK_NAME = NAME;
    const first = await prepare(github.octokit, "123");
    expect(stateIds(first.state)).toEqual([]);
    expect(first.commentId).not.toBe(10);
    expect(first.commentId).not.toBe(11);
    first.run.state = {
      head: HEAD,
      findings: [
        {
          id: "f-named",
          sev: "P1",
          state: "open",
          finding: finding("f-named"),
        },
      ],
    };
    await finishReviewLifecycle({
      octokit: github.octokit,
      run: first.run,
      input: { state: "findings", findings: [finding("f-named")] },
    });

    const second = await prepare(github.octokit, "124");
    expect(second.commentId).toBe(first.commentId);
    expect(stateIds(second.state)).toEqual(["f-named"]);
    expect(github.comments).toHaveLength(3);
    expect(github.comments.slice(0, 2).map((c) => c.body)).toEqual(untouched);

    process.env.REVIEW_CHECK_NAME = OTHER;
    const other = await prepare(github.octokit, "125");
    expect(other.commentId).toBe(11);
    expect(stateIds(other.state)).toEqual(["f-other"]);

    delete process.env.REVIEW_CHECK_NAME;
    const unnamed = await prepare(github.octokit, "126");
    expect(unnamed.commentId).toBe(10);
    expect(stateIds(unnamed.state)).toEqual(["f-legacy"]);
  });

  it("keeps one description block per check name", () => {
    const both = replaceReviewDescription(
      replaceReviewDescription("Author text.", "Unnamed review", undefined),
      "Named review",
      NAME,
    );
    const updated = replaceReviewDescription(both, "Named again", NAME);
    expect(updated).toContain("Author text.");
    expect(updated).toContain("Unnamed review");
    expect(updated).toContain("Named again");
    expect(updated).not.toContain("Named review");
  });
});
