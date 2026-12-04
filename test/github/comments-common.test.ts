import { afterEach, describe, expect, it } from "bun:test";
import {
  appendPrCommentMarker,
  COMBINED_REVIEW_COMMENT_RUN_TYPE,
  createBranchLink,
  createCommentBody,
  createJobRunLink,
  createPrCommentMarker,
  parsePrCommentKind,
  prepareDroidCommentBody,
  prepareDroidTrackingCommentBody,
  readPrCommentRunType,
} from "../../src/github/operations/comments/common";
import { GITHUB_SERVER_URL } from "../../src/github/api/config";
import {
  decodeReviewState,
  encodeReviewState,
  summaryMarker,
} from "../../src/core/review/markers";
import { DroidRunType } from "../../src/run-type";

describe("comments common helpers", () => {
  afterEach(() => {
    delete process.env.REVIEW_JOB_URL;
  });

  it("creates a job run link using the configured GitHub server", () => {
    const link = createJobRunLink("factory", "droid", "12345");

    expect(link).toBe(
      `[View job](${GITHUB_SERVER_URL}/factory/droid/actions/runs/12345)`,
    );
  });

  it("links the job at REVIEW_JOB_URL when the caller names one", () => {
    process.env.REVIEW_JOB_URL = "https://app.factory.ai/sessions/s1";

    expect(createJobRunLink("factory", "droid", "12345")).toBe(
      "[View job](https://app.factory.ai/sessions/s1)",
    );
  });

  it("creates an optional branch link that starts on a new line", () => {
    const branchLink = createBranchLink("factory", "droid", "feature/refactor");

    expect(branchLink).toBe(
      `\n[View branch](${GITHUB_SERVER_URL}/factory/droid/tree/feature/refactor)`,
    );
  });

  it("builds the initial comment body with spinner, job link, and optional branch", () => {
    const jobLink = createJobRunLink("factory", "droid", "run-789");
    const branchLink = createBranchLink("factory", "droid", "cleanup");

    const body = createCommentBody(jobLink, branchLink);

    expect(body).toContain("Droid is working…");
    expect(body).toContain(jobLink);
    expect(body).toContain(branchLink);
    expect(body.startsWith("Droid is working…")).toBe(true);
  });

  it("builds a comment body without a branch link when omitted", () => {
    const jobLink = createJobRunLink("factory", "droid", "run-101");
    const body = createCommentBody(jobLink);

    expect(body).toContain(jobLink);
    expect(body).not.toContain("View branch");
  });

  it("adds the run type marker to PR validation tracking comments", () => {
    const jobLink = createJobRunLink("factory", "droid", "run-102");
    const defaultMarker = createPrCommentMarker(
      "issue-comment",
      DroidRunType.Default,
    );
    const reviewMarker = createPrCommentMarker(
      "issue-comment",
      DroidRunType.Review,
    );
    const securityReviewMarker = createPrCommentMarker(
      "issue-comment",
      DroidRunType.SecurityReview,
    );
    const securityScanMarker = createPrCommentMarker(
      "issue-comment",
      DroidRunType.SecurityScan,
    );

    expect(defaultMarker).toBe(
      "<!-- factory-pr-issue-comment: run-type=droid-default -->",
    );
    expect(reviewMarker).toBe(
      "<!-- factory-pr-issue-comment: run-type=droid-review -->",
    );
    expect(securityReviewMarker).toBe(
      "<!-- factory-pr-issue-comment: run-type=droid-security-review -->",
    );
    expect(securityScanMarker).toBe(
      "<!-- factory-pr-issue-comment: run-type=droid-security-scan -->",
    );
    expect(
      createCommentBody(jobLink, "", "default", DroidRunType.Default),
    ).toEndWith(defaultMarker);
    expect(
      createCommentBody(jobLink, "", "default", DroidRunType.Review),
    ).toEndWith(reviewMarker);
    expect(
      createCommentBody(jobLink, "", "security", DroidRunType.SecurityReview),
    ).toEndWith(securityReviewMarker);
    expect(
      createCommentBody(jobLink, "", "security", DroidRunType.SecurityScan),
    ).toEndWith(securityScanMarker);
    expect(createCommentBody(jobLink)).not.toContain("factory-pr-");
  });

  it("restores the PR validation marker after sanitizing comment updates", () => {
    const marker = createPrCommentMarker(
      "issue-comment",
      DroidRunType.SecurityReview,
    );
    const body = prepareDroidCommentBody(
      `Review complete\n\n${marker}`,
      DroidRunType.SecurityReview,
    );

    expect(body).toBe(`Review complete\n\n${marker}`);
    expect(
      appendPrCommentMarker(body, "issue-comment", DroidRunType.SecurityReview),
    ).toBe(body);
  });

  it("creates a distinct marker for inline review comments", () => {
    const marker = createPrCommentMarker(
      "inline-comment",
      DroidRunType.SecurityReview,
    );

    expect(marker).toBe(
      "<!-- factory-pr-inline-comment: run-type=droid-security-review -->",
    );
    expect(
      prepareDroidCommentBody(
        `[P1] [security] Finding\n\nDetails\n\n${marker}`,
        DroidRunType.SecurityReview,
        "inline-comment",
      ),
    ).toBe(`[P1] [security] Finding\n\nDetails\n\n${marker}`);
  });

  it("parses only known PR comment kinds", () => {
    expect(parsePrCommentKind("issue-comment")).toBe("issue-comment");
    expect(parsePrCommentKind("inline-comment")).toBe("inline-comment");
    expect(parsePrCommentKind("review")).toBeUndefined();
  });

  it("marks a combined tracking comment without changing execution identity", () => {
    const body = createCommentBody(
      "job",
      "",
      "review_and_security",
      DroidRunType.Review,
    );
    expect(body).toEndWith(
      "<!-- factory-pr-issue-comment: run-type=droid-review-and-security -->",
    );
  });

  it.each([
    [DroidRunType.Review, DroidRunType.SecurityReview],
    [DroidRunType.SecurityReview, DroidRunType.Review],
    [DroidRunType.Default, DroidRunType.SecurityReview],
    [DroidRunType.SecurityReview, DroidRunType.Default],
    [COMBINED_REVIEW_COMMENT_RUN_TYPE, DroidRunType.Review],
    [COMBINED_REVIEW_COMMENT_RUN_TYPE, DroidRunType.SecurityReview],
  ] as const)("merges stored %s with current %s", (previous, current) => {
    const body = prepareDroidTrackingCommentBody(
      "New progress",
      createPrCommentMarker("issue-comment", previous),
      current,
    );
    expect(body).toBe(
      "New progress\n\n<!-- factory-pr-issue-comment: run-type=droid-review-and-security -->",
    );
  });

  it("ignores classification supplied in replacement content", () => {
    const body = prepareDroidTrackingCommentBody(
      `Model output\n\n${createPrCommentMarker("issue-comment", COMBINED_REVIEW_COMMENT_RUN_TYPE)}`,
      createPrCommentMarker("issue-comment", DroidRunType.Review),
      DroidRunType.Review,
    );
    expect(body).toBe(
      "Model output\n\n<!-- factory-pr-issue-comment: run-type=droid-review -->",
    );
  });

  it("reads only supported markers for the requested comment surface", () => {
    expect(
      readPrCommentRunType(
        "<!-- factory-pr-issue-comment: run-type=unknown -->",
        "issue-comment",
      ),
    ).toBeUndefined();
    expect(
      readPrCommentRunType(
        createPrCommentMarker("inline-comment", DroidRunType.SecurityReview),
        "issue-comment",
      ),
    ).toBeUndefined();
    expect(
      readPrCommentRunType(
        [
          createPrCommentMarker("issue-comment", DroidRunType.SecurityReview),
          createPrCommentMarker("issue-comment", DroidRunType.Review),
        ].join("\n"),
        "issue-comment",
      ),
    ).toBe(DroidRunType.Review);
    expect(
      readPrCommentRunType(
        `\`\`\`html\n${createPrCommentMarker("issue-comment", DroidRunType.SecurityReview)}\n\`\`\``,
        "issue-comment",
      ),
    ).toBeUndefined();
  });

  it("does not combine inline findings using model-provided markers", () => {
    expect(
      prepareDroidCommentBody(
        `Finding\n\n${createPrCommentMarker("inline-comment", DroidRunType.SecurityReview)}`,
        DroidRunType.Review,
        "inline-comment",
      ),
    ).toBe(
      "Finding\n\n<!-- factory-pr-inline-comment: run-type=droid-review -->",
    );
  });

  it("keeps a named summary's marker and state when the model updates progress", () => {
    const marker = summaryMarker("Droid Review (ab12cd34)");
    const state = {
      head: "a".repeat(40),
      findings: [{ id: "f-1", sev: "P1" as const, state: "open" as const }],
    };
    const body = prepareDroidTrackingCommentBody(
      "Droid is working…",
      `${marker}\n${encodeReviewState(state)}\n\nOld progress`,
      DroidRunType.Review,
    );
    expect(body.startsWith(`${marker}\n\n`)).toBe(true);
    expect(decodeReviewState(body)).toEqual(state);
    expect(body).not.toContain("Old progress");
  });
});
