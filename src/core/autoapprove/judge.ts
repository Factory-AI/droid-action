import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { pickEnv } from "../../utils/env";
import {
  writeAutoapproveSettings,
  writeAutoapproveSkill,
} from "./evidence/workspace";
import { renderAutoapproveSkill } from "./snapshot";
import {
  AUTOAPPROVE_JUDGE_SKILL_NAME,
  AUTOAPPROVE_SESSION_TAG,
  AutoapproveError,
  parseDroidSessionId,
  type AutoapproveEvidenceWorkspace,
  type AutoapproveIncremental,
  type AutoapproveJudge,
  type AutoapproveJudgeAttempt,
  type AutoapproveJudgeSession,
  type AutoapproveJudgeSessionOutcome,
  type AutoapproveVerdictField,
  type PullRequestAutoapproveSnapshot,
  type RiskScoreRanges,
} from "./types";
import {
  compileAutoapproveVerdictSchema,
  describeAutoapproveContract,
  extractJsonCandidates,
  type AutoapproveVerdict,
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

type AutoapproveJudgeParse = { sessionId?: string } & (
  | { verdict: AutoapproveVerdict }
  | {
      verdict?: undefined;
      invalidReason: NonNullable<AutoapproveJudgeAttempt["invalidReason"]>;
      invalidPaths?: string[];
      invalidCodes?: string[];
      retryFeedback: string[];
    }
);

export type DroidAutoapproveJudgeInvocation = {
  args: readonly string[];
  cwd: string;
  timeoutMs: number;
};

export type RunAutoapproveJudgeOptions = {
  judge: AutoapproveJudge;
  evidence: AutoapproveEvidenceWorkspace;
  /** The prior verdict to re-check, for an incremental judgment. */
  incremental?: AutoapproveIncremental;
  /** The whole environment of the judge session; nothing else is inherited. */
  env: NodeJS.ProcessEnv;
  droidBinary?: string;
  /**
   * How the judge session starts (standalone, or forked from a verified
   * Pass 2 validator session). Ignored for incremental judgments; falls back
   * to standalone on fork error.
   */
  session?: AutoapproveJudgeSession;
  onAttempt?: (attempt: AutoapproveJudgeAttempt) => void;
  onSessionOutcome?: (outcome: AutoapproveJudgeSessionOutcome) => void;
  executeDroid?: (input: DroidAutoapproveJudgeInvocation) => Promise<string>;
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
type JudgeContract = {
  incremental: boolean;
  verdictField?: AutoapproveVerdictField;
};

function parseAutoapproveJudgeOutput(
  stdout: string,
  scores: RiskScoreRanges,
  contract: JudgeContract,
): AutoapproveJudgeParse {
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
  const schema = compileAutoapproveVerdictSchema(scores, contract);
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

async function executeAutoapproveDroid(
  args: readonly string[],
  options: RunAutoapproveJudgeOptions,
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
      throw new AutoapproveError(
        "judge_timeout",
        "Autoapprove judge timed out",
      );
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
    throw new AutoapproveError(
      "judge_exec_failed",
      `Autoapprove judge process failed${
        typeof code === "string" || typeof code === "number" ? ` (${code})` : ""
      }`,
    );
  }
}

function buildStrictRetrySection(
  retryFeedback: readonly string[],
  scores: RiskScoreRanges,
  contract: JudgeContract,
): string {
  return [
    "## Strict retry",
    "",
    "The previous attempt failed these validation rules:",
    ...retryFeedback.map((feedback) => `- ${feedback}`),
    "",
    "Return exactly one JSON object with exactly these keys and no others:",
    describeAutoapproveContract(scores, contract),
    "",
    "Do not invent evidence or change a judgment to satisfy the contract; restate the same verdict in the required shape.",
    "",
  ].join("\n");
}

function appendStrictRetry(
  skill: string,
  retryFeedback: readonly string[],
  scores: RiskScoreRanges,
  contract: JudgeContract,
): string {
  return [
    skill.trimEnd(),
    "",
    buildStrictRetrySection(retryFeedback, scores, contract),
  ].join("\n");
}

function toJudgeAttempt(
  parsed: AutoapproveJudgeParse,
): AutoapproveJudgeAttempt {
  return {
    ...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}),
    valid: parsed.verdict !== undefined,
    ...(parsed.verdict === undefined
      ? {
          invalidReason: parsed.invalidReason,
          ...(parsed.invalidPaths ? { invalidPaths: parsed.invalidPaths } : {}),
          ...(parsed.invalidCodes ? { invalidCodes: parsed.invalidCodes } : {}),
          retryFeedback: parsed.retryFeedback,
        }
      : {}),
  };
}

