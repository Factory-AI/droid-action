import { z } from "zod";

// Backend wire contract (updated in Part 2b after factory-mono dual-serves)
export const AUTOAPPROVE_BEGIN_PATH = "/api/internal/pr-risk/begin";
export const AUTOAPPROVE_SETTLE_PATH = "/api/internal/pr-risk/settle";
export const AUTOAPPROVE_OIDC_AUDIENCE = "factory-pr-risk";
export const AUTOAPPROVE_OIDC_HEADER = "x-github-oidc-token";
export const AUTOAPPROVE_JUDGE_SKILL_NAME = "pr-risk-judge";
export const AUTOAPPROVE_SESSION_TAG = "riskAssessment";
export const AUTOAPPROVE_GUIDELINES_REPO_PATH =
  ".factory/pr-risk/guidelines.md";

export const AUTOAPPROVE_RUNNER = "droid-action";
export const AUTOAPPROVE_DEFAULT_API_BASE_URL = "https://app.factory.ai";
export const AUTOAPPROVE_WORKFLOW_NOT_TRUSTED = "workflow_not_trusted";
export const AUTOAPPROVE_UNKNOWN_ACTION = "unknown_action";
export const AUTOAPPROVE_SNAPSHOT_PLACEHOLDER = "{{PR_SNAPSHOT_JSON}}";
export const AUTOAPPROVE_SETTLE_MAX_BODY_BYTES = 256 * 1024;
/** How many checks a re-check may cite, so how many the runner re-runs. */
export const MAX_CITED_CHECKS = 20;
/** What this version can do beyond a full judgment, sent with every begin. */
export const AUTOAPPROVE_CAPABILITIES = ["incremental"];

const FAILURE_REASON = /^[a-z][a-z0-9_]{0,63}$/;

/** The part of `fetch` these modules use, so a test can stand in for it. */
export type AutoapproveFetch = (
  url: string,
  init: RequestInit,
) => Promise<Response>;

/** A failure with the short machine label a failed run is settled under. */
export class AutoapproveError extends Error {
  readonly reason: string;

  constructor(reason: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "AutoapproveError";
    this.reason = reason;
  }
}

/** The label a failure is reported under; anything unlabelled is `unexpected`. */
export function failureReason(error: unknown): string {
  return error instanceof AutoapproveError && FAILURE_REASON.test(error.reason)
    ? error.reason
    : "unexpected";
}

export const CommitShaSchema = z.string().regex(/^[0-9a-f]{40}$/);
const Sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

export const AUTOAPPROVE_VERDICT_FIELD_MODES = ["required", "omitted"] as const;

const VALID_DROID_SESSION_ID = /^[A-Za-z0-9_-]{8,128}$/;

export function parseDroidSessionId(
  value: string | undefined | null,
): string | undefined {
  const trimmed = value?.trim();
  return trimmed && VALID_DROID_SESSION_ID.test(trimmed) ? trimmed : undefined;
}

export const AUTOAPPROVE_SESSION_MODES = [
  "in_session",
  "standalone",
  "standalone_fallback",
] as const;
export type AutoapproveSessionMode = (typeof AUTOAPPROVE_SESSION_MODES)[number];

export const AUTOAPPROVE_SESSION_MODE_INPUTS = ["auto", "standalone"] as const;
export type AutoapproveSessionModeInput =
  (typeof AUTOAPPROVE_SESSION_MODE_INPUTS)[number];

/** How a judge run starts: standalone, or forked from a verified review session. */
export type AutoapproveJudgeSession =
  | { mode: "fork"; sessionId: string }
  | { mode: "standalone"; fallbackReason?: string };

export type AutoapproveJudgeSessionOutcome = {
  sessionMode: AutoapproveSessionMode;
  resumedFromSessionId: string | null;
  fallbackReason: string | null;
};

/** Review-pass facts used to decide whether its validator session can be forked. */
export type ReviewSessionHandoff = {
  sessionId: string;
  pr?: number;
  headSha?: string;
  baseSha?: string;
  cliVersion?: string;
  cliCustom?: boolean;
};

/**
 * Local-only sibling metadata written next to result.json by autoapprove_assess
 * for run_summary. Never sent to the settle endpoint.
 */
export const AutoapproveSummaryMetaSchema = z.object({
  resumedFromSessionId: z.string().min(1).nullable(),
  fallbackReason: z.string().min(1).nullable(),
});
export type AutoapproveSummaryMeta = z.infer<
  typeof AutoapproveSummaryMetaSchema
>;

export const AutoapproveRunSchema = z.object({
  runner: z.string().min(1),
  trigger: z.string().min(1).optional(),
  runId: z.string().min(1).optional(),
  runAttempt: z.number().int().positive().optional(),
  droidCliVersion: z.string().min(1).optional(),
  dryRun: z.boolean(),
});
export type AutoapproveRun = z.infer<typeof AutoapproveRunSchema>;

