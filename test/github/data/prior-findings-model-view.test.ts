import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from "bun:test";
import * as childProcess from "child_process";
import { createHash } from "crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { computeReviewArtifacts } from "../../../src/github/data/review-artifacts";
import {
  readReviewLifecycle,
  saveReviewLifecycle,
} from "../../../src/github/operations/review-lifecycle";
import { stringifyRedactedJson } from "../../../src/utils/redact-credentials";
import type { Octokits } from "../../../src/github/api/client";
import type { ReviewStateFinding } from "../../../src/core/review/markers";
import type { ReviewFinding } from "../../../src/core/review/validated/types";
import * as incremental from "../../../src/core/review/incremental";
import { generateReviewCandidatesPrompt } from "../../../src/create-prompt/templates/review-candidates-prompt";
import { generateReviewValidatorPrompt } from "../../../src/create-prompt/templates/review-validator-prompt";
import type { PreparedContext } from "../../../src/create-prompt/types";
import { generateGitlabReviewCandidatesPrompt } from "../../../src/gitlab/prompts/candidates";
import { generateGitlabReviewValidatorPrompt } from "../../../src/gitlab/prompts/validator";
import type { GitlabReviewPromptContext } from "../../../src/gitlab/prompts/types";
import { GITHUB_TERMINOLOGY } from "../../../src/create-prompt/terminology";
import { GITLAB_TERMINOLOGY } from "../../../src/gitlab/prompts/terminology";
import { generateCandidatesPrompt } from "../../../src/core/review/prompts/candidates";
import { generateValidatorPrompt } from "../../../src/core/review/prompts/validator";
import type { ReviewPromptContext } from "../../../src/core/review/prompts/types";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const BASE = "c".repeat(40);
const DIFF =
  "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,4 +1,4 @@\n-old one\n+new one\n context two\n-old three\n+new three\n context four\n";
const RENAME =
  "diff --git a/src/old.ts b/src/new.ts\nsimilarity index 90%\nrename from src/old.ts\nrename to src/new.ts\n--- a/src/old.ts\n+++ b/src/new.ts\n@@ -1,0 +2,1 @@\n+restored\n";

type HistoryRow = ReviewStateFinding & {
  finding: ReviewFinding & { future: unknown };
  url: string;
  threadId: string;
};

function row(
  id: string,
  overrides: Partial<ReviewFinding> = {},
  state: HistoryRow["state"] = "open",
): HistoryRow {
  const threadId = `thread-${id}`;
  const url = `https://example.invalid/review/${id}`;
  return {
    id,
    sev: overrides.severity ?? "P1",
    state,
    url,
    threadId,
    finding: {
      id,
      title: `Preserve ${id}`,
      severity: "P1",
      category: "correctness",
      security: false,
      path: "src/a.ts",
      line: 1,
      startLine: null,
      side: "RIGHT",
      also_at: [{ path: "src/elsewhere.ts", line: 19 }],
      body: "Exact body α e\u0301\nhttps://example.invalid/evidence",
      why: "The prior request loses its timeout.",
      verification: "Original source and test evidence.",
      agent_prompt: "Verify current code independently.",
      outside_diff: false,
      source_guideline: { path: "AGENTS.md", startLine: 3, line: 5 },
      threadId,
      threadUrl: url,
      state,
      future: {
        explicitNull: null,
        nested: [0, false, "", null, { evidence: "Keep unknown fields." }],
      },
      ...overrides,
    },
  };
}

type Fixture = {
  name: string;
  rows: HistoryRow[];
  openPositions: number[];
  eligiblePositions: number[];
  diff?: string;
  missingPriorDiff?: boolean;
  firstReview?: boolean;
};

