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
import { readFileSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseShellArgs } from "shell-quote";
import { parse, parseAllDocuments } from "yaml";
import { prepareRunConfig } from "../../base-action/src/run-droid";
import {
  buildReviewSessionTag,
  githubReviewSessionTagArg,
} from "../../src/utils/review-session-tag";
import {
  sanitizeSinglePassDroidArgs,
  stripOutputFormatArgs,
  stripToolSelectionArgs,
} from "../../src/utils/parse-tools";
import {
  InvalidValidatedReviewError,
  parseValidatedReview,
} from "../../src/core/review/validated/parse";
import { buildRepoGuidelinesSection } from "../../src/core/review/prompts/guidelines";
import { generateSinglePassReviewPrompt } from "../../src/create-prompt/templates/review-validator-prompt";
import { generateGitlabSinglePassReviewPrompt } from "../../src/gitlab/prompts/validator";
import { freezeReviewCli } from "../../src/entrypoints/freeze-review-cli";
import { run as runReviewLifecycle } from "../../src/entrypoints/github-review-lifecycle";
import * as lifecycleOps from "../../src/github/operations/review-lifecycle";
import { DroidRunType } from "../../src/run-type";
import { createMockContext } from "../mockContext";

const ROOT = join(import.meta.dir, "../..");
const HEAD_SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);

function validSinglePassPayload(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    meta: {
      repo: "owner/repo",
      prNumber: 42,
      headSha: HEAD_SHA,
      baseRef: "main",
      validatedAt: "2026-04-20T00:00:00.000Z",
    },
    results: [
      {
        status: "approved",
        comment: {
          id: "f-1",
          title: "Missing null check crashes request handler",
          severity: "P1",
          category: "correctness",
          security: false,
          path: "src/server.ts",
          body: "Dereferencing req.user throws when auth is optional.",
          why: "Public routes reach this handler with req.user undefined.",
          verification:
            "Traced GET /health through router.ts:18 to server.ts:42.",
          outside_diff: false,
          line: 42,
          startLine: null,
          side: "RIGHT",
          commit_id: HEAD_SHA,
        },
      },
    ],
    reviewSummary: {
      status: "approved",
      body: "One P1 null dereference needs a guard before merge.",
      whatChanged: "Adds optional auth middleware.",
    },
    ...overrides,
  };
}

describe("single-pass session tag contract", () => {
  it("emits code-review tag with metadata.pass = 'full'", () => {
    const tag = buildReviewSessionTag({
      pass: "full",
      reviewType: "code",
      platform: "github",
      repo: "Factory-AI/droid-action",
      pr: 352,
      securityReview: true,
      runId: "999",
    });
    expect(tag.name).toBe("code-review");
    expect(tag.metadata.pass).toBe("full");
    expect(tag.metadata.reviewType).toBe("code");
    expect(tag.metadata.securityReview).toBe("true");

    const ctx = createMockContext({
      eventName: "pull_request",
      isPR: true,
      entityNumber: 77,
    });
    const arg = githubReviewSessionTagArg({
      pass: "full",
      runType: DroidRunType.Review,
      context: ctx,
    });
    expect(arg).toStartWith("--tag ");
    expect(arg).toContain('"name":"code-review"');
    expect(arg).toContain('"pass":"full"');
  });
});

