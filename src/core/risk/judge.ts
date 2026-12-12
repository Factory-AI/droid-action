import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { pickEnv } from "../../utils/env";
import { writePrRiskSettings, writePrRiskSkill } from "./evidence/workspace";
import { renderPrRiskSkill } from "./snapshot";
import {
  RISK_JUDGE_SKILL_NAME,
  RISK_SESSION_TAG,
  RiskError,
  VALID_DROID_SESSION_ID,
  type PrRiskEvidenceWorkspace,
  type PullRequestRiskSnapshot,
  type RiskIncremental,
  type RiskJudge,
  type RiskJudgeAttempt,
  type RiskScoreRanges,
  type RiskSessionMode,
  type RiskVerdictField,
} from "./types";
import {
  compilePrRiskVerdictSchema,
  describePrRiskContract,
  extractJsonCandidates,
  type PrRiskVerdict,
} from "./verdict";

const execFileAsync = promisify(execFile);
const MAX_DROID_OUTPUT_BYTES = 16 * 1024 * 1024;

/** The one JSON object `droid exec -o json` writes to stdout. */
const execSummarySchema = z
  .object({
    is_error: z.boolean(),
    result: z.string(),
    session_id: z.string().min(1).optional(),
  })
  .passthrough();

type PrRiskJudgeParse = { sessionId?: string } & (
  | { verdict: PrRiskVerdict }
  | {
      verdict?: undefined;
      invalidReason: NonNullable<RiskJudgeAttempt["invalidReason"]>;
      invalidPaths?: string[];
      invalidCodes?: string[];
      retryFeedback: string[];
    }
);

export type DroidRiskJudgeInvocation = {
  args: readonly string[];
  cwd: string;
  timeoutMs: number;
};

export type RiskJudgeSessionOutcome = {
  sessionMode: RiskSessionMode;
  resumedFromSessionId: string | null;
  fallbackReason: string | null;
};

export type RunPrRiskJudgeOptions = {
  judge: RiskJudge;
  evidence: PrRiskEvidenceWorkspace;
  /** The prior verdict to re-check, for an incremental judgment. */
  incremental?: RiskIncremental;
  /** The whole environment of the judge session; nothing else is inherited. */
  env: NodeJS.ProcessEnv;
  droidBinary?: string;
  /**
   * Eligible Pass 2 validator session ID to fork into a fresh judge session.
   * Ignored for incremental judgments; falls back to standalone on fork error.
   */
  resumeSessionId?: string;
  /** Recorded when standalone was chosen before invoking the judge (e.g. cli_version_skew). */
  preForkFallbackReason?: string;
  onAttempt?: (attempt: RiskJudgeAttempt) => void;
  onSessionOutcome?: (outcome: RiskJudgeSessionOutcome) => void;
  executeDroid?: (input: DroidRiskJudgeInvocation) => Promise<string>;
};

/**
 * The judge session's environment: an allow-list. The session runs pull
 * request code, so it gets the Factory credential, the read-only GitHub token
 * `gh` uses, and nothing else the job holds: not the workflow token and not
 * the OIDC request credentials that could mint a broader one.
 */
export function buildJudgeEnvironment(
  input: {
    group: string;
    repo: string;
    githubToken?: string;
    apiBaseUrl?: string;
  },
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return {
    ...pickEnv(source, [
      "PATH",
      "HOME",
      "TMPDIR",
      "XDG_CONFIG_HOME",
      "FACTORY_API_KEY",
    ]),
    ...(input.githubToken ? { GH_TOKEN: input.githubToken } : {}),
    GH_REPO: input.repo,
    ...(input.apiBaseUrl ? { FACTORY_API_BASE_URL: input.apiBaseUrl } : {}),
    DROID_EXEC_RUN_TYPE: input.group,
  };
}

/**
 * Extracts explicit model and reasoning effort from Factory-served judge
 * settings so `--fork` overrides the forked Pass 2 validator's model at
 * session creation. Checks canonical `sessionDefaultSettings` first, with
 * top-level fallback.
 */
function readJudgeModelSelection(settings: Record<string, unknown>): {
  model?: string;
  reasoningEffort?: string;
} {
  const defaults =
    typeof settings.sessionDefaultSettings === "object" &&
    settings.sessionDefaultSettings !== null &&
    !Array.isArray(settings.sessionDefaultSettings)
      ? (settings.sessionDefaultSettings as Record<string, unknown>)
      : undefined;
  const pickString = (key: string): string | undefined => {
    const fromDefaults = defaults?.[key];
    if (typeof fromDefaults === "string" && fromDefaults.trim()) {
      return fromDefaults.trim();
    }
    const fromTop = settings[key];
    if (typeof fromTop === "string" && fromTop.trim()) {
      return fromTop.trim();
    }
    return undefined;
  };
  return {
    model: pickString("model"),
    reasoningEffort: pickString("reasoningEffort"),
  };
}

