#!/usr/bin/env bun

/**
 * Judges one pull request head and writes what came of it.
 *
 * In the risk action it takes no arguments: it reads the plan the begin step
 * left, writes a result for the settle step, and always exits 0, so a
 * failed judge is still reported to Factory.
 *
 * Offline it runs a judge file against a pull request without calling
 * Factory's risk endpoints:
 *
 *   bun run src/entrypoints/risk-assess.ts --judge <file> --repo <owner/name> \
 *     --pr <number> --repo-dir <checkout> [--out <dir>] [--droid-binary <path>]
 *     [--head <sha> --base <sha>] [--prior <file>]
 *
 * `--head` and `--base` judge an earlier revision of the pull request
 * instead of its live head; both commits must already be in the checkout.
 * `--prior` makes it an incremental judgment against an earlier verdict, a
 * JSON file with `headSha`, `baseSha`, `verdict`, `brief`, `details`, and
 * optionally `outcome`, `concerns` (`[{ id, text }]`, after a decline) and
 * `reason`.
 *
 * Both modes build a plan and hand it to the same assessment.
 */

import * as core from "@actions/core";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { assessPullRequest } from "../core/risk/assess";
import { readDroidCliVersion } from "../utils/droid-cli";
import type { RiskJudgeSessionOutcome } from "../core/risk/judge";
import {
  describeFailure,
  parseFlag,
  readRiskPlan,
  requiredEnv,
  writePrivateJson,
} from "../core/risk/plan";
import {
  CommitShaSchema,
  RISK_RUNNER,
  RiskError,
  RiskIncrementalSchema,
  RiskJudgeSchema,
  failureReason,
  type RiskIncremental,
  type RiskPlan,
  type RiskResultFile,
  type RiskSessionModeInput,
  type RiskSummaryMeta,
} from "../core/risk/types";
import { createOctokit } from "../github/api/client";
import { assertFactoryApiBaseUrl } from "../github/risk/client";
import {
  riskPlanPath,
  riskResultPath,
  riskSummaryMetaPath,
} from "../github/risk/event";
import { fetchPullRequestRiskSummary } from "../github/data/pr-risk";
import { z } from "zod";

const OFFLINE_USAGE =
  "Usage: risk-assess.ts --judge <file> --repo <owner/name> --pr <number> --repo-dir <checkout> [--out <dir>] [--droid-binary <path>] [--head <sha> --base <sha>] [--prior <file>]";

const OfflinePriorSchema = RiskIncrementalSchema.shape.prior.extend({
  headSha: CommitShaSchema,
  baseSha: CommitShaSchema,
  reason: z.string().default("local"),
});
const OFFLINE_RESULT_FILE = "pr-risk-result.json";
const OFFLINE_TIMEOUT_SECONDS = 1800;

const OfflineJudgeSchema = RiskJudgeSchema.omit({ sha256: true }).extend({
  group: RiskJudgeSchema.shape.group.default("local"),
  timeoutSeconds: RiskJudgeSchema.shape.timeoutSeconds.default(
    OFFLINE_TIMEOUT_SECONDS,
  ),
});

type AssessInputs = {
  plan: RiskPlan;
  repoDir: string;
  resultPath: string;
  summaryMetaPath?: string;
  githubToken: string | undefined;
  keepCheckoutCredentials?: boolean;
  droidBinary?: string;
  judgeApiBaseUrl?: string;
  resumeSessionId?: string;
  reviewPrNumber?: number;
  reviewHeadSha?: string;
  reviewBaseSha?: string;
  reviewCliVersion?: string;
  reviewCliCustom?: boolean;
  riskSessionMode?: RiskSessionModeInput;
};

function parseRiskSessionModeInput(
  value: string | undefined,
): RiskSessionModeInput {
  return value?.trim().toLowerCase() === "standalone" ? "standalone" : "auto";
}

function parseOptionalPrNumber(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  // Fail closed with 0 when the env key is present but empty or malformed.
  return /^[1-9][0-9]*$/.test(trimmed) ? Number(trimmed) : 0;
}

