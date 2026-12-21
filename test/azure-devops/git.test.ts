import { describe, expect, it } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  bareGitRunner,
  fetchAuthEnvironment,
  repositoryFetchUrl,
} from "../../src/azure-devops/git";

const BOT = `Basic ${Buffer.from(":bot").toString("base64")}`;

describe("repositoryFetchUrl", () => {
  it("puts the encoded names under the organization URL", () => {
    expect(
      repositoryFetchUrl(
        "https://dev.azure.com/contoso/",
        "Fabrikam Web",
        "a/b?",
      ),
    ).toBe("https://dev.azure.com/contoso/Fabrikam%20Web/_git/a%2Fb%3F");
  });

  it.each([
    ["", "repo"],
    [".", "repo"],
    ["project", ".."],
    ["project", undefined],
  ])("refuses %j / %j, which would leave the URL's path", (project, repo) => {
    expect(() =>
      repositoryFetchUrl("https://dev.azure.com/contoso", project, repo),
    ).toThrow("as a project or repository name");
  });

  it("refuses an organization URL the header would cross in the clear", () => {
    expect(() =>
      repositoryFetchUrl("http://dev.azure.com/contoso", "project", "repo"),
    ).toThrow("AZURE_DEVOPS_ORG_URL must be an https URL");
  });
});

describe("the fetch that carries the token", () => {
  // Requests by path, with the Authorization header each carried.
  function serve(redirectTo?: string) {
    const seen: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        seen.push(`${url.pathname} ${req.headers.get("authorization") ?? ""}`);
        if (redirectTo && url.pathname.includes("/redirect/")) {
          return Response.redirect(`${redirectTo}${url.pathname}`, 302);
        }
        return new Response("", { status: 401 });
      },
    });
    return { seen, server, base: `http://127.0.0.1:${server.port}` };
  }

  // A git fetch of `url` in a new bare repository, as prepare runs it, with
  // the caller's environment `env`.
  async function fetchAs(
    orgUrl: string,
    url: string,
    env: NodeJS.ProcessEnv,
  ): Promise<number> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ado-bare-"));
    try {
      const git = bareGitRunner(dir, env);
      git(["init", "--bare", "--quiet", "."]);
      // In its own process: the test servers answer on this one's loop.
      const proc = Bun.spawn(
        [
          process.execPath,
          "-e",
          `const { bareGitRunner } = require(${JSON.stringify(path.resolve(import.meta.dir, "../../src/azure-devops/git"))});
           const r = bareGitRunner(process.argv[1], JSON.parse(process.argv[2]))(
             [...(process.argv[3].startsWith("http:") ? ["-c", "protocol.http.allow=always"] : []), "fetch", "--quiet", process.argv[3], "HEAD"],
             JSON.parse(process.argv[4]));
           process.exit(r.status);`,
          dir,
          JSON.stringify(env),
          url,
          JSON.stringify(fetchAuthEnvironment(orgUrl, BOT)),
        ],
        { stdout: "ignore", stderr: "ignore" },
      );
      return await proc.exited;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it("sends the header to the organization only, whatever config the caller's environment names", async () => {
    const org = serve();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ado-caller-"));
    try {
      const marker = (where: string) =>
        `[http]\n\textraheader = AUTHORIZATION: Basic ${where}\n` +
        `[url "${org.base}/elsewhere/"]\n\tinsteadOf = ${org.base}/org/\n`;
      fs.writeFileSync(path.join(root, ".gitconfig"), marker("global"));
      fs.mkdirSync(path.join(root, "xdg/git"), { recursive: true });
      fs.writeFileSync(path.join(root, "xdg/git/config"), marker("xdg"));
      fs.writeFileSync(path.join(root, "system"), marker("system"));
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        HOME: root,
        XDG_CONFIG_HOME: path.join(root, "xdg"),
        GIT_CONFIG_SYSTEM: path.join(root, "system"),
        GIT_CONFIG_GLOBAL: path.join(root, ".gitconfig"),
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.extraheader",
        GIT_CONFIG_VALUE_0: "AUTHORIZATION: Basic caller",
        GIT_CONFIG_PARAMETERS: `'http.extraheader'='AUTHORIZATION: Basic parameters'`,
      };
      await fetchAs(`${org.base}/org`, `${org.base}/org/p/_git/r`, env);
      await fetchAs(`${org.base}/org`, `${org.base}/other/p/_git/r`, env);
    } finally {
      org.server.stop(true);
      fs.rmSync(root, { recursive: true, force: true });
    }
    const toOrg = org.seen.filter((s) => s.startsWith("/org/"));
    const elsewhere = org.seen.filter((s) => !s.startsWith("/org/"));
    expect(toOrg.length).toBeGreaterThan(0);
    // One header, the token's: git sends every extraheader it is given.
    for (const request of toOrg)
      expect(request.slice(request.indexOf(" ") + 1)).toBe(BOT);
    expect(elsewhere.length).toBeGreaterThan(0);
    for (const request of elsewhere) expect(request).toEndWith(" ");
  });

  it("allows HTTPS to start TLS under the default transport policy", async () => {
    let handshake = false;
    const listener = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(socket, bytes) {
          handshake ||= bytes[0] === 0x16;
          socket.end();
        },
      },
    });
    try {
      const org = `https://127.0.0.1:${listener.port}/org`;
      await fetchAs(org, `${org}/repo`, { PATH: process.env.PATH });
      expect(handshake).toBe(true);
    } finally {
      listener.stop(true);
    }
  });

  it("fetches over https only, whatever transport the URL names", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ado-transport-"));
    try {
      const source = path.join(root, "source");
      const dir = path.join(root, "bare");
      fs.mkdirSync(dir);
      const git = bareGitRunner(dir, { PATH: process.env.PATH });
      git(["init", "--quiet", source]);
      git([
        "-C",
        source,
        "-c",
        "user.name=T",
        "-c",
        "user.email=t@example.com",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "c",
      ]);
      git(["init", "--bare", "--quiet", "."]);
      const result = git(
        ["fetch", "--quiet", `file://${source}`, "HEAD"],
        fetchAuthEnvironment("https://dev.azure.com/contoso", BOT),
      );
      expect(result.stderr).toContain("transport 'file' not allowed");
      expect(result.status).not.toBe(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails a fetch the organization redirects, sending nothing to the other host", async () => {
    const other = serve();
    const org = serve(other.base);
    let code: number;
    try {
      code = await fetchAs(`${org.base}/org`, `${org.base}/org/redirect/r`, {
        PATH: process.env.PATH,
        // How a caller could turn redirects back on for the organization.
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: `http.${org.base}/org/.followRedirects`,
        GIT_CONFIG_VALUE_0: "true",
      });
    } finally {
      org.server.stop(true);
      other.server.stop(true);
    }
    expect(code).not.toBe(0);
    expect(org.seen.length).toBeGreaterThan(0);
    expect(other.seen).toEqual([]);
  });
});
