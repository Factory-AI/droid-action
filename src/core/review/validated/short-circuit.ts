/**
 * When Pass 1 produces no candidates and nothing from an earlier review
 * needs re-verification, Pass 2 has nothing to judge. Every platform then
 * writes this payload in Pass 2's place, so the regular posting step still
 * publishes a clean verdict without a second model run.
 */
import { mkdir, writeFile } from "fs/promises";
import { dirname } from "path";
import { record } from "./finding";

const GIT_SHA = /^[0-9a-f]{7,64}$/i;

/**
 * Replaces the Pass 1 prompt when Pass 2 is skipped, so a pipeline that
 * still runs Pass 2 unconditionally (an older CI template) has nothing to redo.
 */
export const SHORT_CIRCUITED_VALIDATOR_PROMPT =
  "No review findings to validate. Pass 1 found no candidates and the validated review is already written. Exit with success.";

export type ShortCircuitedReviewOptions = {
  /** The Pass 1 candidates file, already checked to hold a `comments` array. */
  candidates: Record<string, unknown>;
  /** Head SHA from a source the model cannot write; preferred over the candidates file. */
  trustedHeadSha?: string | null;
  repo?: string | null;
  prNumber?: number | null;
  now?: Date;
};

function commitSha(value: unknown): string | undefined {
  return typeof value === "string" && GIT_SHA.test(value.trim())
    ? value.trim()
    : undefined;
}

export function buildShortCircuitedValidatedReview(
  options: ShortCircuitedReviewOptions,
): Record<string, unknown> {
  const headSha =
    commitSha(options.trustedHeadSha) ??
    commitSha(record(options.candidates.meta)?.headSha);
  const reviewSummary = record(options.candidates.reviewSummary);
  return {
    version: 1,
    meta: {
      ...(options.repo ? { repo: options.repo } : {}),
      ...(options.prNumber ? { prNumber: options.prNumber } : {}),
      ...(headSha ? { headSha } : {}),
      validatedAt: (options.now ?? new Date()).toISOString(),
      shortCircuited: true,
    },
    results: [],
    ...(reviewSummary ? { reviewSummary } : {}),
  };
}

export async function writeShortCircuitedValidatedReview(
  filePath: string,
  options: ShortCircuitedReviewOptions,
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(
    filePath,
    JSON.stringify(buildShortCircuitedValidatedReview(options), null, 2),
  );
}

/** True when a parsed validated review was written by the short circuit, not Pass 2. */
export function isShortCircuitedValidatedReview(parsed: unknown): boolean {
  return record(record(parsed)?.meta)?.shortCircuited === true;
}
