import { describe, expect, test } from "bun:test";
import type {
  IssueCommentEvent,
  PullRequestEvent,
} from "@octokit/webhooks-types";
import { shouldTriggerTag } from "../../src/tag";
import { createMockContext } from "../mockContext";

describe("shouldTriggerTag", () => {
  test("returns true when trigger phrase is present", () => {
    const contextWithTrigger = createMockContext({
      eventName: "issue_comment",
      isPR: false,
      inputs: {
        ...createMockContext().inputs,
        triggerPhrase: "@droid",
      },
      payload: {
        comment: {
          body: "Hey @droid, can you help?",
        },
      } as IssueCommentEvent,
    });

    expect(shouldTriggerTag(contextWithTrigger)).toBe(true);
  });

  test("returns false when trigger phrase is missing", () => {
    const contextWithoutTrigger = createMockContext({
      eventName: "issue_comment",
      isPR: false,
      inputs: {
        ...createMockContext().inputs,
        triggerPhrase: "@droid",
      },
      payload: {
        comment: {
          body: "This is just a regular comment",
        },
      } as IssueCommentEvent,
    });

    expect(shouldTriggerTag(contextWithoutTrigger)).toBe(false);
  });

  test("returns true for PR contexts when automaticReview is enabled", () => {
    const contextWithAutomaticReview = createMockContext({
      eventName: "issue_comment",
      isPR: true,
      inputs: {
        ...createMockContext().inputs,
        automaticReview: true,
      },
    });

    expect(shouldTriggerTag(contextWithAutomaticReview)).toBe(true);
  });

  test("returns true for PR contexts when automaticSecurityReview is enabled", () => {
    const contextWithAutomaticSecurityReview = createMockContext({
      eventName: "issue_comment",
      isPR: true,
      inputs: {
        ...createMockContext().inputs,
        automaticSecurityReview: true,
      },
    });

    expect(shouldTriggerTag(contextWithAutomaticSecurityReview)).toBe(true);
  });

  test("returns true for a pull request event its run plan reviews as a manual request", () => {
    const pushed = (manualReview: boolean) =>
      createMockContext({
        eventName: "pull_request",
        eventAction: "synchronize",
        isPR: true,
        inputs: { manualReview },
        payload: {
          pull_request: { body: "", title: "Rotate sessions" },
        } as PullRequestEvent,
      });

    expect(shouldTriggerTag(pushed(true))).toBe(true);
    expect(shouldTriggerTag(pushed(false))).toBe(false);
  });

  test("still needs a trigger in a comment on a pull request reviewed as a manual request", () => {
    const comment = createMockContext({
      eventName: "issue_comment",
      isPR: true,
      inputs: { manualReview: true },
      payload: {
        comment: { body: "Thanks, this looks right" },
      } as IssueCommentEvent,
    });

    expect(shouldTriggerTag(comment)).toBe(false);
  });
});
