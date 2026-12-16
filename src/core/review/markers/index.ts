import { record } from "../validated/finding";
import { normalizeFinding } from "../validated/finding";
import type { ReviewFinding, ReviewSeverity } from "../validated/types";
import { redactSecrets } from "../render/helpers";
import { outputBytes } from "../render/budget";
import { reviewCheckNameFromEnvironment } from "../config";
import {
  closedTitle,
  compareClosedStateDropOrder,
  isClosedStateFinding as closed,
} from "../state-retention";

export const SUMMARY_MARKER = "<!-- droid-review-summary:v1 -->";
const SUMMARY_MARKER_PATTERN =
  /^<!--\s*droid-review-summary:v1(?:\s+name=(\S+))?\s*-->$/;

/** Percent-encoding leaves no whitespace or `>`, so a name cannot end the comment. */
function nameAttribute(checkName: string | undefined): string {
  return checkName ? ` name=${encodeURIComponent(checkName)}` : "";
}

/**
 * A named check's summary carries its name, so each check keeps its own
 * comment and review state. Without a name the marker is the legacy one.
 */
export function summaryMarker(
  checkName = reviewCheckNameFromEnvironment(),
): string {
  return checkName
    ? `<!-- droid-review-summary:v1${nameAttribute(checkName)} -->`
    : SUMMARY_MARKER;
}
export type ReviewStateFinding = {
  id: string;
  sev: ReviewSeverity;
  thread?: string | number;
  state: "open" | "resolved" | "dismissed";
  path?: string;
  line?: number;
  title?: string;
  body?: string;
  /** GraphQL discussion node ID. `thread` remains the legacy numeric comment ID. */
  threadId?: string;
  commentId?: number;
  url?: string;
  finding?: ReviewFinding;
};
export type ReviewState = {
  head: string;
  base?: string;
  reviewed?: string[];
  findings: ReviewStateFinding[];
  depth?: string;
  paused?: boolean;
  autoRunCount?: number;
  diffHash?: string;
  /** Completed security analysis, bound to the reviewed source revision. */
  securityReviewedHead?: string;
  /**
   * Set once closed findings have been dropped for room, and kept from then
   * on: only their threads still hold them.
   */
  closedDropped?: boolean;
};
export type FindingMarker = {
  id: string;
  sev: ReviewSeverity;
  cat?: string;
  head?: string;
  /**
   * The displayed title as plain text. With `sev` and `security`, it lets
   * other tools read a finding without parsing the visible layout.
   */
  title?: string;
  security?: boolean;
};
export type ReviewMarker = { head: string; stale?: boolean };
export type SeverityCounts = {
  p0: number;
  p1: number;
  p2: number;
  security: number;
};

/** Escaping comment terminators prevents payload text from creating visible markup. */
function jsonMarker(name: string, value: unknown): string {
  return `<!-- ${name} ${JSON.stringify(value, (_key, item: unknown) =>
    typeof item === "string" ? redactSecrets(item) : item,
  )
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")} -->`;
}

/**
 * Machine markers are standalone top-level HTML comments, never examples in
 * model-written agent prompts, code spans, blockquotes, or collapsed details.
 * Do not search raw Markdown: an earlier fenced example is untrusted data.
 */
function topLevelCommentSpans(
  body: string,
): Array<{ text: string; start: number; end: number }> {
  const comments: Array<{ text: string; start: number; end: number }> = [];
  const lines = [...body.matchAll(/([^\r\n]*)(?:\r\n|\r|\n|$)/g)].filter(
    (line) => line[0].length > 0,
  );
  let fence: { char: string; length: number } | null = null;
  let inlineTicks = 0;
  let detailsDepth = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]![1]!;
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (
        fenceMatch &&
        fenceMatch[1]![0] === fence.char &&
        fenceMatch[1]!.length >= fence.length &&
        !fenceMatch[2]!.trim()
      )
        fence = null;
      continue;
    }
    if (/^(?: {0,3}>| {4}|\t)/.test(line)) continue;
    if (fenceMatch && inlineTicks === 0) {
      fence = { char: fenceMatch[1]![0]!, length: fenceMatch[1]!.length };
      continue;
    }
    if (!line.trim()) {
      inlineTicks = 0;
      continue;
    }
    if (inlineTicks === 0 && /^ {0,3}<!--/.test(line)) {
      const parts = [line.trimStart()];
      let end = i;
      while (!parts.at(-1)!.includes("-->") && end + 1 < lines.length) {
        // A truncated hand-edited marker must not swallow a later real one.
        if (/^ {0,3}<!--/.test(lines[end + 1]![1]!)) break;
        parts.push(lines[++end]![1]!);
      }
      const comment = parts.join("\n");
      if (/-->[ \t]*$/.test(comment)) {
        if (detailsDepth === 0)
          comments.push({
            text: comment.trimEnd(),
            start: lines[i]!.index! + line.length - line.trimStart().length,
            end: lines[end]!.index! + lines[end]![1]!.trimEnd().length,
          });
        i = end;
        continue;
      }
    }
    // Process tags and code delimiters in order, including multiline code spans.
    for (const match of line.matchAll(/`+|<\/?details(?:\s[^>]*)?>/gi)) {
      const prefix = line.slice(0, match.index).match(/\\+$/)?.[0].length ?? 0;
      if (prefix % 2) continue;
      if (match[0].startsWith("`")) {
        if (inlineTicks === 0) inlineTicks = match[0].length;
        else if (match[0].length === inlineTicks) inlineTicks = 0;
      } else if (inlineTicks === 0) {
        detailsDepth = Math.max(
          0,
          detailsDepth + (match[0].startsWith("</") ? -1 : 1),
        );
      }
    }
  }
  return comments;
}

