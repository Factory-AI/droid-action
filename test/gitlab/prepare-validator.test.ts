import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { run } from "../../src/entrypoints/gitlab-prepare-validator";
import { parseValidatedReview } from "../../src/core/review/validated/parse";

const HEAD = "a".repeat(40);
const ENV_KEYS = [
  "DROID_STATE_FILE",
  "DROID_SECURITY_FULL",
  "DROID_REVIEW_HEAD_SHA",
] as const;

let dir: string;
let saved: Record<string, string | undefined>;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "gl-prepare-validator-"));
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.DROID_STATE_FILE = path.join(dir, "state.json");
});

afterEach(async () => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  await fs.rm(dir, { recursive: true, force: true });
});

const file = (name: string) => path.join(dir, name);

async function prepareState(
  extra: Record<string, unknown> = {},
  comments: unknown[] = [],
) {
  await fs.writeFile(file("prompt.txt"), "Pass 1 prompt");
  await fs.writeFile(
    file("review_candidates.json"),
    JSON.stringify({ comments, reviewSummary: { body: "Nothing to flag." } }),
  );
  await fs.writeFile(
    file("state.json"),
    JSON.stringify({
      shouldRunReview: true,
      projectId: "42",
      projectPath: "group/repo",
      mrIid: 7,
      promptPath: file("prompt.txt"),
      candidatesPath: file("review_candidates.json"),
      validatedPath: file("review_validated.json"),
      diffPath: file("mr.diff"),
      commentsPath: file("comments.json"),
      descriptionPath: file("description.txt"),
      headSha: HEAD,
      includeSuggestions: true,
      securityReviewEnabled: false,
      ...extra,
    }),
  );
}

async function priorManifest(eligibleFixedIds: string[] = []) {
  await fs.writeFile(
    file("previous_findings.json"),
    JSON.stringify({
      findings: [],
      changedFindings: eligibleFixedIds.map((id) => ({ id })),
      eligibleFixedIds,
    }),
  );
}

const readState = async () =>
  JSON.parse(await fs.readFile(file("state.json"), "utf8"));
const validatedExists = () =>
  fs.access(file("review_validated.json")).then(
    () => true,
    () => false,
  );

async function expectPass2() {
  expect((await readState()).validatorShortCircuited).toBeUndefined();
  expect(await validatedExists()).toBe(false);
  expect(await fs.readFile(file("prompt.txt"), "utf8")).toContain(
    "findingResolutions",
  );
}

async function expectShortCircuit() {
  expect((await readState()).validatorShortCircuited).toBe(true);
  expect(await fs.readFile(file("prompt.txt"), "utf8")).not.toContain(
    "findingResolutions",
  );
  const validated = parseValidatedReview(
    await fs.readFile(file("review_validated.json"), "utf8"),
  );
  expect(validated.findings).toEqual([]);
  expect(validated.commitId).toBe(HEAD);
  expect(validated.summaryBody).toBe("Nothing to flag.");
}

const priorState = (states: Array<string | undefined>) => ({
  head: "b".repeat(40),
  findings: states.map((state, i) => ({
    id: `f-${i}`,
    sev: "P1",
    ...(state ? { state } : {}),
  })),
});

describe("gitlab-prepare-validator Pass 2 short circuit", () => {
  it("skips Pass 2 on a first review with no candidates", async () => {
    await prepareState();
    await run();
    await expectShortCircuit();
  });

  it("skips Pass 2 when every earlier finding is closed", async () => {
    await prepareState({
      previousReviewState: priorState(["fixed", "dismissed"]),
      summaryBody: "old summary",
    });
    await priorManifest();
    await run();
    await expectShortCircuit();
  });

  it("prefers the trusted pipeline head for the validated review", async () => {
    const trusted = "c".repeat(40);
    process.env.DROID_REVIEW_HEAD_SHA = trusted;
    await prepareState();
    await run();
    const validated = parseValidatedReview(
      await fs.readFile(file("review_validated.json"), "utf8"),
    );
    expect(validated.commitId).toBe(trusted);
  });

  it("runs Pass 2 when Pass 1 produced candidates", async () => {
    await prepareState({}, [{ path: "src/x.ts", line: 1, body: "x" }]);
    await run();
    await expectPass2();
  });

  it.each([
    ["an earlier finding is open", ["open"]],
    ["an earlier finding has no state", [undefined]],
  ])("runs Pass 2 with no candidates when %s", async (_label, states) => {
    await prepareState({
      previousReviewState: priorState(states),
      summaryBody: "old summary",
    });
    await priorManifest();
    await run();
    await expectPass2();
  });

  it("runs Pass 2 when the prior manifest lists findings to verify", async () => {
    await prepareState({ previousReviewState: priorState([]) });
    await priorManifest(["f-0"]);
    await run();
    await expectPass2();
  });

  it("runs Pass 2 when the prior manifest is missing or malformed", async () => {
    await prepareState({ previousReviewState: priorState([]) });
    await run();
    await expectPass2();

    await prepareState({ previousReviewState: priorState([]) });
    await fs.writeFile(file("previous_findings.json"), "{not json");
    await run();
    await expectPass2();
  });

  it("runs Pass 2 when an earlier tracking note has no readable review state", async () => {
    await prepareState({
      previousReviewState: null,
      summaryBody: "a summary note",
    });
    await run();
    await expectPass2();
  });

  it("runs Pass 2 for a full security audit", async () => {
    process.env.DROID_SECURITY_FULL = "true";
    await prepareState();
    await run();
    await expectPass2();
  });

  it("clears a short-circuit flag planted before it ran", async () => {
    await prepareState({ validatorShortCircuited: true }, [
      { path: "src/x.ts", line: 1, body: "x" },
    ]);
    await run();
    await expectPass2();
  });
});