describe("single-pass argument sanitization (P2 fixes)", () => {
  it("strips every tool selection flag in space and equals forms", () => {
    const dirty = [
      '--enabled-tools "Read,github_pr___submit_review"',
      "--disabled-tools=Task,Skill",
      "--only-tools Read",
      "--add-tools=github_comment___update_droid_comment",
      "--remove-tools Skill",
      '--allowed-tools "Execute"',
      "--allowedTools=Read",
      "--enabledTools Read",
      "--disallowed-tools Execute",
      "--disallowedTools=Task",
      '--model "gpt-5.4"',
      "--verbose",
    ].join(" ");

    const cleaned = stripToolSelectionArgs(dirty);
    expect(cleaned).not.toContain("tools");
    expect(cleaned).not.toContain("Tools");
    expect(cleaned).not.toContain("github_pr");
    expect(cleaned).toContain("--model");
    expect(cleaned).toContain("gpt-5.4");
    expect(cleaned).toContain("--verbose");
  });

  it("strips output-format overrides without harming unrelated flags", () => {
    expect(
      stripOutputFormatArgs(
        "-o json --output-format text --output-format=markdown -otext --other-flag value",
      ),
    ).toBe("--other-flag value");
  });

  it("sanitizes single-pass args across aliases, tool selectors, MCP flags, and output format", () => {
    const cleaned = sanitizeSinglePassDroidArgs(
      '--allowedTools "Read,github_pr___x" --mcp-config=/tmp/mcp.json --disabled-tools Skill -o json --output-format=text --reasoning-effort high',
    );
    expect(cleaned).toBe("--reasoning-effort high");
  });

  it("preserves literal wildcard arguments across sanitizeSinglePassDroidArgs and runner argv parsing", () => {
    const dirty = [
      '--model="gpt-*-sol"',
      '--append-system-prompt "*.ts"',
      `--append-system-prompt "it's *.ts? yes"`,
      "--enabled-tools Read,Execute",
      "-o json",
      "--output-format=text",
    ].join(" ");

    const cleaned = sanitizeSinglePassDroidArgs(dirty);
    expect(parseShellArgs(cleaned)).toEqual([
      "--model=gpt-*-sol",
      "--append-system-prompt",
      "*.ts",
      "--append-system-prompt",
      "it's *.ts? yes",
    ]);

    const prepared = prepareRunConfig("/tmp/prompt.txt", {
      droidArgs: cleaned,
      singlePassOutput: "/tmp/review_validated.json",
    });
    expect(prepared.droidArgs).toEqual([
      "exec",
      "--output-format",
      "stream-json",
      "--skip-permissions-unsafe",
      "--model=gpt-*-sol",
      "--append-system-prompt",
      "*.ts",
      "--append-system-prompt",
      "it's *.ts? yes",
      "-f",
      "/tmp/prompt.txt",
    ]);
  });

  it("preserves unquoted and backslash-escaped wildcards while still dropping shell control operators", () => {
    const cleaned = sanitizeSinglePassDroidArgs(
      '--model=gpt-*-sol --append-system-prompt \\*.ts --enabled-tools "*.ts" ; | && -o json',
    );
    const prepared = prepareRunConfig("/tmp/prompt.txt", {
      droidArgs: cleaned,
      singlePassOutput: "/tmp/review_validated.json",
    });
    expect(prepared.droidArgs).toEqual([
      "exec",
      "--output-format",
      "stream-json",
      "--skip-permissions-unsafe",
      "--model=gpt-*-sol",
      "--append-system-prompt",
      "*.ts",
      "-f",
      "/tmp/prompt.txt",
    ]);
  });
});

