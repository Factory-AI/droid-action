import { expect, it, spyOn } from "bun:test";
import * as core from "@actions/core";
import * as fs from "fs/promises";
import * as contextModule from "../../src/github/context";
import * as validator from "../../src/tag/commands/review-validator";
import prepareValidator from "../../src/entrypoints/prepare-validator";
import { createMockContext } from "../mockContext";
import { DroidRunType } from "../../src/run-type";

it.each([undefined, "false", "true"])(
  "still admits the independent validator for valid empty candidates with navigation %p",
  async (flag) => {
    const changes = {
      REVIEW_DIFF_NAVIGATION: flag,
      REVIEW_CANDIDATES_PATH: "/public-fixture/candidates.json",
      GITHUB_TOKEN: "public-fixture-token",
      DROID_COMMENT_ID: "123",
      DROID_EXEC_RUN_TYPE: DroidRunType.Review,
    };
    const before = new Map(
      Object.keys(changes).map((key) => [key, process.env[key]]),
    );
    const parsedContext = spyOn(
      contextModule,
      "parseGitHubContext",
    ).mockReturnValue(createMockContext({ isPR: true, entityNumber: 42 }));
    const read = spyOn(fs, "readFile").mockResolvedValue('{"comments":[]}');
    const prepare = spyOn(
      validator,
      "prepareReviewValidatorMode",
    ).mockResolvedValue({
      commentId: 123,
      branchInfo: { baseBranch: "main", currentBranch: "feature" },
      mcpTools: '{"mcpServers":{}}',
    });
    const output = spyOn(core, "setOutput").mockImplementation(() => {});
    const secret = spyOn(core, "setSecret").mockImplementation(() => {});
    const failed = spyOn(core, "setFailed").mockImplementation(() => {});
    const exit = spyOn(process, "exit").mockImplementation(() => {
      throw new Error("Unexpected validator admission failure");
    });
    try {
      for (const [key, value] of Object.entries(changes)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await prepareValidator();
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(output).toHaveBeenCalledWith("validator_should_run", "true");
      expect(output).not.toHaveBeenCalledWith("validator_should_run", "false");
      expect(failed).not.toHaveBeenCalled();
    } finally {
      for (const mock of [
        parsedContext,
        read,
        prepare,
        output,
        secret,
        failed,
        exit,
      ])
        mock.mockRestore();
      for (const [key, value] of before) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  },
);