/**
 * Validates one judge answer against the compiled contract. Feedback carries
 * schema codes and paths only: other Zod messages can echo rejected model
 * values, which are untrusted pull request content.
 */
function parsePrRiskJudgeOutput(
  stdout: string,
  scores: RiskScoreRanges,
  contract: { incremental: boolean; verdictField?: RiskVerdictField },
): PrRiskJudgeParse {
  let summary: z.infer<typeof execSummarySchema>;
  try {
    summary = execSummarySchema.parse(JSON.parse(stdout));
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof z.ZodError) {
      return {
        invalidReason: "exec_error",
        retryFeedback: ["<root>: the session produced no result"],
      };
    }
    throw error;
  }
  const sessionId = summary.session_id;
  if (summary.is_error) {
    return {
      sessionId,
      invalidReason: "exec_error",
      retryFeedback: ["<root>: the session ended in an error"],
    };
  }
  const schema = compilePrRiskVerdictSchema(scores, contract);
  const trimmed = summary.result.trim();
  const candidates = new Set([
    ...(trimmed.startsWith("{") && trimmed.endsWith("}") ? [trimmed] : []),
    ...extractJsonCandidates(summary.result),
  ]);
  let schemaFailure: z.ZodError | undefined;
  for (const candidate of candidates) {
    let payload: unknown;
    try {
      payload = JSON.parse(candidate);
    } catch (error) {
      if (error instanceof SyntaxError) continue;
      throw error;
    }
    const result = schema.safeParse(payload);
    if (result.success) return { sessionId, verdict: result.data };
    schemaFailure ??= result.error;
  }
  if (!schemaFailure) {
    return {
      sessionId,
      invalidReason: "no_json",
      retryFeedback: ["<root>: return exactly one JSON object"],
    };
  }
  const pathOf = (issue: z.ZodIssue) =>
    issue.path.length === 0 ? "<root>" : issue.path.join(".");
  return {
    sessionId,
    invalidReason: "schema",
    invalidPaths: [...new Set(schemaFailure.issues.map(pathOf))],
    invalidCodes: [...new Set(schemaFailure.issues.map((issue) => issue.code))],
    retryFeedback: schemaFailure.issues.map(
      (issue) => `${pathOf(issue)}: ${issue.code}`,
    ),
  };
}

async function executePrRiskDroid(
  args: readonly string[],
  options: RunPrRiskJudgeOptions,
): Promise<string> {
  const timeoutMs = options.judge.timeoutSeconds * 1000;
  if (options.executeDroid) {
    return options.executeDroid({
      args,
      cwd: options.evidence.rootDir,
      timeoutMs,
    });
  }
  try {
    return (
      await execFileAsync(options.droidBinary ?? "droid", args, {
        cwd: options.evidence.rootDir,
        timeout: timeoutMs,
        maxBuffer: MAX_DROID_OUTPUT_BYTES,
        env: options.env,
      })
    ).stdout;
  } catch (error) {
    // `killed` is set only when execFile's own timeout sent the signal. The
    // exit shape after that varies (droid handles SIGTERM and exits 143; a
    // bare child dies with code null), so only the kill flag is trusted.
    // Check timeout before stdout recovery so a hung process that printed a
    // JSON error envelope never triggers a second full judge invocation.
    if (error instanceof Error && "killed" in error && error.killed === true) {
      throw new RiskError("judge_timeout", "PR risk judge timed out");
    }
    // A non-zero exit still carries the JSON failure summary on stdout,
    // which is the attempt record; anything else is a real failure.
    if (
      error instanceof Error &&
      "stdout" in error &&
      typeof error.stdout === "string" &&
      error.stdout.trim().startsWith("{")
    ) {
      return error.stdout;
    }
    // execFile's message quotes the session's stderr, which can repeat what
    // the judge was shown or said, so only the exit code is kept.
    const code = error instanceof Error && "code" in error ? error.code : null;
    throw new RiskError(
      "judge_exec_failed",
      `PR risk judge process failed${
        typeof code === "string" || typeof code === "number" ? ` (${code})` : ""
      }`,
    );
  }
}

