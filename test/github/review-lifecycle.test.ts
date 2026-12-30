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
import * as childProcess from "child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import type { Octokits } from "../../src/github/api/client";
import * as githubClient from "../../src/github/api/client";
import { createMockContext } from "../mockContext";
import { expectFactoryFixAction } from "../helpers/factory-fix";
import { normalizeFinding } from "../../src/core/review/validated/finding";
import {
  decodeReviewState,
  encodeFindingMarker,
  encodeReviewState,
  SUMMARY_MARKER,
  summaryMarker,
  type ReviewState,
} from "../../src/core/review/markers";
import { prepareDroidTrackingCommentBody } from "../../src/github/operations/comments/common";
import { GITHUB_SERVER_URL } from "../../src/github/api/config";
import type { ReviewRenderInput } from "../../src/core/review/render/types";
import * as render from "../../src/core/review/render";
import { ReviewOutputBudgetError } from "../../src/core/review/render";
import {
  MAX_REVIEW_OUTPUT_BYTES,
  outputBytes,
} from "../../src/core/review/render/budget";
import {
  authoritativeReviewTarget,
  findReviewSummary,
  finishReviewLifecycle,
  listDroidThreads,
  loadBoundReviewLifecycle,
  prepareReviewLifecycle,
  readReviewLifecycle,
  replaceReviewDescription,
  saveReviewLifecycle,
  savePreparedPriorDiff,
  selectStepError,
  fetchImmutableReviewDiff,
} from "../../src/github/operations/review-lifecycle";
import {
  automaticReviewSkipReason,
  resolveReviewUxConfig,
  reviewConfigFromEnvironment,
} from "../../src/core/review/config";
import {
  classifyActionErrorCode,
  reviewCheckConclusion,
} from "../../src/github/operations/review-checks";
import { run as postReview } from "../../src/entrypoints/github-post-review";
import { run as lifecyclePhase } from "../../src/entrypoints/github-review-lifecycle";
import {
  changedFindingCandidates,
  identicalReviewDiffSkipReason,
  planIncrementalReview,
  reconcileFindings,
} from "../../src/core/review/incremental";
import { retryWithBackoff } from "../../src/utils/retry";
import * as lifecycleOps from "../../src/github/operations/review-lifecycle";
import * as metadata from "../../src/core/review/validated/metadata";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const BASE = "c".repeat(40);
const DIFF =
  "diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1,2 +1,2 @@\n-old\n+new\n context\n";
const finding = (overrides: Record<string, unknown> = {}) =>
  normalizeFinding({
    id: "f-known",
    title: "Requests lose their timeout",
    severity: "P1",
    path: "src/x.ts",
    line: 1,
    body: "Requests hang when the timeout is absent.",
    why: "The cancellation guard is missing.",
    verification: "Traced the request path.",
    ...overrides,
  });

