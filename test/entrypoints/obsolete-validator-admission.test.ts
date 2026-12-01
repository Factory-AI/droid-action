import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from "bun:test";
import * as core from "@actions/core";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { AsyncLocalStorage } from "async_hooks";
import { parse } from "yaml";
import * as client from "../../src/github/api/client";
import * as contexts from "../../src/github/context";
import * as prFetcher from "../../src/github/data/pr-fetcher";
import * as prompts from "../../src/create-prompt";
import prepareValidator from "../../src/entrypoints/prepare-validator";
import { DroidRunType } from "../../src/run-type";
import { createMockContext } from "../mockContext";

const PREPARED = "a".repeat(40);
const OTHER = "b".repeat(40);
const action = parse(
  await readFile(new URL("../../action.yml", import.meta.url), "utf8"),
);
const validatorStep = action.runs.steps.find(
  (step: { id?: string }) => step.id === "droid_validator",
);
const outputScope = new AsyncLocalStorage<Record<string, string>>();

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// Evaluate the actual action expression, not a second admission predicate.
// GitHub resolves an absent step output to "", rather than JS undefined.
function outputValues(values: Record<string, string>) {
  return new Proxy(values, {
    get: (target, key) => Reflect.get(target, key) ?? "",
  });
}
function phaseSteps(
  outputs: Record<string, string>,
  prepared: Record<string, string> = {},
) {
  return {
    prepare: {
      outputs: outputValues({
        contains_trigger: "true",
        steward_skipped: "false",
        run_code_review: "true",
        command_mode: "",
        review_config_json: '{"review_depth":"deep"}',
        droid_comment_id: "40",
        ...prepared,
      }),
    },
    prepare_validator: { outputs: outputValues(outputs) },
    droid: { outputs: outputValues({ conclusion: "success" }) },
    droid_validator: { outputs: outputValues({}) },
    post_review: { outputs: outputValues({}) },
  };
}
function expression(value: string, steps = phaseSteps({})): unknown {
  const body = value.replace(/^\$\{\{\s*|\s*\}\}$/g, "");
  return new Function(
    "steps",
    "fromJSON",
    "github",
    "always",
    `return (${body});`,
  )(steps, JSON.parse, { event_name: "pull_request" }, () => true);
}
function admitted(outputs: Record<string, string>): boolean {
  return Boolean(expression(validatorStep.if, phaseSteps(outputs)));
}