const fixtures: Fixture[] = [
  {
    name: "empty-history",
    rows: [],
    openPositions: [],
    eligiblePositions: [],
  },
  {
    name: "first-review-empty-revision",
    rows: [row("prior")],
    openPositions: [0],
    eligiblePositions: [],
    firstReview: true,
  },
  {
    name: "empty-prior-diff",
    rows: [row("open")],
    openPositions: [0],
    eligiblePositions: [],
    diff: "",
  },
  {
    name: "unavailable-prior-diff",
    rows: [row("open")],
    openPositions: [0],
    eligiblePositions: [],
    missingPriorDiff: true,
  },
  {
    name: "unchanged-context-is-not-eligible",
    rows: [row("context", { line: 2 })],
    openPositions: [0],
    eligiblePositions: [],
  },
  {
    name: "one-eligible",
    rows: [row("one")],
    openPositions: [0],
    eligiblePositions: [0],
  },
  {
    name: "ambiguous-ids-and-history",
    rows: [
      row("same", { line: 2, body: "Unchanged same-ID evidence." }),
      row("same", { body: "Changed same-ID evidence." }),
      row("dismissed", {}, "dismissed"),
      row("resolved", { fixedIn: OLD }, "resolved"),
      row("null", { line: null, outside_diff: true }),
      row("left", { path: "src/new.ts", oldPath: "src/old.ts", side: "LEFT" }),
      row("range", { startLine: 2, line: 4 }),
    ],
    openPositions: [0, 1, 4, 5, 6],
    eligiblePositions: [1, 2, 3, 4],
    diff: DIFF + RENAME,
  },
  {
    name: "repeated-eligible-ids-keep-order",
    rows: [
      row("duplicate", { body: "First eligible occurrence." }),
      row("duplicate", { line: 2, body: "Ineligible middle occurrence." }),
      row("duplicate", { line: 3, body: "Last eligible occurrence." }),
    ],
    openPositions: [0, 1, 2],
    eligiblePositions: [0, 2],
  },
  {
    name: "long-eligible-history",
    rows: Array.from({ length: 32 }, (_, index) =>
      row(`long-${index}`, {
        body: `Complete evidence ${index}: α e\u0301\n`.repeat(96),
      }),
    ),
    openPositions: Array.from({ length: 32 }, (_, index) => index),
    eligiblePositions: Array.from({ length: 32 }, (_, index) => index),
  },
];

const envKeys = [
  "REVIEW_LIFECYCLE_PATH",
  "REVIEW_CONFIG",
  "REVIEW_IGNORE_PATHS",
  "REVIEW_PRIOR_FINDINGS_PATH",
  "REVIEW_CANDIDATES_PATH",
  "REVIEW_VALIDATED_PATH",
  "SECURITY_REVIEW_ENABLED",
  "GITHUB_TOKEN",
  "APP_PRIVATE_KEY",
  "DROID_BOT_LOGIN",
];

async function capture(name: string, value: string): Promise<void> {
  const directory = process.env.TASK17_CAPTURE_DIR;
  if (!directory) return;
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, name), value);
}

async function compareBaseline(name: string, value: string): Promise<void> {
  const directory = process.env.TASK17_BASELINE_DIR;
  if (directory) {
    expect(value).toBe(await readFile(join(directory, name), "utf8"));
  }
}

