import { afterEach, describe, expect, it } from "bun:test";
import { reviewPromptSettingsFromEnvironment } from "../../../../src/core/review/prompts/settings";
import { generateReviewCandidatesPrompt } from "../../../../src/create-prompt/templates/review-candidates-prompt";
import { generateReviewValidatorPrompt } from "../../../../src/create-prompt/templates/review-validator-prompt";
import { generateSecurityCandidatesPrompt } from "../../../../src/create-prompt/templates/security-review-prompt";
import type { PreparedContext } from "../../../../src/create-prompt/types";
import { generateGitlabReviewCandidatesPrompt } from "../../../../src/gitlab/prompts/candidates";
import { generateGitlabReviewValidatorPrompt } from "../../../../src/gitlab/prompts/validator";

const paths = {
  diffPath: "/tmp/droid-prompts/pr.diff",
  commentsPath: "/tmp/droid-prompts/existing_comments.json",
  descriptionPath: "/tmp/droid-prompts/pr_description.txt",
  candidatesPath: "/tmp/droid-prompts/review_candidates.json",
  validatedPath: "/tmp/droid-prompts/review_validated.json",
  includeSuggestions: true,
  securityReviewEnabled: false,
};
const github: PreparedContext = {
  repository: "owner/repo",
  triggerPhrase: "@droid",
  eventData: {
    eventName: "pull_request",
    isPR: true,
    prNumber: "4",
    baseBranch: "main",
  },
  prBranchData: { headRefName: "feat", headRefOid: "abc" },
  reviewArtifacts: paths,
};
const gitlab = {
  ...paths,
  projectPath: "group/project",
  mrIid: 4,
  mrTitle: "t",
  sourceBranch: "feat",
  targetBranch: "main",
  headSha: "abc",
};
const heading = "### Finding labels: Blocking and Non-blocking";
const mapping =
  "P0 for a Blocking finding that meets the P0 bar, P1 for any other Blocking finding, and P2 for a Non-blocking finding";
const forward = "Give this section to every reviewer subagent";

describe("review_labels in review prompts", () => {
  const original = process.env.REVIEW_LABELS;
  afterEach(() => {
    if (original === undefined) delete process.env.REVIEW_LABELS;
    else process.env.REVIEW_LABELS = original;
  });

  it("keeps default prompts free of the labels section and setting", () => {
    delete process.env.REVIEW_LABELS;
    expect(reviewPromptSettingsFromEnvironment({})).not.toHaveProperty(
      "labels",
    );
    for (const prompt of [
      generateReviewCandidatesPrompt(github),
      generateReviewValidatorPrompt(github),
      generateSecurityCandidatesPrompt(github),
      generateGitlabReviewCandidatesPrompt({
        ...gitlab,
        reviewSettings: reviewPromptSettingsFromEnvironment({}),
      }),
    ]) {
      expect(prompt).not.toContain("Non-blocking");
      expect(prompt).not.toContain('"labels"');
    }
  });

  it("defines both labels and their stored severity in GitHub prompts", () => {
    process.env.REVIEW_LABELS = "blocking";
    const candidates = generateReviewCandidatesPrompt(github);
    const validator = generateReviewValidatorPrompt(github);
    for (const prompt of [candidates, validator]) {
      expect(prompt).toContain(heading);
      expect(prompt).toContain(mapping);
      expect(prompt).toContain('"labels": "blocking"');
    }
    expect(candidates).toContain(forward);
    expect(validator).not.toContain(forward);
    const security = generateSecurityCandidatesPrompt(github);
    expect(security).toContain(heading);
    expect(security).toContain(mapping);
  });

  it("defines both labels and their stored severity in GitLab prompts", () => {
    const reviewSettings = reviewPromptSettingsFromEnvironment({
      REVIEW_LABELS: "blocking",
    });
    const candidates = generateGitlabReviewCandidatesPrompt({
      ...gitlab,
      reviewSettings,
    });
    const validator = generateGitlabReviewValidatorPrompt({
      ...gitlab,
      reviewSettings,
    });
    for (const prompt of [candidates, validator]) {
      expect(prompt).toContain(heading);
      expect(prompt).toContain(mapping);
    }
    expect(candidates).toContain(forward);
    expect(validator).not.toContain(forward);
  });
});
