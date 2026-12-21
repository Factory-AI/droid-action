import { FULL_COMMIT_SHA } from "../../../utils/git";
import { record } from "./finding";
import {
  InvalidValidatedReviewError,
  parseValidatedReview,
  type ParsedValidatedReview,
} from "./parse";

/** Hosted publication is all-or-nothing for validator output, unlike CI. */
export function parseHostedValidatedReview(
  raw: string,
  { candidateCount, headSha }: { candidateCount: number; headSha: string },
): ParsedValidatedReview {
  let parsed: ParsedValidatedReview;
  try {
    parsed = parseValidatedReview(raw);
  } catch (error) {
    if (error instanceof InvalidValidatedReviewError) throw error;
    // Legacy normalization can throw on malformed fields before returning skips.
    throw new InvalidValidatedReviewError("could not decode validator output.");
  }
  // The legacy parser verifies the envelope but treats unknown decisions as
  // rejections and malformed commit declarations as if they were omitted.
  const { results, meta } = JSON.parse(raw) as {
    results: unknown[];
    meta?: unknown;
  };
  if (results.length > candidateCount) {
    throw new InvalidValidatedReviewError(
      `the validator returned ${results.length} results for ${candidateCount} candidates; refusing to post findings no candidate proposed.`,
    );
  }
  const checkHead = (value: unknown) => {
    if (value === undefined) return;
    if (
      typeof value !== "string" ||
      !FULL_COMMIT_SHA.test(value) ||
      value.toLowerCase() !== headSha.toLowerCase()
    ) {
      throw new InvalidValidatedReviewError(
        "the validated review names a commit other than the prepared head; refusing to post it.",
      );
    }
  };
  checkHead(record(meta)?.headSha);
  let answered = 0;
  for (const result of results) {
    const decision = record(result);
    if (decision?.status !== "approved" && decision?.status !== "rejected")
      continue;
    const payload =
      decision.status === "approved" ? decision.comment : decision.candidate;
    checkHead(record(payload)?.commit_id);
    answered++;
  }
  if (answered !== candidateCount) {
    throw new InvalidValidatedReviewError(
      `the validator answered ${answered} of ${candidateCount} candidates; refusing to report the review complete.`,
    );
  }
  if (parsed.outsideDiff.length) {
    throw new InvalidValidatedReviewError(
      "hosted reviews cannot publish outside-diff approvals.",
    );
  }
  if (parsed.skipped.length) {
    throw new InvalidValidatedReviewError(
      `${parsed.skipped.length} approved finding(s) had no usable path, body or line and could not be posted.`,
    );
  }
  return parsed;
}
