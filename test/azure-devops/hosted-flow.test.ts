import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { spawnSync } from "child_process";
import * as childProcess from "child_process";
import * as fs from "fs";
import * as fsPromises from "fs/promises";
import * as path from "path";
import { run as prepare } from "../../src/entrypoints/azure-devops-prepare";
import { run as prepareValidator } from "../../src/entrypoints/azure-devops-prepare-validator";
import { run as postReview } from "../../src/entrypoints/azure-devops-post-review";
import { run as updateTracking } from "../../src/entrypoints/azure-devops-update-comment-link";
import {
  candidatesFilePath,
  postResultsFilePath,
  readState,
  stateFilePath,
  validatedFilePath,
  writeState,
  type AzureDevopsPrepareState,
} from "../../src/azure-devops/paths";
import { bareGitRunner } from "../../src/azure-devops/git";
import {
  createGitRunner,
  type GitResult,
  type GitRunner,
} from "../../src/utils/git";
import {
  SERVICES_ENV,
  CHILD_ENV,
  CHILD_MARKER,
  createFakeAdo,
  git,
  json,
  tempDir,
  type RecordedRequest,
} from "./helpers";

import { reviewPassTagsFromShim } from "../utils/session-tag-helpers";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

const PROJECT_ID = "6ce954b1-ce1f-45d1-b94d-e6bf2464ba2c";
const REPOSITORY_ID = "3411ebc1-d5aa-464f-9615-0b527bc66719";
const PR_PATH = `/${PROJECT_ID}/_apis/git/repositories/${REPOSITORY_ID}/pullRequests/17`;
const BOT_ID = "9a3f0c2e-0000-4000-8000-00000000d01d";
const JOB_URL = "https://app.factory.ai/automations/a1";

function write(dir: string, file: string, content: string) {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), content);
}

/**
 * The target repository as Azure Repos serves it, and Factory's clone of it.
 * The pull request's commits are reachable only through refs/pull/17/merge,
 * as a fork's are, so the clone does not have them.
 */
function createHostedRepo(onFeature?: (origin: string) => void) {
  const origin = tempDir("ado-origin-");
  dirs.push(origin);
  git(origin, "init", "-q", "-b", "main");
  git(origin, "config", "user.email", "test@example.com");
  git(origin, "config", "user.name", "Test");
  write(origin, "app.ts", "line1\nline2\nline3\n");
  git(origin, "add", ".");
  git(origin, "commit", "-q", "-m", "base");
  const common = git(origin, "rev-parse", "HEAD");
  git(origin, "checkout", "-q", "-b", "feature");
  write(origin, "app.ts", "line1\nline2 changed\nline3\n");
  // Left out by the default review_ignore_paths.
  write(origin, "dist/out.js", "bundle\n");
  git(origin, "add", "-A");
  git(origin, "commit", "-q", "-m", "feature");
  onFeature?.(origin);
  const source = git(origin, "rev-parse", "HEAD");
  git(origin, "checkout", "-q", "main");
  write(origin, "main-only.ts", "target change\n");
  git(origin, "add", ".");
  git(origin, "commit", "-q", "-m", "main moved");
  const target = git(origin, "rev-parse", "HEAD");
  git(origin, "checkout", "-q", "-b", "merge");
  git(origin, "merge", "-q", "--no-ff", "-m", "merge", "feature");
  git(origin, "update-ref", "refs/pull/17/merge", "HEAD");
  git(origin, "checkout", "-q", "main");
  git(origin, "branch", "-q", "-D", "merge", "feature");

  const clone = tempDir("ado-clone-");
  dirs.push(clone);
  // --no-local, so the clone holds only what the origin's branches reach.
  git(clone, "clone", "-q", "--no-local", origin, ".");
  return { origin, clone, common, source, target };
}

type Fixture = ReturnType<typeof createHostedRepo>;

function pullRequest(fx: Fixture, over: Record<string, unknown> = {}) {
  return {
    pullRequestId: 17,
    status: "active",
    isDraft: false,
    title: "Change line2",
    description: "",
    sourceRefName: "refs/heads/feature",
    targetRefName: "refs/heads/main",
    lastMergeSourceCommit: { commitId: fx.source },
    repository: {
      id: REPOSITORY_ID,
      name: "web-app",
      project: { id: PROJECT_ID, name: "Fabrikam Web" },
    },
    ...over,
  };
}

function hostedAdo(
  fx: Fixture,
  options: {
    pr?: Record<string, unknown>;
    config?: string;
    configItem?: Record<string, unknown>;
    identityUnavailable?: boolean;
    iteration?: Record<string, unknown>;
    iterations?: Record<string, unknown>[];
  } = {},
) {
  const fake = createFakeAdo();
  fake.on("GET", PR_PATH, () => json(pullRequest(fx, options.pr)));
  fake.on("GET", "/refs", (_req, url) => {
    expect(url.searchParams.get("filter")).toBe("heads/main");
    return json({
      value: [
        { name: "refs/heads/main-old", objectId: fx.common },
        { name: "refs/heads/main", objectId: fx.target },
      ],
    });
  });
  fake.on("GET", "/items", (_req, url) => {
    const isConfig =
      url.searchParams.get("path") === "/.factory/review.yaml" &&
      url.searchParams.get("versionDescriptor.versionType") === "commit";
    if (isConfig) {
      expect(url.searchParams.get("versionDescriptor.version")).toBe(fx.target);
      if (options.configItem) return json(options.configItem);
      if (options.config !== undefined) {
        return json({ gitObjectType: "blob", content: options.config });
      }
    }
    return json({ message: "not found" }, 404);
  });
  fake.on("GET", "/contoso/_apis/connectionData", () =>
    options.identityUnavailable
      ? json({ message: "Identity unavailable" }, 403)
      : json({ authenticatedUser: { id: BOT_ID } }),
  );
  type StoredThread = {
    id: number;
    isDeleted?: boolean;
    comments: Array<{ id: number; content: string; author: { id: string } }>;
  };
  const created = new Map<number, StoredThread>();
  fake.on("GET", `${PR_PATH}/threads`, () =>
    json({ value: [...created.values()], count: created.size }),
  );
  fake.on("POST", `${PR_PATH}/threads`, (req) => {
    const sent = req.body as { comments: Array<{ content: string }> };
    const id = 51 + created.size;
    const thread = {
      ...sent,
      id,
      comments: sent.comments.map((c, i) => ({
        ...c,
        id: i + 1,
        author: { id: BOT_ID },
      })),
    };
    created.set(id, thread);
    return json(thread);
  });
  fake.on("GET", /\/threads\/\d+$/, (_req, url) => {
    const thread = created.get(Number(url.pathname.split("/").at(-1)));
    return thread ? json(thread) : json({ message: "not found" }, 404);
  });
  fake.on("PATCH", /\/threads\/\d+\/comments\/1$/, (req, url) => {
    const thread = created.get(Number(url.pathname.split("/").at(-3)));
    const content = (req.body as { content: string }).content;
    if (thread) thread.comments[0]!.content = content;
    return json({ id: 1, ...(req.body as object) });
  });
  fake.on("GET", `${PR_PATH}/iterations`, () =>
    json({
      value: options.iterations ?? [
        {
          id: 2,
          sourceRefCommit: { commitId: fx.source },
          targetRefCommit: { commitId: fx.target },
          commonRefCommit: { commitId: fx.common },
          ...options.iteration,
        },
      ],
    }),
  );
  fake.on("GET", `${PR_PATH}/iterations/2/changes`, () =>
    json({
      changeEntries: [
        { changeTrackingId: 7, item: { path: "/app.ts" }, changeType: "edit" },
        {
          changeTrackingId: 8,
          item: { path: "/dist/out.js" },
          changeType: "add",
        },
      ],
    }),
  );
  fake.on("POST", `${PR_PATH}/statuses`, () => json({ id: 1 }));
  return { ...fake, threads: created };
}

function hostedEnv(fx: Fixture, extra: Record<string, string> = {}) {
  const prompts = tempDir("ado-hosted-prompts-");
  dirs.push(prompts);
  return {
    // Pipelines variables a runner could leak; hosted runs never read them.
    ...SERVICES_ENV,
    BUILD_REASON: "Manual",
    SYSTEM_PULLREQUEST_ISFORK: "True",
    SYSTEM_PULLREQUEST_PULLREQUESTID: "99",
    AZURE_DEVOPS_HOSTED: "true",
    AZURE_DEVOPS_ORG_URL: "https://dev.azure.com/contoso/",
    AZURE_DEVOPS_PROJECT_ID: PROJECT_ID,
    AZURE_DEVOPS_REPOSITORY_ID: REPOSITORY_ID,
    AZURE_DEVOPS_PR_ID: "17",
    AZURE_DEVOPS_HEAD_SHA: fx.source,
    AZURE_DEVOPS_RUN_ID: "run-1",
    AZURE_DEVOPS_PAT: "bot-pat",
    REVIEW_JOB_URL: JOB_URL,
    DROID_PROMPT_FILE: path.join(prompts, "droid-prompt.txt"),
    DROID_REVIEW_PACK: path.join(prompts, "review.pack"),
    DROID_CLONE_DIR: fx.clone,
    ...extra,
  } as NodeJS.ProcessEnv;
}

/**
 * Indexes the pack prepare wrote into `clone`, as before does, and fails
 * unless that gives the clone `sha` and everything it reaches.
 */
function expectPackCompletes(
  clone: string,
  env: NodeJS.ProcessEnv,
  sha: string,
) {
  const result = spawnSync("git", ["-C", clone, "index-pack", "--stdin"], {
    input: fs.readFileSync(env.DROID_REVIEW_PACK!),
  });
  expect(result.status).toBe(0);
  git(clone, "rev-list", "--objects", sha);
}

const FETCH_URL = "https://dev.azure.com/contoso/Fabrikam%20Web/_git/web-app";
const HEADER = `AUTHORIZATION: Basic ${Buffer.from(":bot-pat").toString("base64")}`;
type GitCall = { args: string[]; env: Record<string, string> };

/**
 * The bare repository's git, as prepare makes it, but fetching from the
 * fixture's origin where prepare names the repository on Azure Repos.
 * `intercept` can answer a call instead of git.
 */
function fetchFrom(
  fx: Fixture,
  options: {
    calls?: GitCall[];
    bareDirs?: string[];
    /** Added to every call's environment. */
    env?: Record<string, string>;
    intercept?: (
      args: string[],
      env: Record<string, string>,
      real: GitRunner,
    ) => GitResult | undefined;
  } = {},
) {
  return (dir: string, env: NodeJS.ProcessEnv): GitRunner => {
    dirs.push(dir);
    options.bareDirs?.push(dir);
    const real = bareGitRunner(dir, env);
    return (args, given = {}) => {
      options.calls?.push({ args, env: given });
      const extra = { ...given, ...options.env };
      const answer = options.intercept?.(args, extra, real);
      if (answer) return answer;
      const i = args.indexOf(FETCH_URL);
      if (i < 0) return real(args, extra);
      return real(
        [
          "-c",
          "protocol.file.allow=always",
          ...args.slice(0, i),
          fx.origin,
          ...args.slice(i + 1),
        ],
        extra,
      );
    };
  };
}

function deps(
  fx: Fixture,
  env: NodeJS.ProcessEnv,
  fake: ReturnType<typeof createFakeAdo>,
  models: Array<{ model?: string }> = [],
) {
  return {
    env,
    fetch: fake.fetch,
    git: createGitRunner(fx.clone),
    fetchGit: fetchFrom(fx),
    // Never record a developer's real system proxy in the Git call fixtures.
    systemProxy: () => undefined,
    resolveModel: async (cfg: { model?: string; reasoningEffort?: string }) => {
      models.push(cfg);
      return cfg;
    },
    sleep: async () => {},
  };
}

const posts = (fake: ReturnType<typeof createFakeAdo>, suffix: string) =>
  fake.requests.filter((r) => r.method === "POST" && r.url.includes(suffix));
const statuses = (fake: ReturnType<typeof createFakeAdo>) =>
  posts(fake, "/statuses").map((r) => r.body as Record<string, any>);
const configReads = (requests: RecordedRequest[]) =>
  requests.filter((r) => r.url.includes("review.yaml"));

