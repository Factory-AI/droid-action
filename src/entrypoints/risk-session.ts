#!/usr/bin/env bun

/**
 * The two ends of a PR risk judgment whose judge is a session the caller
 * runs (github/run-risk.sh, with RISK_PROMPT_PATH set).
 *
 *   risk-session.ts prepare   # builds the evidence and the session's prompt
 *   risk-session.ts finish    # the session runs this to hand in its answer
 *
 * prepare leaves the prompt and the result's frame in RISK_SESSION_DIR for
 * the caller to move out of the session's reach, and a failed result when it
 * could not build them. finish checks the answer at RISK_VERDICT_PATH against
 * the served contract and writes the result; it exits 1 while there is none.
 */

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setupDroidSettings } from "../../base-action/src/setup-droid-settings";
import { readDroidCliVersion } from "../core/risk/assess";
import {
  describeFailure,
  readRiskPlan,
  requiredEnv,
  writePrivateJson,
} from "../core/risk/plan";
import {
  RiskSessionFrameSchema,
  prepareRiskSession,
  settleRiskSession,
} from "../core/risk/session";
import {
  RiskError,
  RiskJudgeAttemptSchema,
  failureReason,
  type RiskResultFile,
} from "../core/risk/types";
import { describePrRiskContract } from "../core/risk/verdict";
import { riskPlanPath, riskResultPath } from "../github/risk/event";
import { z } from "zod";

export const SESSION_PROMPT_FILE = "session-prompt.txt";
export const SESSION_FRAME_FILE = "session-frame.json";

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

export async function prepare(
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  try {
    const plan = await readRiskPlan(riskPlanPath(env));
    const dir = requiredEnv("RISK_SESSION_DIR", env);
    const { prompt, frame } = await prepareRiskSession({
      plan,
      repoDir: requiredEnv("GITHUB_WORKSPACE", env),
      githubToken: requiredEnv("GH_TOKEN", env),
      verdictPath: requiredEnv("RISK_VERDICT_PATH", env),
      finishCommand: requiredEnv("RISK_FINISH_COMMAND", env),
    });
    // The served judge's settings, where the session's droid reads its own.
    await setupDroidSettings(
      JSON.stringify(plan.judge.settings),
      requiredEnv("SESSION_FACTORY_DIR", env),
    );
    await writeFile(join(dir, SESSION_PROMPT_FILE), prompt, { mode: 0o600 });
    await writePrivateJson(join(dir, SESSION_FRAME_FILE), frame);
    console.log(`The PR risk judge session is prepared for ${plan.headSha}.`);
  } catch (error) {
    const reason = failureReason(error);
    console.warn(
      `PR risk session prepare failed (${reason}): ${describeFailure(error)}`,
    );
    await writePrivateJson(riskResultPath(env), {
      result: { status: "failed", reason },
    } satisfies RiskResultFile);
    process.exitCode = 1;
  }
}

export async function finish(
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const resultPath = riskResultPath(env);
  if ((await readOptional(resultPath)) !== undefined) {
    console.log("This run's result is already written; nothing more to do.");
    return;
  }
  let frame;
  try {
    frame = RiskSessionFrameSchema.parse(
      JSON.parse(await readFile(requiredEnv("RISK_FRAME_PATH", env), "utf8")),
    );
  } catch {
    throw new RiskError(
      "session_frame_unreadable",
      "What prepare left for this run could not be read",
    );
  }
  const attemptsPath = requiredEnv("RISK_ATTEMPTS_PATH", env);
  // Unreadable counts as none: the session's user owns the file.
  let earlier: z.infer<typeof RiskJudgeAttemptSchema>[] = [];
  try {
    earlier = z
      .array(RiskJudgeAttemptSchema)
      .parse(JSON.parse((await readOptional(attemptsPath)) ?? "[]"));
  } catch {
    earlier = [];
  }
  const { attempts, result, feedback } = settleRiskSession({
    frame,
    answer: await readOptional(requiredEnv("RISK_VERDICT_PATH", env)),
    earlier,
  });
  await writePrivateJson(attemptsPath, attempts);
  if (!result) {
    console.log(
      [
        "The answer failed these validation rules:",
        ...(feedback ?? []).map((line) => `- ${line}`),
        "",
        "Write exactly one JSON object with exactly these keys and no others, then run this command once more:",
        describePrRiskContract(frame.scores, {
          verdictField: frame.verdictField,
        }),
      ].join("\n"),
    );
    process.exitCode = 1;
    return;
  }
  const droidCliVersion = await readDroidCliVersion(undefined, env);
  await writePrivateJson(resultPath, {
    ...(droidCliVersion ? { droidCliVersion } : {}),
    result,
  } satisfies RiskResultFile);
  if (result.status === "failed") {
    console.log(
      "No valid answer after two tries. The run is recorded as failed; stop here.",
    );
    process.exitCode = 1;
    return;
  }
  console.log("The answer was recorded.");
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const [part] = argv;
  try {
    if (part === "prepare") await prepare(env);
    else if (part === "finish") await finish(env);
    else throw new RiskError("usage", "Usage: risk-session.ts prepare|finish");
  } catch (error) {
    console.error(`PR risk session failed: ${describeFailure(error)}`);
    process.exitCode = 1;
  }
}

if (import.meta.main) void main();