function buildStrictRetrySection(
  retryFeedback: readonly string[],
  scores: RiskScoreRanges,
  contract: { incremental: boolean; verdictField?: RiskVerdictField },
): string {
  return [
    "## Strict retry",
    "",
    "The previous attempt failed these validation rules:",
    ...retryFeedback.map((feedback) => `- ${feedback}`),
    "",
    "Return exactly one JSON object with exactly these keys and no others:",
    describePrRiskContract(scores, contract),
    "",
    "Do not invent evidence or change a judgment to satisfy the contract; restate the same verdict in the required shape.",
    "",
  ].join("\n");
}

/**
 * Runs the judge's skill against the exact-head workspace and returns the
 * answer validated against the compiled contract. The skill is the whole
 * prompt (`/pr-risk-judge` standalone, or `-f <skillPath>` when forking an
 * eligible Pass 2 validator session), its tools the whole tool surface, and
 * its settings the whole model configuration; head files and the complete
 * diff are data under `evidence/`, never ambient config. An answer that
 * misses the contract earns one strict retry naming the failed rules; the
 * schema is never weakened to rescue an invalid judgment.
 */
export async function runPrRiskJudge(
  snapshot: PullRequestRiskSnapshot,
  options: RunPrRiskJudgeOptions,
): Promise<PrRiskVerdict> {
  const { judge, evidence } = options;
  // Only a judge shown the prior verdict answers as a re-check.
  const incremental =
    options.incremental !== undefined && evidence.incremental !== undefined;
  const contract = { incremental, verdictField: judge.verdictField };
  const skill = renderPrRiskSkill(
    judge.skill,
    snapshot,
    evidence,
    options.incremental,
  );
  const settingsPath = await writePrRiskSettings(evidence, judge.settings);
  const policyArgs = [
    // Exec ends the session outright on any command above its autonomy
    // level, so the level has to cover everything a verification does
    // (installs, builds, test runs). High still refuses destructive commands.
    "--auto",
    "high",
    "--disable-builtin-skills",
    "--tag",
    RISK_SESSION_TAG,
    "--only-tools",
    judge.enabledTools.join(","),
    "--output-format",
    "json",
    "--cwd",
    evidence.rootDir,
  ];
  const buildJudgeArgs = (
    prefixArgs: readonly string[],
    promptArgs: readonly string[],
  ): string[] => [
    "--settings",
    settingsPath,
    "exec",
    ...prefixArgs,
    ...policyArgs,
    ...promptArgs,
  ];
  const standaloneArgs = buildJudgeArgs([], [`/${RISK_JUDGE_SKILL_NAME}`]);

  const modelSelection = readJudgeModelSelection(judge.settings);
  const buildSessionArgs = (
    sessionFlag: "--fork" | "-s",
    sessionId: string,
    promptFilePath: string,
  ): string[] =>
    buildJudgeArgs(
      [
        sessionFlag,
        sessionId,
        ...(modelSelection.model ? ["--model", modelSelection.model] : []),
        ...(modelSelection.reasoningEffort
          ? ["--reasoning-effort", modelSelection.reasoningEffort]
          : []),
      ],
      ["-f", promptFilePath],
    );

  const recordAttempt = (parsed: PrRiskJudgeParse): PrRiskJudgeParse => {
    options.onAttempt?.({
      ...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}),
      valid: parsed.verdict !== undefined,
      ...(parsed.verdict === undefined
        ? {
            invalidReason: parsed.invalidReason,
            ...(parsed.invalidPaths
              ? { invalidPaths: parsed.invalidPaths }
              : {}),
            ...(parsed.invalidCodes
              ? { invalidCodes: parsed.invalidCodes }
              : {}),
            retryFeedback: parsed.retryFeedback,
          }
        : {}),
    });
    return parsed;
  };

  const recordExecFailureAttempt = (message: string): void => {
    options.onAttempt?.({
      valid: false,
      invalidReason: "exec_error",
      retryFeedback: [message],
    });
  };

  const runStandalone = async (
    outcome: RiskJudgeSessionOutcome,
  ): Promise<PrRiskVerdict> => {
    const attempt = async (skillText: string): Promise<PrRiskJudgeParse> => {
      await writePrRiskSkill(evidence, skillText);
      const parsed = parsePrRiskJudgeOutput(
        await executePrRiskDroid(standaloneArgs, options),
        judge.scores,
        contract,
      );
      return recordAttempt(parsed);
    };

    try {
      const first = await attempt(skill);
      if (first.verdict) return first.verdict;

      const retry = await attempt(
        [
          skill.trimEnd(),
          "",
          buildStrictRetrySection(first.retryFeedback, judge.scores, contract),
        ].join("\n"),
      );
      if (retry.verdict) return retry.verdict;
      throw new RiskError(
        "invalid_pr_risk_verdict",
        "PR risk judge produced no valid verdict",
      );
    } finally {
      options.onSessionOutcome?.(outcome);
    }
  };

  const forkSessionId =
    !incremental &&
    options.resumeSessionId &&
    VALID_DROID_SESSION_ID.test(options.resumeSessionId)
      ? options.resumeSessionId
      : undefined;

  if (!forkSessionId) {
    return runStandalone({
      sessionMode: "standalone",
      resumedFromSessionId: null,
      fallbackReason: options.preForkFallbackReason ?? null,
    });
  }

  // Attempt in-session fork of the Pass 2 validator session first.
  const skillPath = await writePrRiskSkill(evidence, skill);
  const inSessionOutcome: RiskJudgeSessionOutcome = {
    sessionMode: "in_session",
    resumedFromSessionId: forkSessionId,
    fallbackReason: null,
  };
  const standaloneFallbackOutcome: RiskJudgeSessionOutcome = {
    sessionMode: "standalone_fallback",
    resumedFromSessionId: null,
    fallbackReason: "fork_failed",
  };
  const runSessionInvocation = async (
    args: readonly string[],
    phaseLabel: string,
  ): Promise<
    { kind: "parsed"; parsed: PrRiskJudgeParse } | { kind: "fallback" }
  > => {
    let parsed: PrRiskJudgeParse;
    try {
      parsed = recordAttempt(
        parsePrRiskJudgeOutput(
          await executePrRiskDroid(args, options),
          judge.scores,
          contract,
        ),
      );
    } catch (error) {
      // A timeout consumed the full budget; do not double-run standalone.
      if (error instanceof RiskError && error.reason === "judge_timeout") {
        options.onSessionOutcome?.(inSessionOutcome);
        throw error;
      }
      if (error instanceof RiskError && error.reason === "judge_exec_failed") {
        recordExecFailureAttempt(error.message);
        console.warn(
          `In-session risk judge ${phaseLabel} failed (${error.message}); falling back to standalone judge.`,
        );
        return { kind: "fallback" };
      }
      options.onSessionOutcome?.(inSessionOutcome);
      throw error;
    }
    if (!parsed.verdict && parsed.invalidReason === "exec_error") {
      console.warn(
        `In-session risk judge ${phaseLabel} ended with exec_error; falling back to standalone judge.`,
      );
      return { kind: "fallback" };
    }
    return { kind: "parsed", parsed };
  };

  const firstAttempt = await runSessionInvocation(
    buildSessionArgs("--fork", forkSessionId, skillPath),
    "fork",
  );
  if (firstAttempt.kind === "fallback") {
    return runStandalone(standaloneFallbackOutcome);
  }
  const firstFork = firstAttempt.parsed;
  if (firstFork.verdict) {
    options.onSessionOutcome?.(inSessionOutcome);
    return firstFork.verdict;
  }

  // Schema or no_json on the forked turn: run 1 strict retry in-session.
  // When Attempt 1 yielded a forked session ID, continue that session with
  // `-s <forkedSessionId>` so the model sees its own prior turn; otherwise
  // re-fork from the validator session with the full skill + retry contract.
  const retryFeedback = firstFork.retryFeedback ?? [
    "<root>: return exactly one JSON object",
  ];
  let retryArgs: string[];
  if (firstFork.sessionId && VALID_DROID_SESSION_ID.test(firstFork.sessionId)) {
    const retryPromptPath = join(dirname(skillPath), "RETRY.md");
    await writeFile(
      retryPromptPath,
      buildStrictRetrySection(retryFeedback, judge.scores, contract),
      "utf8",
    );
    retryArgs = buildSessionArgs("-s", firstFork.sessionId, retryPromptPath);
  } else {
    const retrySkillPath = await writePrRiskSkill(
      evidence,
      [
        skill.trimEnd(),
        "",
        buildStrictRetrySection(retryFeedback, judge.scores, contract),
      ].join("\n"),
    );
    retryArgs = buildSessionArgs("--fork", forkSessionId, retrySkillPath);
  }

  const retryAttempt = await runSessionInvocation(retryArgs, "retry");
  if (retryAttempt.kind === "fallback") {
    return runStandalone(standaloneFallbackOutcome);
  }
  options.onSessionOutcome?.(inSessionOutcome);
  if (retryAttempt.parsed.verdict) return retryAttempt.parsed.verdict;
  throw new RiskError(
    "invalid_pr_risk_verdict",
    "PR risk judge produced no valid verdict",
  );
}