export const AutoapproveReviewOutcomeSchema = z.enum([
  "success",
  "failure",
  "cancelled",
  "skipped",
]);
export type AutoapproveReviewOutcome = z.infer<
  typeof AutoapproveReviewOutcomeSchema
>;

/**
 * `.factory/review.yaml` as the review's prepare step read it: the pull
 * request's base commit, which it read the file at, and whether the file
 * has a `rules` key. A repository without the file has none.
 */
export type AutoapproveReviewConfig = { baseSha: string; hasRules: boolean };

export type AutoapproveBeginRequest = {
  repo: string;
  pr: number;
  eventHeadSha?: string;
  /** Set when the triggering event saw the pull request as a draft. */
  eventDraft?: boolean;
  manual: boolean;
  reviewOutcome?: AutoapproveReviewOutcome;
  /**
   * Lets Factory read the rules at the commit the review was configured
   * at, and skip the read when the file has none. Absent when no review
   * ran in this job.
   */
  reviewConfig?: AutoapproveReviewConfig;
  capabilities?: string[];
  run: AutoapproveRun;
};

/**
 * The judge as Factory serves it. `settings` is written to the session's
 * settings file untouched, and `sha256` goes back with the verdict so Factory
 * can tell which judge answered. `verdictField` is sent only as `omitted`,
 * for a judge decided by risk level alone; absent, or a value this version
 * does not know, it is `required`, so an unknown mode can only fail a run,
 * never let an answer skip the verdict.
 */
export const AutoapproveJudgeSchema = z.object({
  group: z.string().min(1),
  skill: z.string().min(1),
  enabledTools: z.array(z.string().min(1)).nonempty(),
  settings: z.record(z.unknown()),
  scores: z.record(z.tuple([z.number().int(), z.number().int()])),
  timeoutSeconds: z.number().int().positive(),
  verdictField: z
    .enum(AUTOAPPROVE_VERDICT_FIELD_MODES)
    .optional()
    .catch("required"),
  sha256: Sha256Schema,
});
export type AutoapproveJudge = z.infer<typeof AutoapproveJudgeSchema>;
export type RiskScoreRanges = AutoapproveJudge["scores"];
export type AutoapproveVerdictField = NonNullable<
  AutoapproveJudge["verdictField"]
>;

const AutoapprovePullRequestSchema = z.object({
  title: z.string(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  changedFiles: z.number().int().nonnegative(),
});

const AutoapprovePriorDeclineSchema = z.object({
  headSha: z.string().min(1),
  concerns: z.string(),
});
export type AutoapprovePriorDecline = z.infer<
  typeof AutoapprovePriorDeclineSchema
>;

/** One concern of a declined prior verdict, by the id a re-check answers with. */
const AutoapprovePriorConcernSchema = z.object({
  id: z.string().min(1),
  text: z.string(),
});

/**
 * An earlier verdict on this pull request that Factory asks the judge to
 * re-check against what changed since. `enforce` judges the head that way
 * instead of afresh; `shadow` judges it afresh as usual and runs the
 * re-check alongside, reported separately and never published. `outcome` is
 * the decision Factory published on that head (an open string), and after a
 * decline `concerns` lists what the re-check must show resolved to approve.
 * `priorAssessmentId` is Factory's id for that verdict's record, echoed back
 * at settle so Factory checks the re-check against exactly that record.
 * `judgeSha256` is the judge hash a re-check's result reports in place of
 * the judge's own, so a server that cannot settle a re-check rejects it
 * instead of taking it for a full assessment.
 */
export const AutoapproveIncrementalSchema = z.object({
  mode: z.enum(["shadow", "enforce"]),
  reason: z.string(),
  priorHeadSha: CommitShaSchema,
  priorAssessmentId: z.string().min(1).optional(),
  priorBaseSha: CommitShaSchema,
  judgeSha256: Sha256Schema.optional(),
  prior: z.object({
    verdict: z.boolean(),
    outcome: z.string().optional(),
    brief: z.string(),
    details: z.string(),
    concerns: z.array(AutoapprovePriorConcernSchema).optional(),
  }),
});
export type AutoapproveIncremental = z.infer<
  typeof AutoapproveIncrementalSchema
>;

const AutoapproveJudgeAssignmentSchema = z.object({
  headSha: CommitShaSchema,
  baseSha: CommitShaSchema,
  pullRequest: AutoapprovePullRequestSchema,
  priorDeclines: z.array(AutoapprovePriorDeclineSchema),
  judge: AutoapproveJudgeSchema,
  incremental: AutoapproveIncrementalSchema.optional(),
});

/**
 * Factory's lease on the head it asked this run to judge, handed back at
 * settle so Factory takes the answer only from the run holding the lease.
 * Limited to characters that pass through a step output and an environment
 * variable unchanged. Absent from servers that issue none.
 */
const AutoapproveLeaseTokenSchema = z.string().regex(/^[A-Za-z0-9-]{1,128}$/);

// Reasons stay open strings and unknown keys are dropped, so Factory can add
// either without breaking a pinned action. An action added later is read as
// a skip, and a settle status added later as unknown, by the client.
export const AutoapproveBeginResponseSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("skip"), reason: z.string() }),
  z.object({
    action: z.literal("hold"),
    reason: z.string(),
    headSha: z.string(),
  }),
  AutoapproveJudgeAssignmentSchema.extend({
    action: z.literal("judge"),
    leaseToken: AutoapproveLeaseTokenSchema.optional(),
  }),
]);
export type AutoapproveBeginResponse = z.infer<
  typeof AutoapproveBeginResponseSchema
