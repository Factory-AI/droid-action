import { z } from "zod";

export const RISK_RUNNER = "droid-action";
export const RISK_DEFAULT_API_BASE_URL = "https://app.factory.ai";
export const RISK_BEGIN_PATH = "/api/internal/pr-risk/begin";
export const RISK_SETTLE_PATH = "/api/internal/pr-risk/settle";
export const RISK_OIDC_AUDIENCE = "factory-pr-risk";
export const RISK_OIDC_HEADER = "x-github-oidc-token";
export const RISK_WORKFLOW_NOT_TRUSTED = "workflow_not_trusted";
export const RISK_UNKNOWN_ACTION = "unknown_action";
export const RISK_JUDGE_SKILL_NAME = "pr-risk-judge";
export const RISK_SNAPSHOT_PLACEHOLDER = "{{PR_SNAPSHOT_JSON}}";
export const RISK_SESSION_TAG = "riskAssessment";
export const RISK_SETTLE_MAX_BODY_BYTES = 256 * 1024;
/** How many checks a re-check may cite, so how many the runner re-runs. */
export const MAX_CITED_CHECKS = 20;
/** What this version can do beyond a full judgment, sent with every begin. */
export const RISK_CAPABILITIES = ["incremental"];

const FAILURE_REASON = /^[a-z][a-z0-9_]{0,63}$/;

/** The part of `fetch` these modules use, so a test can stand in for it. */
export type RiskFetch = (url: string, init: RequestInit) => Promise<Response>;

/** A failure with the short machine label a failed run is settled under. */
export class RiskError extends Error {
  readonly reason: string;

  constructor(reason: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RiskError";
    this.reason = reason;
  }
}

/** The label a failure is reported under; anything unlabelled is `unexpected`. */
export function failureReason(error: unknown): string {
  return error instanceof RiskError && FAILURE_REASON.test(error.reason)
    ? error.reason
    : "unexpected";
}

export const CommitShaSchema = z.string().regex(/^[0-9a-f]{40}$/);
const Sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

export const RISK_VERDICT_FIELD_MODES = ["required", "omitted"] as const;

export const VALID_DROID_SESSION_ID = /^[A-Za-z0-9_-]{8,128}$/;

export function parseDroidSessionId(
  value: string | undefined | null,
): string | undefined {
  const trimmed = value?.trim();
  return trimmed && VALID_DROID_SESSION_ID.test(trimmed) ? trimmed : undefined;
}

export const RISK_SESSION_MODES = [
  "in_session",
  "standalone",
  "standalone_fallback",
] as const;
export type RiskSessionMode = (typeof RISK_SESSION_MODES)[number];

export const RISK_SESSION_MODE_INPUTS = ["auto", "standalone"] as const;
export type RiskSessionModeInput = (typeof RISK_SESSION_MODE_INPUTS)[number];

/** How a judge run starts: standalone, or forked from a verified review session. */
export type RiskJudgeSession =
  | { mode: "fork"; sessionId: string }
  | { mode: "standalone"; fallbackReason?: string };

