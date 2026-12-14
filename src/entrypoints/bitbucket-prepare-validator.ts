#!/usr/bin/env bun

/**
 * Between the two `droid exec` passes: overwrite the prompt file with the
 * Pass-2 (validator) prompt, or, when Pass 1 found no candidates, write the
 * empty validated review and flag the state so Pass 2 is skipped. Makes no
 * Bitbucket API calls.
 */

import * as fs from "fs/promises";
import { generateBitbucketValidatorPrompt } from "../bitbucket/prompts";
import {
  readState,
  writeState,
  type BitbucketPrepareState,
} from "../bitbucket/state";
import { loadStoredReviewGuidelines } from "../core/review/artifacts/guidelines";
import {
  SHORT_CIRCUITED_VALIDATOR_PROMPT,
  writeShortCircuitedValidatedReview,
} from "../core/review/validated/short-circuit";

function ensure<T>(value: T | null | undefined, name: string): T {
  if (value === null || value === undefined) {
    throw new Error(
      `bitbucket-prepare-validator: missing state.${name}; did bitbucket-prepare succeed?`,
    );
  }
  return value;
}

export async function run(): Promise<void> {
  const state = await readState();
  if (!state) {
    throw new Error(
      "bitbucket-prepare-validator: no state file; did bitbucket-prepare run?",
    );
  }
  if (!state.shouldRunReview) {
    console.log(
      `Review was skipped (${state.reason ?? "unknown"}); nothing to validate.`,
    );
    return;
  }

  const promptPath = ensure(state.promptPath, "promptPath");
  const candidatesPath = ensure(state.candidatesPath, "candidatesPath");
  // Only this step decides whether Pass 2 is skipped; the script trusts the
  // flag because nothing model-driven runs between here and its check.
  const baseState: BitbucketPrepareState = { ...state };
  delete baseState.validatorShortCircuited;

  let candidates: Record<string, unknown>;
  try {
    const parsed = JSON.parse(await fs.readFile(candidatesPath, "utf8"));
    if (
      !parsed ||
      typeof parsed !== "object" ||
      !Array.isArray(parsed.comments)
    ) {
      throw new Error("missing or invalid `comments` array");
    }
    candidates = parsed;
    console.log(
      `Pass 1 produced ${parsed.comments.length} candidate comments.`,
    );
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error(`Pass 1 candidates JSON is invalid or missing: ${message}`);
    console.error("Skipping Pass 2 (validator).");
    await fs.writeFile(
      promptPath,
      "No review findings to validate. Pass 1 candidates were invalid. Exit with success.",
    );
    await writeState({ ...baseState, validatorSkippedReason: message });
    return;
  }

  // Bitbucket keeps no findings from earlier reviews, so with no candidates
  // Pass 2 has nothing to judge.
  if ((candidates.comments as unknown[]).length === 0) {
    const validatedPath = ensure(state.validatedPath, "validatedPath");
    await writeShortCircuitedValidatedReview(validatedPath, {
      candidates,
      trustedHeadSha: state.headSha,
      repo: state.repoFullName,
      prNumber: state.prId,
    });
    await fs.writeFile(promptPath, SHORT_CIRCUITED_VALIDATOR_PROMPT);
    await writeState({ ...baseState, validatorShortCircuited: true });
    console.log(
      `Pass 1 found 0 candidates; skipping Pass 2 and wrote ${validatedPath}`,
    );
    return;
  }
  if (state.validatorShortCircuited !== undefined) await writeState(baseState);

  const prompt = generateBitbucketValidatorPrompt({
    repoFullName: ensure(state.repoFullName, "repoFullName"),
    prId: ensure(state.prId, "prId"),
    sourceBranch: state.sourceBranch ?? "",
    targetBranch: state.targetBranch ?? "",
    headSha: state.headSha ?? "",
    diffPath: ensure(state.diffPath, "diffPath"),
    commentsPath: ensure(state.commentsPath, "commentsPath"),
    descriptionPath: ensure(state.descriptionPath, "descriptionPath"),
    candidatesPath,
    validatedPath: ensure(state.validatedPath, "validatedPath"),
    includeSuggestions: state.includeSuggestions,
    securityReviewEnabled: state.securityReviewEnabled,
    diffTruncated: state.diffTruncated === true,
    repoGuidelines: await loadStoredReviewGuidelines(state.reviewGuidelines),
  });
  await fs.writeFile(promptPath, prompt);
  console.log(`Wrote Pass-2 validator prompt to ${promptPath}`);
}

if (import.meta.main) {
  run().catch((error) => {
    console.error(
      "bitbucket-prepare-validator failed:",
      error instanceof Error ? error.message : error,
    );
    process.exit(1);
  });
}
