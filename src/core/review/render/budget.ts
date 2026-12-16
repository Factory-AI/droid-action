import type { ReviewFinding, ReviewSummaryData } from "../validated/types";
import type { ReviewErrorCode } from "./error-codes";
import type { RenderOptions, ReviewRenderInput } from "./types";
import {
  compareClosedStateDropOrder,
  isClosedStateFinding,
  isDroppableStateFinding,
} from "../state-retention";
import { redactSecrets } from "./helpers";

/** Conservative UTF-8 budgets, below GitHub's 65,536-character limit. */
export const MAX_REVIEW_OUTPUT_BYTES = 60 * 1024;
export const MAX_INLINE_OUTPUT_BYTES = 30 * 1024;
export const NOTICE =
  "> [!NOTE]\n> Some optional review context was shortened to fit the output limit. Finding identities, counts, locations, and thread state are preserved.";
const SUGGESTION_NOTICE =
  "The suggested replacement was omitted because it exceeds the output limit. No partial suggestion was posted; verify and apply the complete fix in the source.";

export class ReviewOutputBudgetError extends Error {
  readonly errorCode: ReviewErrorCode = "output_too_large";

  constructor() {
    super(
      "The review's essential finding identities and state exceed the output limit; no truncated state was published.",
    );
    this.name = "ReviewOutputBudgetError";
  }
}
export function outputBytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

/**
 * Only prose is truncated. Never apply this to replacement code or identities.
 * Redaction runs on the whole text first, because a cut inside a credential
 * leaves a prefix the redactor no longer recognizes.
 */
export function truncateReviewText(value: string, bytes: number): string {
  if (outputBytes(value) <= bytes) return value;
  if (bytes <= 0) return "";
  const redacted = redactSecrets(value);
  if (outputBytes(redacted) <= bytes) return redacted;
  return `${Buffer.from(redacted)
    .subarray(0, bytes)
    .toString("utf8")
    .replace(/\uFFFD$/, "")}… [shortened]`;
}
function compactFinding(
  finding: ReviewFinding,
  quota: number,
  suggestionLimit: number,
  contextLimit = 5,
): ReviewFinding {
  const oversizedSuggestion =
    finding.suggestion !== undefined &&
    outputBytes(finding.suggestion) > suggestionLimit;
  return {
    ...finding,
    body: [
      truncateReviewText(finding.body, quota),
      oversizedSuggestion ? SUGGESTION_NOTICE : "",
    ]
      .filter(Boolean)
      .join(" "),
    // Empty the whole optional evidence block at the final compaction stage.
    why: contextLimit ? truncateReviewText(finding.why, quota) : "",
    verification: contextLimit
      ? truncateReviewText(finding.verification, quota)
      : "",
    cwe: contextLimit ? finding.cwe : undefined,
    agent_prompt: truncateReviewText(finding.agent_prompt, quota),
    also_at: finding.also_at.slice(0, contextLimit),
    source_guideline: contextLimit ? finding.source_guideline : undefined,
    ...(oversizedSuggestion ? { suggestion: undefined } : {}),
  };
}
function compactSummary(
  summary: ReviewSummaryData | undefined,
  quota: number,
  limit: number,
): ReviewSummaryData | undefined {
  if (!summary) return undefined;
  return {
    ...summary,
    ...(summary.body
      ? { body: truncateReviewText(summary.body, quota * 2) }
      : {}),
    ...(summary.whatChanged
      ? { whatChanged: truncateReviewText(summary.whatChanged, quota * 2) }
      : {}),
    ...(summary.risk
      ? {
          risk: {
            ...summary.risk,
            reason: truncateReviewText(summary.risk.reason, quota),
          },
        }
      : {}),
    diagram: undefined,
    changes: summary.changes?.slice(0, limit).map((change) => ({
      ...change,
      area: truncateReviewText(change.area, 100),
      files: change.files.slice(0, 5),
      summary: truncateReviewText(change.summary, quota),
    })),
    filesSkipped: summary.filesSkipped?.slice(0, limit).map((file) => ({
      ...file,
      reason: truncateReviewText(file.reason, 100),
    })),
    filesSkippedCount:
      summary.filesSkippedCount ?? summary.filesSkipped?.length,
    guidelines: summary.guidelines?.slice(0, limit),
    suggestedReviewers: summary.suggestedReviewers?.slice(0, limit),
    preMergeChecks: summary.preMergeChecks?.slice(0, limit).map((check) => ({
      ...check,
      reason: check.reason
        ? truncateReviewText(check.reason, quota)
        : undefined,
    })),
  };
}
export type OutsideDiffLimits = { expanded: number; collapsed: number };
export const DEFAULT_OUTSIDE_DIFF_LIMITS: OutsideDiffLimits = {
  expanded: 10,
  collapsed: 40,
};
const STAGE_OUTSIDE_DIFF_LIMITS: Record<number, OutsideDiffLimits> = {
  1: DEFAULT_OUTSIDE_DIFF_LIMITS,
  2: { expanded: 5, collapsed: 20 },
  3: { expanded: 3, collapsed: 0 },
  4: { expanded: 0, collapsed: 0 },
};
const stageOutsideDiffLimits = new WeakMap<
  ReviewRenderInput,
  OutsideDiffLimits