function topLevelComments(body: string): string[] {
  return topLevelCommentSpans(body).map((comment) => comment.text);
}

/** Examples and ambiguous competing sessions never establish ownership. */
export function hasReviewSessionMarker(body: string, marker: string): boolean {
  const sessions = topLevelComments(body).filter((comment) =>
    /^<!-- droid-review-(?:active|completed):v1 /.test(comment),
  );
  return sessions.length === 1 && sessions[0] === marker;
}

/** Historical review text must not carry a prior session into a new summary. */
export function stripReviewSessionMarkers(body: string): string {
  const sessions = topLevelCommentSpans(body).filter((comment) =>
    /^<!-- droid-review-(?:active|completed):v1 /.test(comment.text),
  );
  for (const session of sessions.reverse())
    body = body.slice(0, session.start) + body.slice(session.end);
  return body;
}

/** Trusted standalone delimiter pair. Offsets address the original, unnormalized body. */
export function findTopLevelCommentRange(
  body: string,
  startMarker: string,
  endMarker: string,
): { start: number; end: number } | null {
  const markers = topLevelCommentSpans(body).filter(
    (comment) => comment.text === startMarker || comment.text === endMarker,
  );
  if (!markers.length) return null;
  if (
    markers.length !== 2 ||
    markers[0]!.text !== startMarker ||
    markers[1]!.text !== endMarker
  )
    throw new Error(
      "Description markers are incomplete or ambiguous; refusing to overwrite author text.",
    );
  return { start: markers[0]!.start, end: markers[1]!.end };
}

/** End is exclusive. Examples never claim ownership of author-written descriptions. */
export function findReviewSummaryRange(
  body: string,
  platform: "github" | "gitlab",
  checkName?: string,
): { start: number; end: number } | null {
  const { start, end } = reviewSummaryDelimiters(platform, checkName);
  return findTopLevelCommentRange(body, start, end);
}

export function reviewSummaryDelimiters(
  platform: "github" | "gitlab",
  checkName?: string,
): { start: string; end: string } {
  const name =
    platform === "github" ? "droid-review-summary" : "droid-review-description";
  return {
    start: `<!-- ${name}:start${nameAttribute(checkName)} -->`,
    end: `<!-- ${name}:end${nameAttribute(checkName)} -->`,
  };
}

function readJson(body: string, name: string): Record<string, unknown> | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `^<!--\\s*${escaped}\\s+(\\{[\\s\\S]*?\\})\\s*-->$`,
  );
  for (const comment of topLevelComments(body)) {
    const match = pattern.exec(comment);
    if (!match) continue;
    try {
      const value = record(JSON.parse(match[1]!));
      if (value) return value;
    } catch {
      // A hand-edited or truncated marker must not prevent finding a later valid marker.
    }
  }
  return null;
}

/** Whether `body` is the summary of exactly this check: named or not, never another. */
export function hasSummaryMarker(
  body: string,
  checkName = reviewCheckNameFromEnvironment(),
): boolean {
  const name = checkName ? encodeURIComponent(checkName) : undefined;
  return topLevelComments(body).some((comment) => {
    const match = SUMMARY_MARKER_PATTERN.exec(comment);
    return match !== null && match[1] === name;
  });
}

