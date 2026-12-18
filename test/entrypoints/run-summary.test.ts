import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  spyOn,
} from "bun:test";
import * as core from "@actions/core";
import {
  access,
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";
import {
  buildDroidRunOutput,
  DroidRunOutputV2Schema,
} from "../../src/core/run-output";
import {
  main as runSummaryMain,
  run as runSummary,
} from "../../src/entrypoints/run-summary";
import type { AutoapproveResultFile } from "../../src/core/autoapprove/types";

const root = join(import.meta.dir, "../..");
const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

describe("DroidRunOutputV2 builder", () => {
  const fixedNow = () => new Date("2026-12-12T04:00:00.000Z");

  it("builds a full review + standalone autoapprove summary with zero prose leakage", () => {
    const autoapproveResult: AutoapproveResultFile = {
      droidCliVersion: "1.33.0",
      result: {
        status: "judged",
        baseSha: "b".repeat(40),
        judgeSha256: "c".repeat(64),
        snapshotHash: "d".repeat(64),
        listedFiles: 4,
        attempts: [{ sessionId: "sess_judge_123456", valid: true }],
        durationMs: 42150,
        verdict: {
          verdict: true,
          brief: "SECRET_PROSE_BRIEF_SHOULD_NOT_APPEAR",
          details: "SECRET_PROSE_DETAILS_SHOULD_NOT_APPEAR",
          scores: { risk: 2, confidence: 4 },
        },
      },
    };

    const output = buildDroidRunOutput({
      env: {
        GITHUB_REPOSITORY: "owner/repo",
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_ACTION: "opened",
        GITHUB_RUN_ID: "1234567890",
        GITHUB_RUN_ATTEMPT: "1",
        SUMMARY_PR_NUMBER: "123",
        SUMMARY_HEAD_SHA: "a".repeat(40),
        SUMMARY_BASE_SHA: "b".repeat(40),
        SUMMARY_RUN_INPUT: "auto",
        SUMMARY_RUN_CAPABILITIES: "review,autoapprove",
        SUMMARY_AUTOMATIC_APPROVE: "true",
        SUMMARY_AUTOAPPROVE_MANUAL: "false",
        SUMMARY_RUN_REASON:
          "auto, pull_request opened: review per config, then autoapprove",
        SUMMARY_RUN_CODE_REVIEW: "true",
        SUMMARY_REVIEW_HEAD_SHA: "a".repeat(40),
        SUMMARY_REVIEW_BASE_SHA: "b".repeat(40),
        SUMMARY_REVIEW_SECURITY_ONLY: "false",
        SUMMARY_REVIEW_INCREMENTAL_BASE_SHA: "",
        SUMMARY_REVIEW_SKIPPED: "false",
        SUMMARY_REVIEW_POSTED: "true",
        SUMMARY_REVIEW_CLI_VERSION: "1.33.0",
        SUMMARY_PASS1_CONCLUSION: "success",
        SUMMARY_PASS1_SESSION_ID: "sess_pass1_111111",
        SUMMARY_VALIDATOR_CONCLUSION: "success",
        SUMMARY_VALIDATOR_SESSION_ID: "sess_pass2_999999",
        SUMMARY_AUTOAPPROVE_BEGIN_ACTION: "judge",
        SUMMARY_AUTOAPPROVE_OUTCOME: "approve",
        SUMMARY_AUTOAPPROVE_HEAD_SHA: "a".repeat(40),
        SUMMARY_AUTOAPPROVE_BASE_SHA: "b".repeat(40),
        SUMMARY_AUTOAPPROVE_DRY_RUN: "false",
      },
      autoapproveResult,
      now: fixedNow,
    });

    expect(DroidRunOutputV2Schema.parse(output)).toEqual({
      schemaVersion: 2,
      recordedAt: "2026-12-12T04:00:00.000Z",
      github: {
        repository: "owner/repo",
        prNumber: 123,
        eventName: "pull_request",
        eventAction: "opened",
        runId: "1234567890",
        runAttempt: "1",
        headSha: "a".repeat(40),
        baseSha: "b".repeat(40),
      },
      plan: {
        runInput: "auto",
        capabilities: ["review", "autoapprove"],
        automaticApprove: true,
        autoapproveManual: false,
        reason:
          "auto, pull_request opened: review per config, then autoapprove",
      },
      review: {
        ran: true,
        headSha: "a".repeat(40),
        baseSha: "b".repeat(40),
        securityOnly: false,
        incremental: false,
        incrementalBaseSha: null,
        skipped: false,
        posted: true,
        cliVersion: "1.33.0",
        pass1Conclusion: "success",
        pass1SessionId: "sess_pass1_111111",
        validatorConclusion: "success",
        validatorSessionId: "sess_pass2_999999",
      },
      autoapprove: {
        ran: true,
        beginAction: "judge",
        outcome: "approve",
        headSha: "a".repeat(40),
        baseSha: "b".repeat(40),
        cliVersion: "1.33.0",
        dryRun: false,
        status: "judged",
        failureReason: null,
        attemptCount: 1,
        judgeSessionIds: ["sess_judge_123456"],
        durationMs: 42150,
        verdictApproved: true,
        scores: { risk: 2, confidence: 4 },
      },
    });
    const serialized = JSON.stringify(output);
    expect(serialized).not.toContain("SECRET_PROSE_BRIEF");
    expect(serialized).not.toContain("SECRET_PROSE_DETAILS");
  });

  it("accepts deprecated SUMMARY_RISK_* env vars and maps legacy risk capability to autoapprove", () => {
    const output = buildDroidRunOutput({
      env: {
        GITHUB_REPOSITORY: "owner/repo",
        SUMMARY_RUN_CAPABILITIES: "review,risk",
        SUMMARY_AUTOMATIC_RISK: "true",
        SUMMARY_RISK_MANUAL: "true",
        SUMMARY_RISK_BEGIN_ACTION: "judge",
        SUMMARY_RISK_OUTCOME: "approve",
        SUMMARY_RISK_HEAD_SHA: "a".repeat(40),
        SUMMARY_RISK_BASE_SHA: "b".repeat(40),
        SUMMARY_RISK_DRY_RUN: "true",
      },
      now: fixedNow,
    });

    expect(output.plan).toMatchObject({
      capabilities: ["review", "autoapprove"],
      automaticApprove: true,
      autoapproveManual: true,
    });
    expect(output.autoapprove).toMatchObject({
      ran: true,
      beginAction: "judge",
      outcome: "approve",
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
      dryRun: true,
    });
  });

  it("handles whitespace-padded legacy flags when canonical values are empty and rejects prototype-key capabilities", () => {
    const output = buildDroidRunOutput({
      env: {
        GITHUB_REPOSITORY: "owner/repo",
        SUMMARY_RUN_CAPABILITIES: "review,constructor,__proto__,risk",
        SUMMARY_AUTOMATIC_APPROVE: "",
        SUMMARY_RISK_ASSESSMENT: " true ",
        SUMMARY_AUTOAPPROVE_MANUAL: "",
        SUMMARY_RISK_MANUAL: " TRUE ",
        SUMMARY_AUTOAPPROVE_DRY_RUN: "",
        SUMMARY_RISK_DRY_RUN: " true ",
      },
      now: fixedNow,
    });

    expect(output.schemaVersion).toBe(2);
    expect(output.plan).toMatchObject({
      capabilities: ["review", "autoapprove"],
      automaticApprove: true,
      autoapproveManual: true,
    });
    expect(output.autoapprove.dryRun).toBe(true);
    expect(
      DroidRunOutputV2Schema.safeParse({ ...output, schemaVersion: 1 }).success,
    ).toBe(false);
  });

  it("lets explicit canonical false override deprecated boolean aliases and defaults manual on workflow_dispatch", () => {
    const canonicalFalse = buildDroidRunOutput({
      env: {
        GITHUB_REPOSITORY: "owner/repo",
        GITHUB_EVENT_NAME: "workflow_dispatch",
        SUMMARY_AUTOMATIC_APPROVE: "false",
        SUMMARY_AUTOMATIC_RISK: "true",
        SUMMARY_RISK_ASSESSMENT: "true",
        SUMMARY_AUTOAPPROVE_MANUAL: "false",
        SUMMARY_RISK_MANUAL: "true",
        SUMMARY_AUTOAPPROVE_DRY_RUN: "false",
        SUMMARY_RISK_DRY_RUN: "true",
      },
      now: fixedNow,
    });
    expect(canonicalFalse.plan).toMatchObject({
      automaticApprove: false,
      autoapproveManual: false,
    });
    expect(canonicalFalse.autoapprove.dryRun).toBe(false);

    const dispatchDefault = buildDroidRunOutput({
      env: {
        GITHUB_REPOSITORY: "owner/repo",
        GITHUB_EVENT_NAME: "workflow_dispatch",
        SUMMARY_AUTOAPPROVE_MANUAL: "",
        SUMMARY_RISK_MANUAL: "",
      },
      now: fixedNow,
    });
    expect(dispatchDefault.plan.autoapproveManual).toBe(true);
  });

  it("pairs autoapprove verdict with the judged base SHA when review and autoapprove base SHAs differ", () => {
    const reviewBase = "1".repeat(40);
    const judgedBase = "2".repeat(40);
    const head = "a".repeat(40);

    const output = buildDroidRunOutput({
      env: {
        GITHUB_REPOSITORY: "owner/repo",
        SUMMARY_HEAD_SHA: head,
        SUMMARY_BASE_SHA: reviewBase,
        SUMMARY_RUN_CODE_REVIEW: "true",
        SUMMARY_REVIEW_HEAD_SHA: head,
        SUMMARY_REVIEW_BASE_SHA: reviewBase,
        SUMMARY_REVIEW_POSTED: "true",
        SUMMARY_AUTOAPPROVE_BEGIN_ACTION: "judge",
        SUMMARY_AUTOAPPROVE_OUTCOME: "approve",
        SUMMARY_AUTOAPPROVE_HEAD_SHA: head,
      },
      autoapproveResult: {
        droidCliVersion: "1.33.0",
        result: {
          status: "judged",
          baseSha: judgedBase,
          judgeSha256: "c".repeat(64),
          snapshotHash: "d".repeat(64),
          listedFiles: 2,
          attempts: [{ sessionId: "sess_autoapprove_base_123", valid: true }],
          durationMs: 2500,
          verdict: {
            verdict: true,
            brief: "ok",
            details: "ok",
            scores: { risk: 1 },
          },
        },
      },
      now: fixedNow,
    });

    expect(output.autoapprove.baseSha).toBe(judgedBase);
    expect(output.github.baseSha).toBe(judgedBase);
    expect(output.review.baseSha).toBe(reviewBase);
  });

  it("handles review-only, non-review command, omitted verdict, and failed autoapprove runs", () => {
    const reviewOnly = buildDroidRunOutput({
      env: {
        GITHUB_REPOSITORY: "owner/repo",
        SUMMARY_RUN_INPUT: "review",
        SUMMARY_RUN_CAPABILITIES: "review",
        SUMMARY_RUN_CODE_REVIEW: "true",
        SUMMARY_REVIEW_INCREMENTAL_BASE_SHA: "e".repeat(40),
        SUMMARY_PASS1_CONCLUSION: "success",
        SUMMARY_PASS1_SESSION_ID: "not valid id!",
      },
      now: fixedNow,
    });
    expect(reviewOnly.review).toMatchObject({
      ran: true,
      incremental: true,
      incrementalBaseSha: "e".repeat(40),
      pass1SessionId: null,
    });
    expect(reviewOnly.autoapprove).toMatchObject({
      ran: false,
      status: null,
      scores: {},
    });

    const nonReviewCommand = buildDroidRunOutput({
      env: {
        SUMMARY_RUN_CODE_REVIEW: "false",
        SUMMARY_PASS1_CONCLUSION: "success",
        SUMMARY_PASS1_SESSION_ID: "sess_fix_12345678",
      },
      now: fixedNow,
    });
    expect(nonReviewCommand.review.ran).toBe(false);
    expect(nonReviewCommand.review.pass1Conclusion).toBeNull();
    expect(nonReviewCommand.review.pass1SessionId).toBeNull();

    const omittedVerdict = buildDroidRunOutput({
      env: { SUMMARY_AUTOAPPROVE_BEGIN_ACTION: "judge" },
      autoapproveResult: {
        result: {
          status: "judged",
          baseSha: "b".repeat(40),
          judgeSha256: "c".repeat(64),
          snapshotHash: "d".repeat(64),
          listedFiles: 1,
          attempts: [{ sessionId: "sess_autoapprove_123456", valid: true }],
          durationMs: 1000,
          verdict: { brief: "- Ok", details: "Ok", scores: { risk: 1 } },
        },
      },
      now: fixedNow,
    });
    expect(omittedVerdict.autoapprove.verdictApproved).toBeNull();
    expect(omittedVerdict.autoapprove.scores).toEqual({ risk: 1 });

    const failedAutoapprove = buildDroidRunOutput({
      env: {
        SUMMARY_AUTOAPPROVE_BEGIN_ACTION: "judge",
        SUMMARY_AUTOAPPROVE_OUTCOME: "unavailable",
      },
      autoapproveResult: {
        result: {
          status: "failed",
          reason: "judge_timeout",
          attempts: [{ sessionId: "sess_timeout_123", valid: false }],
          durationMs: 90000,
        },
      },
      now: fixedNow,
    });
    expect(failedAutoapprove.autoapprove).toMatchObject({
      ran: true,
      status: "failed",
      failureReason: "judge_timeout",
      attemptCount: 1,
      judgeSessionIds: ["sess_timeout_123"],
      verdictApproved: null,
      scores: {},
    });
  });
});

describe("run-summary entrypoint", () => {
  let workDir = "";
  const spies: Array<{ mockRestore(): void }> = [];

  afterEach(async () => {
    while (spies.length > 0) spies.pop()?.mockRestore();
    if (workDir) {
      await rm(workDir, { recursive: true, force: true });
      workDir = "";
    }
  });

  it("writes 0600 droid-run-output.json, sets run_output_path, and never calls fetch", async () => {
    workDir = await mkdtemp(join(tmpdir(), "run-summary-entry-"));
    const resultPath = join(workDir, "pr-risk", "result.json");
    await mkdir(dirname(resultPath), { recursive: true });
    await writeFile(
      resultPath,
      JSON.stringify({
        droidCliVersion: "1.33.0",
        result: {
          status: "judged",
          baseSha: "b".repeat(40),
          judgeSha256: "c".repeat(64),
          snapshotHash: "d".repeat(64),
          listedFiles: 1,
          attempts: [{ sessionId: "sess_judge_123456", valid: true }],
          durationMs: 500,
          verdict: {
            verdict: true,
            brief: "NEVER_LEAK",
            details: "NEVER_LEAK",
            scores: { risk: 1 },
          },
        },
      }),
    );

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (() => {
      throw new Error("NETWORK_FORBIDDEN");
    }) as unknown as typeof fetch;
    const setOutput = spyOn(core, "setOutput").mockImplementation(() => {});
    spies.push(setOutput);
    try {
      const res = await runSummary({
        RUNNER_TEMP: workDir,
        GITHUB_REPOSITORY: "owner/repo",
        SUMMARY_RUN_CAPABILITIES: "review,autoapprove",
        SUMMARY_AUTOAPPROVE_BEGIN_ACTION: "judge",
        SUMMARY_AUTOAPPROVE_OUTCOME: "approve",
        AUTOAPPROVE_RESULT_PATH: resultPath,
      });
      expect(res).not.toBeNull();
      const expectedPath = join(workDir, "droid-run-output.json");
      expect(res!.path).toBe(expectedPath);
      expect(setOutput).toHaveBeenCalledWith("run_output_path", expectedPath);
      expect((await stat(expectedPath)).mode & 0o777).toBe(0o600);
      const written = JSON.parse(await readFile(expectedPath, "utf8"));
      expect(written.schemaVersion).toBe(2);
      expect(written.autoapprove.cliVersion).toBe("1.33.0");
      expect(written.autoapprove.judgeSessionIds).toEqual([
        "sess_judge_123456",
      ]);
      expect(written.autoapprove.scores).toEqual({ risk: 1 });
      expect(JSON.stringify(written)).not.toContain("NEVER_LEAK");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it.each([
    [undefined, "runner_died"],
    ["{", "result_unreadable"],
    ["{}", "result_unreadable"],
  ])("reports a judge result of %p as %s", async (raw, failureReason) => {
    workDir = await mkdtemp(join(tmpdir(), "run-summary-failure-"));
    const path = join(workDir, "result.json");
    if (raw !== undefined) await writeFile(path, raw);
    const summary = await runSummary({
      RUNNER_TEMP: workDir,
      SUMMARY_AUTOAPPROVE_BEGIN_ACTION: "judge",
      AUTOAPPROVE_RESULT_PATH: path,
    });

    expect(summary?.output.autoapprove).toMatchObject({
      status: "failed",
      failureReason,
    });
  });

  it("ignores stale autoapprove files on review-only or skipped-autoapprove runs", async () => {
    workDir = await mkdtemp(join(tmpdir(), "run-summary-stale-"));
    const resultPath = join(workDir, "pr-risk", "result.json");
    await mkdir(dirname(resultPath), { recursive: true });
    await writeFile(
      resultPath,
      JSON.stringify({
        result: {
          status: "judged",
          baseSha: "b".repeat(40),
          judgeSha256: "c".repeat(64),
          snapshotHash: "d".repeat(64),
          listedFiles: 1,
          attempts: [{ sessionId: "stale_sess_12345", valid: true }],
          durationMs: 500,
          verdict: {
            verdict: true,
            brief: "x",
            details: "y",
            scores: { risk: 5 },
          },
        },
      }),
    );

    const setOutput = spyOn(core, "setOutput").mockImplementation(() => {});
    spies.push(setOutput);
    const res = await runSummary({
      RUNNER_TEMP: workDir,
      SUMMARY_RUN_CAPABILITIES: "review",
      SUMMARY_AUTOAPPROVE_BEGIN_ACTION: "",
      AUTOAPPROVE_RESULT_PATH: resultPath,
    });
    expect(res!.output.autoapprove.ran).toBe(false);
    expect(res!.output.autoapprove.judgeSessionIds).toEqual([]);
    expect(res!.output.autoapprove.scores).toEqual({});
  });

  it("warns and succeeds non-fatally when RUNNER_TEMP is missing or target path fails", async () => {
    const warnings: string[] = [];
    spies.push(
      spyOn(core, "warning").mockImplementation((msg) => {
        warnings.push(String(msg));
      }),
    );
    spies.push(spyOn(core, "setOutput").mockImplementation(() => {}));

    await runSummaryMain({});
    expect(warnings.some((msg) => msg.includes("RUNNER_TEMP"))).toBe(true);

    workDir = await mkdtemp(join(tmpdir(), "run-summary-err-"));
    const blocker = join(workDir, "not-a-dir");
    await writeFile(blocker, "file");
    await runSummaryMain({
      RUN_OUTPUT_PATH: join(blocker, "child", "droid-run-output.json"),
    });
    expect(warnings.some((msg) => msg.includes("non-fatal"))).toBe(true);
  });
});

describe("action.yml frozen run_summary step wrapper", () => {
  type Step = {
    id?: string;
    shell: string;
    run: string;
    env: Record<string, string>;
  };
  let dir = "";
  let poisonedPath = "";
  let sentinel = "";
  let step: Step;
  let bindings: Record<string, string> = {};
  let frozenDir = "";

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "run-summary-wrapper-"));
    const steps: Step[] = parse(
      await readFile(join(root, "action.yml"), "utf8"),
    ).runs.steps;
    const found = steps.find((candidate) => candidate.id === "run_summary");
    if (!found) throw new Error("action.yml has no step with id run_summary");
    step = found;

    sentinel = join(dir, "untrusted-ran");
    poisonedPath = join(dir, "poisoned-bin");
    await mkdir(poisonedPath);
    for (const name of ["bun", "env", "sha256sum", "shasum"]) {
      const path = join(poisonedPath, name);
      await writeFile(
        path,
        `#!/bin/sh\necho ${name} > '${sentinel}'\nexit 98\n`,
      );
      await chmod(path, 0o700);
    }

    const helper = pathToFileURL(
      join(root, "src", "prepare", "review-runtime.ts"),
    ).href;
    const freeze = Bun.spawn(
      [
        process.execPath,
        "--config=/dev/null",
        "--env-file=/dev/null",
        "--eval",
        `const { freezeReviewRuntime } = await import(${JSON.stringify(helper)}); console.log("__FROZEN__" + JSON.stringify(await freezeReviewRuntime(["run_summary"])));`,
      ],
      { cwd: dir, env: { PATH: "/usr/bin:/bin" }, stdout: "pipe" },
    );
    const line = (await new Response(freeze.stdout).text())
      .split("\n")
      .find((candidate) => candidate.startsWith("__FROZEN__"));
    if (!line) throw new Error("Could not freeze run_summary");
    const frozen: Record<string, string> = JSON.parse(
      line.slice("__FROZEN__".length),
    );
    frozenDir = dirname(frozen.review_run_summary_publisher_path!);
    bindings = {
      TRUSTED_TAIL_PATH: frozen.review_run_summary_publisher_path!,
      TRUSTED_TAIL_SHA256: frozen.review_run_summary_publisher_sha256!,
      TRUSTED_RUNTIME_PATH: frozen.review_runtime_path!,
      TRUSTED_RUNTIME_SHA256: frozen.review_runtime_sha256!,
    };
  });

  afterEach(async () => {
    await rm(sentinel, { force: true });
  });

  afterAll(async () => {
    for (const path of [dir, frozenDir]) {
      if (path) await rm(path, { recursive: true, force: true });
    }
  });

  async function runWrapper(env: Record<string, string>) {
    const script = join(await mkdtemp(join(dir, "step-")), "step.sh");
    await writeFile(script, step.run);
    const cleared = Object.fromEntries(
      Object.entries(step.env).filter(([, value]) => value === ""),
    );
    const child = Bun.spawn([...step.shell.split(" ").slice(0, -1), script], {
      cwd: dir,
      env: { ...cleared, PATH: poisonedPath, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { stdout, stderr, exit };
  }

  it("writes droid-run-output.json through the frozen bundle under a poisoned PATH", async () => {
    const work = await mkdtemp(join(dir, "work-"));
    const outputFile = join(work, "github-output");
    await writeFile(outputFile, "");

    const result = await runWrapper({
      ...bindings,
      RUNNER_TEMP: work,
      GITHUB_OUTPUT: outputFile,
      GITHUB_REPOSITORY: "acme/app",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_ACTION: "opened",
      SUMMARY_PR_NUMBER: "42",
      SUMMARY_RUN_INPUT: "all",
      SUMMARY_RUN_CAPABILITIES: "review,autoapprove",
      // Ambient secrets must never leak into droid-run-output.json.
      FACTORY_API_KEY: "super-secret-factory-key",
      GITHUB_TOKEN: "super-secret-gh-token",
    });

    expect({ exit: result.exit, stderr: result.stderr }).toEqual({
      exit: 0,
      stderr: "",
    });
    expect(await exists(sentinel)).toBe(false);
    const runOutputPath = join(work, "droid-run-output.json");
    expect(await exists(runOutputPath)).toBe(true);
    expect((await stat(runOutputPath)).mode & 0o777).toBe(0o600);
    const raw = await readFile(runOutputPath, "utf8");
    expect(raw).not.toContain("super-secret-factory-key");
    expect(raw).not.toContain("super-secret-gh-token");
    const parsed = DroidRunOutputV2Schema.parse(JSON.parse(raw));
    expect(parsed.github.prNumber).toBe(42);
    expect(parsed.plan.capabilities).toEqual(["review", "autoapprove"]);
    expect(await readFile(outputFile, "utf8")).toContain(runOutputPath);
  });

  it("refuses tampered, symlinked, or missing frozen bindings without running untrusted code and exits 0", async () => {
    const work = await mkdtemp(join(dir, "tamper-"));
    const outputFile = join(work, "github-output");
    await writeFile(outputFile, "");

    const tampered = join(work, "tampered.mjs");
    await writeFile(tampered, await readFile(bindings.TRUSTED_TAIL_PATH!));
    await appendFile(
      tampered,
      `\nawait Bun.write(${JSON.stringify(sentinel)}, "tampered");\n`,
    );
    const link = join(work, "link.mjs");
    await symlink(bindings.TRUSTED_TAIL_PATH!, link);

    const cases: Record<string, string>[] = [
      { ...bindings, TRUSTED_TAIL_PATH: tampered },
      { ...bindings, TRUSTED_RUNTIME_SHA256: "0".repeat(64) },
      { ...bindings, TRUSTED_TAIL_PATH: link },
      {
        TRUSTED_TAIL_PATH: "",
        TRUSTED_TAIL_SHA256: "",
        TRUSTED_RUNTIME_PATH: "",
        TRUSTED_RUNTIME_SHA256: "",
      },
    ];
    for (const overrides of cases) {
      const res = await runWrapper({
        ...overrides,
        RUNNER_TEMP: work,
        GITHUB_OUTPUT: outputFile,
      });
      expect(res.exit).toBe(0);
      expect(res.stdout).toContain("::warning::Run summary:");
      expect(await exists(sentinel)).toBe(false);
      expect(await exists(join(work, "droid-run-output.json"))).toBe(false);
    }
  });
});
