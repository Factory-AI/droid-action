import { describe, expect, it } from "bun:test";
import {
  getGitHubRetryAfterMs,
  githubRetryDelayMs,
  isGitHubPermissionError,
  isGitHubRateLimitError,
} from "../../../src/github/api/errors";

const err = (msg: string, extra: Record<string, unknown> = {}) =>
  Object.assign(new Error(msg), extra);

describe("GitHub API error classification", () => {
  it.each([
    ["429", err("Too Many Requests", { status: 429 })],
    [
      "403 primary message",
      err("API rate limit exceeded for installation ID 39404519.", {
        status: 403,
      }),
    ],
    [
      "403 secondary message",
      err("You have exceeded a secondary rate limit", { status: 403 }),
    ],
    [
      "403 abuse detection",
      err("You have triggered an abuse detection mechanism", { status: 403 }),
    ],
    [
      "403 x-ratelimit-remaining: 0",
      err("Forbidden", {
        status: 403,
        response: { headers: { "x-ratelimit-remaining": "0" } },
      }),
    ],
    [
      "403 Retry-After object",
      err("Forbidden", {
        status: 403,
        response: { headers: { "Retry-After": "15" } },
      }),
    ],
    [
      "403 Retry-After Headers",
      err("Forbidden", {
        status: 403,
        response: { headers: new Headers({ "Retry-After": "5" }) },
      }),
    ],
    [
      "403 response.data.message",
      err("Request failed", {
        status: 403,
        response: { data: { message: "API rate limit exceeded" } },
      }),
    ],
    [
      "GraphQL RATE_LIMITED",
      err("GraphQL error", { errors: [{ type: "RATE_LIMITED" }] }),
    ],
  ])(
    "treats %s as rate-limited and not a permission error",
    (_label, error) => {
      expect(isGitHubRateLimitError(error)).toBe(true);
      expect(isGitHubPermissionError(error)).toBe(false);
    },
  );

  it.each([
    ["403 Forbidden", err("Forbidden", { status: 403 })],
    [
      "403 integration access with quota remaining",
      err("Resource not accessible by integration", {
        status: 403,
        response: { headers: { "x-ratelimit-remaining": "4999" } },
      }),
    ],
    ["401 Unauthorized", err("Bad credentials", { status: 401 })],
    ["404 Not Found", err("Not Found", { status: 404 })],
  ])(
    "treats %s as a permission error and not a rate limit",
    (_label, error) => {
      expect(isGitHubRateLimitError(error)).toBe(false);
      expect(isGitHubPermissionError(error)).toBe(true);
    },
  );

  it("ignores 5xx, string statuses, and non-HTTP errors", () => {
    for (const error of [
      err("Server Error", { status: 503 }),
      err("string 429", { status: "429" }),
      err("string 403", { status: "403" }),
      new Error("network timeout"),
    ]) {
      expect(isGitHubRateLimitError(error)).toBe(false);
      expect(isGitHubPermissionError(error)).toBe(false);
    }
  });

  it("parses Retry-After and near-boundary x-ratelimit-reset with a 60s cap", () => {
    const now = 1_700_000_000_000;
    const sec = err("rate limit", {
      status: 403,
      response: { headers: { "retry-after": "12" } },
    });
    expect(getGitHubRetryAfterMs(sec, 60_000, now)).toBe(12_000);
    expect(githubRetryDelayMs(sec, 1, 250)).toBe(12_000);

    const httpDate = err("rate limit", {
      status: 429,
      response: {
        headers: { "Retry-After": new Date(now + 20_000).toUTCString() },
      },
    });
    expect(getGitHubRetryAfterMs(httpDate, 60_000, now)).toBe(20_000);

    const capped = err("rate limit", {
      status: 429,
      response: { headers: { "retry-after": "300" } },
    });
    expect(getGitHubRetryAfterMs(capped, 60_000, now)).toBe(60_000);

    const nearReset = err("API rate limit exceeded", {
      status: 403,
      response: {
        headers: {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(Math.floor(now / 1000) + 10),
        },
      },
    });
    expect(getGitHubRetryAfterMs(nearReset, 60_000, now)).toBe(10_500);

    const farReset = err("API rate limit exceeded", {
      status: 403,
      response: {
        headers: {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(Math.floor(now / 1000) + 1800),
        },
      },
    });
    expect(getGitHubRetryAfterMs(farReset, 60_000, now)).toBeUndefined();

    const nonRateLimit = err("Server Error", {
      status: 500,
      response: {
        headers: { "x-ratelimit-reset": String(Math.floor(now / 1000) + 10) },
      },
    });
    expect(getGitHubRetryAfterMs(nonRateLimit, 60_000, now)).toBeUndefined();
  });
});