>();

/** Outside-diff rendering caps chosen by `fitReviewOutput`, or the default caps. */
export function outsideDiffLimits(input: ReviewRenderInput): OutsideDiffLimits {
  return stageOutsideDiffLimits.get(input) ?? DEFAULT_OUTSIDE_DIFF_LIMITS;
}

function compactInput(
  input: ReviewRenderInput,
  stage: number,
): ReviewRenderInput {
  const count =
    (input.findings?.length ?? 0) + (input.reviewState?.findings.length ?? 0);
  const quota = Math.min(
    stage === 1 ? 1500 : stage === 2 ? 400 : 100,
    Math.max(0, Math.floor(10000 / Math.max(1, count))),
  );
  const limit = stage === 1 ? 20 : stage === 2 ? 10 : 3;
  const suggestionLimit = stage === 1 ? 16 * 1024 : stage === 2 ? 4 * 1024 : 0;
  const stripStateBody = stage >= 3;
  const compacted: ReviewRenderInput = {
    ...input,
    findings: input.findings?.map((finding) =>
      compactFinding(
        finding,
        quota,
        suggestionLimit,
        stage === 1 ? 5 : stage === 2 ? 1 : 0,
      ),
    ),
    resolved: input.resolved?.map((finding) => compactFinding(finding, 0, 0)),
    summary: compactSummary(input.summary, quota, limit),
    droppedCount: input.droppedCount ?? input.dropped?.length,
    dropped: input.dropped?.slice(0, limit).map((finding) => ({
      ...finding,
      reason: truncateReviewText(finding.reason, quota),
      title: finding.title ? truncateReviewText(finding.title, 100) : undefined,
    })),
    includeAgentPrompts: stage >= 3 ? false : input.includeAgentPrompts,
    previousBody:
      input.previousBody &&
      stage < 3 &&
      outputBytes(input.previousBody) < 20 * 1024
        ? input.previousBody
        : undefined,
    // The error's class phrase must survive so the failure is explained right.
    error: input.error
      ? truncateReviewText(input.error, Math.max(quota * 2, 200))
      : undefined,
    skipReason: input.skipReason
      ? truncateReviewText(input.skipReason, quota)
      : undefined,
    reviewState: input.reviewState
      ? {
          ...input.reviewState,
          reviewed: input.reviewState.reviewed?.slice(-20),
          findings: input.reviewState.findings.map((finding) => ({
            ...finding,
            title: finding.title
              ? truncateReviewText(finding.title, 140)
              : undefined,
            body:
              finding.body && !stripStateBody
                ? truncateReviewText(finding.body, quota)
                : undefined,
            finding: finding.finding
              ? {
                  ...compactFinding(
                    finding.finding,
                    stripStateBody ? 0 : Math.min(quota, 300),
                    0,
                  ),
                  title: truncateReviewText(finding.finding.title, 140),
                  why: "",
                  verification: "",
                  agent_prompt: "",
                  also_at: [],
                  suggestion: undefined,
                  body: truncateReviewText(
                    finding.finding.body,
                    stripStateBody ? 0 : Math.min(quota, 300),
                  ),
                }
              : undefined,
          })),
        }
      : undefined,
  };
  const outsideLimits = STAGE_OUTSIDE_DIFF_LIMITS[stage];
  if (outsideLimits) stageOutsideDiffLimits.set(compacted, outsideLimits);
  return compacted;
}
const hiddenOnly = new WeakSet<ReviewRenderInput>();
/**
 * Trims only the hidden state copy of open findings that have an inline
 * thread, which holds their full text. Nothing visible changes.
 */
