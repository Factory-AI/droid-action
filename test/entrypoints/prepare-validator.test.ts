import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import * as core from "@actions/core";
import * as token from "../../src/github/token";
import * as client from "../../src/github/api/client";
import * as contextMod from "../../src/github/context";
import * as validator from "../../src/tag/commands/review-validator";
import { DroidRunType } from "../../src/run-type";
import { resolveReviewUxConfig } from "../../src/core/review/config";
import { parseValidatedReview } from "../../src/core/review/validated/parse";

const PR_CONTEXT = {
  eventName: "issue_comment",
  runId: "1",
  repository: { owner: "o", repo: "r", full_name: "o/r" },
  actor: "a",
  inputs: {
    triggerPhrase: "@droid",
    assigneeTrigger: "",
    labelTrigger: "droid",
    useStickyComment: false,
    allowedBots: "",
    allowedNonWriteUsers: "",
    trackProgress: false,
    automaticReview: false,
  },
  payload: {} as any,
  entityNumber: 1,
  isPR: true,
} as any;

async function loadEntrypoint() {
  return import(
    `../../src/entrypoints/prepare-validator.ts?test=${Math.random()}`
  );
}

// A spy on an imported module outlives the file that installed it. Leaving
// setupGitHubToken stubbed here made test/github/token.test.ts fail whenever
// the runner happened to order this file first, which is what CI did.
describe("prepare-validator entrypoint", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env.DROID_EXEC_RUN_TYPE = DroidRunType.Review;
  });

  afterEach(() => {
    mock.restore();
    for (const name of [
      "GITHUB_TOKEN",
      "DROID_COMMENT_ID",
      "DROID_EXEC_RUN_TYPE",
      "REVIEW_CANDIDATES_PATH",
      "REVIEW_VALIDATED_PATH",
      "REVIEW_PRIOR_FINDINGS_PATH",
      "REVIEW_HEAD_SHA",
      "REVIEW_INCREMENTAL_BASE_SHA",
      "REVIEW_CONFIG_JSON",
    ]) {
      if (originalEnv[name] === undefined) delete process.env[name];
      else process.env[name] = originalEnv[name];
    }
  });

  it("fails when DROID_COMMENT_ID is missing", async () => {
    const setFailedSpy = spyOn(core, "setFailed").mockImplementation(() => {});
    const setOutputSpy = spyOn(core, "setOutput").mockImplementation(() => {});
    spyOn(core, "setSecret").mockImplementation(() => {});
    const exitSpy = spyOn(process, "exit").mockImplementation((() => {
      throw new Error("process.exit");
    }) as any);

    spyOn(contextMod, "parseGitHubContext").mockReturnValue(PR_CONTEXT);

    process.env.GITHUB_TOKEN = "existing-token";
    delete process.env.DROID_COMMENT_ID;
    delete process.env.REVIEW_CANDIDATES_PATH;

    spyOn(client, "createOctokit").mockReturnValue({} as any);
    spyOn(validator, "prepareReviewValidatorMode").mockResolvedValue({
      commentId: 123,
      branchInfo: { baseBranch: "main", droidBranch: "feat" },
      mcpTools: "{}",
    } as any);

    const mod = await loadEntrypoint();

    await expect(mod.default()).rejects.toBeTruthy();

    expect(setFailedSpy).toHaveBeenCalled();
    expect(setOutputSpy).toHaveBeenCalledWith(
      "prepare_error",
      expect.stringContaining("DROID_COMMENT_ID"),
    );
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it("runs without a tracking comment when review_summary is off", async () => {
    spyOn(core, "setFailed").mockImplementation(() => {});
    spyOn(core, "setSecret").mockImplementation(() => {});
    const outputs: Record<string, string> = {};
    spyOn(core, "setOutput").mockImplementation(((
      name: string,
      value: unknown,
    ) => {
      outputs[name] = String(value);
    }) as any);
    spyOn(process, "exit").mockImplementation(((code: number) => {
      throw new Error(`Unexpected process.exit(${code})`);
    }) as any);
    spyOn(contextMod, "parseGitHubContext").mockReturnValue(PR_CONTEXT);
    spyOn(client, "createOctokit").mockReturnValue({} as any);
    const validatorSpy = spyOn(
      validator,
      "prepareReviewValidatorMode",
    ).mockResolvedValue({
      commentId: 0,
      branchInfo: { baseBranch: "main", droidBranch: "feat" },
      mcpTools: "{}",
    } as any);

    process.env.GITHUB_TOKEN = "existing-token";
    // What prepare outputs for a new PR when no summary comment is made.
    process.env.DROID_COMMENT_ID = "0";
    process.env.REVIEW_CONFIG_JSON = JSON.stringify(
      resolveReviewUxConfig({ fileConfig: { review_summary: "off" } }),
    );
    delete process.env.REVIEW_CANDIDATES_PATH;

    const mod = await loadEntrypoint();
    await mod.default();

    expect(validatorSpy).toHaveBeenCalledWith(
      expect.objectContaining({ trackingCommentId: 0 }),
    );
    expect(outputs.validator_should_run).toBe("true");
  });

  it("reuses the run's token instead of minting and publishing another", async () => {
    const setFailedSpy = spyOn(core, "setFailed").mockImplementation(() => {});
    const exitSpy = spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`Unexpected process.exit(${code})`);
    });
    const outputs: Record<string, string> = {};
    spyOn(core, "setOutput").mockImplementation(((
      name: string,
      value: unknown,
    ) => {
      outputs[name] = String(value);
    }) as any);
    const setSecretSpy = spyOn(core, "setSecret").mockImplementation(() => {});
    spyOn(contextMod, "parseGitHubContext").mockReturnValue(PR_CONTEXT);
    const mintSpy = spyOn(token, "setupGitHubToken").mockImplementation(
      async () => {
        throw new Error("must not mint");
      },
    );
    const octokitSpy = spyOn(client, "createOctokit").mockReturnValue(
      {} as any,
    );
    const validatorSpy = spyOn(
      validator,
      "prepareReviewValidatorMode",
    ).mockResolvedValue({
      commentId: 5,
      branchInfo: { baseBranch: "main", droidBranch: "feat" },
      mcpTools: '{"mcpServers":{}}',
    } as any);

    process.env.GITHUB_TOKEN = "existing-token";
    process.env.DROID_COMMENT_ID = "5";
    delete process.env.REVIEW_CANDIDATES_PATH;

    const mod = await loadEntrypoint();
    await mod.default();

    expect(setFailedSpy).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();
    expect(mintSpy).not.toHaveBeenCalled();
    expect(setSecretSpy).toHaveBeenCalledWith("existing-token");
    expect(octokitSpy).toHaveBeenCalledWith("existing-token");
    expect(validatorSpy.mock.calls[0]![0].githubToken).toBe("existing-token");
    expect(validatorSpy.mock.calls[0]![0].runType).toBe(DroidRunType.Review);
    expect(outputs.validator_should_run).toBe("true");
    expect(Object.keys(outputs)).not.toContain("github_token");
    expect(Object.keys(outputs)).not.toContain("GITHUB_TOKEN");
  });

  it.each([
    DroidRunType.Help,
    DroidRunType.SecurityScan,
    "ambient-invalid",
    "",
  ])(
    "rejects the explicit non-PR or invalid role %s before creating a client",
    async (runType) => {
      spyOn(core, "setFailed").mockImplementation(() => {});
      const setOutputSpy = spyOn(core, "setOutput").mockImplementation(
        () => {},
      );
      spyOn(process, "exit").mockImplementation(() => {
        throw new Error("process.exit");
      });
      spyOn(contextMod, "parseGitHubContext").mockReturnValue(PR_CONTEXT);
      const octokitSpy = spyOn(client, "createOctokit").mockReturnValue(
        {} as any,
      );
      process.env.DROID_EXEC_RUN_TYPE = runType;
      process.env.GITHUB_TOKEN = "existing-token";
      process.env.DROID_COMMENT_ID = "5";
      delete process.env.REVIEW_CANDIDATES_PATH;

      const mod = await loadEntrypoint();
      await expect(mod.default()).rejects.toThrow("process.exit");
      expect(setOutputSpy).toHaveBeenCalledWith(
        "prepare_error",
        "prepare-validator requires a trusted PR review run type",
      );
      expect(octokitSpy).not.toHaveBeenCalled();
    },
  );

  it("fails without a token rather than minting one", async () => {
    const setOutputSpy = spyOn(core, "setOutput").mockImplementation(() => {});
    spyOn(core, "setFailed").mockImplementation(() => {});
    spyOn(process, "exit").mockImplementation((() => {
      throw new Error("process.exit");
    }) as any);
    spyOn(contextMod, "parseGitHubContext").mockReturnValue(PR_CONTEXT);
    const mintSpy = spyOn(token, "setupGitHubToken").mockResolvedValue("new");

    delete process.env.GITHUB_TOKEN;
    process.env.DROID_COMMENT_ID = "5";
    delete process.env.REVIEW_CANDIDATES_PATH;

    const mod = await loadEntrypoint();
    await expect(mod.default()).rejects.toBeTruthy();

    expect(mintSpy).not.toHaveBeenCalled();
    expect(setOutputSpy).toHaveBeenCalledWith(
      "prepare_error",
      expect.stringContaining("GITHUB_TOKEN"),
    );
  });

  describe("zero-candidate Pass 2 short-circuit", () => {
    const tempDirs: string[] = [];

    afterEach(() => {
      while (tempDirs.length) {
        rmSync(tempDirs.pop()!, { recursive: true, force: true });
      }
    });

    function setupTempEnv() {
      const dir = mkdtempSync(join(tmpdir(), "droid-validator-test-"));
      tempDirs.push(dir);
      const candidatesPath = join(dir, "review_candidates.json");
      const validatedPath = join(dir, "review_validated.json");
      const priorPath = join(dir, "review_prior_findings.json");
      process.env.GITHUB_TOKEN = "existing-token";
      process.env.DROID_COMMENT_ID = "5";
      process.env.REVIEW_CANDIDATES_PATH = candidatesPath;
      process.env.REVIEW_VALIDATED_PATH = validatedPath;
      process.env.REVIEW_PRIOR_FINDINGS_PATH = priorPath;
      process.env.REVIEW_HEAD_SHA = "a".repeat(40);
      delete process.env.REVIEW_INCREMENTAL_BASE_SHA;
      return { dir, candidatesPath, validatedPath, priorPath };
    }

    function stubOutputsAndValidator() {
      spyOn(core, "setFailed").mockImplementation(() => {});
      spyOn(core, "setSecret").mockImplementation(() => {});
      spyOn(core, "notice").mockImplementation(() => {});
      const outputs: Record<string, string> = {};
      spyOn(core, "setOutput").mockImplementation(((
        name: string,
        value: unknown,
      ) => {
        outputs[name] = String(value);
      }) as any);
      spyOn(process, "exit").mockImplementation(((code: number) => {
        throw new Error(`Unexpected process.exit(${code})`);
      }) as any);
      spyOn(contextMod, "parseGitHubContext").mockReturnValue(PR_CONTEXT);
      spyOn(client, "createOctokit").mockReturnValue({} as any);
      const validatorSpy = spyOn(
        validator,
        "prepareReviewValidatorMode",
      ).mockResolvedValue({
        commentId: 5,
        branchInfo: { baseBranch: "main", droidBranch: "feat" },
        mcpTools: '{"mcpServers":{}}',
      } as any);
      return { outputs, validatorSpy };
    }

    it("short-circuits Pass 2 and synthesizes review_validated.json when 0 candidates and no prior findings file", async () => {
      const { candidatesPath, validatedPath } = setupTempEnv();
      const { outputs, validatorSpy } = stubOutputsAndValidator();
      writeFileSync(
        candidatesPath,
        JSON.stringify({
          version: 1,
          meta: { headSha: "b".repeat(40) },
          comments: [],
          reviewSummary: {
            body: "Clean change with good test coverage.",
            whatChanged: "Updates config defaults.",
          },
        }),
      );

      const mod = await loadEntrypoint();
      await mod.default();

      expect(validatorSpy).not.toHaveBeenCalled();
      expect(outputs.validator_should_run).toBe("false");
      expect(outputs.validator_short_circuited).toBe("true");

      const raw = readFileSync(validatedPath, "utf8");
      const parsed = parseValidatedReview(raw);
      expect(parsed.approvedCount).toBe(0);
      expect(parsed.rejectedCount).toBe(0);
      expect(parsed.findings).toEqual([]);
      // Prefers trusted REVIEW_HEAD_SHA over model-written candidates meta.headSha.
      expect(parsed.commitId).toBe("a".repeat(40));
      expect(parsed.summaryBody).toBe("Clean change with good test coverage.");
      expect(parsed.summary.whatChanged).toBe("Updates config defaults.");
      expect(JSON.parse(raw).meta.shortCircuited).toBe(true);
    });

    it("short-circuits Pass 2 when review_prior_findings.json explicitly has 0 open findings", async () => {
      const { candidatesPath, validatedPath, priorPath } = setupTempEnv();
      const { outputs, validatorSpy } = stubOutputsAndValidator();
      process.env.REVIEW_INCREMENTAL_BASE_SHA = "c".repeat(40);
      writeFileSync(candidatesPath, JSON.stringify({ comments: [] }));
      writeFileSync(
        priorPath,
        JSON.stringify({
          head: "a".repeat(40),
          reviewedHead: "c".repeat(40),
          openFindings: [],
          changedFindingIndexes: [],
          eligibleFixedIds: [],
        }),
      );

      const mod = await loadEntrypoint();
      await mod.default();

      expect(validatorSpy).not.toHaveBeenCalled();
      expect(outputs.validator_should_run).toBe("false");
      expect(outputs.validator_short_circuited).toBe("true");
      expect(
        parseValidatedReview(readFileSync(validatedPath, "utf8")).approved,
      ).toEqual([]);
    });

    it("still runs Pass 2 when Pass 1 produced at least 1 candidate", async () => {
      const { candidatesPath } = setupTempEnv();
      const { outputs, validatorSpy } = stubOutputsAndValidator();
      writeFileSync(
        candidatesPath,
        JSON.stringify({
          comments: [{ path: "src/index.ts", line: 10, body: "Bug" }],
        }),
      );

      const mod = await loadEntrypoint();
      await mod.default();

      expect(validatorSpy).toHaveBeenCalledTimes(1);
      expect(outputs.validator_should_run).toBe("true");
      expect(outputs.validator_short_circuited).toBe("false");
    });

    it.each([
      [
        "open findings exist",
        {
          openFindings: [{ id: "f-1", title: "Open bug" }],
          eligibleFixedIds: [],
        },
      ],
      [
        "eligible fixed ids exist",
        { openFindings: [], eligibleFixedIds: ["f-1"] },
      ],
      [
        "changed findings exist",
        { openFindings: [], changedFindings: [{ id: "f-1" }] },
      ],
      [
        "changed finding indexes exist",
        { openFindings: [], changedFindingIndexes: [0] },
      ],
    ])(
      "still runs Pass 2 on 0 candidates when prior findings need verification (%s)",
      async (_label, priorPayload) => {
        const { candidatesPath, priorPath } = setupTempEnv();
        const { outputs, validatorSpy } = stubOutputsAndValidator();
        writeFileSync(candidatesPath, JSON.stringify({ comments: [] }));
        writeFileSync(priorPath, JSON.stringify(priorPayload));

        const mod = await loadEntrypoint();
        await mod.default();

        expect(validatorSpy).toHaveBeenCalledTimes(1);
        expect(outputs.validator_should_run).toBe("true");
        expect(outputs.validator_short_circuited).toBe("false");
      },
    );

    it("still runs Pass 2 on 0 candidates when prior findings file is missing during an incremental run", async () => {
      const { candidatesPath } = setupTempEnv();
      const { outputs, validatorSpy } = stubOutputsAndValidator();
      process.env.REVIEW_INCREMENTAL_BASE_SHA = "c".repeat(40);
      writeFileSync(candidatesPath, JSON.stringify({ comments: [] }));

      const mod = await loadEntrypoint();
      await mod.default();

      expect(validatorSpy).toHaveBeenCalledTimes(1);
      expect(outputs.validator_should_run).toBe("true");
      expect(outputs.validator_short_circuited).toBe("false");
    });

    it("still runs Pass 2 on 0 candidates when prior findings JSON is malformed", async () => {
      const { candidatesPath, priorPath } = setupTempEnv();
      const { outputs, validatorSpy } = stubOutputsAndValidator();
      writeFileSync(candidatesPath, JSON.stringify({ comments: [] }));
      writeFileSync(priorPath, "{not valid json");

      const mod = await loadEntrypoint();
      await mod.default();

      expect(validatorSpy).toHaveBeenCalledTimes(1);
      expect(outputs.validator_should_run).toBe("true");
      expect(outputs.validator_short_circuited).toBe("false");
    });

    it("marks validator_short_circuited=false when Pass 1 candidates JSON is invalid", async () => {
      const { candidatesPath } = setupTempEnv();
      const { outputs, validatorSpy } = stubOutputsAndValidator();
      writeFileSync(candidatesPath, JSON.stringify({ notComments: [] }));

      const mod = await loadEntrypoint();
      await mod.default();

      expect(validatorSpy).not.toHaveBeenCalled();
      expect(outputs.validator_should_run).toBe("false");
      expect(outputs.validator_short_circuited).toBe("false");
    });
  });
});
