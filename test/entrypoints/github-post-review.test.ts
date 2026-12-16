import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import {
  MAX_GITHUB_REVIEW_COMMENTS,
  postGitHubReview,
  prepareGitHubReview,
  run,
} from "../../src/entrypoints/github-post-review";
import type { GitHubReviewCreateClient } from "../../src/github/operations/reviews";
import { MAX_REVIEW_OUTPUT_BYTES } from "../../src/core/review/render/budget";
import { buildUnifiedDiffIndex } from "../../src/core/review/validated/diff";
import type { ValidatedReviewComment } from "../../src/core/review/validated/parse";
import { createMockContext } from "../mockContext";
import { DroidRunType } from "../../src/run-type";

const DIFF = `diff --git a/src/x.ts b/src/x.ts
--- a/src/x.ts
+++ b/src/x.ts
@@ -8,5 +8,5 @@
 a
 b
+c
 d
-e
 f
`;

const comment = (
  overrides: Partial<ValidatedReviewComment> = {},
): ValidatedReviewComment => ({
  path: "src/x.ts",
  body: "[P1] Finding",
  line: 10,
  startLine: null,
  side: "RIGHT",
  old_path: null,
  old_line: null,
  ...overrides,
});

describe("prepareGitHubReview", () => {
  it("keeps valid RIGHT/LEFT anchors and moves out-of-diff lines to the body", () => {
    const prepared = prepareGitHubReview(
      [
        comment(),
        comment({ side: "LEFT", line: null, old_line: 11 }),
        comment({ path: "missing.ts", line: 99 }),
      ],
      buildUnifiedDiffIndex(DIFF),
    );

    expect(prepared.inline).toEqual([
      {
        path: "src/x.ts",
        body: "[P1] Finding",
        line: 10,
        side: "RIGHT",
      },
      {
        path: "src/x.ts",
        body: "[P1] Finding",
        line: 11,
        side: "LEFT",
      },
    ]);
    expect(prepared.fallback).toHaveLength(1);
    expect(prepared.fallback[0]!.reason).toContain("not part of the PR diff");
  });

  it("caps inline comments at GitHub's per-review limit", () => {
    const comments = Array.from(
      { length: MAX_GITHUB_REVIEW_COMMENTS + 2 },
      (_, index) =>
        comment({
          line: 10,
          body: `[P1] Finding ${index}`,
        }),
    );
    const prepared = prepareGitHubReview(comments, buildUnifiedDiffIndex(DIFF));

    expect(prepared.inline).toHaveLength(MAX_GITHUB_REVIEW_COMMENTS);
    expect(prepared.fallback).toHaveLength(2);
  });
});