describe("obsolete validator real preparation and phase admission", () => {
  let directory: string;
  let savedEnv: NodeJS.ProcessEnv;
  let outputs: Record<string, string>;
  let liveHead: string | null | undefined;
  let beforeRead: () => Promise<void>;
  let beforePrompt: () => Promise<void>;

  async function launchPhase(result = outputs) {
    const launcher = mock(async () => {});
    await outputScope.run(result, () => prepareValidator());
    if (admitted(result)) await launcher();
    return launcher.mock.calls.length;
  }

  beforeEach(async () => {
    savedEnv = { ...process.env };
    for (const key of Object.keys(process.env))
      if (
        /^(?:FACTORY_|REVIEW_|DROID_|SECURITY_|REPO_|PR_NUMBER|GITHUB_)/.test(
          key,
        )
      )
        delete process.env[key];
    directory = await mkdtemp(join(tmpdir(), "obsolete-validator-"));
    await mkdir(join(directory, "droid-prompts"));
    Object.assign(process.env, {
      RUNNER_TEMP: directory,
      REPO_OWNER: "o",
      REPO_NAME: "r",
      PR_NUMBER: "7",
      REVIEW_HEAD_SHA: PREPARED,
      REVIEW_AUTOMATIC: "true",
      REVIEW_SECURITY_ONLY: "false",
      REVIEW_VALIDATOR_SKIP_OBSOLETE: "true",
      DROID_EXEC_RUN_TYPE: DroidRunType.Review,
      GITHUB_TOKEN: "offline-fixture-token",
      DROID_COMMENT_ID: "40",
      REVIEW_CANDIDATES_PATH: join(
        directory,
        "droid-prompts/review_candidates.json",
      ),
    });
    await writeFile(
      process.env.REVIEW_CANDIDATES_PATH!,
      JSON.stringify({ meta: { headSha: PREPARED }, comments: [] }),
    );
    outputs = {};
    liveHead = OTHER;
    beforeRead = async () => {};
    beforePrompt = async () => {};
    spyOn(core, "setOutput").mockImplementation((name, value) => {
      (outputScope.getStore() ?? outputs)[name] = String(value);
    });
    spyOn(core, "setSecret").mockImplementation(() => {});
    spyOn(core, "notice").mockImplementation(() => {});
    spyOn(core, "exportVariable").mockImplementation(() => {});
    spyOn(core, "setFailed").mockImplementation((message) => {
      throw new Error(String(message));
    });
    spyOn(contexts, "parseGitHubContext").mockReturnValue(
      createMockContext({
        eventName: "pull_request",
        eventAction: "synchronize",
        isPR: true,
        entityNumber: 7,
        repository: { owner: "o", repo: "r", full_name: "o/r" },
        inputs: { automaticReview: true, automaticSecurityReview: false },
      }),
    );
    const octokit = {
      rest: {
        pulls: {
          get: async () => ({ data: { head: { sha: liveHead } } }),
        },
      },
      graphql: async () => {
        await beforeRead();
        return {
          repository:
            liveHead === null
              ? null
              : {
                  pullRequest: {
                    baseRefName: "main",
                    headRefName: "feature",
                    headRefOid: liveHead,
                    isCrossRepository: false,
                    title: "Offline fixture",
                    body: "",
                  },
                },
        };
      },
    } as unknown as client.Octokits;
    spyOn(client, "createOctokit").mockReturnValue(octokit);
    spyOn(prompts, "createPrompt").mockImplementation(async () =>
      beforePrompt(),
    );
  });

  afterEach(async () => {
    mock.restore();
    for (const key of Object.keys(process.env))
      if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    await rm(directory, { recursive: true, force: true });
  });

  it("does not launch the obsolete automatic general validator", async () => {
    expect(await launchPhase()).toBe(0);
    expect(outputs.validator_should_run).toBe("false");
    expect(outputs.validator_superseded).toBe("true");
  });

  for (const [label, variables] of [
    ["scope excluded", { REVIEW_VALIDATOR_SKIP_OBSOLETE: "false" }],
    ["scope unknown", { REVIEW_VALIDATOR_SKIP_OBSOLETE: undefined }],
    ["manual", { REVIEW_AUTOMATIC: "false" }],
    ["automatic unknown", { REVIEW_AUTOMATIC: undefined }],
    ["security-only", { REVIEW_SECURITY_ONLY: "true" }],
    ["security scope unknown", { REVIEW_SECURITY_ONLY: undefined }],
    ["security role", { DROID_EXEC_RUN_TYPE: DroidRunType.SecurityReview }],
    ["missing owner", { REPO_OWNER: undefined }],
    ["wrong owner", { REPO_OWNER: "elsewhere" }],
    ["wrong repository", { REPO_NAME: "elsewhere" }],
    ["wrong PR", { PR_NUMBER: "8" }],
    ["invalid PR", { PR_NUMBER: "0" }],
    ["missing prepared head", { REVIEW_HEAD_SHA: undefined }],
    ["abbreviated prepared head", { REVIEW_HEAD_SHA: "abcdef0" }],
    ["malformed prepared head", { REVIEW_HEAD_SHA: "x".repeat(40) }],
  ] satisfies Array<[string, Record<string, string | undefined>]>) {
    it(`preserves existing admission when ${label}`, async () => {
      for (const [key, value] of Object.entries(variables)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      expect(await launchPhase()).toBe(1);
      expect(outputs.validator_superseded).toBe("false");
      expect(prompts.createPrompt).toHaveBeenCalledTimes(1);
    });
  }

  for (const head of [
    PREPARED,
    PREPARED.toUpperCase(),
    undefined,
    "",
    "abcdef0",
    "x".repeat(40),
  ]) {
    it(`does not authorize an obsolete skip for live head ${String(head)}`, async () => {
      liveHead = head;
      expect(await launchPhase()).toBe(1);
      expect(outputs.validator_superseded).toBe("false");
    });
  }

  it("compares complete SHA-256 heads without assuming ancestry", async () => {
    process.env.REVIEW_HEAD_SHA = "c".repeat(64);
    liveHead = "d".repeat(64);
    expect(await launchPhase()).toBe(0);
    expect(outputs.validator_superseded).toBe("true");
  });

  it("retains API failure behavior instead of classifying a failed read as obsolete", async () => {
    // The existing fetcher's retry policy is unchanged. Inject its terminal failure.
    spyOn(prFetcher, "fetchPRBranchData").mockImplementation(async () => {
      throw new Error("offline terminal API failure");
    });
    await expect(prepareValidator()).rejects.toThrow(
      "offline terminal API failure",
    );
    expect(outputs.validator_superseded).toBe("false");
    expect(outputs.validator_should_run).toBeUndefined();
    expect(prompts.createPrompt).not.toHaveBeenCalled();
  });

  it("does not let candidate or lifecycle files authorize an obsolete skip", async () => {
    process.env.REVIEW_VALIDATOR_SKIP_OBSOLETE = "false";
    await writeFile(
      process.env.REVIEW_CANDIDATES_PATH!,
      JSON.stringify({
        meta: { headSha: OTHER },
        comments: [],
        review_validator_skip_obsolete: true,
        validatorSuperseded: true,
      }),
    );
    await writeFile(
      join(directory, "droid-prompts/review_lifecycle.json"),
      JSON.stringify({
        head: OTHER,
        superseded: true,
        full: false,
        automatic: true,
      }),
    );
    expect(await launchPhase()).toBe(1);
    expect(outputs.validator_superseded).toBe("false");
  });

  it("uses the trusted head even when model files claim another head or full scope", async () => {
    liveHead = PREPARED;
    await writeFile(
      process.env.REVIEW_CANDIDATES_PATH!,
      JSON.stringify({
        meta: { headSha: OTHER },
        comments: [
          { title: "candidate", severity: "P1", path: "src/x.ts", line: 1 },
        ],
        validatorSuperseded: true,
      }),
    );
    await writeFile(
      join(directory, "droid-prompts/review_lifecycle.json"),
      JSON.stringify({ head: OTHER, superseded: true, full: true }),
    );
    expect(await launchPhase()).toBe(1);
    liveHead = OTHER;
    expect(await launchPhase()).toBe(0);
    expect(outputs.validator_superseded).toBe("true");
  });

  it("preserves the separate invalid-candidates skip without claiming supersession", async () => {
    await writeFile(process.env.REVIEW_CANDIDATES_PATH!, '{"notComments":[]}');
    expect(await launchPhase()).toBe(0);
    expect(outputs.validator_should_run).toBe("false");
    expect(outputs.validator_superseded).toBe("false");
  });

  it("handles all 125 generated three-prepare histories including API failures and rewinds", async () => {
    // fast-check is not installed here. Exhaust the bounded five-state alphabet.
    // A stable API not-found response fails in the real fetcher without retry sleeps.
    const heads = [PREPARED, OTHER, undefined, "d".repeat(40), null];
    let launches = 0;
    let skipped = 0;
    let failures = 0;
    for (const first of heads)
      for (const second of heads)
        for (const third of heads) {
          for (const head of [first, second, third]) {
            liveHead = head;
            if (head === null) {
              await expect(launchPhase()).rejects.toThrow("PR #7 not found");
              expect(outputs.validator_superseded).toBe("false");
              failures++;
              continue;
            }
            const obsolete = head === OTHER || head === "d".repeat(40);
            const count = await launchPhase();
            launches += count;
            skipped += Number(obsolete);
            expect(count).toBe(obsolete ? 0 : 1);
            expect(outputs.validator_superseded).toBe(String(obsolete));
          }
        }
    expect(launches).toBe(150);
    expect(skipped).toBe(150);
    expect(failures).toBe(75);
  });

  it("observes a head move while awaiting the real live-head API dependency", async () => {
    const entered = deferred<void>();
    const release = deferred<void>();
    liveHead = PREPARED;
    beforeRead = async () => {
      entered.resolve();
      await release.promise;
    };
    const running = launchPhase();
    await entered.promise;
    liveHead = OTHER;
    release.resolve();
    expect(await running).toBe(0);
    expect(outputs.validator_superseded).toBe("true");
  });

  for (const firstFinished of [0, 1]) {
    it(`binds each overlapping preparation before its real awaited read, completion order ${firstFinished}`, async () => {
      const entered = [deferred<void>(), deferred<void>()];
      const release = [deferred<void>(), deferred<void>()];
      let next = 0;
      beforeRead = async () => {
        const index = next++;
        entered[index]!.resolve();
        await release[index]!.promise;
      };
      const firstOutputs: Record<string, string> = {};
      const secondOutputs: Record<string, string> = {};
      const first = launchPhase(firstOutputs);
      await entered[0]!.promise;
      process.env.REVIEW_HEAD_SHA = OTHER;
      const second = launchPhase(secondOutputs);
      await entered[1]!.promise;
      const callers = [first, second];
      release[firstFinished]!.resolve();
      await callers[firstFinished];
      release[1 - firstFinished]!.resolve();
      expect(await Promise.all(callers)).toEqual([0, 1]);
      expect(firstOutputs.validator_superseded).toBe("true");
      expect(secondOutputs.validator_superseded).toBe("false");
    });
  }

  it("is best-effort, not cancellation when the head moves after admission", async () => {
    const entered = deferred<void>();
    const release = deferred<void>();
    liveHead = PREPARED;
    beforePrompt = async () => {
      entered.resolve();
      await release.promise;
    };
    const running = launchPhase();
    await entered.promise;
    liveHead = OTHER;
    release.resolve();
    expect(await running).toBe(1);
    expect(outputs.validator_superseded).toBe("false");
  });

  it("does not pretend to deduplicate two still-valid callers", async () => {
    liveHead = PREPARED;
    const first: Record<string, string> = {};
    const second: Record<string, string> = {};
    expect(
      await Promise.all([launchPhase(first), launchPhase(second)]),
    ).toEqual([1, 1]);
  });

  it("carries trusted outputs through the actual YAML skip, default, tracking and finalize expressions", async () => {
    expect(await launchPhase()).toBe(0);
    const steps = phaseSteps(outputs, {
      review_validator_skip_obsolete: "true",
      repo_owner: "o",
      repo_name: "r",
      pr_number: "7",
    });
    const prepareStep = action.runs.steps.find(
      (step: { id?: string }) => step.id === "prepare_validator",
    );
    for (const [key, value] of Object.entries({
      REVIEW_VALIDATOR_SKIP_OBSOLETE: "true",
      REPO_OWNER: "o",
      REPO_NAME: "r",
      PR_NUMBER: "7",
    })) {
      expect(expression(prepareStep.env[key], steps)).toBe(value);
      expect(prepareStep.run).toContain(`${key}="\${${key}:-}"`);
    }
    expect(expression(prepareStep.env.REVIEW_DEPTH, steps)).toBe("deep");
    expect(expression(validatorStep.if, steps)).toBe(false);
    for (const name of ["Post review", "Review lifecycle posted"]) {
      const step = action.runs.steps.find(
        (step: { name: string }) => step.name === name,
      );
      expect(expression(step.if, steps)).toBe(false);
    }
    for (const name of [
      "Update comment with job link",
      "Review lifecycle finalize",
    ]) {
      const step = action.runs.steps.find(
        (step: { name: string }) => step.name === name,
      );
      expect(Boolean(expression(step.if, steps))).toBe(true);
      expect(expression(step.env.REVIEW_VALIDATOR_SUPERSEDED, steps)).toBe(
        "true",
      );
      expect(Boolean(expression(step.env.DROID_SUCCESS, steps))).toBe(true);
      expect(step.run).toContain(
        'REVIEW_VALIDATOR_SUPERSEDED="${REVIEW_VALIDATOR_SUPERSEDED:-}"',
      );
    }
    expect(outputs.droid_args).toBeUndefined();
    expect(outputs.mcp_tools).toBeUndefined();
    await expect(
      readFile(join(directory, "droid-prompts/review_validated.json")),
    ).rejects.toThrow("ENOENT");
  });
});
