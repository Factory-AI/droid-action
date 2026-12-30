import type { DroppedFinding, ReviewFinding } from "./validated/types";
import { buildUnifiedDiffIndex, type FileLineIndex } from "./validated/diff";

export type IncrementalReviewState = {
  head: string;
  paused?: boolean;
  autoRunCount?: number;
};

export type IncrementalReviewPlan = {
  incrementalBaseSha?: string;
  skipReason?: string;
};

/** A prior review still counts when this run uses the full diff. */
export function isFollowUpReview(previousHead: string | undefined): boolean {
  return !!previousHead;
}

export function hideFollowUpFinding(
  finding: ReviewFinding,
  knownIds: ReadonlySet<string>,
): boolean {
  return (
    finding.severity === "P2" && !finding.security && !knownIds.has(finding.id)
  );
}

export function identicalReviewDiffSkipReason(options: {
  full?: boolean;
  incrementalUsed: boolean;
  empty: boolean;
  hash: string;
  previousHash?: string;
  previousHead?: string;
}): string | undefined {
  if (options.full || !options.previousHead) return undefined;
  return (options.incrementalUsed && options.empty) ||
    (!options.incrementalUsed && options.previousHash === options.hash)
    ? `No new changes since ${options.previousHead.slice(0, 7)}`
    : undefined;
}

/** Manual reviews bypass pause and automatic-run limits, but not diff memory. */
export function planIncrementalReview(options: {
  state?: IncrementalReviewState | null;
  head: string;
  full?: boolean;
  automatic?: boolean;
  incremental?: boolean;
  maxAutoRuns?: number;
}): IncrementalReviewPlan {
  const { state } = options;
  if (options.automatic && state?.paused) {
    return {
      skipReason:
        "Automatic reviews are paused. Comment `@droid resume` to restart.",
    };
  }
  if (
    options.automatic &&
    (options.maxAutoRuns ?? 0) > 0 &&
    (state?.autoRunCount ?? 0) >= options.maxAutoRuns!
  ) {
    return {
      skipReason:
        "Automatic review limit reached. Comment `@droid review` to run manually or `@droid resume` to reset the limit.",
    };
  }
  if (!state?.head || options.full || options.incremental === false) return {};
  if (state.head === options.head) {
    return {
      incrementalBaseSha: state.head,
      skipReason: `No new changes since ${state.head.slice(0, 7)}`,
    };
  }
  return { incrementalBaseSha: state.head };
}

/** Only changed finding ranges are eligible for explicit fixed validation. */
export function changedFindingCandidates(
  findings: ReviewFinding[],
  diff: string,
): ReviewFinding[] {
  const index = changedReviewLines(diff);
  return findings.filter((finding) => {
    if (finding.state === "resolved" || finding.state === "dismissed")
      return false;
    const file =
      index.get(finding.oldPath ?? finding.path) ?? index.get(finding.path);
    if (!file) return false;
    // LEFT coordinates refer to code deleted before the reviewed head.
    // Restoring it can be insertion-only in the prior-head comparison.
    // Additions only grant eligibility; an explicit fixed decision is required.
    if (finding.side === "LEFT" && file.newLines.size > 0) return true;
    if (finding.line === null) return true;
    const start = finding.startLine ?? finding.line;
    for (let line = start; line <= finding.line; line++) {
      if (file.oldLines.has(line)) return true;
    }
    return false;
  });
}

export type FindingThreadState = { findingId: string; resolved: boolean };

/** Old-side removals are the code previously reviewed, not unchanged hunk context. */
export function changedReviewLines(
  diff: string,
): Map<string, { oldLines: Set<number>; newLines: Set<number> }> {
  const result = new Map<
    string,
    { oldLines: Set<number>; newLines: Set<number> }
  >();
  const projected = new Map<
    FileLineIndex,
    { oldLines: Set<number>; newLines: Set<number> }
  >();
  for (const [path, index] of buildUnifiedDiffIndex(diff)) {
    // A file header alone does not establish a reviewable hunk.
    if (!index.oldLines.size && !index.newLines.size) continue;
    let file = projected.get(index);
    if (!file) {
      file = {
        oldLines: new Set(
          [...index.oldLines]
            .filter(([, kind]) => kind === "removed")
            .map(([line]) => line),
        ),
        newLines: new Set(
          [...index.newLines]
            .filter(([, kind]) => kind === "added")
            .map(([line]) => line),
        ),
      };
      projected.set(index, file);
    }
    result.set(path, file);
  }
  return result;
}