describe("postGitHubReview", () => {
  it("creates one nonempty review and preserves fallback findings for the sticky summary", async () => {
    const createReview = mock(async (_payload: any) => ({
      data: { id: 123 },
    }));
    const client = {
      rest: { pulls: { createReview } },
    } as GitHubReviewCreateClient;

    const result = await postGitHubReview({
      client,
      owner: "o",
      repo: "r",
      prNumber: 7,
      comments: [comment(), comment({ path: "missing.ts", line: 99 })],
      diff: DIFF,
    });

    expect(result).toMatchObject({
      reviewId: 123,
      posted: 1,
      fallbackPosted: 1,
      failures: [],
    });
    expect(createReview).toHaveBeenCalledTimes(1);
    const payload = createReview.mock.calls[0]![0] as any;
    expect(payload.comments).toHaveLength(1);
    expect(payload.body).toContain("Droid found 2 issues");
    expect(payload.body).not.toContain("missing.ts:99");
    expect(
      result.findings?.find((finding) => finding.path === "missing.ts")
        ?.outside_diff,
    ).toBe(true);
    expect(payload.comments[0].body).toContain("droid-finding:v1");
    expect(payload.comments[0].body).toContain('alt="P1"');
    expect(payload.comments[0].body).toContain(
      "https://img.shields.io/badge/P1-orange",
    );
    expect(payload.event).toBe("COMMENT");
    // Without a validated SHA the poster must not invent one.
    expect(payload).not.toHaveProperty("commit_id");
  });

  it("pins the review to the validated head commit", async () => {
    const createReview = mock(async (_payload: any) => ({
      data: { id: 124 },
    }));
    const client = {
      rest: { pulls: { createReview } },
    } as GitHubReviewCreateClient;

    await postGitHubReview({
      client,
      owner: "o",
      repo: "r",
      prNumber: 7,
      comments: [comment()],
      diff: DIFF,
      commitId: "0123456789abcdef0123456789abcdef01234567",
    });

    expect(createReview).toHaveBeenCalledTimes(1);
    expect((createReview.mock.calls[0]![0] as any).commit_id).toBe(
      "0123456789abcdef0123456789abcdef01234567",
    );
  });

  it("tags inline comments with the review run type", async () => {
    const createReview = mock(async (_payload: any) => ({
      data: { id: 125 },
    }));
    const client = {
      rest: { pulls: { createReview } },
    } as GitHubReviewCreateClient;

    await postGitHubReview({
      client,
      owner: "o",
      repo: "r",
      prNumber: 7,
      comments: [comment({ body: "[P1] [security] Finding" })],
      diff: DIFF,
      runType: DroidRunType.SecurityReview,
    });

    expect((createReview.mock.calls[0]![0] as any).comments[0].body).toEndWith(
      "<!-- factory-pr-inline-comment: run-type=droid-security-review -->",
    );
  });

  it("preserves a valid multi-line anchor in the single API call", async () => {
    const createReview = mock(async (_payload: any) => ({
      data: { id: 456 },
    }));
    const client = {
      rest: { pulls: { createReview } },
    } as GitHubReviewCreateClient;

    const result = await postGitHubReview({
      client,
      owner: "o",
      repo: "r",
      prNumber: 7,
      comments: [comment({ line: 11, startLine: 9 })],
      diff: DIFF,
    });

    expect(result.posted).toBe(1);
    expect(createReview).toHaveBeenCalledTimes(1);
    expect((createReview.mock.calls[0]![0] as any).comments[0]).toMatchObject({
      start_line: 9,
      start_side: "RIGHT",
    });
  });

  it("does not retry when GitHub rejects the review", async () => {
    const createReview = mock(async (_payload: any) => {
      throw new Error("ambiguous API failure");
    });
    const client = {
      rest: { pulls: { createReview } },
    } as GitHubReviewCreateClient;

    const result = await postGitHubReview({
      client,
      owner: "o",
      repo: "r",
      prNumber: 7,
      comments: [comment()],
      diff: DIFF,
    });

    expect(result.posted).toBe(0);
    expect(result.fallbackPosted).toBe(0);
    expect(result.failures[0]!.error).toBe("ambiguous API failure");
    expect(createReview).toHaveBeenCalledTimes(1);
  });

  it("never submits an outside-diff-only review, even for a large fallback", async () => {
    const createReview = mock(async (_payload: any) => ({
      data: { id: 789 },
    }));
    const client = {
      rest: { pulls: { createReview } },
    } as GitHubReviewCreateClient;

    const result = await postGitHubReview({
      client,
      owner: "o",
      repo: "r",
      prNumber: 7,
      comments: [
        comment({
          path: "missing.ts",
          body: "x".repeat(MAX_REVIEW_OUTPUT_BYTES),
        }),
      ],
      diff: DIFF,
    });

    expect(result.failures).toHaveLength(0);
    expect(result.fallbackPosted).toBe(1);
    expect(result.findings?.[0]?.outside_diff).toBe(true);
    expect(createReview).not.toHaveBeenCalled();
  });
});

