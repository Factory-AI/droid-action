#!/usr/bin/env bun

/**
 * Prepares Pass 2 (validator) from the state `azure-devops-prepare` wrote,
 * overwriting the shared prompt file. When Pass 1 found no candidates it
 * writes the empty validated review instead and flags the state so Pass 2 is
 * skipped. No API calls.
 */

import * as fs from "fs/promises";
import { generateAzureDevopsValidatorPrompt } from "../azure-devops/prompts";
import {
  readState,
  writeState,
  type AzureDevopsPrepareState,
} from "../azure-devops/paths";
import { loadStoredReviewGuidelines } from "../core/review/artifacts/guidelines";
import {
  SHORT_CIRCUITED_VALIDATOR_PROMPT,
  writeShortCircuitedValidatedReview,
} from "../core/review/validated/short-circuit";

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
  // Only this step decides whether Pass 2 is skipped; the script trusts the
  // flag because nothing model-driven runs between here and its check.
  const baseState: AzureDevopsPrepareState = { ...state };
  delete baseState.validatorShortCircuited;

  let candidates: Record<string, unknown>;
  try {
    const parsed = JSON.parse(await fs.readFile(candidatesPath, "utf8"));
    if (
      !parsed ||
      typeof parsed !== "object" ||
      !Array.isArray(parsed.comments)
    ) {
      throw new Error("Missing or invalid 'comments' array in candidates");
    }
    candidates = parsed;
    console.log(`Pass 1 produced ${parsed.comments.length} candidates`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Pass 1 candidates JSON is invalid or missing: ${message}`);
    await fs.writeFile(
      promptPath,
      "No review findings to validate. Pass 1 candidates were invalid. Exit with success.",
    );
    await writeState({ ...baseState, validatorSkippedReason: message }, env);
    return;
  }

  // Azure DevOps keeps no findings from earlier reviews, so with no
  // candidates Pass 2 has nothing to judge.
  if ((candidates.comments as unknown[]).length === 0) {
    const validatedPath = ensure(state.validatedPath, "validatedPath");
    await writeShortCircuitedValidatedReview(validatedPath, {
      candidates,
      trustedHeadSha: state.headSha,
      repo: state.repository,
      prNumber: state.pullRequestId,
    });
    await fs.writeFile(promptPath, SHORT_CIRCUITED_VALIDATOR_PROMPT);
    await writeState({ ...baseState, validatorShortCircuited: true }, env);
    console.log(
      `Pass 1 found 0 candidates; skipping Pass 2 and wrote ${validatedPath}`,
    );
    return;
  }
  if (state.validatorShortCircuited !== undefined)
    await writeState(baseState, env);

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
  run().catch((error) => {
    console.error("azure-devops-prepare-validator failed:", error);
    process.exit(1);
  });
}