describe("azure-devops-prepare in hosted mode", () => {
  it.each(["proxy", "direct", "missing PATH", "lookup error", "fetch error"])(
    "fetches the missing PR head using only the system route: %s",
    async (mode) => {
      const fx = createHostedRepo();
      expect(
        createGitRunner(fx.clone)(["cat-file", "-e", fx.source]).status,
      ).not.toBe(0);
      const root = tempDir("ado-route-");
      dirs.push(root);
      git(fx.origin, "update-server-info");
      const repo = path.join(root, "contoso/Fabrikam Web/_git/web-app");
      fs.mkdirSync(path.dirname(repo), { recursive: true });
      fs.symlinkSync(path.join(fx.origin, ".git"), repo);
      expect(
        spawnSync(
          "openssl",
          [
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-days",
            "1",
            "-subj",
            "/CN=127.0.0.1",
            "-addext",
            "subjectAltName=IP:127.0.0.1",
            "-keyout",
            "key",
            "-out",
            "cert",
          ],
          { cwd: root },
        ).status,
      ).toBe(0);
      // Git runs synchronously. A separate loopback server terminates TLS
      // either directly or inside a CONNECT tunnel and serves the fixture.
      fs.writeFileSync(
        path.join(root, "server.py"),
        `
import base64, http.server, ssl, sys
tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
tls.load_cert_chain("cert", "key")
class Handler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args): pass
    def do_CONNECT(self):
        expected = "Basic " + base64.b64encode(b"fixture:proxy-marker").decode()
        if self.headers.get("Proxy-Authorization") != expected:
            self.protocol_version = "HTTP/1.1"
            self.close_connection = False
            self.send_response(407)
            self.send_header("Proxy-Authenticate", 'Basic realm="test"')
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        with open("events","a") as f: print("proxy " + self.path, file=f)
        self.send_response(200)
        self.end_headers()
        self.close_connection = True
        Handler(tls.wrap_socket(self.connection, server_side=True), self.client_address, self.server)
    def do_GET(self):
        if self.headers.get("Proxy-Authorization") or len(self.headers.get_all("Authorization", [])) != 1:
            return self.send_error(403)
        with open("events","a") as f: print("fetch", file=f)
        super().do_GET()
server = http.server.ThreadingHTTPServer(("127.0.0.1",0), Handler)
if sys.argv[1] == "direct": server.socket = tls.wrap_socket(server.socket,server_side=True)
print(server.server_port)
server.serve_forever()
`,
      );
      const direct = mode === "direct" || mode === "missing PATH";
      const server = Bun.spawn(
        ["python3", "-u", "server.py", direct ? "direct" : mode],
        {
          cwd: root,
          stdout: "pipe",
          stderr: "ignore",
        },
      );
      const port = Number(
        new TextDecoder().decode(
          (await server.stdout.getReader().read()).value,
        ),
      );
      const org = `https://127.0.0.1:${direct ? port : 1}/contoso`;
      const proxy = `http://fixture:proxy-marker@127.0.0.1:${port}`;
      const system = path.join(root, "system");
      fs.writeFileSync(
        system,
        mode === "lookup error"
          ? "[invalid\n"
          : `[http "https://127.0.0.1:1"]\nproxy = ${proxy}\n[http]\nextraHeader = Authorization: wrong\n`,
      );
      const env = hostedEnv(fx, {
        AZURE_DEVOPS_ORG_URL: org,
        GIT_SSL_CAINFO: path.join(root, "cert"),
        NO_PROXY: "*",
        ...CHILD_ENV,
        AZURE_DEVOPS_PAT: "bot-pat",
      });
      const custom = mode === "direct" || mode === "proxy";
      if (custom) {
        const bin = path.join(root, "bin");
        fs.mkdirSync(bin);
        fs.writeFileSync(
          path.join(bin, "git"),
          `#!/bin/sh
echo "$1" >> "$0.calls"
if [ "$2" = --system ]; then export GIT_CONFIG_SYSTEM="\${0%/*}/../system"; fi
exec "${Bun.which("git")}" "$@"
`,
          { mode: 0o755 },
        );
        env.PATH = bin;
      } else delete env.PATH;
      const fake = hostedAdo(fx);
      const calls: GitCall[] = [];
      const realSpawn = childProcess.spawnSync;
      const lookups: string[][] = [];
      const exposed: string[] = [];
      // Substitute only the machine's system file, never the actual Git lookup.
      const commands: {
        spawnSync(
          cmd: string,
          args: string[],
          options: childProcess.SpawnSyncOptionsWithStringEncoding,
        ): childProcess.SpawnSyncReturns<string>;
      } = childProcess;
      const spy = spyOn(commands, "spawnSync").mockImplementation(
        (cmd, args, options) => {
          if (
            args.some((arg) => arg.includes("proxy-marker")) ||
            (args[0] !== "fetch" &&
              Object.values(options.env ?? {}).some((v) =>
                v?.includes("proxy-marker"),
              ))
          )
            exposed.push(cmd);
          if (args.includes("--get-urlmatch")) {
            expect(options.cwd).not.toBe(fx.clone);
            expect(options.env).toEqual({
              ...(custom && { PATH: env.PATH }),
              HOME: String(options.cwd),
              GIT_CONFIG_GLOBAL: "/dev/null",
            });
            lookups.push([...args]);
            if (custom) return realSpawn(cmd, args, options);
            return realSpawn(cmd, args, {
              ...options,
              env: { ...options.env, GIT_CONFIG_SYSTEM: system },
            });
          }
          if (args[0] === "fetch") {
            if (env.PATH === undefined)
              expect(options.env).not.toHaveProperty("PATH");
            else expect(options.env?.PATH).toBe(env.PATH);
          }
          return realSpawn(cmd, args, options);
        },
      );
      try {
        const prepared = prepare({
          ...deps(fx, env, fake),
          systemProxy: undefined,
          fetchGit: fetchFrom(fx, {
            calls,
            intercept: (args) => {
              return mode === "fetch error" && args[0] === "fetch"
                ? { status: 128, stdout: "", stderr: `${proxy} proxy-marker` }
                : undefined;
            },
          }),
        });
        if (mode === "lookup error") {
          await expect(prepared).rejects.toThrow("system Git proxy");
          expect(calls.some((c) => c.args[0] === "fetch")).toBe(false);
        } else if (mode === "fetch error") {
          const message = await prepared.then(
            () => "",
            (e: Error) => e.message,
          );
          expect(message).toContain("Could not fetch pull request head");
          expect(message).not.toContain("proxy-marker");
        } else {
          expect((await prepared).shouldRunReview).toBe(true);
          expectPackCompletes(fx.clone, env, fx.source);
          const events = fs.readFileSync(path.join(root, "events"), "utf8");
          expect(events).toContain("fetch");
          expect(events.includes("proxy 127.0.0.1:1")).toBe(mode === "proxy");
          if (custom) {
            const commands = fs
              .readFileSync(path.join(root, "bin/git.calls"), "utf8")
              .split("\n");
            expect(commands[0]).toBe("config");
            expect(commands).toContain("fetch");
          }
        }
        expect(lookups).toEqual([
          ["config", "--system", "--get-urlmatch", "http.proxy", `${org}/`],
        ]);
        expect(exposed).toEqual([]);
        for (const call of calls) {
          const key = Object.keys(call.env).find((k) => call.env[k] === proxy);
          if (call.args[0] === "fetch" && !direct) {
            expect(key).toBeDefined();
            expect(call.env[key!.replace("VALUE", "KEY")]).toBe(
              `http.${org}/.proxy`,
            );
          } else expect(key).toBeUndefined();
        }
        expect(
          JSON.stringify([env, fake.requests]).includes("proxy-marker"),
        ).toBe(false);
      } finally {
        spy.mockRestore();
        server.kill();
        await server.exited;
      }
    },
  );

  it.each([
    ["true", undefined, false],
    ["false", "automatic_review: true\n", true],
  ] as const)(
    "keeps admission %s separate from the repository security default",
    async (admission, config, enabled) => {
      const fx = createHostedRepo();
      const fake = hostedAdo(fx, { config });
      const env = hostedEnv(fx, {
        AUTOMATIC_REVIEW: admission,
        ...(admission === "false" && { DROID_TRIGGER_COMMENT_ID: "91" }),
      });
      const state = await prepare(deps(fx, env, fake));
      expect(state.shouldRunReview).toBe(true);
      expect(state.securityReviewEnabled).toBe(enabled);
    },
  );

  it("accepts mixed-case hosted boolean inputs without a config file", async () => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx, { pr: { isDraft: true } });
    const state = await prepare(
      deps(
        fx,
        hostedEnv(fx, {
          AUTOMATIC_REVIEW: "True",
          REVIEW_DRAFTS: "TRUE",
          AUTOMATIC_SECURITY_REVIEW: "False",
        }),
        fake,
      ),
    );
    expect(state.shouldRunReview).toBe(true);
    expect(state.securityReviewEnabled).toBe(false);
  });

  it("skips a superseded head before reading malformed target settings", async () => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx, {
      iteration: { sourceRefCommit: { commitId: fx.target } },
      config: "review_drafts: [",
    });
    const state = await prepare(deps(fx, hostedEnv(fx), fake));
    expect(state.shouldRunReview).toBe(false);
    expect(configReads(fake.requests)).toEqual([]);
    expect(statuses(fake)).toEqual([]);
  });

  it.each(["7.0", "7.1", "6.0-preview.1"])(
    "preserves supported status API version %s",
    async (version) => {
      const fx = createHostedRepo();
      const fake = hostedAdo(fx);
      await prepare(
        deps(fx, hostedEnv(fx, { AZURE_DEVOPS_API_VERSION: version }), fake),
      );
      expect(
        new URL(posts(fake, "/statuses")[0]!.url).searchParams.get(
          "api-version",
        ),
      ).toBe(version);
    },
  );

  it("filters the parent PAT from default clone git processes", async () => {
    const fx = createHostedRepo();
    const bin = tempDir("ado-git-");
    dirs.push(bin);
    const log = path.join(bin, "checks");
    const original = process.env.PATH!;
    const pat = process.env.AZURE_DEVOPS_PAT;
    fs.writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh
if [ "$PWD" = "${fx.clone}" ]; then
  echo "clone:\${AZURE_DEVOPS_PAT+present}" >> "${log}"
fi
PATH="\${PATH#*:}" exec git "$@"
`,
      { mode: 0o755 },
    );
    try {
      process.env.PATH = `${bin}:${original}`;
      process.env.AZURE_DEVOPS_PAT = "synthetic";
      await prepare({
        ...deps(fx, hostedEnv(fx), hostedAdo(fx)),
        git: undefined,
      });
    } finally {
      process.env.PATH = original;
      if (pat === undefined) delete process.env.AZURE_DEVOPS_PAT;
      else process.env.AZURE_DEVOPS_PAT = pat;
    }
    expect(fs.readFileSync(log, "utf8")).toMatch(/^(clone:\n)+$/);
  });

  it.each(["create", "reuse", "unreadable", "unchanged", "before write"])(
    "guards the running tracking thread: %s",
    async (scenario) => {
      const fx = createHostedRepo();
      const iteration = { sourceRefCommit: { commitId: fx.source } };
      const fake = hostedAdo(fx, { iteration });
      let attempts = 0;
      let rechecked = false;
      const fetch = (url: string, init: RequestInit) => {
        const path = new URL(url).pathname;
        if (init.method === "GET" && path.endsWith("/threads")) {
          if (scenario === "before write")
            iteration.sourceRefCommit.commitId = fx.target;
          if (scenario === "reuse")
            return Promise.resolve(
              json({
                value: [
                  {
                    id: 51,
                    comments: [
                      {
                        id: 1,
                        author: { id: BOT_ID },
                        content: "<!-- droid-tracking-note -->",
                      },
                    ],
                  },
                ],
              }),
            );
        }
        if (attempts && path.endsWith("/iterations")) {
          rechecked = true;
          if (scenario === "unreadable")
            return Promise.resolve(json({ message: "read failed" }, 400));
        }
        if (
          init.method === "PATCH" ||
          (init.method === "POST" && path.endsWith("/threads"))
        ) {
          if (++attempts === 1 && scenario !== "before write") {
            if (scenario !== "unchanged")
              iteration.sourceRefCommit.commitId = fx.target;
            return Promise.resolve(
              new Response("", {
                status: 429,
                headers: { "Retry-After": "0" },
              }),
            );
          }
        }
        return fake.fetch(url, init);
      };
      const run = prepare({ ...deps(fx, hostedEnv(fx), fake), fetch });
      if (scenario === "unreadable") {
        await expect(run).rejects.toThrow("read failed");
        expect(attempts).toBe(1);
      } else {
        const state = await run;
        if (scenario === "unchanged") {
          expect(state.shouldRunReview).toBe(true);
          expect(attempts).toBe(2);
          expect(rechecked).toBe(true);
        } else {
          expect(state.shouldRunReview).toBe(false);
          expect(state.reviewStatusName).toBeNull();
          expect(attempts).toBe(scenario === "before write" ? 0 : 1);
        }
      }
    },
  );

  // Azure's documented error shapes, not responses from a live tenant.
  it.each([
    ["GitUnresolvableToCommitException", "TF401175"],
    ["GitItemNotFoundException", "TF401174"],
  ])("handles a configuration Items 404 for %s", async (typeKey, message) => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx, { config: "review_drafts: true" });
    const fetch = (url: string, init: RequestInit) =>
      url.includes("/items?")
        ? Promise.resolve(json({ typeKey, message }, 404))
        : fake.fetch(url, init);
    const run = prepare({ ...deps(fx, hostedEnv(fx), fake), fetch });
    if (typeKey === "GitUnresolvableToCommitException") {
      await expect(run).rejects.toThrow("TF401175");
      expect(statuses(fake)).toEqual([]);
    } else {
      expect((await run).reviewConfig?.review_drafts).toBe(false);
    }
  });

  it.each(["", "null", '{"gitObjectType":"blob"}'])(
    "refuses an unreadable configuration response: %j",
    async (response) => {
      const fx = createHostedRepo();
      const fake = hostedAdo(fx);
      const fetch = (url: string, init: RequestInit) =>
        url.includes("/items?")
          ? Promise.resolve(new Response(response))
          : fake.fetch(url, init);
      await expect(
        prepare({ ...deps(fx, hostedEnv(fx), fake), fetch }),
      ).rejects.toThrow("configuration");
      expect(statuses(fake)).toEqual([]);
    },
  );

  it("refuses an http organization URL before any request carries the token", async () => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx);
    const env = hostedEnv(fx, {
      AZURE_DEVOPS_ORG_URL: "http://dev.azure.com/contoso/",
    });
    await expect(prepare(deps(fx, env, fake))).rejects.toThrow(
      "AZURE_DEVOPS_ORG_URL must be an https URL",
    );
    expect(fake.requests).toEqual([]);
  });

  it.each([
    ["AZURE_DEVOPS_PR_ID", () => " 17", "positive pull request id"],
    ["AZURE_DEVOPS_PR_ID", () => "17\n", "positive pull request id"],
    [
      "AZURE_DEVOPS_HEAD_SHA",
      (fx: Fixture) => `${fx.source} `,
      "full commit SHA",
    ],
  ])(
    "refuses a padded %s, as before does, instead of trimming it",
    async (name, value, message) => {
      const fx = createHostedRepo();
      const fake = hostedAdo(fx);
      const env = hostedEnv(fx, { [name]: value(fx) });
      await expect(prepare(deps(fx, env, fake))).rejects.toThrow(message);
      expect(fake.requests).toEqual([]);
    },
  );

  it("keeps a target commit only the merge ref brought, when the server serves nothing by SHA", async () => {
    const fx = createHostedRepo();
    // main moves on after the clone, and the merge ref is rebuilt on it.
    write(fx.origin, "later.ts", "pushed after the clone\n");
    git(fx.origin, "add", ".");
    git(fx.origin, "commit", "-q", "-m", "main moved again");
    const later = git(fx.origin, "rev-parse", "HEAD");
    git(fx.origin, "checkout", "-q", "-b", "merge2");
    git(fx.origin, "merge", "-q", "--no-ff", "-m", "merge", fx.source);
    git(fx.origin, "update-ref", "refs/pull/17/merge", "HEAD");
    git(fx.origin, "checkout", "-q", "main");
    const env = hostedEnv(fx);
    const state = await prepare({
      ...deps(
        fx,
        env,
        hostedAdo(fx, { iteration: { targetRefCommit: { commitId: later } } }),
      ),
      fetchGit: fetchFrom(fx, {
        intercept: (args) =>
          args[0] === "fetch" && /^[0-9a-f]{40}$/.test(args.at(-1)!)
            ? { status: 128, stdout: "", stderr: "not our ref" }
            : undefined,
      }),
    });
    expect(state.shouldRunReview).toBe(true);
    // The session's base is the target commit, so the clone needs it.
    expectPackCompletes(fx.clone, env, later);
  });

  it("tries a shared common and target SHA once before merge-ref recovery when the head came by SHA", async () => {
    const fx = createHostedRepo();
    write(fx.origin, "later.ts", "pushed after the clone\n");
    git(fx.origin, "add", ".");
    git(fx.origin, "commit", "-q", "-m", "main moved again");
    const later = git(fx.origin, "rev-parse", "HEAD");
    git(fx.origin, "checkout", "-q", "-b", "merge2");
    git(fx.origin, "merge", "-q", "--no-ff", "-m", "merge", fx.source);
    git(fx.origin, "update-ref", "refs/pull/17/merge", "HEAD");
    git(fx.origin, "checkout", "-q", "main");
    const env = hostedEnv(fx);
    const calls: GitCall[] = [];
    const state = await prepare({
      ...deps(
        fx,
        env,
        hostedAdo(fx, {
          iteration: {
            commonRefCommit: { commitId: later },
            targetRefCommit: { commitId: later },
          },
        }),
      ),
      fetchGit: fetchFrom(fx, {
        calls,
        intercept: (args) =>
          args[0] === "fetch" && args.at(-1) === later
            ? { status: 128, stdout: "", stderr: "not our ref" }
            : undefined,
      }),
    });
    const fetched = calls
      .filter((c) => c.args[0] === "fetch")
      .map((c) => c.args.at(-1));
    expect(fetched).toEqual([later, fx.source, "refs/pull/17/merge"]);
    expect(state.shouldRunReview).toBe(true);
    expectPackCompletes(fx.clone, env, later);
  });
  it("runs git in the clone only to read config and resolve paths", async () => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx);
    const env = hostedEnv(fx, {
      DROID_CLONE_HEAD: git(fx.clone, "rev-parse", "HEAD"),
    });
    const calls: string[][] = [];
    const real = createGitRunner(fx.clone);
    const state = await prepare({
      ...deps(fx, env, fake),
      git: (args, extra) => {
        calls.push(args);
        return real(args, extra);
      },
    });
    expect(state.shouldRunReview).toBe(true);
    expect(calls).toEqual([
      [
        "config",
        "--get-regexp",
        "^(extensions\\.partialclone|remote\\..+\\.promisor)$",
      ],
      ["rev-parse", "--is-shallow-repository"],
      ["rev-parse", "--path-format=absolute", "--git-path", "objects"],
    ]);
  });

  it("negotiates from the clone's head that before read, once the bare repository has it", async () => {
    const fx = createHostedRepo();
    const head = git(fx.clone, "rev-parse", "HEAD");
    const env = hostedEnv(fx, { DROID_CLONE_HEAD: head });
    const calls: GitCall[] = [];
    await prepare({
      ...deps(fx, env, hostedAdo(fx)),
      fetchGit: fetchFrom(fx, { calls }),
    });
    expect(
      calls.filter(
        (c) => c.args[0] === "update-ref" && c.args[1] === "refs/droid/have",
      ),
    ).toEqual([{ args: ["update-ref", "refs/droid/have", head], env: {} }]);
  });

  it.each([
    ["a padded SHA", (head: string) => ` ${head}`],
    ["a SHA with a newline", (head: string) => `${head}\n`],
    ["a ref name", () => "HEAD"],
    ["an abbreviated SHA", (head: string) => head.slice(0, 12)],
    ["a commit the clone does not have", () => "0".repeat(40)],
    ["nothing", () => ""],
  ])(
    "takes no hint from %s, and still prepares the review",
    async (_what, value) => {
      const fx = createHostedRepo();
      const env = hostedEnv(fx, {
        DROID_CLONE_HEAD: value(git(fx.clone, "rev-parse", "HEAD")),
      });
      const calls: GitCall[] = [];
      const state = await prepare({
        ...deps(fx, env, hostedAdo(fx)),
        fetchGit: fetchFrom(fx, { calls }),
      });
      expect(state.shouldRunReview).toBe(true);
      expect(calls.filter((c) => c.args.includes("refs/droid/have"))).toEqual(
        [],
      );
      expectPackCompletes(fx.clone, env, fx.source);
    },
  );
  it("refuses a clone whose path holds a newline, which the alternates file cannot name", async () => {
    const fx = createHostedRepo();
    const clone = `${fx.clone}\nx`;
    fs.renameSync(fx.clone, clone);
    dirs.push(clone);
    const calls: GitCall[] = [];
    const env = hostedEnv(fx, { DROID_CLONE_DIR: clone });
    await expect(
      prepare({
        ...deps(fx, env, hostedAdo(fx)),
        git: createGitRunner(clone),
        fetchGit: fetchFrom(fx, { calls }),
      }),
    ).rejects.toThrow("newline");
    expect(calls.filter((c) => c.args[0] === "fetch")).toEqual([]);
  });

  it("reviews the pull request the hosted variables name, ignoring Pipelines variables", async () => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx);
    const env = hostedEnv(fx, { REVIEW_STATUS_NAME: "Droid Review (web)" });
    expect(() => git(fx.clone, "cat-file", "-e", fx.source)).toThrow();
    const state = await prepare(deps(fx, env, fake));

    expect(state).toMatchObject({
      shouldRunReview: true,
      pullRequestId: 17,
      iterationId: 2,
      headSha: fx.source,
      repository: "Fabrikam Web/web-app",
      reviewStatusName: "Droid Review (web)",
    });
    // before adds the head to the clone, as the session user.
    expect(() => git(fx.clone, "cat-file", "-e", fx.source)).toThrow();
    expectPackCompletes(fx.clone, env, fx.source);
    // The bot's PAT, never the job token Pipelines variables would supply.
    for (const request of fake.requests) {
      expect(request.headers.Authorization).toBe(
        `Basic ${Buffer.from(":bot-pat").toString("base64")}`,
      );
    }
    const status = posts(fake, "/statuses")[0]!;
    expect(status.url).toContain("api-version=6.0-preview.1");
    expect(status.body).toEqual({
      state: "pending",
      description: "Droid is reviewing this pull request.",
      targetUrl: JOB_URL,
      context: { genre: "factory", name: "Droid Review (web)" },
      iterationId: 2,
    });
    // The status is pending before the tracking thread is opened.
    const order = fake.requests
      .filter((r) => r.method === "POST")
      .map((r) => r.url.split("?")[0]!.split("/").at(-1));
    expect(order).toEqual(["statuses", "threads"]);
  });

  it("fetches a target branch commit pushed after the clone was made", async () => {
    const fx = createHostedRepo();
    write(fx.origin, "later.ts", "pushed after the clone\n");
    git(fx.origin, "add", ".");
    git(fx.origin, "commit", "-q", "-m", "main moved again");
    const later = git(fx.origin, "rev-parse", "HEAD");
    const fake = hostedAdo(fx, {
      iteration: {
        targetRefCommit: { commitId: later },
        commonRefCommit: undefined,
      },
    });
    const state = await prepare(deps(fx, hostedEnv(fx), fake));
    expect(state.shouldRunReview).toBe(true);
    expect(fs.readFileSync(state.diffPath!, "utf8")).toContain(
      "+line2 changed",
    );
  });

  it.each([true, false])(
    "names an unavailable target commit when the merge ref is stale (common present: %s)",
    async (hasCommon) => {
      const fx = createHostedRepo();
      git(fx.origin, "commit", "--allow-empty", "-q", "-m", "main moved");
      const target = git(fx.origin, "rev-parse", "HEAD");
      const fake = hostedAdo(fx, {
        iteration: {
          targetRefCommit: { commitId: target },
          commonRefCommit: hasCommon ? { commitId: fx.common } : undefined,
        },
      });
      const calls: GitCall[] = [];
      await expect(
        prepare({
          ...deps(fx, hostedEnv(fx), fake),
          fetchGit: fetchFrom(fx, {
            calls,
            intercept: (args) =>
              args[0] === "fetch" && args.at(-1) === target
                ? { status: 128, stdout: "", stderr: "not our ref" }
                : undefined,
          }),
        }),
      ).rejects.toThrow(`target commit ${target} is not available`);
      const refs = calls
        .filter(({ args }) => args[0] === "fetch")
        .map(({ args }) => args.at(-1));
      expect(refs).toEqual([target, fx.source, "refs/pull/17/merge"]);
      expect(calls.some(({ args }) => args[0] === "pack-objects")).toBe(false);
      expect(fake.requests.filter((r) => r.method !== "GET")).toEqual([]);
    },
  );

  it("takes only the commits from the merge ref when the server will not serve the head by SHA", async () => {
    const fx = createHostedRepo();
    const env = hostedEnv(fx);
    const state = await prepare({
      ...deps(fx, env, hostedAdo(fx)),
      fetchGit: fetchFrom(fx, {
        intercept: (args) =>
          args[0] === "fetch" && args.at(-1) === fx.source
            ? { status: 128, stdout: "", stderr: "not our ref" }
            : undefined,
      }),
    });
    expect(state.shouldRunReview).toBe(true);
    expectPackCompletes(fx.clone, env, fx.source);
    expect(git(fx.clone, "for-each-ref", "--format=%(refname)")).not.toContain(
      "merge",
    );
  });

  it("fetches a missing target commit with the token, though the common commit is in the clone", async () => {
    const fx = createHostedRepo();
    write(fx.origin, "later.ts", "pushed after the clone\n");
    git(fx.origin, "add", ".");
    git(fx.origin, "commit", "-q", "-m", "main moved again");
    const later = git(fx.origin, "rev-parse", "HEAD");
    const calls: GitCall[] = [];
    const state = await prepare({
      ...deps(
        fx,
        hostedEnv(fx),
        hostedAdo(fx, { iteration: { targetRefCommit: { commitId: later } } }),
      ),
      fetchGit: fetchFrom(fx, { calls }),
    });
    expect(state.shouldRunReview).toBe(true);
    const fetched = calls.filter((c) => c.args[0] === "fetch");
    const target = fetched.filter((f) => f.args.at(-1) === later);
    expect(target.length).toBeGreaterThan(0);
    for (const { env } of target) expect(Object.values(env)).toContain(HEADER);
    // The clone has the common commit, which the bare repository borrows.
    expect(fetched.map((f) => f.args.at(-1))).not.toContain(fx.common);
  });

  it("leaves files review_ignore_paths matches out of the reviewed diff", async () => {
    const fx = createHostedRepo();
    const state = await prepare(deps(fx, hostedEnv(fx), hostedAdo(fx)));
    const diff = fs.readFileSync(state.diffPath!, "utf8");
    expect(diff).toContain("+line2 changed");
    expect(diff).not.toContain("dist/out.js");
    expect(state.reviewConfig?.review_ignore_paths).toContain("**/dist/**");
  });

  it("skips when every changed file is ignored even if identity is unavailable", async () => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx, {
      config: 'review_ignore_paths: ["**/*.ts", "dist/**"]\n',
      identityUnavailable: true,
    });
    const env = hostedEnv(fx, { DROID_BOT_LOGIN: BOT_ID });
    const calls: GitCall[] = [];
    const state = await prepare({
      ...deps(fx, env, fake),
      fetchGit: fetchFrom(fx, { calls }),
    });
    expect(calls.some(({ args }) => args.includes("pack-objects"))).toBe(false);
    expect(fs.existsSync(env.DROID_REVIEW_PACK!)).toBe(false);
    expect(state.shouldRunReview).toBe(false);
    expect(state.reason).toBe(
      "all changed files are excluded by review_ignore_paths",
    );
    expect(
      fake.requests.filter(
        (r) => r.method !== "GET" || r.url.includes("/connectionData"),
      ),
    ).toEqual([]);
  });

  it("skips a pull request with no changed files even if identity is unavailable", async () => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx, {
      iteration: { commonRefCommit: { commitId: fx.source } },
      identityUnavailable: true,
    });
    const env = hostedEnv(fx, { DROID_BOT_LOGIN: BOT_ID });
    const state = await prepare(deps(fx, env, fake));
    expect(state.shouldRunReview).toBe(false);
    expect(state.reason).toBe("pull request has no changed files");
    expect(
      fake.requests.filter(
        (r) => r.method !== "GET" || r.url.includes("/connectionData"),
      ),
    ).toEqual([]);
  });

  it("skips an automatic run on a draft after reading the target branch's config, posting nothing", async () => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx, { pr: { isDraft: true } });
    const state = await prepare(deps(fx, hostedEnv(fx), fake));
    expect(state.shouldRunReview).toBe(false);
    expect(state.reason).toBe("draft PR. Comment @droid review to run anyway.");
    expect(configReads(fake.requests)).toHaveLength(1);
    expect(fake.requests.every((r) => r.method === "GET")).toBe(true);
  });

  it("reviews a draft when the target branch's review_drafts is true", async () => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx, {
      pr: { isDraft: true },
      config: "review_drafts: true\n",
    });
    const state = await prepare(deps(fx, hostedEnv(fx), fake));
    expect(state.shouldRunReview).toBe(true);
  });

  it("reviews a draft on an @droid review run", async () => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx, { pr: { isDraft: true } });
    const env = hostedEnv(fx, { DROID_TRIGGER_COMMENT_ID: "12" });
    expect((await prepare(deps(fx, env, fake))).shouldRunReview).toBe(true);
  });

  it("never reads review_drafts from the clone, which holds the change under review", async () => {
    const fx = createHostedRepo();
    write(fx.clone, ".factory/review.yaml", "review_drafts: true\n");
    const fake = hostedAdo(fx, { pr: { isDraft: true } });
    const state = await prepare(deps(fx, hostedEnv(fx), fake));
    expect(state.reason).toBe("draft PR. Comment @droid review to run anyway.");
  });

  it("runs an @droid review run when AUTOMATIC_REVIEW is false, and skips an automatic one", async () => {
    const fx = createHostedRepo();
    const manual = hostedAdo(fx);
    const reviewed = await prepare(
      deps(
        fx,
        hostedEnv(fx, {
          AUTOMATIC_REVIEW: "false",
          DROID_TRIGGER_COMMENT_ID: "12",
        }),
        manual,
      ),
    );
    expect(reviewed.shouldRunReview).toBe(true);

    const automatic = hostedAdo(fx);
    const skipped = await prepare(
      deps(fx, hostedEnv(fx, { AUTOMATIC_REVIEW: "false" }), automatic),
    );
    expect(skipped.reason).toBe("automatic-review-disabled");
    expect(automatic.requests).toEqual([]);
  });

  it("skips a head the pull request has moved on from, before fetching or setting a status", async () => {
    const fx = createHostedRepo();
    const newer = "c".repeat(40);
    const fake = hostedAdo(fx, {
      iterations: [
        { id: 2, sourceRefCommit: { commitId: fx.source } },
        { id: 3, sourceRefCommit: { commitId: newer } },
      ],
    });
    const state = await prepare(deps(fx, hostedEnv(fx), fake));
    expect(state.shouldRunReview).toBe(false);
    expect(state.reason).toContain(`moved on to ${newer}`);
    expect(statuses(fake)).toEqual([]);
    expect(git(fx.clone, "for-each-ref", "refs/droid-review/").trim()).toBe("");
  });

  it.each([true, false])(
    "skips a moved head even without the admitted iteration (tracking=%s)",
    async (supportsIterations) => {
      const fx = createHostedRepo();
      const newer = "c".repeat(40);
      const fake = hostedAdo(fx, {
        pr: { supportsIterations, lastMergeSourceCommit: { commitId: newer } },
        iterations: [{ id: 3, sourceRefCommit: { commitId: newer } }],
      });
      const state = await prepare(deps(fx, hostedEnv(fx), fake));
      expect(state.shouldRunReview).toBe(false);
      expect(state.reason).toContain(`moved on to ${newer}`);
      expect(statuses(fake)).toEqual([]);
    },
  );

  it("reviews the head it was sent while lastMergeSourceCommit still names the one before", async () => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx, {
      pr: { lastMergeSourceCommit: { commitId: fx.common } },
    });
    const state = await prepare(deps(fx, hostedEnv(fx), fake));
    expect(state.shouldRunReview).toBe(true);
    expect(statuses(fake).map((s) => s.state)).toEqual(["pending"]);
  });

  it("skips a moved pull request before pending when iterations do not track pushes", async () => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx, {
      pr: {
        supportsIterations: false,
        lastMergeSourceCommit: { commitId: fx.target },
      },
    });
    const fetch = (url: string, init: RequestInit) => {
      if (url.includes("/iterations?"))
        throw new Error("unnecessary iteration request");
      return fake.fetch(url, init);
    };
    const state = await prepare({ ...deps(fx, hostedEnv(fx), fake), fetch });
    expect(statuses(fake)).toEqual([]);
    expect(state.shouldRunReview).toBe(false);
  });

  it.each([true, false])(
    "skips before packing when the head moves during fetch (fetch fails: %s)",
    async (fails) => {
      const fx = createHostedRepo();
      const iteration = { sourceRefCommit: { commitId: fx.source } };
      const fake = hostedAdo(fx, { iteration });
      const env = hostedEnv(fx);
      const state = await prepare({
        ...deps(fx, env, fake),
        fetchGit: fetchFrom(fx, {
          intercept(args) {
            if (args[0] !== "fetch") return;
            iteration.sourceRefCommit.commitId = fx.target;
            if (fails)
              return { status: 128, stdout: "", stderr: "not our ref" };
          },
        }),
      });
      expect(state.shouldRunReview).toBe(false);
      expect(fs.existsSync(env.DROID_REVIEW_PACK!)).toBe(false);
      expect(fake.requests.filter((r) => r.method !== "GET")).toEqual([]);
    },
  );

  it.each(["completed", "abandoned"])(
    "skips a PR that becomes %s during fetch without changing heads",
    async (status) => {
      const fx = createHostedRepo();
      const pr = { status: "active" };
      const fake = hostedAdo(fx, { pr });
      const env = hostedEnv(fx);
      const state = await prepare({
        ...deps(fx, env, fake),
        fetchGit: fetchFrom(fx, {
          intercept(args) {
            if (args[0] === "fetch") pr.status = status;
            return undefined;
          },
        }),
      });
      expect(state.shouldRunReview).toBe(false);
      expect(fs.existsSync(env.DROID_REVIEW_PACK!)).toBe(false);
      expect(fake.requests.filter((r) => r.method !== "GET")).toEqual([]);
    },
  );

  it.each(["write", "rename", "cleanup"])(
    "preserves the original save error on state %s failure",
    async (failure) => {
      const fx = createHostedRepo();
      const env = hostedEnv(fx);
      const state = await prepare(deps(fx, env, hostedAdo(fx)));
      const error = new Error("cannot replace state");
      const save =
        failure === "write"
          ? spyOn(fsPromises, "writeFile").mockImplementationOnce(
              async (file) => {
                if (typeof file !== "string")
                  throw new Error("unexpected file");
                fs.writeFileSync(file, "{");
                throw error;
              },
            )
          : spyOn(fsPromises, "rename").mockRejectedValueOnce(error);
      const remove = spyOn(fsPromises, "rm");
      if (failure === "cleanup")
        remove.mockRejectedValueOnce(new Error("cannot remove partial"));
      try {
        await expect(
          writeState({ ...state, shouldRunReview: false }, env),
        ).rejects.toBe(error);
        const files = fs.readdirSync(path.dirname(stateFilePath(env)));
        expect(files.filter((file) => file.endsWith(".partial"))).toHaveLength(
          failure === "cleanup" ? 1 : 0,
        );
        expect(remove).toHaveBeenCalledTimes(1);
        expect((await readState(env))?.shouldRunReview).toBe(true);
      } finally {
        save.mockRestore();
        remove.mockRestore();
      }
    },
  );

  it.each([false, true])(
    "preserves a moved-head save error and attempts cleanup once (unlink fails: %p)",
    async (unlinkFails) => {
      const fx = createHostedRepo();
      const iteration = { sourceRefCommit: { commitId: fx.source } };
      const fake = hostedAdo(fx, { iteration });
      const env = hostedEnv(fx, { DROID_SUCCESS: "false" });
      const saveError = new Error("cannot save skip");
      const rename = spyOn(fsPromises, "rename");
      const unlink = spyOn(fsPromises, "unlink");
      const fetch = (url: string, init: RequestInit) => {
        if (
          iteration.sourceRefCommit.commitId === fx.source &&
          fs.existsSync(env.DROID_REVIEW_PACK!)
        ) {
          iteration.sourceRefCommit.commitId = fx.target;
          rename.mockRejectedValueOnce(saveError);
          if (unlinkFails)
            unlink.mockRejectedValueOnce(new Error("cannot remove state"));
        }
        return fake.fetch(url, init);
      };
      try {
        await expect(prepare({ ...deps(fx, env, fake), fetch })).rejects.toBe(
          saveError,
        );
        if (!unlinkFails) {
          iteration.sourceRefCommit.commitId = fx.source;
          fake.requests.length = 0;
          await updateTracking({ env, fetch: fake.fetch });
          expect(fake.requests).toHaveLength(0);
          expect(await readState(env)).toBeNull();
        } else {
          expect((await readState(env))?.reviewStatusName).toBeTruthy();
        }
        expect(unlink.mock.calls).toEqual([[stateFilePath(env)]]);
      } finally {
        rename.mockRestore();
        unlink.mockRestore();
      }
    },
  );

  it("skips before pending when the head moves during packing", async () => {
    const fx = createHostedRepo();
    const iteration = { sourceRefCommit: { commitId: fx.source } };
    const fake = hostedAdo(fx, { iteration });
    const env = hostedEnv(fx);
    const fetch = (url: string, init: RequestInit) => {
      if (fs.existsSync(env.DROID_REVIEW_PACK!))
        iteration.sourceRefCommit.commitId = fx.target;
      return fake.fetch(url, init);
    };
    const state = await prepare({ ...deps(fx, env, fake), fetch });
    expect(fs.existsSync(env.DROID_REVIEW_PACK!)).toBe(true);
    expect(state.shouldRunReview).toBe(false);
    expect(state.reviewStatusName).toBeFalsy();
    expect(statuses(fake)).toEqual([]);
    expect(fake.threads.size).toBe(0);
  });

  it("fails before pending if refreshing the iteration after fetch fails", async () => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx);
    const env = hostedEnv(fx);
    const options = deps(fx, env, fake);
    const fetch = (url: string, init: RequestInit) =>
      url.includes("/iterations?") && fs.existsSync(env.DROID_REVIEW_PACK!)
        ? Promise.resolve(json({ message: "iteration read failed" }, 400))
        : fake.fetch(url, init);
    await expect(prepare({ ...options, fetch })).rejects.toThrow(
      "iteration read failed",
    );
    expect(statuses(fake)).toEqual([]);
  });

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid deferred iteration ID %d before any write on a current untracked PR",
    async (id) => {
      const fx = createHostedRepo();
      const fake = hostedAdo(fx, {
        pr: { supportsIterations: false },
        iteration: { id },
      });
      await expect(prepare(deps(fx, hostedEnv(fx), fake))).rejects.toThrow(
        "invalid iteration",
      );
      expect(fake.requests.filter((r) => r.method !== "GET")).toEqual([]);
    },
  );

  it("rechecks the unchanged untracked PR after fetch and sets pending", async () => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx, { pr: { supportsIterations: false } });
    const env = hostedEnv(fx);
    let refreshed = false;
    const fetch = (url: string, init: RequestInit) => {
      if (
        new URL(url).pathname.endsWith(PR_PATH) &&
        fs.existsSync(env.DROID_REVIEW_PACK!)
      ) {
        refreshed = true;
      }
      return fake.fetch(url, init);
    };
    await prepare({ ...deps(fx, env, fake), fetch });
    expect(refreshed).toBe(true);
    expect(statuses(fake).map((s) => s.state)).toEqual(["pending"]);
  });

  it.each(["completed", "abandoned"])(
    "skips a %s pull request without reading its config",
    async (status) => {
      const fx = createHostedRepo();
      const fake = hostedAdo(fx, {
        pr: { status },
        config: "unknown_key: 1\n",
      });
      const state = await prepare(deps(fx, hostedEnv(fx), fake));
      expect(state.shouldRunReview).toBe(false);
      expect(state.reason).toBe(`pull-request-${status}`);
      expect(configReads(fake.requests)).toEqual([]);
      expect(statuses(fake)).toEqual([]);
    },
  );

  it("saves what after needs to end the status before setting it to pending", async () => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx);
    const env = hostedEnv(fx);
    const stateFile = path.join(
      path.dirname(env.DROID_PROMPT_FILE!),
      ".droid-state.json",
    );
    let saved: AzureDevopsPrepareState | null = null;
    const d = deps(fx, env, fake);
    await prepare({
      ...d,
      fetch: (url, init) => {
        if (init?.method === "POST" && url.includes("/statuses")) {
          saved = JSON.parse(fs.readFileSync(stateFile, "utf8"));
        }
        return fake.fetch(url, init);
      },
    });
    expect(saved).toMatchObject({
      reviewStatusName: "Droid Review",
      iterationId: 2,
    });
  });

  it("fails without a status when the head cannot be fetched", async () => {
    const fx = createHostedRepo();
    const missing = "d".repeat(40);
    const fake = hostedAdo(fx, {
      pr: { lastMergeSourceCommit: { commitId: missing } },
    });
    fake.on("GET", `${PR_PATH}/iterations`, () => json({ value: [] }));
    const env = hostedEnv(fx, { AZURE_DEVOPS_HEAD_SHA: missing });
    let waits = 0;
    await expect(
      prepare({
        ...deps(fx, env, fake),
        sleep: async () => {
          waits++;
        },
        // Iterations for the missing head: the fetch is what fails.
        fetch: (url, init) =>
          url.includes("/iterations")
            ? Promise.resolve(
                json({
                  value: [
                    {
                      id: 3,
                      sourceRefCommit: { commitId: missing },
                      targetRefCommit: { commitId: fx.target },
                    },
                  ],
                }),
              )
            : fake.fetch(url, init),
      }),
    ).rejects.toThrow(`Could not fetch pull request head ${missing}`);
    expect(waits).toBe(3);
    expect(statuses(fake)).toEqual([]);
  });

  it("never lets the token's fetch recurse into submodules", async () => {
    const fx = createHostedRepo();
    const calls: GitCall[] = [];
    const state = await prepare({
      ...deps(fx, hostedEnv(fx), hostedAdo(fx)),
      fetchGit: fetchFrom(fx, { calls }),
    });
    expect(state.shouldRunReview).toBe(true);
    const fetches = calls.filter((c) => c.args[0] === "fetch");
    expect(fetches.length).toBeGreaterThan(0);
    for (const { args } of fetches)
      expect(args).toContain("--no-recurse-submodules");
  });

  it("gives the token to one git process, the bare repository's fetch, and none of the clone's", async () => {
    const fx = createHostedRepo();
    // The target commit is missing too, so both fetches run.
    git(fx.clone, "reset", "-q", "--hard", fx.common);
    git(fx.clone, "remote", "set-head", "origin", "-d");
    git(fx.clone, "update-ref", "-d", "refs/remotes/origin/main");
    git(fx.clone, "reflog", "expire", "--expire=now", "--all");
    git(fx.clone, "gc", "-q", "--prune=now");
    const real = createGitRunner(fx.clone);
    const cloneCalls: GitCall[] = [];
    const bareCalls: GitCall[] = [];
    const state = await prepare({
      ...deps(
        fx,
        hostedEnv(fx),
        hostedAdo(fx, { iteration: { commonRefCommit: undefined } }),
      ),
      git: (args, extra = {}) => {
        cloneCalls.push({ args, env: extra });
        return real(args, extra);
      },
      fetchGit: fetchFrom(fx, { calls: bareCalls }),
    });
    expect(state.shouldRunReview).toBe(true);
    const carriesToken = ({ args, env }: GitCall) =>
      [...args, ...Object.values(env)].some(
        (v) => v.includes("bot-pat") || v.includes(HEADER.split(" ").at(-1)!),
      );
    // The clone is only read: no fetch, so nothing negotiates there.
    expect(cloneCalls.length).toBeGreaterThan(0);
    expect([...new Set(cloneCalls.map((c) => c.args[0]))].sort()).toEqual([
      "config",
      "rev-parse",
    ]);
    for (const call of cloneCalls) expect(carriesToken(call)).toBe(false);
    const withToken = bareCalls.filter(carriesToken);
    expect(withToken.map((c) => c.args.at(-1))).toContain(fx.target);
    for (const { args, env } of withToken) {
      expect(args[0]).toBe("fetch");
      expect(args).toContain(FETCH_URL);
      const key = Object.keys(env).find((k) => env[k] === HEADER)!;
      expect(env[key.replace("VALUE", "KEY")]).toBe(
        "http.https://dev.azure.com/contoso/.extraheader",
      );
    }
  });

  it("fetches with the token reading no config but the bare repository's own", async () => {
    const fx = createHostedRepo();
    const home = tempDir("ado-home-");
    dirs.push(home);
    const marker = "[droidtest]\n\tfound = yes\n";
    fs.writeFileSync(path.join(home, ".gitconfig"), marker);
    fs.writeFileSync(path.join(home, "system"), marker);
    for (const [key, value] of [
      ["http.https://dev.azure.com/contoso/.followRedirects", "true"],
      ["url.https://elsewhere.example/.insteadOf", "https://dev.azure.com/"],
      ["http.proxy", "http://proxy.example:3128"],
      ["credential.helper", "store"],
    ])
      git(fx.clone, "config", key!, value!);
    const listings: string[] = [];
    const state = await prepare({
      ...deps(
        fx,
        hostedEnv(fx, {
          HOME: home,
          GIT_CONFIG_SYSTEM: path.join(home, "system"),
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "droidtest.caller",
          GIT_CONFIG_VALUE_0: "yes",
        }),
        hostedAdo(fx),
      ),
      fetchGit: fetchFrom(fx, {
        intercept: (args, env, real) => {
          if (args[0] === "fetch" && Object.values(env).includes(HEADER)) {
            listings.push(
              real(["config", "--list", "--show-scope"], env).stdout,
            );
          }
          return undefined;
        },
      }),
    });
    expect(state.shouldRunReview).toBe(true);
    expect(listings.length).toBeGreaterThan(0);
    for (const listing of listings) {
      expect(listing).toContain("command\thttp.followredirects=false\n");
      expect(listing).not.toMatch(
        /droidtest|insteadof|proxy|credential|followredirects=true/i,
      );
      for (const line of listing.trim().split("\n"))
        expect(line).toMatch(/^(local|command)\t/);
    }
  });

  it("runs nothing the clone's config names, and still gives before the head", async () => {
    const fx = createHostedRepo();
    const ran = tempDir("ado-ran-");
    const bin = tempDir("ado-programs-");
    dirs.push(ran, bin);
    const program = (name: string) => {
      const file = path.join(bin, name);
      fs.writeFileSync(file, `#!/bin/sh\necho ran > '${ran}/${name}'\n`, {
        mode: 0o755,
      });
      return file;
    };
    fs.mkdirSync(path.join(bin, "hooks"));
    for (const hook of ["reference-transaction", "post-checkout"])
      program(`hooks/${hook}`);
    // A repository the clone borrows from, so git there can list its refs.
    const other = tempDir("ado-other-");
    dirs.push(other);
    git(other, "init", "-q");
    git(
      other,
      "-c",
      "user.name=T",
      "-c",
      "user.email=t@example.com",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "o",
    );
    fs.writeFileSync(
      path.join(fx.clone, ".git/objects/info/alternates"),
      `${path.join(other, ".git/objects")}\n`,
    );
    for (const [key, value] of [
      ["core.hooksPath", path.join(bin, "hooks")],
      ["core.fsmonitor", program("fsmonitor")],
      ["core.alternateRefsCommand", program("alternate-refs")],
      ["protocol.ext.allow", "always"],
      [`url.ext::sh -c ${program("ext")}% #.insteadOf`, "/"],
      ["core.gitProxy", program("git-proxy")],
      ["url.git://example.invalid/.insteadOf", "file:"],
    ])
      git(fx.clone, "config", key!, value!);
    const env = hostedEnv(fx);
    const state = await prepare(deps(fx, env, hostedAdo(fx)));
    expect(state.shouldRunReview).toBe(true);
    expect(fs.readdirSync(ran)).toEqual([]);
    expectPackCompletes(fx.clone, env, fx.source);
  });

  it("probes the review model away from the clone, whose MCP servers droid would start", async () => {
    const fx = createHostedRepo();
    write(
      fx.clone,
      ".factory/mcp.json",
      JSON.stringify({ mcpServers: { pr: { command: "/bin/true" } } }),
    );
    const bin = tempDir("ado-droid-");
    dirs.push(bin);
    const record = path.join(bin, "probe");
    fs.writeFileSync(
      path.join(bin, "droid"),
      `#!/bin/sh\n{ pwd -P; env; } > '${record}'\n`,
      { mode: 0o755 },
    );
    const saved = { ...process.env };
    const cwd = process.cwd();
    // Where the caller starts prepare does not matter.
    process.chdir(fx.clone);
    process.env.PATH = `${bin}:${saved.PATH}`;
    process.env.DROID_CLONE_DIR = fx.clone;
    process.env.DROID_TEST_IN_CLONE = `/usr/bin:${fx.clone}/node_modules/.bin`;
    // Names the clone's path, but not a path in it.
    process.env.DROID_TEST_SIBLING = `${fx.clone}-other`;
    Object.assign(process.env, CHILD_ENV);
    delete process.env.FACTORY_API_KEY;
    try {
      const { resolveModel: _, ...rest } = deps(
        fx,
        hostedEnv(fx, { REVIEW_MODEL: "openai-latest-balanced" }),
        hostedAdo(fx),
      );
      const state = await prepare(rest);
      expect(state.shouldRunReview).toBe(true);
    } finally {
      process.chdir(cwd);
      for (const name of Object.keys(process.env))
        if (!(name in saved)) delete process.env[name];
      Object.assign(process.env, saved);
    }
    const [probeCwd, ...probeEnv] = fs
      .readFileSync(record, "utf8")
      .trim()
      .split("\n");
    const clone = fs.realpathSync(fx.clone);
    expect(`${probeCwd}/`.startsWith(`${clone}/`)).toBe(false);
    expect(probeEnv).toContain(`DROID_TEST_SIBLING=${fx.clone}-other`);
    expect(probeEnv.some((line) => line.includes(CHILD_MARKER))).toBe(false);
    expect(probeEnv.join("\n")).not.toMatch(
      /^GIT_CONFIG_(COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)=/m,
    );
    expect(probeEnv).toContain("GIT_CONFIG_GLOBAL=/dev/null");
    expect(probeEnv).toContain("GIT_CONFIG_SYSTEM=/dev/null");
    expect(probeEnv).toContain("GIT_CONFIG_NOSYSTEM=1");
    expect(
      probeEnv.filter(
        (l) =>
          !l.startsWith("DROID_TEST_SIBLING=") &&
          (l.includes(fx.clone) || l.includes(clone)),
      ),
    ).toEqual([]);
  });

  it("runs the clone's git with no pager and no replace refs, whatever its config and refs name", async () => {
    const fx = createHostedRepo();
    const bin = tempDir("ado-git-");
    dirs.push(bin);
    const log = path.join(bin, "calls");
    const realGit = spawnSync("sh", ["-c", "command -v git"], {
      encoding: "utf8",
    }).stdout.trim();
    fs.writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh\necho "$(pwd -P) $*" >> '${log}'\nexec '${realGit}' "$@"\n`,
      { mode: 0o755 },
    );
    git(fx.clone, "config", "pager.rev-parse", "false");
    const saved = process.env.PATH;
    process.env.PATH = `${bin}:${saved}`;
    try {
      const { git: _, ...rest } = deps(fx, hostedEnv(fx), hostedAdo(fx));
      expect((await prepare(rest)).shouldRunReview).toBe(true);
    } finally {
      process.env.PATH = saved;
    }
    const clone = fs.realpathSync(fx.clone);
    const calls = fs
      .readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .filter((l) => l.startsWith(`${clone} `))
      .map((l) => l.slice(clone.length + 1));
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls)
      expect(call).toStartWith("--no-pager --no-replace-objects ");
  });

  it("never reads droid-action's commit from the clone, whatever DROID_ACTION_DIR names", async () => {
    const fx = createHostedRepo();
    const env = hostedEnv(fx, { DROID_ACTION_DIR: fx.clone });
    const state = await prepare(deps(fx, env, hostedAdo(fx)));
    expect(state.shouldRunReview).toBe(true);
    const shim = fs.readFileSync(
      path.join(path.dirname(env.DROID_PROMPT_FILE!), "resolved-env.sh"),
      "utf8",
    );
    const tags = reviewPassTagsFromShim(shim) as Array<{
      metadata: Record<string, unknown>;
    }>;
    expect(tags).toHaveLength(2);
    for (const tag of tags)
      expect(tag.metadata).not.toHaveProperty("actionSha");
  });

  it("runs no git in the clone from the fetch with the token, which borrows the clone's objects", async () => {
    const fx = createHostedRepo();
    const trace = path.join(tempDir("ado-trace-"), "trace");
    dirs.push(path.dirname(trace));
    const state = await prepare({
      ...deps(fx, hostedEnv(fx), hostedAdo(fx)),
      fetchGit: fetchFrom(fx, { env: { GIT_TRACE: trace } }),
    });
    expect(state.shouldRunReview).toBe(true);
    const traced = fs.readFileSync(trace, "utf8");
    // The fetch had to negotiate: the head was not in the clone.
    expect(traced).toContain("built-in: git fetch");
    expect(traced).toContain("upload-pack");
    expect(traced).not.toContain("--git-dir=");
  });
  it("refuses a repository name that would leave the URL's path, before any status", async () => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx, {
      pr: {
        repository: {
          id: REPOSITORY_ID,
          name: "..",
          project: { id: PROJECT_ID, name: "Fabrikam Web" },
        },
      },
    });
    await expect(prepare(deps(fx, hostedEnv(fx), fake))).rejects.toThrow(
      'Refusing ".." as a project or repository name.',
    );
    expect(statuses(fake)).toEqual([]);
  });

  it("borrows a full clone's objects, and fetches everything itself for a shallow one", async () => {
    const fx = createHostedRepo();
    const full: string[] = [];
    const fullCalls: GitCall[] = [];
    expect(
      (
        await prepare({
          ...deps(fx, hostedEnv(fx), hostedAdo(fx)),
          fetchGit: fetchFrom(fx, { bareDirs: full, calls: fullCalls }),
        })
      ).shouldRunReview,
    ).toBe(true);
    expect(
      fs.readFileSync(path.join(full[0]!, "objects/info/alternates"), "utf8"),
    ).toBe(`${path.join(fs.realpathSync(fx.clone), ".git/objects")}\n`);
    expect(
      fullCalls.filter((c) => c.args[0] === "fetch").map((c) => c.args.at(-1)),
    ).not.toContain(fx.common);

    const shallow = tempDir("ado-shallow-");
    dirs.push(shallow);
    git(shallow, "clone", "-q", "--depth", "1", `file://${fx.origin}`, ".");
    const sfx = { ...fx, clone: shallow };
    const senv = hostedEnv(sfx);
    const bare: string[] = [];
    const state = await prepare({
      ...deps(sfx, senv, hostedAdo(sfx)),
      fetchGit: fetchFrom(sfx, { bareDirs: bare }),
    });
    expect(state.shouldRunReview).toBe(true);
    expect(fs.existsSync(path.join(bare[0]!, "objects/info/alternates"))).toBe(
      false,
    );
    expectPackCompletes(shallow, senv, fx.source);
    expect(fs.readFileSync(state.diffPath!, "utf8")).toContain(
      "+line2 changed",
    );
  });

  it("refuses a partial clone, which would fetch what it lacks without the token", async () => {
    const fx = createHostedRepo();
    git(fx.origin, "config", "uploadpack.allowFilter", "true");
    const partial = tempDir("ado-partial-");
    dirs.push(partial);
    git(
      partial,
      "clone",
      "-q",
      "--filter=blob:none",
      `file://${fx.origin}`,
      ".",
    );
    const pfx = { ...fx, clone: partial };
    const fake = hostedAdo(pfx);
    await expect(prepare(deps(pfx, hostedEnv(pfx), fake))).rejects.toThrow(
      "The clone is a partial clone",
    );
    expect(statuses(fake)).toEqual([]);
  });
  it("keeps the token out of git's errors", async () => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx);
    // Long enough to be redacted.
    const pat = "bot-pat-0123456789";
    const header = Buffer.from(`:${pat}`).toString("base64");
    const error = await prepare({
      ...deps(fx, hostedEnv(fx, { AZURE_DEVOPS_PAT: pat }), fake),
      // What GIT_CURL_VERBOSE prints when the fetch fails.
      fetchGit: fetchFrom(fx, {
        intercept: (args) =>
          args[0] === "fetch"
            ? {
                status: 128,
                stdout: "",
                // The Basic form also bare, where no "Authorization:" names it.
                stderr: `> Authorization: Basic ${header}\nsent ${header}\nfatal: ${pat} refused`,
              }
            : undefined,
      }),
    }).catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("Could not fetch pull request head");
    expect(message).toContain("refused");
    expect(message).not.toContain(pat);
    expect(message).not.toContain(header);
  });

  it("refuses a DROID_BOT_LOGIN that is no identity id, even when the token's identity is unverified", async () => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx);
    const env = hostedEnv(fx, { DROID_BOT_LOGIN: "droid-bot" });
    await expect(
      prepare({
        ...deps(fx, env, fake),
        // An authorizedUser that disagrees leaves the posting account unverified.
        fetch: (url, init) =>
          url.includes("/connectionData")
            ? Promise.resolve(
                json({
                  authenticatedUser: { id: BOT_ID },
                  authorizedUser: {
                    id: "11111111-2222-4333-8444-555555555555",
                  },
                }),
              )
            : fake.fetch(url, init),
      }),
    ).rejects.toThrow("DROID_BOT_LOGIN is droid-bot");
    expect(fake.requests.filter((r) => r.method !== "GET")).toEqual([]);
  });

  it("writes the diff in the bare repository, where none of the clone's diff settings apply", async () => {
    const fx = createHostedRepo((origin) => {
      write(origin, ".gitattributes", "*.ts diff=hide\n");
      git(origin, "add", ".gitattributes");
      git(origin, "commit", "-q", "-m", "attributes");
    });
    git(fx.clone, "config", "diff.noprefix", "true");
    git(fx.clone, "config", "diff.relative", "true");
    // Both sides convert to the same text.
    git(fx.clone, "config", "diff.hide.textconv", "echo same #");
    fs.mkdirSync(path.join(fx.clone, "sub"));
    const state = await prepare({
      ...deps(fx, hostedEnv(fx), hostedAdo(fx)),
      git: createGitRunner(path.join(fx.clone, "sub")),
    });
    expect(state.shouldRunReview).toBe(true);
    const diff = fs.readFileSync(state.diffPath!, "utf8");
    expect(diff).toContain("diff --git a/app.ts b/app.ts\n");
    expect(diff).toContain("+line2 changed");
  });
  it("refuses a bot token that is not DROID_BOT_LOGIN's identity, before any status", async () => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx);
    const env = hostedEnv(fx, {
      DROID_BOT_LOGIN: "11111111-2222-4333-8444-555555555555",
    });
    await expect(prepare(deps(fx, env, fake))).rejects.toThrow(
      "DROID_BOT_LOGIN is 11111111-2222-4333-8444-555555555555",
    );
    expect(fake.requests.filter((r) => r.method !== "GET")).toEqual([]);

    const same = hostedAdo(fx);
    const ok = hostedEnv(fx, { DROID_BOT_LOGIN: BOT_ID.toUpperCase() });
    expect((await prepare(deps(fx, ok, same))).shouldRunReview).toBe(true);
  });

  it("lets non-empty settings win over the file, and the file over defaults", async () => {
    const fx = createHostedRepo();
    const fromFile: Array<{ model?: string }> = [];
    const shallow = await prepare(
      deps(
        fx,
        hostedEnv(fx),
        hostedAdo(fx, {
          config: "review_depth: shallow\nautomatic_security_review: true\n",
        }),
        fromFile,
      ),
    );
    expect(shallow.securityReviewEnabled).toBe(true);
    const fromSettings: Array<{ model?: string }> = [];
    const deep = await prepare(
      deps(
        fx,
        hostedEnv(fx, {
          REVIEW_DEPTH: "deep",
          AUTOMATIC_SECURITY_REVIEW: "false",
        }),
        hostedAdo(fx, {
          config: "review_depth: shallow\nautomatic_security_review: true\n",
        }),
        fromSettings,
      ),
    );
    expect(deep.securityReviewEnabled).toBe(false);
    const defaults: Array<{ model?: string }> = [];
    await prepare(deps(fx, hostedEnv(fx), hostedAdo(fx), defaults));
    expect(fromFile[0]!.model).not.toBe(defaults[0]!.model);
    expect(fromSettings[0]).toEqual(defaults[0]!);
  });

  it.each([
    ["invalid", { config: "review_depth: [" }, "is not valid YAML"],
    [
      "unknown",
      { config: "no_such_setting: 1\n" },
      "unknown configuration setting",
    ],
    [
      "oversized",
      { config: `# ${"x".repeat(64 * 1024)}\n` },
      "file exceeds 64 KiB",
    ],
    [
      "symlinked",
      { configItem: { gitObjectType: "blob", isSymLink: true, content: "x" } },
      "not a symlink or submodule",
    ],
    [
      "submodule",
      { configItem: { gitObjectType: "commit" } },
      "not a symlink or submodule",
    ],
  ])(
    "fails the run on an %s config file, before any status",
    async (_name, options, message) => {
      const fx = createHostedRepo();
      const fake = hostedAdo(fx, options);
      await expect(prepare(deps(fx, hostedEnv(fx), fake))).rejects.toThrow(
        message,
      );
      expect(statuses(fake)).toEqual([]);
    },
  );
});