/** The summary marker `body` carries, whichever check it names. */
export function summaryMarkerIn(body: string): string | undefined {
  return topLevelComments(body).find((comment) =>
    SUMMARY_MARKER_PATTERN.test(comment),
  );
}
/**
 * Backstop for the closed findings in the hidden state, for writers that store
 * state without `fitReviewOutput` (state replacement, tracking-comment updates,
 * GitLab pause and resume notes). Summaries drop further, oldest thread-backed
 * first, only when they need the room.
 */
export const MAX_CLOSED_STATE_BYTES = 32 * 1024;

function markerBytes(value: unknown): number {
  // jsonMarker writes <, > and & as six-byte \u escapes.
  const json = JSON.stringify(value);
  return outputBytes(json) + 5 * (json.match(/[<>&]/g)?.length ?? 0);
}

/**
 * Closed findings keep only what deduplication, reopening, and later-round
 * context read. Their full text already lives in the review thread or in the
 * summary that reported them.
 */
function isCompactOpenFinding(finding: ReviewFinding): boolean {
  return (
    !finding.why &&
    !finding.verification &&
    !finding.agent_prompt &&
    !finding.also_at.length &&
    finding.suggestion === undefined
  );
}

function compactFindingRecord(
  finding: ReviewFinding,
  options: {
    closed: boolean;
    outerThreadId?: string;
    outerThread?: string | number;
    outerUrl?: string;
  },
): Record<string, unknown> {
  const keepNestedThreadId =
    !options.closed &&
    finding.threadId !== undefined &&
    finding.threadId !== options.outerThreadId &&
    finding.threadId !== options.outerThread;
  const keepNestedThreadUrl =
    !options.closed &&
    Boolean(finding.threadUrl) &&
    finding.threadUrl !== options.outerUrl;
  return {
    id: finding.id,
    title: options.closed ? closedTitle(finding.title) : finding.title,
    severity: finding.severity,
    category: finding.category,
    ...(finding.security
      ? { security: true, securitySeverity: finding.securitySeverity }
      : {}),
    ...(!options.closed && finding.cwe ? { cwe: finding.cwe } : {}),
    path: finding.path,
    ...(finding.oldPath ? { oldPath: finding.oldPath } : {}),
    ...(finding.line !== null ? { line: finding.line } : {}),
    ...(!options.closed && finding.startLine !== null
      ? { startLine: finding.startLine }
      : {}),
    ...(finding.side !== "RIGHT" ? { side: finding.side } : {}),
    body: options.closed ? "" : finding.body,
    ...(finding.outside_diff ? { outside_diff: true } : {}),
    ...(!options.closed && finding.source_guideline
      ? { source_guideline: finding.source_guideline }
      : {}),
    ...(finding.fixedIn ? { fixedIn: finding.fixedIn } : {}),
    ...(keepNestedThreadId ? { threadId: finding.threadId } : {}),
    ...(keepNestedThreadUrl ? { threadUrl: finding.threadUrl } : {}),
    ...(!options.closed && finding.isNew !== undefined
      ? { isNew: finding.isNew }
      : {}),
    ...(!options.closed && finding.pendingThreadAction
      ? { pendingThreadAction: finding.pendingThreadAction }
      : {}),
  };
}

function persistedItem(item: ReviewStateFinding): Record<string, unknown> {
  const finding = item.finding;
  if (!finding) {
    if (!closed(item)) return item;
    const { body: _body, ...rest } = item;
    return {
      ...rest,
      ...(rest.title ? { title: closedTitle(rest.title) } : {}),
    };
  }
  if (closed(item))
    return {
      state: item.state,
      threadId: item.threadId,
      thread: item.threadId === undefined ? item.thread : undefined,
      commentId: item.commentId,
      finding: compactFindingRecord(finding, { closed: true }),
    };
  if (isCompactOpenFinding(finding)) {
    const outerThread =
      item.thread !== undefined && item.thread !== item.threadId
        ? item.thread
        : undefined;
    return {
      state: item.state,
      threadId: item.threadId,
      thread: outerThread,
      commentId: item.commentId,
      url: item.url,
      finding: compactFindingRecord(finding, {
        closed: false,
        outerThreadId: item.threadId,
        outerThread,
        outerUrl: item.url,
      }),
    };
  }
  return {
    ...item,
    id: finding.id,
    sev: finding.severity,
    path: undefined,
    line: undefined,
    title: undefined,
    body: undefined,
    finding: { ...finding, state: item.state },
  };
}

/**
 * Drops closed findings, oldest first, until they fit their budget.
 * Droppable thread-backed ones go first because the next post reloads them
 * from their threads, and a finding Droid marked fixed is rebuilt as resolved
 * from its fixed reply. Open findings and pending work on a thread are never
 * dropped.
 */
