import { GitlabApiError, type GitlabClient } from "../api/client";
import type { GitlabDiscussion, GitlabMr, GitlabMrChanges } from "../types";
import {
  findReviewSummaryRange,
  decodeFindingMarker,
  decodeReviewState,
  type ReviewState,
  type ReviewStateFinding,
} from "../../core/review/markers";
import {
  renderCheckRun,
  renderReviewSummary,
  renderReviewStateNote,
  ReviewOutputBudgetError,
  type ReviewRenderInput,
} from "../../core/review/render";
import type { ReviewFinding } from "../../core/review/validated/types";
import { normalizeFinding } from "../../core/review/validated/finding";
import { changedFindingCandidates } from "../../core/review/incremental";
import { findOwnTrackingNote } from "./post-target";
import {
  fixedReplyBody,
  proseFreeState,
  lastFixedIn,
} from "../../core/review/state-retention";
import { isGitlabHosted } from "../context";

const warned = new Set<string>();
export function warnCapability(capability: string, error: unknown): void {
  if (warned.has(capability)) return;
  warned.add(capability);
  console.warn(
    `GitLab ${capability} unavailable; review continues. ${error instanceof Error ? error.message : String(error)}`,
  );
}

export function hasGitlabWriteAccess(member: {
  access_level: number;
  expires_at?: string | null;
}): boolean {
  return (
    member.access_level >= 30 &&
    (!member.expires_at ||
      member.expires_at >= new Date().toISOString().slice(0, 10))
  );
}

export async function loadReviewMemory(
  client: GitlabClient,
  projectId: string | number,
  mrIid: number,
  currentUser = client.getCurrentUser(),
) {
  const [user, notes] = await Promise.all([
    currentUser,
    client.listNotes(projectId, mrIid),
  ]);
  const note = findOwnTrackingNote(notes, user.id);
  return { user, note, state: note ? decodeReviewState(note.body) : null };
}

export function discussionFinding(
  discussion: GitlabDiscussion,
  userId: number,
) {
  const note = discussion.notes.find(
    (note) => note.author?.id === userId && decodeFindingMarker(note.body),
  );
  if (!note) return null;
  return { note, marker: decodeFindingMarker(note.body)! };
}

/**
 * The state of an owned discussion that is missing from saved state. Droid
 * posts its fixed reply right before it resolves the discussion, and a kept
 * resolved record stays resolved whatever happens to the discussion later, so
 * a resolved discussion with that reply is restored as resolved. GitLab never
 * keeps `fixedIn` for a kept record, so none is restored here either.
 */
export function recoveredDiscussionState(
  discussion: GitlabDiscussion,
  note: GitlabDiscussion["notes"][number],
  userId: number,
): ReviewStateFinding["state"] {
  if (!note.resolved) return "open";
  return lastFixedIn(
    discussion.notes.map((reply) => ({
      body: reply.body,
      byDroid: reply.author?.id === userId,
    })),
  )
    ? "resolved"
    : "dismissed";
}

export function reconcileDiscussionState(
  state: ReviewState,
  discussions: GitlabDiscussion[],
  userId: number,
): ReviewState {
  return {
    ...state,
    findings: state.findings.map((finding) => {
      if (finding.state !== "open") return { ...finding };
      const discussion = discussions.find(
        (d) => d.id === (finding.threadId ?? finding.thread),
      );
      const own = discussion && discussionFinding(discussion, userId);
      // A human-resolved discussion is a dismissal, never evidence of a fix.
      if (own?.note.resolved) return { ...finding, state: "dismissed" };
      return { ...finding };
    }),
  };
}

export function findingFromState(entry: ReviewStateFinding): ReviewFinding {
  const threadId = entry.threadId ?? entry.thread;
  const finding =
    entry.finding ??
    normalizeFinding({
      id: entry.id,
      severity: entry.sev,
      title: entry.title ?? entry.id,
      path: entry.path ?? "",
      line: entry.line,
      body: entry.body ?? entry.title ?? entry.id,
    });
  return {
    ...finding,
    state: entry.state,
    isNew: false,
    ...(typeof threadId === "string" ? { threadId } : {}),
    ...(entry.url ? { threadUrl: entry.url } : {}),
  };
}

export function stateFinding(finding: ReviewFinding): ReviewStateFinding {
  return {
    id: finding.id,
    sev: finding.severity,
    state: finding.state ?? "open",
    path: finding.path,
    ...(finding.line ? { line: finding.line } : {}),
    title: finding.title,
    body: finding.body,
    ...(typeof finding.threadId === "string"
      ? { threadId: finding.threadId, thread: finding.threadId }
      : {}),
    ...(finding.threadUrl ? { url: finding.threadUrl } : {}),
    finding,
  };
}