describe("writeState", () => {
  it.each(["prepare.json", "x".repeat(250)])(
    "replaces the hosted state file whole instead of rewriting it in place (%#)",
    async (name) => {
      const dir = tempDir("ado-state-");
      dirs.push(dir);
      const env = {
        AZURE_DEVOPS_HOSTED: "true",
        DROID_STATE_FILE: path.join(dir, name),
      };
      const state = { shouldRunReview: true } as AzureDevopsPrepareState;
      await writeState(state, env);
      const first = fs.statSync(env.DROID_STATE_FILE).ino;
      await writeState({ ...state, reviewStatusName: "Droid Review" }, env);
      expect(fs.statSync(env.DROID_STATE_FILE).ino).not.toBe(first);
      expect(fs.readdirSync(dir)).toEqual([name]);
    },
  );
});

describe("azure-devops-prepare in Azure Pipelines", () => {
  it("reads no config file and reviews every changed file, as before", async () => {
    const fx = createHostedRepo();
    git(fx.origin, "checkout", "-q", "refs/pull/17/merge");
    const fake = hostedAdo(fx);
    const prompts = tempDir("ado-ci-prompts-");
    dirs.push(prompts);
    const env = {
      ...SERVICES_ENV,
      SYSTEM_PULLREQUEST_SOURCECOMMITID: fx.source,
      BUILD_SOURCESDIRECTORY: fx.origin,
      DROID_PROMPT_FILE: path.join(prompts, "droid-prompt.txt"),
      DROID_TRIGGER_COMMENT_ID: "12",
      REVIEW_STATUS_NAME: "Droid Review",
    } as NodeJS.ProcessEnv;
    const state = await prepare({
      env,
      fetch: fake.fetch,
      resolveModel: async (cfg) => cfg,
      setupSettings: async () => {},
    });
    expect(state.shouldRunReview).toBe(true);
    expect(fs.readFileSync(state.diffPath!, "utf8")).toContain("dist/out.js");
    expect(configReads(fake.requests)).toEqual([]);
    expect(statuses(fake)).toEqual([]);
    expect(state.reviewStatusName).toBeUndefined();
    // The run marker is a hosted run's alone.
    const threads = posts(fake, "/threads").map((p) => JSON.stringify(p.body));
    expect(threads).not.toEqual([]);
    expect(threads.join("\n")).not.toContain("droid-run");
    expect(state.trackingRunId).toBeUndefined();
  });
});

