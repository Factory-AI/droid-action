import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildJudgeEnvironment,
  runAutoapproveJudge,
} from "../../../src/core/autoapprove/judge";
import { buildAutoapproveSnapshot } from "../../../src/core/autoapprove/snapshot";
import {
  AutoapproveError,
  AutoapproveJudgeSchema,
  type AutoapproveJudgeAttempt,
} from "../../../src/core/autoapprove/types";
import {
  evidenceAt,
  execSummary,
  file,
  judge,
  pullRequest,
  validVerdict,
} from "./fixtures";

const snapshot = buildAutoapproveSnapshot(pullRequest, [
  file("packages/common/src/session.ts"),
]);

const SKILL_PATH = [".factory", "skills", "pr-risk-judge", "SKILL.md"];

describe("runAutoapproveJudge", () => {
  let evidenceRoot = "";
  const env = { PATH: process.env.PATH };

  beforeAll(async () => {
    evidenceRoot = await mkdtemp(join(tmpdir(), "autoapprove-judge-test-"));
  });

  afterAll(async () => {
    await rm(evidenceRoot, { recursive: true, force: true });
  });

  async function standInDroid(name: string, script: string): Promise<string> {
    const path = join(evidenceRoot, name);
    await writeFile(path, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    return path;
  }

  it("installs the rendered skill as the project skill, writes the settings file, and invokes it", async () => {
    const invocations: Array<{ args: readonly string[]; cwd: string }> = [];
    const attempts: AutoapproveJudgeAttempt[] = [];

    const verdict = await runAutoapproveJudge(snapshot, {
      judge,
      evidence: evidenceAt(evidenceRoot),
      env,
      onAttempt: (attempt) => attempts.push(attempt),
      executeDroid: async ({ args, cwd, timeoutMs }) => {
        invocations.push({ args, cwd });
        const skill = await readFile(join(cwd, ...SKILL_PATH), "utf8");
        expect(skill.startsWith("---\nname: pr-risk-judge\n")).toBe(true);
        expect(skill).toContain('"prNumber": 123');
        expect(skill).not.toContain("{{PR_SNAPSHOT_JSON}}");
        const settingsPath = args[args.indexOf("--settings") + 1] ?? "";
        expect(args.slice(0, 3)).toEqual(["--settings", settingsPath, "exec"]);
        expect(JSON.parse(await readFile(settingsPath, "utf8"))).toEqual(
          judge.settings,
        );
        expect(timeoutMs).toBe(1000);
        return execSummary(validVerdict);
      },
    });

    expect(invocations).toHaveLength(1);
    const args = invocations[0]?.args ?? [];
    expect(invocations[0]?.cwd).toBe(evidenceRoot);
    expect(args).toContain("--disable-builtin-skills");
    expect(args[args.indexOf("--auto") + 1]).toBe("high");
    expect(args[args.indexOf("--tag") + 1]).toBe("riskAssessment");
    expect(args[args.indexOf("--only-tools") + 1]).toBe("Read,Grep,Task");
    expect(args[args.indexOf("--output-format") + 1]).toBe("json");
    expect(args[args.indexOf("--cwd") + 1]).toBe(evidenceRoot);
    expect(args.at(-1)).toBe("/pr-risk-judge");
    expect(args).not.toContain("--model");
    expect(verdict).toEqual(validVerdict);
    expect(attempts).toEqual([{ sessionId: "session-1", valid: true }]);
  });

  it("retries once with the exact contract when the answer carries an undeclared key", async () => {
    const outputs = [
      { ...validVerdict, confidence: 5 },
      { ...validVerdict, details: "Restated." },
    ];
    const skills: string[] = [];
    const attempts: AutoapproveJudgeAttempt[] = [];
    const invocations: Array<readonly string[]> = [];

    const verdict = await runAutoapproveJudge(snapshot, {
      judge,
      evidence: evidenceAt(evidenceRoot),
      env,
      onAttempt: (attempt) => attempts.push(attempt),
      executeDroid: async ({ args, cwd }) => {
        invocations.push(args);
        skills.push(await readFile(join(cwd, ...SKILL_PATH), "utf8"));
        return execSummary(outputs[skills.length - 1], `s${skills.length}`);
      },
    });

    expect(verdict).toEqual({ ...validVerdict, details: "Restated." });
    expect(invocations).toHaveLength(2);
    for (const args of invocations) {
      expect(args[args.indexOf("--tag") + 1]).toBe("riskAssessment");
    }
    expect(attempts).toEqual([
      {
        sessionId: "s1",
        valid: false,
        invalidReason: "schema",
        invalidPaths: ["<root>"],
        invalidCodes: ["unrecognized_keys"],
        retryFeedback: ["<root>: unrecognized_keys"],
      },
      { sessionId: "s2", valid: true },
    ]);
    expect(skills[0]).not.toContain("## Strict retry");
    expect(skills[1]).toContain("## Strict retry");
    expect(skills[1]).toContain("- <root>: unrecognized_keys");
    expect(skills[1]).toContain(
      [
        "- verdict (boolean)",
        "- brief (string; one to three Markdown bullets shown under the headline, cut at 800 characters)",
        '- details (string; the Markdown body of the "Why this decision" drawer, cut at 6000 characters)',
        "- scores (object with exactly these integer keys: blastRadius 1-5, testCoverage 0-3)",
      ].join("\n"),
    );
  });

  it("asks a judge served without a verdict for none, and drops one it gives anyway", async () => {
    const { verdict: _omitted, ...answer } = validVerdict;
    const outputs = [{ ...answer, confidence: 5 }, validVerdict];
    const skills: string[] = [];

    const verdict = await runAutoapproveJudge(snapshot, {
      judge: { ...judge, verdictField: "omitted" },
      evidence: evidenceAt(evidenceRoot),
      env,
      executeDroid: async ({ cwd }) => {
        skills.push(await readFile(join(cwd, ...SKILL_PATH), "utf8"));
        return execSummary(outputs[skills.length - 1], `s${skills.length}`);
      },
    });

    expect(verdict).toStrictEqual(answer);
    expect(skills[1]).toContain(
      [
        "exactly these keys and no others:",
        "- brief (string; one to three Markdown bullets shown under the headline, cut at 800 characters)",
      ].join("\n"),
    );
    expect(skills[1]).not.toContain("- verdict (boolean)");
  });

  it("still demands the verdict from a judge served with a mode it does not know", async () => {
    const { verdict: _omitted, ...answer } = validVerdict;
    const served = AutoapproveJudgeSchema.parse({
      ...judge,
      verdictField: "maybe",
    });
    const attempts: AutoapproveJudgeAttempt[] = [];

    await expect(
      runAutoapproveJudge(snapshot, {
        judge: served,
        evidence: evidenceAt(evidenceRoot),
        env,
        onAttempt: (attempt) => attempts.push(attempt),
        executeDroid: async () => execSummary(answer),
      }),
    ).rejects.toThrow("Autoapprove judge produced no valid verdict");
    expect(attempts.map((attempt) => attempt.invalidPaths)).toEqual([
      ["verdict"],
      ["verdict"],
    ]);
  });

  it.each([
    [
      "resolvedConcerns",
      { resolvedConcerns: [{ concern: "c1", evidence: "x" }] },
    ],
    ["checks", { checks: [{ command: "bun test", exitCode: 0, covers: [] }] }],
  ])(
    "retries a full judgment that answers with %s, and never offers it in the retry contract",
    async (_name, extra) => {
      const outputs = [{ ...validVerdict, ...extra }, validVerdict];
      const skills: string[] = [];

      const verdict = await runAutoapproveJudge(snapshot, {
        judge,
        evidence: evidenceAt(evidenceRoot),
        env,
        executeDroid: async ({ cwd }) => {
          skills.push(await readFile(join(cwd, ...SKILL_PATH), "utf8"));
          return execSummary(outputs[skills.length - 1], `s${skills.length}`);
        },
      });

      expect(verdict).toEqual(validVerdict);
      expect(skills).toHaveLength(2);
      expect(skills[1]).toContain("## Strict retry");
      expect(skills[1]).not.toContain("resolvedConcerns");
      expect(skills[1]).not.toContain("- checks");
    },
  );

  it("accepts the checks and resolved concerns of a re-check whose evidence was built", async () => {
    const answer = {
      ...validVerdict,
      resolvedConcerns: [{ concern: "c1", evidence: "`src/a.ts:12` retries." }],
      checks: [{ command: "bun test", exitCode: 0, covers: ["src/a.ts"] }],
    };
    const incremental = {
      mode: "enforce" as const,
      reason: "eligible",
      priorHeadSha: "e".repeat(40),
      priorBaseSha: "f".repeat(40),
      prior: { verdict: true, brief: "- Prior.", details: "Prior details." },
    };

    const verdict = await runAutoapproveJudge(snapshot, {
      judge,
      evidence: {
        ...evidenceAt(evidenceRoot),
        incremental: {
          interdiffPath: join(evidenceRoot, "interdiff.patch"),
          priorDiffPath: join(evidenceRoot, "own-diff-at-prior.patch"),
          focusPath: join(evidenceRoot, "focus.json"),
          focus: {
            priorHeadSha: incremental.priorHeadSha,
            baseMoved: false,
            paths: [],
            testsToRerun: [],
            totals: { paths: 0, interdiffLines: 0, contractLines: 0 },
          },
        },
      },
      incremental,
      env,
      executeDroid: async () => execSummary(answer),
    });

    expect(verdict).toEqual(answer);
  });

  it("holds scores to their declared ranges and fails after the retry", async () => {
    const attempts: AutoapproveJudgeAttempt[] = [];

    await expect(
      runAutoapproveJudge(snapshot, {
        judge,
        evidence: evidenceAt(evidenceRoot),
        env,
        onAttempt: (attempt) => attempts.push(attempt),
        executeDroid: () =>
          Promise.resolve(
            execSummary({
              ...validVerdict,
              scores: { blastRadius: 9, testCoverage: 3 },
            }),
          ),
      }),
    ).rejects.toMatchObject({
      reason: "invalid_pr_risk_verdict",
      message: "Autoapprove judge produced no valid verdict",
    });

    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toMatchObject({
      invalidReason: "schema",
      invalidPaths: ["scores.blastRadius"],
      invalidCodes: ["too_big"],
    });
  });

  it("cuts an over-long answer instead of rejecting it", async () => {
    const verdict = await runAutoapproveJudge(snapshot, {
      judge,
      evidence: evidenceAt(evidenceRoot),
      env,
      executeDroid: () =>
        Promise.resolve(
          execSummary({ ...validVerdict, brief: "b".repeat(5000) }),
        ),
    });

    expect(verdict.brief).toHaveLength(800);
    expect(verdict.brief.endsWith("…")).toBe(true);
  });

  it("reads the verdict out of surrounding prose and records a session that errored", async () => {
    const attempts: AutoapproveJudgeAttempt[] = [];
    const outputs = [
      JSON.stringify({ is_error: true, result: "boom", session_id: "dead" }),
      execSummary(
        `Here is my verdict:\n\n\`\`\`json\n${JSON.stringify(validVerdict)}\n\`\`\`\n`,
      ),
    ];

    const verdict = await runAutoapproveJudge(snapshot, {
      judge,
      evidence: evidenceAt(evidenceRoot),
      env,
      onAttempt: (attempt) => attempts.push(attempt),
      executeDroid: () => Promise.resolve(outputs[attempts.length] ?? ""),
    });

    expect(verdict).toEqual(validVerdict);
    expect(attempts[0]).toEqual({
      sessionId: "dead",
      valid: false,
      invalidReason: "exec_error",
      retryFeedback: ["<root>: the session ended in an error"],
    });
  });

  it("treats a result with no JSON object as no_json", async () => {
    const attempts: AutoapproveJudgeAttempt[] = [];

    await expect(
      runAutoapproveJudge(snapshot, {
        judge,
        evidence: evidenceAt(evidenceRoot),
        env,
        onAttempt: (attempt) => attempts.push(attempt),
        executeDroid: () => Promise.resolve(execSummary("I decline.")),
      }),
    ).rejects.toThrow("Autoapprove judge produced no valid verdict");

    expect(attempts.map((attempt) => attempt.invalidReason)).toEqual([
      "no_json",
      "no_json",
    ]);
  });

  it("reports a judge that runs out of time as a timeout rather than an unexpected failure", async () => {
    // Like droid exec, the stand-in handles SIGTERM itself and exits 143, so
    // the kill is reported with an exit code rather than a signal.
    const slowDroid = await standInDroid(
      "slow-droid",
      'sleep 30 &\nchild=$!\ntrap \'kill "$child"; exit 143\' TERM\nwait "$child"',
    );
    const attempts: AutoapproveJudgeAttempt[] = [];

    await expect(
      runAutoapproveJudge(snapshot, {
        judge,
        evidence: evidenceAt(evidenceRoot),
        env,
        droidBinary: slowDroid,
        onAttempt: (attempt) => attempts.push(attempt),
      }),
    ).rejects.toMatchObject({
      message: "Autoapprove judge timed out",
      reason: "judge_timeout",
    });

    expect(attempts).toEqual([]);
  });

  it("reads the failure summary a session prints before exiting non-zero", async () => {
    const failingDroid = await standInDroid(
      "failing-droid",
      `printf '%s' '${JSON.stringify({ is_error: true, result: "boom", session_id: "exit-1" })}'\nexit 1`,
    );
    const attempts: AutoapproveJudgeAttempt[] = [];

    await expect(
      runAutoapproveJudge(snapshot, {
        judge,
        evidence: evidenceAt(evidenceRoot),
        env,
        droidBinary: failingDroid,
        onAttempt: (attempt) => attempts.push(attempt),
      }),
    ).rejects.toMatchObject({ reason: "invalid_pr_risk_verdict" });

    expect(attempts.map((attempt) => attempt.sessionId)).toEqual([
      "exit-1",
      "exit-1",
    ]);
  });

  it("reports a process that dies without a summary by exit code only, never by what it printed", async () => {
    const brokenDroid = await standInDroid(
      "broken-droid",
      'echo "the judge was shown: SECRET-EVIDENCE" >&2\nexit 7',
    );

    const failure = await runAutoapproveJudge(snapshot, {
      judge,
      evidence: evidenceAt(evidenceRoot),
      env,
      droidBinary: brokenDroid,
    }).catch((error: unknown) => error);

    expect(failure).toMatchObject({
      reason: "judge_exec_failed",
      message: "Autoapprove judge process failed (7)",
    });
    expect(String(failure)).not.toContain("SECRET-EVIDENCE");
  });

  it("starts the session with only the environment it is given", async () => {
    const recordingDroid = await standInDroid(
      "recording-droid",
      `env > droid-env.txt\nprintf '%s' '${execSummary(validVerdict)}'`,
    );
    const job = {
      FACTORY_API_KEY: "factory-key",
      GITHUB_TOKEN: "workflow-token",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-request-token",
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example",
      ACTIONS_RUNTIME_TOKEN: "runtime-token",
    };
    const saved = Object.fromEntries(
      Object.keys(job).map((name) => [name, process.env[name]]),
    );
    Object.assign(process.env, job);
    try {
      await runAutoapproveJudge(snapshot, {
        judge,
        evidence: evidenceAt(evidenceRoot),
        env: buildJudgeEnvironment(
          { group: judge.group, repo: "acme/app", githubToken: "read-token" },
          process.env,
        ),
        droidBinary: recordingDroid,
      });
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }

    const session = Object.fromEntries(
      (await readFile(join(evidenceRoot, "droid-env.txt"), "utf8"))
        .split("\n")
        .filter((line) => line.includes("="))
        .map((line) => [
          line.slice(0, line.indexOf("=")),
          line.slice(line.indexOf("=") + 1),
        ]),
    );
    expect(session).toMatchObject({
      FACTORY_API_KEY: "factory-key",
      GH_TOKEN: "read-token",
      GH_REPO: "acme/app",
      DROID_EXEC_RUN_TYPE: "group-a",
    });
    // The shell adds the last four itself.
    const allowed = new Set([
      "PATH",
      "HOME",
      "TMPDIR",
      "XDG_CONFIG_HOME",
      "FACTORY_API_KEY",
      "GH_TOKEN",
      "GH_REPO",
      "DROID_EXEC_RUN_TYPE",
      "PWD",
      "OLDPWD",
      "SHLVL",
      "_",
    ]);
    expect(Object.keys(session).filter((name) => !allowed.has(name))).toEqual(
      [],
    );
  });
});

describe("runAutoapproveJudge in-session --fork and fallback", () => {
  let evidenceRoot = "";
  const env = { PATH: process.env.PATH };
  const VALIDATOR_SID = "sess_pass2_validator_12345";

  beforeAll(async () => {
    evidenceRoot = await mkdtemp(
      join(tmpdir(), "autoapprove-judge-fork-test-"),
    );
  });

  afterAll(async () => {
    await rm(evidenceRoot, { recursive: true, force: true });
  });

  it("forks the Pass 2 validator with explicit model, reasoning effort, tools, and -f skill path", async () => {
    const invocations: Array<readonly string[]> = [];
    const outcomes: Array<unknown> = [];

    const verdict = await runAutoapproveJudge(snapshot, {
      judge,
      evidence: evidenceAt(evidenceRoot),
      env,
      session: { mode: "fork", sessionId: VALIDATOR_SID },
      onSessionOutcome: (outcome) => outcomes.push(outcome),
      executeDroid: async ({ args, cwd }) => {
        invocations.push(args);
        const promptFile = args[args.indexOf("-f") + 1] ?? "";
        expect(promptFile).toBe(join(cwd, ...SKILL_PATH));
        expect(await readFile(promptFile, "utf8")).toContain('"prNumber": 123');
        return execSummary(validVerdict, "sess_forked_judge_001");
      },
    });

    expect(verdict).toEqual(validVerdict);
    expect(invocations).toHaveLength(1);
    const args = invocations[0]!;
    expect(args[args.indexOf("--fork") + 1]).toBe(VALIDATOR_SID);
    expect(args[args.indexOf("--model") + 1]).toBe("test-model");
    expect(args[args.indexOf("--reasoning-effort") + 1]).toBe("low");
    expect(args[args.indexOf("--tag") + 1]).toBe("riskAssessment");
    expect(args[args.indexOf("--only-tools") + 1]).toBe("Read,Grep,Task");
    expect(args[args.indexOf("--cwd") + 1]).toBe(evidenceRoot);
    expect(args).not.toContain("/pr-risk-judge");
    expect(outcomes).toEqual([
      {
        sessionMode: "in_session",
        resumedFromSessionId: VALIDATOR_SID,
        fallbackReason: null,
      },
    ]);
  });

  it("falls back to top-level settings model and reasoningEffort when sessionDefaultSettings is absent", async () => {
    const invocations: Array<readonly string[]> = [];
    await runAutoapproveJudge(snapshot, {
      judge: {
        ...judge,
        settings: { model: "top-model", reasoningEffort: "high" },
      },
      evidence: evidenceAt(evidenceRoot),
      env,
      session: { mode: "fork", sessionId: VALIDATOR_SID },
      executeDroid: async ({ args }) => {
        invocations.push(args);
        return execSummary(validVerdict, "sess_forked_top_001");
      },
    });

    const args = invocations[0]!;
    expect(args[args.indexOf("--model") + 1]).toBe("top-model");
    expect(args[args.indexOf("--reasoning-effort") + 1]).toBe("high");
  });

  it("continues the forked session with -s on schema retry when Attempt 1 returned a forked session ID", async () => {
    const invocations: Array<readonly string[]> = [];
    const promptContents: string[] = [];
    const outcomes: Array<unknown> = [];

    const verdict = await runAutoapproveJudge(snapshot, {
      judge,
      evidence: evidenceAt(evidenceRoot),
      env,
      session: { mode: "fork", sessionId: VALIDATOR_SID },
      onSessionOutcome: (outcome) => outcomes.push(outcome),
      executeDroid: async ({ args }) => {
        invocations.push(args);
        const promptFile = args[args.indexOf("-f") + 1] ?? "";
        promptContents.push(await readFile(promptFile, "utf8"));
        if (invocations.length === 1) {
          return execSummary(
            { ...validVerdict, extraKey: true },
            "sess_forked_retry_001",
          );
        }
        return execSummary(validVerdict, "sess_forked_retry_001");
      },
    });

    expect(verdict).toEqual(validVerdict);
    expect(invocations).toHaveLength(2);
    expect(invocations[0]).toContain("--fork");
    expect(invocations[0]![invocations[0]!.indexOf("--fork") + 1]).toBe(
      VALIDATOR_SID,
    );
    expect(invocations[1]).toContain("-s");
    expect(invocations[1]![invocations[1]!.indexOf("-s") + 1]).toBe(
      "sess_forked_retry_001",
    );
    expect(invocations[1]).not.toContain("--fork");
    expect(promptContents[1]).toContain("## Strict retry");
    expect(promptContents[1]).not.toContain("# Custom skill");
    expect(outcomes).toEqual([
      {
        sessionMode: "in_session",
        resumedFromSessionId: VALIDATOR_SID,
        fallbackReason: null,
      },
    ]);
  });

  it("re-forks with the full skill + strict retry when Attempt 1 returned no session_id", async () => {
    const invocations: Array<readonly string[]> = [];
    const promptContents: string[] = [];

    const verdict = await runAutoapproveJudge(snapshot, {
      judge,
      evidence: evidenceAt(evidenceRoot),
      env,
      session: { mode: "fork", sessionId: VALIDATOR_SID },
      executeDroid: async ({ args }) => {
        invocations.push(args);
        const promptFile = args[args.indexOf("-f") + 1] ?? "";
        promptContents.push(await readFile(promptFile, "utf8"));
        if (invocations.length === 1) {
          return JSON.stringify({ is_error: false, result: "No JSON here" });
        }
        return execSummary(validVerdict, "sess_forked_retry_002");
      },
    });

    expect(verdict).toEqual(validVerdict);
    expect(invocations).toHaveLength(2);
    expect(invocations[1]).toContain("--fork");
    expect(invocations[1]![invocations[1]!.indexOf("--fork") + 1]).toBe(
      VALIDATOR_SID,
    );
    expect(promptContents[1]).toContain("# Custom skill");
    expect(promptContents[1]).toContain("## Strict retry");
  });

  it("falls back cleanly to standalone when --fork returns exec_error, and gives standalone its own retry", async () => {
    const invocations: Array<readonly string[]> = [];
    const attempts: AutoapproveJudgeAttempt[] = [];
    const outcomes: Array<unknown> = [];

    const verdict = await runAutoapproveJudge(snapshot, {
      judge,
      evidence: evidenceAt(evidenceRoot),
      env,
      session: { mode: "fork", sessionId: VALIDATOR_SID },
      onAttempt: (attempt) => attempts.push(attempt),
      onSessionOutcome: (outcome) => outcomes.push(outcome),
      executeDroid: async ({ args }) => {
        invocations.push(args);
        if (invocations.length === 1) {
          return JSON.stringify({
            is_error: true,
            result: "Session not found",
          });
        }
        if (invocations.length === 2) {
          return execSummary({ ...validVerdict, bogus: 1 }, "standalone-1");
        }
        return execSummary(validVerdict, "standalone-2");
      },
    });

    expect(verdict).toEqual(validVerdict);
    expect(invocations).toHaveLength(3);
    expect(invocations[0]).toContain("--fork");
    expect(invocations[1]).not.toContain("--fork");
    expect(invocations[1]).not.toContain("--model");
    expect(invocations[1]!.at(-1)).toBe("/pr-risk-judge");
    expect(invocations[2]!.at(-1)).toBe("/pr-risk-judge");
    expect(attempts.map((a) => a.valid)).toEqual([false, false, true]);
    expect(outcomes).toEqual([
      {
        sessionMode: "standalone_fallback",
        resumedFromSessionId: null,
        fallbackReason: "fork_failed",
      },
    ]);
  });

  it("falls back cleanly to standalone when --fork process exits non-zero without JSON summary and records both attempts", async () => {
    const brokenForkDroid = join(evidenceRoot, "fork-fails-standalone-ok");
    await writeFile(
      brokenForkDroid,
      `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "--fork" ]; then
    echo "SessionNotFoundError" >&2
    exit 1
  fi
done
printf '%s' '${execSummary(validVerdict, "standalone-after-exit")}'
`,
      { mode: 0o755 },
    );
    const attempts: AutoapproveJudgeAttempt[] = [];
    const outcomes: Array<unknown> = [];

    const verdict = await runAutoapproveJudge(snapshot, {
      judge,
      evidence: evidenceAt(evidenceRoot),
      env,
      droidBinary: brokenForkDroid,
      session: { mode: "fork", sessionId: VALIDATOR_SID },
      onAttempt: (attempt) => attempts.push(attempt),
      onSessionOutcome: (outcome) => outcomes.push(outcome),
    });

    expect(verdict).toEqual(validVerdict);
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toMatchObject({
      valid: false,
      invalidReason: "exec_error",
    });
    expect(attempts[1]).toMatchObject({
      valid: true,
      sessionId: "standalone-after-exit",
    });
    expect(outcomes).toEqual([
      {
        sessionMode: "standalone_fallback",
        resumedFromSessionId: null,
        fallbackReason: "fork_failed",
      },
    ]);
  });

  it("does not fall back to standalone when --fork times out", async () => {
    const slowDroid = join(evidenceRoot, "slow-fork-droid");
    await writeFile(
      slowDroid,
      `#!/bin/sh
sleep 30 &
child=$!
trap 'kill "$child"; exit 143' TERM
wait "$child"
`,
      { mode: 0o755 },
    );
    const outcomes: Array<unknown> = [];

    await expect(
      runAutoapproveJudge(snapshot, {
        judge,
        evidence: evidenceAt(evidenceRoot),
        env,
        droidBinary: slowDroid,
        session: { mode: "fork", sessionId: VALIDATOR_SID },
        onSessionOutcome: (outcome) => outcomes.push(outcome),
      }),
    ).rejects.toMatchObject({ reason: "judge_timeout" });

    expect(outcomes).toEqual([
      {
        sessionMode: "in_session",
        resumedFromSessionId: VALIDATOR_SID,
        fallbackReason: null,
      },
    ]);
  });

  it("does not start standalone when a --fork emits a JSON error envelope and then hangs until timeout", async () => {
    const callsLog = join(evidenceRoot, "json-timeout-calls.log");
    const slowJsonDroid = join(evidenceRoot, "slow-json-fork-droid");
    await writeFile(
      slowJsonDroid,
      `#!/bin/sh
echo call >> ${JSON.stringify(callsLog)}
printf '%s\n' '{"is_error":true,"result":"partial failure before hang"}'
sleep 30 &
child=$!
trap 'kill "$child"; exit 143' TERM
wait "$child"
`,
      { mode: 0o755 },
    );
    const outcomes: Array<unknown> = [];

    await expect(
      runAutoapproveJudge(snapshot, {
        judge,
        evidence: evidenceAt(evidenceRoot),
        env,
        droidBinary: slowJsonDroid,
        session: { mode: "fork", sessionId: VALIDATOR_SID },
        onSessionOutcome: (outcome) => outcomes.push(outcome),
      }),
    ).rejects.toMatchObject({ reason: "judge_timeout" });

    const calls = (await readFile(callsLog, "utf8")).trim().split("\n");
    expect(calls).toHaveLength(1);
    expect(outcomes).toEqual([
      {
        sessionMode: "in_session",
        resumedFromSessionId: VALIDATOR_SID,
        fallbackReason: null,
      },
    ]);
  });

  it("recovers via standalone when a strict re-fork (no session_id on Attempt 1) fails with exec error or nonzero exit", async () => {
    for (const mode of ["throw_exec_failed", "json_exec_error"] as const) {
      const invocations: Array<readonly string[]> = [];
      const attempts: AutoapproveJudgeAttempt[] = [];
      const outcomes: Array<unknown> = [];

      const verdict = await runAutoapproveJudge(snapshot, {
        judge,
        evidence: evidenceAt(evidenceRoot),
        env,
        session: { mode: "fork", sessionId: VALIDATOR_SID },
        onAttempt: (attempt) => attempts.push(attempt),
        onSessionOutcome: (outcome) => outcomes.push(outcome),
        executeDroid: async ({ args }) => {
          invocations.push(args);
          if (invocations.length === 1) {
            return JSON.stringify({ is_error: false, result: "Not JSON" });
          }
          if (invocations.length === 2) {
            if (mode === "throw_exec_failed") {
              throw new AutoapproveError(
                "judge_exec_failed",
                "Autoapprove judge process failed (1)",
              );
            }
            return JSON.stringify({
              is_error: true,
              result: "SessionNotFoundError",
            });
          }
          return execSummary(validVerdict, `standalone-after-refork-${mode}`);
        },
      });

      expect(verdict).toEqual(validVerdict);
      expect(invocations).toHaveLength(3);
      expect(invocations[0]).toContain("--fork");
      expect(invocations[1]).toContain("--fork");
      expect(invocations[2]).not.toContain("--fork");
      expect(invocations[2]!.at(-1)).toBe("/pr-risk-judge");
      expect(attempts.map((a) => [a.valid, a.invalidReason])).toEqual([
        [false, "no_json"],
        [false, "exec_error"],
        [true, undefined],
      ]);
      expect(outcomes).toEqual([
        {
          sessionMode: "standalone_fallback",
          resumedFromSessionId: null,
          fallbackReason: "fork_failed",
        },
      ]);
    }
  });

  it("does not fall back to standalone when a strict re-fork fails verdict validation or times out", async () => {
    // Verdict validation failure on strict re-fork stays invalid_pr_risk_verdict.
    const schemaCalls: Array<readonly string[]> = [];
    const schemaOutcomes: Array<unknown> = [];
    await expect(
      runAutoapproveJudge(snapshot, {
        judge,
        evidence: evidenceAt(evidenceRoot),
        env,
        session: { mode: "fork", sessionId: VALIDATOR_SID },
        onSessionOutcome: (outcome) => schemaOutcomes.push(outcome),
        executeDroid: async ({ args }) => {
          schemaCalls.push(args);
          return JSON.stringify({ is_error: false, result: "Still not JSON" });
        },
      }),
    ).rejects.toMatchObject({ reason: "invalid_pr_risk_verdict" });
    expect(schemaCalls).toHaveLength(2);
    expect(schemaOutcomes).toEqual([
      {
        sessionMode: "in_session",
        resumedFromSessionId: VALIDATOR_SID,
        fallbackReason: null,
      },
    ]);

    // Timeout on strict re-fork stays judge_timeout with no standalone call.
    const timeoutCalls: Array<readonly string[]> = [];
    const timeoutOutcomes: Array<unknown> = [];
    await expect(
      runAutoapproveJudge(snapshot, {
        judge,
        evidence: evidenceAt(evidenceRoot),
        env,
        session: { mode: "fork", sessionId: VALIDATOR_SID },
        onSessionOutcome: (outcome) => timeoutOutcomes.push(outcome),
        executeDroid: async ({ args }) => {
          timeoutCalls.push(args);
          if (timeoutCalls.length === 1) {
            return JSON.stringify({ is_error: false, result: "Not JSON" });
          }
          throw new AutoapproveError(
            "judge_timeout",
            "Autoapprove judge timed out",
          );
        },
      }),
    ).rejects.toMatchObject({ reason: "judge_timeout" });
    expect(timeoutCalls).toHaveLength(2);
    expect(timeoutOutcomes).toEqual([
      {
        sessionMode: "in_session",
        resumedFromSessionId: VALIDATOR_SID,
        fallbackReason: null,
      },
    ]);
  });
});

describe("buildJudgeEnvironment", () => {
  it("keeps the Factory key and the read token and drops every other credential of the job", () => {
    expect(
      buildJudgeEnvironment(
        {
          group: "group-a",
          repo: "acme/app",
          githubToken: "read-token",
          apiBaseUrl: "https://factory.example",
        },
        {
          PATH: "/usr/bin",
          HOME: "/home/runner",
          FACTORY_API_KEY: "factory-key",
          GITHUB_TOKEN: "workflow-token",
          GH_TOKEN: "another-token",
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-request-token",
          ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example",
          ACTIONS_RUNTIME_TOKEN: "runtime-token",
          FACTORY_API_BASE_URL: "https://ambient.example",
          AUTOAPPROVE_PLAN_PATH: "/tmp/pr-risk/plan.json",
          RISK_PLAN_PATH: "/tmp/pr-risk/plan.json",
        },
      ),
    ).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/runner",
      FACTORY_API_KEY: "factory-key",
      GH_TOKEN: "read-token",
      GH_REPO: "acme/app",
      FACTORY_API_BASE_URL: "https://factory.example",
      DROID_EXEC_RUN_TYPE: "group-a",
    });
  });
});
