/**
 * Stable wire error codes emitted by `droid exec` (`error_code` on stream-json
 * `error` events and json `result` summaries) plus `base-action` codes.
 * Keep in sync with `ExecErrorCode` in `factory-mono/apps/cli/src/exec/enums.ts`.
 * Append-only: never rename or remove a value.
 */
export const CLI_ERROR_CODES = [
  "auth_error",
  "usage_limit",
  "rate_limit",
  "permission_denied",
  "model_policy_blocked",
  "reasoning_effort_policy_blocked",
  "invalid_model",
  "context_too_large",
  "timeout",
  "overloaded",
  "network_error",
  "invalid_request",
  "aborted",
] as const;

export const DROID_ERROR_CODES = [
  ...CLI_ERROR_CODES,
  "max_turns_exceeded",
] as const;

export type CliErrorCode = (typeof CLI_ERROR_CODES)[number];
export type DroidErrorCode = (typeof DROID_ERROR_CODES)[number];

const DROID_ERROR_CODE_SET: ReadonlySet<string> = new Set(DROID_ERROR_CODES);

/**
 * Validates a raw wire or environment value into a known {@link DroidErrorCode}.
 * Unknown future codes return `undefined` so older actions degrade gracefully
 * rather than throwing.
 */
export function parseDroidErrorCode(
  value: unknown,
): DroidErrorCode | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return DROID_ERROR_CODE_SET.has(trimmed)
    ? (trimmed as DroidErrorCode)
    : undefined;
}
