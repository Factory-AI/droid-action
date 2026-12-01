const MAX_RATE_LIMIT_WAIT_MS = 60_000;
const RESET_BUFFER_MS = 500;
const RATE_LIMIT_RE = /rate\s*limit|abuse\s+detection/i;

export function getHttpStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object" || !("status" in error)) {
    return undefined;
  }
  return typeof error.status === "number" ? error.status : undefined;
}

function getResponseHeader(error: unknown, name: string): string | undefined {
  const headers = (error as { response?: { headers?: unknown } } | null)
    ?.response?.headers;
  if (!headers || typeof headers !== "object") return undefined;
  if (headers instanceof Headers) {
    return headers.get(name)?.trim() || undefined;
  }
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(
    headers as Record<string, unknown>,
  )) {
    if (key.toLowerCase() !== target) continue;
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value))
      return String(value);
  }
  return undefined;
}

function hasRateLimitMessage(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const msg = (error as { message?: unknown }).message;
  if (typeof msg === "string" && RATE_LIMIT_RE.test(msg)) return true;
  const dataMsg = (error as { response?: { data?: { message?: unknown } } })
    .response?.data?.message;
  return typeof dataMsg === "string" && RATE_LIMIT_RE.test(dataMsg);
}

/** GitHub REST returns 403 or 429 for primary/secondary rate limits; GraphQL returns RATE_LIMITED. */
export function isGitHubRateLimitError(error: unknown): boolean {
  const status = getHttpStatus(error);
  if (status === 429) return true;
  if (status === 403) {
    return (
      getResponseHeader(error, "retry-after") !== undefined ||
      getResponseHeader(error, "x-ratelimit-remaining") === "0" ||
      hasRateLimitMessage(error)
    );
  }
  const gqlErrors = (error as { errors?: unknown } | null)?.errors;
  return (
    Array.isArray(gqlErrors) &&
    gqlErrors.some(
      (e) =>
        !!e &&
        typeof e === "object" &&
        (e as { type?: unknown }).type === "RATE_LIMITED",
    )
  );
}

export function isGitHubPermissionError(error: unknown): boolean {
  const status = getHttpStatus(error);
  return (
    status === 401 ||
    status === 404 ||
    (status === 403 && !isGitHubRateLimitError(error))
  );
}

export function getGitHubRetryAfterMs(
  error: unknown,
  maxWaitMs = MAX_RATE_LIMIT_WAIT_MS,
  nowMs = Date.now(),
): number | undefined {
  const retryAfter = getResponseHeader(error, "retry-after");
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
  const resetSeconds = Number(getResponseHeader(error, "x-ratelimit-reset"));
  if (!Number.isFinite(resetSeconds)) return undefined;
  const waitMs = resetSeconds * 1000 - nowMs;
  if (waitMs <= 0 || waitMs > maxWaitMs) return undefined;
  return Math.min(Math.ceil(waitMs) + RESET_BUFFER_MS, maxWaitMs);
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
