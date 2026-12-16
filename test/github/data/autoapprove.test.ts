import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { graphql } from "@octokit/graphql";
import { Octokit } from "@octokit/rest";
import type { Octokits } from "../../../src/github/api/client";
import { fetchPullRequestAutoapproveSummary } from "../../../src/github/data/autoapprove";

type StubResponse = {
  status?: number;
  body: unknown;
  headers?: Record<string, string>;
};

/**
 * Builds an Octokits whose REST client talks to a stubbed fetch, so the real
 * Octokit request and error handling stay under test.
 */
function createStubOctokits(responses: StubResponse[]) {
  const requests: Array<{ url: string; authorization: string | null }> = [];
  const stubFetch = async (url: string, init: RequestInit) => {
    const response =
      responses[Math.min(requests.length, responses.length - 1)]!;
    requests.push({
      url,
      authorization: new Headers(init.headers).get("authorization"),
    });
    return new Response(JSON.stringify(response.body), {
      status: response.status ?? 200,
      headers: {
        "content-type": "application/json",
        ...response.headers,
      },
    });
  };
  const octokits: Octokits = {
    rest: new Octokit({ auth: "stub-token", request: { fetch: stubFetch } }),
    graphql,
  };
  return { octokits, requests };
}

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const PULL_REQUEST = {
  title: "Rotate sessions safely",
  additions: 430,
  deletions: 90,
  changed_files: 7,
  head: { sha: HEAD },
  base: { sha: BASE },
};
const TARGET = { repository: { owner: "acme", repo: "app" }, prNumber: 12 };