describe("azure-devops-update-comment-link in Azure Pipelines", () => {
  it("links the pipeline run in the tracking thread even when REVIEW_JOB_URL is set", async () => {
    const fx = createHostedRepo();
    git(fx.origin, "checkout", "-q", "refs/pull/17/merge");
    const fake = hostedAdo(fx);
    const prompts = tempDir("ado-ci-prompts-");
    dirs.push(prompts);
    const env = {
      ...SERVICES_ENV,
      SYSTEM_PULLREQUEST_SOURCECOMMITID: fx.source,
      BUILD_SOURCESDIRECTORY: fx.origin,
      DROID_PROMPT_FILE: path.join(prompts, "droid-prompt.txt"),
      DROID_TRIGGER_COMMENT_ID: "12",
    } as NodeJS.ProcessEnv;
    const state = await prepare({
      env,
      fetch: fake.fetch,
      resolveModel: async (cfg) => cfg,
      setupSettings: async () => {},
    });
    expect(state.buildUrl).toBeTruthy();
    fake.requests.length = 0;
    const otherUrl = "https://app.factory.ai/sessions/not-this-run";
    await updateTracking({
      env: { ...env, REVIEW_JOB_URL: otherUrl },
      fetch: fake.fetch,
    });
    const patches = fake.requests.filter((r) => r.method === "PATCH");
    expect(patches).toHaveLength(1);
    const body = JSON.stringify(patches[0]!.body);
    expect(body).toContain(state.buildUrl!);
    expect(body).not.toContain(otherUrl);
    expect(statuses(fake)).toEqual([]);
  });
});