describe("GitHub prior findings model view", () => {
  let directory: string;
  let priorPath: string;
  let saved: Map<string, string | undefined>;

  beforeEach(async () => {
    saved = new Map(envKeys.map((key) => [key, process.env[key]]));
    for (const key of envKeys) delete process.env[key];
    directory = await mkdtemp(join(tmpdir(), "github-prior-view-"));
    priorPath = join(directory, "droid-prompts/review_prior_findings.json");
    process.env.REVIEW_LIFECYCLE_PATH = join(directory, "lifecycle.json");
    process.env.REVIEW_PRIOR_FINDINGS_PATH = priorPath;
    const forbiddenFetch = Object.assign(
      async () => {
        throw new Error("Live network is forbidden in this fixture.");
      },
      {
        preconnect: () => {
          throw new Error("Live network is forbidden in this fixture.");
        },
      },
    );
    spyOn(globalThis, "fetch").mockImplementation(forbiddenFetch);
    spyOn(childProcess, "execFileSync").mockImplementation(() => {
      throw new Error("Synthetic unavailable previous tree.");
    });
  });

  afterEach(async () => {
    mock.restore();
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(directory, { recursive: true, force: true });
  });

  async function produce(
    fixture: Fixture,
    lifecycle = true,
    priorSummaryAuthor = { id: 138933559, login: "factory-droid[bot]" },
  ) {
    const state = {
      head: fixture.firstReview ? "" : OLD,
      findings: fixture.rows,
    };
    const original = JSON.stringify({ head: HEAD, state, full: true });
    if (lifecycle) {
      await writeFile(process.env.REVIEW_LIFECYCLE_PATH!, original);
    }
    spyOn(childProcess, "execFileSync").mockImplementation(((
      file: string,
      args: readonly string[] = [],
    ) => {
      const command = [file, ...args].join(" ");
      if (command === "git rev-parse --is-shallow-repository") return "false\n";
      if (command.startsWith("git fetch origin refs/heads/main:")) return "";
      if (command.startsWith("git cat-file -e ")) return "";
      if (command.startsWith("git merge-base ")) return BASE;
      if (command.startsWith("git --no-pager diff "))
        return fixture.diff ?? DIFF;
      // The direct diff in fetchImmutableReviewDiff stays unavailable, as in beforeEach.
      if (command.startsWith("git --no-replace-objects "))
        throw new Error("Synthetic unavailable previous tree.");
      throw new Error(`Unexpected synthetic command: ${command}`);
    }) as typeof childProcess.execFileSync);
    const octokit = {
      rest: {
        issues: { listComments: async () => ({ data: [] }) },
        pulls: { listReviewComments: async () => ({ data: [] }) },
        repos: {
          compareCommitsWithBasehead: async () => {
            throw new Error("Synthetic unavailable comparison.");
          },
        },
      },
    } as unknown as Octokits;
    const artifacts = await computeReviewArtifacts({
      baseRef: "main",
      tempDir: directory,
      octokit,
      owner: "owner",
      repo: "repo",
      prNumber: 17,
      title: "Synthetic rereview",
      body: "Retain the complete description.",
      headRevision: HEAD,
      priorSummary: { state, priorSummaryAuthor },
      incrementalBaseSha:
        fixture.missingPriorDiff || fixture.firstReview ? undefined : OLD,
    });
    if (lifecycle) {
      expect(await readFile(process.env.REVIEW_LIFECYCLE_PATH!, "utf8")).toBe(
        original,
      );
    }
    return artifacts;
  }

  it("omits unverified summary findings from the model manifest without rewriting lifecycle state", async () => {
    const fixture = {
      ...fixtures.find(({ name }) => name === "one-eligible")!,
      rows: [
        row("unverified-marker-id", {
          title: "unverified-title",
          body: "unverified-body",
          also_at: [{ path: "unverified-path", line: 19 }],
        }),
      ],
    };
    await produce(fixture, true, { id: 75, login: "custom-review[bot]" });
    expect(JSON.parse(await readFile(priorPath, "utf8"))).toEqual({
      head: HEAD,
      openFindings: [],
      changedFindingIndexes: [],
      eligibleFixedIds: [],
    });
  });

  it("matches showPriorFindings after saveReviewLifecycle redacts unredacted state and still rejects tampered state", async () => {
    const envSecret = "synthetic-prior-env-token";
    const multilineKey = "synthetic-prior-key-1\nsynthetic-prior-key-2";
    process.env.GITHUB_TOKEN = envSecret;
    process.env.APP_PRIVATE_KEY = multilineKey;
    const riskyRow = row("risky", {
      body: [
        'Avoid logging secret: synthetic_prior_val"tail',
        "See https://example.invalid/cb?token=synthetic_prior_tok_99",
        `Truncated:\n-----BEGIN RSA PRIVATE KEY-----\nsynthetic_prior_pem\n${multilineKey}\n${envSecret}`,
        "Missing validation for password:",
      ].join("\n"),
    });
    riskyRow.finding.future = {
      [envSecret]: "nested-secret-key",
      trailing: "password:",
    };
    const state = { head: OLD, findings: [riskyRow] };
    // Prove the fixture starts unredacted and actually transforms on save.
    expect(stringifyRedactedJson(state)).not.toBe(JSON.stringify(state));

    await saveReviewLifecycle({
      owner: "owner",
      repo: "repo",
      prNumber: 17,
      commentId: 40,
      head: HEAD,
      state,
      automatic: true,
      securityOnly: false,
      startedAt: "2026-01-01T00:00:00Z",
      steps: [],
      full: true,
    });
    const lifecycleRaw = await readFile(
      process.env.REVIEW_LIFECYCLE_PATH!,
      "utf8",
    );
    expect((await readReviewLifecycle())?.state.head).toBe(OLD);

    await produce(
      {
        name: "risky-redacted",
        rows: [riskyRow],
        openPositions: [0],
        eligiblePositions: [0],
      },
      false,
    );
    const priorRaw = await readFile(priorPath, "utf8");
    const parsedPrior = JSON.parse(priorRaw);
    expect(parsedPrior.head).toBe(HEAD);
    expect(parsedPrior.reviewedHead).toBe(OLD);
    expect(parsedPrior.openFindings).toHaveLength(1);
    expect(parsedPrior.openFindings[0].id).toBe("risky");
    expect(parsedPrior.openFindings[0].future).toEqual({
      "[REDACTED]": "nested-secret-key",
      trailing: "password:",
    });
    expect(parsedPrior.changedFindingIndexes).toEqual([0]);
    expect(parsedPrior.eligibleFixedIds).toEqual(["risky"]);
    for (const raw of [lifecycleRaw, priorRaw]) {
      for (const secret of [
        envSecret,
        "synthetic-prior-key-1",
        "synthetic-prior-key-2",
        "synthetic_prior_val",
        "synthetic_prior_tok_99",
        "synthetic_prior_pem",
      ]) {
        expect(raw).not.toContain(secret);
      }
    }

    // Tampering with persisted lifecycle state still causes showPriorFindings to reject.
    const tampered = (await readReviewLifecycle())!;
    tampered.state = { ...tampered.state, head: "d".repeat(40) };
    await saveReviewLifecycle(tampered);
    await produce(
      {
        name: "risky-tampered",
        rows: [riskyRow],
        openPositions: [0],
        eligiblePositions: [0],
      },
      false,
    );
    expect(JSON.parse(await readFile(priorPath, "utf8"))).toEqual({
      head: HEAD,
      openFindings: [],
      changedFindingIndexes: [],
      eligibleFixedIds: [],
    });
  });

  for (const fixture of fixtures) {
    it(`preserves exact evidence and eligible order: ${fixture.name}`, async () => {
      const expectedOpen = fixture.openPositions.map(
        (index) => fixture.rows[index]!.finding,
      );
      const expectedChanged = fixture.eligiblePositions.map(
        (index) => expectedOpen[index]!,
      );
      const expectedLegacy = JSON.stringify(
        {
          head: HEAD,
          reviewedHead: fixture.firstReview ? "" : OLD,
          openFindings: expectedOpen,
          changedFindings: expectedChanged,
          eligibleFixedIds: expectedChanged.map((finding) => finding.id),
        },
        null,
        2,
      );
      await produce(fixture);
      const bytes = await readFile(priorPath, "utf8");
      await capture(`${fixture.name}.json`, bytes);
      const actual = JSON.parse(bytes);
      console.log(
        JSON.stringify({
          fixture: fixture.name,
          bytes: Buffer.byteLength(bytes),
          sha256: createHash("sha256").update(bytes).digest("hex"),
          openRecords: actual.openFindings.length,
          repeatedRecords: actual.changedFindings?.length ?? 0,
          indexes: actual.changedFindingIndexes ?? null,
        }),
      );
      expect(actual.openFindings).toEqual(expectedOpen);
      expect(actual.eligibleFixedIds).toEqual(
        expectedChanged.map((finding) => finding.id),
      );
      // Field presence selects indexed manifests, including empty arrays.
      expect(actual).not.toHaveProperty("version");
      expect(actual).not.toHaveProperty("changedFindings");
      expect(actual.changedFindingIndexes).toEqual(fixture.eligiblePositions);
      const reconstructed = actual.changedFindingIndexes.map(
        (index: number) => actual.openFindings[index],
      );
      const legacy = JSON.stringify(
        {
          head: actual.head,
          reviewedHead: actual.reviewedHead,
          openFindings: actual.openFindings,
          changedFindings: reconstructed,
          eligibleFixedIds: actual.eligibleFixedIds,
        },
        null,
        2,
      );
      expect(legacy).toBe(expectedLegacy);
      await compareBaseline(`${fixture.name}.json`, legacy);
    });
  }

  it("does not create a prior manifest without a lifecycle", async () => {
    await produce(fixtures[0]!, false);
    await expect(readFile(priorPath, "utf8")).rejects.toThrow();
  });

  it("retains detached same-ID evidence in the legacy fallback", async () => {
    const detached = {
      ...row("same").finding,
      body: "Detached evidence must not be replaced by the same-ID open row.",
    };
    spyOn(incremental, "changedFindingCandidates").mockReturnValue([detached]);
    await produce({
      name: "fallback",
      rows: [row("same")],
      openPositions: [0],
      eligiblePositions: [0],
    });
    const bytes = await readFile(priorPath, "utf8");
    await capture("detached-fallback.json", bytes);
    const actual = JSON.parse(bytes);
    expect(actual).not.toHaveProperty("version");
    expect(actual).not.toHaveProperty("changedFindingIndexes");
    expect(actual.openFindings).toEqual([row("same").finding]);
    expect(actual.changedFindings).toEqual([detached]);
    expect(actual.eligibleFixedIds).toEqual(["same"]);
    await compareBaseline("detached-fallback.json", bytes);
  });

  for (const selection of ["partially mapped", "reordered"]) {
    it(`retains the complete legacy fallback for ${selection} selections`, async () => {
      const history = [row("first"), row("second")];
      let selected: ReviewFinding[] = [];
      spyOn(incremental, "changedFindingCandidates").mockImplementation(
        (findings) => {
          selected =
            selection === "reordered"
              ? [findings[1]!, findings[0]!]
              : [
                  findings[0]!,
                  { ...findings[1]!, body: "Detached second-row evidence." },
                ];
          return selected;
        },
      );
      await produce({
        name: selection,
        rows: history,
        openPositions: [0, 1],
        eligiblePositions: [0, 1],
      });
      const actual = JSON.parse(await readFile(priorPath, "utf8"));
      expect(actual).not.toHaveProperty("version");
      expect(actual).not.toHaveProperty("changedFindingIndexes");
      expect(actual.openFindings).toEqual(
        history.map((entry) => entry.finding),
      );
      expect(actual.changedFindings).toEqual(selected);
      expect(actual.eligibleFixedIds).toEqual(
        selected.map((finding) => finding.id),
      );
    });
  }

  it("keeps manifest decoding behind the adapter rather than its display label", () => {
    const shared: Omit<ReviewPromptContext, "terminology"> = {
      postingMode: "file",
      entityNumber: 17,
      repoOrProject: "group/project",
      headRef: "feature",
      headSha: HEAD,
      baseRef: "main",
      diffPath: "/tmp/task17/pr.diff",
      commentsPath: "/tmp/task17/comments.json",
      descriptionPath: "/tmp/task17/description.txt",
      candidatesPath: "/tmp/task17/candidates.json",
      validatedPath: "/tmp/task17/validated.json",
      priorFindingsPath: "/tmp/task17/prior.json",
      includeSuggestions: true,
      securityReviewEnabled: false,
    };
    for (const generate of [
      generateCandidatesPrompt,
      generateValidatorPrompt,
    ]) {
      const indexed = generate({
        ...shared,
        terminology: { ...GITHUB_TERMINOLOGY, platformName: "Renamed forge" },
      });
      expect(indexed).toContain("changedFindingIndexes");
      expect(indexed).toContain("including an empty array");
      expect(indexed).not.toMatch(/version 2/);
      expect(indexed).toMatch(/legacy/i);
      const legacy = generate({
        ...shared,
        terminology: { ...GITLAB_TERMINOLOGY, platformName: "GitHub" },
      });
      expect(legacy).not.toContain("changedFindingIndexes");
      if (generate === generateValidatorPrompt) {
        expect(legacy).toContain("`openFindings` and `changedFindings`");
      }
    }
  });

  it("teaches actual GitHub code and security readers the field-discriminated format", async () => {
    const artifacts = await produce(fixtures[5]!);
    const context: PreparedContext = {
      repository: "owner/repo",
      triggerPhrase: "@droid",
      eventData: {
        eventName: "pull_request",
        isPR: true,
        prNumber: "17",
        baseBranch: "main",
      },
      prBranchData: { headRefName: "feature", headRefOid: HEAD },
      reviewArtifacts: artifacts,
    };
    const prompts: Array<{ pass: string; prompt: string }> = [];
    for (const security of [false, true]) {
      process.env.SECURITY_REVIEW_ENABLED = String(security);
      for (const [pass, generate] of [
        ["candidate", generateReviewCandidatesPrompt],
        ["validator", generateReviewValidatorPrompt],
      ] as const) {
        const prompt = generate(context);
        const name = `${pass}-${security ? "security" : "code"}.txt`;
        await capture(name, prompt.replaceAll(directory, "$FIXTURE_TEMP"));
        console.log(
          JSON.stringify({ reader: name, bytes: Buffer.byteLength(prompt) }),
        );
        prompts.push({ pass, prompt });
      }
    }
    for (const { pass, prompt } of prompts) {
      expect(prompt).toContain(priorPath);
      expect(prompt).toContain("changedFindingIndexes");
      expect(prompt).toMatch(/zero-based/);
      expect(prompt).toContain("including an empty array");
      expect(prompt).not.toMatch(/version 2/);
      expect(prompt).toMatch(/legacy/i);
      if (pass === "validator") {
        expect(prompt).toContain("eligibleFixedIds");
        expect(prompt).toContain("and absent candidates do NOT prove a fix");
        expect(prompt).toContain("one entry per candidate");
        expect(prompt).toContain("nonempty `evidence`");
      }
    }
  });

  it("keeps actual GitLab prompt bytes and schema separate", async () => {
    const context: GitlabReviewPromptContext = {
      projectPath: "group/project",
      mrIid: 17,
      mrTitle: "Synthetic rereview",
      sourceBranch: "feature",
      targetBranch: "main",
      headSha: HEAD,
      diffPath: "/tmp/task17/pr.diff",
      commentsPath: "/tmp/task17/comments.json",
      descriptionPath: "/tmp/task17/description.txt",
      candidatesPath: "/tmp/task17/candidates.json",
      validatedPath: "/tmp/task17/validated.json",
      priorFindingsPath: "/tmp/task17/gitlab-prior.json",
      includeSuggestions: true,
      securityReviewEnabled: false,
    };
    for (const [name, generate] of [
      ["gitlab-candidate.txt", generateGitlabReviewCandidatesPrompt],
      ["gitlab-validator.txt", generateGitlabReviewValidatorPrompt],
    ] as const) {
      const prompt = generate(context);
      await capture(name, prompt);
      await compareBaseline(name, prompt);
      expect(prompt).not.toContain("changedFindingIndexes");
      if (name.includes("validator")) {
        expect(prompt).toContain("`openFindings` and `changedFindings`");
      }
    }
  });
});
