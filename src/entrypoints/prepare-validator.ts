#!/usr/bin/env bun

import * as core from "@actions/core";
import { mkdir, readFile, writeFile } from "fs/promises";
import { dirname, join } from "path";
import { createOctokit } from "../github/api/client";
import { parseGitHubContext, isEntityContext } from "../github/context";
import { prepareReviewValidatorMode } from "../tag/commands/review-validator";
import { reviewConfigFromEnvironment } from "../core/review/config";
import {
  DroidRunType,
  parsePrValidationRunType,
  setDroidRunType,
} from "../run-type";

const GIT_SHA = /^[0-9a-f]{7,64}$/i;

function priorFindingsFilePath(): string {
  return (
    process.env.REVIEW_PRIOR_FINDINGS_PATH ||
    join(
      process.env.RUNNER_TEMP || "/tmp",
      "droid-prompts",
      "review_prior_findings.json",
    )
  );
}

function validatedReviewOutputPath(): string {
  return (
    process.env.REVIEW_VALIDATED_PATH ||
    join(
      process.env.RUNNER_TEMP || "/tmp",
      "droid-prompts",
      "review_validated.json",
    )
  );
}

/**
 * Returns true if there are any prior open findings or resolution candidates
 * that Pass 2 needs to verify, or if prior-findings state cannot be confirmed
 * empty. Returning true keeps Pass 2 running so resolution checks are never skipped.
 */
async function hasPriorFindingsToVerify(): Promise<boolean> {
  try {
    const content = await readFile(priorFindingsFilePath(), "utf8");
    const parsed: unknown = JSON.parse(content);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return true;
    }
    const record = parsed as Record<string, unknown>;
    if (!Array.isArray(record.openFindings) || record.openFindings.length > 0) {
      return true;
    }
    if (
      (Array.isArray(record.eligibleFixedIds) &&
        record.eligibleFixedIds.length > 0) ||
      (Array.isArray(record.changedFindings) &&
        record.changedFindings.length > 0) ||
      (Array.isArray(record.changedFindingIndexes) &&
        record.changedFindingIndexes.length > 0)
    ) {
      return true;
    }
    return false;
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      // Absence is expected on a first review run; if an incremental base SHA
      // was established, run Pass 2 rather than guessing prior-finding state.
      return Boolean(process.env.REVIEW_INCREMENTAL_BASE_SHA?.trim());
    }
    return true;
  }
}