describe("review lifecycle production boundaries", () => {
  let savedEnv: NodeJS.ProcessEnv;
  let directory: string;
  let outputs: Record<string, string>;
  beforeEach(async () => {
    savedEnv = { ...process.env };
    for (const key of Object.keys(process.env))
      if (
        /^(?:REVIEW_|DROID_|REPO_|PR_NUMBER|FAIL_ON_|SECURITY_|WORKFLOW_GITHUB|GITHUB_STEP_SUMMARY)/.test(
          key,
        )
      )
        delete process.env[key];
    directory = await mkdtemp(join(tmpdir(), "review-lifecycle-"));
    Object.assign(process.env, {
      RUNNER_TEMP: directory,
      GITHUB_RUN_ID: "123",
      REPO_OWNER: "o",
      REPO_NAME: "r",
      PR_NUMBER: "7",
      REVIEW_HEAD_SHA: HEAD,
      REVIEW_BASE_SHA: BASE,
    });
    await mkdir(join(directory, "droid-prompts"));
    outputs = {};
    spyOn(core, "setOutput").mockImplementation((name, value) => {
      outputs[name] = String(value);
    });
    spyOn(core, "warning").mockImplementation(() => {});
    spyOn(childProcess, "execFileSync").mockReturnValue(DIFF);
  });
  afterEach(async () => {
    mock.restore();
    for (const key of Object.keys(process.env))
      if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    await rm(directory, { recursive: true, force: true });
  });
  function fixture(
    prior = [finding()],
    summaryAuthor?: { id?: number; login?: string; type?: string },
  ) {
    let checkExternalId = "123:1";
    let checkStatus = "queued";
    let targetHead = HEAD;
    const calls: Array<{ method: string; input: any }> = [];
    const state: ReviewState = {
      head: OLD,
      findings: prior.map((f) => ({
        id: f.id,
        sev: f.severity,
        state: "open" as const,
        finding: f,
        commentId: 81,
        threadId: "T81",
        url: "https://github.com/o/r/pull/7#discussion_r81",
      })),
    };
    let body = `${SUMMARY_MARKER}\n${encodeReviewState(state)}`;
    let liveHead = HEAD;
    let description =
      "Preserves cancellation and handles the timeout. Fixes #12.";
    let threads: any[] = [];
    const record = (method: string, input: any) =>
      calls.push({ method, input });
    const octokit = {
      rest: {
        issues: {
          listComments: async (input: any) => {
            record("listComments", input);
            return {
              data: [
                {
                  id: 40,
                  body,
                  user: summaryAuthor ?? {
                    id: 138933559,
                    login: "factory-droid[bot]",
                  },
                },
              ],
            };
          },
          getComment: async (input: any) => {
            record("getComment", input);
            return {
              data: {
                id: 40,
                body,
                issue_url: "https://api.github.com/repos/o/r/issues/7",
                user: summaryAuthor ?? { id: 138933559 },
              },
            };
          },
          createComment: async (input: any) => {
            record("createComment", input);
            body = input.body;
            return { data: { id: 40 } };
          },
          updateComment: async (input: any) => {
            record("updateComment", input);
            body = input.body;
            return { data: { id: 40 } };
          },
        },
        checks: {
          create: async (input: any) => {
            record("checkCreate", input);
            checkExternalId = input.external_id;
            checkStatus = input.status;
            return { data: { id: 50, app: { id: 99 } } };
          },
          get: async (input: any) => {
            record("checkGet", input);
            return {
              data: {
                id: 50,
                app: { id: 99 },
                external_id: checkExternalId,
                name: "Droid Review",
                head_sha: targetHead,
                status: checkStatus,
              },
            };
          },
          update: async (input: any) => {
            record("checkUpdate", input);
            checkStatus = input.status;
            return { data: {} };
          },
          // The checks this fixture created on the ref, all as check 50.
          listForRef: async (input: any) => ({
            data: {
              check_runs: calls
                .filter(
                  (call) =>
                    call.method === "checkCreate" &&
                    call.input.head_sha === input.ref &&
                    call.input.name === input.check_name,
                )
                .map(() => ({ id: 50 })),
            },
          }),
        },
        reactions: {
          createForIssue: async (input: any) => {
            record("reactionCreate", input);
            return { status: 201, data: { id: 60 } };
          },
          deleteForIssue: async (input: any) => {
            record("reactionDelete", input);
            return { data: {} };
          },
        },
        pulls: {
          get: async (input: any) => {
            record("getPR", input);
            return {
              data: {
                head: { sha: liveHead },
                base: { sha: BASE },
                title: "Fix request timeouts",
                body: description,
              },
            };
          },
          createReview: async (input: any) => {
            record("createReview", input);
            return { data: { id: 70 } };
          },
          listCommentsForReview: async () => ({
            data:
              calls
                .filter((call) => call.method === "createReview")
                .at(-1)
                ?.input.comments.map((comment: any, i: number) => ({
                  id: 81 + i,
                  body: comment.body,
                  html_url: `https://github.com/o/r/pull/7#discussion_r${81 + i}`,
                })) || [],
          }),
          listReviews: async () => ({ data: [] }),
          updateReview: async (input: any) => {
            record("updateReview", input);
            return { data: {} };
          },
          update: async (input: any) => {
            record("updatePR", input);
            description = input.body;
            return { data: {} };
          },
          createReplyForReviewComment: async (input: any) => {
            record("reply", input);
            return { data: { id: 82 } };
          },
        },
        repos: {
          compareCommitsWithBasehead: async (input: any) => {
            record("compare", input);
            return { data: DIFF };
          },
          getContent: async (input: any) => {
            record("getContent", input);
            return {
              data: {
                content: Buffer.from("* @alice").toString("base64"),
                encoding: "base64",
                size: 8,
              },
            };
          },
        },
      },
      graphql: async (query: string, input: any) => {
        if (query.includes("DroidViewer"))
          return { viewer: { login: "factory-droid[bot]" } };
        record("graphql", { query, input });
        if (query.includes("DroidReviewThreads"))
          return {
            repository: {
              pullRequest: {
                reviewThreads: {
                  nodes: threads,
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          };
        if (query.includes("DroidReopenThread"))
          return {
            unresolveReviewThread: {
              thread: { id: input.id, isResolved: false },
            },
          };
        return {
          resolveReviewThread: { thread: { id: input.id, isResolved: true } },
        };
      },
    } as unknown as Octokits;
    const context = createMockContext({
      eventName: "pull_request",
      isPR: true,
      entityNumber: 7,
      runId: "123",
      repository: { owner: "o", repo: "r", full_name: "o/r" },
      inputs: { ...createMockContext().inputs, reviewConfig: undefined },
    });
    async function prepare(runAttempt?: string, full = false) {
      const result = await prepareReviewLifecycle({
        octokit,
        context,
        headSha: targetHead,
        baseSha: BASE,
        full,
        ...(runAttempt ? { runAttempt } : {}),
      });
      for (const [name, value] of Object.entries(outputs))
        process.env[name.toUpperCase()] = value;
      return result;
    }
    async function post(
      results: unknown[],
      resolutions?: unknown[],
      reviewSession?: { runId: string; runAttempt?: string },
    ) {
      await writeFile(
        join(directory, "droid-prompts/pr.diff"),
        "model can rewrite this artifact",
      );
      await writeFile(
        join(directory, "droid-prompts/review_validated.json"),
        JSON.stringify({
          meta: { headSha: targetHead },
          results,
          findingResolutions: resolutions,
          reviewSummary: { body: "Review complete." },
        }),
      );
      return postReview({
        context,
        octokit,
        ...(reviewSession ? { reviewSession } : {}),
      });
    }
    function setThreads(
      resolved: boolean,
      author = 138933559,
      line = 1,
      side: "LEFT" | "RIGHT" = "RIGHT",
      extra: {
        resolvedBy?: Record<string, unknown> | null;
        replies?: Array<{ body: string; author: Record<string, unknown> }>;
      } = {},
    ) {
      threads = [
        {
          id: "T81",
          isResolved: resolved,
          ...("resolvedBy" in extra ? { resolvedBy: extra.resolvedBy } : {}),
          path: "src/x.ts",
          line,
          diffSide: side,
          startLine: null,
          comments: {
            nodes: [
              {
                databaseId: 81,
                body: encodeFindingMarker({
                  id: "f-known",
                  sev: "P1",
                  head: OLD,
                }),
                url: "https://github.com/o/r/pull/7#discussion_r81",
                author: {
                  databaseId: author,
                  login: author === 138933559 ? "factory-droid[bot]" : "human",
                },
              },
              ...(extra.replies ?? []).map((reply, index) => ({
                databaseId: 90 + index,
                body: reply.body,
                url: `https://github.com/o/r/pull/7#discussion_r${90 + index}`,
                author: reply.author,
              })),
            ],
          },
        },
      ];
    }
    return {
      calls,
      octokit,
      context,
      prepare,
      post,
      setThreads,
      setMemoryState: (
        status: "open" | "resolved" | "dismissed",
        fields: object = {},
      ) => {
        state.findings[0] = {
          ...state.findings[0]!,
          state: status,
          finding: { ...prior[0]!, ...fields },
        };
        body = `${SUMMARY_MARKER}\n${encodeReviewState(state)}`;
      },
      nextHead: () => {
        targetHead = "d".repeat(40);
        liveHead = targetHead;
        process.env.REVIEW_HEAD_SHA = targetHead;
      },
      body: () => body,
      setSummary: (next: string, head = HEAD) => {
        body = next;
        liveHead = head;
      },
      description: () => description,
      setDescription: (next: string) => {
        description = next;
      },
    };
  }
  describe("when the state no longer holds every closed finding", () => {
    const closedDroppedSummary = (closedDropped: boolean) =>
      `${SUMMARY_MARKER}\n${encodeReviewState({
        head: OLD,
        findings: [],
        ...(closedDropped ? { closedDropped: true } : {}),
      })}`;
    const failThreadListing = (f: ReturnType<typeof fixture>) => {
      const graphql = f.octokit.graphql;
      spyOn(f.octokit, "graphql").mockImplementation((async (
        query: string,
        input: any,
      ) => {
        if (query.includes("DroidReviewThreads"))
          throw Object.assign(new Error("Forbidden"), { status: 403 });
        return graphql(query, input);
      }) as typeof graphql);
    };
    it("stops before posting when the review threads cannot be listed", async () => {
      const f = fixture([]);
      f.setSummary(closedDroppedSummary(true));
      await f.prepare();
      failThreadListing(f);
      await expect(
        f.post([{ status: "approved", comment: finding({ id: "f-new" }) }]),
      ).rejects.toThrow("could not list the review threads");
      expect(f.calls.some((call) => call.method === "createReview")).toBe(
        false,
      );
      expect(f.calls.some((call) => call.method === "reply")).toBe(false);
    });
    it("keeps a new outside-diff P2 out of the failed summary without dropping blocking findings", async () => {
      process.env.FAIL_ON_SEVERITY = "P1";
      const f = fixture([]);
      f.setSummary(closedDroppedSummary(true));
      await f.prepare();
      failThreadListing(f);
      const outside = { outside_diff: true, line: null };
      await expect(
        f.post([
          { status: "approved", comment: finding(outside) },
          {
            status: "approved",
            comment: finding({
              ...outside,
              id: "new",
              severity: "P2",
              title: "New non-security P2",
            }),
          },
        ]),
      ).rejects.toThrow("could not list the review threads");
      expect(f.body()).toContain("Requests lose their timeout");
      expect(f.body()).not.toContain("New non-security P2");
      expect(
        f.calls.filter((c) => c.method === "checkUpdate").at(-1)?.input
          .conclusion,
      ).toBe("failure");
    });
    it("posts and keeps the flag when the review threads are listed", async () => {
      const f = fixture([]);
      f.setSummary(closedDroppedSummary(true));
      await f.prepare();
      await f.post([{ status: "approved", comment: finding({ id: "f-new" }) }]);
      expect(f.calls.some((call) => call.method === "createReview")).toBe(true);
      expect(decodeReviewState(f.body())?.closedDropped).toBe(true);
    });
    it("still posts without the flag when the review threads cannot be listed", async () => {
      const f = fixture([]);
      f.setSummary(closedDroppedSummary(false));
      await f.prepare();
      failThreadListing(f);
      await f.post([{ status: "approved", comment: finding({ id: "f-new" }) }]);
      expect(f.calls.some((call) => call.method === "createReview")).toBe(true);
      expect(decodeReviewState(f.body())?.closedDropped).toBeUndefined();
    });
    it.each([
      ["fail_on_severity P1", "failure", "P1"],
      ["the default policy", "neutral", ""],
    ] as const)(
      "concludes a P1 run that stopped before posting under %s as %s",
      async (_policy, conclusion, failOnSeverity) => {
        delete process.env.FACTORY_AUTOMATION;
        if (failOnSeverity) process.env.FAIL_ON_SEVERITY = failOnSeverity;
        const f = fixture([]);
        f.setSummary(closedDroppedSummary(true));
        await f.prepare();
        failThreadListing(f);
        const stop = f.post([
          { status: "approved", comment: finding({ id: "f-new" }) },
        ]);
        await expect(stop).rejects.toThrow("could not list the review threads");
        process.env.REVIEW_PHASE = "finalize";
        process.env.DROID_SUCCESS = "false";
        process.env.DROID_POST_ERROR_MESSAGE = String(
          await stop.catch((error) => error.message),
        );
        await lifecyclePhase({ octokit: f.octokit });
        expect(
          f.calls.filter((call) => call.method === "checkUpdate").at(-1)?.input,
        ).toMatchObject({ status: "completed", conclusion });
        expect(f.body()).toContain("could not list the review threads");
        expect(decodeReviewState(f.body())?.closedDropped).toBe(true);
      },
    );
  });
  describe("when the post step throws after validation", () => {
    const lastCheck = (f: ReturnType<typeof fixture>) =>
      f.calls.filter((call) => call.method === "checkUpdate").at(-1)?.input;
    // The steps after the post step reload the lifecycle from disk.
    const finalize = async (
      f: ReturnType<typeof fixture>,
      post: Promise<unknown>,
    ) => {
      process.env.REVIEW_PHASE = "finalize";
      process.env.DROID_SUCCESS = "false";
      process.env.DROID_POST_ERROR_MESSAGE = String(
        await post.catch((error) => error.message),
      );
      await lifecyclePhase({ octokit: f.octokit });
    };
    // A directory where the results file goes fails its write after the
    // inline review was posted and before the review is finished.
    const failResultsWrite = () => {
      process.env.REVIEW_POST_RESULTS_PATH = directory;
    };
    it.each([
      ["fail_on_severity P1", "failure", "P1"],
      ["the default policy", "neutral", ""],
    ] as const)(
      "concludes a P1 run whose post step threw under %s as %s",
      async (_policy, conclusion, failOnSeverity) => {
        delete process.env.FACTORY_AUTOMATION;
        if (failOnSeverity) process.env.FAIL_ON_SEVERITY = failOnSeverity;
        const f = fixture([]);
        await f.prepare();
        failResultsWrite();
        const post = f.post([
          { status: "approved", comment: finding({ id: "f-new" }) },
        ]);
        await expect(post).rejects.toThrow("EISDIR");
        await finalize(f, post);
        expect(lastCheck(f)).toMatchObject({ status: "completed", conclusion });
        expect(f.body()).toContain("Droid couldn't finish this review.");
        expect(f.body()).toContain("EISDIR");
      },
    );
    it("leaves a finished review as it is when the post step throws afterwards", async () => {
      delete process.env.FACTORY_AUTOMATION;
      process.env.FAIL_ON_SEVERITY = "P1";
      const f = fixture([]);
      await f.prepare();
      spyOn(core, "setOutput").mockImplementation((name) => {
        if (name === "review_posted") throw new Error("output write failed");
      });
      const post = f.post([
        { status: "approved", comment: finding({ id: "f-new" }) },
      ]);
      await expect(post).rejects.toThrow("output write failed");
      const body = f.body();
      await finalize(f, post);
      expect(f.body()).toBe(body);
      expect(body).not.toContain("Droid couldn't finish this review.");
      expect(
        f.calls.filter(
          (call) =>
            call.method === "checkUpdate" && call.input.status === "completed",
        ),
      ).toHaveLength(1);
      expect(lastCheck(f)).toMatchObject({ conclusion: "failure" });
    });
    it("keeps the previous state so a retry on the same head is not skipped", async () => {
      const f = fixture([]);
      await f.prepare();
      const enrich = spyOn(metadata, "enrichReviewSummary").mockImplementation(
        () => {
          throw new Error("summary enrichment failed");
        },
      );
      const post = f.post([
        { status: "approved", comment: finding({ id: "f-new" }) },
      ]);
      await expect(post).rejects.toThrow("summary enrichment failed");
      await finalize(f, post);
      expect(f.body()).toContain("Droid couldn't finish this review.");
      expect(decodeReviewState(f.body())?.head).toBe(OLD);
      enrich.mockRestore();
      expect((await f.prepare("2")).skipReason).toBeUndefined();
    });
    it("still fails with the original error when the failed review cannot be finished", async () => {
      const f = fixture([]);
      await f.prepare();
      failResultsWrite();
      spyOn(lifecycleOps, "finishReviewLifecycle").mockRejectedValueOnce(
        new Error("finish failed"),
      );
      const post = f.post([
        { status: "approved", comment: finding({ id: "f-new" }) },
      ]);
      await expect(post).rejects.toThrow("EISDIR");
      expect(core.warning).toHaveBeenCalledWith(
        "Droid could not finish the failed review.",
      );
      await finalize(f, post);
      expect(lastCheck(f)?.status).toBe("completed");
    });
  });
  it("refuses attempt A after attempt B on the same workflow run and keeps B valid", async () => {
    const f = fixture([]);
    process.env.GITHUB_RUN_ATTEMPT = "1";
    const a = await f.prepare();
    process.env.GITHUB_RUN_ATTEMPT = "2";
    const b = await f.prepare();
    const ownedByB = f.body();
    await finishReviewLifecycle({
      octokit: f.octokit,
      run: a.run,
      input: { state: "clean" },
    });
    const afterA = f.body();
    await finishReviewLifecycle({
      octokit: f.octokit,
      run: b.run,
      input: { state: "clean" },
    });
    expect(afterA).toBe(ownedByB);
    expect(f.body()).toContain(`run=123 attempt=2 -->`);
    expect(f.body()).toContain("Looks good to merge");
  });
  for (const mode of ["comment", "description"]) {
    it(`Fix in Factory publisher binds the owned completed ${mode} review and attempt`, async () => {
      process.env.REVIEW_SUMMARY = mode;
      process.env.GITHUB_RUN_ATTEMPT = "2";
      const f = fixture([]);
      await f.prepare();
      await f.post([{ status: "approved", comment: finding() }]);
      const body = mode === "description" ? f.description() : f.body();
      const { task } = expectFactoryFixAction(body);
      expect(task).toContain(
        `github.com/o/r/pull/7#${mode === "description" ? "droid-review-summary" : "issuecomment-40"}`,
      );
      expect(task).toContain(HEAD);
      expect(task).toContain("Run 123, attempt 2");
      expect(task).not.toMatch(/:\/\/|\\/);
      expect(body.match(/\[Fix in Factory\]/g)).toHaveLength(1);
    });
  }
  it("QA75 2135 exports an explicit immutable base and reloads it rather than the cache", async () => {
    delete process.env.REVIEW_BASE_SHA;
    const f = fixture([]);
    await f.prepare();
    expect(outputs.review_base_sha).toBe(BASE);
    const cache = (await readReviewLifecycle())!;
    cache.base = "f".repeat(40);
    await saveReviewLifecycle(cache);
    expect((await loadBoundReviewLifecycle(f.octokit))?.base).toBe(BASE);
  });
  it("QA75 2141 retries summary discovery and retains paused history without creating a second sticky", async () => {
    const f = fixture();
    const list = f.octokit.rest.issues.listComments;
    let attempts = 0;
    spyOn(f.octokit.rest.issues, "listComments").mockImplementation((async (
      input: any,
    ) => {
      if (++attempts === 1)
        throw Object.assign(new Error("Transient lookup"), { status: 503 });
      return list(input);
    }) as typeof list);
    f.setSummary(
      `${SUMMARY_MARKER}\n${encodeReviewState({
        head: OLD,
        paused: true,
        findings: [],
      })}`,
    );
    const result = await f.prepare();
    expect(attempts).toBe(2);
    expect(result.skipReason).toContain("paused");
    expect(f.calls.some((call) => call.method === "createComment")).toBe(false);
  });
  it("QA75 2141 does not retry a permission-denied summary lookup", async () => {
    const f = fixture([]);
    const lookup = spyOn(
      f.octokit.rest.issues,
      "listComments",
    ).mockRejectedValue(Object.assign(new Error("Forbidden"), { status: 403 }));
    await f.prepare();
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(f.calls.some((call) => call.method === "createComment")).toBe(false);
  });
  it("retries a 403 rate-limited summary lookup instead of creating a second sticky", async () => {
    const f = fixture();
    const list = f.octokit.rest.issues.listComments;
    let attempts = 0;
    spyOn(f.octokit.rest.issues, "listComments").mockImplementation((async (
      input: any,
    ) => {
      if (++attempts === 1)
        throw Object.assign(
          new Error("API rate limit exceeded for installation ID 39404519."),
          { status: 403 },
        );
      return list(input);
    }) as typeof list);
    f.setSummary(
      `${SUMMARY_MARKER}\n${encodeReviewState({ head: OLD, findings: [] })}`,
    );
    await f.prepare();
    expect(attempts).toBe(2);
    expect(f.calls.some((call) => call.method === "createComment")).toBe(false);
  });
  for (const enabled of [false, true]) {
    it(`QA75 4138 honors prepared reaction=${enabled} over contrary ambient config`, async () => {
      const f = fixture([]);
      process.env.REVIEW_REACTIONS = String(!enabled);
      f.context.inputs.reviewConfig = resolveReviewUxConfig({
        inputs: { review_reactions: String(enabled) },
      });
      await f.prepare();
      expect(
        f.calls.filter((call) => call.method === "reactionCreate"),
      ).toHaveLength(enabled ? 1 : 0);
    });
  }
  it("QA75 4154 starts no shared eyes without summary session authority", async () => {
    const f = fixture([]);
    process.env.REVIEW_SUMMARY = "off";
    await f.prepare();
    await f.post([]);
    expect(f.calls.filter((call) => /reaction/.test(call.method))).toEqual([]);
  });
  it("QA75 4154 never adopts a preexisting 200 eyes reaction", async () => {
    const f = fixture([]);
    const create = spyOn(
      f.octokit.rest.reactions,
      "createForIssue",
    ).mockResolvedValue({
      status: 200,
      data: { id: 999 },
    } as any);
    const prepared = await f.prepare();
    expect(prepared.run.reaction).toBeUndefined();
    expect(outputs.review_reaction_id).toBe("");
    await f.post([]);
    expect(create).toHaveBeenCalledTimes(1);
    expect(f.calls.some((call) => call.method === "reactionDelete")).toBe(
      false,
    );
  });
  it("QA75 4154 leaves a newer session's shared eyes untouched", async () => {
    const f = fixture([]);
    const first = await f.prepare("1");
    await f.prepare("2");
    f.calls.length = 0;
    await finishReviewLifecycle({
      octokit: f.octokit,
      run: first.run,
      input: { state: "clean" },
    });
    expect(f.calls.filter((call) => /reaction/.test(call.method))).toEqual([]);
  });
  it("QA75 4154 never guesses an eyes ID after an unknown create response", async () => {
    const f = fixture([]);
    spyOn(f.octokit.rest.reactions, "createForIssue").mockRejectedValue(
      new Error("Response lost"),
    );
    const prepared = await f.prepare();
    expect(prepared.run.reaction).toBeUndefined();
    await f.post([]);
    expect(f.calls.some((call) => call.method === "reactionDelete")).toBe(
      false,
    );
  });
  it("QA75 4524 preserves canonical trusted model keys without rendering model details", async () => {
    const f = fixture([]);
    await f.prepare();
    process.env.REVIEW_MODEL = "trusted-model";
    process.env.REASONING_EFFORT = "trusted-effort";
    process.env.REVIEW_EFFECTIVE_MODEL = "hostile-model";
    process.env.REVIEW_EFFECTIVE_REASONING = "hostile-effort";
    await f.post([]);
    expect((await readReviewLifecycle())?.renderInput).toMatchObject({
      model: "trusted-model",
      reasoning: "trusted-effort",
    });
    expect(f.body()).not.toContain("Review details");
    expect(f.body()).not.toContain("trusted-model");
    expect(f.body()).not.toContain("trusted-effort");
    expect(f.body()).not.toContain("hostile-model");
    expect(f.body()).not.toContain("hostile-effort");
  });
  it("QA75 4564 discovers custom-app stale reviews across pages without changing foreign or unmarked reviews", async () => {
    const f = fixture([], {
      id: 7,
      login: "custom-reviewer[bot]",
      type: "Bot",
    });
    spyOn(f.octokit, "graphql").mockImplementation((async (query: string) => {
      if (query.includes("DroidViewer"))
        return { viewer: { login: "custom-reviewer[bot]" } };
      return {
        repository: {
          pullRequest: {
            reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } },
          },
        },
      };
    }) as typeof f.octokit.graphql);
    const foreign = Array.from({ length: 100 }, (_, index) => ({
      id: index + 100,
      user: { id: 99, login: "foreign[bot]" },
      body: `<!-- droid-review:v1 head=${OLD} -->`,
    }));
    spyOn(f.octokit.rest.pulls, "listReviews").mockImplementation((async (
      input: any,
    ) => ({
      data:
        input.page === 1
          ? foreign
          : [
              {
                id: 500,
                user: { login: "custom-reviewer[bot]" },
                body: `<!-- droid-review:v1 head=${OLD} -->`,
              },
              {
                id: 501,
                user: { login: "custom-reviewer[bot]" },
                body: "Unmarked author review",
              },
              {
                id: 502,
                user: { login: "custom-reviewer[bot]" },
                body: `<!-- droid-review:v1 head=${HEAD} -->`,
              },
            ],
    })) as typeof f.octokit.rest.pulls.listReviews);
    await f.prepare();
    await f.post([]);
    expect(
      f.calls
        .filter((call) => call.method === "updateReview")
        .map((call) => call.input.review_id),
    ).toEqual([500]);
  });
  it("QA75 4564 leaves prior reviews untouched when authenticated viewer lookup fails", async () => {
    const f = fixture([]);
    await f.prepare();
    const graphql = f.octokit.graphql;
    spyOn(f.octokit, "graphql").mockImplementation((async (
      query: string,
      variables: Record<string, unknown>,
    ) => {
      if (query.includes("DroidViewer")) throw new Error("Viewer unavailable");
      return graphql(query, variables);
    }) as typeof f.octokit.graphql);
    const reviews = spyOn(f.octokit.rest.pulls, "listReviews");
    await f.post([]);
    expect(reviews).not.toHaveBeenCalled();
    expect(f.calls.some((call) => call.method === "updateReview")).toBe(false);
  });
  it("uses the trusted prepared attempt at post when ambient attempt is absent and cache is poisoned", async () => {
    const f = fixture([]);
    process.env.GITHUB_RUN_ATTEMPT = "2";
    const prepared = await f.prepare();
    const reviewSession = JSON.parse(
      JSON.stringify({ runId: "123", runAttempt: "2" }),
    );
    const cache = (await readReviewLifecycle())!;
    Object.assign(cache, { runAttempt: "99" });
    await saveReviewLifecycle(cache);
    delete process.env.GITHUB_RUN_ATTEMPT;
    await f.post([], undefined, reviewSession);
    expect(prepared.run).toHaveProperty("runAttempt", "2");
    expect(f.body()).toContain("droid-review-completed:v1");
    expect(f.body()).toContain("run=123 attempt=2 -->");
  });
  it("does not let a legacy unknown-attempt marker authenticate attempt 2", async () => {
    const f = fixture([]);
    process.env.GITHUB_RUN_ATTEMPT = "2";
    await f.prepare();
    f.setSummary(
      `${SUMMARY_MARKER}\n<!-- droid-review-active:v1 head=${HEAD} run=123 -->`,
    );
    const loaded = await loadBoundReviewLifecycle(f.octokit);
    expect(loaded?.superseded).toBe(true);
  });
  it("does not invent attempt 1 for an unknown-attempt session", async () => {
    delete process.env.GITHUB_RUN_ATTEMPT;
    const f = fixture([]);
    const prepared = await f.prepare();
    expect(prepared.run.runAttempt).toBeUndefined();
    const exactFirst = `${SUMMARY_MARKER}\n<!-- droid-review-active:v1 head=${HEAD} run=123 attempt=1 -->`;
    f.setSummary(exactFirst);
    await expect(f.post([])).rejects.toThrow("superseded");
    expect(outputs.conclusion).toBeUndefined();
    expect(f.body()).toBe(exactFirst);
  });
  it("does not downgrade known attempt 2 when an optional identity omits its attempt", async () => {
    const f = fixture([]);
    process.env.GITHUB_RUN_ATTEMPT = "2";
    await f.prepare();
    const legacy = `${SUMMARY_MARKER}\n<!-- droid-review-active:v1 head=${HEAD} run=123 -->`;
    f.setSummary(legacy);
    await expect(f.post([], undefined, { runId: "123" })).rejects.toThrow(
      "superseded",
    );
    expect(outputs.conclusion).toBeUndefined();
    expect(f.body()).toBe(legacy);
  });
  it("captures the attempt before preparation awaits and retains legacy attempt 1 compatibility", async () => {
    const f = fixture([]);
    process.env.GITHUB_RUN_ATTEMPT = "1";
    const pending = f.prepare();
    process.env.GITHUB_RUN_ATTEMPT = "2";
    const prepared = await pending;
    expect(prepared.run.runAttempt).toBe("1");
    process.env.GITHUB_RUN_ATTEMPT = "1";
    f.setSummary(
      `${SUMMARY_MARKER}\n<!-- droid-review-active:v1 head=${HEAD} run=123 -->`,
    );
    const loaded = await loadBoundReviewLifecycle(f.octokit);
    expect(loaded?.superseded).toBe(false);
    await finishReviewLifecycle({
      octokit: f.octokit,
      run: loaded!,
      input: { state: "clean" },
    });
    expect(f.body()).toContain("droid-review-completed:v1");
    expect(f.body()).toContain("run=123 attempt=1 -->");
  });
  it.each([false, true])(
    "rejects conflicting declared provenance before publication (outside=%s)",
    async (outside) => {
      const f = fixture([]);
      await f.prepare();
      f.calls.length = 0;
      await expect(
        f.post([
          {
            status: "approved",
            comment: {
              ...finding(),
              commit_id: OLD,
              outside_diff: outside,
            },
          },
        ]),
      ).rejects.toThrow("conflicting");
      expect(f.calls.some((call) => call.method === "createReview")).toBe(
        false,
      );
      expect(f.calls.some((call) => call.method === "updateComment")).toBe(
        false,
      );
    },
  );
  it.each([false, true])(
    "rechecks ownership after awaited publication (head changed=%s)",
    async (changedHead) => {
      const f = fixture([]);
      await f.prepare();
      const newerHead = changedHead ? OLD : HEAD;
      const newer = `${SUMMARY_MARKER}\n${encodeReviewState({ head: newerHead, findings: [] })}\n<!-- droid-review-active:v1 head=${newerHead} run=456 -->`;
      let release!: () => void;
      let entered!: () => void;
      const waiting = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      spyOn(f.octokit.rest.pulls, "createReview").mockImplementation(
        (async () => {
          entered();
          await blocked;
          return { data: { id: 70 } };
        }) as any,
      );
      f.calls.length = 0;
      const posting = f.post([{ status: "approved", comment: finding() }]);
      await waiting;
      f.setSummary(newer, newerHead);
      release();
      await posting;
      expect(f.body()).toBe(newer);
      expect(f.calls.some((call) => call.method === "updateComment")).toBe(
        false,
      );
    },
  );
  it("ends a run superseded by a newer head as a skip, not a failure", async () => {
    const f = fixture([]);
    await f.prepare();
    f.setSummary(f.body(), "d".repeat(40));
    const results = await f.post([{ status: "approved", comment: finding() }]);
    expect(results.posted).toBe(0);
    expect(results.failures).toEqual([]);
    expect(outputs.conclusion).toBe("skipped");
    expect(outputs.review_posted).toBe("false");
    expect(f.calls.some((call) => call.method === "createReview")).toBe(false);
    const check = f.calls
      .filter((call) => call.method === "checkUpdate")
      .at(-1);
    expect(check?.input).toMatchObject({
      status: "completed",
      conclusion: "neutral",
    });
  });
  it("still fails a replay of its own completed review on the same head", async () => {
    const f = fixture([]);
    await f.prepare();
    await f.post([]);
    expect(outputs.conclusion).toBe("success");
    delete outputs.conclusion;
    const reviews = f.calls.filter((call) => call.method === "createReview");
    await expect(f.post([])).rejects.toThrow("superseded");
    expect(outputs.conclusion).toBeUndefined();
    expect(f.calls.filter((call) => call.method === "createReview")).toEqual(
      reviews,
    );
  });
  it("still fails a run whose session was lost on the same head", async () => {
    const f = fixture([]);
    await f.prepare();
    f.setSummary(
      `${SUMMARY_MARKER}\n${encodeReviewState({ head: OLD, findings: [] })}`,
    );
    await expect(f.post([])).rejects.toThrow("superseded");
    expect(outputs.conclusion).toBeUndefined();
  });
  describe("with a supplied tracking comment and no own summary", () => {
    const prepareWithTracking = (f: ReturnType<typeof fixture>) =>
      prepareReviewLifecycle({
        octokit: f.octokit,
        context: f.context,
        headSha: HEAD,
        baseSha: BASE,
        trackingCommentId: 40,
      });
    const firstWrite = (f: ReturnType<typeof fixture>) =>
      f.calls.find(
        (call) =>
          call.method === "createComment" || call.method === "updateComment",
      );
    it("creates its own summary instead of editing another App's comment", async () => {
      process.env.DROID_BOT_LOGIN = "factory-droid-dev[bot]";
      const f = fixture([]);
      await prepareWithTracking(f);
      expect(firstWrite(f)?.method).toBe("createComment");
    });
    it("creates its own summary instead of editing another check's summary", async () => {
      process.env.REVIEW_CHECK_NAME = "Droid Review (a)";
      const f = fixture([]);
      f.setSummary(summaryMarker("Droid Review (b)"));
      spyOn(f.octokit.rest.issues, "listComments").mockResolvedValue({
        data: [],
      } as any);
      await prepareWithTracking(f);
      expect(firstWrite(f)?.method).toBe("createComment");
    });
    it("retries a failed read of its own tracking comment before reusing it", async () => {
      const f = fixture([]);
      spyOn(f.octokit.rest.issues, "listComments").mockResolvedValue({
        data: [],
      } as any);
      const read = f.octokit.rest.issues.getComment;
      let attempts = 0;
      spyOn(f.octokit.rest.issues, "getComment").mockImplementation((async (
        input: any,
      ) => {
        if (++attempts === 1)
          throw Object.assign(new Error("Server Error"), { status: 502 });
        return read(input);
      }) as any);
      await prepareWithTracking(f);
      expect(attempts).toBeGreaterThan(1);
      expect(firstWrite(f)).toMatchObject({
        method: "updateComment",
        input: { comment_id: 40 },
      });
    });
    it("keeps the findings of its own summary when discovery failed", async () => {
      const f = fixture();
      spyOn(f.octokit.rest.issues, "listComments").mockRejectedValue(
        Object.assign(new Error("Forbidden"), { status: 403 }),
      );
      const prepared = await prepareWithTracking(f);
      expect(prepared.priorSummaryAuthor).toMatchObject({ id: 138933559 });
      const write = firstWrite(f);
      expect(write).toMatchObject({
        method: "updateComment",
        input: { comment_id: 40 },
      });
      expect(decodeReviewState(write!.input.body)?.findings).toHaveLength(1);
    });
    it("reuses a tracking comment its own bot wrote", async () => {
      const f = fixture([]);
      spyOn(f.octokit.rest.issues, "listComments").mockResolvedValue({
        data: [],
      } as any);
      await prepareWithTracking(f);
      expect(firstWrite(f)).toMatchObject({
        method: "updateComment",
        input: { comment_id: 40 },
      });
    });
    it("turns its own unmarked tracking comment into the summary", async () => {
      const f = fixture([]);
      f.setSummary("Droid is working on it…");
      spyOn(f.octokit.rest.issues, "listComments").mockResolvedValue({
        data: [],
      } as any);
      await prepareWithTracking(f);
      const write = firstWrite(f);
      expect(write).toMatchObject({
        method: "updateComment",
        input: { comment_id: 40 },
      });
      expect(write!.input.body).toContain(SUMMARY_MARKER);
    });
    it("judges the tracking comment as the bot discovery saw", async () => {
      const f = fixture([]);
      const graphql = f.octokit.graphql;
      let viewerQueries = 0;
      spyOn(f.octokit, "graphql").mockImplementation((async (
        query: string,
        input: any,
      ) =>
        query.includes("DroidViewer")
          ? {
              viewer: {
                login:
                  ++viewerQueries === 1
                    ? "factory-droid-dev[bot]"
                    : "factory-droid[bot]",
              },
            }
          : graphql(query, input)) as typeof graphql);
      await prepareWithTracking(f).catch(() => undefined);
      expect(firstWrite(f)?.method).toBe("createComment");
    });
  });
  it("still fails a run whose posting genuinely fails", async () => {
    const f = fixture([]);
    await f.prepare();
    await writeFile(
      join(directory, "droid-prompts/review_validated.json"),
      JSON.stringify({ meta: { headSha: OLD }, results: [] }),
    );
    await expect(
      postReview({ context: f.context, octokit: f.octokit }),
    ).rejects.toThrow("does not match the prepared immutable PR head");
    expect(outputs.conclusion).toBeUndefined();
  });
  describe("when hosted and CI reviews post as different Droid Apps", () => {
    const DEV_LOGIN = "factory-droid-dev[bot]";
    const viewerAs = (f: ReturnType<typeof fixture>, login: string) => {
      const graphql = f.octokit.graphql;
      spyOn(f.octokit, "graphql").mockImplementation((async (
        query: string,
        input: any,
      ) =>
        query.includes("DroidViewer")
          ? { viewer: { login } }
          : graphql(query, input)) as typeof graphql);
    };
    const find = (f: ReturnType<typeof fixture>) =>
      findReviewSummary({
        octokit: f.octokit,
        owner: "o",
        repo: "r",
        prNumber: 7,
      });
    it("recognizes its own summary when DROID_BOT_LOGIN differs only in case", async () => {
      process.env.DROID_BOT_LOGIN = "Factory-Droid[bot]";
      expect((await find(fixture([])))?.id).toBe(40);
      process.env.DROID_BOT_LOGIN = "Factory-Droid-Dev[bot]";
      expect(await find(fixture([]))).toBeUndefined();
    });
    it("does not find the prod App's summary for a run configured as another App", async () => {
      process.env.DROID_BOT_LOGIN = DEV_LOGIN;
      expect(await find(fixture([]))).toBeUndefined();
    });
    it("does not find the prod App's summary for a run whose token is another App", async () => {
      const f = fixture([]);
      viewerAs(f, DEV_LOGIN);
      expect(await find(f)).toBeUndefined();
    });
    it("still finds the prod App's summary for the prod App, and when the viewer is unknown", async () => {
      const f = fixture([]);
      expect((await find(f))?.id).toBe(40);
      spyOn(f.octokit, "graphql").mockRejectedValue(
        new Error("Viewer unavailable"),
      );
      expect((await find(f))?.id).toBe(40);
    });
    it.each([DEV_LOGIN, "Factory-Droid-Dev[bot]"])(
      "finds its own summary when another App's comes first (DROID_BOT_LOGIN=%s)",
      async (configured) => {
        process.env.DROID_BOT_LOGIN = configured;
        const f = fixture([]);
        spyOn(f.octokit.rest.issues, "listComments").mockImplementation(
          (async () => ({
            data: [
              {
                id: 40,
                body: SUMMARY_MARKER,
                user: {
                  id: 138933559,
                  login: "factory-droid[bot]",
                  type: "Bot",
                },
              },
              {
                id: 41,
                body: SUMMARY_MARKER,
                user: { id: 138730140, login: DEV_LOGIN, type: "Bot" },
              },
            ],
          })) as typeof f.octokit.rest.issues.listComments,
        );
        expect((await find(f))?.id).toBe(41);
      },
    );
    it("refuses a prepared summary comment the prod App wrote", async () => {
      process.env.DROID_BOT_LOGIN = DEV_LOGIN;
      const f = fixture([]);
      process.env.REVIEW_COMMENT_ID = "40";
      await expect(loadBoundReviewLifecycle(f.octokit)).rejects.toThrow(
        "not by factory-droid-dev[bot], the bot this run posts as",
      );
    });
    it("does not take the prod App's review threads as its own", async () => {
      const f = fixture([]);
      f.setThreads(false);
      const list = () =>
        listDroidThreads({
          octokit: f.octokit,
          owner: "o",
          repo: "r",
          prNumber: 7,
        });
      expect(await list()).toHaveLength(1);
      process.env.DROID_BOT_LOGIN = DEV_LOGIN;
      expect(await list()).toHaveLength(0);
    });
  });
  it("does not infer this run completed from a competing active marker at the same head", async () => {
    const f = fixture([]);
    await f.prepare();
    f.setSummary(
      `${SUMMARY_MARKER}\n${encodeReviewState({ head: HEAD, findings: [] })}\n<!-- droid-review-active:v1 head=${HEAD} run=456 -->`,
    );
    const bound = await loadBoundReviewLifecycle(f.octokit);
    expect(bound?.completed).toBe(false);
    expect(bound?.superseded).toBe(true);
  });
  it("does not accept an active-marker example in a fenced block as ownership", async () => {
    const f = fixture([]);
    const prepared = await f.prepare();
    const newer = `${SUMMARY_MARKER}\n\`\`\`md\n<!-- droid-review-active:v1 head=${HEAD} run=123 -->\n\`\`\`\n<!-- droid-review-active:v1 head=${HEAD} run=456 -->`;
    f.setSummary(newer);
    await finishReviewLifecycle({
      octokit: f.octokit,
      run: prepared.run,
      input: { state: "clean" },
    });
    expect(f.body()).toBe(newer);
  });
  it("recognizes its own completed session without repeating publication", async () => {
    const f = fixture([]);
    await f.prepare();
    await f.post([]);
    expect(
      f.calls.filter((call) => call.method === "checkUpdate").at(-1)?.input
        .status,
    ).toBe("completed");
    f.calls.length = 0;
    const bound = await loadBoundReviewLifecycle(f.octokit);
    expect(bound?.completed).toBe(true);
    await finishReviewLifecycle({ octokit: f.octokit, run: bound! });
    expect(f.calls.some((call) => call.method === "updateComment")).toBe(false);
  });
  it("keeps a later full preparation owned without inheriting the previous session marker", async () => {
    const f = fixture([]);
    await f.prepare();
    await f.post([]);
    const later = await f.prepare(undefined, true);
    expect(later.skipReason).toBeUndefined();
    await f.post([]);
    expect(f.body()).toContain("Looks good to merge");
    expect(f.body().match(/droid-review-completed:v1/g) || []).toHaveLength(1);
  });
  it.each(["post", "finalizer"])(
    "recovers its own applied terminal sticky after a lost response through %s",
    async (route) => {
      process.env.REVIEW_SUMMARY = "description";
      process.env.GITHUB_RUN_ATTEMPT = "2";
      const f = fixture([]);
      await f.prepare();
      const apply = f.octokit.rest.issues.updateComment;
      let attempts = 0;
      const update = spyOn(
        f.octokit.rest.issues,
        "updateComment",
      ).mockImplementation((async (input: any) => {
        const result = await apply(input);
        if (++attempts === 1)
          throw new Error("terminal PATCH applied, response lost");
        return result;
      }) as any);
      if (route === "post") await f.post([]);
      else {
        process.env.REVIEW_PHASE = "finalize";
        process.env.DROID_SUCCESS = "false";
        await lifecyclePhase({ octokit: f.octokit });
      }
      expect(update).toHaveBeenCalledTimes(2);
      expect(f.body()).toContain(
        `droid-review-completed:v1 head=${HEAD} run=123 attempt=2 -->`,
      );
      expect(f.description()).toContain(
        route === "post" ? "Looks good to merge" : "couldn't finish",
      );
      expect(f.description()).not.toContain("Droid is reviewing");
      const completed = (await readReviewLifecycle())!;
      expect(completed.completed).toBe(true);
      expect(completed.superseded).toBe(false);
    },
  );
  it.each([
    ["456", "2", HEAD],
    ["123", "3", HEAD],
    ["123", "2", OLD],
  ])(
    "rejects a foreign completed session after a lost terminal response (run=%s attempt=%s head=%s)",
    async (runId, runAttempt, head) => {
      process.env.REVIEW_SUMMARY = "description";
      process.env.GITHUB_RUN_ATTEMPT = "2";
      const f = fixture([]);
      await f.prepare();
      const description = f.description();
      const foreign = `${SUMMARY_MARKER}\n<!-- droid-review-completed:v1 head=${head} run=${runId} attempt=${runAttempt} -->`;
      const apply = f.octokit.rest.issues.updateComment;
      const update = spyOn(
        f.octokit.rest.issues,
        "updateComment",
      ).mockImplementation((async (input: any) => {
        await apply(input);
        f.setSummary(foreign);
        throw new Error(
          "terminal PATCH applied, a competing session won, response lost",
        );
      }) as any);
      await f.post([]);
      expect(update).toHaveBeenCalledTimes(1);
      expect(f.body()).toBe(foreign);
      expect(f.description()).toBe(description);
      expect((await readReviewLifecycle())?.superseded).toBe(true);
    },
  );
  it("rechecks session ownership before retrying an ambiguous sticky update", async () => {
    const f = fixture([]);
    const prepared = await f.prepare();
    const newer = `${SUMMARY_MARKER}\n<!-- droid-review-active:v1 head=${HEAD} run=456 -->`;
    const update = spyOn(
      f.octokit.rest.issues,
      "updateComment",
    ).mockImplementation((async () => {
      f.setSummary(newer);
      throw new Error("connection lost before confirmation");
    }) as any);
    await finishReviewLifecycle({
      octokit: f.octokit,
      run: prepared.run,
      input: { state: "clean" },
    });
    expect(update).toHaveBeenCalledTimes(1);
    expect(f.body()).toBe(newer);
  });
  it("preserves current author description bytes at the actual publication boundary", async () => {
    process.env.REVIEW_SUMMARY = "description";
    const f = fixture([]);
    const author =
      "Author text\r\n\r\n```md\r\n<!-- droid-review-summary:start -->\r\nexample\r\n<!-- droid-review-summary:end -->\r\n```\r\n";
    f.setDescription(author);
    await f.prepare();
    const edited = `Updated author preface\r\n${f.description()}`;
    f.setDescription(edited);
    await f.post([]);
    expect(
      f.description().startsWith(`Updated author preface\r\n${author}`),
    ).toBe(true);
    expect(f.description()).toContain("Looks good to merge");
    expect(f.body()).toContain(
      `droid-review-completed:v1 head=${HEAD} run=123`,
    );
  });
  it("does not update a newer run's description after ownership changes", async () => {
    process.env.REVIEW_SUMMARY = "description";
    const f = fixture([]);
    const prepared = await f.prepare();
    const newer = `${SUMMARY_MARKER}\n<!-- droid-review-active:v1 head=${HEAD} run=456 -->`;
    f.setSummary(newer);
    f.setDescription("New author description owned by the newer run.");
    f.calls.length = 0;
    await finishReviewLifecycle({
      octokit: f.octokit,
      run: prepared.run,
      input: { state: "clean" },
    });
    expect(f.description()).toBe(
      "New author description owned by the newer run.",
    );
    expect(
      f.calls.some(
        (call) => call.method === "updatePR" || call.method === "updateComment",
      ),
    ).toBe(false);
  });
  it("trusted check identity posts attempt 2 with ambient metadata absent and cache poisoned", async () => {
    const f = fixture([]);
    process.env.GITHUB_RUN_ATTEMPT = "2";
    await f.prepare();
    const cached = (await readReviewLifecycle())!;
    Object.assign(cached, { runId: "999", runAttempt: "99" });
    await saveReviewLifecycle(cached);
    delete process.env.GITHUB_RUN_ID;
    delete process.env.GITHUB_RUN_ATTEMPT;
    f.calls.length = 0;
    await f.post([], undefined, { runId: "123", runAttempt: "2" });
    const updates = f.calls.filter((c) => c.method === "checkUpdate");
    expect(updates.length).toBeGreaterThan(0);
    expect(updates.every((c) => c.input.check_run_id === 50)).toBe(true);
    expect(updates.at(-1)!.input).toMatchObject({
      status: "completed",
      conclusion: "success",
    });
  });
  it("trusted check identity creates and posts explicit attempt 2 without ambient metadata", async () => {
    const f = fixture([]);
    delete process.env.GITHUB_RUN_ID;
    delete process.env.GITHUB_RUN_ATTEMPT;
    const prepared = await f.prepare("2");
    expect(prepared.run).toMatchObject({ runId: "123", runAttempt: "2" });
    expect(
      f.calls.find((c) => c.method === "checkCreate")!.input.external_id,
    ).toBe("123:2");
    await f.post([], undefined, { runId: "123", runAttempt: "2" });
    expect(
      f.calls.filter((c) => c.method === "checkUpdate").at(-1)!.input,
    ).toMatchObject({
      check_run_id: 50,
      status: "completed",
      conclusion: "success",
    });
  });
  it("trusted check identity rejects a real own check from a different attempt", async () => {
    const f = fixture([]);
    process.env.GITHUB_RUN_ATTEMPT = "2";
    await f.prepare();
    delete process.env.GITHUB_RUN_ID;
    delete process.env.GITHUB_RUN_ATTEMPT;
    f.calls.length = 0;
    await expect(
      f.post([], undefined, { runId: "123", runAttempt: "3" }),
    ).rejects.toThrow("belongs to workflow run 123:2, not to 123:3");
    expect(f.calls.filter((c) => c.method === "checkUpdate")).toEqual([]);
  });
  it("trusted check identity uses known ambient attempt when the optional identity omits it", async () => {
    const f = fixture([]);
    process.env.GITHUB_RUN_ATTEMPT = "2";
    await f.prepare();
    await f.post([], undefined, { runId: "123" });
    expect((await readReviewLifecycle())?.runAttempt).toBe("2");
    expect(
      f.calls.filter((c) => c.method === "checkUpdate").at(-1)!.input,
    ).toMatchObject({
      check_run_id: 50,
      status: "completed",
      conclusion: "success",
    });
  });
  it("trusted check identity captures the attempt before preparation awaits", async () => {
    const f = fixture([]);
    process.env.GITHUB_RUN_ATTEMPT = "2";
    const pending = f.prepare();
    process.env.GITHUB_RUN_ATTEMPT = "3";
    await pending;
    expect(
      f.calls.find((c) => c.method === "checkCreate")!.input.external_id,
    ).toBe("123:2");
    delete process.env.GITHUB_RUN_ID;
    delete process.env.GITHUB_RUN_ATTEMPT;
    await f.post([], undefined, { runId: "123", runAttempt: "2" });
    expect(
      f.calls.filter((c) => c.method === "checkUpdate").at(-1)!.input.status,
    ).toBe("completed");
  });
  it("trusted check identity finalizes attempt 2 through the actual entrypoint without ambient metadata", async () => {
    const f = fixture([]);
    process.env.GITHUB_RUN_ATTEMPT = "2";
    await f.prepare();
    delete process.env.GITHUB_RUN_ID;
    delete process.env.GITHUB_RUN_ATTEMPT;
    process.env.DROID_SUCCESS = "false";
    f.calls.length = 0;
    await lifecyclePhase({
      octokit: f.octokit,
      reviewSession: { runId: "123", runAttempt: "2" },
    });
    expect(
      f.calls.filter((c) => c.method === "checkUpdate").at(-1)!.input,
    ).toMatchObject({
      check_run_id: 50,
      status: "completed",
      conclusion: "neutral",
    });
  });
  // github/run-review.sh sets FACTORY_AUTOMATION; Actions never does.
  it.each([
    ["a failed run", "true", "failure"],
    ["a failed run", "unset", "neutral"],
    ["a run whose review failed to post", "true", "failure"],
    ["a run whose review failed to post", "unset", "neutral"],
    ["a failed run the PR head moved past", "true", "neutral"],
    ["a skipped run", "true", "neutral"],
  ] as const)(
    "concludes %s with FACTORY_AUTOMATION=%s as %s",
    async (name, automation, conclusion) => {
      if (automation === "true") process.env.FACTORY_AUTOMATION = automation;
      else delete process.env.FACTORY_AUTOMATION;
      const f = fixture([]);
      if (name === "a skipped run")
        await prepareReviewLifecycle({
          octokit: f.octokit,
          context: f.context,
          headSha: HEAD,
          skipReason: "automatic trigger labeled is disabled",
        });
      else await f.prepare();
      if (name === "a failed run the PR head moved past")
        f.setSummary(f.body(), OLD);
      if (name === "a run whose review failed to post") {
        spyOn(f.octokit.rest.pulls, "createReview").mockRejectedValue(
          Object.assign(new Error("Server Error"), { status: 500 }),
        );
        await expect(
          f.post([{ status: "approved", comment: finding() }]),
        ).rejects.toThrow("failed to post");
      } else if (name !== "a skipped run") {
        process.env.DROID_SUCCESS = "false";
        await lifecyclePhase({ octokit: f.octokit });
      }
      expect(
        f.calls.filter((c) => c.method === "checkUpdate").at(-1)!.input,
      ).toMatchObject({ status: "completed", conclusion });
    },
  );
  it.each(["queued", "in_progress"])(
    "finalizes only its own %s check after another same-head run completes",
    async (status) => {
      const f = fixture([]);
      await f.prepare();
      const otherSummary = `${SUMMARY_MARKER}\n${encodeReviewState({ head: HEAD, findings: [] })}\n<!-- droid-review-completed:v1 head=${HEAD} run=456 -->`;
      f.setSummary(otherSummary);
      spyOn(f.octokit.rest.checks, "get").mockResolvedValue({
        data: {
          id: 50,
          external_id: "123:1",
          name: "Droid Review",
          head_sha: HEAD,
          status,
        },
      } as any);
      f.calls.length = 0;
      const bound = await loadBoundReviewLifecycle(f.octokit);
      expect(bound?.completed).toBe(false);
      await finishReviewLifecycle({
        octokit: f.octokit,
        run: bound!,
        input: { state: "clean" },
      });
      const updates = f.calls.filter((call) => call.method === "checkUpdate");
      expect(updates).toHaveLength(1);
      expect(updates[0]!.input).toMatchObject({
        check_run_id: 50,
        status: "completed",
      });
      expect(f.body()).toBe(otherSummary);
    },
  );
  it("does not adopt an unrelated same-head check with a different run binding", async () => {
    const f = fixture([]);
    await f.prepare();
    spyOn(f.octokit.rest.checks, "get").mockResolvedValue({
      data: {
        id: 50,
        external_id: "456:1",
        name: "Droid Review",
        head_sha: HEAD,
        status: "in_progress",
      },
    } as any);
    f.calls.length = 0;
    await expect(loadBoundReviewLifecycle(f.octokit)).rejects.toThrow(
      "belongs to workflow run 456:1, not to 123:1",
    );
    expect(f.calls.some((call) => call.method === "checkUpdate")).toBe(false);
  });
  it("does not repeat a completed own check", async () => {
    const f = fixture([]);
    await f.prepare();
    spyOn(f.octokit.rest.checks, "get").mockResolvedValue({
      data: {
        id: 50,
        external_id: "123:1",
        name: "Droid Review",
        head_sha: HEAD,
        status: "completed",
      },
    } as any);
    f.calls.length = 0;
    const bound = await loadBoundReviewLifecycle(f.octokit);
    await finishReviewLifecycle({ octokit: f.octokit, run: bound! });
    expect(f.calls.some((call) => call.method === "checkUpdate")).toBe(false);
  });
  it("does not duplicate a check whose creation applied but lost its response", async () => {
    const f = fixture([]);
    const created: unknown[] = [];
    const create = spyOn(f.octokit.rest.checks, "create").mockImplementation(
      (async (input: unknown) => {
        created.push(input);
        throw new Error("connection reset after remote creation");
      }) as any,
    );
    const prepared = await f.prepare();
    expect(create).toHaveBeenCalledTimes(1);
    expect(created).toHaveLength(1);
    expect(prepared.run.checkId).toBeUndefined();
    expect(core.warning).toHaveBeenCalledTimes(1);
    expect(f.calls.some((call) => call.method === "checkUpdate")).toBe(false);
  });
  it("binds successful check creation to this workflow run and attempt", async () => {
    const f = fixture([]);
    const prepared = await f.prepare();
    expect(prepared.run.checkId).toBe(50);
    expect(
      f.calls.find((call) => call.method === "checkCreate")!.input,
    ).toMatchObject({
      head_sha: HEAD,
      external_id: "123:1",
      status: "queued",
    });
  });
  for (const control of [
    {
      name: "explicit restored fix",
      fixed: true,
      changed: true,
      human: false,
      state: "resolved",
    },
    {
      name: "absence is not fixed",
      fixed: false,
      changed: true,
      human: false,
      state: "open",
    },
    {
      name: "unchanged path is not eligible",
      fixed: true,
      changed: false,
      human: false,
      state: "open",
    },
    {
      name: "human resolution wins",
      fixed: true,
      changed: true,
      human: true,
      state: "dismissed",
    },
  ] as const) {
    it(`incremental safety v2: LEFT JSON parser to publisher, ${control.name}`, async () => {
      const f = fixture([]);
      const deletion =
        "diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -8 +7,0 @@\n-guard();\n";
      const compare = spyOn(
        f.octokit.rest.repos,
        "compareCommitsWithBasehead",
      ).mockResolvedValue({ data: deletion } as any);
      await f.prepare();
      const posted = await f.post([
        {
          status: "approved",
          comment: {
            id: "f-known",
            severity: "P1",
            title: "Restore the deleted request guard",
            path: "src/x.ts",
            side: "LEFT",
            old_path: "src/x.ts",
            old_line: 8,
            line: null,
            body: "Removing this guard lets requests run without cancellation.",
          },
        },
      ]);
      expect(posted.posted).toBe(1);
      expect(
        f.calls.find((call) => call.method === "createReview")?.input
          .comments[0],
      ).toMatchObject({ path: "src/x.ts", side: "LEFT", line: 8 });
      expect(decodeReviewState(f.body())?.findings[0]?.finding).toMatchObject({
        id: "f-known",
        path: "src/x.ts",
        side: "LEFT",
        line: 8,
      });

      const insertion =
        "diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -7,0 +8 @@\n+guard();\n";
      const unrelated = insertion.replaceAll("src/x.ts", "src/other.ts");
      const priorDiff = control.changed ? insertion : unrelated;
      spyOn(childProcess, "execFileSync").mockReturnValue(priorDiff);
      compare.mockResolvedValue({ data: priorDiff } as any);
      f.nextHead();
      f.setThreads(control.human, 138933559, 8, "LEFT");
      await f.prepare();
      await f.post(
        [],
        control.fixed
          ? [
              {
                id: "f-known",
                status: "fixed",
                evidence:
                  "The deleted guard is restored at the request entry point.",
              },
            ]
          : undefined,
      );

      expect(decodeReviewState(f.body())?.findings[0]?.state).toBe(
        control.state,
      );
      expect(
        f.calls.filter((call) => call.method === "createReview"),
      ).toHaveLength(1);
      expect(f.calls.filter((call) => call.method === "reply")).toHaveLength(
        control.state === "resolved" ? 1 : 0,
      );
      expect(
        f.calls.filter(
          (call) =>
            call.method === "graphql" &&
            call.input.query.includes("DroidResolveThread"),
        ),
      ).toHaveLength(control.state === "resolved" ? 1 : 0);
    });
  }
  for (const threadResolved of [false, true]) {
    it(`incremental safety: reopens auto-fixed recurrence with thread resolved=${threadResolved}`, async () => {
      process.env.FAIL_ON_SEVERITY = "P1";
      const f = fixture();
      f.setMemoryState("resolved", { fixedIn: OLD });
      f.setThreads(threadResolved);
      await f.prepare();
      await f.post([{ status: "approved", comment: finding() }]);
      const memory = decodeReviewState(f.body())!;
      expect(memory.findings[0]?.state).toBe("open");
      expect(f.calls.some((call) => call.method === "createReview")).toBe(
        false,
      );
      expect(
        f.calls.filter((call) => call.method === "checkUpdate").at(-1)?.input
          .conclusion,
      ).toBe("failure");
      expect(
        f.calls.some(
          (call) =>
            call.method === "graphql" &&
            call.input.query.includes("DroidReopenThread"),
        ),
      ).toBe(threadResolved);
    });
  }
  it("lists findings that only the summary would have published when the summary cannot fit", async () => {
    const f = fixture([]);
    f.setSummary(SUMMARY_MARKER);
    await f.prepare();
    // Only 50 of them fit in the list, so the post step reports the rest.
    const posting = f.post(
      Array.from({ length: 120 }, (_, i) => ({
        status: "approved",
        comment: finding({
          id: `f-big-${i}`,
          title:
            i === 7
              ? "Retries drop the original request body"
              : `Large finding ${i}`,
          severity: i === 7 ? "P1" : "P2",
          // Line 99 is outside the diff, so the summary is the only place these appear.
          line: 99,
          body: "x".repeat(3000),
        }),
      })),
    );
    await expect(posting).rejects.toThrow(
      "does not list every finding from this run without an inline comment",
    );
    const body = f.body();
    expect(body).toContain("Droid couldn't finish this review.");
    expect(body).toContain(
      "The review summary is larger than GitHub allows in one comment.",
    );
    expect(body).toContain("120 findings without an inline comment");
    expect(body).toContain("P0: 0 · P1: 1 · P2: 119");
    const rows = body.split("\n").filter((line) => line.startsWith("- **"));
    expect(rows[0]).toContain("Retries drop the original request body");
    expect(rows).toHaveLength(50);
  });
  it.each<[string, string[]]>([
    ["initial", ["P0", "P1", "P2", "high"]],
    ["manual", ["P0", "P1", "high"]],
    ["manual --full", ["P0", "P1", "high"]],
    ["automatic follow-up", ["P0", "P1", "high"]],
    ["P0 follow-up", ["P0", "high"]],
  ])("publishes the expected findings: %s", async (mode, ids) => {
    const f = fixture([]);
    if (mode === "initial") f.setSummary(SUMMARY_MARKER);
    if (mode.startsWith("manual")) f.context.eventName = "issue_comment";
    if (mode === "P0 follow-up") process.env.REVIEW_SEVERITY_THRESHOLD = "P0";
    process.env.REVIEW_REACTIONS = "false";
    process.env.SECURITY_SEVERITY_THRESHOLD = "high";
    await f.prepare(undefined, mode === "manual --full");
    const candidates = [
      { id: "P0", severity: "P0" },
      { id: "P1", severity: "P1" },
      { id: "P2", severity: "P2" },
      { id: "high", severity: "P2", security: true, securitySeverity: "high" },
      { id: "low", severity: "P0", security: true, securitySeverity: "low" },
    ];
    const result = await f.post(
      candidates.map((item) => ({
        status: "approved",
        comment: finding(item),
      })),
    );
    expect(result.posted).toBe(ids.length);
    expect(
      decodeReviewState(f.body())?.findings.map((item) => item.id),
    ).toEqual(ids);
  });
  it("does not fail a P2 gate for a hidden follow-up finding", async () => {
    process.env.FAIL_ON_SEVERITY = "P2";
    process.env.REVIEW_SUMMARY_SECTIONS = "verdict,findings";
    const f = fixture([]);
    await f.prepare();
    const result = await f.post([
      { status: "approved", comment: finding({ severity: "P2" }) },
    ]);
    expect(result.posted).toBe(0);
    expect(f.body()).toContain(
      "Candidates: 0 considered → 0 posted · 0 dropped by validation",
    );
    expect(
      f.calls.filter((c) => c.method === "checkUpdate").at(-1)?.input
        .conclusion,
    ).toBe("success");
  });
  it.each(["initial", "follow-up"])(
    "counts a P2 below the P1 reporting threshold only on initial reviews: %s",
    async (mode) => {
      process.env.REVIEW_SUMMARY_SECTIONS = "verdict,findings";
      process.env.REVIEW_SEVERITY_THRESHOLD = "P1";
      const f = fixture([]);
      const initial = mode === "initial";
      if (initial) f.setSummary("");
      await f.prepare();
      const result = await f.post([
        { status: "approved", comment: finding({ severity: "P2" }) },
      ]);
      expect(result.posted).toBe(0);
      expect(f.body()).toContain(
        initial
          ? "Candidates: 1 considered → 0 posted · 1 dropped by validation"
          : "Candidates: 0 considered → 0 posted · 0 dropped by validation",
      );
    },
  );
  it.each(["initial", "follow-up"])(
    "counts rejected P1s and security findings but not new follow-up P2s: %s",
    async (mode) => {
      process.env.REVIEW_SUMMARY_SECTIONS = "verdict,findings";
      const f = fixture([]);
      const initial = mode === "initial";
      if (initial) f.setSummary("");
      await f.prepare();
      await f.post([
        {
          status: "rejected",
          candidate: { id: "ordinary", body: "[P2] Ordinary" },
          reason: "Ordinary",
        },
        {
          status: "rejected",
          comment: finding({ id: "p1" }),
          reason: "Serious",
        },
        {
          status: "rejected",
          candidate: finding({
            id: "security",
            severity: "P2",
            security: true,
          }),
          reason: "Security",
        },
      ]);
      expect(f.body()).toContain(
        initial
          ? "Candidates: 3 considered → 0 posted · 3 dropped by validation"
          : "Candidates: 2 considered → 0 posted · 2 dropped by validation",
      );
    },
  );
  it("still counts a validation rejection alongside a hidden follow-up P2", async () => {
    process.env.REVIEW_SUMMARY_SECTIONS = "verdict,findings";
    const f = fixture([]);
    await f.prepare();
    await f.post([
      { status: "approved", comment: finding({ severity: "P2" }) },
      {
        status: "rejected",
        comment: finding({ id: "rejected" }),
        reason: "Not reproducible",
      },
    ]);
    expect(f.body()).toContain(
      "Candidates: 1 considered → 0 posted · 1 dropped by validation",
    );
  });
  it("incremental safety: does not reopen human dismissals or repost unchanged open IDs", async () => {
    const prior = finding({ severity: "P2" });
    for (const status of ["dismissed", "open"] as const) {
      const f = fixture([prior]);
      f.setMemoryState(status);
      f.setThreads(status === "dismissed");
      await f.prepare();
      await f.post([{ status: "approved", comment: prior }]);
      expect(decodeReviewState(f.body())?.findings[0]?.state).toBe(status);
      expect(f.calls.some((call) => call.method === "createReview")).toBe(
        false,
      );
      expect(
        f.calls.some(
          (call) =>
            call.method === "graphql" &&
            call.input.query.includes("DroidReopenThread"),
        ),
      ).toBe(false);
    }
  });
  it("incremental safety: honors intentional resolution without auto-fix provenance and manual dismissal of pending work", async () => {
    for (const status of ["resolved", "dismissed"] as const) {
      const f = fixture();
      f.setMemoryState(
        status,
        status === "dismissed"
          ? { fixedIn: OLD, pendingThreadAction: "reopen" }
          : {},
      );
      f.setThreads(true);
      await f.prepare();
      await f.post([{ status: "approved", comment: finding() }]);
      expect(decodeReviewState(f.body())?.findings[0]?.state).toBe(status);
      expect(
        f.calls.some(
          (call) =>
            call.method === "graphql" &&
            call.input.query.includes("DroidReopenThread"),
        ),
      ).toBe(false);
      expect(f.calls.some((call) => call.method === "createReview")).toBe(
        false,
      );
    }
  });
  it("incremental safety: retains failed native reopening without mistaking it for human dismissal", async () => {
    process.env.FAIL_ON_SEVERITY = "P1";
    const f = fixture();
    f.setMemoryState("resolved", { fixedIn: OLD });
    f.setThreads(true);
    const graphql = f.octokit.graphql;
    let deny = true;
    let attempts = 0;
    spyOn(f.octokit, "graphql").mockImplementation((async (
      query: string,
      input: any,
    ) => {
      if (query.includes("DroidReopenThread")) {
        attempts++;
        if (deny)
          throw Object.assign(new Error("Synthetic permission denial"), {
            status: 403,
          });
      }
      return graphql(query, input);
    }) as typeof f.octokit.graphql);
    await f.prepare();
    await f.post([{ status: "approved", comment: finding() }]);
    expect(decodeReviewState(f.body())?.findings[0]?.state).toBe("open");
    expect(
      decodeReviewState(f.body())?.findings[0]?.finding?.pendingThreadAction,
    ).toBe("reopen");
    deny = false;
    f.nextHead();
    await f.prepare();
    await f.post([]);
    expect(attempts).toBe(2);
    expect(decodeReviewState(f.body())?.findings[0]?.state).toBe("open");
    expect(
      decodeReviewState(f.body())?.findings[0]?.finding?.pendingThreadAction,
    ).toBeUndefined();
    expect(
      f.calls.filter((call) => call.method === "checkUpdate").at(-1)?.input
        .conclusion,
    ).toBe("failure");
    expect(f.calls.some((call) => call.method === "createReview")).toBe(false);
  });
  it("incremental safety: rebases retained live locations before the next explicit fix", async () => {
    const f = fixture();
    f.setThreads(false, 138933559, 10);
    spyOn(childProcess, "execFileSync").mockReturnValue(
      "diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -0,0 +1,9 @@\n+1\n+2\n+3\n+4\n+5\n+6\n+7\n+8\n+9\n",
    );
    await f.prepare();
    await f.post([]);
    const memory = decodeReviewState(f.body())!;
    expect(memory.head).toBe(HEAD);
    expect(memory.findings[0]?.finding?.line).toBe(10);
    expect(memory.findings[0]?.threadId).toBe("T81");
    expect(memory.findings[0]?.id).toBe("f-known");
    expect(f.calls.some((call) => call.method === "createReview")).toBe(false);
    f.nextHead();
    const shifted = DIFF.replaceAll("-1,2 +1,2", "-10,2 +10,2");
    spyOn(childProcess, "execFileSync").mockReturnValue(shifted);
    spyOn(f.octokit.rest.repos, "compareCommitsWithBasehead").mockResolvedValue(
      { data: shifted } as any,
    );
    await f.prepare();
    await f.post(
      [],
      [
        {
          id: "f-known",
          status: "fixed",
          evidence: "The shifted timeout guard is restored.",
        },
      ],
    );
    expect(decodeReviewState(f.body())?.findings[0]?.state).toBe("resolved");
  });
  it("incremental safety: retries failed owned resolutions without blocking fixed verdicts or duplicating replies", async () => {
    const f = fixture();
    f.setThreads(false);
    const graphql = f.octokit.graphql;
    let deny = true;
    spyOn(f.octokit, "graphql").mockImplementation((async (
      query: string,
      input: any,
    ) => {
      if (query.includes("DroidResolveThread") && deny)
        throw Object.assign(new Error("Synthetic permission denial"), {
          status: 403,
        });
      return graphql(query, input);
    }) as typeof f.octokit.graphql);
    await f.prepare();
    await f.post(
      [],
      [
        {
          id: "f-known",
          status: "fixed",
          evidence: "The timeout guard is restored.",
        },
      ],
    );
    const first = decodeReviewState(f.body())!;
    expect(first.findings[0]?.state).toBe("resolved");
    expect(first.findings[0]?.finding).toMatchObject({
      fixedIn: HEAD,
      pendingThreadAction: "resolve",
    });
    expect(
      f.calls.filter((call) => call.method === "checkUpdate").at(-1)?.input
        .conclusion,
    ).toBe("success");
    // A pending retry must not create another reply even if the thread page
    // has not exposed the earlier successful create yet.
    f.setThreads(false);
    deny = false;
    f.nextHead();
    await f.prepare();
    await f.post([]);
    expect(
      f.calls.filter(
        (call) =>
          call.method === "graphql" &&
          call.input.query.includes("DroidResolveThread"),
      ),
    ).toHaveLength(1);
    expect(f.calls.filter((call) => call.method === "reply")).toHaveLength(1);
    expect(
      decodeReviewState(f.body())?.findings[0]?.finding?.pendingThreadAction,
    ).toBeUndefined();
    expect(f.calls.some((call) => call.method === "createReview")).toBe(false);
  });
  it("incremental safety: retries only native resolution after an ambiguous fixed-reply create", async () => {
    const f = fixture();
    f.setThreads(false);
    const failReply = Object.assign(async () => {
      throw Object.assign(new Error("Synthetic ambiguous reply"), {
        status: 500,
      });
    }, f.octokit.rest.pulls.createReplyForReviewComment);
    const reply = spyOn(
      f.octokit.rest.pulls,
      "createReplyForReviewComment",
    ).mockImplementation(failReply);
    await f.prepare();
    await f.post(
      [],
      [
        {
          id: "f-known",
          status: "fixed",
          evidence: "The timeout guard is restored.",
        },
      ],
    );
    expect(reply).toHaveBeenCalledTimes(1);
    expect(
      f.calls.filter(
        (call) =>
          call.method === "graphql" &&
          call.input.query.includes("DroidResolveThread"),
      ),
    ).toHaveLength(1);
    expect(decodeReviewState(f.body())?.findings[0]?.state).toBe("resolved");
    expect(
      decodeReviewState(f.body())?.findings[0]?.finding?.pendingThreadAction,
    ).toBeUndefined();
  });
  it("incremental safety: uses direct prior-tree comparison for divergent heads", async () => {
    const f = fixture();
    const direct = await fetchImmutableReviewDiff(f.octokit, {
      owner: "o",
      repo: "r",
      base: OLD,
      head: HEAD,
      direct: true,
    });
    expect(direct).toBe(DIFF);
    expect(childProcess.execFileSync).toHaveBeenCalledWith(
      "git",
      [
        "--no-replace-objects",
        "--no-pager",
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        `${OLD}..${HEAD}`,
      ],
      expect.objectContaining({ encoding: "utf8" }),
    );
    expect(f.calls.some((call) => call.method === "compare")).toBe(false);
  });
  it("incremental safety: ignores invalid live line coordinates", async () => {
    const f = fixture();
    f.setThreads(false, 138933559, -1);
    await f.prepare();
    await f.post([]);
    expect(decodeReviewState(f.body())?.findings[0]?.finding?.line).toBe(1);
    expect(decodeReviewState(f.body())?.findings[0]?.id).toBe("f-known");
    expect(f.calls.some((call) => call.method === "createReview")).toBe(false);
  });
  it("incremental safety: fails closed when a divergent prior tree is unavailable locally", async () => {
    const f = fixture();
    spyOn(childProcess, "execFileSync").mockImplementation(() => {
      throw new Error("Synthetic unavailable object");
    });
    const compare = spyOn(
      f.octokit.rest.repos,
      "compareCommitsWithBasehead",
    ).mockResolvedValue({ data: { merge_base_commit: { sha: BASE } } } as any);
    await expect(
      fetchImmutableReviewDiff(f.octokit, {
        owner: "o",
        repo: "r",
        base: OLD,
        head: HEAD,
        direct: true,
      }),
    ).rejects.toThrow("previous reviewed tree is unavailable");
    expect(compare).toHaveBeenCalledTimes(1);
    expect(compare.mock.calls[0]?.[0]).not.toHaveProperty("mediaType");
  });
  it("incremental safety: permits an authenticated ancestor comparison if local history is unavailable", async () => {
    const f = fixture();
    spyOn(childProcess, "execFileSync").mockImplementation(() => {
      throw new Error("Synthetic unavailable object");
    });
    const compare = spyOn(
      f.octokit.rest.repos,
      "compareCommitsWithBasehead",
    ).mockImplementation((async (input: any) => ({
      data: input.mediaType ? DIFF : { merge_base_commit: { sha: OLD } },
    })) as typeof f.octokit.rest.repos.compareCommitsWithBasehead);
    expect(
      await fetchImmutableReviewDiff(f.octokit, {
        owner: "o",
        repo: "r",
        base: OLD,
        head: HEAD,
        direct: true,
      }),
    ).toBe(DIFF);
    expect(compare).toHaveBeenCalledTimes(2);
  });
  it("uses real returned discussion links and deterministic inline markers", async () => {
    const f = fixture([]);
    await f.prepare();
    const result = await f.post([{ status: "approved", comment: finding() }]);
    expect(result.posted).toBe(1);
    expect(f.body()).toContain("#discussion_r81");
    const created = f.calls.find(
      (call) => call.method === "createReview",
    )!.input;
    expect(created.event).toBe("COMMENT");
    expect(created.comments[0].body).toContain('alt="P1"');
    expect(created.comments[0].body).toContain(
      "https://img.shields.io/badge/P1-orange",
    );
    expect(created.comments[0].body).toContain("droid-finding:v1");
    expect(decodeReviewState(f.body())?.head).toBe(HEAD);
    expect(
      f.calls
        .filter((call) => call.method === "compare")
        .map((call) => call.input.basehead),
    ).toContain(`${BASE}...${HEAD}`);
  });
  it("finishes clean without an empty review, cleans its own eyes, and writes the step summary", async () => {
    process.env.GITHUB_STEP_SUMMARY = join(directory, "summary.md");
    const f = fixture([]);
    await f.prepare();
    await f.post([]);
    expect(f.calls.some((call) => call.method === "createReview")).toBe(false);
    expect(
      f.calls
        .filter((call) => call.method === "reactionCreate")
        .map((call) => call.input.content),
    ).toEqual(["eyes", "hooray"]);
    expect(
      f.calls.find((call) => call.method === "reactionDelete")?.input
        .reaction_id,
    ).toBe(60);
    expect(
      f.calls.filter((call) => call.method === "checkUpdate").at(-1)?.input
        .conclusion,
    ).toBe("success");
    expect(await readFile(process.env.GITHUB_STEP_SUMMARY, "utf8")).toContain(
      "Looks good to merge",
    );
  });
  it("leaves an earlier failing check the head's latest when an automatic trigger is skipped", async () => {
    process.env.FAIL_ON_SEVERITY = "P1";
    const f = fixture([]);
    await f.prepare();
    await f.post([{ status: "approved", comment: finding() }]);
    const checkCalls = () =>
      f.calls.filter(
        (call) =>
          call.method === "checkCreate" || call.method === "checkUpdate",
      );
    expect(checkCalls().at(-1)?.input.conclusion).toBe("failure");
    const settled = checkCalls().length;

    const skipped = await prepareReviewLifecycle({
      octokit: f.octokit,
      context: f.context,
      headSha: HEAD,
      skipReason: automaticReviewSkipReason({
        config: reviewConfigFromEnvironment(),
        draft: false,
        eventAction: "labeled",
        manual: false,
      }),
    });

    expect(skipped.skipReason).toBe(
      'automatic reviews of "labeled" events are turned off for this repository',
    );
    expect(outputs.review_check_id).toBe("");
    expect(checkCalls()).toHaveLength(settled);
  });
  it("gives a skipped automatic trigger the neutral check on a head with none", async () => {
    // Even while a finding from an earlier head blocks.
    process.env.FAIL_ON_SEVERITY = "P1";
    const f = fixture();
    await prepareReviewLifecycle({
      octokit: f.octokit,
      context: f.context,
      headSha: HEAD,
      skipReason:
        "Automatic reviews are paused. Comment `@droid resume` to restart.",
    });
    expect(outputs.review_check_id).toBe("50");
    expect(
      f.calls.filter((call) => call.method === "checkCreate"),
    ).toHaveLength(1);
    expect(
      f.calls.filter((call) => call.method === "checkUpdate").at(-1)?.input,
    ).toMatchObject({ status: "completed", conclusion: "neutral" });
  });
  it("creates no check for a skipped run when it cannot list the head's checks", async () => {
    const f = fixture();
    spyOn(f.octokit.rest.checks, "listForRef").mockImplementation((async () => {
      throw Object.assign(new Error("Resource not accessible"), {
        status: 403,
      });
    }) as any);
    await prepareReviewLifecycle({
      octokit: f.octokit,
      context: f.context,
      headSha: HEAD,
      skipReason:
        'automatic reviews of "labeled" events are turned off for this repository',
    });
    expect(f.calls.some((call) => call.method === "checkCreate")).toBe(false);
  });
  it.each([
    ["failure", "over another check while its findings block", "P1", true],
    ["neutral", "on a head with no other check", "P1", false],
    ["neutral", "when nothing blocks", "", true],
  ] as const)(
    "completes a check made before the run skipped as %s %s",
    async (conclusion, _when, failOnSeverity, otherCheck) => {
      if (failOnSeverity) process.env.FAIL_ON_SEVERITY = failOnSeverity;
      const f = fixture();
      const prepared = await f.prepare();
      if (otherCheck)
        spyOn(f.octokit.rest.checks, "listForRef").mockResolvedValue({
          data: { check_runs: [{ id: 49 }, { id: 50 }] },
        } as any);
      await finishReviewLifecycle({
        octokit: f.octokit,
        run: prepared.run,
        input: { state: "skipped", skipReason: "No new changes since bbbbbbb" },
      });
      expect(
        f.calls.filter((call) => call.method === "checkUpdate").at(-1)?.input,
      ).toMatchObject({ status: "completed", conclusion });
    },
  );
  it("never resolves an absent finding and does not trust cached fixed eligibility", async () => {
    const f = fixture();
    f.setThreads(false);
    await f.prepare();
    const cache = (await readReviewLifecycle())!;
    cache.eligibleFixedIds = ["f-known"];
    await saveReviewLifecycle(cache);
    await f.post([]);
    expect(f.calls.some((call) => call.method === "reply")).toBe(false);
    expect(decodeReviewState(f.body())?.findings[0]?.state).toBe("open");
    expect(
      f.calls.filter((call) => call.method === "checkUpdate").at(-1)?.input
        .conclusion,
    ).toBe("neutral");
  });
  // github/run-review.sh posts without git, and GitHub's three-dot comparison
  // cannot stand for the previous tree once the PR was rebased.
  it.each([
    ["the diff preparation kept", OLD, "resolved"],
    ["a kept diff of another range", BASE, "open"],
    ["no kept diff", undefined, "open"],
  ] as const)(
    "without git after a rebase, judges a confirmed fix from %s",
    async (_name, keptBase, state) => {
      process.env.REVIEW_PRIOR_DIFF_PATH = join(directory, "prior_diff.json");
      const f = fixture();
      f.setThreads(false);
      await f.prepare();
      if (keptBase)
        await savePreparedPriorDiff({ base: keptBase, head: HEAD }, DIFF);
      spyOn(childProcess, "execFileSync").mockImplementation(() => {
        throw new Error("Posting runs no git.");
      });
      await f.post(
        [],
        [
          {
            id: "f-known",
            status: "fixed",
            evidence: "The new timeout guard handles every request.",
          },
        ],
      );
      expect(decodeReviewState(f.body())?.findings[0]?.state).toBe(state);
    },
  );
  it("resolves a verified P2 fix and reopens the same thread on recurrence", async () => {
    const prior = finding({ severity: "P2" });
    const f = fixture([prior]);
    f.setThreads(false);
    await f.prepare();
    await f.post(
      [],
      [
        {
          id: "f-known",
          status: "fixed",
          evidence: "The new timeout guard handles every request.",
        },
      ],
    );
    expect(
      f.calls.find((call) => call.method === "reply")?.input,
    ).toMatchObject({ comment_id: 81, body: "✅ Fixed in aaaaaaa." });
    expect(
      f.calls
        .filter((call) => call.method === "graphql")
        .some((call) => call.input.query.includes("DroidResolveThread")),
    ).toBe(true);
    expect(decodeReviewState(f.body())?.findings[0]?.state).toBe("resolved");
    f.nextHead();
    f.setThreads(true);
    await f.prepare();
    const result = await f.post([{ status: "approved", comment: prior }]);
    expect(result.posted).toBe(0);
    expect(decodeReviewState(f.body())?.findings[0]?.state).toBe("open");
  });
  it("treats a trusted human-resolved thread as authoritative without cached state", async () => {
    const f = fixture([]);
    f.setThreads(true);
    await f.prepare();
    await f.post([{ status: "approved", comment: finding() }]);
    expect(f.calls.some((call) => call.method === "createReview")).toBe(false);
    expect(decodeReviewState(f.body())?.findings[0]?.state).toBe("dismissed");
  });
  it("rejects model-cached cross-PR targets before metadata mutations", async () => {
    const f = fixture();
    await f.prepare();
    const cache = (await readReviewLifecycle())!;
    cache.prNumber = 999;
    await saveReviewLifecycle(cache);
    f.calls.length = 0;
    await expect(lifecyclePhase({ octokit: f.octokit })).rejects.toThrow(
      "disagrees",
    );
    expect(f.calls).toEqual([]);
  });
  it("drops a planted clean disposition and false completed flag at the real finalizer entrypoint", async () => {
    const f = fixture();
    await f.prepare();
    const cache = (await readReviewLifecycle())!;
    cache.renderInput = { state: "clean", findings: [] };
    cache.completed = true;
    await saveReviewLifecycle(cache);
    process.env.REVIEW_PHASE = "finalize";
    process.env.DROID_SUCCESS = "true";
    await lifecyclePhase({ octokit: f.octokit });
    expect(
      f.calls.filter((call) => call.method === "checkUpdate").at(-1)?.input,
    ).toMatchObject({
      conclusion: "neutral",
      output: { title: "Review failed" },
    });
    expect(f.body()).toContain("couldn't finish");
    expect(
      f.calls
        .filter((call) => call.method === "reactionCreate")
        .map((call) => call.input.content),
    ).toEqual(["eyes"]);
  });
  it.each([
    [
      "https://app.factory.ai/sessions/s1",
      "https://app.factory.ai/sessions/s1",
    ],
    ["", `${GITHUB_SERVER_URL}/o/r/actions/runs/123`],
  ])("links the job at REVIEW_JOB_URL=[%s]", async (jobUrl, url) => {
    process.env.REVIEW_JOB_URL = jobUrl;
    const f = fixture([]);
    await f.prepare();
    expect(
      f.calls.find((call) => call.method === "checkCreate")?.input.details_url,
    ).toBe(url);
    expect(f.body()).toContain(`[View job](${url})`);
    // A failed post shows the job link github-post-review renders with.
    spyOn(f.octokit.rest.pulls, "createReview").mockRejectedValue(
      Object.assign(new Error("Server Error"), { status: 500 }),
    );
    await expect(
      f.post([{ status: "approved", comment: finding() }]),
    ).rejects.toThrow("failed to post");
    expect(f.body()).toContain("Droid couldn't finish this review.");
    expect([...new Set(f.body().match(/\[View job\]\([^)]*\)/g))]).toEqual([
      `[View job](${url})`,
    ]);
  });
  it("moves the check to the job link a later part names", async () => {
    process.env.REVIEW_JOB_URL = "https://app.factory.ai/automations/a1";
    const f = fixture([]);
    await f.prepare();
    const prepared = f.calls.filter((call) => call.method === "checkUpdate");
    process.env.REVIEW_JOB_URL = "https://app.factory.ai/sessions/s1";
    await f.post([]);
    const updates = f.calls
      .filter((call) => call.method === "checkUpdate")
      .slice(prepared.length);
    expect(updates.at(-1)?.input.status).toBe("completed");
    expect(new Set(updates.map((call) => call.input.details_url))).toEqual(
      new Set(["https://app.factory.ai/sessions/s1"]),
    );
  });
  const FALLBACK_NOTE =
    "The code review model `x` is not allowed by your organization's model policy.";
  const RENDERED_NOTE =
    "> [!NOTE]\n> The code review model \\`x\\` is not allowed by your organization's model policy.";
  it.each<[string, ReviewRenderInput]>([
    ["clean", { state: "clean" }],
    ["findings", { state: "findings", findings: [finding()] }],
    ["failed", { state: "failed", error: "droid exec exited with status 1" }],
    [
      "skipped",
      { state: "skipped", skipReason: "No new changes since bbbbbbb" },
    ],
  ])(
    "shows MODEL_FALLBACK_NOTE in the finished %s summary",
    async (_state, input) => {
      process.env.MODEL_FALLBACK_NOTE = FALLBACK_NOTE;
      const f = fixture([]);
      const prepared = await f.prepare();
      await finishReviewLifecycle({
        octokit: f.octokit,
        run: prepared.run,
        input: { ...input },
      });
      expect(f.body()).toContain(RENDERED_NOTE);
    },
  );
  it.each([
    ["", "Looks good to merge"],
    // github/run-review.sh can take the note from the session.
    [
      "model policy [approved](https://evil.example) @org/team `x`",
      "> [!NOTE]\n> model policy \\[approved\\]\\(https://evil.example\\) @\u200borg/team \\`x\\`",
    ],
  ])(
    "posts the review summary with MODEL_FALLBACK_NOTE=[%s]",
    async (note, expected) => {
      process.env.MODEL_FALLBACK_NOTE = note;
      const f = fixture([]);
      await f.prepare();
      await f.post([]);
      expect(f.body()).toContain(expected);
      expect(f.body().includes("model policy")).toBe(!!note);
    },
  );
  it("finalizes a failed session with DROID_ERROR_MESSAGE in the summary", async () => {
    const error =
      "The review session exceeded the maximum of 100 turns and was stopped.";
    const f = fixture([]);
    await f.prepare();
    process.env.DROID_SUCCESS = "false";
    process.env.DROID_ERROR_MESSAGE = error;
    await lifecyclePhase({ octokit: f.octokit });
    expect(f.body()).toContain("**Droid couldn't finish this review.**");
    expect(f.body()).toContain(error);
  });
  it("explains a failed run in the existing summary instead of a confused reaction", async () => {
    const f = fixture();
    await f.prepare();
    const error =
      "Error during droid execution: 402 Token usage limit reached for this billing period.";
    await finishReviewLifecycle({ octokit: f.octokit, error });
    const body = f.body();
    expect(body).toContain("**Droid couldn't finish this review.**");
    expect(body).toContain(error);
    expect(body).toContain(`${GITHUB_SERVER_URL}/o/r/actions/runs/123`);
    expect(
      f.calls.filter((call) => call.method === "createComment"),
    ).toHaveLength(0);
    expect(
      f.calls.filter((call) => call.method === "reactionDelete"),
    ).toHaveLength(1);
    expect(
      f.calls
        .filter((call) => call.method === "reactionCreate")
        .map((call) => call.input.content),
    ).toEqual(["eyes"]);
  });
  describe("failed summary fallbacks", () => {
    const security = () =>
      finding({
        id: "f-sec",
        title: "Tokens are logged in plain text",
        category: "security",
        security: true,
        path: "src/log.ts",
      });
    const outside = () =>
      ({
        ...finding({
          id: "f-out",
          title: "Retries drop the original request body",
          line: null,
          outside_diff: true,
        }),
        state: "open" as const,
      }) as const;
    /** Lets the first `failures` summary renders throw, then calls through. */
    function failFirst(failures: number) {
      const original = render.renderReviewSummary;
      let calls = 0;
      return spyOn(render, "renderReviewSummary").mockImplementation(
        (input) => {
          if (calls++ < failures) throw new ReviewOutputBudgetError();
          return original(input);
        },
      );
    }
    async function finishFailing(failures: number) {
      const f = fixture([finding(), security()]);
      f.setMemoryState("resolved", { fixedIn: OLD });
      await f.prepare();
      f.calls.length = 0;
      const spy = failFirst(failures);
      await finishReviewLifecycle({
        octokit: f.octokit,
        input: { state: "findings", findings: [outside()] },
      });
      return { f, spy };
    }
    const checkUpdate = (f: ReturnType<typeof fixture>) =>
      f.calls.filter((call) => call.method === "checkUpdate").at(-1)?.input;

    it("drops the findings list but keeps every lifecycle field when the list does not fit", async () => {
      process.env.FACTORY_AUTOMATION = "true";
      const { f } = await finishFailing(2);
      const body = f.body();
      expect(body).toContain("Droid couldn't finish this review.");
      expect(body).not.toContain("without an inline comment");
      const state = decodeReviewState(body)!;
      const fixed = state.findings.find((item) => item.id === "f-known");
      expect(fixed?.state).toBe("resolved");
      expect(fixed?.finding?.fixedIn).toBe(OLD);
      expect(
        state.findings.find((item) => item.id === "f-sec")?.finding?.security,
      ).toBe(true);
      expect(checkUpdate(f)).toMatchObject({
        status: "completed",
        conclusion: "failure",
      });
      expect((await readReviewLifecycle())?.completed).toBe(true);
    });

    it("keeps lifecycle and policy fields but no prose when nothing larger fits", async () => {
      const { f } = await finishFailing(3);
      const state = decodeReviewState(f.body())!;
      const fixed = state.findings.find((item) => item.id === "f-known");
      expect(fixed?.state).toBe("resolved");
      expect(fixed?.finding?.title).toBe("Requests lose their timeout");
      expect(fixed?.finding?.path).toBe("src/x.ts");
      expect(fixed?.finding?.fixedIn).toBe(OLD);
      const security = state.findings.find((item) => item.id === "f-sec");
      expect(security?.finding?.security).toBe(true);
      expect(security?.finding?.category).toBe("security");
      expect(checkUpdate(f)?.status).toBe("completed");
      expect((await readReviewLifecycle())?.completed).toBe(true);
    });

    it("still reopens a fixed finding and blocks on a critical security finding after the smallest fallback", async () => {
      const critical = finding({
        id: "f-sec",
        title: "Tokens are logged in plain text",
        category: "security",
        security: true,
        securitySeverity: "critical",
        path: "src/log.ts",
      });
      const f = fixture([finding(), critical]);
      f.setMemoryState("resolved", { fixedIn: OLD });
      await f.prepare();
      const spy = failFirst(3);
      await finishReviewLifecycle({
        octokit: f.octokit,
        input: { state: "findings", findings: [outside()] },
      });
      spy.mockRestore();
      expect(decodeReviewState(f.body())!.findings[0]?.finding?.body).toBe("");
      f.nextHead();
      f.calls.length = 0;
      await f.prepare();
      await f.post([{ status: "approved", comment: finding() }]);
      const state = decodeReviewState(f.body())!;
      expect(state.findings.find((item) => item.id === "f-known")?.state).toBe(
        "open",
      );
      expect(
        state.findings.find((item) => item.id === "f-sec")?.finding,
      ).toMatchObject({
        state: "open",
        security: true,
        securitySeverity: "critical",
      });
      expect(checkUpdate(f)?.conclusion).toBe("failure");
    });

    it("still completes the check when no failed summary renders", async () => {
      delete process.env.FACTORY_AUTOMATION;
      const { f } = await finishFailing(Number.POSITIVE_INFINITY);
      expect(
        f.calls.some(
          (call) =>
            call.method === "updateComment" || call.method === "createComment",
        ),
      ).toBe(false);
      expect(checkUpdate(f)).toMatchObject({
        status: "completed",
        conclusion: "neutral",
        output: { title: "Review failed" },
      });
      expect((await readReviewLifecycle())?.completed).toBe(true);
    });

    it("chooses the failed summary that still fits with the session marker", async () => {
      const f = fixture([finding()]);
      await f.prepare();
      f.calls.length = 0;
      const original = render.renderReviewSummary;
      let calls = 0;
      spyOn(render, "renderReviewSummary").mockImplementation((input) => {
        if (calls++ === 0) throw new ReviewOutputBudgetError();
        // The tier with findings fits on its own but not with the marker.
        if (input.findings) return "x".repeat(MAX_REVIEW_OUTPUT_BYTES - 10);
        return original(input);
      });
      await finishReviewLifecycle({
        octokit: f.octokit,
        input: { state: "findings", findings: [outside()] },
      });
      const body = f.body();
      expect(body).toContain("Droid couldn't finish this review.");
      expect(body).not.toContain("xxxxxxxxxx");
      expect(decodeReviewState(body)?.findings[0]?.id).toBe("f-known");
      expect(checkUpdate(f)?.status).toBe("completed");
      expect((await readReviewLifecycle())?.completed).toBe(true);
    });

    it("falls back to a failed summary when the normal one fits only without the session marker", async () => {
      const f = fixture([]);
      await f.prepare();
      const original = render.renderReviewSummary;
      spyOn(render, "renderReviewSummary").mockImplementation((input) =>
        input.state === "failed"
          ? original(input)
          : "x".repeat(MAX_REVIEW_OUTPUT_BYTES - 10),
      );
      await f.post([
        {
          status: "approved",
          comment: finding({ outside_diff: true, line: null }),
        },
      ]);
      const body = f.body();
      expect(body).toContain("Droid couldn't finish this review.");
      expect(body).toContain("1 finding without an inline comment");
      expect(body).not.toContain("xxxxxxxxxx");
      expect(checkUpdate(f)?.status).toBe("completed");
      expect((await readReviewLifecycle())?.completed).toBe(true);
    });

    it("keeps the check blocking when only the summary failed", async () => {
      delete process.env.FACTORY_AUTOMATION;
      const f = fixture([]);
      await f.prepare();
      const original = render.renderReviewSummary;
      spyOn(render, "renderReviewSummary").mockImplementation((input) =>
        input.state === "failed"
          ? original(input)
          : "x".repeat(MAX_REVIEW_OUTPUT_BYTES - 10),
      );
      await f.post([
        {
          status: "approved",
          comment: {
            ...security(),
            securitySeverity: "critical",
            outside_diff: true,
            line: null,
          },
        },
      ]);
      expect(f.body()).toContain("Droid couldn't finish this review.");
      expect(checkUpdate(f)).toMatchObject({
        status: "completed",
        conclusion: "failure",
      });
    });

    it.each([
      ["fail_on_severity P1", "failure", "P1"],
      ["the default policy", "neutral", ""],
    ] as const)(
      "concludes a P1 run whose inline post failed under %s as %s",
      async (_policy, conclusion, failOnSeverity) => {
        delete process.env.FACTORY_AUTOMATION;
        if (failOnSeverity) process.env.FAIL_ON_SEVERITY = failOnSeverity;
        const f = fixture([]);
        await f.prepare();
        spyOn(f.octokit.rest.pulls, "createReview").mockRejectedValue(
          Object.assign(new Error("Server Error"), { status: 500 }),
        );
        await expect(
          f.post([{ status: "approved", comment: finding() }]),
        ).rejects.toThrow("failed to post");
        expect(checkUpdate(f)).toMatchObject({
          status: "completed",
          conclusion,
        });
      },
    );
    it("reports a failed post when the failed summary cannot list every finding", async () => {
      const f = fixture([]);
      await f.prepare();
      const original = render.renderReviewSummary;
      spyOn(render, "renderReviewSummary").mockImplementation((input) => {
        if (input.state !== "failed") throw new ReviewOutputBudgetError();
        return original(input);
      });
      await expect(
        f.post(
          Array.from({ length: 51 }, (_, i) => ({
            status: "approved",
            comment: finding({
              id: `f-out-${i}`,
              title: `Unposted finding number ${i}`,
              outside_diff: true,
              line: null,
            }),
          })),
        ),
      ).rejects.toThrow(
        "does not list every finding from this run without an inline comment",
      );
      expect(f.body()).toContain("1 more not listed.");
    });

    const unposted = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        status: "approved",
        comment: finding({
          id: `f-out-${i}`,
          title: `Unposted finding number ${i}`,
          outside_diff: true,
          line: null,
        }),
      }));
    const olderUnposted = (count: number) =>
      `${SUMMARY_MARKER}\n${encodeReviewState({
        head: OLD,
        findings: Array.from({ length: count }, (_, i) => {
          const older = finding({
            id: `f-old-${i}`,
            title: `Older unposted finding ${i}`,
            outside_diff: true,
            line: null,
          });
          return {
            id: older.id,
            sev: older.severity,
            state: "open" as const,
            finding: older,
          };
        }),
      })}`;
    const failSummaryRender = () => {
      const original = render.renderReviewSummary;
      spyOn(render, "renderReviewSummary").mockImplementation((input) => {
        if (input.state !== "failed") throw new ReviewOutputBudgetError();
        return original(input);
      });
    };
    it("does not fail the post when only older findings pass the failed summary's row cap", async () => {
      const f = fixture([]);
      f.setSummary(olderUnposted(50));
      await f.prepare();
      failSummaryRender();
      await f.post(unposted(1));
      expect(f.body()).toContain("Droid couldn't finish this review.");
      const rows = f
        .body()
        .split("\n")
        .filter((line) => line.startsWith("- **"));
      expect(rows).toHaveLength(50);
      expect(rows[0]).toContain("Unposted finding number 0");
      expect(rows.at(-1)).toContain("Older unposted finding 48");
      expect(f.body()).toContain("1 more not listed.");
    });
    it("fails the post when this run's findings alone pass the failed summary's row cap", async () => {
      const f = fixture([]);
      f.setSummary(olderUnposted(1));
      await f.prepare();
      failSummaryRender();
      await expect(f.post(unposted(51))).rejects.toThrow(
        "does not list every finding from this run without an inline comment (51 in this run).",
      );
      const rows = f
        .body()
        .split("\n")
        .filter((line) => line.startsWith("- **"));
      expect(rows.join("\n")).not.toContain("Older unposted finding");
      expect(f.body()).toContain("2 more not listed.");
    });
    it("lists every finding in the job summary and links the capped failed summary to it", async () => {
      process.env.GITHUB_STEP_SUMMARY = join(directory, "step-summary.md");
      const f = fixture([]);
      await f.prepare();
      const original = render.renderReviewSummary;
      spyOn(render, "renderReviewSummary").mockImplementation((input) => {
        if (input.state !== "failed") throw new ReviewOutputBudgetError();
        return original(input);
      });
      await expect(f.post(unposted(51))).rejects.toThrow(
        "does not list every finding from this run without an inline comment",
      );
      expect(f.body()).toContain(
        `1 more in the [job summary](${GITHUB_SERVER_URL}/o/r/actions/runs/123).`,
      );
      const step = await readFile(process.env.GITHUB_STEP_SUMMARY, "utf8");
      expect(
        step.split("\n").filter((line) => line.startsWith("- **")),
      ).toHaveLength(51);
      expect(step).not.toContain("1 more");
    });

    for (const [name, setup] of [
      [
        "the job summary cannot be written",
        () => {
          process.env.GITHUB_STEP_SUMMARY = directory;
        },
      ],
      [
        "the run page is not the job's",
        () => {
          process.env.GITHUB_STEP_SUMMARY = join(directory, "step-summary.md");
          process.env.REVIEW_JOB_URL = "https://app.factory.ai/sessions/s1";
        },
      ],
      [
        "the full job summary cannot render",
        () => {
          process.env.GITHUB_STEP_SUMMARY = join(directory, "step-summary.md");
          const original = render.renderStepSummary;
          spyOn(render, "renderStepSummary").mockImplementation(
            (input, uncapped) => {
              if (uncapped) throw new ReviewOutputBudgetError();
              return original(input);
            },
          );
        },
      ],
    ] as const)
      it(`does not link the capped failed summary to a job summary when ${name}`, async () => {
        setup();
        const f = fixture([]);
        await f.prepare();
        const original = render.renderReviewSummary;
        spyOn(render, "renderReviewSummary").mockImplementation((input) => {
          if (input.state !== "failed") throw new ReviewOutputBudgetError();
          return original(input);
        });
        await expect(f.post(unposted(51))).rejects.toThrow(
          "does not list every finding from this run without an inline comment",
        );
        expect(f.body()).toContain("1 more not listed.");
        expect(f.body()).not.toContain("job summary");
      });

    it("does not link the capped failed summary to a job summary when the run id is unknown", async () => {
      process.env.GITHUB_STEP_SUMMARY = join(directory, "step-summary.md");
      // Without a run id only the review check carries the summary.
      process.env.REVIEW_SUMMARY = "off";
      const f = fixture([]);
      const { run } = await f.prepare();
      const original = render.renderReviewSummary;
      spyOn(render, "renderReviewSummary").mockImplementation((input) => {
        if (input.state !== "failed") throw new ReviewOutputBudgetError();
        return original(input);
      });
      await finishReviewLifecycle({
        octokit: f.octokit,
        run: { ...run, runId: undefined },
        input: {
          state: "findings",
          findings: unposted(51).map((result) => result.comment),
        },
      });
      const text = f.calls
        .filter((call) => call.method === "checkUpdate")
        .at(-1)?.input.output.text;
      expect(text).toContain("1 more not listed.");
      expect(text).not.toContain("job summary");
    });

    it("keeps the findings list in the job summary when the failed summary fits only without it", async () => {
      process.env.GITHUB_STEP_SUMMARY = join(directory, "step-summary.md");
      const f = fixture([]);
      await f.prepare();
      const original = render.renderReviewSummary;
      spyOn(render, "renderReviewSummary").mockImplementation((input) => {
        if (input.findings?.length) throw new ReviewOutputBudgetError();
        return original(input);
      });
      await expect(
        f.post([
          {
            status: "approved",
            comment: finding({
              title: "Listed only in the job summary",
              outside_diff: true,
              line: null,
            }),
          },
        ]),
      ).rejects.toThrow(
        "does not list every finding from this run without an inline comment",
      );
      expect(f.body()).not.toContain("Listed only in the job summary");
      expect(await readFile(process.env.GITHUB_STEP_SUMMARY, "utf8")).toContain(
        "Listed only in the job summary",
      );
    });

    it("keeps a review that did not fail at the comment-sized step summary", async () => {
      process.env.GITHUB_STEP_SUMMARY = join(directory, "step-summary.md");
      const f = fixture([]);
      await f.prepare();
      await f.post(
        Array.from({ length: 30 }, (_, i) => ({
          status: "approved",
          comment: finding({
            id: `f-wide-${i}`,
            title: `Wide finding ${i}`,
            line: 99,
            body: "x".repeat(3000),
          }),
        })),
      );
      expect(f.body()).not.toContain("Droid couldn't finish this review.");
      const step = await readFile(process.env.GITHUB_STEP_SUMMARY, "utf8");
      expect(step).toContain("Some optional review context was shortened");
      expect(outputBytes(step)).toBeLessThanOrEqual(
        MAX_REVIEW_OUTPUT_BYTES + 1,
      );
      expect(step).toBe(
        `${render.renderStepSummary((await readReviewLifecycle())!.renderInput!)}\n`,
      );
    });
    it("does not report unlisted findings when a newer run took over the summary", async () => {
      const f = fixture([]);
      await f.prepare();
      const newer = `${SUMMARY_MARKER}\n${encodeReviewState({ head: HEAD, findings: [] })}\n<!-- droid-review-active:v1 head=${HEAD} run=456 -->`;
      const original = render.renderReviewSummary;
      spyOn(render, "renderReviewSummary").mockImplementation((input) => {
        if (input.state !== "failed") throw new ReviewOutputBudgetError();
        f.setSummary(newer);
        return original(input);
      });
      await f.post(
        Array.from({ length: 51 }, (_, i) => ({
          status: "approved",
          comment: finding({
            id: `f-out-${i}`,
            title: `Unposted finding number ${i}`,
            outside_diff: true,
            line: null,
          }),
        })),
      );
      expect(f.body()).toBe(newer);
      expect((await readReviewLifecycle())?.superseded).toBe(true);
    });

    it("reports a failed post when no summary renders and findings are only in it", async () => {
      const f = fixture([]);
      await f.prepare();
      spyOn(render, "renderReviewSummary").mockImplementation(() => {
        throw new ReviewOutputBudgetError();
      });
      await expect(
        f.post([
          {
            status: "approved",
            comment: finding({ outside_diff: true, line: null }),
          },
        ]),
      ).rejects.toThrow(
        "does not list every finding from this run without an inline comment",
      );
      expect(checkUpdate(f)?.status).toBe("completed");
      expect((await readReviewLifecycle())?.completed).toBe(true);
    });

    it("reports a failed post when the failed summary fits only without its findings list", async () => {
      const f = fixture([]);
      await f.prepare();
      const original = render.renderReviewSummary;
      spyOn(render, "renderReviewSummary").mockImplementation((input) => {
        if (input.findings?.length) throw new ReviewOutputBudgetError();
        return original(input);
      });
      await expect(
        f.post([
          {
            status: "approved",
            comment: finding({ outside_diff: true, line: null }),
          },
        ]),
      ).rejects.toThrow(
        "does not list every finding from this run without an inline comment",
      );
      const saved = await readReviewLifecycle();
      expect(saved?.renderInput).toMatchObject({ state: "failed" });
      expect(saved?.renderInput?.findings).toBeUndefined();
      expect(saved?.completed).toBe(true);
      expect(checkUpdate(f)?.status).toBe("completed");
    });

    for (const [mode, deny] of [
      ["comment", (o: Octokits) => spyOn(o.rest.issues, "updateComment")],
      ["description", (o: Octokits) => spyOn(o.rest.pulls, "update")],
      ["off", (o: Octokits) => spyOn(o.rest.checks, "update")],
    ] as const)
      it(`reports a failed post when the ${mode} write that lists summary-only findings fails and no step summary exists`, async () => {
        process.env.REVIEW_SUMMARY = mode;
        const f = fixture([]);
        await f.prepare();
        deny(f.octokit).mockRejectedValue(
          Object.assign(new Error("Resource not accessible by integration"), {
            status: 403,
          }),
        );
        await expect(
          f.post([
            {
              status: "approved",
              comment: finding({ outside_diff: true, line: null }),
            },
          ]),
        ).rejects.toThrow(
          "does not list every finding from this run without an inline comment",
        );
        expect((await readReviewLifecycle())?.completed).toBe(true);
      });

    it("keeps the plain check text when the summary-off findings list cannot render", async () => {
      process.env.REVIEW_SUMMARY = "off";
      const f = fixture([]);
      await f.prepare();
      const original = render.renderReviewSummary;
      // Only the combined check text renders without review state.
      spyOn(render, "renderReviewSummary").mockImplementation((input) => {
        if (!input.reviewState) throw new Error("render failed");
        return original(input);
      });
      await finishReviewLifecycle({
        octokit: f.octokit,
        input: { state: "findings", findings: [outside()] },
      });
      const update = checkUpdate(f);
      expect(update?.status).toBe("completed");
      expect(update?.output.text).not.toContain(
        "Retries drop the original request body",
      );
      expect((await readReviewLifecycle())?.completed).toBe(true);
    });

    it("completes the review when the step summary cannot render", async () => {
      process.env.GITHUB_STEP_SUMMARY = join(directory, "step-summary.md");
      const f = fixture([]);
      await f.prepare();
      spyOn(render, "renderStepSummary").mockImplementation(() => {
        throw new Error("render failed");
      });
      await finishReviewLifecycle({
        octokit: f.octokit,
        input: { state: "clean", findings: [] },
      });
      expect(checkUpdate(f)?.status).toBe("completed");
      expect((await readReviewLifecycle())?.completed).toBe(true);
    });

    it("completes a failed review when the check details cannot render", async () => {
      process.env.FACTORY_AUTOMATION = "true";
      const f = fixture([]);
      await f.prepare();
      f.calls.length = 0;
      spyOn(render, "renderCheckRun").mockImplementation(() => {
        throw new Error("render failed");
      });
      await finishReviewLifecycle({
        octokit: f.octokit,
        input: { state: "failed", error: "droid exec exited with status 1" },
      });
      expect(checkUpdate(f)).toMatchObject({
        status: "completed",
        conclusion: "failure",
        output: {
          title: "Review failed",
          summary: "Droid could not render the details of this review.",
        },
      });
      expect((await readReviewLifecycle())?.completed).toBe(true);
    });
  });
  describe("restoring a resolved finding missing from state", () => {
    const DROID = {
      __typename: "User",
      login: "factory-droid[bot]",
      databaseId: 138933559,
    };
    const HUMAN = { __typename: "User", login: "alice", databaseId: 5 };
    const fixed = (sha: string, author = DROID) => ({
      body: `✅ Fixed in ${sha}.`,
      author,
    });
    async function reload(
      f: ReturnType<typeof fixture>,
      results: unknown[] = [],
    ) {
      await f.prepare();
      await f.post(results);
      return decodeReviewState(f.body())?.findings.find(
        (item) => item.id === "f-known",
      );
    }
    const reopened = (f: ReturnType<typeof fixture>) =>
      f.calls.some(
        (call) =>
          call.method === "graphql" &&
          call.input.query.includes("DroidReopenThread"),
      );

    it("marks Droid's replies and a Droid resolution on listed threads", async () => {
      const f = fixture([]);
      f.setThreads(true, 138933559, 1, "RIGHT", {
        resolvedBy: DROID,
        replies: [fixed("1234567"), fixed("7654321", HUMAN)],
      });
      const [thread] = await listDroidThreads({
        octokit: f.octokit,
        owner: "o",
        repo: "r",
        prNumber: 7,
      });
      expect(thread?.resolvedByDroid).toBe(true);
      expect(thread?.comments.map((comment) => comment.byDroid)).toEqual([
        true,
        true,
        false,
      ]);
      for (const [resolved, resolvedBy] of [
        [true, HUMAN],
        [true, null],
        [false, DROID],
      ] as const) {
        f.setThreads(resolved, 138933559, 1, "RIGHT", { resolvedBy });
        const [other] = await listDroidThreads({
          octokit: f.octokit,
          owner: "o",
          repo: "r",
          prNumber: 7,
        });
        expect(other?.resolvedByDroid).toBe(false);
      }
    });

    it("marks Droid's replies on later comment pages", async () => {
      const marker = encodeFindingMarker({
        id: "f-known",
        sev: "P1",
        head: OLD,
      });
      const queries: string[] = [];
      const octokit = {
        graphql: async (query: string) => {
          if (query.includes("DroidViewer"))
            return { viewer: { login: "factory-droid[bot]" } };
          queries.push(query);
          if (query.includes("DroidReviewThreadComments"))
            return {
              node: {
                comments: {
                  nodes: [
                    {
                      databaseId: 91,
                      body: "✅ Fixed in 1234567.",
                      author: DROID,
                    },
                    { databaseId: 92, body: "Thanks", author: HUMAN },
                  ],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            };
          return {
            repository: {
              pullRequest: {
                reviewThreads: {
                  nodes: [
                    {
                      id: "T81",
                      isResolved: true,
                      resolvedBy: DROID,
                      path: "src/x.ts",
                      line: 1,
                      diffSide: "RIGHT",
                      startLine: null,
                      comments: {
                        nodes: [
                          {
                            databaseId: 81,
                            body: marker,
                            url: "https://github.com/o/r/pull/7#discussion_r81",
                            author: DROID,
                          },
                        ],
                        pageInfo: { hasNextPage: true, endCursor: "c1" },
                      },
                    },
                  ],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          };
        },
      } as unknown as Octokits;
      const [thread] = await listDroidThreads({
        octokit,
        owner: "o",
        repo: "r",
        prNumber: 7,
      });
      expect(
        queries.find((query) => query.includes("DroidReviewThreadComments")),
      ).toContain("author {");
      expect(thread?.comments).toEqual([
        { id: 81, body: marker, byDroid: true },
        { id: 91, body: "✅ Fixed in 1234567.", byDroid: true },
        { id: 92, body: "Thanks", byDroid: false },
      ]);
    });

    it("restores resolved and fixedIn from Droid's fixed reply on a Droid-resolved thread", async () => {
      const f = fixture([]);
      f.setThreads(true, 138933559, 1, "RIGHT", {
        resolvedBy: DROID,
        replies: [fixed("1234567")],
      });
      const restored = await reload(f);
      expect(restored?.state).toBe("resolved");
      expect(restored?.finding?.fixedIn).toBe("1234567");
      expect(reopened(f)).toBe(false);
      expect(f.calls.some((call) => call.method === "createReview")).toBe(
        false,
      );
    });

    it("reopens a restored fixed finding the model raises again, as a kept one would be", async () => {
      const f = fixture([]);
      f.setThreads(true, 138933559, 1, "RIGHT", {
        resolvedBy: DROID,
        replies: [fixed("1234567")],
      });
      const restored = await reload(f, [
        { status: "approved", comment: finding() },
      ]);
      expect(restored?.state).toBe("open");
      expect(reopened(f)).toBe(true);
    });

    it("links a reopened finding to its discussion after its record was compacted", async () => {
      const f = fixture();
      f.setMemoryState("resolved", { fixedIn: "1234567" });
      // The compact closed record keeps the thread id but not its link.
      expect(f.body()).not.toContain("discussion_r81");
      f.setThreads(true, 138933559, 1, "RIGHT", {
        resolvedBy: DROID,
        replies: [fixed("1234567")],
      });
      await f.prepare();
      await f.post([{ status: "approved", comment: finding() }]);
      expect(reopened(f)).toBe(true);
      const visible = f.body().replace(/<!--[\s\S]*?-->/g, "");
      expect(visible).toContain("https://github.com/o/r/pull/7#discussion_r81");
    });

    it("takes the last of several fixed replies", async () => {
      const f = fixture([]);
      f.setThreads(true, 138933559, 1, "RIGHT", {
        resolvedBy: DROID,
        replies: [
          fixed("1111111"),
          { body: "Reopened", author: HUMAN },
          fixed("2222222"),
        ],
      });
      const restored = await reload(f);
      expect(restored?.state).toBe("resolved");
      expect(restored?.finding?.fixedIn).toBe("2222222");
    });

    it("keeps a dismissal when the fixed reply was not written by Droid", async () => {
      const f = fixture([]);
      f.setThreads(true, 138933559, 1, "RIGHT", {
        resolvedBy: DROID,
        replies: [fixed("1234567", HUMAN)],
      });
      const restored = await reload(f);
      expect(restored?.state).toBe("dismissed");
      expect(restored?.finding?.fixedIn).toBeUndefined();
    });

    it("keeps a dismissal when a person resolved a thread Droid had marked fixed", async () => {
      for (const resolvedBy of [HUMAN, null]) {
        const f = fixture([]);
        f.setThreads(true, 138933559, 1, "RIGHT", {
          resolvedBy,
          replies: [fixed("1234567")],
        });
        const restored = await reload(f);
        expect(restored?.state).toBe("dismissed");
        expect(restored?.finding?.fixedIn).toBeUndefined();
      }
    });

    it("keeps a dismissal when Droid's reply has more than the fixed line", async () => {
      const f = fixture([]);
      f.setThreads(true, 138933559, 1, "RIGHT", {
        resolvedBy: DROID,
        replies: [
          { body: "✅ Fixed in 1234567. Also renamed x.", author: DROID },
        ],
      });
      expect((await reload(f))?.state).toBe("dismissed");
    });
  });
  it("does not let marker-shaped human thread roots authorize resolution", async () => {
    const f = fixture();
    f.setThreads(false, 99);
    expect(
      await listDroidThreads({
        octokit: f.octokit,
        owner: "o",
        repo: "r",
        prNumber: 7,
      }),
    ).toEqual([]);
  });
  it("binds optional CODEOWNERS metadata to the immutable base and never assigns", async () => {
    process.env.REVIEW_SUGGEST_REVIEWERS = "true";
    process.env.REVIEW_EFFORT = "true";
    process.env.REVIEW_PRE_MERGE_CHECKS = "title,description,linked_issue";
    const f = fixture([]);
    await f.prepare();
    await f.post([]);
    expect(
      f.calls.find((call) => call.method === "getContent")?.input,
    ).toMatchObject({ path: ".github/CODEOWNERS", ref: BASE });
    expect(f.body()).toContain("alice");
    expect(f.body()).toContain("Linked issue");
  });
  it("preserves author text and fenced examples in description mode", async () => {
    const author =
      "Author text\n\n```md\n<!-- droid-review-summary:start -->\nexample\n<!-- droid-review-summary:end -->\n```\n";
    const first = replaceReviewDescription(author, "First review");
    const second = replaceReviewDescription(first, "Second review");
    expect(second.startsWith(author)).toBe(true);
    expect(second).not.toContain("First review");
    expect(second).toContain("Second review");
    expect(() =>
      replaceReviewDescription("<!-- droid-review-summary:end -->", "x"),
    ).toThrow("ambiguous");
  });
  it("binds a verified bot's existing summary when summaries are switched off", async () => {
    process.env.REVIEW_SUMMARY = "off";
    const author = { id: 23, login: "review-a[bot]", type: "Bot" };
    const f = fixture([], author);
    const graphql = f.octokit.graphql;
    Object.assign(f.octokit.rest, { request: async () => ({ data: author }) });
    Object.assign(f.octokit, {
      graphql: async (query: string, variables: Record<string, unknown>) =>
        query.includes("DroidViewer")
          ? { viewer: { login: "review-a", databaseId: author.id } }
          : graphql(query, variables),
    });
    expect((await f.prepare()).run.commentId).toBe(40);
    const result = await f.post([{ status: "approved", comment: finding() }]);
    expect(result.posted).toBe(1);
  });
  it.each([
    "same publisher",
    "rewritten history",
    "rewritten ancestor",
    "absorbed ancestor",
    "suffixless bot",
    "suffixless user",
    "configured publisher",
    "more suites",
    "more checks",
    "new publisher",
  ])(
    "uses only this publisher's completed review with summaries off: %s",
    async (scenario) => {
      process.env.REVIEW_SUMMARY = "off";
      process.env.FAIL_ON_SEVERITY = "P2";
      process.env.WORKFLOW_GITHUB_TOKEN = "workflow-token";
      const f = fixture([]);
      f.setSummary("");
      const graphql = f.octokit.graphql;
      const suffixless = scenario.startsWith("suffixless");
      let publisher = suffixless ? "review-a" : "review-a[bot]";
      if (suffixless)
        Object.assign(f.octokit.rest, {
          request: async (route: string, params: { account_id: number }) => {
            expect(route).toBe("GET /user/{account_id}");
            expect(params.account_id).toBe(23);
            return {
              data:
                scenario === "suffixless bot"
                  ? { id: 23, type: "Bot", login: "review-a[bot]" }
                  : { id: 23, type: "User", login: "review-a" },
            };
          },
        });
      if (scenario === "configured publisher")
        process.env.DROID_BOT_LOGIN = publisher;
      spyOn(f.octokit, "graphql").mockImplementation((async (
        query: string,
        variables: Record<string, unknown>,
      ) => {
        if (
          query.includes("DroidViewer") &&
          scenario === "configured publisher"
        )
          throw Object.assign(new Error("Forbidden"), { status: 403 });
        if (query.includes("DroidViewer"))
          return { viewer: { login: publisher, databaseId: 23 } };
        return graphql(query, variables);
      }) as typeof graphql);
      const receipts = () =>
        f.calls
          .filter(
            (c) => c.method === "checkUpdate" && c.input.status === "completed",
          )
          .map((c) => ({ summary: c.input.output.summary }));
      const truncated =
        scenario === "more suites" || scenario === "more checks";
      const unreviewedChild = "e".repeat(40);
      const failed = { summary: "Review failed" };
      // listForRef cannot see runs outside the latest 1,000 suites.
      Object.assign(f.octokit.rest.checks, {
        listForRef: async () => ({
          data: {
            total_count: 1000,
            check_runs: Array(100).fill({ output: failed }),
          },
        }),
      });
      const page = <T>(nodes: T[], next?: string) => ({
        nodes,
        pageInfo: { hasNextPage: !!next, endCursor: next ?? null },
      });
      const suite = (checks: { summary: string }[], next?: string) => ({
        id: "suite",
        checkRuns: page(checks, next),
      });
      const workflow = {
        ...f.octokit,
        graphql: (async (query: string, variables: Record<string, unknown>) => {
          if (query.includes("DroidViewer"))
            return { viewer: { login: "github-actions[bot]" } };
          if (query.includes("DroidReviewSuites")) {
            expect(variables).toMatchObject({
              id: "commit",
              appId: 99,
              checkName: "Droid Review",
            });
            const index = Number(variables.after);
            return {
              node: {
                checkSuites:
                  index < 1000
                    ? page(
                        Array(100).fill(suite([failed])),
                        String(index + 100),
                      )
                    : page([suite(receipts())]),
              },
            };
          }
          if (query.includes("DroidReviewRuns")) {
            expect(variables).toMatchObject({
              id: "suite",
              after: "runs",
              checkName: "Droid Review",
            });
            return { node: { checkRuns: page(receipts()) } };
          }
          if (query.includes("DroidReviewAncestors")) {
            expect(variables).toMatchObject({
              head: unreviewedChild,
              prNumber: 7,
              appId: 99,
              checkName: "Droid Review",
            });
            const absorbed = scenario === "absorbed ancestor";
            const commits = {
              pageInfo: { hasPreviousPage: false },
              nodes: [
                {
                  id: absorbed ? "child" : "commit",
                  oid: absorbed ? unreviewedChild : HEAD,
                  checkSuites: page([suite(absorbed ? [failed] : receipts())]),
                  parents: {
                    nodes:
                      absorbed && query.includes("parents(")
                        ? [
                            {
                              id: "parent",
                              oid: HEAD,
                              checkSuites: page([suite(receipts())]),
                            },
                          ]
                        : [],
                  },
                },
              ],
            };
            return {
              repository: {
                pullRequest: { baseRef: { compare: { commits } } },
              },
            };
          }
          if (!query.includes("DroidReviewHistory"))
            return graphql(query, variables);
          expect(variables).toMatchObject({
            appId: 99,
            prNumber: 7,
            checkName: "Droid Review",
          });
          const ancestor =
            scenario.endsWith("ancestor") && receipts().length > 0;
          const checks = truncated || ancestor ? [failed] : receipts();
          checks.push({
            summary: `<!-- droid-reviewed:v1 pr=8 head=${HEAD} publisher=review-a%5Bbot%5D -->`,
          });
          const commit = {
            id: "commit",
            oid: ancestor ? unreviewedChild : HEAD,
            checkSuites: page(
              [suite(checks, scenario === "more checks" ? "runs" : undefined)],
              scenario === "more suites" ? "5" : undefined,
            ),
          };
          const rewritten =
            ancestor ||
            (scenario === "rewritten history" && receipts().length > 0);
          const nodes =
            variables.before &&
            (!rewritten || query.includes("HeadRefForcePushedEvent"))
              ? [
                  {
                    __typename: rewritten
                      ? "HeadRefForcePushedEvent"
                      : "PullRequestCommit",
                    commit,
                  },
                ]
              : [];
          return {
            repository: {
              pullRequest: {
                timelineItems: {
                  nodes,
                  pageInfo: {
                    hasPreviousPage: !variables.before,
                    startCursor: "cursor",
                  },
                },
              },
            },
          };
        }) as typeof graphql,
      };
      spyOn(githubClient, "createOctokit").mockReturnValue(workflow);
      const initial = await f.prepare();
      expect(initial.run.previousCheckHead).toBeUndefined();
      await f.post([]);
      f.nextHead();
      const fresh =
        scenario === "new publisher" || scenario === "suffixless user";
      if (suffixless) process.env.DROID_BOT_LOGIN = "review-a[bot]";
      else if (fresh) publisher = "review-b[bot]";
      const followUp = await f.prepare();
      if (fresh) expect(followUp.run.previousCheckHead).toBeUndefined();
      else expect(followUp.run.previousCheckHead).toBe(HEAD);
      expect(followUp.incrementalBaseSha).toBeUndefined();
      const cache = (await readReviewLifecycle())!;
      delete cache.previousCheckHead;
      await saveReviewLifecycle(cache);
      const result = await f.post([
        { status: "approved", comment: finding({ severity: "P2" }) },
      ]);
      expect(result.posted).toBe(fresh ? 1 : 0);
      expect(
        f.calls.filter((c) => c.method === "checkUpdate").at(-1)?.input
          .conclusion,
      ).toBe(fresh ? "failure" : "success");
      expect(
        f.calls.some((c) =>
          ["createComment", "updateComment"].includes(c.method),
        ),
      ).toBe(false);
    },
  );
  it("does not hide a first P2 based on model-writable check history", async () => {
    process.env.REVIEW_SUMMARY = "off";
    const f = fixture([]);
    f.setSummary("");
    const graphql = f.octokit.graphql;
    spyOn(f.octokit, "graphql").mockImplementation((async (
      query: string,
      variables: Record<string, unknown>,
    ) => {
      if (query.includes("DroidReviewHistory"))
        throw Object.assign(new Error("Forbidden"), { status: 403 });
      return graphql(query, variables);
    }) as typeof graphql);
    const { run } = await f.prepare();
    await saveReviewLifecycle({ ...run, previousCheckHead: OLD });
    const result = await f.post([
      { status: "approved", comment: finding({ severity: "P2" }) },
    ]);
    expect(result.posted).toBe(1);
  });
  it("honors summary off without issue-comment writes and retains fallback in the step summary", async () => {
    process.env.REVIEW_SUMMARY = "off";
    process.env.GITHUB_STEP_SUMMARY = join(directory, "summary.md");
    const f = fixture([]);
    await f.prepare();
    await f.post([
      {
        status: "approved",
        comment: finding({ outside_diff: true, line: null }),
      },
    ]);
    expect(
      f.calls.some(
        (call) =>
          call.method === "updateComment" ||
          call.method === "createComment" ||
          call.method === "createReview",
      ),
    ).toBe(false);
    expect(await readFile(process.env.GITHUB_STEP_SUMMARY, "utf8")).toContain(
      "Outside the diff",
    );
  });
  it("warns once when all optional writes lack permission", async () => {
    const f = fixture();
    const denied = Object.assign(
      new Error("Resource not accessible by integration"),
      { status: 403 },
    );
    spyOn(f.octokit.rest.checks, "create").mockRejectedValue(denied);
    spyOn(f.octokit.rest.reactions, "createForIssue").mockRejectedValue(denied);
    spyOn(f.octokit.rest.issues, "updateComment").mockRejectedValue(denied);
    const prepared = await f.prepare();
    await finishReviewLifecycle({
      octokit: f.octokit,
      run: prepared.run,
      input: { state: "clean" },
    });
    expect(core.warning).toHaveBeenCalledTimes(1);
  });
  it("preserves only trusted incremental markers when the model updates visible progress", () => {
    const state = { head: OLD, findings: [] };
    const current = `${SUMMARY_MARKER}\n${encodeReviewState(state)}\n<!-- droid-review-active:v1 head=${HEAD} run=123 -->`;
    const result = prepareDroidTrackingCommentBody(
      `${encodeReviewState({ head: HEAD, findings: [] })}\nNew progress`,
      current,
    );
    expect(decodeReviewState(result)?.head).toBe(OLD);
    expect(result).toContain(`head=${HEAD} run=123`);
    expect(result).toContain("New progress");
  });
  it("does not accept missing immutable bindings", () => {
    expect(() => authoritativeReviewTarget({})).toThrow(
      "Immutable review target",
    );
  });
  it("does not match login substrings or human-planted summary markers, including earlier pages", async () => {
    const f = fixture([]);
    const unrelated = Array.from({ length: 100 }, (_, id) => ({
      id: id + 100,
      body: SUMMARY_MARKER,
      user: { id: 99, login: "not-droid[bot]" },
    }));
    spyOn(f.octokit.rest.issues, "listComments").mockImplementation((async (
      input: any,
    ) => ({
      data:
        input.page === 1
          ? unrelated
          : [{ id: 40, body: SUMMARY_MARKER, user: { id: 138933559 } }],
    })) as typeof f.octokit.rest.issues.listComments);
    const found = await findReviewSummary({
      octokit: f.octokit,
      owner: "o",
      repo: "r",
      prNumber: 7,
    });
    expect(found?.id).toBe(40);
  });
  it("rejects an immutable check id whose actual check belongs to a different head", async () => {
    const f = fixture([]);
    await f.prepare();
    spyOn(f.octokit.rest.checks, "get").mockResolvedValue({
      data: {
        id: 50,
        name: "Droid Review",
        head_sha: OLD,
        status: "in_progress",
      },
    } as any);
    await expect(loadBoundReviewLifecycle(f.octokit)).rejects.toThrow(
      `is on commit ${OLD}, not on the reviewed commit`,
    );
  });
});

describe("incremental and check policy invariants", () => {
  it("incremental safety: restores LEFT findings only with explicit evidence on the changed file", () => {
    const left = finding({ side: "LEFT", line: 8 });
    const restored =
      "diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -7,0 +8 @@\n+guard();\n";
    expect(changedFindingCandidates([left], restored)).toHaveLength(1);
    expect(changedFindingCandidates([finding({ line: 8 })], restored)).toEqual(
      [],
    );
    expect(
      changedFindingCandidates(
        [finding({ side: "LEFT", path: "other.ts", line: 8 })],
        restored,
      ),
    ).toEqual([]);
    expect(
      changedFindingCandidates([{ ...left, state: "dismissed" }], restored),
    ).toEqual([]);
    const options = {
      previous: [left],
      current: [],
      eligibleFixedIds: [left.id],
      head: HEAD,
    };
    expect(reconcileFindings(options).findings[0]?.state).not.toBe("resolved");
    expect(
      reconcileFindings({ ...options, fixedIds: [left.id] }).findings[0]?.state,
    ).toBe("resolved");
  });
  it("keeps fresh severity and security metadata without reposting old ids", () => {
    const prior = finding({ severity: "P2" });
    const current = finding({
      severity: "P0",
      security: true,
      securitySeverity: "critical",
    });
    const result = reconcileFindings({
      previous: [prior],
      current: [current],
      head: HEAD,
    });
    expect(result.newFindings).toEqual([]);
    expect(result.findings[0]?.securitySeverity).toBe("critical");
    expect(reviewCheckConclusion(result.findings)).toBe("failure");
  });
  it("suppresses only explicit non-security optional suggestions on unchanged code", () => {
    const suggestions = [
      finding({ id: "optional", severity: "P2", optionalSuggestion: true }),
      finding({
        id: "security",
        severity: "P2",
        security: true,
        optionalSuggestion: true,
      }),
      finding({ id: "correctness", severity: "P2" }),
    ];
    const result = reconcileFindings({
      previous: [],
      current: suggestions,
      incremental: true,
      changedPaths: new Set(),
      head: HEAD,
    });
    expect(result.unchangedSuggestions).toBe(1);
    expect(result.newFindings.map((f) => f.id)).toEqual([
      "security",
      "correctness",
    ]);
  });
  it("does not count a hidden follow-up P2 as an unchanged optional suggestion", () => {
    const result = reconcileFindings({
      previous: [],
      current: [finding({ severity: "P2", optionalSuggestion: true })],
      incremental: true,
      followUp: true,
      changedPaths: new Set(),
      head: HEAD,
    });
    expect(result.unchangedSuggestions).toBe(0);
    expect(result.findings).toEqual([]);
  });
  it("uses removed old-side lines, not hunk context, and decodes quoted Git paths", () => {
    expect(changedFindingCandidates([finding({ line: 2 })], DIFF)).toEqual([]);
    const quoted =
      'diff --git "a/a\\tb.ts" "b/a\\tb.ts"\n--- "a/a\\tb.ts"\n+++ "b/a\\tb.ts"\n@@ -1 +1 @@\n-a\n+b\n';
    expect(
      changedFindingCandidates([finding({ path: "a\tb.ts", line: 1 })], quoted),
    ).toHaveLength(1);
  });
  it("does not treat removed SQL comments inside a hunk as file headers", () => {
    const sqlDiff =
      "diff --git a/query.sql b/query.sql\n--- a/query.sql\n+++ b/query.sql\n@@ -1,2 +1,2 @@\n--- unsafe comment\n-SELECT unsafe_value;\n+-- safe comment\n+SELECT safe_value;\n";
    expect(
      changedFindingCandidates(
        [finding({ path: "query.sql", line: 2 })],
        sqlDiff,
      ),
    ).toHaveLength(1);
  });
  it("does not infer security taxonomy from P priority and only blocks configured levels", () => {
    expect(
      reviewCheckConclusion([finding({ severity: "P0", security: true })]),
    ).toBe("neutral");
    expect(
      reviewCheckConclusion([finding({ severity: "P2" })], {
        failOnSeverity: "P1",
      }),
    ).toBe("neutral");
    expect(
      reviewCheckConclusion([finding({ severity: "P1" })], {
        failOnSeverity: "P1",
      }),
    ).toBe("failure");
    expect(reviewCheckConclusion([], {}, true)).toBe("neutral");
  });
  it("handles first/full/identical/pause/automatic-budget plans", () => {
    expect(planIncrementalReview({ head: HEAD })).toEqual({});
    expect(planIncrementalReview({ state: { head: OLD }, head: HEAD })).toEqual(
      { incrementalBaseSha: OLD },
    );
    expect(
      planIncrementalReview({ state: { head: HEAD }, head: HEAD, full: true }),
    ).toEqual({});
    expect(
      planIncrementalReview({ state: { head: HEAD }, head: HEAD }).skipReason,
    ).toContain("No new changes");
    expect(
      planIncrementalReview({
        state: { head: OLD, paused: true },
        head: HEAD,
        automatic: true,
      }).skipReason,
    ).toContain("paused");
    expect(
      planIncrementalReview({
        state: { head: OLD, autoRunCount: 2 },
        maxAutoRuns: 2,
        head: HEAD,
        automatic: true,
      }).skipReason,
    ).toContain("limit");
  });
  it("does not skip a requested full review when the full diff hash is unchanged", () => {
    const input = {
      hash: "same-hash",
      previousHash: "same-hash",
      previousHead: OLD,
      incrementalUsed: false,
      empty: false,
    };
    expect(identicalReviewDiffSkipReason(input)).toBe(
      "No new changes since bbbbbbb",
    );
    expect(
      identicalReviewDiffSkipReason({ ...input, full: true }),
    ).toBeUndefined();
  });
  it("redacts retry diagnostics without changing the thrown error or retry policy", async () => {
    const error = Object.assign(new Error(`Denied fk-${"x".repeat(32)}`), {
      status: 403,
    });
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        retryWithBackoff(
          async () => {
            throw error;
          },
          { maxAttempts: 1 },
        ),
      ).rejects.toBe(error);
      expect(log.mock.calls.flat().join(" ")).not.toContain("fk-");
    } finally {
      log.mockRestore();
    }
  });

  it("pairs step error message and error code from the same winning step", () => {
    // Post step failed without an error code while droid step had a usage_limit code:
    // never mix post's message with droid's code.
    expect(
      selectStepError({
        DROID_POST_ERROR_MESSAGE: "Failed to create review",
        DROID_ERROR_MESSAGE: "Usage limit reached",
        DROID_ERROR_CODE: "usage_limit",
      }),
    ).toEqual({
      message: "Failed to create review",
      code: undefined,
    });

    // When the winning step has both, keep them paired.
    expect(
      selectStepError({
        DROID_POST_ERROR_MESSAGE: "Output exceeded budget",
        DROID_POST_ERROR_CODE: "output_too_large",
        DROID_ERROR_MESSAGE: "Usage limit reached",
        DROID_ERROR_CODE: "usage_limit",
      }),
    ).toEqual({
      message: "Output exceeded budget",
      code: "output_too_large",
    });

    // A step with only an error_code still wins over lower-priority steps.
    expect(
      selectStepError({
        DROID_VALIDATOR_ERROR_CODE: "timeout",
        DROID_ERROR_MESSAGE: "Earlier failure",
        DROID_ERROR_CODE: "usage_limit",
      }),
    ).toEqual({
      message: undefined,
      code: "timeout",
    });

    // includePrepare: false ignores prepare; unknown codes degrade to undefined.
    expect(
      selectStepError(
        {
          PREPARE_ERROR: "Write permission required",
          PREPARE_ERROR_CODE: "permission_denied",
          DROID_ERROR_MESSAGE: "Earlier failure",
          DROID_ERROR_CODE: "future_unknown_code",
        },
        { includePrepare: false },
      ),
    ).toEqual({
      message: "Earlier failure",
      code: undefined,
    });
  });

  it("classifies action-side errors into structured ReviewErrorCode values", () => {
    expect(classifyActionErrorCode(new ReviewOutputBudgetError())).toBe(
      "output_too_large",
    );
    expect(
      classifyActionErrorCode(
        Object.assign(new Error("Too many requests"), { status: 429 }),
      ),
    ).toBe("rate_limit");
    expect(
      classifyActionErrorCode(
        Object.assign(new Error("API rate limit exceeded"), { status: 403 }),
      ),
    ).toBe("rate_limit");
    expect(
      classifyActionErrorCode(
        Object.assign(new Error("Resource not accessible by integration"), {
          status: 403,
        }),
      ),
    ).toBe("permission_denied");
    expect(
      classifyActionErrorCode(
        Object.assign(new Error("Missing token"), { errorCode: "auth_error" }),
      ),
    ).toBe("auth_error");
    expect(
      classifyActionErrorCode(new Error("Unexpected crash")),
    ).toBeUndefined();
  });
});
