import { runIsolated, SANDBOX_PATH, TOOLS, WORK } from "./isolation";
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
  type AutoapproveEvidenceWorkspace,
  type AutoapproveIncremental,
  type AutoapproveJudge,
  type AutoapproveJudgeAttempt,
  type AutoapproveVerdictField,
  type PullRequestAutoapproveSnapshot,
  type RiskScoreRanges,
} from "./types";
import {
  compileAutoapproveVerdictSchema,
  describeAutoapproveContract,
  extractJsonAnswer,
  type AutoapproveVerdict,
} from "./verdict";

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
  onAttempt?: (attempt: AutoapproveJudgeAttempt) => void;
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
    ...pickEnv(source, ["PATH", "TMPDIR", "FACTORY_API_KEY"]),
    GIT_NO_REPLACE_OBJECTS: "1",
    ...(input.githubToken ? { GH_TOKEN: input.githubToken } : {}),
    GH_REPO: input.repo,
    ...(input.apiBaseUrl ? { FACTORY_API_BASE_URL: input.apiBaseUrl } : {}),
    DROID_EXEC_RUN_TYPE: input.group,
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

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function parseAutoapproveJudgeOutput(
  stdout: string,
  scores: RiskScoreRanges,
  contract: JudgeContract,
): AutoapproveJudgeParse {
  const summary = execSummarySchema.safeParse(parseJson(stdout)).data;
  if (!summary) {
    return {
      invalidReason: "exec_error",
      retryFeedback: ["<root>: the session produced no result"],
    };
  }
  const sessionId = summary.session_id;
  if (summary.is_error) {
    return {
      sessionId,
      invalidReason: "exec_error",
      retryFeedback: ["<root>: the session ended in an error"],
    };
  }
  const answer = extractJsonAnswer(summary.result);
  const payload = answer && parseJson(answer);
  if (payload === undefined) {
    return {
      sessionId,
      invalidReason: "no_json",
      retryFeedback: ["<root>: return exactly one JSON object"],
    };
  }
  const result = compileAutoapproveVerdictSchema(scores, contract).safeParse(
    payload,
  );
  if (result.success) return { sessionId, verdict: result.data };
  const schemaFailure = result.error;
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
  const droid = Bun.which(options.droidBinary ?? "droid", {
    PATH: options.env.PATH,
  });
  if (!droid)
    throw new AutoapproveError(
      "isolation_unavailable",
      "A trusted executable Droid binary is required for isolation",
    );
  const { code, stdout, timedOut } = await runIsolated({
    source: options.evidence.rootDir,
    command: [`${TOOLS}/droid`, ...args],
    droid,
    saveChecks: !!options.evidence.incremental,
    env: {
      ...options.env,
      PATH: SANDBOX_PATH,
      HOME: `${WORK}/home`,
      XDG_CONFIG_HOME: `${WORK}/home/.config`,
      TMPDIR: `${WORK}/tmp`,
    },
    timeoutMs,
  });
  if (timedOut)
    throw new AutoapproveError("judge_timeout", "Autoapprove judge timed out");
  if (
    code === 0 ||
    execSummarySchema.safeParse(parseJson(stdout)).data?.is_error
  )
    return stdout;
  throw new AutoapproveError(
    "judge_exec_failed",
    `Autoapprove judge process failed (${code})`,
  );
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
): string[] {
  return [
    "--settings",
    settingsPath,
    "exec",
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
    `/${AUTOAPPROVE_JUDGE_SKILL_NAME}`,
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

/**
 * Runs the judge's skill against the exact-head workspace and returns the
 * answer validated against the compiled contract. The skill is the whole
 * prompt, its tools the whole tool surface, and its settings the whole model
 * configuration; head files and the complete diff are data under `evidence/`,
 * never ambient config. An answer that misses the contract earns one strict
 * retry naming the failed rules; the schema is never weakened to rescue an
 * invalid judgment.
 */
export async function runAutoapproveJudge(
  snapshot: PullRequestAutoapproveSnapshot,
  options: RunAutoapproveJudgeOptions,
): Promise<AutoapproveVerdict> {
  const { judge, evidence } = options;
  // Only a judge shown the prior verdict answers as a re-check.
  const incremental =
    options.incremental !== undefined && evidence.incremental !== undefined;
  const contract: JudgeContract = {
    incremental,
    verdictField: judge.verdictField,
  };
  const skill = renderAutoapproveSkill(
    judge.skill,
    snapshot,
    evidence,
    options.incremental,
  );
  const settingsPath = await writeAutoapproveSettings(evidence, judge.settings);
  const root = options.executeDroid ? evidence.rootDir : WORK;
  const args = buildJudgeArgs(
    settingsPath.replace(evidence.rootDir, root),
    judge,
    root,
  );

  const runSkill = async (
    skillText: string,
  ): Promise<AutoapproveJudgeParse> => {
    await writeAutoapproveSkill(
      evidence,
      skillText.replaceAll(evidence.rootDir, root),
    );
    return runJudgeAttempt(args, options, contract);
  };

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
}