/** Absence from a new review never means fixed. Human resolutions win over the validator. */
export function reconcileFindings(options: {
  previous: ReviewFinding[];
  current: ReviewFinding[];
  rejected?: DroppedFinding[];
  include?: (finding: ReviewFinding, index: number) => boolean;
  threads?: FindingThreadState[];
  fixedIds?: string[];
  eligibleFixedIds?: string[];
  head: string;
  followUp?: boolean;
  incremental?: boolean;
  changedPaths?: Set<string>;
}): {
  findings: ReviewFinding[];
  newFindings: ReviewFinding[];
  resolved: ReviewFinding[];
  unchangedSuggestions: number;
  hiddenFindings: ReadonlySet<ReviewFinding>;
  rejected: DroppedFinding[];
} {
  const resolvedThreads = new Set(
    options.threads?.filter((t) => t.resolved).map((t) => t.findingId),
  );
  const knownThreads = new Set(options.threads?.map((t) => t.findingId));
  const eligible = new Set(options.eligibleFixedIds ?? []);
  const knownIds = new Set(knownThreads);
  for (const finding of options.previous) knownIds.add(finding.id);
  const hiddenFindings = new Set<ReviewFinding>();
  const current = options.current.filter((finding, index) => {
    // Policy-hidden findings are neither validation nor configuration drops.
    if (options.followUp && hideFollowUpFinding(finding, knownIds)) {
      hiddenFindings.add(finding);
      return false;
    }
    return options.include?.(finding, index) ?? true;
  });
  const currentIds = new Set(current.map((finding) => finding.id));
  const fixed = new Set(
    (options.fixedIds ?? []).filter(
      (id) => eligible.has(id) && !currentIds.has(id),
    ),
  );
  const byId = new Map<string, ReviewFinding>();
  const resolved: ReviewFinding[] = [];
  for (const finding of options.previous) {
    let next = { ...finding, isNew: false };
    if (
      finding.state === "dismissed" ||
      (finding.state === "resolved" && resolvedThreads.has(finding.id))
    )
      next.pendingThreadAction = undefined;
    if (
      resolvedThreads.has(finding.id) &&
      finding.state !== "resolved" &&
      finding.pendingThreadAction !== "reopen"
    ) {
      next = { ...next, state: "dismissed" };
    } else if (fixed.has(finding.id) && finding.state !== "dismissed") {
      next = {
        ...next,
        state: "resolved",
        fixedIn: options.head,
        pendingThreadAction: "resolve",
      };
      resolved.push(next);
    } else if (
      finding.state === "resolved" &&
      finding.fixedIn &&
      knownThreads.has(finding.id) &&
      !resolvedThreads.has(finding.id) &&
      !currentIds.has(finding.id)
    ) {
      next = { ...next, pendingThreadAction: "resolve" };
      resolved.push(next);
    }
    byId.set(next.id, next);
  }
  let unchangedSuggestions = 0;
  const newFindings: ReviewFinding[] = [];
  for (const finding of current) {
    const previous = byId.get(finding.id);
    if (previous?.state === "resolved" && previous.fixedIn) {
      const next: ReviewFinding = {
        ...previous,
        ...finding,
        threadId: previous.threadId,
        threadUrl: previous.threadUrl,
        state: "open",
        fixedIn: undefined,
        pendingThreadAction: resolvedThreads.has(finding.id)
          ? "reopen"
          : undefined,
        isNew: !knownThreads.has(finding.id) && !previous.threadId,
      };
      byId.set(next.id, next);
      if (next.isNew) newFindings.push(next);
      continue;
    }
    if (
      resolvedThreads.has(finding.id) &&
      previous?.pendingThreadAction !== "reopen"
    ) {
      byId.set(finding.id, {
        ...finding,
        ...byId.get(finding.id),
        state:
          byId.get(finding.id)?.state === "resolved" ? "resolved" : "dismissed",
      });
      continue;
    }
    if (previous) {
      byId.set(finding.id, {
        ...previous,
        ...finding,
        threadId: previous.threadId,
        threadUrl: previous.threadUrl,
        state: previous.state,
        fixedIn: previous.fixedIn,
        isNew: false,
      });
      continue;
    }
    if (
      options.incremental &&
      finding.severity === "P2" &&
      !finding.security &&
      finding.optionalSuggestion === true &&
      options.changedPaths &&
      !options.changedPaths.has(finding.path)
    ) {
      unchangedSuggestions++;
      continue;
    }
    const knownThread = knownThreads.has(finding.id);
    const next: ReviewFinding = {
      ...finding,
      state: "open",
      isNew: !knownThread,
    };
    byId.set(next.id, next);
    if (!knownThread) newFindings.push(next);
  }
  return {
    findings: [...byId.values()],
    newFindings: newFindings.map((finding) => byId.get(finding.id)!),
    resolved,
    unchangedSuggestions,
    hiddenFindings,
    rejected: (options.rejected ?? []).filter(
      (drop) =>
        !options.followUp ||
        !drop.nonSecurityP2Id ||
        knownIds.has(drop.nonSecurityP2Id),
    ),
  };
}
