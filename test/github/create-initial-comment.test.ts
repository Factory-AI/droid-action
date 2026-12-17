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
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createInitialComment } from "../../src/github/operations/comments/create-initial";
import { DroidRunType } from "../../src/run-type";
import {
  createMockContext,
  mockPullRequestReviewCommentContext,
} from "../mockContext";
import {
  COMBINED_REVIEW_COMMENT_RUN_TYPE,
  createPrCommentMarker,
} from "../../src/github/operations/comments/common";
import { SUMMARY_MARKER, summaryMarker } from "../../src/core/review/markers";

describe("createInitialComment", () => {
  const originalGitHubOutput = process.env.GITHUB_OUTPUT;
  const originalReviewCheckName = process.env.REVIEW_CHECK_NAME;
  const originalBotLogin = process.env.DROID_BOT_LOGIN;
  let tempDir: string;

  beforeEach(() => {
    delete process.env.DROID_BOT_LOGIN;
    tempDir = mkdtempSync(join(tmpdir(), "droid-initial-comment-"));
    process.env.GITHUB_OUTPUT = join(tempDir, "github-output");
    spyOn(core, "exportVariable").mockImplementation(() => {});
  });

  afterEach(() => {
    mock.restore();
    if (originalBotLogin === undefined) delete process.env.DROID_BOT_LOGIN;
    else process.env.DROID_BOT_LOGIN = originalBotLogin;
    if (originalReviewCheckName === undefined) {
      delete process.env.REVIEW_CHECK_NAME;
    } else {
      process.env.REVIEW_CHECK_NAME = originalReviewCheckName;
    }
    rmSync(tempDir, { recursive: true, force: true });
    if (originalGitHubOutput === undefined) {
      delete process.env.GITHUB_OUTPUT;
    } else {
      process.env.GITHUB_OUTPUT = originalGitHubOutput;
    }
  });

  it("records an inline tracking comment when the reply succeeds", async () => {
    const replyBodies: string[] = [];
    const octokit = {
      rest: {
        pulls: {
          createReplyForReviewComment: async ({ body }: { body: string }) => {
            replyBodies.push(body);
            return { data: { id: 123 } };
          },
        },
        issues: {
          createComment: async () => ({ data: { id: 456 } }),
        },
      },
    };

    await createInitialComment(
      octokit as any,
      mockPullRequestReviewCommentContext,
      "security",
      DroidRunType.SecurityReview,
    );

    expect(replyBodies[0]).toContain(
      "<!-- factory-pr-inline-comment: run-type=droid-security-review -->",
    );
    expect(core.exportVariable).toHaveBeenCalledWith(
      "DROID_PR_COMMENT_KIND",
      "inline-comment",
    );
  });

  it("records an issue tracking comment when the inline reply falls back", async () => {
    const issueBodies: string[] = [];
    const octokit = {
      rest: {
        pulls: {
          createReplyForReviewComment: async () => {
            throw new Error("reply failed");
          },
        },
        issues: {
          createComment: async ({ body }: { body: string }) => {
            issueBodies.push(body);
            return { data: { id: 456 } };
          },
        },
      },
    };

    await createInitialComment(
      octokit as any,
      mockPullRequestReviewCommentContext,
      "security",
      DroidRunType.SecurityReview,
    );

    expect(issueBodies[0]).toContain(
      "<!-- factory-pr-issue-comment: run-type=droid-security-review -->",
    );
    expect(core.exportVariable).toHaveBeenCalledWith(
      "DROID_PR_COMMENT_KIND",
      "issue-comment",
    );
  });

  it.each([
    [DroidRunType.Review, DroidRunType.SecurityReview],
    [DroidRunType.SecurityReview, DroidRunType.Review],
    [COMBINED_REVIEW_COMMENT_RUN_TYPE, DroidRunType.SecurityReview],
    [COMBINED_REVIEW_COMMENT_RUN_TYPE, DroidRunType.Review],
  ] as const)(
    "preserves both reviews when sticky %s is reused by %s",
    async (previous, current) => {
      const updateComment = mock(async (_params: unknown) => ({
        data: { id: 123 },
      }));
      const createComment = mock(async () => ({ data: { id: 456 } }));
      const octokit = {
        rest: {
          issues: {
            listComments: async () => ({
              data: [
                {
                  id: 123,
                  user: { id: 138933559 },
                  body: createPrCommentMarker("issue-comment", previous),
                },
              ],
            }),
            updateComment,
            createComment,
          },
        },
      };
      await createInitialComment(
        octokit as any,
        createMockContext({
          eventName: "pull_request",
          isPR: true,
          inputs: { useStickyComment: true },
        }),
        current === DroidRunType.SecurityReview ? "security" : "default",
        current,
      );
      expect(updateComment).toHaveBeenCalledWith(
        expect.objectContaining({
          comment_id: 123,
          body: expect.stringContaining(
            "<!-- factory-pr-issue-comment: run-type=droid-review-and-security -->",
          ),
        }),
      );
      expect(createComment).not.toHaveBeenCalled();
    },
  );

  it("creates a new sticky comment instead of reusing Claude's comment", async () => {
    const updateComment = mock(async (_params: unknown) => ({
      data: { id: 123 },
    }));
    const createComment = mock(async () => ({ data: { id: 456 } }));
    const octokit = {
      rest: {
        issues: {
          listComments: async () => ({
            data: [
              {
                id: 123,
                user: { id: 209825114, login: "claude[bot]", type: "Bot" },
                body: createPrCommentMarker(
                  "issue-comment",
                  DroidRunType.Review,
                ),
              },
            ],
          }),
          updateComment,
          createComment,
        },
      },
    };

    const result = await createInitialComment(
      octokit as any,
      createMockContext({
        eventName: "pull_request",
        isPR: true,
        inputs: { useStickyComment: true },
      }),
      "default",
      DroidRunType.Review,
    );

    expect(updateComment).not.toHaveBeenCalled();
    expect(createComment).toHaveBeenCalledTimes(1);
    expect(result.id).toBe(456);
  });

  it("creates a combined marker before either review updates the comment", async () => {
    const createComment = mock(async (_params: unknown) => ({
      data: { id: 123 },
    }));
    await createInitialComment(
      { rest: { issues: { createComment } } } as any,
      createMockContext({ eventName: "pull_request", isPR: true }),
      "review_and_security",
      DroidRunType.Review,
    );
    expect(createComment).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.stringContaining(
          "<!-- factory-pr-issue-comment: run-type=droid-review-and-security -->",
        ),
      }),
    );
  });

  describe("with review check names", () => {
    const NAME = "Droid Review (ab12cd34)";
    const runType = createPrCommentMarker("issue-comment", DroidRunType.Review);
    function github(comments: Array<{ id: number; body: string }>) {
      const updateComment = mock(async (input: { comment_id: number }) => ({
        data: { id: input.comment_id },
      }));
      const createComment = mock(async (_input: { body: string }) => ({
        data: { id: 99 },
      }));
      const octokit = {
        rest: {
          issues: {
            listComments: async () => ({
              data: comments.map((comment) => ({
                ...comment,
                user: { id: 138933559 },
              })),
            }),
            updateComment,
            createComment,
          },
        },
      };
      return { octokit: octokit as any, updateComment, createComment };
    }
    const review = (octokit: any) =>
      createInitialComment(
        octokit,
        createMockContext({ eventName: "pull_request", isPR: true }),
        "default",
        DroidRunType.Review,
      );

    it("creates its own summary beside legacy and other-named ones, then reuses it", async () => {
      process.env.REVIEW_CHECK_NAME = NAME;
      const others = [
        { id: 1, body: `${SUMMARY_MARKER}\n\nLegacy\n\n${runType}` },
        {
          id: 2,
          body: `${summaryMarker("Droid Review (ffff0000)")}\n\nOther\n\n${runType}`,
        },
        { id: 3, body: `Droid is working…\n\n${runType}` },
      ];
      const first = github(others);
      await review(first.octokit);
      expect(first.updateComment).not.toHaveBeenCalled();
      const created = first.createComment.mock.calls[0]![0].body;
      expect(created).toContain(summaryMarker(NAME));

      const second = github([...others, { id: 4, body: created }]);
      await review(second.octokit);
      expect(second.createComment).not.toHaveBeenCalled();
      expect(second.updateComment).toHaveBeenCalledTimes(1);
      expect(second.updateComment.mock.calls[0]![0]).toMatchObject({
        comment_id: 4,
        body: expect.stringContaining(summaryMarker(NAME)),
      });
    });

    it("leaves a named summary alone without a name and adopts the legacy one", async () => {
      delete process.env.REVIEW_CHECK_NAME;
      const { octokit, updateComment, createComment } = github([
        { id: 1, body: `${summaryMarker(NAME)}\n\nNamed\n\n${runType}` },
        { id: 2, body: `${SUMMARY_MARKER}\n\nLegacy\n\n${runType}` },
      ]);
      await review(octokit);
      expect(createComment).not.toHaveBeenCalled();
      expect(updateComment).toHaveBeenCalledTimes(1);
      expect(updateComment.mock.calls[0]![0]).toMatchObject({ comment_id: 2 });
    });
  });

  describe("with summaries from different Droid Apps", () => {
    const PROD = { id: 138933559, login: "factory-droid[bot]", type: "Bot" };
    const DEV = { id: 138730140, login: "factory-droid-dev[bot]", type: "Bot" };
    const body = `${SUMMARY_MARKER}\n\nOld\n\n${createPrCommentMarker("issue-comment", DroidRunType.Review)}`;
    function github(
      authors: Array<typeof PROD>,
      viewer: string | Error = PROD.login,
    ) {
      const updateComment = mock(async (input: { comment_id: number }) => ({
        data: { id: input.comment_id },
      }));
      const createComment = mock(async (_input: { body: string }) => ({
        data: { id: 99 },
      }));
      const octokit = {
        rest: {
          issues: {
            listComments: async () => ({
              data: authors.map((user, index) => ({
                id: index + 1,
                user,
                body,
              })),
            }),
            updateComment,
            createComment,
          },
        },
        graphql: async () => {
          if (viewer instanceof Error) throw viewer;
          return { viewer: { login: viewer } };
        },
      };
      return { octokit, updateComment, createComment };
    }
    const review = (octokit: unknown) =>
      createInitialComment(
        octokit as any,
        createMockContext({ eventName: "pull_request", isPR: true }),
        "default",
        DroidRunType.Review,
      );

    it.each([
      ["DROID_BOT_LOGIN", true],
      ["the token's viewer", false],
    ])(
      "does not adopt the prod App's summary for a run that posts as another App (identity from %s)",
      async (_source, configured) => {
        if (configured) process.env.DROID_BOT_LOGIN = DEV.login;
        else delete process.env.DROID_BOT_LOGIN;
        const g = github([PROD], DEV.login);
        await review(g.octokit);
        expect(g.updateComment).not.toHaveBeenCalled();
        expect(g.createComment).toHaveBeenCalledTimes(1);
      },
    );

    it("adopts its own summary when another App's comes first", async () => {
      process.env.DROID_BOT_LOGIN = DEV.login;
      const g = github([PROD, DEV]);
      await review(g.octokit);
      expect(g.createComment).not.toHaveBeenCalled();
      expect(g.updateComment.mock.calls[0]![0]).toMatchObject({
        comment_id: 2,
      });
    });

    it.each([
      ["the prod App", PROD.login],
      ["unknown", new Error("Viewer unavailable")],
    ])(
      "keeps adopting the prod App's summary when the viewer is %s",
      async (_name, viewer) => {
        delete process.env.DROID_BOT_LOGIN;
        const g = github([PROD], viewer);
        await review(g.octokit);
        expect(g.createComment).not.toHaveBeenCalled();
        expect(g.updateComment.mock.calls[0]![0]).toMatchObject({
          comment_id: 1,
        });
      },
    );
  });
});
