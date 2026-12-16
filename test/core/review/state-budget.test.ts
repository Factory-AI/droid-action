import { describe, expect, it } from "bun:test";
import shape from "../../fixtures/review-state-long-pr-shape.json";
import shapeA from "../../fixtures/review-state-long-pr-shape-a.json";
import shapeB from "../../fixtures/review-state-long-pr-shape-b.json";
import {
  decodeReviewState,
  encodeReviewState,
  MAX_CLOSED_STATE_BYTES,
  type ReviewState,
  type ReviewStateFinding,
} from "../../../src/core/review/markers";
import {
  MAX_REVIEW_OUTPUT_BYTES,
  outputBytes,
  renderReviewStateNote,
  renderReviewSummary,
  renderStepSummary,
  ReviewOutputBudgetError,
  validateRenderedMarkdown,
  type ReviewRenderInput,
} from "../../../src/core/review/render";
import {
  contextShortened,
  fitReviewOutput,
  truncateReviewText,
} from "../../../src/core/review/render/budget";
import { normalizeFinding } from "../../../src/core/review/validated/finding";
import {
  planIncrementalReview,
  reconcileFindings,
} from "../../../src/core/review/incremental";
import { parseDroidCommand } from "../../../src/core/review/triggers/parse-command";
import { stateFindings } from "../../../src/github/operations/review-lifecycle";
import type { ReviewFinding } from "../../../src/core/review/validated/types";

const HEAD = "3".repeat(40);
const text = (length: number, seed: string) =>
  `${seed} `.repeat(Math.ceil(length / (seed.length + 1))).slice(0, length);
const url = (n: number) =>
  `https://github.com/example/repo/pull/7#discussion_r${4619948510 + n}`;

type StateShape = {
  reviewed: number;
  autoRunCount: number;
  findings: Array<{
    state: string;
    sev: string;
    id: number;
    title: number;
    body: number;
    prompt?: number;
    path: number;
    line: number | null;
    cat: string;
    security?: boolean;
    side: string;
    outside: boolean;
    fixedIn: boolean;
    pending: string | null;
    thread: boolean;
  }>;
};

/** Rebuilds a real review state: same counts, states, field lengths, and thread fields. */
function stateFromShape(source: StateShape): ReviewState {
  const findings: ReviewStateFinding[] = source.findings.map((item, i) => {
    const id = `f-${i}-${"x".repeat(Math.max(0, item.id - 3 - String(i).length))}`;
    const finding: ReviewFinding = {
      ...normalizeFinding({
        id,
        title: text(item.title, `Title${i}`),
        severity: item.sev,
        category: item.cat,
        security: item.security === true,
        path: text(item.path, `src/p${i}`).replace(/ /g, "_"),
        line: item.line,
        side: item.side,
        body: text(item.body, `Body${i}`),
        ...(item.prompt
          ? { agent_prompt: text(item.prompt, `Prompt${i}`) }
          : {}),
        outside_diff: item.outside,
      }),
      state: item.state as ReviewFinding["state"],
      isNew: false,
      ...(item.thread
        ? { threadUrl: url(i), threadId: `PRRT_kwDOM5mLFc65K${i}` }
        : {}),
      ...(item.fixedIn ? { fixedIn: "a".repeat(40) } : {}),
      ...(item.pending === "resolve"
        ? { pendingThreadAction: "resolve" as const, fixedIn: "a".repeat(40) }
        : {}),
    };
    return {
      id,
      sev: item.sev as ReviewStateFinding["sev"],
      state: item.state as ReviewStateFinding["state"],
      finding,
      ...(item.thread
        ? {
            thread: `PRRT_kwDOM5mLFc65K${i}`,
            threadId: `PRRT_kwDOM5mLFc65K${i}`,
            commentId: 4619948510 + i,
            url: url(i),
          }
        : {}),
    };
  });
  return {
    head: "1".repeat(40),
    base: "2".repeat(40),
    diffHash: "d".repeat(64),
    reviewed: Array.from({ length: source.reviewed }, (_, i) =>
      String(i).repeat(40).slice(0, 40),
    ),
    autoRunCount: source.autoRunCount,
    findings,
  };
}

function longPrState(): ReviewState {
  return stateFromShape(shape);
}

/** A later round like the one that failed: 13 new findings, a P1 and a P2 outside the diff. */
function newRound(): ReviewFinding[] {
  return Array.from({ length: 13 }, (_, i) => ({
    ...normalizeFinding({
      id: `f-round-${i}`,
      title:
        i === 0
          ? "Retries drop the original request body"
          : `Round finding ${i}`,
      severity: i === 0 ? "P1" : "P2",
      category: "correctness",
      path: `src/round/${i}.ts`,
      line: 10 + i,
      body: text(600, "Body"),
      why: text(600, "Why"),
      verification: text(400, "Verify"),
      agent_prompt: text(1200, "Prompt"),
      outside_diff: i < 2,
    }),
    state: "open" as const,
    isNew: true,
    ...(i >= 2 ? { threadUrl: url(1000 + i), threadId: 9000 + i } : {}),
  }));
}

function summaryInput(state: ReviewState, findings: ReviewFinding[]) {
  return {
    state: "findings" as const,
    head: HEAD,
    repositoryUrl: "https://github.com/example/repo",
    findings,
    reviewState: {
      ...state,
      head: HEAD,
      reviewed: [...(state.reviewed ?? []), HEAD],
      findings: [
        ...state.findings,
        ...findings.map((finding) => ({
          id: finding.id,
          sev: finding.severity,
          state: "open" as const,
          finding,
        })),
      ],
    },
  };
}

/** Bytes of the closed findings in an encoded state, as the budget counts them. */
function closedBytes(encoded: string): number {
  const json = /droid-review-state:v1 (.*) -->/s.exec(encoded)![1]!;
  const items: Array<{ state: string }> = JSON.parse(json).findings;
  return items
    .filter((item) => item.state !== "open")
    .reduce((sum, item) => sum + outputBytes(JSON.stringify(item)) + 1, 0);
}

