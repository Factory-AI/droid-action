import { DROID_ERROR_CODES } from "../../../../base-action/src/utils/error-codes";

export const REVIEW_ERROR_CODES = [
  ...DROID_ERROR_CODES,
  "fork_secrets_unavailable",
  "diff_unavailable",
  "output_too_large",
  "cli_version_unsupported",
  "gitlab_template_outdated",
] as const;

export type ReviewErrorCode = (typeof REVIEW_ERROR_CODES)[number];

const REVIEW_ERROR_CODE_SET: ReadonlySet<string> = new Set(REVIEW_ERROR_CODES);

export function parseReviewErrorCode(
  value: unknown,
): ReviewErrorCode | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return REVIEW_ERROR_CODE_SET.has(trimmed)
    ? (trimmed as ReviewErrorCode)
    : undefined;
}
