import { redactCredentials } from "./redact-credentials";

export type RetryOptions = {
  maxAttempts?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  backoffFactor?: number;
  /**
   * Decides whether a failed attempt is worth retrying. Returning false
   * rethrows the error immediately, skipping the backoff and any remaining
   * attempts. Defaults to retrying every error.
   */
  shouldRetry?: (error: Error) => boolean;
  /**
   * Optionally overrides the delay before the next attempt (for example,
   * honoring a server Retry-After header). Returning undefined falls back
   * to the exponential backoff delay.
   */
  getRetryDelayMs?: (
    error: Error,
    attempt: number,
    defaultDelayMs: number,
  ) => number | undefined;
};

export async function retryWithBackoff<T>(
  operation: () => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const {
    maxAttempts = 3,
    initialDelayMs = 5000,
    maxDelayMs = 20000,
    backoffFactor = 2,
    shouldRetry,
    getRetryDelayMs,
  } = options;

  let delayMs = initialDelayMs;
  let lastError: Error | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      console.log(`Attempt ${attempt} of ${maxAttempts}...`);
      return await operation();
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      console.error(
        `Attempt ${attempt} failed:`,
        redactCredentials(lastError.message),
      );

      if (shouldRetry && !shouldRetry(lastError)) {
        console.error("Error is not retryable; giving up");
        throw lastError;
      }

      if (attempt < maxAttempts) {
        const overrideDelayMs = getRetryDelayMs?.(lastError, attempt, delayMs);
        const waitMs =
          typeof overrideDelayMs === "number" &&
          Number.isFinite(overrideDelayMs) &&
          overrideDelayMs >= 0
            ? overrideDelayMs
            : delayMs;
        console.log(`Retrying in ${waitMs / 1000} seconds...`);
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        delayMs = Math.min(delayMs * backoffFactor, maxDelayMs);
      }
    }
  }

  console.error(`Operation failed after ${maxAttempts} attempts`);
  throw lastError;
}