async function actionInputs(env: NodeJS.ProcessEnv): Promise<AssessInputs> {
  // Without this run's own install, the `droid` on PATH may be one an earlier
  // session of the job could have replaced. It is never given the key.
  const install = env.RISK_DROID_INSTALL_OUTCOME;
  if (install !== undefined && install !== "success") {
    throw new RiskError(
      "droid_cli_unavailable",
      "The Droid CLI for the judge could not be installed",
    );
  }
  const judgeApiBaseUrl = env.RISK_JUDGE_API_BASE_URL?.trim();
  return {
    plan: await readRiskPlan(riskPlanPath(env)),
    repoDir: requiredEnv("GITHUB_WORKSPACE", env),
    resultPath: riskResultPath(env),
    summaryMetaPath: riskSummaryMetaPath(env),
    // Only the token the action passes in. The judge is handed whatever is
    // read here, and a `GITHUB_TOKEN` in the job's environment is the
    // caller's, which may write.
    githubToken: env.GH_TOKEN?.trim() || undefined,
    droidBinary: env.DROID_BIN?.trim() || undefined,
    judgeApiBaseUrl: judgeApiBaseUrl
      ? assertFactoryApiBaseUrl(judgeApiBaseUrl)
      : undefined,
    resumeSessionId: env.RISK_RESUME_SESSION_ID?.trim() || undefined,
    reviewPrNumber: parseOptionalPrNumber(env.REVIEW_PR_NUMBER),
    reviewHeadSha:
      env.REVIEW_HEAD_SHA !== undefined
        ? env.REVIEW_HEAD_SHA.trim()
        : undefined,
    reviewBaseSha:
      env.REVIEW_BASE_SHA !== undefined
        ? env.REVIEW_BASE_SHA.trim()
        : undefined,
    reviewCliVersion: env.REVIEW_CLI_VERSION?.trim() || undefined,
    reviewCliCustom: parseFlag(env.REVIEW_CLI_CUSTOM),
    riskSessionMode: parseRiskSessionModeInput(env.RISK_SESSION_MODE),
  };
}

async function offlineInputs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<AssessInputs> {
  let values: Record<string, string | undefined>;
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: {
        judge: { type: "string" },
        repo: { type: "string" },
        pr: { type: "string" },
        "repo-dir": { type: "string" },
        out: { type: "string" },
        "droid-binary": { type: "string" },
        head: { type: "string" },
        base: { type: "string" },
        prior: { type: "string" },
      },
    }));
  } catch {
    throw new RiskError("usage", OFFLINE_USAGE);
  }
  const { judge: judgePath, repo, pr } = values;
  const repoDir = values["repo-dir"];
  const droidBinary = values["droid-binary"];
  const [owner, name, ...rest] = repo?.split("/") ?? [];
  if (
    !judgePath ||
    !repo ||
    !owner ||
    !name ||
    rest.length > 0 ||
    !repoDir ||
    !pr ||
    !/^[1-9][0-9]*$/.test(pr) ||
    (values.head === undefined) !== (values.base === undefined) ||
    (values.head !== undefined &&
      !CommitShaSchema.safeParse(values.head).success) ||
    (values.base !== undefined &&
      !CommitShaSchema.safeParse(values.base).success)
  ) {
    throw new RiskError("usage", OFFLINE_USAGE);
  }
  const token = env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim();
  if (!token) {
    throw new RiskError(
      "github_token_missing",
      "Set GH_TOKEN or GITHUB_TOKEN to a token that can read the pull request",
    );
  }

  const judgeBytes = await readFile(judgePath);
  let judge;
  try {
    judge = OfflineJudgeSchema.parse(JSON.parse(judgeBytes.toString("utf8")));
  } catch {
    throw new RiskError(
      "judge_file_invalid",
      "The judge file must be JSON with skill, enabledTools, settings and scores",
    );
  }
  let incremental: RiskIncremental | undefined;
  if (values.prior) {
    try {
      const { headSha, baseSha, reason, ...prior } = OfflinePriorSchema.parse(
        JSON.parse(await readFile(values.prior, "utf8")),
      );
      incremental = {
        mode: "enforce",
        reason,
        priorHeadSha: headSha,
        priorBaseSha: baseSha,
        prior,
      };
    } catch {
      throw new RiskError(
        "prior_file_invalid",
        "The prior file must be JSON with headSha, baseSha, verdict, brief and details",
      );
    }
  }
  const prNumber = Number(pr);
  const live = await fetchPullRequestRiskSummary({
    octokits: createOctokit(token),
    repository: { owner, repo: name },
    prNumber,
  });
  return {
    plan: {
      repo,
      pr: prNumber,
      run: { runner: RISK_RUNNER, trigger: "local", dryRun: true },
      ...live,
      ...(values.head && values.base
        ? { headSha: values.head, baseSha: values.base }
        : {}),
      ...(incremental ? { incremental } : {}),
      priorDeclines: [],
      judge: {
        ...judge,
        sha256: createHash("sha256").update(judgeBytes).digest("hex"),
      },
    },
    repoDir: resolve(repoDir),
    resultPath: join(resolve(values.out ?? "."), OFFLINE_RESULT_FILE),
    githubToken: token,
    // The clone is the caller's own, not a job's checkout to be cleaned.
    keepCheckoutCredentials: true,
    // The judge runs from its evidence workspace, so a path is pinned to the
    // directory this command was run in. A bare name is left for PATH.
    droidBinary: droidBinary?.includes("/")
      ? resolve(droidBinary)
      : droidBinary,
    judgeApiBaseUrl: env.FACTORY_API_BASE_URL?.trim() || undefined,
  };
}

