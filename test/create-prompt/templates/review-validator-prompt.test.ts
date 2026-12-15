import { describe, expect, it } from "bun:test";
import {
  generateReviewValidatorPrompt,
  generateSinglePassReviewPrompt,
} from "../../../src/create-prompt/templates/review-validator-prompt";
import { buildFindingTextSection } from "../../../src/core/review/prompts/finding-text";
import type { PreparedContext } from "../../../src/create-prompt/types";

function createBaseContext(
  overrides: Partial<PreparedContext> = {},
): PreparedContext {
  return {
    repository: "test-owner/test-repo",
    droidCommentId: "123",
    triggerPhrase: "@droid",
    eventData: {
      eventName: "issue_comment",
      commentId: "456",
      prNumber: "42",
      isPR: true,
      commentBody: "@droid review",
    },
    prBranchData: {
      headRefName: "feature/test",
      headRefOid: "abc123def",
    },
    githubContext: undefined,
    ...overrides,
  } as PreparedContext;
}

describe("generateReviewValidatorPrompt", () => {
  it("asks for a fix outline for a --showme review", () => {
    for (const includeSuggestions of [true, false]) {
      const prompt = generateReviewValidatorPrompt(
        createBaseContext({ includeSuggestions }),
        {
          fixOutline: true,
        },
      );
      expect(prompt).toContain(buildFindingTextSection(includeSuggestions));
      const example = /```json\n([\s\S]*?)\n```/.exec(prompt)?.[1];
      expect(JSON.parse(example!).results[0].comment).toMatchObject({
        fix_markdown: expect.any(String),
        fix_lines: 2,
      });
    }
    expect(
      generateReviewValidatorPrompt(createBaseContext(), { fixOutline: true }),
    ).toContain("Check any outline");
  });
  it("asks a single-pass review for a fix outline only for --showme", () => {
    const section = buildFindingTextSection(true);
    expect(
      generateSinglePassReviewPrompt(createBaseContext(), { fixOutline: true }),
    ).toContain(section);
    expect(generateSinglePassReviewPrompt(createBaseContext())).not.toContain(
      section,
    );
  });
  it("references PR description artifact in inputs", () => {
    const context = createBaseContext({
      reviewArtifacts: {
        diffPath: "/tmp/test/pr.diff",
        commentsPath: "/tmp/test/existing_comments.json",
        descriptionPath: "/tmp/test/pr_description.txt",
      },
    });

    const prompt = generateReviewValidatorPrompt(context);

    expect(prompt).toContain("PR Description: `/tmp/test/pr_description.txt`");
  });

  it("uses fallback description path when artifacts are not provided", () => {
    const context = createBaseContext();

    const prompt = generateReviewValidatorPrompt(context);

    expect(prompt).toContain("pr_description.txt");
  });

  it("instructs to invoke the review skill for Pass 2", () => {
    const context = createBaseContext();

    const prompt = generateReviewValidatorPrompt(context);

    expect(prompt).toContain("Invoke the 'review' skill");
    expect(prompt).toContain("Pass 2: Validation");
  });

  it("preserves validating candidate review comments framing", () => {
    const context = createBaseContext();

    const prompt = generateReviewValidatorPrompt(context);

    expect(prompt).toContain(
      "You are validating candidate review comments for PR",
    );
    expect(prompt).toContain(
      "Phase 2 (validator) of a two-pass review pipeline",
    );
  });

  it("makes the validated file the deliverable and forbids model-side posting", () => {
    const context = createBaseContext();
    const prompt = generateReviewValidatorPrompt(context);

    expect(prompt).toContain(
      "Writing `$RUNNER_TEMP/droid-prompts/review_validated.json` is your final action",
    );
    expect(prompt).toContain("through the GitHub API");
    expect(prompt).toContain("Do **NOT** attempt to post");
    expect(prompt).not.toContain("submit_review");
    expect(prompt).not.toContain("github_comment___update_droid_comment");
  });

  it("keeps the summary only in the validated file for the CI step", () => {
    const context = createBaseContext();
    const prompt = generateReviewValidatorPrompt(context);

    expect(prompt).toContain(
      "Do **NOT** write a summary anywhere other than the `reviewSummary` field",
    );
    expect(prompt).toContain("updates the tracking comment");
  });

  it("gives a schema example that parses as JSON", () => {
    const prompt = generateReviewValidatorPrompt(createBaseContext());

    const example = /```json\n([\s\S]*?)\n```/.exec(prompt)?.[1];
    expect(example).toBeDefined();
    const parsed = JSON.parse(example!);
    expect(parsed.reviewSummary.body).toContain("\n\n- optional whole-change");
  });
  it("carries whole-change observations in the summary without judging them", () => {
    const context = createBaseContext();
    const prompt = generateReviewValidatorPrompt(context);

    expect(prompt).toContain("up to three short bullets of whole-change");
    expect(prompt).toContain("Carry them\n  through unchanged");
    expect(prompt).toContain(
      "never approved,\n  rejected, or moved into `results`",
    );
  });

  it("includes correct PR context", () => {
    const context = createBaseContext({
      prBranchData: {
        headRefName: "feat/branch",
        headRefOid: "sha999",
      },
      eventData: {
        eventName: "issue_comment",
        commentId: "456",
        prNumber: "77",
        isPR: true,
        commentBody: "@droid review",
        baseBranch: "main",
      },
    });

    const prompt = generateReviewValidatorPrompt(context);

    expect(prompt).toContain("PR Number: 77");
    expect(prompt).toContain("PR Head SHA: sha999");
    expect(prompt).toContain("PR Base Ref: main");
  });

  it("includes output schema with validated results", () => {
    const context = createBaseContext();

    const prompt = generateReviewValidatorPrompt(context);

    expect(prompt).toContain("review_validated");
    expect(prompt).toContain('"version": 1');
    expect(prompt).toContain('"status": "approved"');
    expect(prompt).toContain('"status": "rejected"');
  });

  it("includes suggestion block rules reference when suggestions enabled", () => {
    const context = createBaseContext({ includeSuggestions: true });

    const prompt = generateReviewValidatorPrompt(context);

    expect(prompt).toContain("suggestion block rules");
  });

  it("excludes suggestion blocks when suggestions disabled", () => {
    const context = createBaseContext({ includeSuggestions: false });

    const prompt = generateReviewValidatorPrompt(context);

    expect(prompt).toContain("Do NOT include code suggestion blocks");
    expect(prompt).not.toContain("suggestion block rules");
  });

  it("carries the repository's review guidelines verbatim ahead of the context", () => {
    const context = createBaseContext({
      reviewGuidelines: {
        source: ".factory/skills/review-guidelines/SKILL.md@main",
        body: "# Team rules\n\n- Only P0 for data loss.",
        path: "/tmp/test/review_guidelines.md",
      },
    });

    const prompt = generateReviewValidatorPrompt(context);

    const block =
      '<review-guidelines source=".factory/skills/review-guidelines/SKILL.md@main">\n# Team rules\n\n- Only P0 for data loss.\n</review-guidelines>';
    expect(prompt).toContain(block);
    expect(prompt.indexOf(block)).toBeLessThan(prompt.indexOf("### Context"));
    expect(prompt).toContain("judging each candidate");
  });

  it("says nothing about guidelines when the repository has none", () => {
    const prompt = generateReviewValidatorPrompt(createBaseContext());

    expect(prompt).not.toContain("<review-guidelines");
    expect(prompt).not.toContain("Read that file in full before you start");
    expect(prompt).not.toContain("Repository review guidelines");
    expect(prompt).toContain("`source_guideline` is");
    expect(prompt).toContain(".factory/skills/review-guidelines/SKILL.md");
  });
});