/**
 * Compares each head with the current head at most once, so a covered-head
 * comparison and an anchor group sharing that head make one request.
 */
export function headComparer(
  client: GitlabClient,
  projectId: string | number,
  diffRefs: GitlabMrChanges["diff_refs"],
): (from: string) => Promise<GitlabMrChanges> {
  const comparisons = new Map<string, Promise<GitlabMrChanges>>();
  return (from) => {
    let comparison = comparisons.get(from);
    if (!comparison) {
      comparison = client
        .compare(projectId, from, diffRefs.head_sha)
        .then((result) => {
          if (result.compare_timeout)
            throw new Error("Incremental comparison timed out");
          return { changes: result.diffs, diff_refs: diffRefs };
        });
      comparisons.set(from, comparison);
    }
    return comparison;
  };
}

/**
 * General and security reviews advance separate heads, so a retained
 * finding's coordinates belong to the head that last reported it, which need
 * not be the head this run's review diff starts from. Each open finding is
 * checked against the diff from its own head; a failed comparison skips only
 * the findings anchored there.
 */
export async function changedRetainedFindings(options: {
  findings: ReviewStateFinding[];
  discussions: GitlabDiscussion[];
  userId: number;
  coveredHead: string;
  currentHead: string;
  diffFrom: (head: string) => Promise<string>;
  /** The configured review ignore policy; ignored findings are never eligible. */
  isIgnored: (path: string) => boolean;
}): Promise<ReviewFinding[]> {
  const markerHeads = new Map<string, string>();
  for (const discussion of options.discussions) {
    const owned = discussionFinding(discussion, options.userId);
    if (owned?.marker.head) markerHeads.set(owned.marker.id, owned.marker.head);
  }
  const open = options.findings
    .filter((entry) => entry.state === "open")
    .map(findingFromState)
    .filter(
      (finding) =>
        !options.isIgnored(finding.path) &&
        !(finding.oldPath && options.isIgnored(finding.oldPath)),
    );
  const byAnchor = new Map<string, ReviewFinding[]>();
  for (const finding of open) {
    const anchor =
      finding.anchorHead ?? markerHeads.get(finding.id) ?? options.coveredHead;
    if (!anchor || anchor === options.currentHead) continue;
    const group = byAnchor.get(anchor) ?? [];
    group.push(finding);
    byAnchor.set(anchor, group);
  }
  // Rows, not ids: the stored state may repeat an id across rows.
  const changed = new Set<ReviewFinding>();
  for (const [anchor, group] of byAnchor) {
    try {
      const diff = await options.diffFrom(anchor);
      for (const finding of changedFindingCandidates(group, diff))
        changed.add(finding);
    } catch (error) {
      warnCapability(
        "fixed-finding eligibility (auto-resolution skipped)",
        error,
      );
    }
  }
  return open.filter((finding) => changed.has(finding));
}
export function renderGitlabSummary(input: ReviewRenderInput): string {
  try {
    return renderReviewSummary({ ...input, platform: "gitlab" });
  } catch (error) {
    if (!(error instanceof ReviewOutputBudgetError)) throw error;
    const failed: ReviewRenderInput = {
      platform: "gitlab",
      state: "failed",
      head: input.head,
      base: input.base,
      repositoryUrl: input.repositoryUrl,
      jobUrl: input.jobUrl,
      error: error.message,
      errorCode: error.errorCode,
      findings: input.findings,
      reviewState: input.reviewState,
    };
    // The last tier has no prose left to drop, so its error propagates.
    for (const tier of [failed, { ...failed, findings: undefined }])
      try {
        return renderReviewSummary(tier);
      } catch {}
    return renderReviewSummary({
      ...failed,
      findings: undefined,
      reviewState: input.reviewState && proseFreeState(input.reviewState),
    });
  }
}

export function descriptionWithReview(
  description: string,
  body: string,
): string {
  const start = "<!-- droid-review-description:start -->";
  const end = "<!-- droid-review-description:end -->";
  const block = `${start}\n${body}\n${end}`;
  const range = findReviewSummaryRange(description, "gitlab");
  if (range)
    return (
      description.slice(0, range.start) + block + description.slice(range.end)
    );
  return description ? `${description}\n\n${block}` : block;
}

/** The hidden state note remains even when visible summaries are disabled. */
export function stateOnlyNote(input: ReviewRenderInput): string {
  return renderReviewStateNote(input.reviewState);
}