export type RiskJudgeSessionOutcome = {
  sessionMode: RiskSessionMode;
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
 * Local-only sibling metadata written next to result.json by risk_assess for
 * run_summary. Never sent to /api/internal/pr-risk/settle.
 */
export const RiskSummaryMetaSchema = z.object({
  resumedFromSessionId: z.string().min(1).nullable(),
  fallbackReason: z.string().min(1).nullable(),
});
export type RiskSummaryMeta = z.infer<typeof RiskSummaryMetaSchema>;

export const RiskRunSchema = z.object({
  runner: z.string().min(1),
  trigger: z.string().min(1).optional(),
  runId: z.string().min(1).optional(),
  runAttempt: z.number().int().positive().optional(),
  droidCliVersion: z.string().min(1).optional(),
  dryRun: z.boolean(),
});
export type RiskRun = z.infer<typeof RiskRunSchema>;

export const RiskReviewOutcomeSchema = z.enum([
  "success",
  "failure",
  "cancelled",
  "skipped",
]);
export type RiskReviewOutcome = z.infer<typeof RiskReviewOutcomeSchema>;

/**
 * `.factory/review.yaml` as the review's prepare step read it: the pull
 * request's base commit, which it read the file at, and whether the file
 * has a `rules` key. A repository without the file has none.
 */
export type RiskReviewConfig = { baseSha: string; hasRules: boolean };

export type RiskBeginRequest = {
  repo: string;
  pr: number;
  eventHeadSha?: string;
  /** Set when the triggering event saw the pull request as a draft. */
  eventDraft?: boolean;
  manual: boolean;
  reviewOutcome?: RiskReviewOutcome;
  /**
   * Lets Factory read the rules at the commit the review was configured
   * at, and skip the read when the file has none. Absent when no review
   * ran in this job.
   */
  reviewConfig?: RiskReviewConfig;
  capabilities?: string[];
  run: RiskRun;
};

/**
 * The judge as Factory serves it. `settings` is written to the session's
 * settings file untouched, and `sha256` goes back with the verdict so Factory
 * can tell which judge answered. `verdictField` is sent only as `omitted`,
 * for a judge decided by risk level alone; absent, or a value this version
 * does not know, it is `required`, so an unknown mode can only fail a run,
 * never let an answer skip the verdict.
 */
export const RiskJudgeSchema = z.object({
  group: z.string().min(1),
  skill: z.string().min(1),
  enabledTools: z.array(z.string().min(1)).nonempty(),
  settings: z.record(z.unknown()),
  scores: z.record(z.tuple([z.number().int(), z.number().int()])),
  timeoutSeconds: z.number().int().positive(),
  verdictField: z.enum(RISK_VERDICT_FIELD_MODES).optional().catch("required"),
  sha256: Sha256Schema,
});
export type RiskJudge = z.infer<typeof RiskJudgeSchema>;
export type RiskScoreRanges = RiskJudge["scores"];
export type RiskVerdictField = NonNullable<RiskJudge["verdictField"]>;

const RiskPullRequestSchema = z.object({
  title: z.string(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  changedFiles: z.number().int().nonnegative(),
});

const RiskPriorDeclineSchema = z.object({
  headSha: z.string().min(1),
  concerns: z.string(),
});
export type RiskPriorDecline = z.infer<typeof RiskPriorDeclineSchema>;

/** One concern of a declined prior verdict, by the id a re-check answers with. */
const RiskPriorConcernSchema = z.object({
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
export const RiskIncrementalSchema = z.object({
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
    concerns: z.array(RiskPriorConcernSchema).optional(),
  }),
});
export type RiskIncremental = z.infer<typeof RiskIncrementalSchema>;

const RiskJudgeAssignmentSchema = z.object({
  headSha: CommitShaSchema,
  baseSha: CommitShaSchema,
  pullRequest: RiskPullRequestSchema,
  priorDeclines: z.array(RiskPriorDeclineSchema),
  judge: RiskJudgeSchema,
  incremental: RiskIncrementalSchema.optional(),
});

/**
 * Factory's lease on the head it asked this run to judge, handed back at
 * settle so Factory takes the answer only from the run holding the lease.
 * Limited to characters that pass through a step output and an environment
 * variable unchanged. Absent from servers that issue none.
 */
const RiskLeaseTokenSchema = z.string().regex(/^[A-Za-z0-9-]{1,128}$/);

// Reasons stay open strings and unknown keys are dropped, so Factory can add
// either without breaking a pinned action. An action added later is read as
// a skip, and a settle status added later as unknown, by the client.
export const RiskBeginResponseSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("skip"), reason: z.string() }),
  z.object({
    action: z.literal("hold"),
    reason: z.string(),
    headSha: z.string(),
  }),
  RiskJudgeAssignmentSchema.extend({
    action: z.literal("judge"),
    leaseToken: RiskLeaseTokenSchema.optional(),
  }),
]);
export type RiskBeginResponse = z.infer<typeof RiskBeginResponseSchema>;

/** Everything the assess and settle steps need from the begin step. */
export const RiskPlanSchema = RiskJudgeAssignmentSchema.extend({
  repo: z.string().min(1),
  pr: z.number().int().positive(),
  run: RiskRunSchema,
});
export type RiskPlan = z.infer<typeof RiskPlanSchema>;

export const RiskJudgeAttemptSchema = z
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
export type RiskJudgeAttempt = z.infer<typeof RiskJudgeAttemptSchema>;

/**
 * One check a re-check cited, as the runner ran it again (`index` into the
 * verdict's `checks`). Only `ran` carries an exit code; a check the runner
 * did not run (`rejected`, `skipped`) or that did not finish
 * (`timed_out`, `failed_to_start`) proves nothing.
 */