>;

/** Everything the assess and settle steps need from the begin step. */
export const AutoapprovePlanSchema = AutoapproveJudgeAssignmentSchema.extend({
  repo: z.string().min(1),
  pr: z.number().int().positive(),
  run: AutoapproveRunSchema,
});
export type AutoapprovePlan = z.infer<typeof AutoapprovePlanSchema>;

export const AutoapproveJudgeAttemptSchema = z
  .object({
    sessionId: z.string().min(1).optional(),
    valid: z.boolean(),
    durationMs: z.number().int().nonnegative().optional(),
    invalidReason: z.enum(["exec_error", "no_json", "schema"]).optional(),
    invalidPaths: z.array(z.string()).optional(),
    invalidCodes: z.array(z.string()).optional(),
    retryFeedback: z.array(z.string()).optional(),
  })
  .strict();
export type AutoapproveJudgeAttempt = z.infer<
  typeof AutoapproveJudgeAttemptSchema
>;

/**
 * One check a re-check cited, as the runner ran it again (`index` into the
 * verdict's `checks`). Only `ran` carries an exit code; a check the runner
 * did not run (`rejected`, `skipped`) or that did not finish
 * (`timed_out`, `failed_to_start`) proves nothing.
 */
const AutoapproveCheckRunSchema = z.object({
  index: z.number().int().nonnegative(),
  outcome: z.enum([
    "ran",
    "timed_out",
    "failed_to_start",
    "rejected",
    "skipped",
  ]),
  exitCode: z.number().int().optional(),
  reason: z.string().regex(FAILURE_REASON).optional(),
  durationMs: z.number().int().nonnegative().optional(),
});
export type AutoapproveCheckRun = z.infer<typeof AutoapproveCheckRunSchema>;

export const AutoapproveSettleResultSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("judged"),
    baseSha: CommitShaSchema,
    judgeSha256: Sha256Schema,
    snapshotHash: z.string().min(1),
    // The blob of the repository guidelines file the evidence was built
    // from, null when the default branch has none. Factory keeps a carried
    // approval only while that blob is unchanged.
    guidelinesBlobSha: CommitShaSchema.nullable().optional(),
    listedFiles: z.number().int().nonnegative(),
    attempts: z.array(AutoapproveJudgeAttemptSchema).nonempty(),
    durationMs: z.number().int().nonnegative(),
    verdict: z.record(z.unknown()),
    // Present only when the plan asked for an incremental judgment:
    // `incremental` when the judge saw the prior verdict and the inter-diff,
    // `full` when that evidence could not be built and the head was judged
    // afresh instead.
    mode: z.enum(["incremental", "full"]).optional(),
    incrementalFallback: z.string().regex(FAILURE_REASON).optional(),
    priorHeadSha: CommitShaSchema.optional(),
    priorAssessmentId: z.string().min(1).optional(),
    // An enforced re-check that approves: the cited checks as the runner
    // ran them again, the only exit codes Factory accepts.
    checkRuns: z
      .array(AutoapproveCheckRunSchema)
      .max(MAX_CITED_CHECKS)
      .optional(),
  }),
  z.object({
    status: z.literal("failed"),
    reason: z.string().regex(FAILURE_REASON),
    attempts: z.array(AutoapproveJudgeAttemptSchema).optional(),
    durationMs: z.number().int().nonnegative().optional(),
  }),
]);
export type AutoapproveSettleResult = z.infer<
  typeof AutoapproveSettleResultSchema
>;