describe("strict single-pass validated review parsing", () => {
  it("accepts valid single-pass output including empty findings, outside_diff, security, and resolutions", () => {
    const payload = validSinglePassPayload({
      results: [
        {
          status: "approved",
          comment: {
            id: "f-sec-1",
            title: "SQL query interpolates user input",
            severity: "P0",
            category: "security",
            security: true,
            securitySeverity: "critical",
            path: "src/db.ts",
            body: "Use parameterized bindings.",
            verification: "Traced query param to raw SQL call.",
            outside_diff: true,
            line: null,
            side: "RIGHT",
            commit_id: HEAD_SHA,
          },
        },
        {
          status: "rejected",
          candidate: { path: "src/foo.ts", title: "Style nit" },
          reason: "Unverified stylistic preference.",
        },
      ],
      findingResolutions: [
        {
          id: "f-prev-1",
          status: "fixed",
          evidence: "Guard added at line 12.",
        },
        { id: "f-sec-1", status: "open", evidence: "Interpolation remains." },
      ],
    });

    const parsed = parseValidatedReview(JSON.stringify(payload), {
      headSha: HEAD_SHA,
    });
    expect(parsed.approvedCount).toBe(1);
    expect(parsed.rejectedCount).toBe(1);
    expect(parsed.outsideDiff).toHaveLength(1);
    expect(parsed.outsideDiff[0]!.securitySeverity).toBe("critical");
    expect(parsed.fixedFindings).toEqual([
      { id: "f-prev-1", evidence: "Guard added at line 12." },
    ]);

    const clean = parseValidatedReview(
      JSON.stringify(validSinglePassPayload({ results: [] })),
      { headSha: HEAD_SHA },
    );
    expect(clean.approvedCount).toBe(0);
    expect(clean.approved).toEqual([]);
  });

  it("rejects duplicate approved finding IDs", () => {
    const base = validSinglePassPayload();
    const dup = validSinglePassPayload({
      results: [base.results[0], structuredClone(base.results[0])],
    });
    expect(() =>
      parseValidatedReview(JSON.stringify(dup), { headSha: HEAD_SHA }),
    ).toThrow(/duplicate approved finding id "f-1"/);
  });

  it("rejects conflicting open and fixed resolutions for the same finding ID", () => {
    const payload = validSinglePassPayload({
      findingResolutions: [
        { id: "f-old", status: "fixed", evidence: "Looks fixed." },
        { id: "f-old", status: "open", evidence: "Actually still broken." },
      ],
    });
    expect(() =>
      parseValidatedReview(JSON.stringify(payload), { headSha: HEAD_SHA }),
    ).toThrow(/conflicting finding resolutions for id "f-old"/);
  });

  it("rejects marking an approved finding as fixed in findingResolutions", () => {
    const payload = validSinglePassPayload({
      findingResolutions: [
        { id: "f-1", status: "fixed", evidence: "Contradictory fix claim." },
      ],
    });
    expect(() =>
      parseValidatedReview(JSON.stringify(payload), { headSha: HEAD_SHA }),
    ).toThrow(/cannot be both approved and marked fixed/);
  });

  it("requires valid securitySeverity on approved security findings", () => {
    const base = validSinglePassPayload();
    const missingSecSev = structuredClone(base);
    (missingSecSev.results[0]!.comment as Record<string, unknown>).security =
      true;
    expect(() =>
      parseValidatedReview(JSON.stringify(missingSecSev), {
        headSha: HEAD_SHA,
      }),
    ).toThrow(/requires `securitySeverity`/);

    const badSecSev = structuredClone(base);
    (
      badSecSev.results[0]!.comment as Record<string, unknown>
    ).securitySeverity = "urgent";
    expect(() =>
      parseValidatedReview(JSON.stringify(badSecSev), { headSha: HEAD_SHA }),
    ).toThrow(/invalid `securitySeverity`/);
  });

  it("rejects missing version, mismatched headSha, missing summary, P3 severity, missing verification, and bad anchors", () => {
    expect(() =>
      parseValidatedReview(
        JSON.stringify(validSinglePassPayload({ version: 2 })),
        { headSha: HEAD_SHA },
      ),
    ).toThrow(InvalidValidatedReviewError);

    expect(() =>
      parseValidatedReview(
        JSON.stringify(
          validSinglePassPayload({
            meta: { headSha: OTHER_SHA },
          }),
        ),
        { headSha: HEAD_SHA },
      ),
    ).toThrow(/meta\.headSha/);

    expect(() =>
      parseValidatedReview(
        JSON.stringify(validSinglePassPayload({ reviewSummary: { body: "" } })),
        { headSha: HEAD_SHA },
      ),
    ).toThrow(/reviewSummary\.body/);

    const p3 = validSinglePassPayload();
    (p3.results[0]!.comment as Record<string, unknown>).severity = "P3";
    expect(() =>
      parseValidatedReview(JSON.stringify(p3), { headSha: HEAD_SHA }),
    ).toThrow(/invalid `severity`/);

    const noVerif = validSinglePassPayload();
    delete (noVerif.results[0]!.comment as Record<string, unknown>)
      .verification;
    expect(() =>
      parseValidatedReview(JSON.stringify(noVerif), { headSha: HEAD_SHA }),
    ).toThrow(/missing `verification`/);

    const badLine = validSinglePassPayload();
    (badLine.results[0]!.comment as Record<string, unknown>).line = 0;
    expect(() =>
      parseValidatedReview(JSON.stringify(badLine), { headSha: HEAD_SHA }),
    ).toThrow(/invalid `line`/);

    const unanchored = validSinglePassPayload();
    (unanchored.results[0]!.comment as Record<string, unknown>).line = null;
    (unanchored.results[0]!.comment as Record<string, unknown>).outside_diff =
      false;
    expect(() =>
      parseValidatedReview(JSON.stringify(unanchored), { headSha: HEAD_SHA }),
    ).toThrow(/no usable line anchor/);

    const rejectedNoReason = validSinglePassPayload({
      results: [{ status: "rejected" }],
    });
    expect(() =>
      parseValidatedReview(JSON.stringify(rejectedNoReason), {
        headSha: HEAD_SHA,
      }),
    ).toThrow(/requires a non-empty `reason`/);
  });

  it("preserves lenient two-pass parsing when singlePass option is omitted", () => {
    const legacy = {
      results: [
        {
          status: "approved",
          comment: {
            path: "src/a.ts",
            body: "[P2] Legacy finding",
            line: 5,
            side: "RIGHT",
          },
        },
      ],
    };
    const parsed = parseValidatedReview(JSON.stringify(legacy));
    expect(parsed.approvedCount).toBe(1);
    expect(parsed.approved).toHaveLength(1);
  });
});