describe("github-post-review entrypoint", () => {
  const ENV_KEYS = [
    "RUNNER_TEMP",
    "REVIEW_VALIDATED_PATH",
    "REVIEW_DIFF_PATH",
    "REVIEW_POST_RESULTS_PATH",
    "REVIEW_SECURITY_ONLY",
    "REVIEW_HEAD_SHA",
    "GITHUB_TOKEN",
  ] as const;
  let savedEnv: Record<string, string | undefined>;
  let tmpDir: string;

  beforeEach(async () => {
    savedEnv = {};
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "github-post-review-"));
    process.env.RUNNER_TEMP = tmpDir;
    await fs.mkdir(path.join(tmpDir, "droid-prompts"), { recursive: true });
  });

  afterEach(async () => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("reads validated output and diff, posts once, and writes result counts", async () => {
    const HEAD_SHA = "0123456789abcdef0123456789abcdef01234567";
    process.env.REVIEW_HEAD_SHA = HEAD_SHA;
    const prompts = path.join(tmpDir, "droid-prompts");
    await fs.writeFile(path.join(prompts, "pr.diff"), DIFF);
    await fs.writeFile(
      path.join(prompts, "review_validated.json"),
      JSON.stringify({
        version: 1,
        meta: { headSha: HEAD_SHA },
        results: [
          {
            status: "approved",
            comment: {
              ...comment(),
              id: "f-1",
              title: "Off-by-one bug",
              severity: "P1",
              verification: "Verified on line 2",
              commit_id: HEAD_SHA,
            },
          },
          {
            status: "rejected",
            comment: comment({ body: "[P2] Rejected" }),
            reason: "Not reproducible in current code",
          },
        ],
        reviewSummary: { body: "One issue should be fixed." },
      }),
    );

    const createReview = mock(async (_payload: any) => ({
      data: { id: 999 },
    }));
    const context = createMockContext({
      isPR: true,
      entityNumber: 42,
      repository: { owner: "o", repo: "r", full_name: "o/r" },
    });

    const results = await run({
      context,
      client: {
        rest: { pulls: { createReview } },
      },
    });

    expect(createReview).toHaveBeenCalledTimes(1);
    expect((createReview.mock.calls[0]![0] as any).commit_id).toBe(HEAD_SHA);
    expect(results).toEqual({
      posted: 1,
      fallbackPosted: 0,
      approved: 1,
      rejected: 1,
      failed: 0,
      skipped: 0,
      summaryBody: "One issue should be fixed.",
      failures: [],
    });
    expect(
      JSON.parse(
        await fs.readFile(
          path.join(prompts, "review_post_results.json"),
          "utf8",
        ),
      ),
    ).toEqual(results);
  });

  it("does not require a diff, token, or client when nothing is approved", async () => {
    const HEAD_SHA = "0123456789abcdef0123456789abcdef01234567";
    process.env.REVIEW_HEAD_SHA = HEAD_SHA;
    const prompts = path.join(tmpDir, "droid-prompts");
    await fs.writeFile(
      path.join(prompts, "review_validated.json"),
      JSON.stringify({
        version: 1,
        meta: { headSha: HEAD_SHA },
        results: [
          {
            status: "rejected",
            comment: comment({ body: "[P2] Rejected" }),
            reason: "False positive",
          },
        ],
        reviewSummary: { body: "LGTM — no issues found." },
      }),
    );

    const results = await run({
      context: createMockContext({ isPR: true, entityNumber: 42 }),
    });

    expect(results.posted).toBe(0);
    expect(results.rejected).toBe(1);
    expect(results.summaryBody).toBe("LGTM — no issues found.");
  });

  it("enforces strict single-pass schema validation for standard code reviews", async () => {
    const HEAD_SHA = "0123456789abcdef0123456789abcdef01234567";
    process.env.REVIEW_HEAD_SHA = HEAD_SHA;
    const prompts = path.join(tmpDir, "droid-prompts");
    await fs.writeFile(path.join(prompts, "pr.diff"), DIFF);
    // Duplicate IDs are accepted leniently in two-pass mode but must fail closed in single-pass mode.
    await fs.writeFile(
      path.join(prompts, "review_validated.json"),
      JSON.stringify({
        version: 1,
        meta: { headSha: HEAD_SHA },
        results: [
          {
            status: "approved",
            comment: {
              ...comment(),
              id: "dup-1",
              title: "First finding",
              severity: "P1",
              verification: "checked",
              commit_id: HEAD_SHA,
            },
          },
          {
            status: "approved",
            comment: {
              ...comment(),
              id: "dup-1",
              title: "Duplicate finding",
              severity: "P1",
              verification: "checked again",
              commit_id: HEAD_SHA,
            },
          },
        ],
        reviewSummary: { body: "Duplicate findings." },
      }),
    );

    const createReview = mock(async (_payload: any) => ({ data: { id: 1 } }));
    const context = createMockContext({
      isPR: true,
      entityNumber: 42,
      repository: { owner: "o", repo: "r", full_name: "o/r" },
    });

    await expect(
      run({
        context,
        client: { rest: { pulls: { createReview } } },
      }),
    ).rejects.toThrow(/duplicate/i);
    expect(createReview).not.toHaveBeenCalled();
  });

  it("posts valid single-pass review output for standard code reviews", async () => {
    const HEAD_SHA = "0123456789abcdef0123456789abcdef01234567";
    process.env.REVIEW_HEAD_SHA = HEAD_SHA;
    const prompts = path.join(tmpDir, "droid-prompts");
    await fs.writeFile(path.join(prompts, "pr.diff"), DIFF);
    await fs.writeFile(
      path.join(prompts, "review_validated.json"),
      JSON.stringify({
        version: 1,
        meta: { headSha: HEAD_SHA },
        results: [
          {
            status: "approved",
            comment: {
              ...comment(),
              id: "finding-1",
              title: "Null check missing",
              severity: "P1",
              verification: "Traced caller in src/x.ts",
              commit_id: HEAD_SHA,
            },
          },
        ],
        reviewSummary: { body: "One verified issue." },
      }),
    );

    const createReview = mock(async (_payload: any) => ({ data: { id: 77 } }));
    const context = createMockContext({
      isPR: true,
      entityNumber: 42,
      repository: { owner: "o", repo: "r", full_name: "o/r" },
    });

    const results = await run({
      context,
      client: { rest: { pulls: { createReview } } },
    });

    expect(createReview).toHaveBeenCalledTimes(1);
    expect(results.posted).toBe(1);
    expect(results.approved).toBe(1);
    expect(results.summaryBody).toBe("One verified issue.");
  });
});