export async function run(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const offline = argv.length > 0;
  let inputs: AssessInputs;
  try {
    inputs = offline ? await offlineInputs(argv, env) : await actionInputs(env);
  } catch (error) {
    if (offline) throw error;
    const reason = failureReason(error);
    core.warning(
      `PR risk assessment failed (${reason}): ${describeFailure(error)}`,
    );
    await writePrivateJson(riskResultPath(env), {
      result: { status: "failed", reason },
    } satisfies RiskResultFile);
    return;
  }

  const droidCliVersion = await readDroidCliVersion(inputs.droidBinary, env);
  let sessionOutcome: RiskJudgeSessionOutcome | undefined;
  const { result, shadow } = await assessPullRequest({
    plan: inputs.plan,
    repoDir: inputs.repoDir,
    githubToken: inputs.githubToken,
    keepCheckoutCredentials: inputs.keepCheckoutCredentials,
    judgeApiBaseUrl: inputs.judgeApiBaseUrl,
    droidBinary: inputs.droidBinary,
    resumeSessionId: inputs.resumeSessionId,
    reviewPrNumber: inputs.reviewPrNumber,
    reviewHeadSha: inputs.reviewHeadSha,
    reviewBaseSha: inputs.reviewBaseSha,
    reviewCliVersion: inputs.reviewCliVersion,
    reviewCliCustom: inputs.reviewCliCustom,
    riskCliVersion: droidCliVersion,
    riskSessionMode: inputs.riskSessionMode,
    onSessionOutcome: (outcome) => {
      sessionOutcome = outcome;
    },
    env,
  });
  await writePrivateJson(inputs.resultPath, {
    ...(droidCliVersion ? { droidCliVersion } : {}),
    result,
    ...(shadow ? { shadow } : {}),
  } satisfies RiskResultFile);

  if (!offline && inputs.summaryMetaPath) {
    const meta: RiskSummaryMeta = {
      resumedFromSessionId: sessionOutcome?.resumedFromSessionId ?? null,
      fallbackReason: sessionOutcome?.fallbackReason ?? null,
    };
    await writePrivateJson(inputs.summaryMetaPath, meta);
    if (sessionOutcome?.sessionMode) {
      core.setOutput("risk_session_mode", sessionOutcome.sessionMode);
    }
  }

  // The verdict itself stays in the result file; the log only says whether
  // there is one.
  console.log(
    result.status === "judged"
      ? `The PR risk judge answered for ${inputs.plan.headSha} after ${result.attempts.length} attempt(s)${sessionOutcome ? ` (${sessionOutcome.sessionMode})` : ""}.`
      : `No PR risk verdict for ${inputs.plan.headSha} (${result.reason}).`,
  );
  if (shadow) {
    console.log(
      shadow.status === "judged"
        ? `The shadow incremental re-check answered (${shadow.mode ?? "full"}).`
        : `The shadow incremental re-check produced no verdict (${shadow.reason}).`,
    );
  }
  if (offline) {
    console.log(`Result written to ${inputs.resultPath}`);
    if (result.status === "failed") process.exitCode = 1;
  }
}

/**
 * In the action a crash here is a warning on a job that still passes: the
 * settle step reports the missing result. Offline it is the command's error.
 */
export async function main(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  try {
    await run(argv, env);
  } catch (error) {
    const message = `PR risk assess failed: ${describeFailure(error)}`;
    if (argv.length > 0) {
      console.error(message);
      process.exitCode = 1;
    } else {
      core.warning(message);
    }
  }
}

if (import.meta.main) void main();
