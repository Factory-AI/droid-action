import {
  describe,
  test,
  expect,
  beforeEach,
  afterEach,
  spyOn,
  mock,
} from "bun:test";
import * as core from "@actions/core";
import { setupGitHubToken } from "../../src/github/token";
import * as retryModule from "../../src/utils/retry";

const originalEnv = { ...process.env };
const originalFetch = global.fetch;

let exitSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  process.env = { ...originalEnv };

  exitSpy = spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`process.exit called with code ${code}`);
  }) as typeof process.exit);
});

afterEach(() => {
  exitSpy.mockRestore();
  global.fetch = originalFetch;
});

describe("setupGitHubToken", () => {
  test("uses override token when provided", async () => {
    process.env.OVERRIDE_GITHUB_TOKEN = "override-token";

    const setOutputSpy = spyOn(core, "setOutput").mockImplementation(() => {});
    const setSecretSpy = spyOn(core, "setSecret").mockImplementation(() => {});
    const getIdTokenSpy = spyOn(core, "getIDToken").mockResolvedValue(
      "oidc-token",
    );

    const result = await setupGitHubToken();

    expect(result).toBe("override-token");
    expect(setSecretSpy).toHaveBeenCalledWith("override-token");
    expect(setOutputSpy).toHaveBeenCalledWith("GITHUB_TOKEN", "override-token");
    expect(getIdTokenSpy).not.toHaveBeenCalled();

    setOutputSpy.mockRestore();
    setSecretSpy.mockRestore();
    getIdTokenSpy.mockRestore();
  });

  test("fetches token via OIDC exchange when override is absent", async () => {
    delete process.env.OVERRIDE_GITHUB_TOKEN;

    const fetchMock = mock(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      json: async () => ({ token: "app-token" }),
    }));
    global.fetch = fetchMock as unknown as typeof fetch;

    const setOutputSpy = spyOn(core, "setOutput").mockImplementation(() => {});
    const setSecretSpy = spyOn(core, "setSecret").mockImplementation(() => {});
    const getIdTokenSpy = spyOn(core, "getIDToken").mockResolvedValue(
      "oidc-token",
    );
    const retrySpy = spyOn(retryModule, "retryWithBackoff").mockImplementation(
      <T>(operation: () => Promise<T>) => operation(),
    );

    const result = await setupGitHubToken();

    expect(result).toBe("app-token");
    expect(getIdTokenSpy).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBeUndefined();
    expect(setSecretSpy).toHaveBeenCalledWith("app-token");
    expect(setOutputSpy).toHaveBeenCalledWith("GITHUB_TOKEN", "app-token");
    expect(retrySpy).toHaveBeenCalledTimes(2);

    setOutputSpy.mockRestore();
    setSecretSpy.mockRestore();
    getIdTokenSpy.mockRestore();
    retrySpy.mockRestore();
  });
  test("runs the skip callback before exiting on a workflow validation failure", async () => {
    delete process.env.OVERRIDE_GITHUB_TOKEN;

    global.fetch = mock(async () => ({
      ok: false,
      status: 401,
      statusText: "Unauthorized",
      json: async () => ({
        error: "workflow_validation_failed",
        message: "Workflow file differs from the default branch",
      }),
    })) as unknown as typeof fetch;
    const calls: string[] = [];
    const spies = [
      spyOn(core, "setOutput").mockImplementation(() => {}),
      spyOn(core, "setFailed").mockImplementation(() => {}),
      spyOn(core, "warning").mockImplementation(() => {}),
      spyOn(console, "log").mockImplementation(() => {}),
      spyOn(core, "getIDToken").mockResolvedValue("oidc-token"),
      spyOn(retryModule, "retryWithBackoff").mockImplementation(
        <T>(operation: () => Promise<T>) => operation(),
      ),
    ];
    exitSpy.mockImplementation(((code?: number) => {
      calls.push(`exit:${code}`);
      throw new Error(`process.exit called with code ${code}`);
    }) as typeof process.exit);

    await setupGitHubToken(undefined, {
      onWorkflowValidationSkip: () => calls.push("skip"),
    }).catch(() => {});

    expect(calls.slice(0, 2)).toEqual(["skip", "exit:0"]);
    for (const spy of spies) spy.mockRestore();
  });

  test("throws for a caller that reports the failure itself, and otherwise fails the step and exits", async () => {
    delete process.env.OVERRIDE_GITHUB_TOKEN;

    const setFailedSpy = spyOn(core, "setFailed").mockImplementation(() => {});
    const spies = [
      setFailedSpy,
      spyOn(core, "getIDToken").mockRejectedValue(new Error("no OIDC")),
      spyOn(retryModule, "retryWithBackoff").mockImplementation(
        <T>(operation: () => Promise<T>) => operation(),
      ),
      spyOn(console, "log").mockImplementation(() => {}),
      spyOn(console, "error").mockImplementation(() => {}),
    ];

    await expect(
      setupGitHubToken(undefined, { throwOnFailure: true }),
    ).rejects.toThrow(
      /^Failed to setup GitHub token: .*id-token: write.*provide a `github_token`/s,
    );
    expect(setFailedSpy).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();

    await expect(setupGitHubToken()).rejects.toThrow(
      "process.exit called with code 1",
    );
    expect(setFailedSpy).toHaveBeenCalledWith(
      expect.stringContaining("Failed to setup GitHub token"),
    );

    for (const spy of spies) spy.mockRestore();
  });

  test("asks the exchange for the requested permissions", async () => {
    delete process.env.OVERRIDE_GITHUB_TOKEN;

    const fetchMock = mock(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      json: async () => ({ token: "app-token" }),
    }));
    global.fetch = fetchMock as unknown as typeof fetch;

    const setOutputSpy = spyOn(core, "setOutput").mockImplementation(() => {});
    const setSecretSpy = spyOn(core, "setSecret").mockImplementation(() => {});
    const getIdTokenSpy = spyOn(core, "getIDToken").mockResolvedValue(
      "oidc-token",
    );
    const retrySpy = spyOn(retryModule, "retryWithBackoff").mockImplementation(
      <T>(operation: () => Promise<T>) => operation(),
    );

    await setupGitHubToken({ contents: "read", pull_requests: "write" });

    const init = fetchMock.mock.calls[0]?.[1];
    expect(init?.headers).toMatchObject({
      Authorization: "Bearer oidc-token",
      "Content-Type": "application/json",
    });
    expect(JSON.parse(String(init?.body))).toEqual({
      permissions: { contents: "read", pull_requests: "write" },
    });

    setOutputSpy.mockRestore();
    setSecretSpy.mockRestore();
    getIdTokenSpy.mockRestore();
    retrySpy.mockRestore();
  });
});