function boundedFindings(state: ReviewState): Record<string, unknown>[] {
  const items = state.findings.map(persistedItem);
  const bytes = state.findings.map((item, index) =>
    closed(item) ? markerBytes(items[index]) + 1 : 0,
  );
  let total = bytes.reduce((sum, size) => sum + size, 0);
  if (total <= MAX_CLOSED_STATE_BYTES) return items;
  const order = state.findings
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => closed(item))
    .sort((a, b) => compareClosedStateDropOrder(a.item, b.item));
  const dropped = new Set<number>();
  for (const { index } of order) {
    if (total <= MAX_CLOSED_STATE_BYTES) break;
    total -= bytes[index]!;
    dropped.add(index);
  }
  return items.filter((_, index) => !dropped.has(index));
}

export function encodeReviewState(state: ReviewState): string {
  const findings = boundedFindings(state);
  return jsonMarker("droid-review-state:v1", {
    ...state,
    findings,
    ...(findings.length < state.findings.length ? { closedDropped: true } : {}),
  });
}
/** Only owned persisted state, never validator/model input, carries lifecycle metadata. */
function persistedFinding(value: unknown): ReviewFinding | undefined {
  const data = record(value);
  if (
    !data ||
    typeof data.path !== "string" ||
    (data.body !== undefined && typeof data.body !== "string")
  )
    return undefined;
  const finding = normalizeFinding(data);
  return {
    ...finding,
    // Keep omitted prompts empty on compact persisted records so decode/encode
    // round-trips (such as pause/resume) do not re-expand past the size cap.
    ...(data.agent_prompt === undefined ? { agent_prompt: "" } : {}),
    also_at: Array.isArray(data.also_at)
      ? data.also_at.flatMap((raw) => {
          const location = normalizeFinding({ also_at: [raw] }).also_at[0];
          const url = record(raw)?.url;
          return location
            ? [{ ...location, ...(typeof url === "string" ? { url } : {}) }]
            : [];
        })
      : [],
    ...(finding.source_guideline &&
    typeof record(data.source_guideline)?.url === "string"
      ? {
          source_guideline: {
            ...finding.source_guideline,
            url: String(record(data.source_guideline)!.url),
          },
        }
      : {}),
    ...(typeof data.threadUrl === "string"
      ? { threadUrl: data.threadUrl }
      : {}),
    ...(typeof data.threadId === "string" ||
    (typeof data.threadId === "number" &&
      Number.isSafeInteger(data.threadId) &&
      data.threadId > 0)
      ? { threadId: data.threadId }
      : {}),
    ...(data.state === "open" ||
    data.state === "resolved" ||
    data.state === "dismissed"
      ? { state: data.state }
      : {}),
    ...(typeof data.isNew === "boolean" ? { isNew: data.isNew } : {}),
    ...(typeof data.fixedIn === "string" &&
    /^[a-f0-9]{7,64}$/i.test(data.fixedIn)
      ? { fixedIn: data.fixedIn }
      : {}),
    ...(data.pendingThreadAction === "resolve" ||
    data.pendingThreadAction === "reopen"
      ? { pendingThreadAction: data.pendingThreadAction }
      : {}),
  };
}

