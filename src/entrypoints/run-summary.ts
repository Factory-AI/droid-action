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
  AutoapproveResultFileSchema,
  AutoapproveSummaryMetaSchema,
  type AutoapproveResultFile,
  type AutoapproveSummaryMeta,
} from "../core/autoapprove/types";
import {
  buildDroidRunOutput,
  resolveRunOutputPath,
  type DroidRunOutputV2,
} from "../core/run-output";
import {
  autoapproveResultPath,
  autoapproveSummaryMetaPath,
} from "../github/autoapprove/event";
import { envWithFallback } from "../utils/env";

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
): Promise<{ path: string; output: DroidRunOutputV2 } | null> {
  const outputPath = resolveRunOutputPath(env);
  if (!outputPath) {
    core.warning(
      "Run summary skipped: RUN_OUTPUT_PATH and RUNNER_TEMP are not set",
    );
    return null;
  }

  let autoapproveResult: AutoapproveResultFile | null = null;
  let autoapproveSummaryMeta: AutoapproveSummaryMeta | null = null;

  // Read judge output files only when autoapprove_begin actually launched the
  // judge in this run, preventing stale files from an earlier step in the same job.
  if (
    envWithFallback(
      env,
      "SUMMARY_AUTOAPPROVE_BEGIN_ACTION",
      "SUMMARY_RISK_BEGIN_ACTION",
    ) === "judge"
  ) {
    try {
      const resultPath = autoapproveResultPath(env);
      autoapproveResult = await readOptionalParsed(
        resultPath,
        (raw) => AutoapproveResultFileSchema.parse(raw),
        "autoapprove result",
      );
      const metaPath = autoapproveSummaryMetaPath(env);
      autoapproveSummaryMeta = await readOptionalParsed(
        metaPath,
        (raw) => AutoapproveSummaryMetaSchema.parse(raw),
        "autoapprove summary metadata",
      );
    } catch (error) {
      core.warning(
        `Run summary could not resolve autoapprove artifact paths: ${String(error)}`,
      );
    }
  }

  const output = buildDroidRunOutput({
    env,
    autoapproveResult,
    autoapproveSummaryMeta,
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
