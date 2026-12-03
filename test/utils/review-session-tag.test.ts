import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse as parseShellArgs } from "shell-quote";
import { parse } from "yaml";
import { DroidRunType } from "../../src/run-type";
import {
  actionCheckoutSha,
  buildReviewSessionTag,
  formatReviewSessionTagArg,
  githubReviewSessionTagArg,
  REVIEW_SESSION_TAG_NAME,
  reviewTypeForRunType,
} from "../../src/utils/review-session-tag";

describe("actionCheckoutSha", () => {
  it("reports clone HEAD for branch, tag and detached checkouts, without discovering a reviewed parent", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "review action sha "));
    const git = (cwd: string, args: string[], input?: string) =>
      execFileSync("git", args, { cwd, input, encoding: "utf8" }).trim();
    try {
      const reviewed = path.join(dir, "reviewed checkout");
      const origin = path.join(dir, "action origin");
      for (const repo of [reviewed, origin]) {
        mkdirSync(repo);
        git(repo, ["init", "-q", "--initial-branch=main"]);
        const message = path.basename(repo);
        git(
          repo,
          ["fast-import", "--quiet"],
          [
            "commit refs/heads/main",
            "committer Fixture <fixture@example.com> 1700000000 +0000",
            `data ${message.length}`,
            message,
            "",
          ].join("\n"),
        );
      }
      const expected = git(origin, ["rev-parse", "HEAD"]);
      const reviewedSha = git(reviewed, ["rev-parse", "HEAD"]);
      expect(expected).not.toBe(reviewedSha);
      git(origin, ["tag", "release"]);
      const runtime = path.join(dir, "action runtime");
      for (const ref of ["main", "release"]) {
        git(dir, ["clone", "-q", "--branch", ref, origin, runtime]);
        const sha = actionCheckoutSha(runtime, reviewed);
        const passes = (["candidates", "validator"] as const).map(
          (pass) =>
            buildReviewSessionTag({
              pass,
              reviewType: "code",
              platform: ref === "main" ? "gitlab" : "azure-devops",
              repo: "example/review",
              pr: 5,
              securityReview: true,
              runId: "19",
              actionSha: sha,
            }).metadata,
        );
        expect(passes.map(({ actionSha }) => actionSha)).toEqual([
          expected,
          expected,
        ]);
        expect(passes.map(({ runId }) => runId)).toEqual(["19", "19"]);
        git(runtime, ["checkout", "-q", "--detach", expected]);
        expect(actionCheckoutSha(runtime, reviewed)).toBe(expected);
        rmSync(runtime, { recursive: true });
      }
      const archive = path.join(reviewed, "unpacked action");
      mkdirSync(archive);
      expect(actionCheckoutSha(archive)).toBeUndefined();
      expect(actionCheckoutSha(reviewed, reviewed)).toBeUndefined();
      expect(actionCheckoutSha(undefined)).toBeUndefined();
      expect(actionCheckoutSha("relative-root")).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("buildReviewSessionTag", () => {
  it("keeps the legacy tag name and stringifies the PR number", () => {
    const tag = buildReviewSessionTag({
      pass: "candidates",
      reviewType: "code",
      platform: "github",
      repo: "acme/widgets",
      pr: 42,
      securityReview: false,
      runId: "987",
      runAttempt: "2",
    });

    expect(tag).toEqual({
      name: REVIEW_SESSION_TAG_NAME,
      metadata: {
        pass: "candidates",
        reviewType: "code",
        platform: "github",
        repo: "acme/widgets",
        pr: "42",
        securityReview: "false",
        runId: "987",
        runAttempt: "2",
      },
    });
  });

  it("records the security review flag on code reviews only", () => {
    const input = {
      pass: "candidates",
      platform: "github",
      repo: "acme/widgets",
      pr: 42,
      securityReview: true,
    } as const;

    expect(
      buildReviewSessionTag({ ...input, reviewType: "code" }).metadata
        .securityReview,
    ).toBe("true");
    expect(
      "securityReview" in
        buildReviewSessionTag({ ...input, reviewType: "security" }).metadata,
    ).toBe(false);
  });

  it("omits run id and attempt when they are unavailable", () => {
    const tag = buildReviewSessionTag({
      pass: "validator",
      reviewType: "security",
      platform: "gitlab",
      repo: "group/sub/project",
      pr: 7,
      securityReview: false,
      runId: null,
      runAttempt: undefined,
    });

    expect(tag.metadata).toEqual({
      pass: "validator",
      reviewType: "security",
      platform: "gitlab",
      repo: "group/sub/project",
      pr: "7",
    });
    expect("runId" in tag.metadata).toBe(false);
    expect("runAttempt" in tag.metadata).toBe(false);
  });
});

describe("reviewTypeForRunType", () => {
  it.each([
    [DroidRunType.SecurityReview, "security"],
    [DroidRunType.Review, "code"],
    [DroidRunType.Default, "code"],
    [null, "code"],
    [undefined, "code"],
  ] as const)("maps %s to %s", (runType, expected) => {
    expect(reviewTypeForRunType(runType)).toBe(expected);
  });
});

describe("formatReviewSessionTagArg", () => {
  it("round-trips through the shell parser as a single --tag value", () => {
    const tag = buildReviewSessionTag({
      pass: "candidates",
      reviewType: "code",
      platform: "github",
      repo: "acme/widgets",
      pr: 42,
      securityReview: true,
      runId: "987",
    });

    const fragment = formatReviewSessionTagArg(tag);
    const parsed = parseShellArgs(
      `--enabled-tools "Read,Grep" ${fragment} --model "gpt-5"`,
    );

    expect(parsed).toEqual([
      "--enabled-tools",
      "Read,Grep",
      "--tag",
      JSON.stringify(tag),
      "--model",
      "gpt-5",
    ]);
    expect(JSON.parse(parsed[3] as string)).toEqual(tag);
  });

  it("survives a repo name containing a single quote", () => {
    const tag = buildReviewSessionTag({
      pass: "candidates",
      reviewType: "code",
      platform: "gitlab",
      repo: "group/it's-a-repo",
      pr: 1,
      securityReview: false,
    });

    const parsed = parseShellArgs(formatReviewSessionTagArg(tag));
    expect(parsed).toHaveLength(2);
    expect(JSON.parse(parsed[1] as string)).toEqual(tag);
  });
});

describe("githubReviewSessionTagArg", () => {
  const savedAttempt = process.env.GITHUB_RUN_ATTEMPT;
  const savedSecurityReviewEnabled = process.env.SECURITY_REVIEW_ENABLED;
  const savedActionRef = process.env.DROID_GITHUB_ACTION_REF;
  const savedWorkflowSha = process.env.GITHUB_SHA;
  const context = {
    runId: "1234567890",
    repository: { owner: "test-owner", repo: "test-repo" },
    entityNumber: 24,
  };

  beforeEach(() => {
    process.env.GITHUB_RUN_ATTEMPT = "3";
    delete process.env.SECURITY_REVIEW_ENABLED;
    delete process.env.DROID_GITHUB_ACTION_REF;
    process.env.GITHUB_SHA = "a".repeat(40);
  });

  afterEach(() => {
    if (savedAttempt === undefined) delete process.env.GITHUB_RUN_ATTEMPT;
    else process.env.GITHUB_RUN_ATTEMPT = savedAttempt;
    if (savedSecurityReviewEnabled === undefined)
      delete process.env.SECURITY_REVIEW_ENABLED;
    else process.env.SECURITY_REVIEW_ENABLED = savedSecurityReviewEnabled;
    if (savedActionRef === undefined)
      delete process.env.DROID_GITHUB_ACTION_REF;
    else process.env.DROID_GITHUB_ACTION_REF = savedActionRef;
    if (savedWorkflowSha === undefined) delete process.env.GITHUB_SHA;
    else process.env.GITHUB_SHA = savedWorkflowSha;
  });

  function metadataOf(fragment: string): unknown {
    const parsed = parseShellArgs(fragment);
    expect(parsed[0]).toBe("--tag");
    return (JSON.parse(parsed[1] as string) as { metadata: unknown }).metadata;
  }

  it("reports the same action pin for all passes and review types, not the workflow SHA", () => {
    process.env.DROID_GITHUB_ACTION_REF = "B".repeat(40);
    for (const runType of [DroidRunType.Review, DroidRunType.SecurityReview]) {
      for (const pass of ["candidates", "validator"] as const) {
        expect(
          metadataOf(githubReviewSessionTagArg({ pass, runType, context })),
        ).toMatchObject({
          pass,
          actionSha: "b".repeat(40),
          runId: context.runId,
          runAttempt: "3",
        });
      }
    }
  });

  it.each(["dev", "v1", "1abcdef", `${"f".repeat(40)}\n`])(
    "omits unverified GitHub ref %j without substituting the workflow SHA",
    (ref) => {
      process.env.DROID_GITHUB_ACTION_REF = ref;
      expect(
        metadataOf(
          githubReviewSessionTagArg({
            pass: "candidates",
            runType: DroidRunType.Review,
            context,
          }),
        ),
      ).not.toHaveProperty("actionSha");
    },
  );

  it("derives repo, PR, run id and attempt from the GitHub context", () => {
    const fragment = githubReviewSessionTagArg({
      pass: "validator",
      runType: DroidRunType.SecurityReview,
      context,
    });

    const parsed = parseShellArgs(fragment);
    expect(parsed[0]).toBe("--tag");
    expect(JSON.parse(parsed[1] as string)).toEqual({
      name: "code-review",
      metadata: {
        pass: "validator",
        reviewType: "security",
        platform: "github",
        repo: "test-owner/test-repo",
        pr: "24",
        runId: "1234567890",
        runAttempt: "3",
      },
    });
  });

  it("reads the security review flag from SECURITY_REVIEW_ENABLED", () => {
    const args = {
      pass: "candidates",
      runType: DroidRunType.Review,
      context,
    } as const;

    expect(metadataOf(githubReviewSessionTagArg(args))).toMatchObject({
      reviewType: "code",
      securityReview: "false",
    });

    process.env.SECURITY_REVIEW_ENABLED = "true";
    expect(metadataOf(githubReviewSessionTagArg(args))).toMatchObject({
      reviewType: "code",
      securityReview: "true",
    });
  });
});

describe("GitHub action revision wiring", () => {
  it.each([
    ["action.yml", "Prepare action"],
    ["action.yml", "Prepare validator"],
    ["review/action.yml", "Generate Review Prompt"],
    ["security/action.yml", "Generate Security Prompt"],
  ])("%s: captures the executing composite's context in %s", (file, name) => {
    const action = parse(
      readFileSync(path.join(import.meta.dir, "../..", file), "utf8"),
    ) as {
      runs: {
        steps: { name: string; env?: Record<string, string>; run?: string }[];
      };
    };
    const step = action.runs.steps.find((step) => step.name === name);
    expect(step?.env?.DROID_GITHUB_ACTION_REF).toBe("${{ github.action_ref }}");
    if (name === "Prepare validator") {
      expect(step?.run).toContain(
        'DROID_GITHUB_ACTION_REF="${DROID_GITHUB_ACTION_REF:-}"',
      );
    }
  });
});
