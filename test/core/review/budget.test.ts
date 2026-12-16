import { describe, expect, it } from "bun:test";
import {
  MAX_INLINE_OUTPUT_BYTES,
  MAX_REVIEW_OUTPUT_BYTES,
  ReviewOutputBudgetError,
  outputBytes,
  renderCheckRun,
  renderInlineComment,
  renderReviewBody,
  renderReviewSummary,
  renderReviewStateNote,
  renderSecurityReport,
  renderStepSummary,
  validateRenderedMarkdown,
  type ReviewRenderInput,
} from "../../../src/core/review/render";
import { fitReviewOutput } from "../../../src/core/review/render/budget";
import { normalizeFinding } from "../../../src/core/review/validated/finding";
import {
  decodeFindingMarker,
  decodeReviewState,
  decodeSeverityMarker,
  encodeReviewState,
  SUMMARY_MARKER,
  type ReviewState,
} from "../../../src/core/review/markers";

function oversizedReview(): ReviewRenderInput {
  const finding = normalizeFinding({
    id: "f-real",
    title: "A verified security defect",
    path: "src/a.ts",
    line: 10,
    severity: "P1",
    security: true,
    securitySeverity: "high",
    body: "🛡️".repeat(30000),
    why: "why ".repeat(20000),
    verification: "verified ".repeat(15000),
    agent_prompt: "untrusted ".repeat(20000),
  });
  finding.threadUrl = "https://github.com/example/repo/pull/42#discussion_r123";
  return {
    state: "findings",
    head: "abcdef0123456789abcdef0123456789abcdef0123",
    findings: [finding],
    candidatesConsidered: 3,
    postedCount: 1,
    dropped: [
      { index: 1, path: "b.ts", reason: "existing guard ".repeat(10000) },
      { index: 2, path: "c.ts", reason: "duplicate ".repeat(10000) },
    ],
    showDroppedFindings: true,
    summary: {
      body: "risk ".repeat(30000),
      whatChanged: "changes ".repeat(30000),
      filesReviewed: 3,
    },
    reviewState: {
      head: "abcdef0123456789abcdef0123456789abcdef0123",
      paused: true,
      autoRunCount: 7,
      findings: [
        {
          id: finding.id,
          sev: finding.severity,
          state: "open",
          threadId: "PRRT_real",
          thread: 123,
          url: finding.threadUrl,
          finding,
        },
      ],
    },
  };
}
describe("automatic renderer output budgets", () => {
  it("drops optional evidence only at the last stage while preserving all lifecycle identities", () => {
    const input = oversizedReview();
    const finding = input.findings![0]!;
    finding.cwe = "CWE-79";
    finding.also_at = [{ path: "src/related.ts", line: 20 }];
    finding.source_guideline = { path: "AGENTS.md", line: 1 };
    finding.state = "open";
    finding.isNew = false;
    finding.threadId = 123;
    finding.pendingThreadAction = "reopen";
    const state = input.reviewState!;
    input.head = "a".repeat(40);
    state.head = input.head;
    state.base = "1234567";
    state.diffHash = "trusted-diff";
    state.securityReviewedHead = input.head;
    const entry = state.findings[0]!;
    state.findings.push(
      {
        ...entry,
        id: "f-resolved",
        state: "resolved",
        finding: {
          ...finding,
          id: "f-resolved",
          state: "resolved",
          fixedIn: "1234567",
          pendingThreadAction: "resolve",
        },
      },
      {
        ...entry,
        id: "f-dismissed",
        state: "dismissed",
        finding: { ...finding, id: "f-dismissed", state: "dismissed" },
      },
    );
    const original = structuredClone(input);
    const attempted: ReviewRenderInput[] = [];
    const body = fitReviewOutput(input, (compact) => {
      attempted.push(compact);
      const hasEvidence = compact.findings?.some(
        (item) =>
          item.why ||
          item.verification ||
          item.cwe ||
          item.also_at.length ||
          item.source_guideline,
      );
      return hasEvidence
        ? "x".repeat(MAX_REVIEW_OUTPUT_BYTES + 1)
        : renderReviewStateNote(compact.reviewState);
    });
    expect(attempted).toHaveLength(5);
    expect(attempted.slice(0, 4).every((item) => item.findings?.[0]?.why)).toBe(
      true,
    );
    const final = attempted[4]!;
    expect(final.findings).toHaveLength(1);
    expect(final.findings![0]).toMatchObject({
      id: finding.id,
      title: finding.title,
      path: finding.path,
      line: finding.line,
      severity: "P1",
      securitySeverity: "high",
      state: "open",
      isNew: false,
      threadId: 123,
      threadUrl: finding.threadUrl,
      pendingThreadAction: "reopen",
      why: "",
      verification: "",
      also_at: [],
    });
    expect(final.findings![0]!.cwe).toBeUndefined();
    expect(final.findings![0]!.source_guideline).toBeUndefined();
    expect(outputBytes(body)).toBeLessThanOrEqual(MAX_REVIEW_OUTPUT_BYTES);
    const decoded = decodeReviewState(body)!;
    expect(decoded).toMatchObject({
      head: state.head,
      base: state.base,
      diffHash: state.diffHash,
      securityReviewedHead: input.head,
      paused: true,
      autoRunCount: 7,
    });
    expect(decoded.findings.map((item) => [item.id, item.state])).toEqual([
      ["f-real", "open"],
      ["f-resolved", "resolved"],
      ["f-dismissed", "dismissed"],
    ]);
    for (const item of decoded.findings) {
      expect(item).toMatchObject({
        threadId: "PRRT_real",
        thread: 123,
        url: finding.threadUrl,
        finding: { cwe: "CWE-79", securitySeverity: "high", threadId: 123 },
      });
    }
    expect(decoded.findings[0]!.finding?.pendingThreadAction).toBe("reopen");
    expect(decoded.findings[1]!.finding?.pendingThreadAction).toBe("resolve");
    expect(decoded.findings[1]!.finding?.fixedIn).toBe("1234567");
    expect(input).toEqual(original);
  });
  it("publishes all 70 ordinary findings and persisted state when optional context overflows", () => {
    const head = "a".repeat(40);
    const findings = Array.from({ length: 70 }, (_, index) => {
      const finding = normalizeFinding({
        id: `f-${index}`,
        title: `Verified finding ${index}`,
        path: `src/file-${index}.ts`,
        line: index + 1,
        severity: "P1",
        body: "Required check is missing.",
        why: "Context-only evidence. ".repeat(30),
        verification: "Context-only verification. ".repeat(30),
      });
      finding.threadId = index + 1;
      finding.threadUrl = `https://github.com/example/repo/pull/42#discussion_r${index + 1}`;
      return finding;
    });
    const state: ReviewState = {
      head,
      paused: true,
      autoRunCount: 7,
      findings: findings.map(
        (finding, index): ReviewState["findings"][number] => ({
          id: finding.id,
          sev: finding.severity,
          state: "open",
          threadId: `PRRT_${index + 1}`,
          thread: index + 1,
          url: finding.threadUrl,
          finding,
        }),
      ),
    };
    const input: ReviewRenderInput = {
      state: "findings",
      head,
      repositoryUrl: "https://github.com/example/repo",
      includeAgentPrompts: false,
      findings,
      reviewState: state,
    };
    const original = structuredClone(input);
    const essential = renderReviewSummary({
      ...input,
      sections: ["verdict", "findings"],
    });
    expect(outputBytes(essential)).toBeLessThanOrEqual(MAX_REVIEW_OUTPUT_BYTES);
    const body = renderReviewSummary(input);
    expect(outputBytes(body)).toBeLessThanOrEqual(MAX_REVIEW_OUTPUT_BYTES);
    expect(body).toContain("70 open findings");
    expect(body).not.toContain("Finding context:");
    expect(body).not.toContain("Some optional review context was shortened");
    expect(validateRenderedMarkdown(body)).toEqual([]);
    const decoded = decodeReviewState(body)!;
    expect(decoded.findings.map((item) => item.id)).toEqual(
      findings.map((finding) => finding.id),
    );
    expect(decoded.findings.every((item) => item.state === "open")).toBe(true);
    expect(decoded.findings.map((item) => item.threadId)).toEqual(
      state.findings.map((item) => item.threadId),
    );
    expect(decoded.findings.map((item) => item.thread)).toEqual(
      state.findings.map((item) => item.thread),
    );
    expect(decoded.findings.map((item) => item.url)).toEqual(
      state.findings.map((item) => item.url),
    );
    expect(decoded.paused).toBe(true);
    expect(decoded.autoRunCount).toBe(7);
    expect(input).toEqual(original);
  });
  it("compacts hidden state without visible footers or lost essential metadata", () => {
    const input = oversizedReview();
    const state: ReviewState = {
      ...input.reviewState!,
      base: "1234567",
      reviewed: ["7654321"],
      depth: "deep",
      diffHash: "trusted-diff",
    };
    state.findings[0]!.commentId = 123;
    state.findings[0]!.path = "src/a.ts";
    state.findings[0]!.line = 10;
    state.findings[0]!.body = "Large legacy snapshot. ".repeat(10000);
    const body = renderReviewStateNote(state);
    expect(outputBytes(body)).toBeLessThanOrEqual(MAX_REVIEW_OUTPUT_BYTES);
    expect(body.replace(/<!--[\s\S]*?-->/g, "").trim()).toBe("");
    expect(body).not.toContain("Some optional review context");
    const decoded = decodeReviewState(body)!;
    expect(decoded).toMatchObject({
      head: state.head,
      base: state.base,
      reviewed: state.reviewed,
      depth: state.depth,
      diffHash: state.diffHash,
      paused: true,
      autoRunCount: 7,
    });
    expect(decoded.findings[0]).toMatchObject({
      id: "f-real",
      sev: "P1",
      state: "open",
      threadId: "PRRT_real",
      thread: 123,
      commentId: 123,
      path: "src/a.ts",
      line: 10,
      url: state.findings[0]!.url,
      finding: { securitySeverity: "high" },
    });
    expect(renderReviewStateNote()).toBe(SUMMARY_MARKER);
    expect(state.findings[0]!.body!.length).toBeGreaterThan(100000);
  });
  it("refuses to truncate essential identities in hidden state notes", () => {
    const state = oversizedReview().reviewState!;
    state.findings[0]!.finding!.id = "essential-id".repeat(10000);
    expect(() => renderReviewStateNote(state)).toThrow(ReviewOutputBudgetError);
  });
  it("bounds large visible/hidden summaries without losing finding identity or lifecycle state", () => {
    const input = oversizedReview();
    for (const render of [
      renderReviewSummary,
      renderStepSummary,
      renderSecurityReport,
      renderReviewBody,
    ]) {
      const body = render(input);
      expect(outputBytes(body)).toBeLessThanOrEqual(MAX_REVIEW_OUTPUT_BYTES);
      expect(validateRenderedMarkdown(body)).toEqual([]);
    }
    const summary = renderReviewSummary(input);
    const state = decodeReviewState(summary);
    expect(state?.findings.map((f) => f.id)).toEqual(["f-real"]);
    expect(state?.findings[0]?.threadId).toBe("PRRT_real");
    expect(state?.findings[0]?.thread).toBe(123);
    expect(state?.findings[0]?.finding?.securitySeverity).toBe("high");
    expect(state?.paused).toBe(true);
    expect(state?.autoRunCount).toBe(7);
    expect(summary).toContain("#discussion_r123");
    expect(summary).not.toContain("3 considered → 1 posted · 2 dropped");
    expect(summary).toContain("Some optional review context was shortened");
  });
  it("never publishes a truncated suggestion, including multibyte/code-fence content", () => {
    const input = oversizedReview();
    const finding = input.findings![0]!;
    const replacement = `    // COMPLETE_REPLACEMENT_START\n${"x".repeat(100000)}\n`;
    const body = renderInlineComment({ ...finding, suggestion: replacement });
    expect(outputBytes(body)).toBeLessThanOrEqual(MAX_INLINE_OUTPUT_BYTES);
    expect(body).not.toContain("~~~suggestion");
    expect(body).not.toContain("COMPLETE_REPLACEMENT_START");
    expect(body).toContain("No partial suggestion was posted");
    expect(decodeFindingMarker(body)?.id).toBe("f-real");
    expect(validateRenderedMarkdown(body)).toEqual([]);
  });
  it("bounds check output and preserves its machine counts", () => {
    const output = renderCheckRun({
      ...oversizedReview(),
      steps: [{ name: "stage ".repeat(30000), status: "completed" }],
    });
    expect(output.title.length).toBeLessThanOrEqual(255);
    expect(outputBytes(output.summary)).toBeLessThanOrEqual(
      MAX_REVIEW_OUTPUT_BYTES,
    );
    expect(outputBytes(output.text)).toBeLessThanOrEqual(
      MAX_REVIEW_OUTPUT_BYTES,
    );
    expect(decodeSeverityMarker(output.text)).toEqual({
      p0: 0,
      p1: 1,
      p2: 0,
      security: 1,
    });
  });
  it("fails safely if essential identities cannot fit instead of dropping them", () => {
    const input = oversizedReview();
    input.reviewState!.findings[0]!.finding!.id = "essential-id".repeat(10000);
    expect(() => renderReviewSummary(input)).toThrow(ReviewOutputBudgetError);
    expect(() => renderReviewSummary(input)).toThrow(
      "no truncated state was published",
    );
  });

  it("preserves threadless dismissals through final-stage compaction", () => {
    const dismissed = {
      id: "f-dismissed-summary",
      sev: "P1" as const,
      state: "dismissed" as const,
      finding: normalizeFinding({
        id: "f-dismissed-summary",
        title: "Summary-only dismissed finding",
        path: "src/summary.ts",
        line: null,
        outside_diff: true,
        body: "Already dismissed by user.",
        state: "dismissed",
      }),
    };
    const threadlessResolved = Array.from({ length: 15 }, (_, i) => ({
      id: `f-res-threadless-${i}`,
      sev: "P2" as const,
      state: "resolved" as const,
      finding: normalizeFinding({
        id: `f-res-threadless-${i}`,
        title: `Threadless resolved ${i}`,
        path: `src/r-${i}.ts`,
        line: null,
        outside_diff: true,
        body: "Resolved earlier.",
        state: "resolved",
        fixedIn: "1234567",
      }),
    }));
    const open = Array.from({ length: 4 }, (_, i) =>
      normalizeFinding({
        id: `f-open-${i}`,
        title: `Open finding ${i}`,
        path: `src/o-${i}.ts`,
        line: i + 1,
        body: "Still open.",
      }),
    );
    const reviewState = {
      head: "a".repeat(40),
      findings: [
        dismissed,
        ...threadlessResolved,
        ...open.map((f) => ({
          id: f.id,
          sev: f.severity,
          state: "open" as const,
          finding: f,
        })),
      ],
    };
    const input: ReviewRenderInput = {
      state: "findings",
      head: "a".repeat(40),
      findings: open,
      reviewState,
    };
    const fullClosedBytes = outputBytes(encodeReviewState(reviewState));
    expect(fullClosedBytes).toBeLessThan(32 * 1024);
    const budget = fullClosedBytes - 500;
    const fitted = fitReviewOutput(
      input,
      (candidate) => encodeReviewState(candidate.reviewState!),
      "",
      budget,
    );
    expect(outputBytes(fitted)).toBeLessThanOrEqual(budget);
    const decoded = decodeReviewState(fitted)!;
    const keptDismissed = decoded.findings.find(
      (f) => f.id === "f-dismissed-summary",
    );
    expect(keptDismissed?.state).toBe("dismissed");
    for (const f of open) {
      expect(decoded.findings.some((item) => item.id === f.id)).toBe(true);
    }
  });

  it("compacts a 100-finding review carrying CWE and guideline metadata within the output budget", () => {
    const head = "a".repeat(40);
    const findings = Array.from({ length: 100 }, (_, i) =>
      normalizeFinding({
        id: `f-ev-${i}`,
        title: `Evidence finding ${i}`,
        path: `src/mod-${i}.ts`,
        line: i + 1,
        severity: "P1",
        security: true,
        securitySeverity: "high",
        cwe: "CWE-79",
        source_guideline: { path: "AGENTS.md", line: 12 },
        body: `Detailed explanation for finding ${i}. `.repeat(4),
        why: `Why ${i}. `.repeat(4),
        verification: `Verified ${i}. `.repeat(4),
        agent_prompt: `Prompt ${i}. `.repeat(4),
        threadId: `PRRT_${i}`,
        threadUrl: `https://github.com/o/r/pull/1#discussion_r${i}`,
      }),
    );
    const input: ReviewRenderInput = {
      state: "findings",
      head,
      findings,
      reviewState: {
        head,
        findings: findings.map((finding) => ({
          id: finding.id,
          sev: finding.severity,
          state: "open" as const,
          threadId: String(finding.threadId),
          thread: String(finding.threadId),
          url: finding.threadUrl,
          finding,
        })),
      },
    };
    const body = renderReviewSummary(input);
    expect(outputBytes(body)).toBeLessThanOrEqual(MAX_REVIEW_OUTPUT_BYTES);
    const decoded = decodeReviewState(body)!;
    expect(decoded.findings).toHaveLength(100);
    for (let i = 0; i < 100; i++) {
      expect(decoded.findings[i]!.id).toBe(`f-ev-${i}`);
      expect(decoded.findings[i]!.finding?.cwe).toBe("CWE-79");
      expect(decoded.findings[i]!.finding?.source_guideline).toEqual({
        path: "AGENTS.md",
        line: 12,
      });
    }
  });

  it("deduplicates matching outer and nested thread metadata in compact open records for GitLab and GitHub", () => {
    const gitlabFinding = {
      ...normalizeFinding({
        id: "f-gl",
        title: "GitLab finding",
        path: "src/gl.ts",
        line: 4,
        body: "",
      }),
      why: "",
      verification: "",
      agent_prompt: "",
      threadId: "disc-abc",
      threadUrl: "https://gitlab.example/g/p/-/merge_requests/1#note_42",
    };
    const githubFinding = {
      ...normalizeFinding({
        id: "f-gh",
        title: "GitHub finding",
        path: "src/gh.ts",
        line: 8,
        body: "",
      }),
      why: "",
      verification: "",
      agent_prompt: "",
      threadId: 99,
      threadUrl: "https://github.com/o/r/pull/1#discussion_r99",
    };
    const encoded = encodeReviewState({
      head: "a".repeat(40),
      findings: [
        {
          id: "f-gl",
          sev: "P1",
          state: "open",
          threadId: "disc-abc",
          thread: "disc-abc",
          url: "https://gitlab.example/g/p/-/merge_requests/1#note_42",
          finding: gitlabFinding,
        },
        {
          id: "f-gh",
          sev: "P1",
          state: "open",
          threadId: "PRRT_99",
          thread: 99,
          commentId: 99,
          url: "https://github.com/o/r/pull/1#discussion_r99",
          finding: githubFinding,
        },
      ],
    });
    // Matching outer values are not repeated inside nested finding or duplicate outer thread.
    expect(encoded.match(/disc-abc/g)).toHaveLength(1);
    expect(encoded.match(/merge_requests\/1#note_42/g)).toHaveLength(1);
    expect(encoded.match(/discussion_r99/g)).toHaveLength(1);
    expect(encoded).not.toContain('"threadUrl"');
    const decoded = decodeReviewState(encoded)!;
    expect(decoded.findings[0]).toMatchObject({
      id: "f-gl",
      threadId: "disc-abc",
      url: "https://gitlab.example/g/p/-/merge_requests/1#note_42",
      finding: {
        threadId: "disc-abc",
        threadUrl: "https://gitlab.example/g/p/-/merge_requests/1#note_42",
      },
    });
    expect(decoded.findings[1]).toMatchObject({
      id: "f-gh",
      threadId: "PRRT_99",
      thread: 99,
      commentId: 99,
      url: "https://github.com/o/r/pull/1#discussion_r99",
      finding: {
        threadId: 99,
        threadUrl: "https://github.com/o/r/pull/1#discussion_r99",
      },
    });
  });

  it("keeps compact open records compact across decode and re-encode during pause/resume", () => {
    const head = "a".repeat(40);
    const findings = Array.from({ length: 100 }, (_, i) =>
      normalizeFinding({
        id: `f-pause-${i}`,
        title: `Pause finding ${i}`,
        path: `src/pause-${i}.ts`,
        line: i + 1,
        severity: "P1",
        body: `Detailed explanation for pause finding ${i}. `.repeat(4),
        why: `Why ${i}. `.repeat(4),
        verification: `Verified ${i}. `.repeat(4),
        agent_prompt: `Prompt ${i}. `.repeat(4),
        threadId: `PRRT_${i}`,
        threadUrl: `https://github.com/o/r/pull/1#discussion_r${i}`,
      }),
    );
    const summary = renderReviewSummary({
      state: "findings",
      head,
      findings,
      reviewState: {
        head,
        findings: findings.map((f) => ({
          id: f.id,
          sev: f.severity,
          state: "open" as const,
          threadId: String(f.threadId),
          thread: String(f.threadId),
          url: f.threadUrl,
          finding: f,
        })),
      },
    });
    expect(outputBytes(summary)).toBeLessThanOrEqual(MAX_REVIEW_OUTPUT_BYTES);
    const decoded = decodeReviewState(summary)!;
    expect(decoded.findings).toHaveLength(100);
    const reencoded = encodeReviewState({ ...decoded, paused: true });
    const pausedSummary = summary.replace(
      /<!-- droid-review-state:v1 [\s\S]*? -->/,
      reencoded,
    );
    expect(outputBytes(pausedSummary)).toBeLessThanOrEqual(
      MAX_REVIEW_OUTPUT_BYTES + 32,
    );
    const decodedPaused = decodeReviewState(pausedSummary)!;
    expect(decodedPaused.paused).toBe(true);
    expect(decodedPaused.findings.map((item) => item.id)).toEqual(
      findings.map((f) => f.id),
    );
  });
});
