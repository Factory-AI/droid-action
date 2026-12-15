#!/usr/bin/env bun

/**
 * Prepares Pass 2 (validator) from the state `azure-devops-prepare` wrote,
 * overwriting the shared prompt file. No API calls.
 */

import * as fs from "fs/promises";
import { generateAzureDevopsValidatorPrompt } from "../azure-devops/prompts";
import {
  readState,
  writeHostedErrorFile,
  writeState,
} from "../azure-devops/paths";
import { isAzureDevopsHosted } from "../azure-devops/token";
import { loadStoredReviewGuidelines } from "../core/review/artifacts/guidelines";

function ensure<T>(value: T | null | undefined, name: string): T {
  if (value === null || value === undefined) {
    throw new Error(
      `azure-devops-prepare-validator: missing state.${name}; did azure-devops-prepare succeed?`,
    );
  }
  return value;
}

export async function run(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const state = await readState(env);
  if (!state) {
    throw new Error("azure-devops-prepare-validator: no state file");
  }
  if (!state.shouldRunReview) {
    console.log(
      `Review skipped (${state.reason ?? "unknown"}); nothing to do.`,
    );
    return;
  }

  const promptPath = ensure(state.promptPath, "promptPath");
  const candidatesPath = ensure(state.candidatesPath, "candidatesPath");

  try {
    const parsed = JSON.parse(await fs.readFile(candidatesPath, "utf8"));
    if (
      !parsed ||
      typeof parsed !== "object" ||
      !Array.isArray(parsed.comments)
    ) {
      throw new Error("Missing or invalid 'comments' array in candidates");
    }
    console.log(`Pass 1 produced ${parsed.comments.length} candidates`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // The hosted state file is not the session's to write, and a session
    // that left no candidates failed, as on GitHub.
    if (isAzureDevopsHosted(env)) {
      throw new Error(
        `The review session did not write valid candidates to ${candidatesPath}: ${message}`,
      );
    }
    console.error(`Pass 1 candidates JSON is invalid or missing: ${message}`);
    await fs.writeFile(
      promptPath,
      "No review findings to validate. Pass 1 candidates were invalid. Exit with success.",
    );
    await writeState({ ...state, validatorSkippedReason: message }, env);
    return;
  }

  const prompt = generateAzureDevopsValidatorPrompt({
    repository: state.repository,
    pullRequestId: ensure(state.pullRequestId, "pullRequestId"),
    sourceBranch: state.sourceBranch ?? "",
    targetBranch: state.targetBranch ?? "",
    headSha: ensure(state.headSha, "headSha"),
    diffPath: ensure(state.diffPath, "diffPath"),
    commentsPath: ensure(state.commentsPath, "commentsPath"),
    descriptionPath: ensure(state.descriptionPath, "descriptionPath"),
    candidatesPath,
    validatedPath: ensure(state.validatedPath, "validatedPath"),
    includeSuggestions: state.includeSuggestions,
    securityReviewEnabled: state.securityReviewEnabled,
    repoGuidelines: await loadStoredReviewGuidelines(state.reviewGuidelines),
  });
  await fs.writeFile(promptPath, prompt);
  console.log(`Wrote Pass-2 validator prompt to ${promptPath}`);
}

if (import.meta.main) {
  run().catch(async (error) => {
    console.error("azure-devops-prepare-validator failed:", error);
    await writeHostedErrorFile(error);
    process.exit(1);
  });
}
