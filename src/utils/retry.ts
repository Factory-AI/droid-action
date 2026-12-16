import { redactCredentials } from "./redact-credentials";

export type RetryOptions = {
  maxAttempts?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  backoffFactor?: number;
  /** Let the caller report the final outcome without per-attempt logs. */
  quiet?: boolean;
  /**
   * Decides whether a failed attempt is worth retrying. Returning false
   * rethrows the error immediately, skipping the backoff and any remaining
   * attempts. Defaults to retrying every error.
   */
  shouldRetry?: (error: Error) => boolean;
  /** Optional override for the sleep before the next attempt (e.g. Retry-After). */
  retryDelayMs?: (error: Error, defaultDelayMs: number) => number;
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
    quiet = false,
    shouldRetry,
    retryDelayMs,
  } = options;

  let delayMs = initialDelayMs;
  let lastError: Error | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      if (!quiet) console.log(`Attempt ${attempt} of ${maxAttempts}...`);
      return await operation();
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      if (!quiet)
        console.error(
          `Attempt ${attempt} failed:`,
          redactCredentials(lastError.message),
        );

      if (shouldRetry && !shouldRetry(lastError)) {
        if (!quiet) console.error("Error is not retryable; giving up");
        throw lastError;
      }

      if (attempt < maxAttempts) {
        const waitMs = retryDelayMs
          ? retryDelayMs(lastError, delayMs)
          : delayMs;
        if (!quiet) console.log(`Retrying in ${waitMs / 1000} seconds...`);
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        delayMs = Math.min(delayMs * backoffFactor, maxDelayMs);
      }
    }
  }

  if (!quiet) console.error(`Operation failed after ${maxAttempts} attempts`);
  throw lastError;
}
