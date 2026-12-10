import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SESSION_FRAME_FILE,
  SESSION_PROMPT_FILE,
  finish,
  prepare,
} from "../../src/entrypoints/risk-session";
import {
  commit,
  createOriginAndCheckout,
  git,
  judge,
  planFor,
  validVerdict,
} from "../core/risk/fixtures";

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

describe("risk-session.ts", () => {
  let repoDir = "";
  let baseSha = "";
  let headSha = "";
  let dir = "";
  const dirs: string[] = [];
  // Bun does not clear an exit code set back to undefined.
  const exitCode = 0;

  beforeAll(async () => {
    repoDir = await mkdtemp(join(tmpdir(), "pr-risk-session-repo-"));
    const checkoutDir = await createOriginAndCheckout(repoDir);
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

  afterEach(async () => {
    process.exitCode = exitCode;
    for (const path of dirs.splice(0)) {
      await rm(path, { recursive: true, force: true });
    }
  });

  /** A run's directories, with an empty repository that names the origin. */
  async function setup(plan = planFor({ baseSha, headSha })) {
    process.exitCode = exitCode;
    dir = await mkdtemp(join(tmpdir(), "pr-risk-session-test-"));
    dirs.push(dir);
    const workspace = join(dir, "checkout");
    await git(dir, "init", "-q", workspace);
    await git(
      workspace,
      "remote",
      "add",
      "origin",
      join(repoDir, "origin.git"),
    );
    await mkdir(join(dir, "plan"));
    await writeFile(join(dir, "plan", "plan.json"), JSON.stringify(plan));
    return {
      PATH: process.env.PATH,
      HOME: dir,
      TMPDIR: dir,
      GH_TOKEN: "read-token",
      GITHUB_WORKSPACE: workspace,
      RISK_PLAN_PATH: join(dir, "plan", "plan.json"),
      RISK_RESULT_PATH: join(dir, "result.json"),
      RISK_SESSION_DIR: dir,
      RISK_VERDICT_PATH: join(dir, "verdict.json"),
      RISK_ATTEMPTS_PATH: join(dir, "attempts.json"),
      RISK_FRAME_PATH: join(dir, SESSION_FRAME_FILE),
      RISK_FINISH_COMMAND: "bash run-risk.sh finish",
      SESSION_FACTORY_DIR: join(dir, "factory"),
    };
  }

  const result = async () =>
    JSON.parse(await readFile(join(dir, "result.json"), "utf8"));

  it("prepare writes the served skill over the head's evidence, then how to hand the answer in", async () => {
    const env = await setup();
    await prepare(env);

    expect(process.exitCode).toBe(exitCode);
    const prompt = await readFile(join(dir, SESSION_PROMPT_FILE), "utf8");
    expect(prompt).toContain("# Custom skill");
    expect(prompt).toContain(`"headSha": "${headSha}"`);
    expect(prompt).not.toContain(baseSha);
    expect(prompt).not.toContain("read-token");
    expect(prompt).toContain(join(dir, "verdict.json"));
    expect(prompt).toContain("bash run-risk.sh finish");
    expect(prompt).toContain("blastRadius 1-5, testCoverage 0-3");
    const diffPath = /"diffPath": "([^"]+)"/.exec(prompt)?.[1] ?? "";
    expect(await readFile(diffPath, "utf8")).toContain(
      "+export const next = 1;",
    );
    expect(await exists(join(dir, "result.json"))).toBe(false);
  });

  it("prepare merges the served settings into the session droid's own", async () => {
    const env = await setup();
    await mkdir(join(dir, "factory", "droid"), { recursive: true });
    await writeFile(
      join(dir, "factory", "droid", "settings.json"),
      '{"kept":true,"subagentAutonomyLevel":"low"}',
    );
    await prepare(env);

    expect(
      JSON.parse(
        await readFile(join(dir, "factory", "droid", "settings.json"), "utf8"),
      ),
    ).toEqual({ kept: true, ...judge.settings });
  });

  it("prepare leaves a failed result when the evidence cannot be built", async () => {
    const env = await setup(planFor({ baseSha, headSha: "d".repeat(40) }));
    await prepare(env);

    expect(process.exitCode).toBe(1);
    expect(await result()).toEqual({
      result: { status: "failed", reason: "evidence_git_failed" },
    });
    expect(await exists(join(dir, SESSION_PROMPT_FILE))).toBe(false);
  });

  it("finish turns a valid answer into the result prepare framed", async () => {
    const env = await setup();
    await prepare(env);
    await writeFile(join(dir, "verdict.json"), JSON.stringify(validVerdict));
    await finish(env);

    expect(process.exitCode).toBe(exitCode);
    expect((await result()).result).toEqual({
      status: "judged",
      baseSha,
      judgeSha256: judge.sha256,
      snapshotHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      guidelinesBlobSha: null,
      listedFiles: 1,
      attempts: [{ valid: true }],
      durationMs: expect.any(Number),
      verdict: validVerdict,
    });
  });

  it("finish gives an invalid answer one retry and records both attempts", async () => {
    const env = await setup();
    await prepare(env);
    await writeFile(
      join(dir, "verdict.json"),
      JSON.stringify({ ...validVerdict, scores: { blastRadius: 9 } }),
    );
    await finish(env);

    expect(process.exitCode).toBe(1);
    expect(await exists(join(dir, "result.json"))).toBe(false);

    process.exitCode = exitCode;
    await writeFile(join(dir, "verdict.json"), JSON.stringify(validVerdict));
    await finish(env);

    expect(process.exitCode).toBe(exitCode);
    const { result: settled } = await result();
    expect(settled.status).toBe("judged");
    expect(settled.attempts).toEqual([
      {
        valid: false,
        invalidReason: "schema",
        invalidPaths: ["scores.blastRadius", "scores.testCoverage"],
        invalidCodes: ["too_big", "invalid_type"],
        retryFeedback: [
          "scores.blastRadius: too_big",
          "scores.testCoverage: invalid_type",
        ],
      },
      { valid: true },
    ]);
  });

  it("finish fails the run after a second invalid answer, and a missing answer counts", async () => {
    const env = await setup();
    await prepare(env);
    await finish(env);
    expect(await exists(join(dir, "result.json"))).toBe(false);
    await writeFile(join(dir, "verdict.json"), "I decline.");
    await finish(env);

    expect(process.exitCode).toBe(1);
    expect((await result()).result).toMatchObject({
      status: "failed",
      reason: "invalid_pr_risk_verdict",
      attempts: [
        { valid: false, invalidReason: "no_json" },
        { valid: false, invalidReason: "no_json" },
      ],
    });
  });

  it("finish leaves a result that is already written as it is", async () => {
    const env = await setup();
    await prepare(env);
    await writeFile(join(dir, "result.json"), '{"kept":true}');
    await writeFile(join(dir, "verdict.json"), JSON.stringify(validVerdict));
    await finish(env);

    expect(await result()).toEqual({ kept: true });
  });

  it("reports an enforced re-check as judged afresh", async () => {
    const env = await setup(
      planFor({
        baseSha,
        headSha,
        incremental: {
          mode: "enforce",
          reason: "push",
          priorHeadSha: "e".repeat(40),
          priorAssessmentId: "assessment-1",
          priorBaseSha: baseSha,
          prior: { verdict: true, brief: "- ok", details: "ok" },
        },
      }),
    );
    await prepare(env);
    await writeFile(join(dir, "verdict.json"), JSON.stringify(validVerdict));
    await finish(env);

    expect((await result()).result).toMatchObject({
      status: "judged",
      mode: "full",
      incrementalFallback: "session_judge",
      priorHeadSha: "e".repeat(40),
      priorAssessmentId: "assessment-1",
    });
  });
});
