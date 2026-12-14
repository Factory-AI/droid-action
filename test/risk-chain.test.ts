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
import { run as assess } from "../src/entrypoints/risk-assess";
import { run as begin } from "../src/entrypoints/risk-begin";
import { run as settle } from "../src/entrypoints/risk-settle";
import { RISK_DEFAULT_API_BASE_URL } from "../src/core/risk/types";
import {
  commit,
  execSummary,
  git,
  judge,
  planFor,
  validVerdict,
} from "./core/risk/fixtures";

type Received = { path: string; body: Record<string, unknown> };

// The three risk steps as one run: each step's entry point is called in the
// order the action runs them, sharing only what the steps share (the plan
// file, the result file and the begin step's outputs). Factory and the Droid
// CLI are stand-ins; git, the files and the requests are real.
describe("risk steps, begin to settle", () => {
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
  let settleAnswer: unknown = { status: "published", outcome: "approve" };

  beforeAll(async () => {
    work = await realpath(await mkdtemp(join(tmpdir(), "pr-risk-chain-test-")));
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
        received.push({
          path,
          body: (await request.json()) as Record<string, unknown>,
        });
        return Response.json(
          path.endsWith("/begin") ? beginAnswer : settleAnswer,
        );
      },
    });
    // The risk client only sends to Factory hosts, so its default host is
    // routed to the stand-in here instead of being pointed at it.
    const realFetch = globalThis.fetch;
    spyOn(globalThis, "fetch").mockImplementation(((input, init) => {
      const url = String(input);
      if (!url.startsWith(`${RISK_DEFAULT_API_BASE_URL}/`)) {
        return realFetch(input, init);
      }
      return realFetch(
        `http://127.0.0.1:${server?.port}${url.slice(RISK_DEFAULT_API_BASE_URL.length)}`,
        init,
      );
    }) as typeof fetch);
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
      GITHUB_WORKSPACE: checkoutDir,
      FACTORY_API_KEY: "factory-key",
      RISK_DRY_RUN: "true",
      RISK_PR_NUMBER: "123",
      RISK_PLAN_PATH: join(dir, "pr-risk", "plan.json"),
      RISK_RESULT_PATH: join(dir, "pr-risk", "result.json"),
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
      RISK_LEASE_TOKEN: String(outputs.lease_token ?? ""),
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
      risk_session_mode: "standalone",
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
    const planPath = String(env.RISK_PLAN_PATH);
    const { judge: _judge, ...withoutJudge } = JSON.parse(
      await readFile(planPath, "utf8"),
    );
    await writeFile(planPath, JSON.stringify(withoutJudge));

    await assess([], env);

    expect(
      JSON.parse(await readFile(String(env.RISK_RESULT_PATH), "utf8")),
    ).toEqual({ result: { status: "failed", reason: "plan_unreadable" } });
  });

  it("forks an eligible review session in action mode and fails closed when comparison metadata is missing", async () => {
    const validatorSessionId = "sess_pass2_chain_12345";
    const summaryMetaPath = join(dir, "pr-risk", "summary-meta.json");
    const argsLog = join(dir, "droid-args.log");
    const recordingDroid = join(dir, "droid-recording");
    await writeFile(
      recordingDroid,
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo 9.9.9; exit 0; fi
printf '%s\n' "$*" >> ${JSON.stringify(argsLog)}
cat <<'JSON'
${execSummary(validVerdict)}
JSON
`,
      { mode: 0o755 },
    );
    beginAnswer = { action: "judge", ...assignment() };

    await runSteps(
      jobEnv({
        DROID_BIN: recordingDroid,
        RISK_SUMMARY_META_PATH: summaryMetaPath,
        RISK_RESUME_SESSION_ID: validatorSessionId,
        REVIEW_PR_NUMBER: "123",
        REVIEW_HEAD_SHA: headSha,
        REVIEW_BASE_SHA: baseSha,
        REVIEW_CLI_VERSION: "9.9.9",
        REVIEW_CLI_CUSTOM: "false",
        RISK_SESSION_MODE: "auto",
      }),
    );

    expect(outputs.risk_session_mode).toBe("in_session");
    expect(JSON.parse(await readFile(summaryMetaPath, "utf8"))).toEqual({
      resumedFromSessionId: validatorSessionId,
      fallbackReason: null,
    });
    expect(await readFile(argsLog, "utf8")).toContain(
      `--fork ${validatorSessionId}`,
    );

    // Omitting REVIEW_PR_NUMBER must fail closed to standalone.
    outputs = {};
    await writeFile(argsLog, "");
    await runSteps(
      jobEnv({
        DROID_BIN: recordingDroid,
        RISK_SUMMARY_META_PATH: summaryMetaPath,
        RISK_RESUME_SESSION_ID: validatorSessionId,
        REVIEW_HEAD_SHA: headSha,
        REVIEW_BASE_SHA: baseSha,
        REVIEW_CLI_VERSION: "9.9.9",
        RISK_SESSION_MODE: "auto",
      }),
    );

    expect(outputs.risk_session_mode).toBe("standalone");
    expect(JSON.parse(await readFile(summaryMetaPath, "utf8"))).toEqual({
      resumedFromSessionId: null,
      fallbackReason: "comparison_mismatch",
    });
    expect(await readFile(argsLog, "utf8")).not.toContain("--fork");
  }, 30_000);
});
