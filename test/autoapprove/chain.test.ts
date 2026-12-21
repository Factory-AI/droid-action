import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from "bun:test";
import * as core from "@actions/core";
import { Octokit } from "@octokit/rest";
import * as client from "../../src/github/api/client";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run as assess } from "../../src/entrypoints/autoapprove-assess";
import { run as begin } from "../../src/entrypoints/autoapprove-begin";
import { run as settle } from "../../src/entrypoints/autoapprove-settle";
import { AUTOAPPROVE_DEFAULT_API_BASE_URL } from "../../src/core/autoapprove/types";
import {
  commit,
  execSummary,
  git,
  judge,
  planFor,
  validVerdict,
} from "../core/autoapprove/fixtures";

type Received = { path: string; body: Record<string, unknown> };

// The three autoapprove steps as one run: each step's entry point is called in
// the order the action runs them, sharing only what the steps share (the plan
// file, the result file and the begin step's outputs). Factory and the Droid
// CLI are stand-ins; git, the files and the requests are real.
describe("autoapprove steps, begin to settle", () => {
  let work = "";
  let checkoutDir = "";
  let droidPath = "";
  let brokenDroidPath = "";
  let baseSha = "";
  let headSha = "";

  let dir = "";
  let outputs: Record<string, unknown> = {};
  let failed: string[] = [];
  let received: Received[] = [];
  let server: ReturnType<typeof Bun.serve> | undefined;
  let beginAnswer: unknown;
  let headRepo: { full_name: string } | null;
  let liveHead: string;
  let settleAnswer: unknown = { status: "published", outcome: "approve" };
  let actorRequests: string[] = [];

  beforeAll(async () => {
    work = await realpath(
      await mkdtemp(join(tmpdir(), "pr-autoapprove-chain-test-")),
    );
    // Laid out as `<server>/<owner>/<repo>.git`, the way a git host serves it.
    await mkdir(join(work, "acme"));
    await git(
      join(work, "acme"),
      "init",
      "-q",
      "--bare",
      "--initial-branch=dev",
      "app.git",
    );
    checkoutDir = join(work, "checkout");
    await git(work, "clone", "-q", join(work, "acme", "app.git"), checkoutDir);
    await writeFile(join(checkoutDir, "app.ts"), "export const old = 1;\n");
    baseSha = await commit(checkoutDir, "base");
    await writeFile(join(checkoutDir, "app.ts"), "export const next = 1;\n");
    headSha = await commit(checkoutDir, "head");
    await git(
      checkoutDir,
      "push",
      "-q",
      "origin",
      `${baseSha}:refs/heads/dev`,
      `${headSha}:refs/pull/123/head`,
    );
    await mkdir(join(work, "bin"));
    droidPath = join(work, "bin", "droid-stub");
    await writeFile(
      droidPath,
      `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 9.9.9; exit 0; fi\ncat <<'JSON'\n${execSummary(validVerdict)}\nJSON\n`,
      { mode: 0o755 },
    );
    brokenDroidPath = join(work, "bin", "droid-broken");
    await writeFile(
      brokenDroidPath,
      `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 9.9.9; exit 0; fi\necho "not an answer"\n`,
      { mode: 0o755 },
    );
  });

  afterAll(async () => {
    await rm(work, { recursive: true, force: true });
  });

  beforeEach(async () => {
    dir = await mkdtemp(join(work, "run-"));
    outputs = {};
    failed = [];
    received = [];
    actorRequests = [];
    headRepo = { full_name: "acme/app" };
    liveHead = headSha;
    settleAnswer = { status: "published", outcome: "approve" };
    spyOn(core, "setOutput").mockImplementation((name, value) => {
      outputs[name] = value;
    });
    spyOn(core, "setFailed").mockImplementation((message) => {
      failed.push(String(message));
    });
    spyOn(core, "setSecret").mockImplementation(() => {});
    spyOn(core, "notice").mockImplementation(() => {});
    spyOn(core, "warning").mockImplementation(() => {});
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (request.method === "GET" && path !== "/repos/acme/app/pulls/123") {
          actorRequests.push(path);
          if (request.headers.get("authorization") !== "token workflow-token")
            return new Response(null, { status: 401 });
          if (path === "/users/unavailable")
            return new Response(null, { status: 503 });
          if (path.startsWith("/users/"))
            return Response.json({
              type: path === "/users/robot" ? "Bot" : "User",
            });
          if (path === "/repos/acme/app/collaborators/writer/permission")
            return Response.json({ permission: "write" });
          return Response.json({ permission: "read" });
        }
        if (path === "/repos/acme/app/pulls/123" && request.method === "GET") {
          if (request.headers.get("authorization") !== "token read-token")
            return new Response(null, { status: 401 });
          return Response.json({
            title: "Example",
            additions: 1,
            deletions: 1,
            changed_files: 1,
            head: { sha: liveHead, repo: headRepo },
            base: { sha: baseSha, repo: { full_name: "acme/app" } },
          });
        }
        received.push({
          path,
          body: (await request.json()) as Record<string, unknown>,
        });
        return Response.json(
          path.endsWith("/begin") ? beginAnswer : settleAnswer,
        );
      },
    });
    // The autoapprove client only sends to Factory hosts, so its default host
    // is routed to the stand-in here instead of being pointed at it.
    const realFetch = globalThis.fetch;
    spyOn(globalThis, "fetch").mockImplementation(((input, init) => {
      const url = String(input);
      if (!url.startsWith(`${AUTOAPPROVE_DEFAULT_API_BASE_URL}/`)) {
        return realFetch(input, init);
      }
      return realFetch(
        `http://127.0.0.1:${server?.port}${url.slice(AUTOAPPROVE_DEFAULT_API_BASE_URL.length)}`,
        init,
      );
    }) as typeof fetch);
    const { graphql } = client.createOctokit("read-token");
    spyOn(client, "createOctokit").mockImplementation((auth) => ({
      rest: new Octokit({ auth, baseUrl: `http://127.0.0.1:${server?.port}` }),
      graphql,
    }));
  });

  afterEach(async () => {
    mock.restore();
    await server?.stop(true);
  });

  function assignment() {
    const {
      repo: _repo,
      pr: _pr,
      run: _run,
      ...served
    } = planFor({
      baseSha,
      headSha,
      judge: { ...judge, timeoutSeconds: 30 },
    });
    return served;
  }

  /** What the job's steps have in their environment, between them. */
  function jobEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    return {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      GITHUB_REPOSITORY: "acme/app",
      GITHUB_SERVER_URL: `file://${work}`,
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_RUN_ID: "77",
      GITHUB_RUN_ATTEMPT: "2",
      FACTORY_API_KEY: "factory-key",
      AUTOAPPROVE_DRY_RUN: "true",
      AUTOAPPROVE_PR_NUMBER: "123",
      AUTOAPPROVE_PLAN_PATH: join(dir, "pr-risk", "plan.json"),
      AUTOAPPROVE_RESULT_PATH: join(dir, "pr-risk", "result.json"),
      // The full action freezes the settle script in its prepare step.
      TRUSTED_TAIL_PREFROZEN: "true",
      GH_TOKEN: "read-token",
      DROID_BIN: droidPath,
      ...overrides,
    };
  }

  /** Runs the steps the action would run for what begin answered. */
  async function runSteps(env: NodeJS.ProcessEnv): Promise<void> {
    await begin(env);
    if (outputs.action !== "judge") return;
    await assess([], env);
    await settle({
      ...env,
      AUTOAPPROVE_LEASE_TOKEN: String(outputs.lease_token ?? ""),
    });
  }

  it("judges the head Factory assigned and reports the verdict with the lease it was given", async () => {
    beginAnswer = { action: "judge", ...assignment(), leaseToken: "lease-1" };

    await runSteps(jobEnv());

    expect(received.map(({ path }) => path)).toEqual([
      "/api/internal/pr-risk/begin",
      "/api/internal/pr-risk/settle",
    ]);
    expect(received[1]?.body).toEqual({
      repo: "acme/app",
      pr: 123,
      headSha,
      leaseToken: "lease-1",
      run: {
        runner: "droid-action",
        trigger: "pull_request",
        runId: "77",
        runAttempt: 2,
        dryRun: true,
        droidCliVersion: "9.9.9",
      },
      result: {
        status: "judged",
        baseSha,
        judgeSha256: judge.sha256,
        snapshotHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        guidelinesBlobSha: null,
        listedFiles: 1,
        attempts: [
          {
            sessionId: "session-1",
            valid: true,
            durationMs: expect.any(Number),
          },
        ],
        durationMs: expect.any(Number),
        verdict: validVerdict,
      },
    });
    expect(outputs).toEqual({
      action: "judge",
      pr_number: "123",
      head_sha: headSha,
      base_sha: baseSha,
      lease_token: "lease-1",
      outcome: "approve",
    });
    expect(failed).toEqual([]);
  }, 30_000);

  it("reports a judge that gave no answer as a failed run, so the head is not left looking unassessed", async () => {
    beginAnswer = { action: "judge", ...assignment() };
    settleAnswer = { status: "published", outcome: "unavailable" };

    await runSteps(jobEnv({ DROID_BIN: brokenDroidPath }));

    expect(received[1]?.body).toMatchObject({
      headSha,
      result: { status: "failed", reason: expect.any(String) },
    });
    expect(outputs.outcome).toBe("unavailable");
    expect(failed).toEqual([]);
  }, 30_000);

  it.each([
    ["reader", "true"],
    ["reader", "false"],
    ["robot", "true"],
    ["unavailable", "true"],
  ])(
    "does not ask Factory about a comment from %s (manual=%s)",
    async (actor, manual) => {
      await runSteps(
        jobEnv({
          GITHUB_EVENT_NAME: "issue_comment",
          GITHUB_ACTOR: actor,
          GITHUB_TRIGGERING_ACTOR: "writer",
          GITHUB_TOKEN: "workflow-token",
          AUTOAPPROVE_MANUAL: manual,
          ALLOWED_BOTS: "*",
          ALLOWED_NON_WRITE_USERS: "*",
          TRUSTED_TAIL_PREFROZEN: "",
        }),
      );
      expect(actorRequests[0]).toBe(`/users/${actor}`);
      expect(received).toEqual([]);
      expect(outputs).toEqual({ action: "skip" });
    },
  );

  it("allows a human writer's comment and binds review evidence to the commented PR", async () => {
    beginAnswer = { action: "skip", reason: "draft" };
    const eventPath = join(dir, "comment.json");
    await writeFile(
      eventPath,
      JSON.stringify({ issue: { number: 123, pull_request: {} } }),
    );
    const env = jobEnv({
      GITHUB_EVENT_NAME: "issue_comment",
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_ACTOR: "writer",
      GITHUB_TOKEN: "workflow-token",
      AUTOAPPROVE_MANUAL: "true",
      AUTOAPPROVE_REVIEW_OUTCOME: "success",
      AUTOAPPROVE_REVIEW_BASE_SHA: baseSha,
      AUTOAPPROVE_REVIEW_HAS_RULES: "true",
      TRUSTED_TAIL_PREFROZEN: "",
    });
    await begin(env);
    expect(actorRequests).toEqual([
      "/users/writer",
      "/repos/acme/app/collaborators/writer/permission",
    ]);
    expect(received[0]?.body).toMatchObject({
      pr: 123,
      manual: true,
      reviewOutcome: "success",
      reviewConfig: { baseSha, hasRules: true },
    });
    await begin({ ...env, AUTOAPPROVE_PR_NUMBER: "456" });
    expect(received[1]?.body).toMatchObject({ pr: 456 });
    expect(received[1]?.body).not.toHaveProperty("reviewOutcome");
    expect(received[1]?.body).not.toHaveProperty("reviewConfig");
  });

  it.each([
    ["issue_comment", { full_name: "fork/app" }, "cross_repository_head"],
    ["workflow_dispatch", null, "cross_repository_head"],
    ["workflow_run", { full_name: "acme/app" }, "stale_head"],
  ] as const)(
    "settles without running the assigned judge for an unsafe %s head",
    async (event, repo, reason) => {
      headRepo = repo;
      if (reason === "stale_head") liveHead = "f".repeat(40);
      beginAnswer = { action: "judge", ...assignment(), leaseToken: "lease-1" };
      settleAnswer = { status: "published", outcome: "unavailable" };
      const eventPath = join(dir, "event.json");
      await writeFile(
        eventPath,
        JSON.stringify(
          event === "issue_comment"
            ? { issue: { number: 123, pull_request: {} } }
            : {},
        ),
      );
      await runSteps(
        jobEnv({
          GITHUB_EVENT_NAME: event,
          GITHUB_EVENT_PATH: eventPath,
          GITHUB_ACTOR: "writer",
          GITHUB_TOKEN: "workflow-token",
        }),
      );
      expect(received[1]?.body).toMatchObject({
        leaseToken: "lease-1",
        result: { status: "failed", reason },
      });
      expect(received[1]?.body.run).not.toHaveProperty("droidCliVersion");
      expect(outputs.outcome).toBe("unavailable");
    },
  );

  it.each([
    [{ action: "skip", reason: "gate_off" }, { action: "skip" }],
    [
      { action: "hold", headSha: "a".repeat(40), reason: "review_running" },
      { action: "hold", head_sha: "a".repeat(40) },
    ],
  ])(
    "judges and reports nothing when Factory answers %j",
    async (answer, expected) => {
      beginAnswer = answer;

      await runSteps(jobEnv());

      expect(received.map(({ path }) => path)).toEqual([
        "/api/internal/pr-risk/begin",
      ]);
      expect(outputs).toEqual(expected);
      expect(failed).toEqual([]);
    },
  );

  it("needs every part of the plan the begin step wrote", async () => {
    beginAnswer = { action: "judge", ...assignment() };
    const env = jobEnv();
    await begin(env);
    const planPath = String(env.AUTOAPPROVE_PLAN_PATH);
    const { judge: _judge, ...withoutJudge } = JSON.parse(
      await readFile(planPath, "utf8"),
    );
    await writeFile(planPath, JSON.stringify(withoutJudge));

    await assess([], env);

    expect(
      JSON.parse(await readFile(String(env.AUTOAPPROVE_RESULT_PATH), "utf8")),
    ).toEqual({ result: { status: "failed", reason: "plan_unreadable" } });
  });
});
