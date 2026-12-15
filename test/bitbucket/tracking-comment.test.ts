import { describe, expect, it } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import {
  BITBUCKET_TRACKING_MARKER,
  buildTrackingCommentBody,
  findOwnTrackingComment,
} from "../../src/bitbucket/operations/tracking-comment";
import { REVIEW_ERROR_CODES } from "../../src/core/review/render/error-codes";

describe("buildTrackingCommentBody", () => {
  it("starts every state with the hidden marker and uses no raw HTML", () => {
    for (const state of ["running", "success", "failure"] as const) {
      const body = buildTrackingCommentBody({
        state,
        errorDetails: "boom",
        securityReviewRan: true,
        telemetry: { totalNumTurns: 2, pass1SessionId: "s1" },
      });
      expect(body.startsWith(`${BITBUCKET_TRACKING_MARKER}\n`)).toBe(true);
      // Bitbucket escapes HTML, so tags would render as literal text.
      expect(body).not.toMatch(/<\/?(details|summary|sub)>|<!--/);
    }
  });

  it("renders the running state with the build link and security flag", () => {
    expect(
      buildTrackingCommentBody({
        state: "running",
        pipelineUrl: "https://ci/1",
        securityReviewRan: true,
      }),
    ).toBe(
      [
        BITBUCKET_TRACKING_MARKER,
        "",
        "**Droid is reviewing this pull request...** ⏳",
        "",
        "Security review: enabled",
        "Build: https://ci/1",
        "",
      ].join("\n"),
    );
  });

  it("renders the final summary, counts, and telemetry", () => {
    const body = buildTrackingCommentBody({
      state: "success",
      review: {
        posted: 1,
        fallbackPosted: 2,
        failed: 1,
        skipped: 3,
        summaryBody: "Looks mostly fine.",
      },
      telemetry: {
        totalNumTurns: 12,
        totalDurationMs: 65_000,
        totalCostUsd: 0.5,
        pass1SessionId: "p1",
        pass2SessionId: "p2",
      },
    });
    expect(body).toContain("**Droid finished reviewing this pull request** ✅");
    expect(body).toContain("Looks mostly fine.");
    expect(body).toContain(
      "1 inline comment posted · 2 posted as regular comments (line outside the diff) · 1 could not be posted · 3 skipped",
    );
    expect(body).toMatch(/_12 turns · .+ · .+_/);
    expect(body).toContain("Droid sessions: pass 1 `p1`, pass 2 `p2`");
  });

  it("shows error details only on failure", () => {
    const failed = buildTrackingCommentBody({
      state: "failure",
      errorDetails: "pass 1 failed",
    });
    expect(failed).toContain("**Error details**\n\n```\npass 1 failed\n```");
    expect(
      buildTrackingCommentBody({
        state: "success",
        errorDetails: "pass 1 failed",
      }),
    ).not.toContain("pass 1 failed");
  });
});

describe("failure explanation", () => {
  it("explains a structured failure code above the raw details, with a pipeline retry", () => {
    const body = buildTrackingCommentBody({
      state: "failure",
      errorDetails: "droid exec pass 1 (candidates) failed",
      errorCode: "usage_limit",
    });
    const friendly =
      "A rate limit or usage quota stopped this review. Check your quota or wait for the limit to reset, then re-run the pipeline to retry.";
    expect(body).toContain(friendly);
    expect(body.indexOf(friendly)).toBeLessThan(
      body.indexOf("**Error details**"),
    );
    expect(body).not.toContain("@droid");
  });

  it("classifies the error text when no failure code was reported", () => {
    const body = buildTrackingCommentBody({
      state: "failure",
      errorDetails: "HTTP 401 Unauthorized",
    });
    expect(body).toContain("The Factory API key is missing or expired.");
    expect(body).not.toContain("@droid");
  });
});