describe("single-pass prompt and guidelines", () => {
  const savedEnv = { ...process.env };
  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) delete process.env[key];
    }
    Object.assign(process.env, savedEnv);
  });

  it("inlines guidelines with subagent forwarding for pass='full'", () => {
    const section = buildRepoGuidelinesSection(
      {
        source: ".factory/skills/review-guidelines/SKILL.md@main",
        path: "/tmp/review-guidelines.md",
        body: "# Always check auth\n",
      },
      "full",
    );
    expect(section).toContain("Always check auth");
    expect(section).toContain("subagents");
  });

  it("generates GitHub single-pass prompt without Pass-2 candidate references and with security/suggestions controls", () => {
    process.env.SECURITY_REVIEW_ENABLED = "true";
    process.env.REVIEW_VALIDATED_PATH = "/tmp/custom/validated.json";

    const ctx = {
      repository: "owner/repo",
      eventData: {
        eventName: "pull_request" as const,
        isPR: true as const,
        prNumber: "19",
        baseBranch: "main",
      },
      prBranchData: {
        headRefName: "feat",
        headRefOid: HEAD_SHA,
        isFork: false,
      },
      includeSuggestions: false,
      reviewArtifacts: {
        diffPath: "/tmp/pr.diff",
        commentsPath: "/tmp/comments.json",
        descriptionPath: "/tmp/desc.txt",
      },
      reviewGuidelines: {
        source: ".factory/skills/review-guidelines/SKILL.md@main",
        path: "/tmp/review-guidelines.md",
        body: "Check tenant scoping",
      },
    };

    const prompt = generateSinglePassReviewPrompt(ctx as any);
    expect(prompt).toContain("Invoke the 'review' skill");
    expect(prompt).toContain("parallel workers and reconciliation");
    expect(prompt).toContain("/tmp/custom/validated.json");
    expect(prompt).not.toContain("Phase 2 (validator)");
    expect(prompt).not.toContain("review_candidates.json");
    expect(prompt).toContain("Do NOT include code suggestion blocks.");
    expect(prompt).toContain('subagent_type: "security-reviewer"');
    expect(prompt).toContain("Check tenant scoping");
    expect(prompt).toContain("changedFindingIndexes");
    expect(prompt).not.toContain('"P3"');
    expect(prompt).toContain("Do not post anything yourself");
  });

  it("generates GitLab single-pass prompt with MR terminology", () => {
    const prompt = generateGitlabSinglePassReviewPrompt({
      projectPath: "group/project",
      mrIid: 12,
      mrTitle: "Fix bug",
      sourceBranch: "feat",
      targetBranch: "main",
      headSha: HEAD_SHA,
      diffPath: "/tmp/mr.diff",
      commentsPath: "/tmp/notes.json",
      descriptionPath: "/tmp/desc.txt",
      candidatesPath: "/tmp/candidates.json",
      validatedPath: "/tmp/validated.json",
      includeSuggestions: true,
      securityReviewEnabled: true,
    });
    expect(prompt).toContain("MR !12");
    expect(prompt).toContain("Invoke the 'review' skill");
    expect(prompt).toContain('subagent_type: "security-reviewer"');
    expect(prompt).not.toContain("Phase 2 (validator)");
    expect(prompt).not.toContain("/tmp/candidates.json");
    expect(prompt).toContain("/tmp/validated.json");
  });
});