export function decodeReviewState(body: string): ReviewState | null {
  const value = readJson(body, "droid-review-state:v1");
  if (
    !value ||
    typeof value.head !== "string" ||
    !Array.isArray(value.findings)
  )
    return null;
  const findings: ReviewStateFinding[] = value.findings.flatMap((raw) => {
    const f = record(raw);
    const finding =
      persistedFinding(f?.finding) ??
      (f &&
      typeof f.path === "string" &&
      (typeof f.body === "string" || typeof f.title === "string")
        ? normalizeFinding({ ...f, severity: f.sev, body: f.body || f.title })
        : undefined);
    if (
      !f ||
      (!finding &&
        (typeof f.id !== "string" ||
          !["P0", "P1", "P2"].includes(String(f.sev)))) ||
      !["open", "resolved", "dismissed"].includes(String(f.state))
    )
      return [];
    const outerThread =
      typeof f.thread === "string" || typeof f.thread === "number"
        ? f.thread
        : undefined;
    const outerThreadId =
      typeof f.threadId === "string" ? f.threadId : undefined;
    const outerUrl = typeof f.url === "string" ? f.url : undefined;
    const state = f.state as ReviewStateFinding["state"];
    const hydratedFinding =
      finding && (state === "open" || Boolean(finding.pendingThreadAction))
        ? {
            ...finding,
            ...(finding.state === undefined ? { state } : {}),
            ...(finding.threadId === undefined &&
            (outerThread !== undefined || outerThreadId !== undefined)
              ? { threadId: outerThread ?? outerThreadId }
              : {}),
            ...(!finding.threadUrl && outerUrl ? { threadUrl: outerUrl } : {}),
          }
        : finding;
    return [
      {
        id: hydratedFinding?.id ?? String(f.id),
        sev: hydratedFinding?.severity ?? (f.sev as ReviewSeverity),
        state,
        ...(outerThread !== undefined ? { thread: outerThread } : {}),
        ...(hydratedFinding
          ? {
              path: hydratedFinding.path,
              ...(hydratedFinding.line !== null
                ? { line: hydratedFinding.line }
                : {}),
              title: hydratedFinding.title,
              body: hydratedFinding.body,
              finding: hydratedFinding,
            }
          : {
              ...(typeof f.path === "string" ? { path: f.path } : {}),
              ...(typeof f.line === "number" &&
              Number.isSafeInteger(f.line) &&
              f.line > 0
                ? { line: f.line }
                : {}),
              ...(typeof f.title === "string" ? { title: f.title } : {}),
              ...(typeof f.body === "string" ? { body: f.body } : {}),
            }),
        ...(outerThreadId !== undefined ? { threadId: outerThreadId } : {}),
        ...(typeof f.commentId === "number" &&
        Number.isSafeInteger(f.commentId) &&
        f.commentId > 0
          ? { commentId: f.commentId }
          : {}),
        ...(outerUrl !== undefined ? { url: outerUrl } : {}),
      },
    ];
  });
  return {
    head: value.head,
    findings,
    ...(typeof value.base === "string" ? { base: value.base } : {}),
    ...(typeof value.depth === "string" ? { depth: value.depth } : {}),
    ...(typeof value.diffHash === "string" ? { diffHash: value.diffHash } : {}),
    ...(Array.isArray(value.reviewed)
      ? {
          reviewed: value.reviewed.filter(
            (v): v is string => typeof v === "string",
          ),
        }
      : {}),
    ...(typeof value.paused === "boolean" ? { paused: value.paused } : {}),
    ...(typeof value.securityReviewedHead === "string" &&
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value.securityReviewedHead)
      ? { securityReviewedHead: value.securityReviewedHead }
      : {}),
    ...(typeof value.autoRunCount === "number" &&
    Number.isSafeInteger(value.autoRunCount) &&
    value.autoRunCount >= 0
      ? { autoRunCount: value.autoRunCount }
      : {}),
    ...(value.closedDropped === true ? { closedDropped: true } : {}),
  };
}
export function encodeFindingMarker(marker: FindingMarker): string {
  return jsonMarker("droid-finding:v1", marker);
}
export function decodeFindingMarker(body: string): FindingMarker | null {
  const value = readJson(body, "droid-finding:v1");
  if (
    !value ||
    typeof value.id !== "string" ||
    !["P0", "P1", "P2"].includes(String(value.sev))
  )
    return null;
  return {
    id: value.id,
    sev: value.sev as ReviewSeverity,
    ...(typeof value.cat === "string" ? { cat: value.cat } : {}),
    ...(typeof value.head === "string" ? { head: value.head } : {}),
    ...(typeof value.title === "string" ? { title: value.title } : {}),
    ...(value.security === true ? { security: true } : {}),
  };
}
export function encodeReviewMarker(marker: ReviewMarker): string {
  return `<!-- droid-review:v1 head=${marker.head.replace(/[^a-zA-Z0-9_-]/g, "")}${marker.stale ? " stale" : ""} -->`;
}
export function decodeReviewMarker(body: string): ReviewMarker | null {
  for (const comment of topLevelComments(body)) {
    const match =
      /^<!--\s*droid-review:v1\s+head=([a-zA-Z0-9_-]+)(\s+stale)?\s*-->$/.exec(
        comment,
      );
    if (match) return { head: match[1]!, ...(match[2] ? { stale: true } : {}) };
  }
  return null;
}
export function encodeSeverityMarker(counts: SeverityCounts): string {
  return jsonMarker("droid-severity:", counts);
}
export function decodeSeverityMarker(body: string): SeverityCounts | null {
  const value =
    readJson(body, "droid-severity:") ?? readJson(body, "droid-severity:v1");
  if (
    !value ||
    !["p0", "p1", "p2", "security"].every(
      (k) =>
        typeof value[k] === "number" &&
        Number.isSafeInteger(value[k]) &&
        value[k] >= 0,
    )
  )
    return null;
  return {
    p0: Number(value.p0),
    p1: Number(value.p1),
    p2: Number(value.p2),
    security: Number(value.security),
  };
}
