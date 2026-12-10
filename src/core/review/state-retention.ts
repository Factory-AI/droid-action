import type { ReviewState, ReviewStateFinding } from "./markers";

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
 * Keeps only each record's identity, state, location and title. It loses
 * everything held only in `finding` (fixedIn, category, security, side,
 * outside_diff, pendingThreadAction), so use it only when nothing larger fits.
 */
export function identityOnlyState(state: ReviewState): ReviewState {
  return {
    ...state,
    findings: state.findings.map(
      ({ finding: _finding, body: _body, ...finding }) => finding,
    ),
  };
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