describe("review state budget", () => {
  it("matches the real long-PR state it was built from", () => {
    const state = longPrState();
    expect(state.findings).toHaveLength(66);
    expect(state.findings.filter((f) => f.state === "dismissed")).toHaveLength(
      64,
    );
    // Before compaction this state cost about as much as the real comment did.
    expect(
      JSON.stringify({
        ...state,
        findings: state.findings.map((f) => ({
          ...f,
          finding: { ...f.finding, state: f.state },
        })),
      }).length,
    ).toBeGreaterThan(50_000);
  });

  it("fits the long-PR state and a new round without shortening it or losing an open finding", () => {
    const state = longPrState();
    const findings = newRound();
    const summary = renderReviewSummary(summaryInput(state, findings));
    expect(outputBytes(summary)).toBeLessThanOrEqual(MAX_REVIEW_OUTPUT_BYTES);
    expect(summary).not.toContain("shortened to fit the output limit");
    // The P1 outside the diff is published in the summary, with its location.
    expect(summary).toContain("Retries drop the original request body");
    expect(summary).toContain("src/round/0.ts:10");
    const decoded = decodeReviewState(summary)!;
    const ids = new Set(decoded.findings.map((f) => f.id));
    // Every open, pending, or thread-less finding is kept. Only closed
    // findings with a thread, which the next post reloads, may be dropped.
    for (const item of state.findings)
      if (
        item.state === "open" ||
        item.finding?.pendingThreadAction ||
        item.threadId === undefined
      )
        expect(ids.has(item.id)).toBe(true);
    for (const finding of findings) expect(ids.has(finding.id)).toBe(true);
    expect(ids.size).toBeGreaterThan(40);
    expect(decoded.reviewed).toHaveLength(shape.reviewed + 1);
  });
  it("keeps what dedupe, reopening, and later rounds read for closed findings", () => {
    const state = longPrState();
    const decoded = decodeReviewState(encodeReviewState(state))!;
    const dismissed = decoded.findings.find(
      (f) => f.state === "dismissed" && f.threadId !== undefined,
    )!;
    const original = state.findings.find((f) => f.id === dismissed.id)!;
    expect(dismissed).toMatchObject({
      id: original.id,
      sev: original.sev,
      state: "dismissed",
      threadId: original.threadId,
      commentId: original.commentId,
      path: original.finding!.path,
      line: original.finding!.line!,
      title: original.finding!.title,
    });
    expect(dismissed.finding).toMatchObject({
      category: original.finding!.category,
      side: "RIGHT",
      body: "",
    });
    // A fixed finding with no thread has no thread work left to retry, so it
    // is compact like any closed record but keeps what reopening reads.
    const source = state.findings.find((f) => f.finding?.pendingThreadAction)!;
    expect(source.threadId).toBeUndefined();
    const fixed = decoded.findings.find((f) => f.id === source.id)!;
    expect(fixed.state).toBe("resolved");
    expect(fixed.finding?.fixedIn).toBe("a".repeat(40));
    expect(fixed.finding?.body).toBe("");
    expect(fixed.finding?.pendingThreadAction).toBeUndefined();
  });

  it("trims only the hidden copy of threaded open findings, and only when the summary would not fit", () => {
    const outside = newRound()[0]!;
    const threaded = { ...newRound()[2]!, body: text(5000, "Body") };
    const reviewState: ReviewState = {
      head: HEAD,
      findings: [
        { id: outside.id, sev: "P1", state: "open", finding: outside },
        {
          id: threaded.id,
          sev: "P2",
          state: "open",
          finding: threaded,
          url: url(1),
        },
      ],
    };
    const roomy = decodeReviewState(encodeReviewState(reviewState))!;
    expect(outputBytes(roomy.findings[1]!.finding!.body)).toBeGreaterThan(2000);

    const input: ReviewRenderInput = {
      state: "findings",
      head: HEAD,
      reviewState,
    };
    const attempted: ReviewRenderInput[] = [];
    // Overflows by 1 KiB with the full copy; the threaded body alone is ~5 KiB.
    const padding = "x".repeat(
      MAX_REVIEW_OUTPUT_BYTES -
        outputBytes(renderReviewStateNote(reviewState)) +
        1024,
    );
    const body = fitReviewOutput(input, (compact) => {
      attempted.push(compact);
      return `${renderReviewStateNote(compact.reviewState)}\n\n${padding}`;
    });
    expect(attempted).toHaveLength(2);
    expect(contextShortened(attempted[1]!, input)).toBe(false);
    expect(body).not.toContain("Some optional review context");
    const decoded = decodeReviewState(body)!;
    expect(decoded.findings[0]!.finding).toMatchObject({
      body: outside.body,
      why: outside.why,
      verification: outside.verification,
      agent_prompt: outside.agent_prompt,
    });
    const copy = decoded.findings[1]!.finding!;
    expect(copy.id).toBe(threaded.id);
    expect(copy.title).toBe(threaded.title);
    expect(outputBytes(copy.body)).toBeLessThan(500);
    expect(outputBytes(copy.agent_prompt)).toBeLessThan(500);
    expect(decoded.findings[1]!.url).toBe(url(1));
  });
  it("drops only closed findings, thread-backed and oldest first, to stay within budget", () => {
    const closed = (i: number, threaded: boolean): ReviewStateFinding => ({
      id: `f-closed-${i}`,
      sev: "P2",
      state: i % 2 ? "dismissed" : "resolved",
      finding: {
        ...normalizeFinding({
          id: `f-closed-${i}`,
          title: text(140, `Closed${i}`),
          severity: "P2",
          path: `src/closed/${i}.ts`,
          line: 1,
          body: text(300, "Body"),
        }),
        state: i % 2 ? "dismissed" : "resolved",
      },
      ...(threaded ? { threadId: `PRRT_${i}`, commentId: 1000 + i } : {}),
    });
    const open = newRound().map((finding) => ({
      id: finding.id,
      sev: finding.severity,
      state: "open" as const,
      finding,
    }));
    const state: ReviewState = {
      head: HEAD,
      reviewed: [HEAD],
      findings: [
        ...Array.from({ length: 5 }, (_, i) => closed(i, false)),
        ...Array.from({ length: 300 }, (_, i) => closed(100 + i, true)),
        ...open,
      ],
    };
    const encoded = encodeReviewState(state);
    const decoded = decodeReviewState(encoded)!;
    const ids = decoded.findings.map((f) => f.id);
    // Every open finding and every thread-less closed finding survives.
    for (const finding of open) expect(ids).toContain(finding.id);
    for (let i = 0; i < 5; i++) expect(ids).toContain(`f-closed-${i}`);
    // Thread-backed closed findings are dropped from the oldest end only.
    const kept = ids
      .filter((id) => /^f-closed-\d{3}$/.test(id))
      .map((id) => Number(id.slice(9)));
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(300);
    expect(kept).toEqual(
      Array.from({ length: kept.length }, (_, i) => 400 - kept.length + i),
    );
    expect(closedBytes(encoded)).toBeLessThanOrEqual(MAX_CLOSED_STATE_BYTES);
  });

  it("drops thread-less closed findings only when thread-backed ones are gone", () => {
    const state: ReviewState = {
      head: HEAD,
      findings: Array.from({ length: 400 }, (_, i) => ({
        id: `f-${i}`,
        sev: "P2" as const,
        state: "dismissed" as const,
        finding: normalizeFinding({
          id: `f-${i}`,
          title: text(140, "Closed"),
          severity: "P2",
          path: `src/${i}.ts`,
          body: "x",
        }),
      })),
    };
    const encoded = encodeReviewState(state);
    expect(closedBytes(encoded)).toBeLessThanOrEqual(MAX_CLOSED_STATE_BYTES);
    const ids = decodeReviewState(encoded)!.findings.map((f) => f.id);
    expect(ids.at(-1)).toBe("f-399");
    expect(ids.length).toBeGreaterThan(50);
  });

  it("flags a state once closed findings are dropped and keeps the flag", () => {
    expect(
      decodeReviewState(encodeReviewState(longPrState()))!.closedDropped,
    ).toBeUndefined();
    const state: ReviewState = {
      head: HEAD,
      findings: Array.from({ length: 400 }, (_, i) => ({
        id: `f-${i}`,
        sev: "P2" as const,
        state: "dismissed" as const,
        finding: normalizeFinding({
          id: `f-${i}`,
          title: text(140, "Closed"),
          severity: "P2",
          path: `src/${i}.ts`,
          body: "x",
        }),
      })),
    };
    const decoded = decodeReviewState(encodeReviewState(state))!;
    expect(decoded.findings.length).toBeLessThan(400);
    expect(decoded.closedDropped).toBe(true);
    // A later round that fits keeps the flag.
    expect(
      decodeReviewState(encodeReviewState({ ...decoded, findings: [] }))!
        .closedDropped,
    ).toBe(true);
  });
});

