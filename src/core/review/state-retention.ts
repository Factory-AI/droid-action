import type { ReviewState, ReviewStateFinding } from "./markers";
import type { ReviewRenderInput } from "./render/types";
import type { ReviewFinding } from "./validated/types";
import { redactSecrets } from "./render/helpers";

/** Whether the record has a GitHub thread, GitLab discussion, or comment to act on. */
export function isThreadBackedStateFinding(item: ReviewStateFinding): boolean {
  return (
    item.threadId !== undefined ||
    item.thread !== undefined ||
    item.commentId !== undefined ||
    item.finding?.threadId !== undefined
  );
}

/**
 * Closed records may be compacted and dropped. A pending thread action only
 * counts as open work when there is a thread to act on: thread-less fixed
 * findings keep `pendingThreadAction` forever, and only their state and
 * `fixedIn` are read again.
 */
export function isClosedStateFinding(item: ReviewStateFinding): boolean {
  return (
    item.state !== "open" &&
    !(item.finding?.pendingThreadAction && isThreadBackedStateFinding(item))
  );
}

/**
 * Closed thread-backed records that may be dropped, because the next post
 * reloads them from their threads. A dismissed record that Droid had fixed
 * stays: its thread still holds Droid's fixed reply, so reloading it would
 * turn the dismissal back into a fix.
 */
export function isDroppableStateFinding(item: ReviewStateFinding): boolean {
  return (
    isClosedStateFinding(item) &&
    isThreadBackedStateFinding(item) &&
    !(item.state === "dismissed" && item.finding?.fixedIn)
  );
}

/**
 * Keeps every record's identity, location and title, and the lifecycle and
 * policy fields that later runs read (fixedIn, category, security, side,
 * outside_diff, pendingThreadAction), but no prose. Use it only when nothing
 * larger fits.
 */
export function proseFreeState(state: ReviewState): ReviewState {
  return {
    ...state,
    findings: state.findings.map(({ body: _body, finding, ...item }) =>
      finding ? { ...item, finding: proseFreeFinding(finding) } : item,
    ),
  };
}

/**
 * The failed summaries to try, in order, each carrying less: first without
 * the findings list, then with no prose in the state. Callers decide what
 * happens when none of them fits.
 */
export function failedSummaryTiers(
  failed: ReviewRenderInput,
): ReviewRenderInput[] {
  const withoutList = { ...failed, findings: undefined };
  return [
    failed,
    withoutList,
    {
      ...withoutList,
      reviewState: failed.reviewState && proseFreeState(failed.reviewState),
    },
  ];
}

function proseFreeFinding(finding: ReviewFinding): ReviewFinding {
  return {
    id: finding.id,
    title: finding.title,
    severity: finding.severity,
    category: finding.category,
    security: finding.security,
    ...(finding.securitySeverity
      ? { securitySeverity: finding.securitySeverity }
      : {}),
    path: finding.path,
    ...(finding.oldPath ? { oldPath: finding.oldPath } : {}),
    line: finding.line,
    startLine: finding.startLine,
    side: finding.side,
    also_at: [],
    body: "",
    why: "",
    verification: "",
    agent_prompt: "",
    outside_diff: finding.outside_diff,
    ...(finding.threadId !== undefined ? { threadId: finding.threadId } : {}),
    ...(finding.threadUrl ? { threadUrl: finding.threadUrl } : {}),
    ...(finding.state ? { state: finding.state } : {}),
    ...(finding.fixedIn ? { fixedIn: finding.fixedIn } : {}),
    ...(finding.pendingThreadAction
      ? { pendingThreadAction: finding.pendingThreadAction }
      : {}),
  };
}

/** Far above real finding titles, which nothing upstream bounds. */
export const MAX_CLOSED_TITLE_CHARS = 1000;

/**
 * The title a closed record keeps. Redaction runs on the whole title first,
 * so the cut can never leave part of a credential behind.
 */
export function closedTitle(title: string): string {
  if (title.length <= MAX_CLOSED_TITLE_CHARS) return title;
  return [...redactSecrets(title)].slice(0, MAX_CLOSED_TITLE_CHARS).join("");
}

const FIXED_REPLY = /^✅ Fixed in ([a-f0-9]{7})\.$/;

/** The reply Droid posts when it resolves a thread it found fixed. */
export function fixedReplyBody(head: string): string {
  return `✅ Fixed in ${head.slice(0, 7)}.`;
}

/** The short fix commit from a reply written by `fixedReplyBody`. */
export function fixedInFromReply(body: string): string | undefined {
  return FIXED_REPLY.exec(body)?.[1];
}

/**
 * The fix commit from the last fixed reply Droid wrote. A finding fixed,
 * reopened and fixed again carries one reply per fix, and the last one is
 * the fix that still stands.
 */
export function lastFixedIn(
  replies: ReadonlyArray<{ body: string; byDroid: boolean }>,
): string | undefined {
  for (let index = replies.length - 1; index >= 0; index--) {
    const reply = replies[index]!;
    const fixedIn = reply.byDroid ? fixedInFromReply(reply.body) : undefined;
    if (fixedIn) return fixedIn;
  }
  return undefined;
}
