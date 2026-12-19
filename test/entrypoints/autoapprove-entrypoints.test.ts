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
  access,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { run as assess } from "../../src/entrypoints/autoapprove-assess";
import {
  AUTOAPPROVE_FAILED_WARNING_TITLE,
  main as beginStep,
  run as begin,
  WORKFLOW_NOT_TRUSTED_WARNING_TITLE,
} from "../../src/entrypoints/autoapprove-begin";
import {
  AUTOAPPROVE_UNAVAILABLE_WARNING_TITLE,
  AUTOAPPROVE_UNREPORTED_WARNING_TITLE,
  main as settleStep,
  run as settle,
} from "../../src/entrypoints/autoapprove-settle";
import * as pullRequestAutoapprove from "../../src/github/autoapprove/pull-request";
import {
  commit,
  createOriginAndCheckout,
  execSummary,
  git,
  judge,
  planFor,
  validVerdict,
  writeFakeDroid,
} from "../core/autoapprove/fixtures";

type Received = { path: string; headers: Headers; body: unknown };

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** A stand-in for Factory that records each request and answers with JSON. */
function fakeFactory(answer: unknown, status = 200) {
  const received: Received[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      received.push({
        path: new URL(request.url).pathname,
        headers: request.headers,
        body: await request.json(),
      });
      return Response.json(answer, { status });
    },
  });
  return {
    received,
    url: `http://127.0.0.1:${server.port}`,
    stop: () => server.stop(true),
  };
}

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