/** A heavy open finding, like a fresh round's: full prose, no compaction yet. */
function heavyOpen(i: number, outside = false): ReviewFinding {
  return {
    ...normalizeFinding({
      id: `open-${i}`,
      title: `Finding number ${i} has a moderately long descriptive title here`,
      severity: "P2",
      category: "correctness",
      path: `apps/some/long/path/to/file_${i}.ts`,
      line: 100 + i,
      body: text(800, "Body"),
      why: text(400, "Why"),
      verification: text(300, "Verify"),
      agent_prompt: text(600, "Prompt"),
      outside_diff: outside,
    }),
    state: "open" as const,
    ...(outside
      ? {}
      : { threadId: `PRRT_open_${i}`, threadUrl: url(9000 + i) }),
  };
}

/** `count` closed thread-backed records cycled from the long-PR state, oldest first. */
function closedHistory(count: number): ReviewStateFinding[] {
  const source = longPrState().findings.filter(
    (f) => f.state === "dismissed" && f.threadId !== undefined,
  );
  return Array.from({ length: count }, (_, k) => {
    const item = source[k % source.length]!;
    const id = `${item.id}-${k}`;
    return {
      ...item,
      id,
      threadId: `${item.threadId}_${k}`,
      thread: `${item.threadId}_${k}`,
      commentId: 5_000_000 + k,
      finding: { ...item.finding!, id, threadId: `${item.threadId}_${k}` },
    };
  });
}

/** A fixed outside-diff finding without a thread, as `reconcileFindings` leaves it. */
function fixedThreadless(i: number): ReviewStateFinding {
  const finding: ReviewFinding = {
    ...normalizeFinding({
      id: `fixed-${i}`,
      title: text(60, `Fixed${i}`),
      severity: "P1",
      category: "security",
      security: true,
      securitySeverity: "high",
      path: `src/fixed/${i}.ts`,
      line: 7,
      body: text(300, "Body"),
      outside_diff: true,
    }),
    state: "resolved",
    fixedIn: "abc1234",
    pendingThreadAction: "resolve",
  };
  return { id: finding.id, sev: "P1", state: "resolved", finding };
}

function stateWith(
  closed: ReviewStateFinding[],
  open: ReviewFinding[],
): ReviewState {
  return {
    head: HEAD,
    reviewed: [HEAD],
    findings: [
      ...closed,
      ...open.map((finding) => ({
        id: finding.id,
        sev: finding.severity,
        state: "open" as const,
        finding,
        ...(finding.threadId !== undefined
          ? { threadId: String(finding.threadId), url: finding.threadUrl }
          : {}),
      })),
    ],
  };
}