describe("failure explanation in a hosted run", () => {
  const hostedFailure = (errorCode?: (typeof REVIEW_ERROR_CODES)[number]) =>
    buildTrackingCommentBody({
      state: "failure",
      hosted: true,
      errorDetails: "something went wrong",
      errorCode,
    });

  it.each([...REVIEW_ERROR_CODES, undefined])(
    "never tells the user to re-run a pipeline (%s)",
    (errorCode) => {
      const body = hostedFailure(errorCode);
      expect(body).not.toMatch(/pipeline/i);
      if (errorCode === "fork_secrets_unavailable") {
        expect(body).toContain("documented fork workflow");
      } else {
        expect(body).toMatch(/[Cc]omment `@droid review`/);
      }
    },
  );

  it("recommends a comment for an unexpected error", () => {
    expect(hostedFailure()).toContain(
      "An unexpected error stopped the review. Check the job details, then comment `@droid review` to retry.",
    );
  });

  const UNEXPECTED =
    "An unexpected error stopped the review. Check the job details, then comment `@droid review` to retry.";

  it("does not read a fork-named branch in a checkout error as missing fork credentials", () => {
    const body = buildTrackingCommentBody({
      state: "failure",
      hosted: true,
      errorDetails:
        "Branch fork-fix of alice-fork/web-app did not reach 0123456789abcdef0123456789abcdef01234567 within 60s.",
    });
    expect(body).toContain(UNEXPECTED);
    expect(body).not.toContain("fork workflow");
    expect(body).toContain("Branch fork-fix of alice-fork/web-app");
  });

  // Each variable is filled with text every prose pattern matches, so a
  // message that brought text sniffing back would get other guidance.
  const SCRIPT = fs.readFileSync(
    path.join(import.meta.dir, "../../bitbucket/run-review.sh"),
    "utf8",
  );
  const MATCHES_EVERY_PATTERN =
    "fork-401-429-403-output limit-too large-not found-timed out";
  const scriptFailures = [
    ...SCRIPT.matchAll(/\bfail "((?:[^"\\]|\\.)*)"/g),
  ].map(([, message]) => {
    let text = message!;
    while (/\$\{[^{}]*\}/.test(text))
      text = text.replace(/\$\{[^{}]*\}/g, MATCHES_EVERY_PATTERN);
    return text.replace(/\$[A-Za-z_?][A-Za-z0-9_]*/g, MATCHES_EVERY_PATTERN);
  });

  it("finds the script's failure messages", () => {
    expect(scriptFailures.length).toBeGreaterThan(20);
  });

  it.each(scriptFailures)(
    "shows the unexpected-error line for the script's message %p",
    (message) => {
      const body = buildTrackingCommentBody({
        state: "failure",
        hosted: true,
        errorDetails: message,
      });
      expect(body).toContain(UNEXPECTED);
    },
  );

  it("still classifies the error text when the run is not hosted", () => {
    expect(
      buildTrackingCommentBody({
        state: "failure",
        errorDetails: "Branch fork-fix of alice-fork/web-app did not reach x.",
      }),
    ).toContain("documented fork workflow");
  });

  it("keeps the pipeline retry when the run is not hosted", () => {
    expect(
      buildTrackingCommentBody({
        state: "failure",
        hosted: false,
        errorDetails: "something went wrong",
      }),
    ).toContain(
      "An unexpected error stopped the review. Check the job details, then re-run the pipeline to retry.",
    );
  });
});

describe("findOwnTrackingComment", () => {
  const body = buildTrackingCommentBody({ state: "running" });

  it("finds the top-level marker comment written by the job identity", () => {
    expect(
      findOwnTrackingComment(
        [
          { id: 1, body: "LGTM", parentId: null, authorId: "{me}" },
          { id: 2, body, parentId: null, authorId: "{ME}" },
        ],
        "{me}",
      )?.id,
    ).toBe(2);
  });

  it("ignores a marker comment written by someone else", () => {
    expect(
      findOwnTrackingComment(
        [{ id: 2, body, parentId: null, authorId: "mallory" }],
        "droid-bot",
      ),
    ).toBeUndefined();
  });

  it("reuses nothing when the job identity is unknown", () => {
    expect(
      findOwnTrackingComment(
        [{ id: 2, body, parentId: null, authorId: "droid-bot" }],
        null,
      ),
    ).toBeUndefined();
  });

  it("ignores replies and comments that only mention the marker inline", () => {
    expect(
      findOwnTrackingComment(
        [
          { id: 3, body, parentId: 2, authorId: "me" },
          {
            id: 4,
            body: `see ${BITBUCKET_TRACKING_MARKER} above`,
            parentId: null,
            authorId: "me",
          },
        ],
        "me",
      ),
    ).toBeUndefined();
  });
});
