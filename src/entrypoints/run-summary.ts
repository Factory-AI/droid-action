#!/usr/bin/env bun

/**
 * Strictly non-fatal, local-only end-of-run summary writer.
 * Writes structured metadata, IDs, capabilities, outcomes, and numeric scores
 * (zero prose, zero HTTP calls) to `${RUNNER_TEMP}/droid-run-output.json` (0600)
 * and publishes `run_output_path`.
 */

import * as core from "@actions/core";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  RiskResultFileSchema,
  RiskSummaryMetaSchema,
  type RiskResultFile,
  type RiskSummaryMeta,
} from "../core/risk/types";
import {
  buildDroidRunOutput,
  resolveRunOutputPath,
  type DroidRunOutputV1,
} from "../core/run-output";
import { riskResultPath, riskSummaryMetaPath } from "../github/risk/event";

function isMissingFileError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: string }).code === "ENOENT"
  );
}

async function readOptionalParsed<T>(
  path: string,
  parse: (raw: unknown) => T,
  label: string,
): Promise<T | null> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (!isMissingFileError(error)) {
      core.warning(`Run summary could not read ${label}: ${String(error)}`);
    }
    return null;
  }
  try {
    return parse(JSON.parse(raw));
  } catch {
    core.warning(`Run summary ignored unreadable ${label}`);
    return null;
  }
}

export async function run(
  env: NodeJS.ProcessEnv = process.env,
  now: () => Date = () => new Date(),
): Promise<{ path: string; output: DroidRunOutputV1 } | null> {
  const outputPath = resolveRunOutputPath(env);
  if (!outputPath) {
    core.warning(
      "Run summary skipped: RUN_OUTPUT_PATH and RUNNER_TEMP are not set",
    );
    return null;
  }

  let riskResult: RiskResultFile | null = null;
  let riskSummaryMeta: RiskSummaryMeta | null = null;

  // Read judge output files only when risk_begin actually launched the judge
  // in this run, preventing stale files from an earlier step in the same job.
  if (env.SUMMARY_RISK_BEGIN_ACTION?.trim() === "judge") {
    try {
      const resultPath = riskResultPath(env);
      riskResult = await readOptionalParsed(
        resultPath,
        (raw) => RiskResultFileSchema.parse(raw),
        "risk result",
      );
      const metaPath = riskSummaryMetaPath(env);
      riskSummaryMeta = await readOptionalParsed(
        metaPath,
        (raw) => RiskSummaryMetaSchema.parse(raw),
        "risk summary metadata",
      );
    } catch (error) {
      core.warning(
        `Run summary could not resolve risk artifact paths: ${String(error)}`,
      );
    }
  }

  const output = buildDroidRunOutput({
    env,
    riskResult,
    riskSummaryMeta,
    now,
  });

  await mkdir(dirname(outputPath), { recursive: true, mode: 0o700 });
  await writeFile(outputPath, `${JSON.stringify(output, null, 2)}\n`, {
    mode: 0o600,
  });
  await chmod(outputPath, 0o600);
  core.setOutput("run_output_path", outputPath);
  return { path: outputPath, output };
}

export async function main(
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  try {
    await run(env);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    core.warning(`Run summary failed (non-fatal): ${message}`);
  }
}

if (import.meta.main) void main();
