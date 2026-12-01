import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import * as core from "@actions/core";
import * as prFetcher from "../../../src/github/data/pr-fetcher";
import { prepareReviewMode } from "../../../src/tag/commands/review";
import { DroidRunType } from "../../../src/run-type";
import { createMockContext } from "../../mockContext";
import type { Octokits } from "../../../src/github/api/client";

describe("obsolete validator trusted pre-model scope producer", () => {
  afterEach(() => mock.restore());
  for (const scenario of [
    { label: "automatic general", eligible: true },
    { label: "full", fullReview: true, eligible: false },
    {
      label: "manual issue comment",
      eventName: "issue_comment",
      eligible: false,
    },
    { label: "not automatic", automaticReview: false, eligible: false },
    {
      label: "combined security",
      automaticSecurityReview: true,
      eligible: false,
    },
    {
      label: "security only",
      automaticReview: false,
      automaticSecurityReview: true,
      eligible: false,
    },
    { label: "default role", runType: DroidRunType.Default, eligible: false },
    { label: "null role", runType: null, eligible: false },
  ]) {
    it(`freezes ${scenario.label} eligibility before the first live read`, async () => {
      const outputs: Record<string, string> = {};
      spyOn(core, "setOutput").mockImplementation((name, value) => {
        outputs[name] = String(value);
      });
      const marker = new Error("stop at the first awaited API dependency");
      spyOn(prFetcher, "fetchPRBranchData").mockImplementation(async () => {
        expect(outputs.review_validator_skip_obsolete).toBe(
          String(scenario.eligible),
        );
        throw marker;
      });
      const context = createMockContext({
        eventName:
          scenario.eventName === "issue_comment"
            ? "issue_comment"
            : "pull_request",
        eventAction: "opened",
        isPR: true,
        entityNumber: 7,
        inputs: {
          automaticReview: scenario.automaticReview ?? true,
          automaticSecurityReview: scenario.automaticSecurityReview ?? false,
        },
      });
      await expect(
        prepareReviewMode({
          context,
          octokit: {} as Octokits,
          githubToken: "offline-fixture-token",
          fullReview: scenario.fullReview,
          runType: scenario.runType,
        }),
      ).rejects.toThrow(marker.message);
      expect(outputs.review_validator_skip_obsolete).toBe(
        String(scenario.eligible),
      );
    });
  }
});
