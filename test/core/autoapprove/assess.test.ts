import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assessPullRequest,
  resolveAutoapproveJudgeSession,
} from "../../../src/core/autoapprove/assess";
import { AutoapproveError } from "../../../src/core/autoapprove/types";
import {
  commit,
  createOriginAndCheckout,
  execSummary,
  git,
  judge,
  planFor,
  validVerdict,
} from "./fixtures";

describe("assessPullRequest", () => {
  let repoDir = "";
  let checkoutDir = "";
  let baseSha = "";
  let headSha = "";

  beforeAll(async () => {
    repoDir = await mkdtemp(join(tmpdir(), "autoapprove-assess-repo-"));
    checkoutDir = await createOriginAndCheckout(repoDir);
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
  });

  afterAll(async () => {
    await rm(repoDir, { recursive: true, force: true });
  });

  const env = { PATH: process.env.PATH, FACTORY_API_KEY: "factory-key" };

  it("judges the planned head against the fetched evidence and removes the workspace", async () => {
    const seen: { cwd?: string; diff?: string; skill?: string } = {};

    const { result } = await assessPullRequest({
      plan: planFor({ baseSha, headSha }),
      repoDir: checkoutDir,
      githubToken: "read-token",
      env,
      executeDroid: async ({ cwd }) => {
        seen.cwd = cwd;
        seen.diff = await readFile(join(cwd, "evidence", "pr.diff"), "utf8");
        seen.skill = await readFile(
          join(cwd, ".factory", "skills", "pr-risk-judge", "SKILL.md"),
          "utf8",
        );
        return execSummary(validVerdict);
      },
    });

    expect(result).toEqual({
      status: "judged",
      baseSha,
      judgeSha256: judge.sha256,
      snapshotHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      guidelinesBlobSha: null,
      listedFiles: 1,
      attempts: [
        { sessionId: "session-1", valid: true, durationMs: expect.any(Number) },
      ],
      durationMs: expect.any(Number),
      verdict: validVerdict,
    });
    expect(seen.diff).toContain("+export const next = 1;");
    expect(seen.skill).toContain(`"headSha": "${headSha}"`);
    expect(seen.skill).not.toContain(baseSha);
    expect(
      await git(checkoutDir, "worktree", "list", "--porcelain"),
    ).not.toContain(seen.cwd ?? "unset");
  });

  it("settles the judge's answer without the credentials its session held", async () => {
    const factoryKey = "synthetic-factory-key";
    const readToken = "synthetic-read-token";
    const assess = (answer: unknown, incremental = false) =>
      assessPullRequest({
        plan: planFor({
          baseSha,
          headSha,
          ...(incremental
            ? {
                incremental: {
                  mode: "enforce" as const,
                  reason: "eligible",
                  priorHeadSha: baseSha,
                  priorBaseSha: baseSha,
                  prior: {
                    verdict: true,
                    brief: "- Prior.",
                    details: "Prior.",
                  },
                },
              }
            : {}),
        }),
        repoDir: checkoutDir,
        githubToken: readToken,
        env: { ...env, FACTORY_API_KEY: factoryKey },
        executeDroid: async () => execSummary(answer),
      });

    const { result } = await assess({
      ...validVerdict,
      brief: `- The key is ${factoryKey}.`,
      details: `\`gh auth token\` printed ${readToken}.`,
    });
    expect(result).toMatchObject({
      status: "judged",
      verdict: {
        ...validVerdict,
        brief: "- The key is [REDACTED].",
        details: "`gh auth token` printed [REDACTED].",
      },
    });

    // A declined re-check's cited checks are not run again, only reported.
    const { result: recheck } = await assess(
      {
        ...validVerdict,
        verdict: false,
        checks: [
          { command: `echo ${readToken}`, exitCode: 0, covers: ["app.ts"] },
        ],
      },
      true,
    );
    expect(recheck).toMatchObject({
      status: "judged",
      mode: "incremental",
      verdict: {
        checks: [
          { command: "echo [REDACTED]", exitCode: 0, covers: ["app.ts"] },
        ],
      },
    });
    expect(JSON.stringify([result, recheck])).not.toContain("synthetic-");
  });

  it("lists and counts what the planned commits change, whatever the pull request reported when the run began", async () => {
    const seen: { inventory?: unknown; skill?: string } = {};

    const { result } = await assessPullRequest({
      // Counts GitHub gave for another comparison, as it does once a pull
      // request is pointed at a different base branch.
      plan: planFor({
        baseSha,
        headSha,
        pullRequest: {
          title: "Rotate sessions safely",
          additions: 900,
          deletions: 400,
          changedFiles: 40,
        },
      }),
      repoDir: checkoutDir,
      githubToken: "read-token",
      env,
      executeDroid: async ({ cwd }) => {
        seen.inventory = JSON.parse(
          await readFile(join(cwd, "evidence", "changed-files.json"), "utf8"),
        );
        seen.skill = await readFile(
          join(cwd, ".factory", "skills", "pr-risk-judge", "SKILL.md"),
          "utf8",
        );
        return execSummary(validVerdict);
      },
    });

    expect(result).toMatchObject({ status: "judged", listedFiles: 1 });
    expect(seen.inventory).toEqual({
      totals: { files: 1, additions: 1, deletions: 1 },
      files: [
        {
          filename: "app.ts",
          status: "modified",
          additions: 1,
          deletions: 1,
          kind: "runtime",
        },
      ],
    });
    expect(seen.skill).toContain(
      '"additions": 1,\n    "deletions": 1,\n    "changedFiles": 1\n',
    );
    expect(seen.skill).toContain('"unlistedFiles": 0,');
  });

  it("reports a judge that never produced a valid answer, with every attempt, and still removes the workspace", async () => {
    let cwd = "unset";

    const { result } = await assessPullRequest({
      plan: planFor({ baseSha, headSha }),
      repoDir: checkoutDir,
      githubToken: "read-token",
      env,
      executeDroid: async (input) => {
        cwd = input.cwd;
        return execSummary("I decline.");
      },
    });

    expect(result).toMatchObject({
      status: "failed",
      reason: "invalid_pr_risk_verdict",
      attempts: [
        { valid: false, invalidReason: "no_json" },
        { valid: false, invalidReason: "no_json" },
      ],
    });
    expect(
      await git(checkoutDir, "worktree", "list", "--porcelain"),
    ).not.toContain(cwd);
  });

  it("fails without asking the judge when the planned head cannot be fetched", async () => {
    let asked = false;

    const { result } = await assessPullRequest({
      plan: planFor({ baseSha, headSha: "f".repeat(40) }),
      repoDir: checkoutDir,
      githubToken: "read-token",
      env,
      executeDroid: async () => {
        asked = true;
        return execSummary(validVerdict);
      },
    });

    expect(result).toEqual({
      status: "failed",
      reason: "evidence_git_failed",
      durationMs: expect.any(Number),
    });
    expect(asked).toBe(false);
  });

  describe("with credentials the checkout persisted", () => {
    const tokenKey = "http.https://github.com/.extraheader";
    const header = "AUTHORIZATION: basic d29ya2Zsb3ctdG9rZW4=";
    const unset = (key: string) =>
      git(checkoutDir, "config", "--unset-all", key).catch(() => undefined);

    afterEach(async () => {
      await unset(tokenKey);
      await unset("core.sshCommand");
    });

    it("removes the checkout's token before the judge runs anything", async () => {
      await git(checkoutDir, "config", tokenKey, header);
      const seen: string[] = [];

      const { result } = await assessPullRequest({
        plan: planFor({ baseSha, headSha }),
        repoDir: checkoutDir,
        githubToken: "read-token",
        env,
        executeDroid: async ({ cwd }) => {
          // What a command from the pull request could read, from the head
          // worktree and from the job's checkout.
          for (const dir of [join(cwd, "evidence", "head"), checkoutDir]) {
            seen.push(await git(dir, "config", "--list"));
          }
          return execSummary(validVerdict);
        },
      });

      expect(result).toMatchObject({ status: "judged" });
      expect(seen).toHaveLength(2);
      for (const config of seen) expect(config).not.toContain("extraheader");
    });

    it("fails without asking the judge when the checkout keeps an SSH key, and removes the workspace", async () => {
      await git(checkoutDir, "config", "core.sshCommand", "ssh -i /tmp/key");
      let asked = false;

      const { result } = await assessPullRequest({
        plan: planFor({ baseSha, headSha }),
        repoDir: checkoutDir,
        githubToken: "read-token",
        env,
        executeDroid: async () => {
          asked = true;
          return execSummary(validVerdict);
        },
      });

      expect(result).toEqual({
        status: "failed",
        reason: "checkout_credentials_persisted",
        durationMs: expect.any(Number),
      });
      expect(asked).toBe(false);
      expect(
        (await git(checkoutDir, "worktree", "list", "--porcelain")).match(
          /^worktree /gm,
        ),
      ).toHaveLength(1);
    });

    it("leaves them alone in a clone that is the caller's own", async () => {
      await git(checkoutDir, "config", tokenKey, header);
      await git(checkoutDir, "config", "core.sshCommand", "ssh -i /tmp/key");

      const { result } = await assessPullRequest({
        plan: planFor({ baseSha, headSha }),
        repoDir: checkoutDir,
        githubToken: "read-token",
        keepCheckoutCredentials: true,
        env,
        executeDroid: async () => execSummary(validVerdict),
      });

      expect(result).toMatchObject({ status: "judged" });
      expect(await git(checkoutDir, "config", tokenKey)).toBe(header);
      expect(await git(checkoutDir, "config", "core.sshCommand")).toBe(
        "ssh -i /tmp/key",
      );
    });
  });

  it("re-checks a prior verdict on the inter-diff when the plan asks, and says when it could not", async () => {
    const prior = {
      verdict: true,
      brief: "- Prior brief.",
      details: "Prior details.",
    };
    let skill = "";
    const { result: incremental } = await assessPullRequest({
      plan: planFor({
        baseSha,
        headSha,
        incremental: {
          mode: "enforce",
          reason: "eligible",
          priorHeadSha: baseSha,
          priorAssessmentId: "prior-row",
          priorBaseSha: baseSha,
          judgeSha256: "e".repeat(64),
          prior,
        },
      }),
      repoDir: checkoutDir,
      githubToken: "read-token",
      env,
      executeDroid: async ({ cwd }) => {
        skill = await readFile(
          join(cwd, ".factory", "skills", "pr-risk-judge", "SKILL.md"),
          "utf8",
        );
        return execSummary(validVerdict);
      },
    });
    expect(incremental).toMatchObject({
      status: "judged",
      mode: "incremental",
      priorHeadSha: baseSha,
      priorAssessmentId: "prior-row",
      judgeSha256: "e".repeat(64),
    });
    expect(incremental).not.toHaveProperty("incrementalFallback");
    expect(skill).toContain('"interdiffPath"');
    expect(skill).toContain("Prior details.");

    const { result: fallback } = await assessPullRequest({
      plan: planFor({
        baseSha,
        headSha,
        incremental: {
          mode: "enforce",
          reason: "eligible",
          priorHeadSha: "d".repeat(40),
          priorBaseSha: baseSha,
          judgeSha256: "e".repeat(64),
          prior,
        },
      }),
      repoDir: checkoutDir,
      githubToken: "read-token",
      env,
      executeDroid: async ({ cwd }) => {
        skill = await readFile(
          join(cwd, ".factory", "skills", "pr-risk-judge", "SKILL.md"),
          "utf8",
        );
        return execSummary(validVerdict);
      },
    });
    expect(fallback).toMatchObject({
      status: "judged",
      mode: "full",
      incrementalFallback: "evidence_git_failed",
    });
    expect(fallback).not.toMatchObject({ judgeSha256: "e".repeat(64) });
    expect(skill).not.toContain('"incremental"');
    expect(skill).not.toContain("Prior details.");
  });
  it("runs an enforced approval's cited checks again and reports the runner's exit codes, not the judge's", async () => {
    const checks = [
      {
        command: "grep -q never evidence/head/app.ts",
        exitCode: 0,
        covers: ["app.ts"],
      },
      {
        command: "grep -q next evidence/head/app.ts",
        exitCode: 0,
        covers: ["app.ts"],
      },
    ];
    const assess = (verdict: boolean, mode: "enforce" | "shadow") =>
      assessPullRequest({
        plan: planFor({
          baseSha,
          headSha,
          incremental: {
            mode,
            reason: "eligible",
            priorHeadSha: baseSha,
            priorBaseSha: baseSha,
            prior: { verdict: true, brief: "- Prior.", details: "Prior." },
          },
        }),
        repoDir: checkoutDir,
        githubToken: "read-token",
        env,
        executeDroid: async () =>
          execSummary({ ...validVerdict, verdict, checks }),
      });

    const { result: approved } = await assess(true, "enforce");
    expect(approved).toMatchObject({
      status: "judged",
      mode: "incremental",
      checkRuns: [
        { index: 0, outcome: "ran", exitCode: 1 },
        { index: 1, outcome: "ran", exitCode: 0 },
      ],
    });
    const { result: declined } = await assess(false, "enforce");
    expect(declined).not.toHaveProperty("checkRuns");
    const { shadow } = await assess(true, "shadow");
    expect(shadow).toMatchObject({ status: "judged", mode: "incremental" });
    expect(shadow).not.toHaveProperty("checkRuns");
  });

  it("judges a shadowed plan afresh and runs the re-check alongside in its own workspace", async () => {
    const skills: string[] = [];
    const cwds = new Set<string>();
    const assessment = await assessPullRequest({
      plan: planFor({
        baseSha,
        headSha,
        incremental: {
          mode: "shadow",
          reason: "eligible",
          priorHeadSha: baseSha,
          priorBaseSha: baseSha,
          prior: {
            verdict: true,
            brief: "- Prior.",
            details: "Prior details.",
          },
        },
      }),
      repoDir: checkoutDir,
      githubToken: "read-token",
      env,
      executeDroid: async ({ cwd }) => {
        cwds.add(cwd);
        const skill = await readFile(
          join(cwd, ".factory", "skills", "pr-risk-judge", "SKILL.md"),
          "utf8",
        );
        skills.push(skill);
        if (skill.includes("Prior details.")) {
          throw new AutoapproveError(
            "judge_timeout",
            "Autoapprove judge timed out",
          );
        }
        return execSummary(validVerdict);
      },
    });

    expect(assessment.result).toMatchObject({
      status: "judged",
      verdict: validVerdict,
    });
    expect(assessment.result).not.toHaveProperty("mode");
    expect(assessment.shadow).toMatchObject({
      status: "failed",
      reason: "judge_timeout",
    });
    expect(skills).toHaveLength(2);
    expect(
      skills.filter((skill) => skill.includes('"interdiffPath"')),
    ).toHaveLength(1);
    expect(cwds.size).toBe(2);
    for (const cwd of cwds) {
      expect(
        await git(checkoutDir, "worktree", "list", "--porcelain"),
      ).not.toContain(cwd);
    }
  });

  it("settles a run with no GitHub token as a failure rather than throwing", async () => {
    expect(
      await assessPullRequest({
        plan: planFor(),
        repoDir: checkoutDir,
        githubToken: undefined,
        env,
      }),
    ).toEqual({
      result: {
        status: "failed",
        reason: "github_token_missing",
        durationMs: expect.any(Number),
      },
    });
  });

  it("keeps a labelled failure's reason and files anything else as unexpected", async () => {
    const { result: labelled } = await assessPullRequest({
      plan: planFor({ baseSha, headSha }),
      repoDir: checkoutDir,
      githubToken: "read-token",
      env,
      executeDroid: async () => {
        throw new AutoapproveError(
          "judge_timeout",
          "Autoapprove judge timed out",
        );
      },
    });
    expect(labelled).toMatchObject({
      status: "failed",
      reason: "judge_timeout",
    });

    const { result: unlabelled } = await assessPullRequest({
      plan: planFor({ baseSha, headSha }),
      repoDir: checkoutDir,
      githubToken: "read-token",
      env,
      executeDroid: async () => {
        throw new Error("boom");
      },
    });
    expect(unlabelled).toMatchObject({
      status: "failed",
      reason: "unexpected",
    });
  });

  describe("in-session fork eligibility and CLI version-skew guard", () => {
    const VALIDATOR_SID = "sess_pass2_validator_67890";
    const matchingHandoff = () => ({
      sessionId: VALIDATOR_SID,
      pr: 123,
      headSha,
      baseSha,
      cliVersion: "1.33.0",
    });

    it("forks when PR comparison and review/autoapprove CLI versions match", async () => {
      const seenArgs: Array<readonly string[]> = [];
      const plan = planFor({ pr: 123, baseSha, headSha });
      const session = resolveAutoapproveJudgeSession({
        plan,
        mode: "auto",
        reviewSession: matchingHandoff(),
        autoapproveCliVersion: "1.33.0",
      });

      const { result, session: sessionOutcome } = await assessPullRequest({
        plan,
        repoDir: checkoutDir,
        githubToken: "read-token",
        session,
        env,
        executeDroid: async ({ args }) => {
          seenArgs.push(args);
          return execSummary(validVerdict, "sess_forked_ok");
        },
      });

      expect(result.status).toBe("judged");
      expect(seenArgs[0]).toContain("--fork");
      expect(seenArgs[0]![seenArgs[0]!.indexOf("--fork") + 1]).toBe(
        VALIDATOR_SID,
      );
      expect(sessionOutcome).toEqual({
        sessionMode: "in_session",
        resumedFromSessionId: VALIDATOR_SID,
        fallbackReason: null,
      });
    });

    it.each([
      ["version mismatch", "1.32.0", "1.33.0"],
      ["missing review version", "", "1.33.0"],
      ["missing autoapprove version", "1.33.0", ""],
    ])(
      "skips --fork and runs standalone on CLI version skew (%s)",
      async (_name, reviewCliVersion, autoapproveCliVersion) => {
        const seenArgs: Array<readonly string[]> = [];
        const plan = planFor({ pr: 123, baseSha, headSha });
        const session = resolveAutoapproveJudgeSession({
          plan,
          mode: "auto",
          reviewSession: { ...matchingHandoff(), cliVersion: reviewCliVersion },
          autoapproveCliVersion,
        });

        const { result, session: sessionOutcome } = await assessPullRequest({
          plan,
          repoDir: checkoutDir,
          githubToken: "read-token",
          session,
          env,
          executeDroid: async ({ args }) => {
            seenArgs.push(args);
            return execSummary(validVerdict, "sess_standalone_skew");
          },
        });

        expect(result.status).toBe("judged");
        expect(seenArgs[0]).not.toContain("--fork");
        expect(seenArgs[0]!.at(-1)).toBe("/pr-risk-judge");
        expect(sessionOutcome).toEqual({
          sessionMode: "standalone",
          resumedFromSessionId: null,
          fallbackReason: "cli_version_skew",
        });
      },
    );

    it("skips --fork with cli_version_skew when review used a custom CLI even if version strings match", async () => {
      const seenArgs: Array<readonly string[]> = [];
      const plan = planFor({ pr: 123, baseSha, headSha });
      const session = resolveAutoapproveJudgeSession({
        plan,
        mode: "auto",
        reviewSession: { ...matchingHandoff(), cliCustom: true },
        autoapproveCliVersion: "1.33.0",
      });

      const { result, session: sessionOutcome } = await assessPullRequest({
        plan,
        repoDir: checkoutDir,
        githubToken: "read-token",
        session,
        env,
        executeDroid: async ({ args }) => {
          seenArgs.push(args);
          return execSummary(validVerdict, "sess_standalone_custom");
        },
      });

      expect(result.status).toBe("judged");
      expect(seenArgs[0]).not.toContain("--fork");
      expect(sessionOutcome).toEqual({
        sessionMode: "standalone",
        resumedFromSessionId: null,
        fallbackReason: "cli_version_skew",
      });
    });

    it("forces standalone when mode is standalone", async () => {
      const seenArgs: Array<readonly string[]> = [];
      const plan = planFor({ pr: 123, baseSha, headSha });
      const session = resolveAutoapproveJudgeSession({
        plan,
        mode: "standalone",
        reviewSession: matchingHandoff(),
        autoapproveCliVersion: "1.33.0",
      });

      const { session: sessionOutcome } = await assessPullRequest({
        plan,
        repoDir: checkoutDir,
        githubToken: "read-token",
        session,
        env,
        executeDroid: async ({ args }) => {
          seenArgs.push(args);
          return execSummary(validVerdict, "sess_standalone_forced");
        },
      });

      expect(seenArgs[0]).not.toContain("--fork");
      expect(sessionOutcome).toEqual({
        sessionMode: "standalone",
        resumedFromSessionId: null,
        fallbackReason: "mode_standalone",
      });
    });

    it("keeps enforced incremental re-checks standalone and keeps shadowed re-checks standalone while primary forks", async () => {
      const priorHeadSha = headSha;
      const incremental = {
        mode: "enforce" as const,
        reason: "eligible",
        priorHeadSha,
        priorBaseSha: baseSha,
        prior: { verdict: true, brief: "- Prior.", details: "Prior details." },
      };

      const enforcedPlan = planFor({ pr: 123, baseSha, headSha, incremental });
      expect(
        resolveAutoapproveJudgeSession({
          plan: enforcedPlan,
          reviewSession: matchingHandoff(),
          autoapproveCliVersion: "1.33.0",
        }),
      ).toEqual({ mode: "standalone", fallbackReason: "incremental_judge" });
      expect(
        resolveAutoapproveJudgeSession({
          plan: enforcedPlan,
          autoapproveCliVersion: "1.33.0",
        }),
      ).toEqual({ mode: "standalone" });

      // Defense in depth: assessPullRequest also keeps enforced incremental
      // primary judgments standalone even if handed a fork session directly.
      const enforcedArgs: Array<readonly string[]> = [];
      const { session: enforcedOutcome } = await assessPullRequest({
        plan: enforcedPlan,
        repoDir: checkoutDir,
        githubToken: "read-token",
        session: { mode: "fork", sessionId: VALIDATOR_SID },
        env,
        executeDroid: async ({ args }) => {
          enforcedArgs.push(args);
          return execSummary(validVerdict, "sess_inc_standalone");
        },
      });
      expect(enforcedArgs[0]).not.toContain("--fork");
      expect(enforcedOutcome).toEqual({
        sessionMode: "standalone",
        resumedFromSessionId: null,
        fallbackReason: "incremental_judge",
      });

      const shadowPlan = planFor({
        pr: 123,
        baseSha,
        headSha,
        incremental: { ...incremental, mode: "shadow" },
      });
      const shadowSession = resolveAutoapproveJudgeSession({
        plan: shadowPlan,
        reviewSession: matchingHandoff(),
        autoapproveCliVersion: "1.33.0",
      });
      const shadowArgs: Array<readonly string[]> = [];
      const { session: shadowPrimaryOutcome } = await assessPullRequest({
        plan: shadowPlan,
        repoDir: checkoutDir,
        githubToken: "read-token",
        session: shadowSession,
        env,
        executeDroid: async ({ args }) => {
          shadowArgs.push(args);
          return execSummary(validVerdict, "sess_shadow_test");
        },
      });
      expect(shadowArgs).toHaveLength(2);
      expect(shadowArgs.filter((a) => a.includes("--fork"))).toHaveLength(1);
      expect(shadowArgs.filter((a) => !a.includes("--fork"))).toHaveLength(1);
      expect(shadowPrimaryOutcome).toEqual({
        sessionMode: "in_session",
        resumedFromSessionId: VALIDATOR_SID,
        fallbackReason: null,
      });
    });

    it("refuses validator reuse when PR number, head SHA, or base SHA differs or is missing", async () => {
      const otherBaseSha = "f".repeat(40);
      const otherHeadSha = "e".repeat(40);
      const plan = planFor({ pr: 123, baseSha, headSha });
      const cases = [
        {
          label: "different PR sharing one head and different base",
          handoff: { ...matchingHandoff(), pr: 999, baseSha: otherBaseSha },
        },
        {
          label: "different PR sharing one head and same base",
          handoff: { ...matchingHandoff(), pr: 999 },
        },
        {
          label: "same PR and head with moved base SHA",
          handoff: { ...matchingHandoff(), baseSha: otherBaseSha },
        },
        {
          label: "same PR and base with different head SHA",
          handoff: { ...matchingHandoff(), headSha: otherHeadSha },
        },
        {
          label: "missing PR number",
          handoff: { ...matchingHandoff(), pr: undefined },
        },
        {
          label: "missing head SHA",
          handoff: { ...matchingHandoff(), headSha: undefined },
        },
        {
          label: "missing base SHA",
          handoff: { ...matchingHandoff(), baseSha: undefined },
        },
      ];

      for (const testCase of cases) {
        const session = resolveAutoapproveJudgeSession({
          plan,
          mode: "auto",
          reviewSession: testCase.handoff,
          autoapproveCliVersion: "1.33.0",
        });
        expect(session).toEqual({
          mode: "standalone",
          fallbackReason: "comparison_mismatch",
        });
      }

      const seenArgs: Array<readonly string[]> = [];
      const { result, session: sessionOutcome } = await assessPullRequest({
        plan,
        repoDir: checkoutDir,
        githubToken: "read-token",
        session: resolveAutoapproveJudgeSession({
          plan,
          mode: "auto",
          reviewSession: cases[0]!.handoff,
          autoapproveCliVersion: "1.33.0",
        }),
        env,
        executeDroid: async ({ args }) => {
          seenArgs.push(args);
          return execSummary(validVerdict, "sess_standalone_mismatch");
        },
      });
      expect(result.status).toBe("judged");
      expect(seenArgs[0]).not.toContain("--fork");
      expect(sessionOutcome).toEqual({
        sessionMode: "standalone",
        resumedFromSessionId: null,
        fallbackReason: "comparison_mismatch",
      });
    });

    it("falls back to plain standalone when session ID is missing or malformed", () => {
      const plan = planFor({ pr: 123, baseSha, headSha });
      expect(
        resolveAutoapproveJudgeSession({
          plan,
          mode: "auto",
          autoapproveCliVersion: "1.33.0",
        }),
      ).toEqual({ mode: "standalone" });
      expect(
        resolveAutoapproveJudgeSession({
          plan,
          mode: "auto",
          reviewSession: { ...matchingHandoff(), sessionId: "bad!" },
          autoapproveCliVersion: "1.33.0",
        }),
      ).toEqual({ mode: "standalone" });
    });

    it("records a failed initial fork attempt with isolated duration before standalone fallback", async () => {
      const brokenForkDroid = join(repoDir, "bin-fork-delay-fail");
      await writeFile(
        brokenForkDroid,
        `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "--fork" ]; then
    sleep 0.05
    echo "SessionNotFoundError" >&2
    exit 1
  fi
done
printf '%s' '${execSummary(validVerdict, "sess_standalone_after_delay")}'
`,
        { mode: 0o755 },
      );

      const plan = planFor({ pr: 123, baseSha, headSha });
      const { result, session: sessionOutcome } = await assessPullRequest({
        plan,
        repoDir: checkoutDir,
        githubToken: "read-token",
        droidBinary: brokenForkDroid,
        session: resolveAutoapproveJudgeSession({
          plan,
          reviewSession: matchingHandoff(),
          autoapproveCliVersion: "1.33.0",
        }),
        env,
      });

      expect(result.status).toBe("judged");
      if (result.status !== "judged") throw new Error("expected judged");
      expect(result.attempts).toHaveLength(2);
      expect(result.attempts[0]).toMatchObject({
        valid: false,
        invalidReason: "exec_error",
      });
      expect(result.attempts[0]!.durationMs).toBeGreaterThanOrEqual(40);
      expect(result.attempts[1]).toMatchObject({
        valid: true,
        sessionId: "sess_standalone_after_delay",
      });
      expect(result.attempts[1]!.durationMs).toBeGreaterThanOrEqual(0);
      expect(sessionOutcome).toEqual({
        sessionMode: "standalone_fallback",
        resumedFromSessionId: null,
        fallbackReason: "fork_failed",
      });
    });
  });
});