async function run() {
  try {
    const context = parseGitHubContext();

    if (!isEntityContext(context) || !context.isPR) {
      throw new Error("prepare-validator requires a pull request context");
    }
    const runType =
      process.env.DROID_EXEC_RUN_TYPE === undefined
        ? DroidRunType.Review
        : parsePrValidationRunType(process.env.DROID_EXEC_RUN_TYPE);
    if (!runType || runType === DroidRunType.SecurityScan) {
      throw new Error(
        "prepare-validator requires a trusted PR review run type",
      );
    }
    setDroidRunType(runType);

    // Validate that Pass 1 produced a valid candidates JSON file.
    // If the file is missing or invalid, skip Pass 2 gracefully rather than
    // failing the entire pipeline. This prevents the ~2% of reviews where
    // Pass 1 had a transient issue from counting as full failures.
    const candidatesPath = process.env.REVIEW_CANDIDATES_PATH || "";
    let parsedCandidates: Record<string, unknown> | null = null;
    if (candidatesPath) {
      try {
        const content = await readFile(candidatesPath, "utf8");
        const parsed: unknown = JSON.parse(content);
        if (
          !parsed ||
          typeof parsed !== "object" ||
          Array.isArray(parsed) ||
          !Array.isArray((parsed as Record<string, unknown>).comments)
        ) {
          throw new Error("Missing or invalid 'comments' array in candidates");
        }
        parsedCandidates = parsed as Record<string, unknown>;
        console.log(
          `Pass 1 candidates validated: ${(parsedCandidates.comments as unknown[]).length} comments found`,
        );
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        console.error(
          `Pass 1 candidates JSON is invalid or missing: ${message}`,
        );
        console.error(
          "Skipping Pass 2 (validator) to avoid a full pipeline failure",
        );
        core.setOutput("validator_should_run", "false");
        core.setOutput("validator_short_circuited", "false");
        core.notice(
          "Pass 1 candidates validation failed - skipping validator pass",
        );
        return;
      }
    }

    // Short-circuit Pass 2 when Pass 1 found 0 candidates and there are no
    // prior open findings requiring resolution verification. Write an empty
    // validated payload so deterministic posting still publishes the clean
    // verdict and closes the check run.
    if (
      parsedCandidates &&
      (parsedCandidates.comments as unknown[]).length === 0 &&
      !(await hasPriorFindingsToVerify())
    ) {
      const parsedMeta =
        parsedCandidates.meta &&
        typeof parsedCandidates.meta === "object" &&
        !Array.isArray(parsedCandidates.meta)
          ? (parsedCandidates.meta as Record<string, unknown>)
          : undefined;
      const trustedHeadSha = process.env.REVIEW_HEAD_SHA?.trim();
      const headSha =
        trustedHeadSha && GIT_SHA.test(trustedHeadSha)
          ? trustedHeadSha
          : typeof parsedMeta?.headSha === "string" &&
              GIT_SHA.test(parsedMeta.headSha.trim())
            ? parsedMeta.headSha.trim()
            : undefined;
      const validatedPayload: Record<string, unknown> = {
        version: 1,
        meta: {
          repo: context.repository.full_name,
          prNumber: context.entityNumber,
          ...(headSha ? { headSha } : {}),
          validatedAt: new Date().toISOString(),
          shortCircuited: true,
        },
        results: [],
      };
      if (
        parsedCandidates.reviewSummary &&
        typeof parsedCandidates.reviewSummary === "object" &&
        !Array.isArray(parsedCandidates.reviewSummary)
      ) {
        validatedPayload.reviewSummary = parsedCandidates.reviewSummary;
      }
      const validatedPath = validatedReviewOutputPath();
      await mkdir(dirname(validatedPath), { recursive: true });
      await writeFile(validatedPath, JSON.stringify(validatedPayload, null, 2));
      console.log(
        `Pass 1 found 0 candidates and no prior open findings; short-circuiting Pass 2 and writing ${validatedPath}`,
      );
      core.setOutput("validator_should_run", "false");
      core.setOutput("validator_short_circuited", "true");
      core.notice(
        "Pass 1 found 0 candidates and no prior open findings - skipping validator pass",
      );
      return;
    }

    // The token the action already holds for this run. Minting another one
    // here would leave a second live token that nothing revokes.
    const githubToken = process.env.GITHUB_TOKEN?.trim();
    if (!githubToken) {
      throw new Error("GITHUB_TOKEN is required for validator run");
    }
    core.setSecret(githubToken);
    const octokit = createOctokit(githubToken);

    const trackingCommentId = Number(process.env.DROID_COMMENT_ID || 0);
    // With review_summary off, preparation gives a new PR no summary comment.
    if (
      Number.isNaN(trackingCommentId) ||
      (!trackingCommentId &&
        reviewConfigFromEnvironment().review_summary !== "off")
    ) {
      throw new Error("DROID_COMMENT_ID is required for validator run");
    }
    const result = await prepareReviewValidatorMode({
      context,
      octokit,
      githubToken,
      trackingCommentId,
      runType,
    });

    core.setOutput("validator_should_run", "true");
    core.setOutput("validator_short_circuited", "false");
    if (result?.mcpTools) core.setOutput("mcp_tools", result.mcpTools);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    core.setFailed(`Prepare validator step failed with error: ${errorMessage}`);
    core.setOutput("prepare_error", errorMessage);
    process.exit(1);
  }
}

export default run;

if (import.meta.main) {
  run();
}