const VALIDATED = (fx: Fixture) =>
  JSON.stringify({
    meta: { headSha: fx.source },
    results: [
      {
        status: "approved",
        comment: { path: "app.ts", line: 2, side: "RIGHT", body: "[P1] Bad" },
      },
      {
        status: "approved",
        comment: {
          path: "dist/out.js",
          line: 1,
          side: "RIGHT",
          body: "[P1] Built",
        },
      },
    ],
  });

/**
 * Runs post as a hosted after does, with the session's `candidates`: by
 * default one for each result the validated file holds.
 */
async function postHosted(
  options: Parameters<typeof postReview>[0] & { env: NodeJS.ProcessEnv },
  candidates?: unknown[],
) {
  if (!candidates) {
    const validated = validatedFilePath(options.env);
    const raw =
      validated && fs.existsSync(validated)
        ? fs.readFileSync(validated, "utf8")
        : null;
    const results = raw
      ? (JSON.parse(raw) as { results?: unknown[] }).results
      : [];
    candidates = (Array.isArray(results) ? results : []).map(() => ({}));
  }
  const file = candidatesFilePath(options.env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ comments: candidates }));
  return postReview(options);
}

describe("azure-devops-post-review in hosted mode", () => {
  it("leaves no partial posting result and allows failure finalization", async () => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx);
    const dir = tempDir("ado-results-");
    dirs.push(dir);
    const env = hostedEnv(fx, {
      DROID_SUCCESS: "false",
      REVIEW_POST_RESULTS_PATH: path.join(dir, "results.json"),
    });
    const state = await prepare(deps(fx, env, fake));
    fs.writeFileSync(state.validatedPath!, JSON.stringify({ results: [] }));
    const write = spyOn(fsPromises, "writeFile").mockImplementationOnce(
      async (file) => {
        if (typeof file !== "string" || path.dirname(file) !== dir)
          throw new Error("unexpected write");
        fs.writeFileSync(file, "{");
        throw new Error("interrupted result write");
      },
    );
    try {
      await expect(postHosted({ env, fetch: fake.fetch })).rejects.toThrow(
        "interrupted result write",
      );
    } finally {
      write.mockRestore();
    }
    expect(fs.readdirSync(dir)).toEqual([]);
    fake.requests.length = 0;
    await updateTracking({ env, fetch: fake.fetch });
    expect(fake.requests.filter((r) => r.method === "PATCH")).toHaveLength(1);
    expect(statuses(fake).map((s) => s.state)).toEqual(["failed"]);
  });

  it.each([
    "pending",
    "succeeded",
    "failed",
    "inline",
    "general",
    "read failure",
    "unchanged",
  ])("checks the head again for a throttled write: %s", async (phase) => {
    const fx = createHostedRepo();
    const iteration = { sourceRefCommit: { commitId: fx.source } };
    const fake = hostedAdo(fx, { iteration });
    const env = hostedEnv(fx, {
      DROID_SUCCESS: phase === "failed" ? "false" : "true",
    });
    let attempts = 0;
    let rechecked = false;
    const thread = !["pending", "succeeded", "failed"].includes(phase);
    const fetch = (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      if (attempts && path.endsWith("/iterations")) {
        rechecked = true;
        if (phase === "read failure")
          return Promise.resolve(json({ message: "read failed" }, 400));
      }
      if (
        init.method === "POST" &&
        path.endsWith(thread ? "/threads" : "/statuses")
      ) {
        if (phase === "general" && JSON.parse(String(init.body)).threadContext)
          return Promise.resolve(json({ message: "anchor refused" }, 400));
        if (++attempts === 1) {
          if (phase !== "unchanged")
            iteration.sourceRefCommit.commitId = fx.target;
          return Promise.resolve(
            new Response("", { status: 429, headers: { "Retry-After": "0" } }),
          );
        }
      }
      return fake.fetch(url, init);
    };
    const state = await prepare({
      ...deps(fx, env, fake),
      ...(phase === "pending" && { fetch }),
    });
    if (phase === "pending") {
      expect(state.shouldRunReview).toBe(false);
      expect(state.reviewStatusName).toBeNull();
    } else if (thread) {
      fs.writeFileSync(state.validatedPath!, VALIDATED(fx));
      const post = postHosted({ env, fetch });
      if (phase === "read failure")
        await expect(post).rejects.toThrow("read failed");
      else if (phase === "unchanged") expect((await post)?.posted).toBe(1);
      else expect(await post).toBeNull();
      expect(fs.existsSync(postResultsFilePath(env))).toBe(
        phase === "unchanged",
      );
    } else {
      if (phase === "succeeded") await postEmptyReview(env, fake);
      await updateTracking({ env, fetch });
    }
    expect(attempts).toBe(phase === "unchanged" ? 2 : 1);
    expect(rechecked).toBe(true);
    expect(statuses(fake).map((s) => s.state)).toEqual(
      phase === "pending" ? [] : ["pending"],
    );
  });

  it.each(["next finding", "fallback", "unreadable", "new marker"])(
    "rechecks between distinct thread writes: %s",
    async (scenario) => {
      const fx = createHostedRepo();
      const fake = hostedAdo(fx);
      const env = hostedEnv(fx);
      const state = await prepare(deps(fx, env, fake));
      const { results } = JSON.parse(VALIDATED(fx));
      fs.writeFileSync(
        state.validatedPath!,
        JSON.stringify({ results: [results[0], results[0]] }),
      );
      fake.requests.length = 0;
      let attempts = 0;
      const fetch = (url: string, init: RequestInit) => {
        const endpoint = new URL(url).pathname;
        if (init.method === "POST" && endpoint.endsWith("/threads")) {
          attempts++;
          if (scenario === "fallback")
            return Promise.resolve(json({ message: "anchor failed" }, 400));
        }
        if (attempts && endpoint.endsWith("/iterations")) {
          return Promise.resolve(
            scenario === "unreadable"
              ? json({ message: "read failed" }, 400)
              : json({
                  value: [{ id: 3, sourceRefCommit: { commitId: fx.target } }],
                }),
          );
        }
        return fake.fetch(url, init);
      };
      const post = postHosted({ env, fetch });
      if (scenario === "unreadable") {
        await expect(post).rejects.toThrow("read failed");
      } else {
        await post;
        if (scenario === "new marker") {
          fake.threads.get(51)!.comments[0]!.content +=
            "\n<!-- droid-run: 00000000-0000-4000-8000-000000000000 -->";
        }
        const body = await updateTracking({ env, fetch: fake.fetch });
        expect(body).toBeNull();
        expect(fake.requests.some((r) => r.method === "PATCH")).toBe(false);
      }
      expect(attempts).toBe(1);
      expect(statuses(fake)).toEqual([]);
      expect(fs.existsSync(postResultsFilePath(env))).toBe(false);
    },
  );

  it.each(["moved", "unreadable", "unchanged"])(
    "checks the head just before posting threads: %s",
    async (scenario) => {
      const fx = createHostedRepo();
      const iteration = { sourceRefCommit: { commitId: fx.source } };
      const fake = hostedAdo(fx, { iteration });
      const env = hostedEnv(fx);
      const state = await prepare(deps(fx, env, fake));
      fs.writeFileSync(state.validatedPath!, VALIDATED(fx));
      fake.requests.length = 0;
      let readAfterChanges = false;
      const fetch = (url: string, init: RequestInit) => {
        const endpoint = new URL(url).pathname;
        if (endpoint.endsWith("/changes") && scenario === "moved") {
          iteration.sourceRefCommit.commitId = fx.target;
        }
        if (endpoint.endsWith("/iterations")) {
          readAfterChanges = fake.requests.some((r) =>
            r.url.includes("/changes?"),
          );
          if (scenario === "unreadable") {
            return Promise.resolve(
              json({ message: "iteration read failed" }, 400),
            );
          }
        }
        return fake.fetch(url, init);
      };
      const post = postHosted({ env, fetch });
      if (scenario === "unreadable") {
        await expect(post).rejects.toThrow("iteration read failed");
      } else {
        await post;
        // A later push back to the admitted SHA cannot turn a skipped post
        // into a successful review.
        if (scenario === "moved")
          iteration.sourceRefCommit.commitId = fx.source;
        await updateTracking({ env, fetch: fake.fetch });
      }
      if (scenario === "unchanged") {
        expect(posts(fake, "/threads")).toHaveLength(1);
        expect(statuses(fake).map((s) => s.state)).toEqual(["succeeded"]);
      } else {
        expect(posts(fake, "/threads")).toEqual([]);
        const edits = fake.requests.filter((r) => r.method === "PATCH");
        expect(edits).toEqual([]);
        expect(fs.existsSync(postResultsFilePath(env))).toBe(false);
        expect(statuses(fake)).toEqual([]);
      }
      expect(readAfterChanges).toBe(true);
    },
  );

  it.each([
    [[{ path: "app.ts" }], [], "the validator answered 0 of 1 candidates"],
    [[{ path: "app.ts" }], [{}], "the validator answered 0 of 1 candidates"],
    [
      [{ path: "app.ts" }],
      [{ status: "unknown" }],
      "the validator answered 0 of 1 candidates",
    ],
    [
      [{ path: "app.ts" }],
      [{ status: "fixed", id: "1", evidence: "fixed" }],
      "the validator answered 0 of 1 candidates",
    ],
    [[{ path: "app.ts" }], [null], "the validator answered 0 of 1 candidates"],
    [
      [{ path: "app.ts" }],
      [{ status: "fixed" }],
      "the validator answered 0 of 1 candidates",
    ],
    [
      [{ path: "app.ts" }, { path: "b.ts" }],
      [{ status: "rejected" }],
      "the validator answered 1 of 2 candidates",
    ],
  ])(
    "fails when the validator left candidates unanswered (%#)",
    async (candidates, results, message) => {
      const fx = createHostedRepo();
      const fake = hostedAdo(fx);
      const env = hostedEnv(fx);
      const state = await prepare(deps(fx, env, fake));
      fs.writeFileSync(state.validatedPath!, JSON.stringify({ results }));
      fake.requests.length = 0;
      await expect(
        postHosted({ env, fetch: fake.fetch }, candidates),
      ).rejects.toThrow(message);
      expect(posts(fake, "/threads")).toEqual([]);
      expect(fs.existsSync(postResultsFilePath(env))).toBe(false);
    },
  );

  it.each([
    [
      [],
      [
        {
          status: "approved",
          comment: {
            path: "app.ts",
            line: 2,
            body: "bad",
            severity: { toString: null },
          },
        },
      ],
      "1 results for 0 candidates",
    ],
    [
      [],
      [
        {
          status: "approved",
          comment: { path: "app.ts", line: 2, side: "RIGHT", body: "[P1] Bad" },
        },
      ],
      "1 results for 0 candidates",
    ],
    [
      [{ path: "app.ts" }],
      [
        { status: "rejected" },
        {
          status: "approved",
          comment: { path: "app.ts", line: 2, side: "RIGHT", body: "[P1] Bad" },
        },
      ],
      "2 results for 1 candidates",
    ],
  ])(
    "posts nothing when the validator returned results no candidate asked for (%#)",
    async (candidates, results, message) => {
      const fx = createHostedRepo();
      const fake = hostedAdo(fx);
      const env = hostedEnv(fx);
      const state = await prepare(deps(fx, env, fake));
      fs.writeFileSync(
        state.validatedPath!,
        JSON.stringify({ meta: { headSha: fx.source }, results }),
      );
      fake.requests.length = 0;
      await expect(
        postHosted({ env, fetch: fake.fetch }, candidates),
      ).rejects.toThrow(message);
      expect(posts(fake, "/threads")).toEqual([]);
    },
  );

  it("posts a review that had no candidates", async () => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx);
    const env = hostedEnv(fx);
    const state = await prepare(deps(fx, env, fake));
    fs.writeFileSync(state.validatedPath!, JSON.stringify({ results: [] }));
    expect(await postHosted({ env, fetch: fake.fetch })).toMatchObject({
      posted: 0,
      approved: 0,
    });
  });
  it("never succeeds after an empty review sees the head move away and back", async () => {
    const fx = createHostedRepo();
    const iteration = { sourceRefCommit: { commitId: fx.source } };
    const fake = hostedAdo(fx, { iteration });
    const env = hostedEnv(fx);
    const state = await prepare(deps(fx, env, fake));
    fs.writeFileSync(state.validatedPath!, JSON.stringify({ results: [] }));
    fake.requests.length = 0;
    iteration.sourceRefCommit.commitId = fx.target;
    expect(await postHosted({ env, fetch: fake.fetch })).toBeNull();
    iteration.sourceRefCommit.commitId = fx.source;
    expect(await updateTracking({ env, fetch: fake.fetch })).toBeNull();
    expect(fake.requests.some((r) => r.method === "PATCH")).toBe(false);
    expect(fs.existsSync(postResultsFilePath(env))).toBe(false);
    expect(statuses(fake)).toEqual([]);
    expect(posts(fake, "/threads")).toEqual([]);
  });

  it.each([
    ["a\\..\\dist/out.js", "dist/**", true],
    ["dist\\worker.ts", "dist/**", false],
    ["a\\..\\dist/out.js", "a/**", false],
  ] as const)(
    "applies the shared ignore rule to %s with %s in both phases",
    async (file, pattern, reviewed) => {
      const fx = createHostedRepo((origin) => {
        git(origin, "rm", "-q", "dist/out.js");
        write(origin, file, "change\n");
        git(origin, "add", "-A");
        git(origin, "commit", "-q", "-m", "literal path");
      });
      const fake = hostedAdo(fx, {
        config: `review_ignore_paths:\n  - ${pattern}\n`,
      });
      const env = hostedEnv(fx);
      const state = await prepare(deps(fx, env, fake));
      const diff = fs.readFileSync(state.diffPath!, "utf8");
      expect(diff).toContain("app.ts");
      expect(diff.includes(file.replaceAll("\\", "\\\\"))).toBe(reviewed);
      fs.writeFileSync(
        state.validatedPath!,
        JSON.stringify({
          results: [
            {
              status: "approved",
              comment: {
                path: file,
                line: 1,
                side: "RIGHT",
                body: "[P2] Finding",
              },
            },
          ],
        }),
      );
      fake.requests.length = 0;
      expect(await postHosted({ env, fetch: fake.fetch })).toMatchObject({
        posted: reviewed ? 1 : 0,
        skipped: reviewed ? 0 : 1,
      });
      if (!reviewed) {
        expect(posts(fake, "/threads")).toEqual([]);
        return;
      }
      expect(posts(fake, "/threads")[0]!.body).toMatchObject({
        threadContext: { filePath: `/${file}` },
      });
    },
  );
  it("drops findings on ignored paths and reads the copies the env names", async () => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx);
    const env = hostedEnv(fx);
    const state = await prepare(deps(fx, env, fake));
    // What the session wrote, which after must not read directly.
    fs.writeFileSync(state.validatedPath!, "not json");
    const copy = path.join(tempDir("ado-after-"), "review_validated.json");
    dirs.push(path.dirname(copy));
    fs.writeFileSync(copy, VALIDATED(fx));
    const protectedCandidates = path.join(
      path.dirname(copy),
      "review_candidates.json",
    );
    fs.writeFileSync(
      protectedCandidates,
      JSON.stringify({ comments: [{}, {}] }),
    );
    fs.writeFileSync(state.candidatesPath!, JSON.stringify({ comments: [{}] }));
    const protectedDiff = path.join(path.dirname(copy), "pr.diff");
    fs.copyFileSync(state.diffPath!, protectedDiff);
    fs.writeFileSync(
      state.diffPath!,
      fs.readFileSync(protectedDiff, "utf8").replaceAll("app.ts", "other.ts"),
    );

    fake.requests.length = 0;
    const results = await postReview({
      env: {
        ...env,
        REVIEW_VALIDATED_PATH: copy,
        REVIEW_CANDIDATES_PATH: protectedCandidates,
        REVIEW_DIFF_PATH: protectedDiff,
      },
      fetch: fake.fetch,
    });
    expect(results).toMatchObject({ posted: 1, approved: 2, skipped: 1 });
    expect(posts(fake, "/threads").map((r) => r.body)).toMatchObject([
      { threadContext: { filePath: "/app.ts", rightFileStart: { line: 2 } } },
    ]);
  });

  it.each([
    "/dist/out.js",
    "\\dist\\out.js",
    "src/../dist/out.js",
    "/src/./../dist/out.js",
  ])(
    "does not strip leading separators or collapse parent components before matching %s",
    async (spelling) => {
      const fx = createHostedRepo();
      // Unlike the defaults, a pattern without **/ never matches a leading /.
      const fake = hostedAdo(fx, {
        config: "review_ignore_paths:\n  - dist/**\n",
      });
      const env = hostedEnv(fx);
      const state = await prepare(deps(fx, env, fake));
      fs.writeFileSync(
        state.validatedPath!,
        VALIDATED(fx).replace('"dist/out.js"', JSON.stringify(spelling)),
      );
      fake.requests.length = 0;
      const results = await postHosted({ env, fetch: fake.fetch });
      expect(results).toMatchObject({
        posted: 1,
        approved: 2,
        skipped: 0,
        fallbackPosted: 1,
      });
      expect(posts(fake, "/threads")).toHaveLength(2);
    },
  );

  it.each([true, false])(
    "reviews both sides of a rename out of an ignored path (old_path supplied: %s)",
    async (explicit) => {
      const fx = createHostedRepo((origin) => {
        git(origin, "mv", "app.ts", "worker.ts");
        write(origin, "worker.ts", "line1\nnew\nline3\n");
        git(origin, "add", "-A");
        git(origin, "commit", "-q", "-m", "rename");
      });
      const fake = hostedAdo(fx, { config: "review_ignore_paths: [app.ts]\n" });
      const env = hostedEnv(fx);
      const state = await prepare(deps(fx, env, fake));
      expect(fs.readFileSync(state.diffPath!, "utf8")).toContain(
        "rename from app.ts",
      );
      const results = ["LEFT", "RIGHT"].map((side) => ({
        status: "approved",
        comment: {
          path: "worker.ts",
          ...(explicit && { old_path: "app.ts" }),
          side,
          line: 2,
          body: `[P1] ${side}`,
        },
      }));
      fs.writeFileSync(state.validatedPath!, JSON.stringify({ results }));
      fake.requests.length = 0;
      expect(await postHosted({ env, fetch: fake.fetch })).toMatchObject({
        posted: 2,
        skipped: 0,
      });
      expect(posts(fake, "/threads").map((r) => r.body)).toMatchObject([
        {
          threadContext: {
            filePath: explicit ? "/app.ts" : "/worker.ts",
            leftFileStart: { line: 2 },
          },
        },
        {
          threadContext: {
            filePath: "/worker.ts",
            rightFileStart: { line: 2 },
          },
        },
      ]);
    },
  );

  it.each([
    ["names another head", (fx: Fixture) => ({ meta: { headSha: fx.common } })],
    [
      "names two heads",
      (fx: Fixture) => ({ meta: { headSha: fx.source }, commit_id: fx.common }),
    ],
  ])("posts nothing when the validated review %s", async (_, provenance) => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx);
    const env = hostedEnv(fx);
    const state = await prepare(deps(fx, env, fake));
    const { meta, commit_id } = provenance(fx) as {
      meta: object;
      commit_id?: string;
    };
    fs.writeFileSync(
      state.validatedPath!,
      JSON.stringify({
        meta,
        results: [
          {
            status: "approved",
            comment: {
              path: "app.ts",
              line: 2,
              side: "RIGHT",
              body: "[P1] Bad",
              ...(commit_id ? { commit_id } : {}),
            },
          },
        ],
      }),
    );
    fake.requests.length = 0;
    await expect(postHosted({ env, fetch: fake.fetch })).rejects.toThrow(
      "names a commit other than the prepared head",
    );
    expect(posts(fake, "/threads")).toEqual([]);
  });

  // Root bypasses directory permissions, so also exercise a blocked rename.
  const stops = ["blocked rename", "saved skip"];
  if (process.getuid?.() !== 0) stops.push("moved", "unreadable");
  it.each(process.platform === "linux" ? stops : [])(
    "does not replay a stopped post after state writes recover: %s",
    async (scenario) => {
      const fx = createHostedRepo();
      const root = tempDir("ado-skip-");
      dirs.push(root);
      const dir = path.join(root, "azure-devops-review");
      const env = hostedEnv(fx, {
        RUNNER_TEMP: root,
        HOME: root,
        PATH: `${root}:/usr/bin:/bin`,
        DROID_STATE_FILE: path.join(dir, "prepare.json"),
        DROID_PROMPT_FILE: path.join(root, "droid-prompts/droid-prompt.txt"),
        VALIDATE_RESULT: "succeeded",
        REAL_BUN: process.execPath,
      });
      const fake = hostedAdo(fx);
      const state = await prepare(deps(fx, env, fake));
      fs.writeFileSync(path.join(dir, "state"), "");
      fs.writeFileSync(state.validatedPath!, JSON.stringify({ results: [] }));
      fs.writeFileSync(state.candidatesPath!, JSON.stringify({ comments: [] }));
      const log = path.join(root, "events");
      fs.writeFileSync(
        path.join(root, "bun"),
        `#!/bin/bash
"$REAL_BUN" --preload "$RUNNER_TEMP/provider.js" "\${!#}"
status=$?
echo "\${!#} $status" >> "$RUNNER_TEMP/events"
exit "$status"
`,
        { mode: 0o755 },
      );
      fs.writeFileSync(
        path.join(root, "provider.js"),
        `
        import fs from "node:fs";
        const state = process.env.DROID_STATE_FILE;
        const log = ${JSON.stringify(log)};
        const scenario = "${scenario}";
        globalThis.fetch = async (url, init) => {
          const moved = !fs.existsSync(log);
          fs.appendFileSync(log, init.method + " " + (moved ? "B" : "A") + "\\n");
          if (moved && scenario === "blocked rename") {
            fs.renameSync(state, state + ".saved");
            fs.mkdirSync(state);
            process.on("exit", () => {
              fs.rmdirSync(state);
              fs.renameSync(state + ".saved", state);
              fs.appendFileSync(log, "back to A\\n");
            });
          } else if (moved && scenario !== "saved skip") {
            fs.chmodSync(${JSON.stringify(dir)}, 0o555);
            if (scenario === "unreadable") return Response.json({}, { status: 400 });
          }
          if (url.includes("connectionData")) return Response.json({ authenticatedUser: { id: "${BOT_ID}" } });
          if (url.includes("/threads/")) return Response.json(${JSON.stringify(fake.threads.get(state.trackingThreadId!))});
          if (url.includes("/statuses")) return Response.json({ id: 1 });
          return Response.json({
            pullRequestId: 17, supportsIterations: false,
            lastMergeSourceCommit: { commitId: moved ? "${fx.target}" : "${fx.source}" }
          });
        };
      `,
      );
      const after = () =>
        spawnSync(
          "/bin/bash",
          [
            path.resolve(import.meta.dir, "../../azure-devops/run-review.sh"),
            "after",
          ],
          { cwd: fx.clone, env, encoding: "utf8" },
        );
      const run = after();
      if (scenario === "saved skip") {
        expect(run.status).toBe(0);
        expect(after().status).toBe(0);
        expect(fs.readFileSync(log, "utf8").split("\n")).toEqual([
          "GET B",
          expect.stringMatching(/azure-devops-post-review\.ts 78$/),
          "",
        ]);
        return;
      }
      if (scenario !== "blocked rename") {
        expect(fs.statSync(dir).mode & 0o777).toBe(0o555);
        fs.chmodSync(dir, 0o755);
      }
      const first = fs.readFileSync(log, "utf8");
      expect(run.status).toBe(1);
      expect(await readState(env)).toEqual(state);
      const retry = after();
      expect(fs.readFileSync(log, "utf8")).toBe(first);
      expect(retry.status).toBe(1);
      expect(fs.existsSync(path.join(dir, "review_post_results.json"))).toBe(
        false,
      );
      expect(first.split("\n")).toEqual([
        "GET B",
        ...(scenario === "blocked rename" ? ["back to A"] : []),
        expect.stringMatching(
          scenario === "unreadable"
            ? /azure-devops-post-review\.ts 66$/
            : /azure-devops-post-review\.ts 65$/,
        ),
        "",
      ]);
    },
  );
  it.each([
    "invalid decision",
    "invalid severity",
    "invalid body",
    "missing validated",
    "missing candidates",
    "unreadable candidates",
  ])(
    "signals %s to the after script without contacting Azure",
    async (scenario) => {
      const fx = createHostedRepo();
      const env = hostedEnv(fx);
      const state = await prepare(deps(fx, env, hostedAdo(fx)));
      fs.writeFileSync(
        candidatesFilePath(env),
        JSON.stringify({ comments: [{ path: "app.ts" }] }),
      );
      const decision =
        scenario === "invalid severity" || scenario === "invalid body"
          ? {
              status: "approved",
              comment: {
                path: "app.ts",
                line: 2,
                body: scenario === "invalid body" ? [] : "bad",
                severity:
                  scenario === "invalid severity" ? { toString: null } : "P1",
              },
            }
          : scenario === "invalid decision"
            ? {}
            : { status: "rejected" };
      fs.writeFileSync(
        state.validatedPath!,
        JSON.stringify({ results: [decision] }),
      );
      if (scenario === "missing validated") fs.unlinkSync(state.validatedPath!);
      if (scenario === "missing candidates")
        fs.unlinkSync(candidatesFilePath(env));
      if (scenario === "unreadable candidates")
        fs.writeFileSync(candidatesFilePath(env), "{");
      const preload = path.join(
        path.dirname(state.validatedPath!),
        "no-network.js",
      );
      fs.writeFileSync(preload, "globalThis.fetch = () => process.exit(42);");
      const run = spawnSync(
        process.execPath,
        [
          "--preload",
          preload,
          path.resolve(
            import.meta.dir,
            "../../src/entrypoints/azure-devops-post-review.ts",
          ),
        ],
        { env, encoding: "utf8" },
      );
      expect(run.status).toBe(65);
      expect(run.stderr).toContain("invalid hosted validator output");
      expect(fs.existsSync(postResultsFilePath(env))).toBe(false);
    },
  );

  it.each([
    "outside diff",
    "malformed metadata",
    "malformed comment",
    "stale rejection",
    "malformed rejection",
    "omitted rejection head",
    "mixed",
  ])(
    "checks the whole hosted output before any write: %s",
    async (scenario) => {
      const fx = createHostedRepo();
      const fake = hostedAdo(fx);
      const env = hostedEnv(fx);
      const state = await prepare(deps(fx, env, fake));
      const comment = { path: "app.ts", line: 2, body: "[P1] Bad" };
      const rejectionHeads = new Map([
        ["mixed", fx.source],
        ["omitted rejection head", undefined],
        ["stale rejection", fx.common],
        ["malformed rejection", "bad"],
      ]);
      const second = rejectionHeads.has(scenario)
        ? {
            status: "rejected",
            candidate: { commit_id: rejectionHeads.get(scenario) },
          }
        : {
            status: "approved",
            comment:
              scenario === "outside diff"
                ? { path: "app.ts", title: "Outside", body: "Bad" }
                : {
                    ...comment,
                    ...(scenario === "malformed comment" && {
                      commit_id: null,
                    }),
                  },
          };
      fs.writeFileSync(
        state.validatedPath!,
        JSON.stringify({
          meta: {
            headSha: scenario === "malformed metadata" ? "bad" : fx.source,
          },
          results: [{ status: "approved", comment }, second],
        }),
      );
      fake.requests.length = 0;
      const post = postHosted({ env, fetch: fake.fetch });
      if (scenario === "mixed" || scenario === "omitted rejection head") {
        expect(await post).toMatchObject({
          approved: 1,
          rejected: 1,
          posted: 1,
        });
        expect(posts(fake, "/threads")).toHaveLength(1);
      } else {
        await expect(post).rejects.toThrow("Invalid validated review file");
        expect(fake.requests).toEqual([]);
        expect(fs.existsSync(postResultsFilePath(env))).toBe(false);
      }
    },
  );

  it("fails when some approved findings could not be posted, which Azure Pipelines only warns about", async () => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx);
    const env = hostedEnv(fx);
    const state = await prepare(deps(fx, env, fake));
    const validated = JSON.stringify({
      meta: { headSha: fx.source },
      results: ["[P1] Posted", "[P2] Refused"].map((body) => ({
        status: "approved",
        comment: { path: "app.ts", line: 2, side: "RIGHT", body },
      })),
    });
    fs.writeFileSync(state.validatedPath!, validated);
    const refusing = (url: string, init: RequestInit) =>
      init?.method === "POST" &&
      url.includes("/threads") &&
      String(init.body).includes("Refused")
        ? Promise.resolve(json({ message: "refused" }, 400))
        : fake.fetch(url, init);

    await expect(postHosted({ env, fetch: refusing })).rejects.toThrow(
      "1 of 2 approved findings could not be posted",
    );

    const { AZURE_DEVOPS_HOSTED: _, ...ciEnv } = env;
    Object.assign(ciEnv, {
      SYSTEM_PULLREQUEST_PULLREQUESTID: "17",
      BUILD_REPOSITORY_ID: REPOSITORY_ID,
    });
    const results = await postHosted({ env: ciEnv, fetch: refusing });
    expect(results).toMatchObject({ posted: 1, failed: 1 });
  });

  it("fails when an approved finding has no usable line, which Azure Pipelines only counts", async () => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx);
    const env = hostedEnv(fx);
    const state = await prepare(deps(fx, env, fake));
    fs.writeFileSync(
      state.validatedPath!,
      JSON.stringify({
        meta: { headSha: fx.source },
        results: [2, "2"].map((line) => ({
          status: "approved",
          comment: { path: "app.ts", line, side: "RIGHT", body: "[P1] Bad" },
        })),
      }),
    );
    fake.requests.length = 0;
    await expect(postHosted({ env, fetch: fake.fetch })).rejects.toThrow(
      "1 approved finding(s) had no usable path, body or line",
    );
    expect(posts(fake, "/threads")).toEqual([]);

    const { AZURE_DEVOPS_HOSTED: _, ...ciEnv } = env;
    Object.assign(ciEnv, {
      SYSTEM_PULLREQUEST_PULLREQUESTID: "17",
      BUILD_REPOSITORY_ID: REPOSITORY_ID,
    });
    const results = await postHosted({ env: ciEnv, fetch: fake.fetch });
    expect(results).toMatchObject({ approved: 2, skipped: 1, failed: 0 });
  });

  it("posts findings on every path in Azure Pipelines", async () => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx);
    const env = hostedEnv(fx);
    const state = await prepare(deps(fx, env, fake));
    const { AZURE_DEVOPS_HOSTED: _, ...ciEnv } = env;
    Object.assign(ciEnv, {
      SYSTEM_PULLREQUEST_PULLREQUESTID: "17",
      BUILD_REPOSITORY_ID: REPOSITORY_ID,
    });
    fs.writeFileSync(state.validatedPath!, VALIDATED(fx));
    // A CI state file never carries the resolved config.
    expect(state.reviewConfig).not.toBeNull();
    fake.requests.length = 0;
    const results = await postHosted({ env: ciEnv, fetch: fake.fetch });
    expect(results).toMatchObject({ approved: 2, skipped: 0, failed: 0 });
    expect(results!.posted + results!.fallbackPosted).toBe(2);
  });
});