export async function updateReviewStatus(
  client: GitlabClient,
  projectId: string | number,
  sha: string,
  input: ReviewRenderInput,
  enabled = true,
  phase?: "queued" | "in_progress",
  mr?: Pick<GitlabMr, "iid" | "source_project_id" | "target_project_id">,
): Promise<void> {
  if (!enabled || !sha) return;
  const env = process.env;
  const hosted = isGitlabHosted();
  if (
    hosted &&
    env.FACTORY_SKIP_FORK_STATUS === "true" &&
    mr &&
    String(mr.source_project_id) !== String(mr.target_project_id)
  ) {
    console.log(
      "Skipping the commit status: FACTORY_SKIP_FORK_STATUS is set and this merge request comes from a fork.",
    );
    return;
  }
  const ref =
    hosted && env.GITLAB_STATUS_SEND_REF === "true" && mr
      ? `refs/merge-requests/${mr.iid}/head`
      : undefined;
  const resolvedPhase =
    phase ?? (input.state === "in_progress" ? "in_progress" : "completed");
  const rendered = renderCheckRun({ ...input, phase: resolvedPhase });
  // Commit statuses have no neutral result or markdown text. Nonblocking
  // findings/errors are successful statuses; the sticky note carries detail.
  const state =
    resolvedPhase === "queued"
      ? "pending"
      : resolvedPhase === "in_progress"
        ? "running"
        : input.blocked
          ? "failed"
          : input.state === "skipped"
            ? "skipped"
            : "success";
  try {
    await client.setCommitStatus(projectId, sha, {
      state,
      name: env.REVIEW_STATUS_NAME?.trim() || "Droid Review",
      description: rendered.title.slice(0, 255),
      ...(input.jobUrl ? { target_url: input.jobUrl } : {}),
      ...(ref ? { ref } : {}),
    });
  } catch (error) {
    warnCapability("commit status", error);
  }
}

export type LifecycleAwardContext = {
  projectId: string;
  mrIid: number;
  id: number;
};

export async function updateLifecycleAward(
  client: GitlabClient,
  projectId: string | number,
  mrIid: number,
  phase: "running" | "clean" | "done",
  enabled = true,
  knownOwnAward?: LifecycleAwardContext | null,
): Promise<LifecycleAwardContext | null> {
  if (!enabled) return null;
  try {
    // Never enumerate reactions, including human thumbs. The parent shell
    // carries only the actual ID returned by our pre-model award creation.
    if (
      knownOwnAward &&
      knownOwnAward.projectId === String(projectId) &&
      knownOwnAward.mrIid === mrIid &&
      Number.isSafeInteger(knownOwnAward.id) &&
      knownOwnAward.id > 0
    )
      await client.removeAward(projectId, mrIid, knownOwnAward.id);
    // Failures are explained by the review note, not an ambiguous award.
    const target =
      phase === "running" ? "eyes" : phase === "clean" ? "tada" : null;
    if (!target) return null;
    const award = await client.addAward(projectId, mrIid, target);
    return Number.isSafeInteger(award.id) && award.id > 0
      ? { projectId: String(projectId), mrIid, id: award.id }
      : null;
  } catch (error) {
    warnCapability("lifecycle award emoji", error);
    return null;
  }
}

export async function resolveFixedDiscussions(options: {
  client: GitlabClient;
  projectId: string | number;
  mr: GitlabMr;
  state: ReviewState;
  discussions: GitlabDiscussion[];
  userId: number;
  fixed: Array<{ id: string; evidence: string }>;
  changedPaths: string[];
  enabled: boolean;
}): Promise<{ state: ReviewState; resolved: ReviewFinding[] }> {
  const { client, projectId, mr, discussions, userId } = options;
  const state = reconcileDiscussionState(options.state, discussions, userId);
  const resolved: ReviewFinding[] = [];
  for (const finding of state.findings) {
    if (
      !options.enabled ||
      finding.state !== "open" ||
      !finding.path ||
      !options.changedPaths.includes(finding.path)
    )
      continue;
    if (
      !options.fixed.some(
        (fixed) => fixed.id === finding.id && fixed.evidence.trim(),
      )
    )
      continue;
    const discussion = discussions.find(
      (d) => d.id === (finding.threadId ?? finding.thread),
    );
    const own = discussion && discussionFinding(discussion, userId);
    if (
      !discussion ||
      own?.marker.id !== finding.id ||
      !own.note.resolvable ||
      own.note.resolved
    )
      continue;
    try {
      await client.replyToDiscussion(
        projectId,
        mr.iid,
        discussion.id,
        fixedReplyBody(mr.diff_refs.head_sha),
      );
      await client.resolveDiscussion(projectId, mr.iid, discussion.id);
      finding.state = "resolved";
      resolved.push({
        ...findingFromState(finding),
        state: "resolved",
        fixedIn: mr.diff_refs.head_sha,
      });
    } catch (error) {
      warnCapability("discussion auto-resolution", error);
    }
  }
  return { state, resolved };
}

export function isMissingFile(error: unknown): boolean {
  return error instanceof GitlabApiError && error.status === 404;
}
