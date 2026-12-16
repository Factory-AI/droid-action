import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import {
  identicalReviewDiffSkipReason,
  planIncrementalReview,
} from "../../src/core/review/incremental";
import { decodeReviewState } from "../../src/core/review/markers";
import * as render from "../../src/core/review/render";
import { ReviewOutputBudgetError } from "../../src/core/review/render";
import { parseDroidCommand } from "../../src/core/review/triggers/parse-command";
import type { ReviewRenderInput } from "../../src/core/review/render/types";
import { normalizeFinding } from "../../src/core/review/validated/finding";
import type { ReviewFinding } from "../../src/core/review/validated/types";
import {
  renderGitlabSummary,
  stateFinding,
} from "../../src/gitlab/operations/review-ux";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);

function overflowing(count = 120): ReviewRenderInput {
  const findings: ReviewFinding[] = Array.from({ length: count }, (_, i) => ({
    ...normalizeFinding({
      id: `f-out-${i}`,
      title: i === 0 ? "Tokens are logged in plain text" : `Large finding ${i}`,
      severity: i === 0 ? "P1" : "P2",
      category: i === 0 ? "security" : "correctness",
      security: i === 0,
      path: `src/module-${i}.ts`,
      line: 99,
      outside_diff: true,
      body: "x".repeat(3000),
    }),
    state: "open" as const,
  }));
  return {
    platform: "gitlab",
    state: "findings",
    head: HEAD,
    base: BASE,
    repositoryUrl: "https://gitlab.com/group/repo",
    findings,
    reviewState: { head: HEAD, findings: findings.map(stateFinding) },
  };
}

/** Lets the first `failures` summary renders throw, then calls through. */
function failFirst(failures: number) {
  const original = render.renderReviewSummary;
  let calls = 0;
  return spyOn(render, "renderReviewSummary").mockImplementation((input) => {
    if (calls++ < failures) throw new ReviewOutputBudgetError();
    return original(input);
  });
}

afterEach(() => mock.restore());

describe("GitLab failed summary when the review does not fit", () => {
  it("lists outside-diff findings and explains the size limit", () => {
    failFirst(1);
    const body = renderGitlabSummary(overflowing());
    expect(body).toContain("Droid couldn't finish this review.");
    expect(body).toContain(
      "The review summary is larger than GitLab allows in one comment.",
    );
    expect(body).not.toContain("Split the change into smaller MRs");
    expect(body).toContain("120 findings without an inline comment");
    expect(body).toContain("Tokens are logged in plain text");
    expect(decodeReviewState(body)?.findings).toHaveLength(120);
  });

  it("drops the findings list but keeps lifecycle fields when the list does not fit", () => {
    const spy = failFirst(2);
    const body = renderGitlabSummary(overflowing());
    expect(spy).toHaveBeenCalledTimes(3);
    expect(body).toContain(
      "The review summary is larger than GitLab allows in one comment.",
    );
    expect(body).not.toContain("without an inline comment");
    const state = decodeReviewState(body)!;
    expect(state.findings).toHaveLength(120);
    const security = state.findings.find((item) => item.id === "f-out-0");
    expect(security?.finding?.security).toBe(true);
    expect(security?.finding?.outside_diff).toBe(true);
  });

  it("keeps lifecycle and policy fields but no prose when nothing larger fits", () => {
    const spy = failFirst(3);
    const body = renderGitlabSummary(overflowing());
    expect(spy).toHaveBeenCalledTimes(4);
    const state = decodeReviewState(body)!;
    expect(state.findings).toHaveLength(120);
    const first = state.findings.find((item) => item.id === "f-out-0");
    expect(first?.finding?.title).toBe("Tokens are logged in plain text");
    expect(first?.finding?.path).toBe("src/module-0.ts");
    expect(first?.finding?.security).toBe(true);
    expect(first?.finding?.category).toBe("security");
    expect(first?.finding?.outside_diff).toBe(true);
    expect(first?.finding?.body).toBe("");
    expect(body).not.toContain("x".repeat(100));
  });

  it("keeps the size-limit explanation when many findings force the strongest compaction", () => {
    failFirst(1);
    const body = renderGitlabSummary(overflowing(150));
    expect(body).toContain(
      "The review summary is larger than GitLab allows in one comment.",
    );
    expect(body).not.toContain("Split the change into smaller MRs");
  });

  it("advertises a retry that is not skipped on the head it saved as reviewed", () => {
    failFirst(1);
    const body = renderGitlabSummary(overflowing());
    const advertised = [...body.matchAll(/Comment `(@droid [^`]+)` to retry/g)];
    expect(advertised).toHaveLength(1);
    const full = parseDroidCommand(advertised[0]![1]!)?.fullReview;
    const saved = decodeReviewState(body)!;
    expect(saved.head).toBe(HEAD);
    expect(
      planIncrementalReview({
        state: saved,
        head: HEAD,
        full,
        incremental: true,
      }).skipReason,
    ).toBeUndefined();
    expect(
      identicalReviewDiffSkipReason({
        full,
        incrementalUsed: false,
        empty: false,
        hash: "same",
        previousHash: "same",
        previousHead: HEAD,
      }),
    ).toBeUndefined();
  });

  it("rethrows errors that are not about size", () => {
    spyOn(render, "renderReviewSummary").mockImplementation(() => {
      throw new Error("boom");
    });
    expect(() => renderGitlabSummary(overflowing(1))).toThrow("boom");
  });
});