describe("autoapprove action entrypoints", () => {
  let dir = "";
  let planPath = "";
  let resultPath = "";
  let outputs: Record<string, unknown> = {};
  let failed: string[] = [];
  let factory: ReturnType<typeof fakeFactory> | undefined;
  const frozen: string[] = [];
  let droidDir = "";
  let droidBinary = "";

  beforeAll(async () => {
    droidDir = await mkdtemp(join(tmpdir(), "pr-risk-fake-droid-"));
    droidBinary = await writeFakeDroid(droidDir);
  });

  afterAll(async () => {
    await rm(droidDir, { recursive: true, force: true });
  });

  function serve(answer: unknown, status?: number) {
    factory = fakeFactory(answer, status);
    return factory;
  }

  async function eventFile(event: unknown): Promise<string> {
    const path = join(dir, "event.json");
    await writeFile(path, JSON.stringify(event));
    return path;
  }

  function jobEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    return {
      GITHUB_REPOSITORY: "acme/app",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_RUN_ID: "77",
      GITHUB_RUN_ATTEMPT: "2",
      FACTORY_API_KEY: "factory-key",
      // The stand-in CLI sends where the real one would be pointed.
      FACTORY_API_BASE_URL: factory?.url,
      AUTOAPPROVE_DROID_BIN: droidBinary,
      AUTOAPPROVE_DRY_RUN: "true",
      AUTOAPPROVE_PLAN_PATH: planPath,
      AUTOAPPROVE_RESULT_PATH: resultPath,
      ...overrides,
    };
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "pr-autoapprove-entrypoint-test-"));
    planPath = join(dir, "pr-risk", "plan.json");
    resultPath = join(dir, "pr-risk", "result.json");
    outputs = {};
    failed = [];
    spyOn(core, "setOutput").mockImplementation((name, value) => {
      outputs[name] = value;
    });
    spyOn(core, "setFailed").mockImplementation((message) => {
      failed.push(String(message));
    });
    spyOn(core, "notice").mockImplementation(() => {});
    spyOn(core, "warning").mockImplementation(() => {});
  });

  afterEach(async () => {
    mock.restore();
    await factory?.stop();
    factory = undefined;
    for (const path of [dir, ...frozen.splice(0)]) {
      await rm(path, { recursive: true, force: true });
    }
  });

  describe("autoapprove-begin", () => {
    const plan = planFor();
    const assignment = {
      headSha: plan.headSha,
      baseSha: plan.baseSha,
      pullRequest: plan.pullRequest,
      priorDeclines: plan.priorDeclines,
      judge,
    };
    const pullRequestEvent = {
      pull_request: {
        number: 123,
        head: { sha: plan.headSha, repo: { id: 1, full_name: "Acme/App" } },
        base: { repo: { id: 1, full_name: "acme/app" } },
      },
    };

    it.each([{ id: 2 }, { full_name: "other/app" }, null])(
      "skips a fork or deleted head before begin (%j)",
      async (repo) => {
        const { received } = serve({ action: "judge", ...assignment });
        await begin(
          jobEnv({
            GITHUB_EVENT_PATH: await eventFile({
              pull_request: {
                ...pullRequestEvent.pull_request,
                head: { sha: plan.headSha, repo },
              },
            }),
            TRUSTED_TAIL_PREFROZEN: "true",
          }),
        );
        expect(received).toHaveLength(0);
        expect(outputs).toEqual({ action: "skip" });
        expect(await exists(planPath)).toBe(false);
      },
    );

    it.each([
      [
        { action: "judge", ...assignment, leaseToken: "lease-1" },
        { action: "skip" },
      ],
      [
        { action: "hold", headSha: plan.headSha, reason: "review_failed" },
        { action: "hold", head_sha: plan.headSha },
      ],
      [{ action: "skip", reason: "unavailable" }, { action: "skip" }],
    ])(
      "allows only hold or skip after a failed prepare: %j",
      async (answer, expected) => {
        const { received } = serve(answer);
        await begin(
          jobEnv({
            GITHUB_EVENT_PATH: await eventFile(pullRequestEvent),
            AUTOAPPROVE_PREPARE_FAILED: "true",
            AUTOAPPROVE_MANUAL: "true",
            AUTOAPPROVE_REVIEW_OUTCOME: "failure",
            TRUSTED_TAIL_PREFROZEN: "true",
          }),
        );
        expect(received[0]?.body).toMatchObject({
          manual: false,
          reviewOutcome: "failure",
        });
        expect(outputs).toEqual(expected);
        expect(await exists(planPath)).toBe(false);
      },
    );

    it("tells Factory about the run and keeps what it serves in an owner-only plan", async () => {
      const { received } = serve({ action: "judge", ...assignment });

      await begin(
        jobEnv({
          GITHUB_EVENT_PATH: await eventFile(pullRequestEvent),
          AUTOAPPROVE_REVIEW_OUTCOME: "success",
          AUTOAPPROVE_MANUAL: "false",
        }),
      );

      expect(received).toHaveLength(1);
      expect(received[0]?.path).toBe("/api/internal/pr-risk/begin");
      expect(received[0]?.headers.get("authorization")).toBe(
        "Bearer factory-key",
      );
      expect(received[0]?.headers.has("x-github-oidc-token")).toBe(false);
      expect(received[0]?.body).toEqual({
        repo: "acme/app",
        pr: 123,
        eventHeadSha: plan.headSha,
        manual: false,
        reviewOutcome: "success",
        capabilities: ["incremental"],
        invocationId: expect.stringMatching(UUID),
        run: plan.run,
      });
      expect(outputs).toEqual({
        action: "judge",
        pr_number: String(plan.pr),
        head_sha: plan.headSha,
        base_sha: plan.baseSha,
        review_settle_publisher_path: expect.stringMatching(/\/settle\.mjs$/),
        review_settle_publisher_sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        review_runtime_path: expect.any(String),
        review_runtime_sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      const settlePath = String(outputs.review_settle_publisher_path);
      frozen.push(dirname(settlePath));
      // Outside the checkout, so nothing the judge does to the action's files
      // reaches the copy the settle step runs.
      expect(settlePath.startsWith(join(import.meta.dir, "..", ".."))).toBe(
        false,
      );
      expect((await stat(settlePath)).mode % 0o1000).toBe(0o600);
      expect(JSON.parse(await readFile(planPath, "utf8"))).toEqual(plan);
      expect((await stat(planPath)).mode % 0o1000).toBe(0o600);
    });

    it("requires OIDC when dry run is explicitly disabled", async () => {
      const { received } = serve({ action: "skip", reason: "draft" });

      await expect(
        begin(
          jobEnv({
            GITHUB_EVENT_PATH: await eventFile(pullRequestEvent),
            AUTOAPPROVE_DRY_RUN: "false",
          }),
        ),
      ).rejects.toMatchObject({ reason: "oidc_unavailable" });

      expect(received).toEqual([]);
    });

    it("lets explicit AUTOAPPROVE_MANUAL=false override the workflow_dispatch default", async () => {
      const { received } = serve({ action: "skip", reason: "draft" });

      await begin(
        jobEnv({
          GITHUB_EVENT_NAME: "workflow_dispatch",
          GITHUB_EVENT_PATH: await eventFile({ inputs: {} }),
          AUTOAPPROVE_PR_NUMBER: "456",
          AUTOAPPROVE_MANUAL: "false",
        }),
      );
      expect(received[0]?.body).toMatchObject({ manual: false });
    });

    it("defaults manual to true on workflow_dispatch when AUTOAPPROVE_MANUAL is blank", async () => {
      const { received } = serve({ action: "skip", reason: "draft" });

      await begin(
        jobEnv({
          GITHUB_EVENT_NAME: "workflow_dispatch",
          GITHUB_EVENT_PATH: await eventFile({ inputs: {} }),
          AUTOAPPROVE_PR_NUMBER: "456",
          AUTOAPPROVE_MANUAL: "  ",
        }),
      );

      expect(received[0]?.body).toMatchObject({
        pr: 456,
        manual: true,
        run: { ...plan.run, trigger: "workflow_dispatch" },
      });
    });

    it("reads whitespace-padded dry run and manual flags", async () => {
      const { received } = serve({ action: "skip", reason: "draft" });

      await begin(
        jobEnv({
          GITHUB_EVENT_PATH: await eventFile(pullRequestEvent),
          AUTOAPPROVE_DRY_RUN: " true ",
          AUTOAPPROVE_MANUAL: " true ",
        }),
      );

      expect(received[0]?.body).toMatchObject({
        manual: true,
        run: { dryRun: true },
      });
    });

    it("hands the settle step Factory's lease token as a masked output, and keeps it out of the plan", async () => {
      const masked: string[] = [];
      spyOn(core, "setSecret").mockImplementation((secret) => {
        masked.push(secret);
      });
      const leaseToken = "test-lease-placeholder";
      serve({ action: "judge", ...assignment, leaseToken });

      await begin(
        jobEnv({ GITHUB_EVENT_PATH: await eventFile(pullRequestEvent) }),
      );

      frozen.push(dirname(String(outputs.review_settle_publisher_path)));
      expect(outputs.lease_token).toBe(leaseToken);
      expect(masked).toEqual([leaseToken]);
      const written = await readFile(planPath, "utf8");
      expect(JSON.parse(written)).toEqual(plan);
      expect(written).not.toContain(leaseToken);
    });

    it("fails rather than pass on a lease token that would not survive a step output", async () => {
      serve({ action: "judge", ...assignment, leaseToken: "a\nb=c" });

      await expect(
        begin(jobEnv({ GITHUB_EVENT_PATH: await eventFile(pullRequestEvent) })),
      ).rejects.toThrow();
      expect(outputs.lease_token).toBeUndefined();
      expect(await exists(planPath)).toBe(false);
    });

    it("tells Factory what the review read of the review configuration", async () => {
      const { received } = serve({ action: "skip", reason: "draft" });

      await begin(
        jobEnv({
          GITHUB_EVENT_PATH: await eventFile(pullRequestEvent),
          AUTOAPPROVE_REVIEW_BASE_SHA: plan.baseSha,
          AUTOAPPROVE_REVIEW_HAS_RULES: "false",
        }),
      );

      expect(received[0]?.body).toMatchObject({
        pr: 123,
        reviewConfig: { baseSha: plan.baseSha, hasRules: false },
      });
    });

    it.each([
      ["no commit", { AUTOAPPROVE_REVIEW_HAS_RULES: "true" }],
      ["no word on the rules", { AUTOAPPROVE_REVIEW_BASE_SHA: "b".repeat(40) }],
      [
        "a commit that is not a full SHA",
        {
          AUTOAPPROVE_REVIEW_BASE_SHA: "main",
          AUTOAPPROVE_REVIEW_HAS_RULES: "true",
        },
      ],
      [
        "a word on the rules that is not true or false",
        {
          AUTOAPPROVE_REVIEW_BASE_SHA: "b".repeat(40),
          AUTOAPPROVE_REVIEW_HAS_RULES: "",
        },
      ],
    ])(
      "says nothing of the review configuration when the review left %s",
      async (_name, said) => {
        const { received } = serve({ action: "skip", reason: "draft" });

        await begin(
          jobEnv({
            GITHUB_EVENT_PATH: await eventFile(pullRequestEvent),
            ...said,
          }),
        );

        expect(received).toHaveLength(1);
        expect(received[0]?.body).not.toHaveProperty("reviewConfig");
      },
    );

    it.each([
      ["pull_request", pullRequestEvent],
      ["issue_comment", { issue: { number: 123, pull_request: {} } }],
      ["workflow_run", { workflow_run: { pull_requests: [{ number: 123 }] } }],
    ])(
      "only sends %s review evidence for the reviewed PR",
      async (name, event) => {
        const { received } = serve({ action: "skip", reason: "draft" });
        const env = jobEnv({
          GITHUB_EVENT_NAME: name,
          GITHUB_EVENT_PATH: await eventFile(event),
          AUTOAPPROVE_REVIEW_OUTCOME: "success",
          AUTOAPPROVE_REVIEW_BASE_SHA: plan.baseSha,
          AUTOAPPROVE_REVIEW_HAS_RULES: "true",
        });

        await begin({ ...env, AUTOAPPROVE_PR_NUMBER: "123" });
        await begin({ ...env, AUTOAPPROVE_PR_NUMBER: "456" });

        expect(received[0]?.body).toMatchObject({
          pr: 123,
          reviewOutcome: "success",
          reviewConfig: { baseSha: plan.baseSha, hasRules: true },
        });
        expect(received[1]?.body).toMatchObject({ pr: 456 });
        expect(received[1]?.body).not.toHaveProperty("reviewOutcome");
        expect(received[1]?.body).not.toHaveProperty("reviewConfig");
      },
    );

    it("tells Factory when the event saw a draft", async () => {
      const { received } = serve({ action: "skip", reason: "draft" });

      await begin(
        jobEnv({
          GITHUB_EVENT_PATH: await eventFile({
            pull_request: { ...pullRequestEvent.pull_request, draft: true },
          }),
        }),
      );

      expect(received[0]?.body).toMatchObject({ pr: 123, eventDraft: true });
    });

    it("writes no plan for a skip, and clears what an earlier use of the action left", async () => {
      serve({ action: "skip", reason: "nothing_to_assess" });
      await mkdir(join(dir, "pr-risk"));
      await writeFile(planPath, JSON.stringify(plan));
      await writeFile(resultPath, "{}");

      await begin(
        jobEnv({ GITHUB_EVENT_PATH: await eventFile(pullRequestEvent) }),
      );

      expect(outputs).toEqual({ action: "skip" });
      expect(await exists(planPath)).toBe(false);
      expect(await exists(resultPath)).toBe(false);
    });

    it("skips quietly while another run holds the head", async () => {
      const notice = spyOn(core, "notice").mockImplementation(() => {});
      serve({ action: "skip", reason: "in_progress" });

      await begin(
        jobEnv({ GITHUB_EVENT_PATH: await eventFile(pullRequestEvent) }),
      );

      expect(outputs).toEqual({ action: "skip" });
      expect(notice).toHaveBeenCalledWith(
        "PR autoapprove skipped for #123 (in_progress).",
      );
      expect(await exists(planPath)).toBe(false);
      expect(failed).toEqual([]);
    });

    it("warns, with a title, when Factory does not trust the workflow run", async () => {
      const notice = spyOn(core, "notice").mockImplementation(() => {});
      const warning = spyOn(core, "warning").mockImplementation(() => {});
      serve(
        {
          detail:
            "This workflow differs from the version on the default branch, so its runs are not assessed until the change is merged.",
          code: "workflow_not_trusted",
        },
        403,
      );

      await begin(
        jobEnv({ GITHUB_EVENT_PATH: await eventFile(pullRequestEvent) }),
      );

      expect(outputs).toEqual({ action: "skip" });
      expect(warning.mock.calls).toEqual([
        [
          "Workflow differs from default branch",
          { title: WORKFLOW_NOT_TRUSTED_WARNING_TITLE },
        ],
      ]);
      expect(notice).not.toHaveBeenCalled();
      expect(await exists(planPath)).toBe(false);
      expect(failed).toEqual([]);
    });

    it("warns and passes when Factory cannot be asked, and stops the later steps", async () => {
      const warning = spyOn(core, "warning").mockImplementation(() => {});
      serve(
        { detail: "The OIDC token was issued to another repository." },
        403,
      );

      await beginStep(
        jobEnv({ GITHUB_EVENT_PATH: await eventFile(pullRequestEvent) }),
      );

      expect(outputs).toEqual({ action: "", outcome: "failed" });
      expect(warning.mock.calls).toEqual([
        [
          "PR autoapprove begin failed with status 403: The OIDC token was issued to another repository.",
          { title: AUTOAPPROVE_FAILED_WARNING_TITLE },
        ],
      ]);
      expect(failed).toEqual([]);
      expect(await exists(planPath)).toBe(false);
    });

    it("rejects on any other refusal, so the step can warn about it", async () => {
      serve(
        { detail: "The OIDC token was issued to another repository." },
        403,
      );

      await expect(
        begin(jobEnv({ GITHUB_EVENT_PATH: await eventFile(pullRequestEvent) })),
      ).rejects.toThrow("PR autoapprove begin failed with status 403");
      expect(outputs).toEqual({});
    });

    it("judges nothing when Factory asks for something this version does not know", async () => {
      serve({ action: "an_action_added_later", ...assignment });

      await begin(
        jobEnv({ GITHUB_EVENT_PATH: await eventFile(pullRequestEvent) }),
      );

      expect(outputs).toEqual({ action: "skip" });
      expect(await exists(planPath)).toBe(false);
      expect(failed).toEqual([]);
    });
    it("reports the head of a hold without planning a judge run", async () => {
      serve({
        action: "hold",
        reason: "waiting_for_review",
        headSha: plan.headSha,
      });

      await begin(
        jobEnv({ GITHUB_EVENT_PATH: await eventFile(pullRequestEvent) }),
      );

      expect(outputs).toEqual({ action: "hold", head_sha: plan.headSha });
      expect(await exists(planPath)).toBe(false);
    });

    it("asks for the dispatched pull request as an explicit request", async () => {
      const { received } = serve({
        action: "skip",
        reason: "nothing_to_assess",
      });

      await begin(
        jobEnv({
          GITHUB_EVENT_NAME: "workflow_dispatch",
          GITHUB_EVENT_PATH: await eventFile({ inputs: {} }),
          AUTOAPPROVE_PR_NUMBER: "456",
          AUTOAPPROVE_MANUAL: "true",
        }),
      );

      expect(received[0]?.body).toEqual({
        repo: "acme/app",
        pr: 456,
        manual: true,
        capabilities: ["incremental"],
        invocationId: expect.stringMatching(UUID),
        run: { ...plan.run, trigger: "workflow_dispatch" },
      });
    });

    it("asks nothing when the event has no pull request", async () => {
      const { received } = serve({ action: "judge", ...assignment });

      await begin(
        jobEnv({
          GITHUB_EVENT_PATH: await eventFile({ ref: "refs/heads/dev" }),
        }),
      );

      expect(received).toEqual([]);
      expect(outputs).toEqual({ action: "skip" });
    });

    it("sends nothing from a real run that cannot prove which workflow it is", async () => {
      const { received } = serve({ action: "judge", ...assignment });

      await expect(
        begin(
          jobEnv({
            GITHUB_EVENT_PATH: await eventFile(pullRequestEvent),
            AUTOAPPROVE_DRY_RUN: "false",
          }),
        ),
      ).rejects.toMatchObject({ reason: "oidc_unavailable" });

      expect(received).toEqual([]);
      expect(await exists(planPath)).toBe(false);
    });

    it("ignores the API URL input, with a warning, and asks the CLI's host", async () => {
      const warnings: string[] = [];
      spyOn(core, "warning").mockImplementation((message) => {
        warnings.push(String(message));
      });
      const { received } = serve({ action: "skip", reason: "draft" });

      await begin(
        jobEnv({
          GITHUB_EVENT_PATH: await eventFile(pullRequestEvent),
          AUTOAPPROVE_API_BASE_URL: "https://factory.ai.evil.com",
        }),
      );

      expect(received).toHaveLength(1);
      expect(warnings).toEqual([
        expect.stringContaining("The autoapprove API URL input is ignored"),
      ]);
    });

    it("fails, sending nothing, without the Droid CLI", async () => {
      const { received } = serve({ action: "judge", ...assignment });

      await expect(
        begin(
          jobEnv({
            GITHUB_EVENT_PATH: await eventFile(pullRequestEvent),
            AUTOAPPROVE_DROID_BIN: join(dir, "no-such-droid"),
          }),
        ),
      ).rejects.toMatchObject({ reason: "droid_unavailable" });

      expect(received).toEqual([]);
      expect(await exists(planPath)).toBe(false);
    });
  });

  describe("autoapprove-assess", () => {
    it("leaves a failed result, and runs no judge, for a judge API URL that is not Factory's", async () => {
      await mkdir(join(dir, "pr-risk"));
      await writeFile(planPath, JSON.stringify(planFor()));

      await assess(
        [],
        jobEnv({
          GITHUB_WORKSPACE: dir,
          DROID_BIN: join(dir, "no-such-droid"),
          GH_TOKEN: "read-token",
          AUTOAPPROVE_JUDGE_API_BASE_URL: "https://evilfactory.ai",
        }),
      );

      expect(JSON.parse(await readFile(resultPath, "utf8"))).toEqual({
        result: { status: "failed", reason: "untrusted_api_url" },
      });
    });

    it("leaves a failed result when the plan cannot be read", async () => {
      await assess([], jobEnv({ GITHUB_WORKSPACE: dir }));

      expect(JSON.parse(await readFile(resultPath, "utf8"))).toEqual({
        result: { status: "failed", reason: "plan_unreadable" },
      });
    });

    it("starts no judge, and leaves a failed result, when this run's Droid CLI was not installed", async () => {
      await mkdir(join(dir, "pr-risk"), { recursive: true });
      await writeFile(planPath, JSON.stringify(planFor()));

      await assess(
        [],
        jobEnv({
          GITHUB_WORKSPACE: dir,
          AUTOAPPROVE_DROID_INSTALL_OUTCOME: "failure",
        }),
      );

      expect(JSON.parse(await readFile(resultPath, "utf8"))).toEqual({
        result: { status: "failed", reason: "droid_cli_unavailable" },
      });
    });

    it.each([
      ["missing", ""],
      ["relative", "droid"],
    ])(
      "refuses to fall back to PATH when install succeeded with a %s DROID_BIN",
      async (_label, droidBin) => {
        await mkdir(join(dir, "pr-risk"), { recursive: true });
        await writeFile(planPath, JSON.stringify(planFor()));

        await assess(
          [],
          jobEnv({
            GITHUB_WORKSPACE: dir,
            AUTOAPPROVE_DROID_INSTALL_OUTCOME: "success",
            DROID_BIN: droidBin,
          }),
        );

        expect(JSON.parse(await readFile(resultPath, "utf8"))).toEqual({
          result: { status: "failed", reason: "droid_cli_unavailable" },
        });
      },
    );

    it("leaves a failed result, and nothing else, when it has no token to read GitHub with", async () => {
      const plan = planFor();
      await mkdir(join(dir, "pr-risk"));
      await writeFile(planPath, JSON.stringify(plan));

      await assess(
        [],
        jobEnv({
          GITHUB_WORKSPACE: dir,
          DROID_BIN: join(dir, "no-such-droid"),
        }),
      );

      expect(JSON.parse(await readFile(resultPath, "utf8"))).toEqual({
        result: {
          status: "failed",
          reason: "github_token_missing",
          durationMs: expect.any(Number),
        },
      });
      expect((await stat(resultPath)).mode % 0o1000).toBe(0o600);
    });

    it("does not read GitHub with a GITHUB_TOKEN the job happens to hold", async () => {
      // A real run whose read-only token could not be minted: the action
      // passes an empty GH_TOKEN, and the job exports its own token.
      const plan = planFor();
      await mkdir(join(dir, "pr-risk"));
      await writeFile(
        planPath,
        JSON.stringify({ ...plan, run: { ...plan.run, dryRun: false } }),
      );

      await assess(
        [],
        jobEnv({
          GITHUB_WORKSPACE: dir,
          DROID_BIN: join(dir, "no-such-droid"),
          AUTOAPPROVE_DRY_RUN: "false",
          GH_TOKEN: "",
          GITHUB_TOKEN: "workflow-token",
        }),
      );

      expect(JSON.parse(await readFile(resultPath, "utf8"))).toMatchObject({
        result: { status: "failed", reason: "github_token_missing" },
      });
    });

    describe("offline", () => {
      let work = "";
      let checkoutDir = "";
      let judgePath = "";
      let droidPath = "";
      let baseSha = "";
      let headSha = "";

      beforeAll(async () => {
        work = await realpath(
          await mkdtemp(join(tmpdir(), "pr-autoapprove-offline-test-")),
        );
        checkoutDir = await createOriginAndCheckout(work);
        await writeFile(join(checkoutDir, "app.ts"), "export const old = 1;\n");
        baseSha = await commit(checkoutDir, "base");
        await writeFile(
          join(checkoutDir, "app.ts"),
          "export const next = 1;\n",
        );
        headSha = await commit(checkoutDir, "head");
        await git(
          checkoutDir,
          "push",
          "-q",
          "origin",
          `${baseSha}:refs/heads/dev`,
          `${headSha}:refs/pull/123/head`,
        );
        judgePath = join(work, "judge.json");
        await writeFile(
          judgePath,
          JSON.stringify({ ...judge, timeoutSeconds: 30 }),
        );
        // A stand-in for the Droid CLI: it knows its version and gives one
        // valid answer.
        await mkdir(join(work, "bin"));
        droidPath = join(work, "bin", "droid-stub");
        await writeFile(
          droidPath,
          `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 9.9.9; exit 0; fi\ncat <<'JSON'\n${execSummary(validVerdict)}\nJSON\n`,
          { mode: 0o755 },
        );
      });

      afterAll(async () => {
        await rm(work, { recursive: true, force: true });
      });

      async function judgeOffline(
        droidBinary: string,
        path = process.env.PATH,
        overrides: Record<string, string> = {},
      ): Promise<unknown> {
        spyOn(
          pullRequestAutoapprove,
          "fetchPullRequestAutoapproveSummary",
        ).mockResolvedValue({
          headSha,
          baseSha,
          pullRequest: planFor().pullRequest,
        });
        const out = join(dir, "out");
        const options = {
          judge: judgePath,
          repo: "acme/app",
          pr: "123",
          "repo-dir": checkoutDir,
          out,
          "droid-binary": droidBinary,
          ...overrides,
        };
        await assess(
          Object.entries(options).flatMap(([name, value]) => [
            `--${name}`,
            value,
          ]),
          {
            PATH: path,
            HOME: process.env.HOME,
            GH_TOKEN: "read-token",
            FACTORY_API_KEY: "factory-key",
          },
        );
        return JSON.parse(
          await readFile(join(out, "autoapprove-result.json"), "utf8"),
        );
      }

      const judged = {
        droidCliVersion: "9.9.9",
        result: { status: "judged" },
      };

      it("rejects a malformed prior level even if a boolean verdict is present", async () => {
        const prior = join(dir, "prior.json");
        await writeFile(
          prior,
          JSON.stringify({
            baseSha,
            headSha: baseSha,
            verdict: false,
            level: "hgh",
            brief: "Prior",
            details: "Evidence",
          }),
        );

        await expect(
          judgeOffline(droidPath, process.env.PATH, { prior }),
        ).rejects.toMatchObject({
          reason: "prior_file_invalid",
        });
      });

      it("shows a prior direct level and verifies cited checks even with a stray false verdict", async () => {
        const prior = join(dir, "prior.json");
        const direct = join(dir, "judge.json");
        await writeFile(
          direct,
          JSON.stringify({ ...judge, verdictField: "omitted", scores: {} }),
        );
        await writeFile(
          prior,
          JSON.stringify({
            baseSha,
            headSha: baseSha,
            level: "high",
            brief: "- Missing test.",
            details: "Needs coverage.",
            concerns: [{ id: "c1", text: "Missing test." }],
          }),
        );
        const verdict = {
          level: "low",
          brief: "- Checked.",
          details: "See app.ts.",
          resolvedConcerns: [{ concern: "c1", evidence: "Checked app.ts." }],
          checks: [
            {
              command: "grep -q never evidence/head/app.ts",
              exitCode: 0,
              covers: ["app.ts"],
            },
          ],
        };
        const droid = join(dir, "droid");
        await writeFile(
          droid,
          [
            "#!/bin/sh",
            'if [ "$1" = "--version" ]; then echo 9.9.9; exit 0; fi',
            `grep -q '"level": "high"' .factory/skills/pr-risk-judge/SKILL.md || exit 2`,
            `printf '%s' '${execSummary({ ...verdict, verdict: false })}'`,
          ].join("\n"),
          { mode: 0o755 },
        );

        expect(
          await judgeOffline(droid, process.env.PATH, { judge: direct, prior }),
        ).toMatchObject({
          result: {
            status: "judged",
            mode: "incremental",
            verdict,
            checkRuns: [{ index: 0, outcome: "ran", exitCode: 1 }],
          },
        });
      }, 30_000);

      it("finds a judge binary given relative to where the command was run, though the judge runs elsewhere", async () => {
        const relativePath = relative(process.cwd(), droidPath);
        expect(isAbsolute(relativePath)).toBe(false);

        expect(await judgeOffline(relativePath)).toMatchObject(judged);
      }, 30_000);

      it("runs an absolute judge binary as given, and leaves a bare name to PATH", async () => {
        expect(await judgeOffline(droidPath)).toMatchObject(judged);
        expect(
          await judgeOffline(
            "droid-stub",
            `${join(work, "bin")}:${process.env.PATH}`,
          ),
        ).toMatchObject(judged);
      }, 30_000);
      it("leaves the git configuration of the clone it judges as it found it", async () => {
        const key = "http.https://github.com/.extraheader";
        const header = "AUTHORIZATION: basic bWluZQ==";
        await git(checkoutDir, "config", key, header);
        try {
          expect(await judgeOffline(droidPath)).toMatchObject(judged);

          expect(await git(checkoutDir, "config", key)).toBe(header);
        } finally {
          await git(checkoutDir, "config", "--unset-all", key).catch(
            () => undefined,
          );
        }
      }, 30_000);
    });

    it("rejects an offline run that does not say what to judge", async () => {
      await expect(
        assess(["--repo", "acme/app"], jobEnv()),
      ).rejects.toMatchObject({ reason: "usage" });
      await expect(
        assess(
          ["--judge", "judge.json", "--repo", "acme", "--pr", "1"],
          jobEnv(),
        ),
      ).rejects.toMatchObject({ reason: "usage" });
      expect(await exists(resultPath)).toBe(false);
    });
  });

  describe("autoapprove-settle", () => {
    const plan = planFor();
    const judged = {
      droidCliVersion: "1.2.3",
      result: {
        status: "judged",
        baseSha: plan.baseSha,
        judgeSha256: judge.sha256,
        snapshotHash: "f".repeat(64),
        listedFiles: 1,
        attempts: [{ sessionId: "s1", valid: true, durationMs: 12 }],
        durationMs: 34,
        verdict: validVerdict,
      },
    };

    beforeEach(async () => {
      await mkdir(join(dir, "pr-risk"));
      await writeFile(planPath, JSON.stringify(plan));
    });

    it("hands Factory the judged head and reports the outcome it published", async () => {
      const { received } = serve({
        status: "published",
        outcome: "approve",
        publication: {
          comment: { action: "created" },
          approval: { action: "approved" },
        },
      });
      await writeFile(resultPath, JSON.stringify(judged));

      await settle(jobEnv());

      expect(received).toHaveLength(1);
      expect(received[0]?.path).toBe("/api/internal/pr-risk/settle");
      expect(received[0]?.headers.get("authorization")).toBe(
        "Bearer factory-key",
      );
      expect(received[0]?.body).toEqual({
        repo: "acme/app",
        pr: 123,
        headSha: plan.headSha,
        run: { ...plan.run, droidCliVersion: "1.2.3" },
        result: judged.result,
      });
      expect(outputs).toEqual({ outcome: "approve" });
      expect(failed).toEqual([]);
    });

    it("hands Factory a direct risk level without a boolean or scores", async () => {
      const { received } = serve({
        status: "published",
        outcome: "doNotApprove",
      });
      const verdict = {
        level: "high",
        brief: "- Changes behavior.",
        details: "Review needed.",
      };
      await writeFile(
        resultPath,
        JSON.stringify({ ...judged, result: { ...judged.result, verdict } }),
      );

      await settle(jobEnv());

      expect(received).toHaveLength(1);
      expect(received[0]?.path).toBe("/api/internal/pr-risk/settle");
      const sent = (received[0]?.body as { result: { verdict: unknown } })
        .result.verdict;
      expect(sent).toStrictEqual(verdict);
    });
    it("hands back the lease token begin passed on", async () => {
      const { received } = serve({ status: "published", outcome: "approve" });
      await writeFile(resultPath, JSON.stringify(judged));

      await settle(
        jobEnv({ AUTOAPPROVE_LEASE_TOKEN: "test-lease-placeholder" }),
      );

      expect(received[0]?.body).toEqual({
        repo: "acme/app",
        pr: 123,
        headSha: plan.headSha,
        leaseToken: "test-lease-placeholder",
        run: { ...plan.run, droidCliVersion: "1.2.3" },
        result: judged.result,
      });
    });

    it("sends settle through the CLI's host, whatever AUTOAPPROVE_API_BASE_URL says", async () => {
      const { received } = serve({ status: "published", outcome: "approve" });
      await writeFile(resultPath, JSON.stringify(judged));

      await settle(
        jobEnv({ AUTOAPPROVE_API_BASE_URL: "https://factory.ai.evil.com" }),
      );

      expect(received).toHaveLength(1);
    });

    it("sends no lease token when begin passed none on", async () => {
      const { received } = serve({ status: "published", outcome: "approve" });
      await writeFile(resultPath, JSON.stringify(judged));

      await settle(jobEnv({ AUTOAPPROVE_LEASE_TOKEN: "" }));

      expect(received[0]?.body).not.toHaveProperty("leaseToken");
    });

    it("settles a run that left no result as a failure, and warns without failing the step", async () => {
      const warning = spyOn(core, "warning").mockImplementation(() => {});
      const { received } = serve({
        status: "published",
        outcome: "unavailable",
      });

      await settle(jobEnv());

      expect(received[0]?.body).toEqual({
        repo: "acme/app",
        pr: 123,
        headSha: plan.headSha,
        run: plan.run,
        result: { status: "failed", reason: "runner_died" },
      });
      expect(outputs).toEqual({ outcome: "unavailable" });
      expect(warning.mock.calls).toEqual([
        [
          `PR autoapprove is unavailable for ${plan.headSha} (runner_died).`,
          { title: AUTOAPPROVE_UNAVAILABLE_WARNING_TITLE },
        ],
      ]);
      expect(failed).toEqual([]);
    });

    describe("in a cancelled job", () => {
      const cancelledEnv = (overrides: NodeJS.ProcessEnv = {}) =>
        jobEnv({ AUTOAPPROVE_JOB_STATUS: "cancelled", ...overrides });

      it("never reports a verdict, even an approving one the judge finished before the cancellation", async () => {
        const warning = spyOn(core, "warning").mockImplementation(() => {});
        const { received } = serve({
          status: "published",
          outcome: "unavailable",
          publication: { approval: { action: "dismissed" } },
        });
        await writeFile(resultPath, JSON.stringify(judged));

        await settle(cancelledEnv({ AUTOAPPROVE_LEASE_TOKEN: "test-lease" }));

        expect(received).toHaveLength(1);
        expect(received[0]?.body).toEqual({
          repo: "acme/app",
          pr: 123,
          headSha: plan.headSha,
          leaseToken: "test-lease",
          run: plan.run,
          result: { status: "failed", reason: "cancelled" },
        });
        expect(JSON.stringify(received[0]?.body)).not.toContain("verdict");
        expect(outputs).toEqual({ outcome: "unavailable" });
        expect(warning.mock.calls).toEqual([
          [
            `PR autoapprove is unavailable for ${plan.headSha} (cancelled).`,
            { title: AUTOAPPROVE_UNAVAILABLE_WARNING_TITLE },
          ],
        ]);
        expect(failed).toEqual([]);
      });

      it("reports cancelled, not a dead runner, when the judge left nothing", async () => {
        const { received } = serve({
          status: "published",
          outcome: "unavailable",
        });

        await settle(cancelledEnv());

        expect(received[0]?.body).toMatchObject({
          result: { status: "failed", reason: "cancelled" },
        });
      });

      // Factory decides who owns the head: the cancelled run only names the
      // head and lease it began with, and claims nothing when it is refused.
      it.each([
        [
          "the pull request moved to a newer head",
          { status: "stale_head", headSha: "e".repeat(40) },
          "stale_head",
        ],
        [
          "a newer run holds the head",
          { status: "skipped", reason: "superseded" },
          "skipped",
        ],
      ])(
        "publishes nothing and claims no outcome when %s",
        async (_name, response, outcome) => {
          const warning = spyOn(core, "warning").mockImplementation(() => {});
          const { received } = serve(response);
          await writeFile(resultPath, JSON.stringify(judged));

          await settle(cancelledEnv({ AUTOAPPROVE_LEASE_TOKEN: "test-lease" }));

          expect(received[0]?.body).toMatchObject({
            headSha: plan.headSha,
            leaseToken: "test-lease",
            result: { status: "failed", reason: "cancelled" },
          });
          expect(outputs).toEqual({ outcome });
          expect(warning).not.toHaveBeenCalled();
          expect(failed).toEqual([]);
        },
      );

      it.each(["success", "failure", ""])(
        "reports the verdict as usual when the job status is %p",
        async (status) => {
          const { received } = serve({
            status: "published",
            outcome: "approve",
          });
          await writeFile(resultPath, JSON.stringify(judged));

          await settle(jobEnv({ AUTOAPPROVE_JOB_STATUS: status }));

          expect(received[0]?.body).toMatchObject({ result: judged.result });
        },
      );
    });

    it("warns and passes when the result cannot be reported", async () => {
      const warning = spyOn(core, "warning").mockImplementation(() => {});
      serve({ detail: "Factory is down." }, 500);
      await writeFile(resultPath, JSON.stringify(judged));

      await settleStep(jobEnv());

      expect(outputs).toEqual({ outcome: "failed" });
      expect(warning.mock.calls).toEqual([
        [
          "PR autoapprove settle failed with status 500: Factory is down.",
          { title: AUTOAPPROVE_UNREPORTED_WARNING_TITLE },
        ],
      ]);
      expect(failed).toEqual([]);
    });

    it("leaves a head that moved on to the run for the newer head", async () => {
      serve({ status: "stale_head", headSha: "e".repeat(40) });
      await writeFile(resultPath, JSON.stringify(judged));

      await settle(jobEnv());

      expect(outputs).toEqual({ outcome: "stale_head" });
      expect(failed).toEqual([]);
    });
    it("passes with a notice when Factory takes the report and publishes nothing", async () => {
      const notice = spyOn(core, "notice").mockImplementation(() => {});
      serve({ status: "skipped", reason: "not_enabled" });

      await settle(jobEnv());

      expect(outputs).toEqual({ outcome: "skipped" });
      expect(failed).toEqual([]);
      expect(notice).toHaveBeenCalledWith(
        `Factory published nothing for ${plan.headSha} (not_enabled).`,
      );
    });

    it("claims no outcome when Factory answers with a status this version does not know", async () => {
      serve({ status: "a_status_added_later", outcome: "approve" });
      await writeFile(resultPath, JSON.stringify(judged));

      await settle(jobEnv());

      expect(outputs).toEqual({ outcome: "unknown" });
      expect(failed).toEqual([]);
    });
  });
});