function rendersWithin(closed: ReviewStateFinding[], openCount: number) {
  const open = Array.from({ length: openCount }, (_, i) => heavyOpen(i));
  try {
    renderReviewSummary({
      state: "findings",
      head: HEAD,
      findings: open,
      reviewState: stateWith(closed, open),
    });
    return true;
  } catch (error) {
    if (error instanceof Error && error.name === "ReviewOutputBudgetError")
      return false;
    throw error;
  }
}

describe("adaptive closed-state retention", () => {
  it("keeps every closed record while the summary fits", () => {
    const state = longPrState();
    // The full 13-finding round needs some room, which the next test covers.
    const findings = newRound().slice(0, 10);
    const summary = renderReviewSummary(summaryInput(state, findings));
    const ids = new Set(decodeReviewState(summary)!.findings.map((f) => f.id));
    for (const item of state.findings) expect(ids.has(item.id)).toBe(true);
    expect(decodeReviewState(summary)!.closedDropped).toBeUndefined();
    expect(summary).not.toContain("shortened to fit the output limit");
  });

  it("drops the fewest oldest thread-backed closed records when only hidden state overflows", () => {
    const closed = closedHistory(60);
    const reviewState = stateWith(closed, []);
    const input: ReviewRenderInput = {
      state: "findings",
      head: HEAD,
      reviewState,
    };
    // About 3 KiB too large with every record kept.
    const padding = "x".repeat(
      MAX_REVIEW_OUTPUT_BYTES -
        outputBytes(encodeReviewState(reviewState)) +
        3000,
    );
    const render = (value: ReviewRenderInput) =>
      `${encodeReviewState(value.reviewState!)}\n${padding}`;
    const body = fitReviewOutput(input, render);
    expect(outputBytes(body)).toBeLessThanOrEqual(MAX_REVIEW_OUTPUT_BYTES);
    expect(body).not.toContain("Some optional review context");
    const kept = decodeReviewState(body)!.findings.map((f) => f.id);
    const dropped = closed.length - kept.length;
    expect(dropped).toBeGreaterThan(0);
    expect(kept).toEqual(closed.slice(dropped).map((f) => f.id));
    expect(decodeReviewState(body)!.closedDropped).toBe(true);
    // Keeping one more record would not fit.
    const oneMore = render({
      ...input,
      reviewState: { ...reviewState, findings: closed.slice(dropped - 1) },
    });
    expect(outputBytes(oneMore)).toBeGreaterThan(MAX_REVIEW_OUTPUT_BYTES);
  });

  it("keeps closed history through compaction when open findings force it", () => {
    const open = Array.from({ length: 40 }, (_, i) => heavyOpen(i));
    const summary = renderReviewSummary({
      state: "findings",
      head: HEAD,
      findings: open,
      reviewState: stateWith(closedHistory(200), open),
    });
    expect(outputBytes(summary)).toBeLessThanOrEqual(MAX_REVIEW_OUTPUT_BYTES);
    expect(summary).toContain("shortened to fit the output limit");
    const decoded = decodeReviewState(summary)!;
    const closedKept = decoded.findings.filter((f) => f.state !== "open");
    expect(closedKept.length).toBeGreaterThan(0);
    for (const finding of open)
      expect(decoded.findings.some((f) => f.id === finding.id)).toBe(true);

    // The same search keeps the most closed records its compaction stage
    // allows: keeping one more would not fit.
    const searchOpen = Array.from({ length: 55 }, (_, i) => heavyOpen(i));
    const input: ReviewRenderInput = {
      state: "findings",
      head: HEAD,
      findings: searchOpen,
      reviewState: stateWith(closedHistory(200), searchOpen),
    };
    const renders: [ReviewRenderInput, string][] = [];
    const render = (value: ReviewRenderInput) => {
      const visible = value.findings!.map((f) =>
        [f.title, f.body, f.why, f.verification, f.agent_prompt].join("\n"),
      );
      const body = `${visible.join("\n")}\n${encodeReviewState(value.reviewState!)}`;
      renders.push([value, body]);
      return body;
    };
    const fitted = fitReviewOutput(input, render, "");
    const [chosen, chosenBody] = renders.at(-1)!;
    expect(fitted).toBe(chosenBody);
    expect(chosen.findings).not.toBe(input.findings);
    const [stageBase] = renders
      .map(([value]) => value)
      .filter((value) => value.findings === chosen.findings)
      .sort(
        (a, b) =>
          b.reviewState!.findings.length - a.reviewState!.findings.length,
      );
    const stageFindings = stageBase!.reviewState!.findings;
    const dropped = stageFindings.length - chosen.reviewState!.findings.length;
    expect(dropped).toBeGreaterThan(0);
    expect(dropped).toBeLessThan(200);
    expect(chosen.reviewState!.findings).toEqual(stageFindings.slice(dropped));
    const oneMore = render({
      ...stageBase!,
      reviewState: {
        ...stageBase!.reviewState!,
        findings: stageFindings.slice(dropped - 1),
      },
    });
    expect(outputBytes(oneMore)).toBeGreaterThan(MAX_REVIEW_OUTPUT_BYTES);
  });

  it("never drops thread-less closed records or open records", () => {
    const threadless = Array.from({ length: 5 }, (_, i) => fixedThreadless(i));
    const threaded = closedHistory(60);
    const open = [heavyOpen(1, true)];
    const reviewState = stateWith([...threadless, ...threaded], open);
    const input: ReviewRenderInput = {
      state: "findings",
      head: HEAD,
      reviewState,
    };
    const keepOnly = stateWith(threadless, open);
    // Fits only once every thread-backed closed record is gone.
    const padding = "x".repeat(
      MAX_REVIEW_OUTPUT_BYTES - outputBytes(encodeReviewState(keepOnly)) - 100,
    );
    const body = fitReviewOutput(
      input,
      (value) => `${encodeReviewState(value.reviewState!)}\n${padding}`,
    );
    const ids = decodeReviewState(body)!.findings.map((f) => f.id);
    expect(ids).toEqual(keepOnly.findings.map((f) => f.id));
  });

  it("closed thread-backed history never lowers the open-finding ceiling", () => {
    let ceiling = 60;
    while (rendersWithin([], ceiling)) ceiling++;
    expect(ceiling).toBeGreaterThan(70);
    expect(rendersWithin(closedHistory(200), ceiling - 1)).toBe(true);
  });

  it("compacts a fixed finding without a thread and still reopens it when raised again", () => {
    const threadless = fixedThreadless(1);
    const threaded: ReviewStateFinding = {
      ...fixedThreadless(2),
      threadId: "PRRT_fixed_2",
      url: url(2),
    };
    const encoded = encodeReviewState({
      head: HEAD,
      findings: [threadless, threaded],
    });
    const raw = JSON.parse(/droid-review-state:v1 (.*) -->/s.exec(encoded)![1]!)
      .findings as Array<{ finding: Record<string, unknown> }>;
    expect(raw[0]!.finding).toMatchObject({
      id: "fixed-1",
      body: "",
      fixedIn: "abc1234",
      security: true,
      outside_diff: true,
    });
    expect(raw[0]!.finding.pendingThreadAction).toBeUndefined();
    // Thread work that can still be retried keeps its full record.
    expect(raw[1]!.finding).toMatchObject({
      body: threaded.finding!.body,
      pendingThreadAction: "resolve",
    });
    const previous = stateFindings(decodeReviewState(encoded)!);
    const { findings } = reconcileFindings({
      previous,
      current: [{ ...threadless.finding!, state: "open", fixedIn: undefined }],
      threads: [],
      head: HEAD,
    });
    expect(findings.find((f) => f.id === "fixed-1")).toMatchObject({
      state: "open",
      fixedIn: undefined,
    });
  });

  it("keeps thread-less closed records up to the backstop without failing the summary", () => {
    const threadless = Array.from({ length: 200 }, (_, i) =>
      fixedThreadless(i),
    );
    const encoded = encodeReviewState({ head: HEAD, findings: threadless });
    expect(closedBytes(encoded)).toBeLessThanOrEqual(MAX_CLOSED_STATE_BYTES);
    expect(decodeReviewState(encoded)!.findings.length).toBeGreaterThan(90);
    // They are never dropped for room, so they lower the ceiling (75 here
    // without them), but only as far as the backstop allows. The flag that
    // records the backstop's drops costs the 35th open finding here.
    expect(rendersWithin(threadless, 34)).toBe(true);
  });
});
describe("failed summaries never hide findings", () => {
  const findings = (): ReviewFinding[] => [
    ...Array.from({ length: 60 }, (_, i) => ({
      ...normalizeFinding({
        id: `f-p2-${i}`,
        title: `Minor finding ${i}`,
        severity: "P2",
        path: `src/p2/${i}.ts`,
        line: 3,
        body: "Minor.",
        outside_diff: true,
      }),
      state: "open" as const,
    })),
    {
      ...normalizeFinding({
        id: "f-p1",
        title: "Retries drop the original request body",
        severity: "P1",
        path: "src/retry.ts",
        line: 12,
        body: "Serious.",
        outside_diff: true,
      }),
      state: "open" as const,
    },
    {
      ...normalizeFinding({
        id: "f-inline",
        title: "Posted inline already",
        severity: "P1",
        path: "src/inline.ts",
        line: 4,
        body: "Inline.",
      }),
      state: "open" as const,
      threadUrl: url(5),
    },
  ];

  it("lists this run's findings first, then the most severe", () => {
    const older = findings().map((f) => ({ ...f, isNew: false }));
    const fresh = Array.from({ length: 3 }, (_, i) => ({
      ...normalizeFinding({
        id: `f-new-${i}`,
        title: `Raised in this run ${i}`,
        severity: i === 2 ? ("P1" as const) : ("P2" as const),
        path: `src/new/${i}.ts`,
        line: 1,
        body: "New.",
        outside_diff: true,
      }),
      state: "open" as const,
      isNew: true,
    }));
    const summary = renderReviewSummary({
      state: "failed",
      head: HEAD,
      error: "The review timed out.",
      findings: [...older, ...fresh],
    });
    const rows = summary.split("\n").filter((line) => line.startsWith("- **"));
    expect(rows).toHaveLength(50);
    expect(
      rows
        .slice(0, 4)
        .map((row) => /\*\*(P\d)\*\* (.*?) ·/.exec(row)?.slice(1, 3).join(" ")),
    ).toEqual([
      "P1 Raised in this run 2",
      "P2 Raised in this run 0",
      "P2 Raised in this run 1",
      "P1 Retries drop the original request body",
    ]);
    expect(summary).toContain("14 more not listed");
  });

  it("lists findings without an inline comment, most severe first, with counts", () => {
    const summary = renderReviewSummary({
      state: "failed",
      head: HEAD,
      error:
        "The review's essential finding identities and state exceed the output limit; no truncated state was published.",
      findings: findings(),
    });
    expect(summary).toContain(
      "The review summary is larger than GitHub allows in one comment.",
    );
    expect(summary).toContain("61 findings without an inline comment");
    expect(summary).toContain("P0: 0 · P1: 1 · P2: 60");
    const rows = summary.split("\n").filter((line) => line.startsWith("- **"));
    expect(rows).toHaveLength(50);
    expect(rows[0]).toContain("**P1**");
    expect(rows[0]).toContain("Retries drop the original request body");
    expect(summary).not.toContain("Posted inline already");
    expect(summary).toContain("11 more not listed");
    expect(summary).not.toContain("Split the change");
  });

  it("lists every finding in the uncapped step summary, which the capped list links to", () => {
    const input: ReviewRenderInput = {
      state: "failed",
      head: HEAD,
      error:
        "The review's essential finding identities and state exceed the output limit; no truncated state was published.",
      findings: findings(),
      jobSummaryUrl: "https://github.com/o/r/actions/runs/1",
    };
    expect(renderReviewSummary(input)).toContain(
      "11 more in the [job summary](https://github.com/o/r/actions/runs/1).",
    );
    const step = renderStepSummary(input, true);
    const rows = step.split("\n").filter((line) => line.startsWith("- **"));
    expect(rows).toHaveLength(61);
    expect(rows[0]).toContain("Retries drop the original request body");
    expect(step).not.toContain("11 more");
    // The comment-sized step summary is the job summary, so it never links to itself.
    expect(renderStepSummary(input)).toContain("11 more not listed.");
  });

  it("throws rather than cut the uncapped step summary list", () => {
    const many = Array.from({ length: 1500 }, (_, i) => ({
      ...normalizeFinding({
        id: `f-long-${i}`,
        title: `Finding ${i}`,
        severity: "P2",
        path: `${"directory/".repeat(60)}${i}.ts`,
        line: 3,
        body: "Minor.",
        outside_diff: true,
      }),
      state: "open" as const,
    }));
    const input: ReviewRenderInput = {
      state: "failed",
      head: HEAD,
      error: "Posting failed.",
      findings: many,
    };
    expect(() => renderStepSummary(input, true)).toThrow(
      ReviewOutputBudgetError,
    );
    expect(renderStepSummary(input)).toContain("1450 more not listed.");
  });
  it("does not promise a list when every finding has an inline comment", () => {
    for (const platform of ["github", "gitlab"] as const) {
      const summary = renderReviewSummary({
        platform,
        state: "failed",
        head: HEAD,
        error:
          "The review's essential finding identities and state exceed the output limit; no truncated state was published.",
        findings: findings().filter((finding) => finding.threadUrl),
      });
      expect(summary).toContain(
        `The review summary is larger than ${platform === "gitlab" ? "GitLab" : "GitHub"} allows in one comment.`,
      );
      // A failed full review can leave the head already reviewed on both
      // platforms, so the advertised retry must not be skipped on it.
      const retry = summary.match(/> Comment `(@droid [^`]+)` to retry\./)?.[1];
      expect(
        planIncrementalReview({
          state: { head: HEAD },
          head: HEAD,
          full: parseDroidCommand(retry ?? "")?.fullReview,
          incremental: true,
        }).skipReason,
      ).toBeUndefined();
      expect(summary).not.toContain("listed below");
      expect(summary).not.toContain("without an inline comment");
    }
  });
});

describe("real long-PR shapes that failed with the output-limit error", () => {
  for (const [name, source, closed, threadless] of [
    ["shape A", shapeA, 60, 0],
    ["shape B", shapeB, 50, 3],
  ] as const)
    it(`keeps every record of ${name} when its open findings are rendered again`, () => {
      const state = stateFromShape(source);
      const closedRecords = state.findings.filter((f) => f.state !== "open");
      expect(closedRecords).toHaveLength(closed);
      expect(
        closedRecords.filter((f) => f.threadId === undefined),
      ).toHaveLength(threadless);
      const findings = stateFindings({
        ...state,
        findings: state.findings.filter((f) => f.state === "open"),
      });
      const summary = renderReviewSummary({
        state: "findings",
        head: HEAD,
        repositoryUrl: "https://github.com/example/repo",
        findings,
        reviewState: { ...state, head: HEAD },
      });
      expect(outputBytes(summary)).toBeLessThanOrEqual(MAX_REVIEW_OUTPUT_BYTES);
      expect(summary).not.toContain("shortened to fit the output limit");
      expect(summary).not.toContain("couldn't finish this review");
      const ids = new Set(
        decodeReviewState(summary)!.findings.map((f) => f.id),
      );
      for (const item of state.findings) expect(ids.has(item.id)).toBe(true);
    });

  it("keeps every record of shape A with a new round added", () => {
    const state = stateFromShape(shapeA);
    // Ten heavy findings still leave room for every record; a larger round
    // drops the oldest thread-backed closed records, as tested above.
    const findings = newRound().slice(0, 10);
    const summary = renderReviewSummary(summaryInput(state, findings));
    expect(outputBytes(summary)).toBeLessThanOrEqual(MAX_REVIEW_OUTPUT_BYTES);
    expect(summary).not.toContain("shortened to fit the output limit");
    const ids = new Set(decodeReviewState(summary)!.findings.map((f) => f.id));
    for (const item of state.findings) expect(ids.has(item.id)).toBe(true);
    for (const finding of findings) expect(ids.has(finding.id)).toBe(true);
  });
});

describe("closed titles, kept dismissals, and failed-summary rows", () => {
  const closedRecord = (
    i: number,
    title: string,
    extra: Partial<ReviewFinding> = {},
  ): ReviewStateFinding => ({
    id: `c-${i}`,
    sev: "P2",
    state: "dismissed",
    threadId: `PRRT_c_${i}`,
    commentId: 7000 + i,
    finding: {
      ...normalizeFinding({
        id: `c-${i}`,
        title,
        severity: "P2",
        path: `src/c/${i}.ts`,
        line: 1,
        body: text(300, "Body"),
      }),
      state: "dismissed",
      ...extra,
    },
  });

  it("stores no part of a credential in a closed title", () => {
    const token = `glpat-${"A".repeat(30)}`;
    // A cut at 140 bytes would leave a token prefix too short to redact.
    const near = `${"x".repeat(130)} ${token}`;
    // Past the length cap, redaction runs on the whole title before the cut.
    const long = `${"界".repeat(995)} ${token}`;
    const encoded = encodeReviewState({
      head: HEAD,
      findings: [closedRecord(1, near), closedRecord(2, long)],
    });
    expect(encoded).not.toContain("glpa");
    expect(encoded).not.toContain("AAAAAAAAAA");
    const [first, second] = decodeReviewState(encoded)!.findings;
    expect(first!.title).toBe(`${"x".repeat(130)} [REDACTED_GITLAB_TOKEN]`);
    expect([...second!.title!]).toHaveLength(1000);
    expect(second!.title!.startsWith("界".repeat(995))).toBe(true);
  });

  it("keeps a multibyte closed title whole so later rounds can match it", () => {
    const title =
      "重试请求时会丢失原始请求体，导致服务端收到空请求并返回错误".repeat(2);
    expect(outputBytes(title)).toBeGreaterThan(140);
    const decoded = decodeReviewState(
      encodeReviewState({ head: HEAD, findings: [closedRecord(1, title)] }),
    )!;
    expect(decoded.findings[0]!.title).toBe(title);
    expect(decoded.findings[0]!.finding!.title).toBe(title);
  });

  it("never drops a dismissal Droid had marked fixed before other thread-backed records", () => {
    const pinned = closedRecord(0, text(140, "Pinned"), { fixedIn: "abc1234" });
    const others = Array.from({ length: 300 }, (_, i) =>
      closedRecord(i + 1, text(140, `Closed${i}`)),
    );
    const encoded = encodeReviewState({
      head: HEAD,
      findings: [pinned, ...others],
    });
    expect(closedBytes(encoded)).toBeLessThanOrEqual(MAX_CLOSED_STATE_BYTES);
    const kept = decodeReviewState(encoded)!.findings;
    expect(kept.length).toBeLessThan(301);
    const restored = kept.find((f) => f.id === "c-0");
    expect(restored).toMatchObject({ state: "dismissed" });
    expect(restored!.finding!.fixedIn).toBe("abc1234");

    // The summary's own search for room keeps it too.
    const closed = closedHistory(60);
    closed[0] = {
      ...closed[0]!,
      finding: { ...closed[0]!.finding!, fixedIn: "abc1234" },
    };
    const reviewState = stateWith(closed, []);
    const padding = "x".repeat(
      MAX_REVIEW_OUTPUT_BYTES -
        outputBytes(encodeReviewState(reviewState)) +
        3000,
    );
    const body = fitReviewOutput(
      { state: "findings", head: HEAD, reviewState },
      (value) => `${encodeReviewState(value.reviewState!)}\n${padding}`,
    );
    const ids = decodeReviewState(body)!.findings.map((f) => f.id);
    expect(ids.length).toBeLessThan(60);
    expect(ids[0]).toBe(closed[0]!.id);
  });

  const outsideFinding = (
    i: number,
    severity: "P0" | "P1" | "P2",
    extra: Record<string, unknown> = {},
  ): ReviewFinding => ({
    ...normalizeFinding({
      id: `out-${i}`,
      title: `Outside finding ${i}`,
      severity,
      path: `src/out/${i}.ts`,
      line: 3,
      body: "Body.",
      outside_diff: true,
      ...extra,
    }),
    state: "open" as const,
  });
  const failedSummary = (
    findings: ReviewFinding[],
    platform: "github" | "gitlab" = "github",
  ) =>
    renderReviewSummary({
      platform,
      state: "failed",
      head: HEAD,
      repositoryUrl:
        platform === "gitlab"
          ? "https://gitlab.com/example/repo"
          : "https://github.com/example/repo",
      error:
        "The review's essential finding identities and state exceed the output limit; no truncated state was published.",
      findings,
    });
  const rowsOf = (summary: string) =>
    summary.split("\n").filter((line) => line.startsWith("- **"));

  it("lists an unposted P0 before lower-priority security findings", () => {
    const findings = [
      ...Array.from({ length: 50 }, (_, i) =>
        outsideFinding(i, "P2", { security: true, category: "security" }),
      ),
      outsideFinding(99, "P0", { title: "Payments are charged twice" }),
    ];
    const rows = rowsOf(failedSummary(findings));
    expect(rows).toHaveLength(50);
    expect(rows[0]).toContain("**P0**");
    expect(rows[0]).toContain("Payments are charged twice");
  });

  it("redacts a whole credential before shortening review text", () => {
    const token = `glpat-${"A".repeat(30)}`;
    // Any cut inside the token leaves a prefix too short to redact.
    expect(
      truncateReviewText(`${"x".repeat(390)} ${token}`, 400),
    ).not.toContain("glpa");
    const summary = failedSummary([
      outsideFinding(1, "P1", { title: `${"x".repeat(60)} ${token}` }),
    ]);
    expect(summary).not.toContain("glpa");
    expect(summary).not.toContain("AAAAAAAAAA");
  });
});

describe("outside-diff overflow capping and compact state resilience", () => {
  const outsideFinding = (
    i: number,
    overrides: Partial<ReviewFinding> = {},
  ): ReviewFinding => ({
    ...normalizeFinding({
      id: `out-${i}`,
      title: `Outside finding ${i} in cross-file caller`,
      severity: "P2",
      category: "correctness",
      path: `apps/service/module_${i}/handler.ts`,
      line: 50 + i,
      body: text(450, `OutsideBody${i}`),
      why: text(300, `OutsideWhy${i}`),
      verification: text(200, `OutsideVerify${i}`),
      agent_prompt: text(400, `OutsidePrompt${i}`),
      outside_diff: true,
    }),
    state: "open" as const,
    isNew: true,
    ...overrides,
  });

  it("collapses overflow outside-diff findings while keeping highest-priority items expanded", () => {
    const findings = [
      ...Array.from({ length: 14 }, (_, i) =>
        outsideFinding(i, { isNew: false }),
      ),
      outsideFinding(99, {
        severity: "P1",
        title: "Critical cross-file auth bypass",
        isNew: true,
      }),
    ];
    const summary = renderReviewSummary({
      state: "findings",
      head: HEAD,
      repositoryUrl: "https://github.com/example/repo",
      findings,
      reviewState: stateWith([], findings),
    });
    expect(outputBytes(summary)).toBeLessThanOrEqual(MAX_REVIEW_OUTPUT_BYTES);
    expect(summary).toContain("### Outside the diff (15)");
    expect(summary).toContain("<strong>5 more outside-diff findings</strong>");
    const detailsStart = summary.indexOf(
      "<summary><strong>5 more outside-diff findings</strong></summary>",
    );
    expect(detailsStart).toBeGreaterThan(0);
    // The new P1 finding stays expanded above the collapsed overflow block.
    expect(summary.indexOf("Critical cross-file auth bypass")).toBeLessThan(
      detailsStart,
    );
    expect(validateRenderedMarkdown(summary)).toEqual([]);
  });

  it("keeps huge dismissed history plus 60 outside-diff findings under GitHub's 65,536-byte limit with parseable state", () => {
    const dismissedThreaded = closedHistory(200);
    const dismissedThreadless = Array.from({ length: 150 }, (_, i) =>
      fixedThreadless(i),
    );
    const outside = [
      ...Array.from({ length: 59 }, (_, i) => outsideFinding(i)),
      outsideFinding(999, {
        severity: "P0",
        title: "Payment webhook accepts unsigned payloads",
        security: true,
        securitySeverity: "critical",
      }),
    ];
    const summary = renderReviewSummary({
      state: "findings",
      head: HEAD,
      base: "2".repeat(40),
      repositoryUrl: "https://github.com/example/repo",
      findings: outside,
      reviewState: stateWith(
        [...dismissedThreaded, ...dismissedThreadless],
        outside,
      ),
    });
    expect(summary.length).toBeLessThanOrEqual(65_536);
    expect(outputBytes(summary)).toBeLessThanOrEqual(MAX_REVIEW_OUTPUT_BYTES);
    expect(summary).toContain("### Outside the diff (60)");
    expect(summary).toContain("Payment webhook accepts unsigned payloads");
    expect(summary).toMatch(
      /\d+ more outside-diff findings? omitted to fit the comment limit\./,
    );
    expect(validateRenderedMarkdown(summary)).toEqual([]);
    // Hidden state JSON is never sliced and retains every open finding identity.
    const decoded = decodeReviewState(summary);
    expect(decoded).not.toBeNull();
    const openIds = new Set(
      decoded!.findings.filter((f) => f.state === "open").map((f) => f.id),
    );
    expect(openIds.size).toBe(60);
    for (const finding of outside) expect(openIds.has(finding.id)).toBe(true);
  });

  it("strips prose from flat legacy closed items and stays backward-compatible with old and compact v1 markers", () => {
    const flatClosed: ReviewStateFinding = {
      id: "legacy-flat-1",
      sev: "P2",
      state: "dismissed",
      path: "src/legacy.ts",
      line: 12,
      title: "Legacy dismissed title",
      body: text(1500, "LegacyProse"),
    };
    const encodedFlat = encodeReviewState({
      head: HEAD,
      findings: [flatClosed],
    });
    expect(encodedFlat).not.toContain("LegacyProse");
    expect(decodeReviewState(encodedFlat)?.findings[0]).toMatchObject({
      id: "legacy-flat-1",
      sev: "P2",
      state: "dismissed",
      path: "src/legacy.ts",
      line: 12,
      title: "Legacy dismissed title",
    });

    // Old v1 marker with verbose closed prose + compact v1 marker with omitted body/side/line.
    const oldAndCompactMarker = `<!-- droid-review-state:v1 ${JSON.stringify({
      head: HEAD,
      findings: [
        {
          id: "old-dismissed",
          sev: "P2",
          state: "dismissed",
          finding: {
            id: "old-dismissed",
            title: "Old dismissed finding",
            severity: "P2",
            category: "maintainability",
            path: "src/old.ts",
            line: null,
            side: "RIGHT",
            body: "Verbose legacy prose",
            why: "Legacy why",
          },
        },
        {
          state: "resolved",
          finding: {
            id: "compact-fixed",
            title: "Compact fixed finding",
            severity: "P1",
            category: "correctness",
            path: "src/compact.ts",
            fixedIn: "abcdef1",
          },
        },
      ],
    })} -->`;
    const decoded = decodeReviewState(oldAndCompactMarker)!;
    expect(decoded.findings).toHaveLength(2);
    expect(decoded.findings[0]!.finding).toMatchObject({
      id: "old-dismissed",
      side: "RIGHT",
      line: null,
      body: "Verbose legacy prose",
    });
    expect(decoded.findings[1]!.finding).toMatchObject({
      id: "compact-fixed",
      side: "RIGHT",
      line: null,
      body: "",
      fixedIn: "abcdef1",
    });

    // Dedupe for dismissed and reopen for resolved-with-fixedIn both hold.
    const previous = stateFindings(decoded);
    const { findings } = reconcileFindings({
      previous,
      current: [
        normalizeFinding({
          id: "old-dismissed",
          title: "Old dismissed finding",
          severity: "P2",
          path: "src/old.ts",
          body: "Raised again",
        }),
        normalizeFinding({
          id: "compact-fixed",
          title: "Compact fixed finding",
          severity: "P1",
          path: "src/compact.ts",
          body: "Regressed",
        }),
      ],
      threads: [],
      head: HEAD,
    });
    expect(findings.find((f) => f.id === "old-dismissed")?.state).toBe(
      "dismissed",
    );
    expect(findings.find((f) => f.id === "compact-fixed")).toMatchObject({
      state: "open",
      fixedIn: undefined,
    });
  });
});