function buildJudgeArgs(
  settingsPath: string,
  judge: AutoapproveJudge,
  rootDir: string,
  prefixArgs: readonly string[],
  promptArgs: readonly string[],
): string[] {
  return [
    "--settings",
    settingsPath,
    "exec",
    ...prefixArgs,
    // Exec ends the session outright on any command above its autonomy
    // level, so the level has to cover everything a verification does
    // (installs, builds, test runs). High still refuses destructive commands.
    "--auto",
    "high",
    "--disable-builtin-skills",
    "--tag",
    AUTOAPPROVE_SESSION_TAG,
    "--only-tools",
    judge.enabledTools.join(","),
    "--output-format",
    "json",
    "--cwd",
    rootDir,
    ...promptArgs,
  ];
}

async function runJudgeAttempt(
  args: readonly string[],
  options: RunAutoapproveJudgeOptions,
  contract: JudgeContract,
): Promise<AutoapproveJudgeParse> {
  const parsed = parseAutoapproveJudgeOutput(
    await executeAutoapproveDroid(args, options),
    options.judge.scores,
    contract,
  );
  options.onAttempt?.(toJudgeAttempt(parsed));
  return parsed;
}

type JudgeRunContext = {
  options: RunAutoapproveJudgeOptions;
  contract: JudgeContract;
  skill: string;
  settingsPath: string;
};

async function runStandaloneJudge(
  ctx: JudgeRunContext,
  outcome: AutoapproveJudgeSessionOutcome,
): Promise<AutoapproveVerdict> {
  const { options, contract, skill, settingsPath } = ctx;
  const { judge, evidence } = options;
  const standaloneArgs = buildJudgeArgs(
    settingsPath,
    judge,
    evidence.rootDir,
    [],
    [`/${AUTOAPPROVE_JUDGE_SKILL_NAME}`],
  );
  const runSkill = async (
    skillText: string,
  ): Promise<AutoapproveJudgeParse> => {
    await writeAutoapproveSkill(evidence, skillText);
    return runJudgeAttempt(standaloneArgs, options, contract);
  };

  try {
    const first = await runSkill(skill);
    if (first.verdict) return first.verdict;

    const retry = await runSkill(
      appendStrictRetry(skill, first.retryFeedback, judge.scores, contract),
    );
    if (retry.verdict) return retry.verdict;
    throw new AutoapproveError(
      "invalid_pr_risk_verdict",
      "Autoapprove judge produced no valid verdict",
    );
  } finally {
    options.onSessionOutcome?.(outcome);
  }
}

/**
 * Attempts the judgment by forking an eligible Pass 2 validator session.
 * Returns `null` when the fork or its in-session retry fails to execute,
 * signalling the caller to fall back to a fresh standalone session.
 */
