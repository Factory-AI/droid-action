import { describe, expect, it } from "bun:test";
import {
  getGitHubRetryAfterMs,
  getHttpStatus,
  githubRetryDelayMs,
  isGitHubPermissionError,
  isGitHubRateLimitError,
} from "../../../src/github/api/errors";

describe("GitHub API error classification", () => {
  it("extracts only numeric HTTP status codes", () => {
    expect(getHttpStatus(Object.assign(new Error("x"), { status: 403 }))).toBe(
      403,
    );
    expect(
      getHttpStatus(Object.assign(new Error("x"), { status: "403" })),
    ).toBeUndefined();
    expect(getHttpStatus(new Error("no status"))).toBeUndefined();
    expect(getHttpStatus(null)).toBeUndefined();
  });

  it.each([
    [
      "HTTP 429",
      Object.assign(new Error("Too Many Requests"), { status: 429 }),
    ],
    [
      "HTTP 403 primary installation rate limit message",
      Object.assign(
        new Error("API rate limit exceeded for installation ID 39404519."),
        { status: 403 },
      ),
    ],
    [
      "HTTP 403 secondary rate limit message",
      Object.assign(new Error("You have exceeded a secondary rate limit"), {
        status: 403,
      }),
    ],
    [
      "HTTP 403 abuse detection message",
      Object.assign(
        new Error("You have triggered an abuse detection mechanism"),
        { status: 403 },
      ),
    ],
    [
      "HTTP 403 with x-ratelimit-remaining: 0 header",
      Object.assign(new Error("Forbidden"), {
        status: 403,
        response: { headers: { "x-ratelimit-remaining": "0" } },
      }),
    ],
    [
      "HTTP 403 with Retry-After header (plain object, mixed case)",
      Object.assign(new Error("Forbidden"), {
        status: 403,
        response: { headers: { "Retry-After": "15" } },
      }),
    ],
    [
      "HTTP 403 with Retry-After header (Headers instance)",
      Object.assign(new Error("Forbidden"), {
        status: 403,
        response: { headers: new Headers({ "Retry-After": "5" }) },
      }),
    ],
    [
      "HTTP 403 with rate limit in response.data.message",
      Object.assign(new Error("Request failed"), {
        status: 403,
        response: { data: { message: "API rate limit exceeded" } },
      }),
    ],
    [
      "GraphQL RATE_LIMITED error",
      Object.assign(new Error("GraphQL error"), {
        errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }],
      }),
    ],
  ])(
    "identifies %s as rate-limited and not a permission error",
    (_label, error) => {
      expect(isGitHubRateLimitError(error)).toBe(true);
      expect(isGitHubPermissionError(error)).toBe(false);
    },
  );

  it.each([
    [
      "HTTP 403 Forbidden",
      Object.assign(new Error("Forbidden"), { status: 403 }),
    ],
    [
      "HTTP 403 Resource not accessible by integration",
      Object.assign(new Error("Resource not accessible by integration"), {
        status: 403,
        response: { headers: { "x-ratelimit-remaining": "4999" } },
      }),
    ],
    [
      "HTTP 403 protected branch",
      Object.assign(new Error("protected branch"), { status: 403 }),
    ],
    [
      "HTTP 401 Unauthorized",
      Object.assign(new Error("Bad credentials"), { status: 401 }),
    ],
    [
      "HTTP 404 Not Found",
      Object.assign(new Error("Not Found"), { status: 404 }),
    ],
  ])(
    "identifies %s as a permission error and not a rate limit",
    (_label, error) => {
      expect(isGitHubRateLimitError(error)).toBe(false);
      expect(isGitHubPermissionError(error)).toBe(true);
    },
  );

  it("does not misclassify 5xx or string statuses as rate limits or permission errors", () => {
    for (const error of [
      Object.assign(new Error("Server Error"), { status: 503 }),
      Object.assign(new Error("string status"), { status: "429" }),
      Object.assign(new Error("string 403"), { status: "403" }),
      new Error("network timeout"),
    ]) {
      expect(isGitHubRateLimitError(error)).toBe(false);
      expect(isGitHubPermissionError(error)).toBe(false);
    }
  });

  it("parses Retry-After seconds, HTTP dates, and near-boundary x-ratelimit-reset", () => {
    const now = 1_700_000_000_000;
    const retrySeconds = Object.assign(new Error("rate limit"), {
      status: 403,
      response: { headers: { "retry-after": "12" } },
    });
    expect(getGitHubRetryAfterMs(retrySeconds, 60_000, now)).toBe(12_000);
    expect(githubRetryDelayMs(retrySeconds, 1, 250)).toBe(12_000);

    const retryDate = Object.assign(new Error("rate limit"), {
      status: 429,
      response: {
        headers: { "Retry-After": new Date(now + 20_000).toUTCString() },
      },
    });
    expect(getGitHubRetryAfterMs(retryDate, 60_000, now)).toBe(20_000);

    const cappedRetryAfter = Object.assign(new Error("rate limit"), {
      status: 429,
      response: { headers: { "retry-after": "300" } },
    });
    expect(getGitHubRetryAfterMs(cappedRetryAfter, 60_000, now)).toBe(60_000);

    // Near-boundary x-ratelimit-reset adds a 500ms buffer
    const nearReset = Object.assign(new Error("API rate limit exceeded"), {
      status: 403,
      response: {
        headers: {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(Math.floor(now / 1000) + 10),
        },
      },
    });
    expect(getGitHubRetryAfterMs(nearReset, 60_000, now)).toBe(10_500);

    // Far-future x-ratelimit-reset falls back to caller's normal bounded backoff
    const farReset = Object.assign(new Error("API rate limit exceeded"), {
      status: 403,
      response: {
        headers: {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(Math.floor(now / 1000) + 1800),
        },
      },
    });
    expect(getGitHubRetryAfterMs(farReset, 60_000, now)).toBeUndefined();

    // Non-rate-limit errors ignore x-ratelimit-reset
    const nonRateLimit = Object.assign(new Error("Server Error"), {
      status: 500,
      response: {
        headers: {
          "x-ratelimit-remaining": "4999",
          "x-ratelimit-reset": String(Math.floor(now / 1000) + 10),
        },
      },
    });
    expect(getGitHubRetryAfterMs(nonRateLimit, 60_000, now)).toBeUndefined();
  });
});
