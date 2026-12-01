const DEFAULT_MAX_RATE_LIMIT_WAIT_MS = 60_000;
const RATE_LIMIT_RESET_BUFFER_MS = 500;
const RATE_LIMIT_MESSAGE_RE = /rate\s*limit|abuse\s+detection/i;

export function getHttpStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object" || !("status" in error)) {
    return undefined;
  }
  return typeof error.status === "number" ? error.status : undefined;
}

function getResponseHeaders(error: unknown): unknown {
  if (!error || typeof error !== "object" || !("response" in error)) {
    return undefined;
  }
  const response = error.response;
  if (!response || typeof response !== "object" || !("headers" in response)) {
    return undefined;
  }
  return response.headers;
}

export function getResponseHeader(
  error: unknown,
  name: string,
): string | undefined {
  const headers = getResponseHeaders(error);
  if (!headers || typeof headers !== "object") return undefined;

  if (headers instanceof Headers) {
    const value = headers.get(name);
    return value?.trim() ? value : undefined;
  }

  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(
    headers as Record<string, unknown>,
  )) {
    if (key.toLowerCase() !== target) continue;
    if (typeof value === "string" && value.trim()) return value;
    if (typeof value === "number" && Number.isFinite(value)) {
      return String(value);
    }
  }
  return undefined;
}

function getErrorMessages(error: unknown): string[] {
  const messages: string[] = [];
  if (error instanceof Error && error.message) {
    messages.push(error.message);
  } else if (
    error &&
    typeof error === "object" &&
    "message" in error &&
    typeof error.message === "string" &&
    error.message
  ) {
    messages.push(error.message);
  }
  if (error && typeof error === "object" && "response" in error) {
    const data = (error.response as { data?: unknown } | undefined)?.data;
    if (
      data &&
      typeof data === "object" &&
      "message" in data &&
      typeof data.message === "string" &&
      data.message
    ) {
      messages.push(data.message);
    }
  }
  return messages;
}

/**
 * GitHub's REST API returns HTTP 403 (not just 429) for primary rate limits
 * (`x-ratelimit-remaining: 0`, "API rate limit exceeded") and many secondary
 * rate limits (`retry-after`, "secondary rate limit" / "abuse detection").
 * GraphQL rate limits surface in `errors[].type === "RATE_LIMITED"`.
 */
export function isGitHubRateLimitError(error: unknown): boolean {
  const status = getHttpStatus(error);
  if (status === 429) return true;
  if (status === 403) {
    if (getResponseHeader(error, "retry-after") !== undefined) return true;
    if (getResponseHeader(error, "x-ratelimit-remaining")?.trim() === "0") {
      return true;
    }
    if (
      getErrorMessages(error).some((msg) => RATE_LIMIT_MESSAGE_RE.test(msg))
    ) {
      return true;
    }
    return false;
  }
  if (error && typeof error === "object" && "errors" in error) {
    const errors = (error as { errors?: unknown }).errors;
    if (
      Array.isArray(errors) &&
      errors.some(
        (entry) =>
          !!entry &&
          typeof entry === "object" &&
          "type" in entry &&
          entry.type === "RATE_LIMITED",
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Permission and authorization failures that will not succeed on retry.
 * Excludes GitHub's HTTP 403 rate-limit responses so callers retry them
 * instead of treating them as missing token permissions.
 */
export function isGitHubPermissionError(error: unknown): boolean {
  const status = getHttpStatus(error);
  if (status === 401 || status === 404) return true;
  return status === 403 && !isGitHubRateLimitError(error);
}

/**
 * Parses GitHub's `Retry-After` header (seconds or HTTP date) or a
 * near-boundary `x-ratelimit-reset` Unix timestamp (seconds) on rate-limit
 * responses. Returns `undefined` when no usable bounded wait hint is present.
 */
export function getGitHubRetryAfterMs(
  error: unknown,
  maxWaitMs = DEFAULT_MAX_RATE_LIMIT_WAIT_MS,
  nowMs = Date.now(),
): number | undefined {
  const retryAfter = getResponseHeader(error, "retry-after")?.trim();
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(Math.ceil(seconds * 1000), maxWaitMs);
    }
    const timestamp = Date.parse(retryAfter);
    if (Number.isFinite(timestamp)) {
      return Math.min(Math.max(0, Math.ceil(timestamp - nowMs)), maxWaitMs);
    }
  }

  if (!isGitHubRateLimitError(error)) return undefined;

  const reset = getResponseHeader(error, "x-ratelimit-reset")?.trim();
  if (!reset) return undefined;
  const resetSeconds = Number(reset);
  if (!Number.isFinite(resetSeconds)) return undefined;
  const waitMs = resetSeconds * 1000 - nowMs;
  if (waitMs <= 0 || waitMs > maxWaitMs) return undefined;
  return Math.min(Math.ceil(waitMs) + RATE_LIMIT_RESET_BUFFER_MS, maxWaitMs);
}

export function githubRetryDelayMs(
  error: Error,
  _attempt: number,
  defaultDelayMs: number,
): number {
  const hintMs = getGitHubRetryAfterMs(error);
  return hintMs !== undefined
    ? Math.max(defaultDelayMs, hintMs)
    : defaultDelayMs;
}