describe("freezeReviewCli version gating", () => {
  let dir: string;
  let outputs: Record<string, string>;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "freeze-cli-single-"));
    outputs = {};
    spyOn(core, "setOutput").mockImplementation((k, v) => {
      outputs[k] = String(v);
    });
  });

  afterEach(async () => {
    mock.restore();
    await rm(dir, { recursive: true, force: true });
  });

  it("enables single-pass when CLI meets minimum version and run is ready", async () => {
    const cli = join(dir, "droid");
    await writeFile(cli, '#!/bin/sh\necho "1.36.0"\n');
    await chmod(cli, 0o755);

    const res = await freezeReviewCli(cli, {
      singlePassReady: true,
    });
    expect(res.review_single_pass).toBe("true");
    expect(res.review_single_pass_supported).toBe("true");
    expect(res.review_cli_version).toBe("1.36.0");
    expect(res.review_cli_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(outputs.review_single_pass).toBe("true");
  });

  it("falls back to two-pass when CLI is 1.35.0 (below default minimum 1.36.0)", async () => {
    const cli = join(dir, "droid");
    await writeFile(cli, '#!/bin/sh\necho "1.35.0"\n');
    await chmod(cli, 0o755);

    const res = await freezeReviewCli(cli, {
      singlePassReady: true,
    });
    expect(res.review_single_pass).toBe("false");
    expect(res.review_single_pass_supported).toBe("false");
    expect(res.review_cli_version).toBe("1.35.0");
  });

  it("keeps two-pass when singlePassReady is false while still recording review_cli_version once", async () => {
    const invocationsPath = join(dir, "invocations.log");
    const cli = join(dir, "droid");
    await writeFile(
      cli,
      `#!/bin/sh\necho run >> ${JSON.stringify(invocationsPath)}\necho "1.99.0"\n`,
    );
    await chmod(cli, 0o755);

    const res = await freezeReviewCli(cli, {
      singlePassReady: false,
    });
    expect(res.review_single_pass).toBe("false");
    expect(res.review_single_pass_supported).toBe("false");
    expect(res.review_cli_version).toBe("1.99.0");
    expect(
      (await readFile(invocationsPath, "utf8")).trim().split("\n"),
    ).toHaveLength(1);
  });

  it("falls back to two-pass when the version probe fails or returns an unparseable/prerelease version", async () => {
    const failCli = join(dir, "droid-fail");
    await writeFile(failCli, "#!/bin/sh\nexit 2\n");
    await chmod(failCli, 0o755);

    const failRes = await freezeReviewCli(failCli, {
      singlePassReady: true,
    });
    expect(failRes.review_single_pass).toBe("false");
    expect(failRes.review_cli_version).toBe("");

    const rcCli = join(dir, "droid-rc");
    await writeFile(rcCli, '#!/bin/sh\necho "1.36.0-rc.1"\n');
    await chmod(rcCli, 0o755);

    const rcRes = await freezeReviewCli(rcCli, {
      singlePassReady: true,
    });
    expect(rcRes.review_single_pass).toBe("false");
    expect(rcRes.review_cli_version).toBe("1.36.0-rc.1");
  });
});

