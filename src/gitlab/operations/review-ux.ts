import * as fs from "fs/promises";
import * as path from "path";
import { GitlabApiError, type GitlabClient } from "../api/client";
import type { GitlabCommitStatus, GitlabDiscussion, GitlabMr } from "../types";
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
import { findOwnTrackingNote } from "./post-target";
import {
  fixedReplyBody,
  proseFreeState,
  lastFixedIn,
} from "../../core/review/state-retention";
import { isGitlabHosted } from "../context";
import { DEFAULT_REVIEW_CHECK_NAME } from "../../core/review/config";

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

/** A positive integer field of a GitLab response, else null. */
function positiveField(response: unknown, key: string): number | null {
  if (!response || typeof response !== "object") return null;
  const value: unknown = Reflect.get(response, key);
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : null;
}

/** The marker's job: where it is, and whether its last write left it open. */
type StatusJob = {
  job: number;
  pipeline: number | null;
  ref?: string;
  open: boolean;
};

/**
 * Tells the hosted caller which job this run's statuses are on (see
 * gitlab/run-review.sh), replacing the file only when the job changed. When
 * the job changed because a newer pipeline appeared, the earlier job would
 * stay open in its pipeline, so it is closed first.
 */
async function recordStatusWritten(
  write: StatusJob,
  close: (pipeline: number, ref?: string) => Promise<unknown>,
): Promise<void> {
  const file = process.env.DROID_STATUS_WRITTEN_FILE;
  if (!file) return;
  const jobFile = path.join(path.dirname(file), "status-pipeline");
  const earlier: StatusJob | null = await fs
    .readFile(jobFile, "utf8")
    .then((text) => JSON.parse(text))
    .catch(() => null);
  // Writing to a closed job would add a second, canceled job beside it, and
  // in the same pipeline the cancel would land on the new job.
  if (
    earlier?.pipeline &&
    write.pipeline &&
    earlier.pipeline !== write.pipeline &&
    earlier.job !== write.job &&
    earlier.open
  )
    await close(earlier.pipeline, earlier.ref).catch((error) =>
      warnCapability("closing the earlier commit status", error),
    );
  const content = `${process.env.GITLAB_RUN_ID ?? ""}\n${write.job}\n`;
  try {
    if ((await fs.readFile(file, "utf8").catch(() => null)) !== content) {
      await fs.writeFile(`${file}.tmp`, content);
      await fs.rename(`${file}.tmp`, file);
    }
    await fs.writeFile(`${jobFile}.tmp`, JSON.stringify(write));
    await fs.rename(`${jobFile}.tmp`, jobFile);
  } catch (error) {
    console.warn(
      `Could not write the status-written marker: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Whether the status-written marker names this run and a job. */
export async function statusWrittenByThisRun(): Promise<boolean> {
  const file = process.env.DROID_STATUS_WRITTEN_FILE;
  const runId = process.env.GITLAB_RUN_ID;
  if (!file || !runId) return false;
  const content = await fs.readFile(file, "utf8").catch(() => "");
  return /^([^\n]*)\n[1-9]\d*\n$/.exec(content)?.[1] === runId;
}

function reviewStatusName(): string {
  return process.env.REVIEW_STATUS_NAME?.trim() || DEFAULT_REVIEW_CHECK_NAME;
}

/** The ref review statuses are written with, when one is sent. */
function reviewStatusRef(mr?: Pick<GitlabMr, "iid">): string | undefined {
  return isGitlabHosted() && process.env.GITLAB_STATUS_SEND_REF === "true" && mr
    ? `refs/merge-requests/${mr.iid}/head`
    : undefined;
}

/**
 * This bot's review statuses on `sha` under the ref its writes use, newest
 * first, or null when GitLab could not list them.
 */
async function ownReviewStatuses(
  client: GitlabClient,
  projectId: string | number,
  sha: string,
  userId: number,
  mr: Pick<GitlabMr, "iid">,
): Promise<GitlabCommitStatus[] | null> {
  const name = reviewStatusName();
  const ref = reviewStatusRef(mr);
  try {
    const statuses = await client.listCommitStatuses(projectId, sha, name, ref);
    return statuses
      .filter(
        (status) =>
          status.name === name &&
          status.author?.id === userId &&
          (!ref || status.ref === ref),
      )
      .sort((a, b) => b.id - a.id);
  } catch (error) {
    warnCapability("earlier commit statuses", error);
    return null;
  }
}

/**
 * Written ahead of a carried-over run failure's own title ("No new changes
 * since …"), which alone would read as a threshold failure.
 */
const RUN_FAILED_TITLE = "Review failed";

/**
 * The titles `renderCheckRun` gives a status `updateReviewStatus` writes as
 * failed because a threshold blocked: a finished review with open findings,
 * or a skip of a blocked head. Only these are recomputed from the current
 * findings. Any other failed status from this bot's user, whatever wrote it,
 * is a failed run and stays failed.
 */
const GATE_FAILURE_TITLE =
  /^(?:Found \d+ issues? \((?:\d+ P[0-2](?:, \d+ P[0-2])*)?\)|No new changes since [0-9a-f]{7}|Review skipped(?: \(.*)?)$/;

/**
 * What a skip of an already reviewed `head` posts instead of `skipped`, from
 * the newest success or failed status this bot gave `reviewedHead` (the head
 * itself, or the head whose diff it shares): success for a success or a
 * threshold failure, because the caller has recomputed the gate, and failed
 * for any other failure, including a run failure on `head` itself. Without
 * complete evidence it never inherits a pass: null (post nothing, leaving the
 * head's status as it is) while a review status on `head` is still open or
 * its statuses cannot be read, and `skipped` when `reviewedHead`'s cannot be
 * read, one is still open there, or it has no terminal status from this bot.
 */ export async function reviewedSkipStatus(
  client: GitlabClient,
  projectId: string | number,
  options: {
    head: string;
    reviewedHead: string;
    userId: number;
    mr: Pick<GitlabMr, "iid">;
  },
): Promise<"success" | "failed" | "skipped" | null> {
  const { head, reviewedHead, userId, mr } = options;
  // Moving to a newer pipeline cancels the earlier pipeline's job after the
  // new one is written, so a canceled status can be newer than an open one.
  const open = (statuses: GitlabCommitStatus[]) => {
    const newest = statuses.find((status) => status.status !== "canceled");
    return newest?.status === "pending" || newest?.status === "running";
  };
  const terminal = (statuses: GitlabCommitStatus[]) =>
    statuses.find(
      (status) => status.status === "success" || status.status === "failed",
    );
  const runFailure = (status?: GitlabCommitStatus) =>
    status?.status === "failed" &&
    !GATE_FAILURE_TITLE.test(status.description ?? "");
  const current = await ownReviewStatuses(client, projectId, head, userId, mr);
  if (!current || open(current)) return null;
  if (runFailure(terminal(current))) return "failed";
  const reviewed =
    reviewedHead === head
      ? current
      : await ownReviewStatuses(client, projectId, reviewedHead, userId, mr);
  if (!reviewed || open(reviewed)) return "skipped";
  const result = terminal(reviewed);
  if (!result) return "skipped";
  return runFailure(result) ? "failed" : "success";
}
/**
 * Resolves the job id when GitLab accepted the status with one, else null.
 * An accepted status also updates the status-written marker.
 */
export async function updateReviewStatus(
  client: GitlabClient,
  projectId: string | number,
  sha: string,
  input: ReviewRenderInput,
  enabled = true,
  phase?: "queued" | "in_progress",
  mr?: Pick<GitlabMr, "iid" | "source_project_id" | "target_project_id">,
  /** What a skip posts instead of `skipped`, for a head already reviewed. */
  skippedAs?: "success" | "failed" | "skipped",
): Promise<number | null> {
  if (!enabled || !sha) return null;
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
    return null;
  }
  const ref = reviewStatusRef(mr);
  const resolvedPhase =
    phase ?? (input.state === "in_progress" ? "in_progress" : "completed");
  const rendered = renderCheckRun({ ...input, phase: resolvedPhase });
  // Commit statuses have no neutral result or markdown text. Nonblocking
  // findings/errors are successful statuses; the sticky note carries detail.
  // In GitLab CI the failed job shows a failed run; a hosted run has no such
  // job, so the status has to show it.
  const state =
    resolvedPhase === "queued"
      ? "pending"
      : resolvedPhase === "in_progress"
        ? "running"
        : input.blocked || (hosted && input.state === "failed")
          ? "failed"
          : input.state === "skipped"
            ? (skippedAs ?? "skipped")
            : "success";
  const name = reviewStatusName();
  try {
    const response = await client.setCommitStatus(projectId, sha, {
      state,
      name,
      // A carried-over run failure keeps naming one, so a later skip of
      // this head carries it over too.
      description: (state === "failed" &&
      !input.blocked &&
      skippedAs === "failed"
        ? `${RUN_FAILED_TITLE} (${rendered.title})`
        : rendered.title
      ).slice(0, 255),
      ...(input.jobUrl ? { target_url: input.jobUrl } : {}),
      ...(ref ? { ref } : {}),
    });
    const id = positiveField(response, "id");
    if (id !== null)
      await recordStatusWritten(
        {
          job: id,
          pipeline: positiveField(response, "pipeline_id"),
          ref,
          open: state === "pending" || state === "running",
        },
        // GitLab reuses the open job only for the ref parameter it was given.
        (pipeline, earlierRef) =>
          client.setCommitStatus(projectId, sha, {
            state: "canceled",
            name,
            description: "Moved to a newer pipeline",
            pipeline_id: pipeline,
            ...(earlierRef ? { ref: earlierRef } : {}),
          }),
      );
    return id;
  } catch (error) {
    warnCapability("commit status", error);
    return null;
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
