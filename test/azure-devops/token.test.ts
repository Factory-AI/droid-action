import { describe, expect, it } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  MissingAzureDevopsTokenError,
  UnexpandedAzureDevopsTokenError,
  gitAuthConfig,
  gitConfigEnvironment,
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

describe("gitAuthConfig", () => {
  it("scopes the Basic header to the organization after dropping any set before it, keeping other settings", () => {
    expect(
      gitConfigEnvironment(
        gitAuthConfig(
          { kind: "pat", token: "bot" },
          "https://dev.azure.com/contoso/",
        ),
        { GIT_CONFIG_COUNT: "1" },
      ),
    ).toEqual({
      GIT_CONFIG_COUNT: "5",
      GIT_CONFIG_KEY_1: "http.followRedirects",
      GIT_CONFIG_VALUE_1: "false",
      GIT_CONFIG_KEY_2: "http.extraheader",
      GIT_CONFIG_VALUE_2: "",
      GIT_CONFIG_KEY_3: "http.https://dev.azure.com/contoso/.extraheader",
      GIT_CONFIG_VALUE_3: "",
      GIT_CONFIG_KEY_4: "http.https://dev.azure.com/contoso/.extraheader",
      GIT_CONFIG_VALUE_4: `AUTHORIZATION: Basic ${Buffer.from(":bot").toString("base64")}`,
    });
  });

  // What each URL received from `git ls-remote` with the caller's header
  // (unscoped or scoped to the organization) and the token's settings.
  async function headersSent(caller: [string, string], paths: string[]) {
    const seen: Record<string, string[]> = {};
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname.split("/info/")[0]!;
        (seen[p] ??= []).push(req.headers.get("authorization") ?? "");
        return new Response("", { status: 401 });
      },
    });
    const base = `http://127.0.0.1:${server.port}`;
    try {
      for (const p of paths) {
        const proc = Bun.spawn(["git", "ls-remote", `${base}${p}`], {
          env: {
            PATH: process.env.PATH,
            HOME: "/nonexistent",
            GIT_TERMINAL_PROMPT: "0",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_COUNT: "1",
            GIT_CONFIG_KEY_0: caller[0].replace("BASE", base),
            GIT_CONFIG_VALUE_0: caller[1],
            ...gitConfigEnvironment(
              gitAuthConfig({ kind: "pat", token: "bot" }, `${base}/org`),
              { GIT_CONFIG_COUNT: "1" },
            ),
          },
          stdout: "ignore",
          stderr: "ignore",
        });
        await proc.exited;
      }
    } finally {
      server.stop(true);
    }
    return seen;
  }

  it("fails a fetch the organization redirects, sending nothing to the other host", async () => {
    const elsewhere: string[] = [];
    const other = Bun.serve({
      port: 0,
      fetch(req) {
        elsewhere.push(
          `${req.method} ${req.headers.get("authorization") ?? ""}`,
        );
        return new Response("", { status: 404 });
      },
    });
    const org = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        return Response.redirect(
          `http://localhost:${other.port}${url.pathname}${url.search}`,
          302,
        );
      },
    });
    const base = `http://127.0.0.1:${org.port}`;
    let code: number;
    try {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ado-redirect-"));
      try {
        const proc = Bun.spawn(["git", "-C", dir, "init", "-q", "."], {
          stdout: "ignore",
          stderr: "ignore",
        });
        await proc.exited;
        const fetch = Bun.spawn(
          [
            "git",
            "-C",
            dir,
            "fetch",
            "--quiet",
            `${base}/org/project/_git/repo`,
            "+refs/heads/*:refs/x/*",
          ],
          {
            env: {
              PATH: process.env.PATH,
              HOME: "/nonexistent",
              GIT_TERMINAL_PROMPT: "0",
              GIT_CONFIG_NOSYSTEM: "1",
              ...gitConfigEnvironment(
                gitAuthConfig({ kind: "pat", token: "bot" }, `${base}/org`),
                {},
              ),
            },
            stdout: "ignore",
            stderr: "ignore",
          },
        );
        code = await fetch.exited;
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    } finally {
      org.stop(true);
      other.stop(true);
    }
    expect(code).not.toBe(0);
    expect(elsewhere).toEqual([]);
  });

  it.each([
    ["unscoped", "http.extraheader"],
    ["scoped to the organization", "http.BASE/org/.extraheader"],
  ])(
    "makes git send only its header, and only to the organization, when the caller set one %s",
    async (_, key) => {
      const seen = await headersSent(
        [key, "AUTHORIZATION: Basic caller"],
        ["/org/project/_git/repo", "/elsewhere/repo"],
      );
      const bot = `Basic ${Buffer.from(":bot").toString("base64")}`;
      expect(seen["/org/project/_git/repo"]?.length).toBeGreaterThan(0);
      for (const header of seen["/org/project/_git/repo"]!)
        expect(header).toBe(bot);
      expect(seen["/elsewhere/repo"]?.length).toBeGreaterThan(0);
      for (const header of seen["/elsewhere/repo"]!) expect(header).toBe("");
    },
  );
});