describe("freezeReviewCli launcher selection", () => {
  let dir: string;
  let outputs: Record<string, string>;
  // Bun is a native executable whose --version output parses as a CLI version.
  const native = process.execPath;
  const sdkRun = {
    codeReview: true,
    sdkMinVersion: "1.0.0",
    callerArgs: "",
    singlePassReady: true,
    minVersion: "1.0.0",
  };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "freeze-cli-launcher-"));
    outputs = {};
    spyOn(core, "setOutput").mockImplementation((k, v) => {
      outputs[k] = String(v);
    });
  });

  afterEach(async () => {
    mock.restore();
    delete process.env.REVIEW_CODE_REVIEW;
    delete process.env.REVIEW_SINGLE_PASS_READY;
    delete process.env.DROID_ARGS;
    delete process.env.FACTORY_RUNTIME_SETTINGS_PATH;
    await rm(dir, { recursive: true, force: true });
  });

  it("selects the SDK for a code review on a native CLI at the floor with no caller flags", async () => {
    const res = await freezeReviewCli(native, sdkRun);
    expect(res.launcher).toBe("sdk");
    expect(outputs.launcher).toBe("sdk");
  });

  it("selects exec when the caller passes a droid flag", async () => {
    const callerArgs = '--session-title "Shipping review"';
    const res = await freezeReviewCli(native, { ...sdkRun, callerArgs });
    expect(res.launcher).toBe("exec");
    expect(outputs.launcher).toBe("exec");
  });

  it("ignores caller flags the single-pass review never passes on", async () => {
    const res = await freezeReviewCli(native, {
      ...sdkRun,
      callerArgs: "--enabled-tools Read -o json",
    });
    expect(res.launcher).toBe("sdk");
  });

  it("selects exec for a run that is not a code review", async () => {
    const res = await freezeReviewCli(native, { ...sdkRun, codeReview: false });
    expect(res.launcher).toBe("exec");
  });

  it("selects exec for a review that runs in two passes", async () => {
    const res = await freezeReviewCli(native, {
      ...sdkRun,
      singlePassReady: false,
    });
    expect(res.launcher).toBe("exec");
  });

  it("selects exec below the floor, and by default for every released CLI", async () => {
    const log = spyOn(console, "log");
    const below = await freezeReviewCli(native, {
      ...sdkRun,
      sdkMinVersion: "99.0.0",
    });
    expect(below.launcher).toBe("exec");
    const { sdkMinVersion: _, ...defaultFloor } = sdkRun;
    const byDefault = await freezeReviewCli(native, defaultFloor);
    expect(byDefault.launcher).toBe("exec");
    // Nothing about the launcher is logged while exec is the only choice.
    expect(log.mock.calls.flat().join("\n")).not.toContain("launcher");
  });

  it("selects exec for a launcher script, whatever version it reports", async () => {
    const cli = join(dir, "droid");
    await writeFile(cli, '#!/bin/sh\necho "99.0.0"\n');
    await chmod(cli, 0o755);
    const res = await freezeReviewCli(cli, sdkRun);
    expect(res.review_cli_version).toBe("99.0.0");
    expect(res.launcher).toBe("exec");
  });

  it("selects exec when the workflow names its own runtime settings file", async () => {
    process.env.FACTORY_RUNTIME_SETTINGS_PATH = join(dir, "settings.json");
    const res = await freezeReviewCli(native, sdkRun);
    expect(res.launcher).toBe("exec");
  });

  it("reads the run kind and the caller's droid_args from the step environment", async () => {
    const floor = { sdkMinVersion: "1.0.0", minVersion: "1.0.0" };
    process.env.REVIEW_SINGLE_PASS_READY = "true";
    expect((await freezeReviewCli(native, floor)).launcher).toBe("exec");
    process.env.REVIEW_CODE_REVIEW = "true";
    expect((await freezeReviewCli(native, floor)).launcher).toBe("sdk");
    process.env.DROID_ARGS = "--use-spec";
    expect((await freezeReviewCli(native, floor)).launcher).toBe("exec");
  });
});

describe("single-pass GitHub review lifecycle phases", () => {
  const savedEnv = { ...process.env };
  afterEach(() => {
    mock.restore();
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) delete process.env[key];
    }
    Object.assign(process.env, savedEnv);
  });

  it("maps reviewing and posting phases with 'Reviewed' completion label", async () => {
    const calls: Array<{ name: string; completedName?: string }> = [];
    spyOn(lifecycleOps, "loadBoundReviewLifecycle").mockResolvedValue({
      completed: false,
    } as any);
    spyOn(lifecycleOps, "advanceReviewLifecycle").mockImplementation(
      async (opts) => {
        calls.push({ name: opts.name, completedName: opts.completedName });
      },
    );

    process.env.REVIEW_PHASE = "reviewing";
    await runReviewLifecycle({ octokit: {} as any });
    process.env.REVIEW_PHASE = "posting";
    await runReviewLifecycle({ octokit: {} as any });

    expect(calls).toEqual([
      { name: "Reviewing", completedName: undefined },
      { name: "Posting review", completedName: "Reviewed" },
    ]);
  });
});