const RiskCheckRunSchema = z.object({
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
export type RiskCheckRun = z.infer<typeof RiskCheckRunSchema>;

export const RiskSettleResultSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("judged"),
    baseSha: CommitShaSchema,
    judgeSha256: Sha256Schema,
    snapshotHash: z.string().min(1),
    // The blob of `.factory/pr-risk/guidelines.md` the evidence was built
    // from, null when the default branch has none. Factory keeps a carried
    // approval only while that blob is unchanged.
    guidelinesBlobSha: CommitShaSchema.nullable().optional(),
    listedFiles: z.number().int().nonnegative(),
    attempts: z.array(RiskJudgeAttemptSchema).nonempty(),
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
    checkRuns: z.array(RiskCheckRunSchema).max(MAX_CITED_CHECKS).optional(),
  }),
  z.object({
    status: z.literal("failed"),
    reason: z.string().regex(FAILURE_REASON),
    attempts: z.array(RiskJudgeAttemptSchema).optional(),
    durationMs: z.number().int().nonnegative().optional(),
  }),
]);
export type RiskSettleResult = z.infer<typeof RiskSettleResultSchema>;

/** What the assess step leaves for the settle step. */
export const RiskResultFileSchema = z.object({
  droidCliVersion: z.string().min(1).optional(),
  result: RiskSettleResultSchema,
  /** The incremental re-check run alongside a shadowed full judgment. */
  shadow: RiskSettleResultSchema.optional(),
});
export type RiskResultFile = z.infer<typeof RiskResultFileSchema>;

export type RiskSettleRequest = {
  repo: string;
  pr: number;
  headSha: string;
  /** Sent only when begin returned one. */
  leaseToken?: string;
  run: RiskRun;
  result: RiskSettleResult;
  shadow?: RiskSettleResult;
};

export const RiskSettleResponseSchema = z.discriminatedUnion("status", [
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
export type RiskSettleResponse =
  | z.infer<typeof RiskSettleResponseSchema>
  | { status: "unknown" };

export type PullRequestRiskFileStatus =
  | "added"
  | "removed"
  | "modified"
  | "renamed"
  | "copied"
  | "changed";

export type PullRequestRiskFileKind =
  | "runtime"
  | "test"
  | "docs"
  | "generated_or_lock";

/** The pull request a judge run is about. */
export type PullRequestRiskTarget = {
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
export type PullRequestRiskInput = PullRequestRiskTarget & {
  additions: number;
  deletions: number;
  changedFiles: number;
};

/** One file that differs between the merge base and the head. */
export type PullRequestRiskFile = {
  filename: string;
  previousFilename?: string;
  status: PullRequestRiskFileStatus;
  additions: number;
  deletions: number;
};

export type PullRequestRiskSnapshotFile = PullRequestRiskFile & {
  kind: PullRequestRiskFileKind;
};

/** The compact inventory of one pull request head that the judge is shown. */
export type PullRequestRiskSnapshot = {
  pullRequest: PullRequestRiskInput;
  /** Newest first; empty for a pull request's first assessment. */
  priorDeclines: readonly RiskPriorDecline[];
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
  files: readonly PullRequestRiskSnapshotFile[];
};

/** On-disk evidence for one judge run. */
export type PrRiskEvidenceWorkspace = {
  rootDir: string;
  headTreeDir: string;
  diffPath: string;
  inventoryPath: string;
  /** The default branch's `.factory/pr-risk/guidelines.md`, or null when absent. */
  guidelinesPath: string | null;
  /** That file's blob id at the commit read, or null when absent. */
  guidelinesBlobSha: string | null;
  snapshotHash: string;
  /** Set only for an incremental judgment. */
  incremental?: PrRiskIncrementalEvidence;
};

/** What changed since the prior verdict, on disk next to the full evidence. */
export type PrRiskIncrementalEvidence = {
  /** Head-tree changes since the prior head, limited to the paths whose own change differs. */
  interdiffPath: string;
  /** The pull request's own diff as it stood at the prior head. */
  priorDiffPath: string;
  /** What to look at: changed paths, symbols, importers, tests, prior findings. */
  focusPath: string;
  focus: PrRiskFocus;
};

export type PrRiskFocusPath = {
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

export type PrRiskFocus = {
  priorHeadSha: string;
  baseMoved: boolean;
  paths: PrRiskFocusPath[];
  testsToRerun: string[];
  totals: { paths: number; interdiffLines: number; contractLines: number };
};