describe("azure-devops-prepare-validator in hosted mode", () => {
  it("reads and names the bounded candidate copy in the validator prompt", async () => {
    const fx = createHostedRepo();
    const env = hostedEnv(fx);
    const state = await prepare(deps(fx, env, hostedAdo(fx)));
    fs.writeFileSync(state.candidatesPath!, "not json");
    const copy = path.join(
      path.dirname(state.candidatesPath!),
      "snapshot.json",
    );
    fs.writeFileSync(copy, JSON.stringify({ comments: [] }));
    await prepareValidator({ ...env, REVIEW_CANDIDATES_PATH: copy });
    expect(fs.readFileSync(state.promptPath!, "utf8")).toContain(copy);
  });

  it("fails instead of writing the state file when the session left no candidates", async () => {
    const fx = createHostedRepo();
    const env = hostedEnv(fx);
    const state = await prepare(deps(fx, env, hostedAdo(fx)));
    const before = fs.readFileSync(
      path.join(path.dirname(env.DROID_PROMPT_FILE!), ".droid-state.json"),
      "utf8",
    );
    await expect(prepareValidator(env)).rejects.toThrow(
      `did not write valid candidates to ${state.candidatesPath}`,
    );
    expect(
      fs.readFileSync(
        path.join(path.dirname(env.DROID_PROMPT_FILE!), ".droid-state.json"),
        "utf8",
      ),
    ).toBe(before);
  });
});