/** What the assess step leaves for the settle step. */
export const AutoapproveResultFileSchema = z.object({
  droidCliVersion: z.string().min(1).optional(),
  result: AutoapproveSettleResultSchema,
  /** The incremental re-check run alongside a shadowed full judgment. */
  shadow: AutoapproveSettleResultSchema.optional(),
});
export type AutoapproveResultFile = z.infer<typeof AutoapproveResultFileSchema>;

export type AutoapproveSettleRequest = {
  repo: string;
  pr: number;
  headSha: string;
  /** Sent only when begin returned one. */
  leaseToken?: string;
  run: AutoapproveRun;
  result: AutoapproveSettleResult;
  shadow?: AutoapproveSettleResult;
};

export const AutoapproveSettleResponseSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("stale_head"), headSha: z.string() }),
  z.object({ status: z.literal("skipped"), reason: z.string() }),
  z.object({
    status: z.literal("published"),
    outcome: z.string(),
    reason: z.string().optional(),
    publication: z
      .object({
        comment: z.object({ action: z.string() }).optional(),
        approval: z.object({ action: z.string() }).optional(),
      })
      .optional(),
  }),
]);
export type AutoapproveSettleResponse =
  | z.infer<typeof AutoapproveSettleResponseSchema>
  | { status: "unknown" };

export type PullRequestAutoapproveFileStatus =
  | "added"
  | "removed"
  | "modified"
  | "renamed"
  | "copied"
  | "changed";

export type PullRequestAutoapproveFileKind =
  | "runtime"
  | "test"
  | "docs"
  | "generated_or_lock";

/** The pull request a judge run is about. */
export type PullRequestAutoapproveTarget = {
  repo: string;
  prNumber: number;
  title: string;
  baseSha: string;
  headSha: string;
};

/**
 * Pull request metadata a snapshot is built from. The counts cover every
 * file that differs between the merge base and the head.
 */
export type PullRequestAutoapproveInput = PullRequestAutoapproveTarget & {
  additions: number;
  deletions: number;
  changedFiles: number;
};

/** One file that differs between the merge base and the head. */
export type PullRequestAutoapproveFile = {
  filename: string;
  previousFilename?: string;
  status: PullRequestAutoapproveFileStatus;
  additions: number;
  deletions: number;
};

export type PullRequestAutoapproveSnapshotFile = PullRequestAutoapproveFile & {
  kind: PullRequestAutoapproveFileKind;
};

/** The compact inventory of one pull request head that the judge is shown. */
export type PullRequestAutoapproveSnapshot = {
  pullRequest: PullRequestAutoapproveInput;
  /** Newest first; empty for a pull request's first assessment. */
  priorDeclines: readonly AutoapprovePriorDecline[];
  summary: {
    runtimeFiles: number;
    testFiles: number;
    docsFiles: number;
    generatedOrLockFiles: number;
    runtimeLinesChanged: number;
    testLinesChanged: number;
    unlistedFiles: number;
    workspaces: readonly string[];
  };
  files: readonly PullRequestAutoapproveSnapshotFile[];
};

/** On-disk evidence for one judge run. */
export type AutoapproveEvidenceWorkspace = {
  rootDir: string;
  headTreeDir: string;
  diffPath: string;
  inventoryPath: string;
  /** The default branch's autoapprove guidelines file, or null when absent. */
  guidelinesPath: string | null;
  /** That file's blob id at the commit read, or null when absent. */
  guidelinesBlobSha: string | null;
  snapshotHash: string;
  /** Set only for an incremental judgment. */
  incremental?: AutoapproveIncrementalEvidence;
};

/** What changed since the prior verdict, on disk next to the full evidence. */
export type AutoapproveIncrementalEvidence = {
  /** Head-tree changes since the prior head, limited to the paths whose own change differs. */
  interdiffPath: string;
  /** The pull request's own diff as it stood at the prior head. */
  priorDiffPath: string;
  /** What to look at: changed paths, symbols, importers, tests, prior findings. */
  focusPath: string;
  focus: AutoapproveFocus;
};

export type AutoapproveFocusPath = {
  path: string;
  /**
   * How this path's own change moved since the prior head. `base_changed`:
   * the pull request's own lines are the same, but the base changed the file
   * around them.
   */
  change: "added_to_pr" | "removed_from_pr" | "changed" | "base_changed";
  /** The base also changed this path between the two merge bases. */
  upstreamTouched: boolean;
  symbols: string[];
  /** Added or removed lines that declare an export or a signature. */
  contractLines: number;
  importers: string[];
  /** The prior verdict's text names this path. */
  namedInPrior: boolean;
};

export type AutoapproveFocus = {
  priorHeadSha: string;
  baseMoved: boolean;
  paths: AutoapproveFocusPath[];
  testsToRerun: string[];
  totals: { paths: number; interdiffLines: number; contractLines: number };
};