function trimHiddenState(input: ReviewRenderInput): ReviewRenderInput {
  if (!input.reviewState) return input;
  const trimmed: ReviewRenderInput = {
    ...input,
    reviewState: {
      ...input.reviewState,
      findings: input.reviewState.findings.map((item) =>
        item.state === "open" &&
        item.finding &&
        (item.threadId !== undefined ||
          item.finding.threadId !== undefined ||
          item.finding.threadUrl !== undefined)
          ? {
              ...item,
              finding: {
                ...item.finding,
                body: truncateReviewText(item.finding.body, 400),
                why: "",
                verification: "",
                agent_prompt: truncateReviewText(
                  item.finding.agent_prompt,
                  400,
                ),
                suggestion: undefined,
              },
            }
          : item,
      ),
    },
  };
  hiddenOnly.add(trimmed);
  return trimmed;
}
/** Whether a renderer must tell readers that visible review context was shortened. */
export function contextShortened(
  compact: ReviewRenderInput,
  input: ReviewRenderInput,
): boolean {
  return compact !== input && !hiddenOnly.has(compact);
}
/** Re-render compact structured data, never slice already-rendered Markdown/JSON. */
export function fitReviewOutput(
  input: ReviewRenderInput,
  render: (input: ReviewRenderInput) => string,
  compactionNotice = NOTICE,
  maxBytes = MAX_REVIEW_OUTPUT_BYTES,
): string {
  const initial = render(input);
  if (outputBytes(initial) <= maxBytes) return initial;
  const hidden = trimHiddenState(input);
  const notice = compactionNotice ? `\n\n${compactionNotice}` : "";
  // Without state, stage 0 would only re-render the input that just failed.
  for (const stage of input.reviewState ? [0, 1, 2, 3, 4] : [1, 2, 3, 4]) {
    // Compact once per stage so dropping state records cannot change the
    // visible quota; the rendered size then only shrinks as more are dropped.
    const base = stage === 0 ? hidden : compactInput(hidden, stage);
    const renderStage = (candidate: ReviewRenderInput) =>
      stage === 0 ? render(candidate) : `${render(candidate)}${notice}`;
    const result = withFewestClosedDropped(
      base,
      renderStage,
      maxBytes,
      isDroppableStateFinding,
    );
    if (result !== undefined) return result;
    // Last resort before failing: also drop oldest non-dismissed closed
    // records (e.g., threadless resolved history), never open findings or
    // non-recoverable dismissals.
    if (stage === 4) {
      const lastResort = withFewestClosedDropped(
        base,
        renderStage,
        maxBytes,
        (item) =>
          isDroppableStateFinding(item) ||
          (isClosedStateFinding(item) && item.state !== "dismissed"),
      );
      if (lastResort !== undefined) return lastResort;
    }
  }
  throw new ReviewOutputBudgetError();
}

/** Drops the fewest oldest eligible closed records that make `base` fit. */
function withFewestClosedDropped(
  base: ReviewRenderInput,
  renderStage: (candidate: ReviewRenderInput) => string,
  maxBytes: number,
  canDrop: (
    item: NonNullable<ReviewRenderInput["reviewState"]>["findings"][number],
  ) => boolean,
): string | undefined {
  const fits = (value: string) => outputBytes(value) <= maxBytes;
  const state = base.reviewState;
  // Drop thread-backed closed records first (reloadable from threads), then
  // oldest-first within each group.
  const droppable = state
    ? state.findings
        .map((item, index) => ({ item, index }))
        .filter(({ item }) => canDrop(item))
        .sort((a, b) => compareClosedStateDropOrder(a.item, b.item))
        .map(({ index }) => index)
    : [];
  const without = (count: number): ReviewRenderInput => {
    if (!state || count === 0) return base;
    const drop = new Set(droppable.slice(0, count));
    const next = {
      ...base,
      reviewState: {
        ...state,
        findings: state.findings.filter((_, i) => !drop.has(i)),
        closedDropped: true,
      },
    };
    if (hiddenOnly.has(base)) hiddenOnly.add(next);
    const outsideLimits = stageOutsideDiffLimits.get(base);
    if (outsideLimits) stageOutsideDiffLimits.set(next, outsideLimits);
    return next;
  };
  const first = renderStage(base);
  if (fits(first)) return first;
  if (!droppable.length || !fits(renderStage(without(droppable.length))))
    return undefined;
  let lo = 1;
  let hi = droppable.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (fits(renderStage(without(mid)))) hi = mid;
    else lo = mid + 1;
  }
  return renderStage(without(lo));
}
export function fitInlineOutput(
  finding: ReviewFinding,
  options: RenderOptions,
  render: (finding: ReviewFinding, options: RenderOptions) => string,
): string {
  const initial = render(finding, options);
  if (outputBytes(initial) <= MAX_INLINE_OUTPUT_BYTES) return initial;
  for (const quota of [2000, 500, 100]) {
    const compact = compactFinding(finding, quota, 8 * 1024);
    const result = `${render(compact, options)}\n\n${NOTICE}`;
    if (outputBytes(result) <= MAX_INLINE_OUTPUT_BYTES) return result;
  }
  throw new ReviewOutputBudgetError();
}