describe("workflow single-pass wiring invariants", () => {
  const loadYaml = (rel: string): any =>
    parse(readFileSync(join(ROOT, rel), "utf8"));
  const stepById = (doc: any, id: string): any =>
    doc.runs.steps.find((s: any) => s.id === id);
  const stepByName = (doc: any, name: string): any =>
    doc.runs.steps.find((s: any) => s.name === name);

  for (const rel of ["action.yml", "review/action.yml"]) {
    it(`wires version-gated single-pass and credential isolation in ${rel}`, () => {
      const doc = loadYaml(rel);
      const cliStep = stepById(doc, "review_cli");
      const execStep = stepById(doc, rel === "action.yml" ? "droid" : "review");
      const prepVal = stepById(doc, "prepare_validator");
      const valStep = stepById(
        doc,
        rel === "action.yml" ? "droid_validator" : "validator",
      );
      const postStep = stepById(doc, "post_review");
      const lcStart = stepByName(doc, "Review lifecycle candidates");
      const lcVal = stepByName(doc, "Review lifecycle validated");
      const lcPost = stepByName(doc, "Review lifecycle posted");
      const lcFin = stepByName(doc, "Review lifecycle finalize");

      expect(cliStep.env.REVIEW_SINGLE_PASS_READY).toContain(
        "review_single_pass_ready == 'true'",
      );
      expect(lcStart.env.REVIEW_PHASE).toContain("'reviewing'");
      expect(lcStart.env.REVIEW_PHASE).toContain("'candidates'");

      expect(execStep.env.INPUT_PROMPT_FILE).toContain(
        "droid-prompt-single.txt",
      );
      expect(execStep.env.INPUT_DROID_ARGS).toContain("droid_args_single");
      expect(execStep.env.INPUT_MCP_TOOLS).toContain('{"mcpServers":{}}');
      expect(execStep.env.INPUT_PATH_TO_DROID_EXECUTABLE).toContain(
        "steps.review_cli.outputs.review_cli_path",
      );
      expect(execStep.env.INPUT_SINGLE_PASS_OUTPUT).toContain(
        "inputs.review_validated_path",
      );
      expect(execStep.env.GITHUB_TOKEN).toContain(
        "steps.review_cli.outputs.review_single_pass != 'true'",
      );

      expect(lcVal.if).toContain(
        "steps.review_cli.outputs.review_single_pass != 'true'",
      );
      expect(prepVal.if).toContain(
        "steps.review_cli.outputs.review_single_pass != 'true'",
      );
      expect(valStep.if).toContain(
        "steps.review_cli.outputs.review_single_pass != 'true'",
      );

      expect(lcPost.if).toContain(
        "steps.review_cli.outputs.review_single_pass == 'true'",
      );
      expect(lcPost.env.REVIEW_PHASE).toContain("'posting'");
      expect(postStep.if).toContain(
        "steps.review_cli.outputs.review_single_pass == 'true'",
      );
      expect(postStep.run).toContain(
        'REVIEW_SINGLE_PASS="${REVIEW_SINGLE_PASS:-}"',
      );
      expect(postStep.env.REVIEW_SINGLE_PASS).toBe(
        "${{ steps.review_cli.outputs.review_single_pass }}",
      );
      expect(lcFin.env.DROID_SUCCESS).toContain(
        "steps.review_cli.outputs.review_single_pass == 'true' && steps.post_review.outputs.conclusion == 'success'",
      );
    });
  }

  it("keeps security/action.yml strictly two-pass", () => {
    const raw = readFileSync(join(ROOT, "security/action.yml"), "utf8");
    expect(raw).not.toContain("review_single_pass");
    expect(raw).not.toContain("droid-prompt-single.txt");
  });

  it("wires single-pass branching, template opt-in, and stale-output cleanup in templates/droid-review.yml", () => {
    const [, jobs] = parseAllDocuments(
      readFileSync(join(ROOT, "templates/droid-review.yml"), "utf8"),
    ).map((doc) => doc.toJS());
    expect(jobs["droid-review"].variables.DROID_SINGLE_PASS_TEMPLATE).toBe(
      "true",
    );
    const script = jobs["droid-review"].script.join("\n");
    expect(script).toContain("DROID_SINGLE_PASS:-");
    expect(script).toContain("DROID_SESSION_TAG_FULL:-code-review");
    expect(script).toContain('rm -f "$VALIDATED_PATH"');
  });
});