async function runForkedJudge(
  ctx: JudgeRunContext,
  forkSessionId: string,
): Promise<AutoapproveVerdict | null> {
  const { options, contract, skill, settingsPath } = ctx;
  const { judge, evidence } = options;
  const skillPath = await writeAutoapproveSkill(evidence, skill);
  const modelSelection = readJudgeModelSelection(judge.settings);
  const inSessionOutcome: AutoapproveJudgeSessionOutcome = {
    sessionMode: "in_session",
    resumedFromSessionId: forkSessionId,
    fallbackReason: null,
  };
  const sessionArgs = (
    sessionFlag: "--fork" | "-s",
    sessionId: string,
    promptFilePath: string,
  ): string[] =>
    buildJudgeArgs(
      settingsPath,
      judge,
      evidence.rootDir,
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

  const invoke = async (
    args: readonly string[],
    phase: "fork" | "retry",
  ): Promise<AutoapproveJudgeParse | null> => {
    let parsed: AutoapproveJudgeParse;
    try {
      parsed = await runJudgeAttempt(args, options, contract);
    } catch (error) {
      if (
        error instanceof AutoapproveError &&
        error.reason === "judge_exec_failed"
      ) {
        options.onAttempt?.({
          valid: false,
          invalidReason: "exec_error",
          retryFeedback: [error.message],
        });
        console.warn(
          `In-session autoapprove judge ${phase} failed (${error.message}); falling back to standalone judge.`,
        );
        return null;
      }
      // A timeout consumed the full budget (and any other error is unexpected);
      // do not double-run standalone.
      options.onSessionOutcome?.(inSessionOutcome);
      throw error;
    }
    if (!parsed.verdict && parsed.invalidReason === "exec_error") {
      console.warn(
        `In-session autoapprove judge ${phase} ended with exec_error; falling back to standalone judge.`,
      );
      return null;
    }
    return parsed;
  };

  const first = await invoke(
    sessionArgs("--fork", forkSessionId, skillPath),
    "fork",
  );
  if (!first) return null;
  if (first.verdict) {
    options.onSessionOutcome?.(inSessionOutcome);
    return first.verdict;
  }

  // Schema or no_json on the forked turn: run 1 strict retry in-session.
  // When Attempt 1 yielded a forked session ID, continue that session with
  // `-s <forkedSessionId>` so the model sees its own prior turn; otherwise
  // re-fork from the validator session with the full skill + retry contract.
  let retryArgs: string[];
  const forkedSessionId = parseDroidSessionId(first.sessionId);
  if (forkedSessionId) {
    const retryPromptPath = join(dirname(skillPath), "RETRY.md");
    await writeFile(
      retryPromptPath,
      buildStrictRetrySection(first.retryFeedback, judge.scores, contract),
      "utf8",
    );
    retryArgs = sessionArgs("-s", forkedSessionId, retryPromptPath);
  } else {
    const retrySkillPath = await writeAutoapproveSkill(
      evidence,
      appendStrictRetry(skill, first.retryFeedback, judge.scores, contract),
    );
    retryArgs = sessionArgs("--fork", forkSessionId, retrySkillPath);
  }

  const retry = await invoke(retryArgs, "retry");
  if (!retry) return null;
  options.onSessionOutcome?.(inSessionOutcome);
  if (retry.verdict) return retry.verdict;
  throw new AutoapproveError(
    "invalid_pr_risk_verdict",
    "Autoapprove judge produced no valid verdict",
  );
}

/**
 * Runs the judge's skill against the exact-head workspace and returns the
 * answer validated against the compiled contract. The skill is the whole
 * prompt (invoked by skill name standalone, or `-f <skillPath>` when forking an
 * eligible Pass 2 validator session), its tools the whole tool surface, and
 * its settings the whole model configuration; head files and the complete
 * diff are data under `evidence/`, never ambient config. An answer that
 * misses the contract earns one strict retry naming the failed rules; the
 * schema is never weakened to rescue an invalid judgment.
 */
export async function runAutoapproveJudge(
  snapshot: PullRequestAutoapproveSnapshot,
  options: RunAutoapproveJudgeOptions,
): Promise<AutoapproveVerdict> {
  const { judge, evidence } = options;
  // Only a judge shown the prior verdict answers as a re-check.
  const incremental =
    options.incremental !== undefined && evidence.incremental !== undefined;
  const ctx: JudgeRunContext = {
    options,
    contract: { incremental, verdictField: judge.verdictField },
    skill: renderAutoapproveSkill(
      judge.skill,
      snapshot,
      evidence,
      options.incremental,
    ),
    settingsPath: await writeAutoapproveSettings(evidence, judge.settings),
  };

  const forkSessionId =
    !incremental && options.session?.mode === "fork"
      ? parseDroidSessionId(options.session.sessionId)
      : undefined;

  if (!forkSessionId) {
    return runStandaloneJudge(ctx, {
      sessionMode: "standalone",
      resumedFromSessionId: null,
      fallbackReason:
        options.session?.mode === "standalone"
          ? (options.session.fallbackReason ?? null)
          : null,
    });
  }

  const verdict = await runForkedJudge(ctx, forkSessionId);
  if (verdict) return verdict;
  return runStandaloneJudge(ctx, {
    sessionMode: "standalone_fallback",
    resumedFromSessionId: null,
    fallbackReason: "fork_failed",
  });
}
