import { describe, expect, it } from "bun:test";
import {
  MissingAzureDevopsTokenError,
  UnexpandedAzureDevopsTokenError,
  gitAuthEnvironment,
  setupAzureDevopsAuth,
  withoutAzureDevopsTokens,
} from "../../src/azure-devops/token";

describe("setupAzureDevopsAuth", () => {
  it("uses System.AccessToken as a bearer token by default", () => {
    expect(setupAzureDevopsAuth({ SYSTEM_ACCESSTOKEN: "abc" })).toEqual({
      kind: "bearer",
      token: "abc",
    });
  });

  it("prefers a real AZURE_DEVOPS_PAT over the job token", () => {
    expect(
      setupAzureDevopsAuth({
        SYSTEM_ACCESSTOKEN: "abc",
        AZURE_DEVOPS_PAT: "pat",
      }),
    ).toEqual({ kind: "pat", token: "pat" });
  });

  it("ignores an unexpanded AZURE_DEVOPS_PAT macro", () => {
    expect(
      setupAzureDevopsAuth({
        SYSTEM_ACCESSTOKEN: "abc",
        AZURE_DEVOPS_PAT: "$(AZURE_DEVOPS_PAT)",
      }),
    ).toEqual({ kind: "bearer", token: "abc" });
  });

  it("rejects an unexpanded System.AccessToken macro", () => {
    expect(() =>
      setupAzureDevopsAuth({ SYSTEM_ACCESSTOKEN: "$(System.AccesToken)" }),
    ).toThrow(UnexpandedAzureDevopsTokenError);
  });

  it("explains how to map the token when none is present", () => {
    expect(() =>
      setupAzureDevopsAuth({ AZURE_DEVOPS_PAT: "$(AZURE_DEVOPS_PAT)" }),
    ).toThrow(MissingAzureDevopsTokenError);
    expect(() => setupAzureDevopsAuth({})).toThrow(
      "SYSTEM_ACCESSTOKEN: $(System.AccessToken)",
    );
  });
});

describe("withoutAzureDevopsTokens", () => {
  it("drops every credential variable and keeps the rest", () => {
    expect(
      withoutAzureDevopsTokens({
        SYSTEM_ACCESSTOKEN: "a",
        AZURE_DEVOPS_PAT: "b",
        AZURE_DEVOPS_EXT_PAT: "c",
        FACTORY_API_KEY: "k",
      }),
    ).toEqual({ FACTORY_API_KEY: "k" });
  });
});

describe("setupAzureDevopsAuth in hosted mode", () => {
  it("uses the bot's AZURE_DEVOPS_PAT and never a job token", () => {
    expect(
      setupAzureDevopsAuth({
        AZURE_DEVOPS_HOSTED: "true",
        SYSTEM_ACCESSTOKEN: "job",
        AZURE_DEVOPS_PAT: "bot",
      }),
    ).toEqual({ kind: "pat", token: "bot" });
    expect(() =>
      setupAzureDevopsAuth({
        AZURE_DEVOPS_HOSTED: "true",
        SYSTEM_ACCESSTOKEN: "job",
      }),
    ).toThrow("Missing AZURE_DEVOPS_PAT");
  });
});

describe("gitAuthEnvironment", () => {
  it("replaces any header set before it with the Basic header, keeping other settings", () => {
    expect(
      gitAuthEnvironment(
        { kind: "pat", token: "bot" },
        { GIT_CONFIG_COUNT: "1" },
      ),
    ).toEqual({
      GIT_CONFIG_COUNT: "3",
      GIT_CONFIG_KEY_1: "http.extraheader",
      GIT_CONFIG_VALUE_1: "",
      GIT_CONFIG_KEY_2: "http.extraheader",
      GIT_CONFIG_VALUE_2: `AUTHORIZATION: Basic ${Buffer.from(":bot").toString("base64")}`,
    });
  });

  it("makes git send only its Authorization header when the caller set one too", async () => {
    const seen: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        seen.push(req.headers.get("authorization") ?? "");
        return new Response("", { status: 401 });
      },
    });
    try {
      const proc = Bun.spawn(
        ["git", "ls-remote", `http://127.0.0.1:${server.port}/repo`],
        {
          env: {
            PATH: process.env.PATH,
            HOME: "/nonexistent",
            GIT_TERMINAL_PROMPT: "0",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_COUNT: "1",
            GIT_CONFIG_KEY_0: "http.extraheader",
            GIT_CONFIG_VALUE_0: "AUTHORIZATION: Basic caller",
            ...gitAuthEnvironment(
              { kind: "pat", token: "bot" },
              { GIT_CONFIG_COUNT: "1" },
            ),
          },
          stdout: "ignore",
          stderr: "ignore",
        },
      );
      await proc.exited;
    } finally {
      server.stop(true);
    }
    expect(seen.length).toBeGreaterThan(0);
    for (const header of seen)
      expect(header).toBe(`Basic ${Buffer.from(":bot").toString("base64")}`);
  });
});