async function postEmptyReview(
  env: NodeJS.ProcessEnv,
  { fetch }: Pick<ReturnType<typeof deps>, "fetch">,
) {
  fs.writeFileSync(validatedFilePath(env)!, JSON.stringify({ results: [] }));
  await postHosted({ env, fetch });
}

describe("azure-devops-update-comment-link in hosted mode", () => {
  async function prepareAndPost(options: ReturnType<typeof deps>) {
    const state = await prepare(options);
    await postEmptyReview(options.env, options);
    return state;
  }

  it.each(["post", "final tracking", "terminal status"])(
    "makes zero writes after detecting movement at %s, even if the head returns",
    async (phase) => {
      const fx = createHostedRepo();
      const iteration = { sourceRefCommit: { commitId: fx.source } };
      const fake = hostedAdo(fx, { iteration });
      const env = hostedEnv(fx);
      const state = await prepare(deps(fx, env, fake));
      if (phase === "post")
        fs.writeFileSync(state.validatedPath!, VALIDATED(fx));
      else await postEmptyReview(env, fake);
      fake.requests.length = 0;
      if (phase === "terminal status") fake.threads.clear();
      iteration.sourceRefCommit.commitId = fx.target;
      if (phase === "post")
        expect(await postHosted({ env, fetch: fake.fetch })).toBeNull();
      await updateTracking({ env, fetch: fake.fetch });
      expect(fake.requests.filter((r) => r.method !== "GET")).toEqual([]);
      iteration.sourceRefCommit.commitId = fx.source;
      await updateTracking({ env, fetch: fake.fetch });
      expect(fake.requests.filter((r) => r.method !== "GET")).toEqual([]);
      expect(await readState(env)).toMatchObject({
        shouldRunReview: false,
        reviewStatusName: null,
        trackingRunId: null,
        trackingThreadId: null,
        trackingCommentId: null,
      });
    },
  );

  it.each([
    "before success",
    "before failure",
    "retry success",
    "retry failure",
    "new marker",
    "unreadable",
  ])("guards the final tracking PATCH: %s", async (scenario) => {
    const fx = createHostedRepo();
    const iteration = { sourceRefCommit: { commitId: fx.source } };
    const fake = hostedAdo(fx, { iteration });
    const env = hostedEnv(fx, {
      DROID_SUCCESS: scenario.endsWith("failure") ? "false" : "true",
    });
    await prepare(deps(fx, env, fake));
    if (env.DROID_SUCCESS === "true") await postEmptyReview(env, fake);
    fake.requests.length = 0;
    const before = scenario.startsWith("before");
    if (before) iteration.sourceRefCommit.commitId = fx.target;
    let attempts = 0;
    const fetch = (url: string, init: RequestInit) => {
      if (scenario === "unreadable" && attempts && url.includes("/iterations?"))
        return Promise.resolve(json({ message: "read failed" }, 400));
      if (init.method === "PATCH" && ++attempts === 1 && !before) {
        if (scenario === "new marker")
          fake.threads.get(51)!.comments[0]!.content += "\nnew owner";
        else iteration.sourceRefCommit.commitId = fx.target;
        return Promise.resolve(
          new Response("", { status: 429, headers: { "Retry-After": "0" } }),
        );
      }
      return fake.fetch(url, init);
    };
    const run = updateTracking({ env, fetch });
    if (scenario === "unreadable")
      await expect(run).rejects.toThrow("read failed");
    else expect(await run).toBeNull();
    expect(attempts).toBe(before ? 0 : 1);
    expect(patches(fake)).toEqual([]);
    expect(statuses(fake).map((s) => s.state)).toEqual(
      scenario === "new marker" ? ["succeeded"] : [],
    );
  });

  it.each([
    "empty response",
    "repeated continuation",
    "missing value",
    "missing merge SHA",
    "missing latest SHA",
    "invalid SHA",
  ])("fails on an unreadable live head: %s", async (scenario) => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx);
    const env = hostedEnv(fx);
    await prepareAndPost(deps(fx, env, fake));
    fake.requests.length = 0;
    const fetch = (url: string, init: RequestInit) => {
      const endpoint = new URL(url).pathname;
      if (scenario === "missing merge SHA" && endpoint.endsWith(PR_PATH))
        return Promise.resolve(
          json(
            pullRequest(fx, {
              supportsIterations: false,
              lastMergeSourceCommit: null,
            }),
          ),
        );
      if (endpoint.endsWith("/iterations")) {
        if (scenario === "repeated continuation")
          return Promise.resolve(
            Response.json(
              { value: [{ id: 2, sourceRefCommit: { commitId: fx.source } }] },
              { headers: { "x-ms-continuationtoken": "repeat" } },
            ),
          );
        if (scenario === "empty response")
          return Promise.resolve(new Response(""));
        if (scenario === "missing value") return Promise.resolve(json({}));
        return Promise.resolve(
          json({
            value: [
              { id: 2, sourceRefCommit: { commitId: fx.source } },
              {
                id: 3,
                sourceRefCommit: {
                  commitId: scenario === "invalid SHA" ? "short" : undefined,
                },
              },
            ],
          }),
        );
      }
      return fake.fetch(url, init);
    };
    await expect(updateTracking({ env, fetch })).rejects.toThrow();
    expect(patches(fake)).toEqual([]);
    expect(statuses(fake)).toEqual([]);
  });
  it("leaves the newer run's marker untouched on a shared tracking thread", async () => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx);
    const first = hostedEnv(fx);
    const a = await prepareAndPost(deps(fx, first, fake));
    const b = await prepare(
      deps(fx, hostedEnv(fx, { AZURE_DEVOPS_RUN_ID: "run-2" }), fake),
    );
    expect(b.trackingThreadId).toBe(a.trackingThreadId);
    expect(b.trackingCommentId).toBe(a.trackingCommentId);
    expect(b.trackingRunId).not.toBe(a.trackingRunId);
    const comment = fake.threads.get(a.trackingThreadId!)!.comments[0]!;
    expect(comment.content).toContain(b.trackingRunId!);
    fake.requests.length = 0;
    await updateTracking({ env: first, fetch: fake.fetch });
    expect(patches(fake)).toHaveLength(0);
    expect(comment.content).toContain(b.trackingRunId!);
  });

  it("can replace a newer comment run's status on the same head, but not after a push", async () => {
    const fx = createHostedRepo();
    const iteration = { sourceRefCommit: { commitId: fx.source } };
    const fake = hostedAdo(fx, { iteration });
    const first = hostedEnv(fx, {
      DROID_TRIGGER_COMMENT_ID: "91",
      DROID_SUCCESS: "false",
    });
    const second = hostedEnv(fx, {
      DROID_TRIGGER_COMMENT_ID: "92",
      AZURE_DEVOPS_RUN_ID: "run-2",
    });
    await prepare(deps(fx, first, fake));
    await prepareAndPost(deps(fx, second, fake));
    fake.requests.length = 0;
    await updateTracking({ env: second, fetch: fake.fetch });
    await updateTracking({ env: first, fetch: fake.fetch });
    iteration.sourceRefCommit.commitId = fx.target;
    await updateTracking({ env: first, fetch: fake.fetch });
    expect(statuses(fake).map((s) => s.state)).toEqual(["succeeded", "failed"]);
  });

  it.each(["true", "false"])(
    "rechecks the latest iteration after tracking with DROID_SUCCESS=%s",
    async (success) => {
      const fx = createHostedRepo();
      const iterations = [
        {
          id: 2,
          sourceRefCommit: { commitId: fx.source },
          targetRefCommit: { commitId: fx.target },
          commonRefCommit: { commitId: fx.common },
        },
      ];
      const fake = hostedAdo(fx, { iterations });
      const env = hostedEnv(fx, { DROID_SUCCESS: success });
      await prepare(deps(fx, env, fake));
      if (env.DROID_SUCCESS === "true") await postEmptyReview(env, fake);
      fake.requests.length = 0;
      const fetch = (url: string, init: RequestInit) => {
        if (init.method === "PATCH") {
          iterations.unshift({
            ...iterations[0]!,
            id: 3,
            sourceRefCommit: { commitId: fx.target },
          });
        }
        return fake.fetch(url, init);
      };
      await updateTracking({ env, fetch });
      expect(patches(fake)).toHaveLength(1);
      expect(statuses(fake)).toEqual([]);
    },
  );

  it.each(["absent", "unreadable", "missing head", "different head"])(
    "exits nonzero without a provider call for an invalid hosted result: %s",
    async (scenario) => {
      const fx = createHostedRepo();
      const fake = hostedAdo(fx);
      const env = hostedEnv(fx);
      const state = await prepare(deps(fx, env, fake));
      fs.writeFileSync(state.validatedPath!, JSON.stringify({ results: [] }));
      await postHosted({ env, fetch: fake.fetch });
      const file = postResultsFilePath(env);
      const results = JSON.parse(fs.readFileSync(file, "utf8"));
      results.headSha = scenario === "different head" ? fx.target : undefined;
      fs.writeFileSync(
        file,
        scenario === "unreadable" ? "{" : JSON.stringify(results),
      );
      if (scenario === "absent") fs.unlinkSync(file);
      const preload = path.join(path.dirname(file), "no-network.js");
      fs.writeFileSync(
        preload,
        `globalThis.fetch = () => { console.error("unexpected provider call"); process.exit(42); };`,
      );
      const run = spawnSync(
        process.execPath,
        [
          "--preload",
          preload,
          path.resolve(
            import.meta.dir,
            "../../src/entrypoints/azure-devops-update-comment-link.ts",
          ),
        ],
        { env, encoding: "utf8" },
      );
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("Invalid hosted review_post_results.json");
      expect(run.stderr).not.toContain("unexpected provider call");
      expect(run.stdout).not.toContain("Set pull request status");
    },
  );

  it.each(["true", "false"])(
    "checks posted results against the admitted head with DROID_SUCCESS=%s",
    async (success) => {
      const fx = createHostedRepo();
      const fake = hostedAdo(fx);
      const env = hostedEnv(fx, { DROID_SUCCESS: success });
      const state = await prepare(deps(fx, env, fake));
      fs.writeFileSync(state.validatedPath!, JSON.stringify({ results: [] }));
      await postHosted({ env, fetch: fake.fetch });
      const file = postResultsFilePath(env);
      const results = JSON.parse(fs.readFileSync(file, "utf8"));
      expect(results.headSha).toBe(fx.source);
      fake.requests.length = 0;
      for (const headSha of [fx.target, undefined]) {
        fs.writeFileSync(file, JSON.stringify({ ...results, headSha }));
        await expect(
          updateTracking({ env, fetch: fake.fetch }),
        ).rejects.toThrow("Invalid hosted review_post_results.json");
        expect(statuses(fake)).toEqual([]);
        expect(patches(fake)).toEqual([]);
      }
      fs.writeFileSync(file, "{");
      await expect(updateTracking({ env, fetch: fake.fetch })).rejects.toThrow(
        "Invalid hosted review_post_results.json",
      );
      expect(statuses(fake)).toEqual([]);
      expect(patches(fake)).toEqual([]);
      fs.writeFileSync(file, JSON.stringify(results));
      await updateTracking({ env, fetch: fake.fetch });
      expect(statuses(fake).map((s) => s.state)).toEqual([
        success === "true" ? "succeeded" : "failed",
      ]);
    },
  );

  it("never substitutes a prepared or live head for the trusted head", async () => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx);
    const env = hostedEnv(fx, { DROID_SUCCESS: "false" });
    await prepare(deps(fx, env, fake));
    fake.requests.length = 0;
    delete env.AZURE_DEVOPS_HEAD_SHA;
    await expect(updateTracking({ env, fetch: fake.fetch })).rejects.toThrow(
      "AZURE_DEVOPS_HEAD_SHA",
    );
    env.AZURE_DEVOPS_HEAD_SHA = fx.target;
    await updateTracking({ env, fetch: fake.fetch });
    expect(statuses(fake)).toEqual([]);
  });

  it("uses the live PR when iterations do not track pushes, even on tracking failure", async () => {
    const fx = createHostedRepo();
    const pr = {
      supportsIterations: false,
      lastMergeSourceCommit: { commitId: fx.source },
    };
    const fake = hostedAdo(fx, { pr });
    const env = hostedEnv(fx, { DROID_SUCCESS: "false" });
    await prepare(deps(fx, env, fake));
    fake.requests.length = 0;
    const fetch = (url: string, init: RequestInit) =>
      init.method === "PATCH"
        ? Promise.resolve(json({ message: "tracking failed" }, 400))
        : fake.fetch(url, init);
    await expect(updateTracking({ env, fetch })).rejects.toThrow(
      "tracking failed",
    );
    expect(statuses(fake).map((s) => s.state)).toEqual(["failed"]);
    fake.requests.length = 0;
    pr.lastMergeSourceCommit.commitId = fx.target;
    expect(await updateTracking({ env, fetch })).toBeNull();
    expect(statuses(fake)).toEqual([]);
  });

  it.each([
    ["true", "succeeded", "Droid finished reviewing this pull request."],
    ["false", "failed", "Droid could not finish reviewing this pull request."],
  ])(
    "with DROID_SUCCESS=%s sets the status to %s",
    async (success, state, description) => {
      const fx = createHostedRepo();
      const fake = hostedAdo(fx);
      const env = hostedEnv(fx, { REVIEW_STATUS_NAME: "Droid Review (web)" });
      await prepare(deps(fx, env, fake));
      if (success === "true") await postEmptyReview(env, fake);
      fake.requests.length = 0;
      await updateTracking({
        env: { ...env, DROID_SUCCESS: success },
        fetch: fake.fetch,
      });
      expect(statuses(fake)).toEqual([
        {
          state,
          description,
          targetUrl: JOB_URL,
          context: { genre: "factory", name: "Droid Review (web)" },
          iterationId: 2,
        },
      ]);
      expect(fake.requests.some((r) => r.method === "PATCH")).toBe(true);
    },
  );

  it("links the REVIEW_JOB_URL after is given, not before's, from the status and the tracking thread", async () => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx);
    const env = hostedEnv(fx);
    await prepareAndPost(deps(fx, env, fake));
    fake.requests.length = 0;
    const sessionUrl = "https://app.factory.ai/sessions/s-after";
    await updateTracking({
      env: { ...env, REVIEW_JOB_URL: sessionUrl },
      fetch: fake.fetch,
    });
    expect(statuses(fake).map((s) => s.targetUrl)).toEqual([sessionUrl]);
    const patches = fake.requests.filter((r) => r.method === "PATCH");
    expect(patches).toHaveLength(1);
    const body = JSON.stringify(patches[0]!.body);
    expect(body).toContain(sessionUrl);
    expect(body).not.toContain(JOB_URL);
  });

  it("falls back to before's REVIEW_JOB_URL when after is given none", async () => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx);
    const env = hostedEnv(fx);
    await prepareAndPost(deps(fx, env, fake));
    fake.requests.length = 0;
    const { REVIEW_JOB_URL: _omit, ...afterEnv } = env;
    await updateTracking({ env: afterEnv, fetch: fake.fetch });
    expect(statuses(fake).map((s) => s.targetUrl)).toEqual([JOB_URL]);
  });

  it("fails the status a before that failed after setting it left pending", async () => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx);
    const env = hostedEnv(fx);
    await prepare(deps(fx, env, fake));
    const stateFile = path.join(
      path.dirname(env.DROID_PROMPT_FILE!),
      ".droid-state.json",
    );
    const state = JSON.parse(
      fs.readFileSync(stateFile, "utf8"),
    ) as AzureDevopsPrepareState;
    // As saved right after the pending status, before the tracking thread.
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        ...state,
        shouldRunReview: false,
        trackingThreadId: null,
        trackingCommentId: null,
      }),
    );
    fake.requests.length = 0;
    await updateTracking({
      env: { ...env, DROID_SUCCESS: "false" },
      fetch: fake.fetch,
    });
    expect(statuses(fake).map((s) => s.state)).toEqual(["failed"]);
    expect(posts(fake, "/threads")).toEqual([]);
  });

  it("still sets the status when the tracking thread cannot be updated", async () => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx);
    const env = hostedEnv(fx);
    await prepareAndPost(deps(fx, env, fake));
    fake.on("GET", "/contoso/_apis/connectionData", () =>
      json({ message: "down" }, 500),
    );
    const failing = createFakeAdo();
    failing.on("GET", /\/threads/, () => json({ message: "down" }, 400));
    failing.on("GET", "/contoso/_apis/connectionData", () =>
      json({ authenticatedUser: { id: BOT_ID } }),
    );
    failing.on("PATCH", /comments/, () => json({ message: "down" }, 400));
    failing.on("POST", `${PR_PATH}/threads`, () =>
      json({ message: "down" }, 400),
    );
    failing.on("POST", `${PR_PATH}/statuses`, () => json({ id: 2 }));
    failing.on("GET", PR_PATH, () => json(pullRequest(fx)));
    failing.on("GET", `${PR_PATH}/iterations`, () => json({ value: [] }));
    await expect(
      updateTracking({ env, fetch: failing.fetch }),
    ).rejects.toThrow();
    expect(statuses(failing).map((s) => s.state)).toEqual(["succeeded"]);
  });

  const RUN_MARKER = /<!-- droid-run: ([0-9a-f-]{36}) -->/;
  const patches = (fake: ReturnType<typeof createFakeAdo>) =>
    fake.requests
      .filter((r) => r.method === "PATCH")
      .map((r) => (r.body as { content: string }).content);
  const threadSearches = (fake: ReturnType<typeof createFakeAdo>) =>
    fake.requests.filter(
      (r) => r.method === "GET" && new URL(r.url).pathname.endsWith("/threads"),
    );

  it("marks the tracking comment with a random id of its own run, and edits it by the id its state names", async () => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx);
    const env = hostedEnv(fx);
    await prepareAndPost(deps(fx, env, fake));
    const running = (
      posts(fake, "/threads")[0]!.body as {
        comments: Array<{ content: string }>;
      }
    ).comments[0]!.content;
    const runId = running.match(RUN_MARKER)?.[1];
    expect(runId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(running).not.toContain("run-1");
    fake.requests.length = 0;
    await updateTracking({ env, fetch: fake.fetch });
    expect(patches(fake)).toHaveLength(1);
    expect(patches(fake)[0]).toContain(`<!-- droid-run: ${runId} -->`);
    expect(threadSearches(fake)).toEqual([]);
  });

  it.each([
    [
      "a newer run marked it as its own",
      (c: string) =>
        c.replace(
          RUN_MARKER,
          "<!-- droid-run: 00000000-0000-4000-8000-000000000000 -->",
        ),
    ],
    [
      "a person edited the marker away",
      (c: string) => c.replace(RUN_MARKER, ""),
    ],
    [
      "a newer run quoted this run's marker above its own",
      (c: string) =>
        c.replace(
          RUN_MARKER,
          (own) =>
            `> ${own}\n<!-- droid-run: 00000000-0000-4000-8000-000000000000 -->`,
        ),
    ],
  ])(
    "leaves the tracking thread alone when %s, and still sets its status",
    async (_why, edit) => {
      const fx = createHostedRepo();
      const fake = hostedAdo(fx);
      const env = hostedEnv(fx);
      await prepareAndPost(deps(fx, env, fake));
      const thread = fake.threads.get(51)!;
      thread.comments[0]!.content = edit(thread.comments[0]!.content);
      fake.requests.length = 0;
      await updateTracking({ env, fetch: fake.fetch });
      expect(patches(fake)).toEqual([]);
      expect(posts(fake, "/threads")).toEqual([]);
      expect(threadSearches(fake)).toEqual([]);
      expect(statuses(fake).map((s) => s.state)).toEqual(["succeeded"]);
    },
  );

  it.each([
    [
      "another comment of the thread",
      (s: AzureDevopsPrepareState, _c: { content: string }) => ({
        ...s,
        trackingCommentId: (s.trackingCommentId as number) + 1,
      }),
    ],
    [
      "a run id that is not one this code makes",
      (s: AzureDevopsPrepareState, c: { content: string }) => {
        c.content = `${c.content}<!-- droid-run: run-1 -->\n`;
        return { ...s, trackingRunId: "run-1" };
      },
    ],
  ])(
    "leaves the tracking thread alone when the state names %s",
    async (_why, edit) => {
      const fx = createHostedRepo();
      const fake = hostedAdo(fx);
      const env = hostedEnv(fx);
      await prepareAndPost(deps(fx, env, fake));
      const stateFile = path.join(
        path.dirname(env.DROID_PROMPT_FILE!),
        ".droid-state.json",
      );
      const state = JSON.parse(
        fs.readFileSync(stateFile, "utf8"),
      ) as AzureDevopsPrepareState;
      fs.writeFileSync(
        stateFile,
        JSON.stringify(edit(state, fake.threads.get(51)!.comments[0]!)),
      );
      fake.requests.length = 0;
      await updateTracking({ env, fetch: fake.fetch });
      expect(patches(fake)).toEqual([]);
      expect(statuses(fake).map((s) => s.state)).toEqual(["succeeded"]);
    },
  );
  it("leaves a tracking thread the server no longer has, and still finishes", async () => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx);
    const env = hostedEnv(fx);
    await prepareAndPost(deps(fx, env, fake));
    fake.threads.delete(51);
    fake.requests.length = 0;
    await updateTracking({ env, fetch: fake.fetch });
    expect(patches(fake)).toEqual([]);
    expect(posts(fake, "/threads")).toEqual([]);
    expect(threadSearches(fake)).toEqual([]);
    expect(statuses(fake).map((s) => s.state)).toEqual(["succeeded"]);
  });
  it("fails, after setting the status, when it cannot read its own identity", async () => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx);
    const env = hostedEnv(fx);
    await prepareAndPost(deps(fx, env, fake));
    fake.requests.length = 0;
    const fetch = (url: string, init: RequestInit) =>
      url.includes("/_apis/connectionData")
        ? Promise.resolve(json({ message: "down" }, 400))
        : fake.fetch(url, init);
    await expect(updateTracking({ env, fetch })).rejects.toThrow();
    expect(patches(fake)).toEqual([]);
    expect(posts(fake, "/threads")).toEqual([]);
    expect(statuses(fake).map((s) => s.state)).toEqual(["succeeded"]);
  });
  it.each([[{}], [{ authenticatedUser: {} }]])(
    "fails, after setting the status, when its identity has no id (%j)",
    async (answer) => {
      const fx = createHostedRepo();
      const fake = hostedAdo(fx);
      const env = hostedEnv(fx);
      await prepareAndPost(deps(fx, env, fake));
      fake.requests.length = 0;
      const fetch = (url: string, init: RequestInit) =>
        url.includes("/_apis/connectionData")
          ? Promise.resolve(json(answer, 200))
          : fake.fetch(url, init);
      await expect(updateTracking({ env, fetch })).rejects.toThrow();
      expect(patches(fake)).toEqual([]);
      expect(posts(fake, "/threads")).toEqual([]);
      expect(statuses(fake).map((s) => s.state)).toEqual(["succeeded"]);
    },
  );
  it("neither searches for nor creates a thread when the one its state names is gone", async () => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx);
    const env = hostedEnv(fx);
    await prepareAndPost(deps(fx, env, fake));
    fake.threads.get(51)!.isDeleted = true;
    fake.requests.length = 0;
    await updateTracking({ env, fetch: fake.fetch });
    expect(patches(fake)).toEqual([]);
    expect(posts(fake, "/threads")).toEqual([]);
    expect(threadSearches(fake)).toEqual([]);
    expect(statuses(fake).map((s) => s.state)).toEqual(["succeeded"]);
  });

  it("gives no pipeline retry advice when a hosted review fails", async () => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx);
    const env = hostedEnv(fx);
    await prepare(deps(fx, env, fake));
    const errorFile = path.join(path.dirname(env.DROID_PROMPT_FILE!), "err");
    fs.writeFileSync(errorFile, "The review session failed.\n");
    fake.requests.length = 0;
    await updateTracking({
      env: {
        ...env,
        DROID_SUCCESS: "false",
        DROID_ERROR_FILE: errorFile,
        DROID_ERROR_CODE: "timeout",
      },
      fetch: fake.fetch,
    });
    const body = patches(fake)[0]!;
    expect(body).toContain("The review timed out before it could finish.");
    expect(body).not.toMatch(/re-run the pipeline|to retry/i);
  });

  it("gives the fixed advice for a known error code, and nothing of the code's text", async () => {
    const fx = createHostedRepo();
    const fake = hostedAdo(fx);
    const env = hostedEnv(fx);
    await prepare(deps(fx, env, fake));
    const errorFile = path.join(path.dirname(env.DROID_PROMPT_FILE!), "err");
    fs.writeFileSync(errorFile, "The review session failed.\n");
    fake.requests.length = 0;
    await updateTracking({
      env: {
        ...env,
        DROID_SUCCESS: "false",
        DROID_ERROR_FILE: errorFile,
        DROID_ERROR_CODE: "model_policy_blocked",
      },
      fetch: fake.fetch,
    });
    const body = patches(fake)[0]!;
    expect(body).toContain(
      "The selected model is not allowed by your organization's model policy.",
    );
    expect(body).not.toContain("model_policy_blocked");
  });

  it.each([
    "free text <b>posted?</b>",
    " model_policy_blocked",
    "model_policy_blocked\n",
    "MODEL_POLICY_BLOCKED",
  ])(
    "ignores an error code that is not exactly a known one (%p)",
    async (code) => {
      const fx = createHostedRepo();
      const fake = hostedAdo(fx);
      const env = hostedEnv(fx);
      await prepare(deps(fx, env, fake));
      const errorFile = path.join(path.dirname(env.DROID_PROMPT_FILE!), "err");
      fs.writeFileSync(errorFile, "The review session failed.\n");
      fake.requests.length = 0;
      await updateTracking({
        env: {
          ...env,
          DROID_SUCCESS: "false",
          DROID_ERROR_FILE: errorFile,
          DROID_ERROR_CODE: code,
        },
        fetch: fake.fetch,
      });
      const body = patches(fake)[0]!;
      expect(body).toContain("An unexpected error stopped the review.");
      expect(body).not.toContain("model policy");
      expect(body.toLowerCase()).not.toContain("model_policy_blocked");
      expect(body).not.toContain("posted?");
    },
  );
});