describe("fetchPullRequestAutoapproveSummary", () => {
  let consoleErrorSpy: ReturnType<typeof spyOn>;
  let consoleLogSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    consoleErrorSpy = spyOn(console, "error").mockImplementation(() => {});
    consoleLogSpy = spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
    consoleLogSpy.mockRestore();
  });

  it("reads one pull request's commits and title without requiring live diff counters", async () => {
    const { octokits, requests } = createStubOctokits([
      {
        body: {
          title: PULL_REQUEST.title,
          head: PULL_REQUEST.head,
          base: PULL_REQUEST.base,
        },
      },
    ]);

    expect(
      await fetchPullRequestAutoapproveSummary({ octokits, ...TARGET }),
    ).toEqual({
      headSha: HEAD,
      baseSha: BASE,
      pullRequest: {
        title: "Rotate sessions safely",
      },
    });
    expect(requests).toEqual([
      {
        url: "https://api.github.com/repos/acme/app/pulls/12",
        authorization: "token stub-token",
      },
    ]);
  });

  it("asks again when GitHub answers with a server error or 429 rate limit", async () => {
    const { octokits, requests } = createStubOctokits([
      {
        status: 429,
        headers: { "retry-after": "1" },
        body: { message: "Too Many Requests" },
      },
      { status: 502, body: { message: "Bad Gateway" } },
      { body: PULL_REQUEST },
    ]);

    expect(
      await fetchPullRequestAutoapproveSummary({ octokits, ...TARGET }),
    ).toMatchObject({ headSha: HEAD });
    expect(requests).toHaveLength(3);
  }, 15000);

  it("does not retry a 429 whose Retry-After exceeds the retry wait budget", async () => {
    const { octokits, requests } = createStubOctokits([
      {
        status: 429,
        headers: { "retry-after": "120" },
        body: { message: "Secondary rate limit" },
      },
      { body: PULL_REQUEST },
    ]);

    await expect(
      fetchPullRequestAutoapproveSummary({ octokits, ...TARGET }),
    ).rejects.toMatchObject({
      reason: "pr_metadata_unavailable",
      message: "GitHub did not return acme/app#12: Secondary rate limit",
    });
    expect(requests).toHaveLength(1);
  });

  it("honors x-ratelimit-reset on primary rate-limited 429 and 403 responses without Retry-After", async () => {
    const now = 1_700_000_000_000;
    const delays: number[] = [];
    const nowSpy = spyOn(Date, "now").mockReturnValue(now);
    const timeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
      handler: Parameters<typeof setTimeout>[0],
      ms?: number,
    ) => {
      delays.push(ms ?? 0);
      if (typeof handler === "function") handler();
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout);
    try {
      const { octokits, requests } = createStubOctokits([
        {
          status: 429,
          headers: {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(Math.floor(now / 1000) + 30),
          },
          body: { message: "API rate limit exceeded" },
        },
        {
          status: 403,
          headers: {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(Math.floor(now / 1000) + 20),
          },
          body: { message: "API rate limit exceeded" },
        },
        { body: PULL_REQUEST },
      ]);

      expect(
        await fetchPullRequestAutoapproveSummary({ octokits, ...TARGET }),
      ).toMatchObject({ headSha: HEAD });
      expect(requests).toHaveLength(3);
      expect(delays).toEqual([30_000, 20_000]);
    } finally {
      timeoutSpy.mockRestore();
      nowSpy.mockRestore();
    }
  });

  it("does not retry a permission 403 or a 503 whose Retry-After exceeds the wait budget", async () => {
    const perm = createStubOctokits([
      {
        status: 403,
        headers: { "x-ratelimit-remaining": "4999" },
        body: { message: "Resource not accessible by integration" },
      },
      { body: PULL_REQUEST },
    ]);
    await expect(
      fetchPullRequestAutoapproveSummary({
        octokits: perm.octokits,
        ...TARGET,
      }),
    ).rejects.toMatchObject({
      reason: "pr_metadata_unavailable",
      message:
        "GitHub did not return acme/app#12: Resource not accessible by integration",
    });
    expect(perm.requests).toHaveLength(1);

    const overBudget503 = createStubOctokits([
      {
        status: 503,
        headers: { "retry-after": "120" },
        body: { message: "Service Unavailable" },
      },
      { body: PULL_REQUEST },
    ]);
    await expect(
      fetchPullRequestAutoapproveSummary({
        octokits: overBudget503.octokits,
        ...TARGET,
      }),
    ).rejects.toMatchObject({
      reason: "pr_metadata_unavailable",
      message: "GitHub did not return acme/app#12: Service Unavailable",
    });
    expect(overBudget503.requests).toHaveLength(1);

    const delays: number[] = [];
    const timeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
      handler: Parameters<typeof setTimeout>[0],
      ms?: number,
    ) => {
      delays.push(ms ?? 0);
      if (typeof handler === "function") handler();
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout);
    try {
      const inBudget503 = createStubOctokits([
        {
          status: 503,
          headers: { "retry-after": "5" },
          body: { message: "Service Unavailable" },
        },
        { body: PULL_REQUEST },
      ]);
      expect(
        await fetchPullRequestAutoapproveSummary({
          octokits: inBudget503.octokits,
          ...TARGET,
        }),
      ).toMatchObject({ headSha: HEAD });
      expect(inBudget503.requests).toHaveLength(2);
      expect(delays).toEqual([5000]);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("applies the 60s fallback for secondary rate limits without headers and honors the later exhausted-quota reset over a short Retry-After", async () => {
    const now = 1_700_000_000_000;
    const delays: number[] = [];
    const nowSpy = spyOn(Date, "now").mockReturnValue(now);
    const timeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
      handler: Parameters<typeof setTimeout>[0],
      ms?: number,
    ) => {
      delays.push(ms ?? 0);
      if (typeof handler === "function") handler();
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout);
    try {
      const secondary = createStubOctokits([
        {
          status: 403,
          headers: { "x-ratelimit-remaining": "4999" },
          body: { message: "You have exceeded a secondary rate limit." },
        },
        {
          status: 429,
          headers: { "x-ratelimit-remaining": "4999" },
          body: { message: "You have exceeded a secondary rate limit." },
        },
        { body: PULL_REQUEST },
      ]);
      expect(
        await fetchPullRequestAutoapproveSummary({
          octokits: secondary.octokits,
          ...TARGET,
        }),
      ).toMatchObject({ headSha: HEAD });
      expect(secondary.requests).toHaveLength(3);
      expect(delays).toEqual([60_000, 60_000]);

      delays.length = 0;
      const shortHintWithLaterReset = createStubOctokits([
        {
          status: 429,
          headers: {
            "retry-after": "3",
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(Math.floor(now / 1000) + 30),
          },
          body: { message: "API rate limit exceeded" },
        },
        { body: PULL_REQUEST },
      ]);
      expect(
        await fetchPullRequestAutoapproveSummary({
          octokits: shortHintWithLaterReset.octokits,
          ...TARGET,
        }),
      ).toMatchObject({ headSha: HEAD });
      expect(shortHintWithLaterReset.requests).toHaveLength(2);
      expect(delays).toEqual([30_000]);
    } finally {
      timeoutSpy.mockRestore();
      nowSpy.mockRestore();
    }
  });

  it("does not ask again for an answer that will not change, and labels the failure", async () => {
    const { octokits, requests } = createStubOctokits([
      { status: 404, body: { message: "Not Found" } },
    ]);

    await expect(
      fetchPullRequestAutoapproveSummary({ octokits, ...TARGET }),
    ).rejects.toMatchObject({
      reason: "pr_metadata_unavailable",
      message: "GitHub did not return acme/app#12: Not Found",
    });
    expect(requests).toHaveLength(1);
  });

  it("rejects an answer that is not a pull request", async () => {
    const { octokits } = createStubOctokits([
      { body: { ...PULL_REQUEST, head: {} } },
    ]);

    await expect(
      fetchPullRequestAutoapproveSummary({ octokits, ...TARGET }),
    ).rejects.toThrow();
  });
});
