import { describe, expect, test } from "bun:test";
import {
  rewriteMcpToolArgs,
  rewriteMcpToolPrompt,
  usesDoubleUnderscoreMcpNames,
} from "../src/utils/mcp-tool-names";

describe("Droid CLI MCP tool naming", () => {
  const versionCases: [string, boolean | undefined][] = [
    ["1.31.0", false],
    ["1.32.0", true],
    ["1.32.1", true],
    ["2.0.0", true],
    ["v1.32.0+build.1\n", true],
    ["1.32.0-rc.1", false],
    ["unparseable version", undefined],
  ];
  test.each(versionCases)("parses %j", (version, expected) => {
    expect(usesDoubleUnderscoreMcpNames(version)).toBe(expected);
  });

  test.each([
    "--enabled-tools",
    "--disabled-tools",
    "--restrict-tools",
    "--additional-tools",
    "--only-tools",
    "--add-tools",
    "--remove-tools",
  ])("rewrites MCP IDs in both forms of %s", (flag) => {
    const before = "Read, github_ci___get_ci_status custom-server___tool";
    const after = "Read, github_ci__get_ci_status custom-server__tool";
    expect(rewriteMcpToolArgs([flag, before, `${flag}=${before}`])).toEqual([
      flag,
      after,
      `${flag}=${after}`,
    ]);
  });

  test("preserves unrelated arguments, selectors, and modern IDs", () => {
    const args = [
      "--model",
      "example___model",
      "--append-system-prompt=Call github_pr___submit_review",
      "--only-tools=MCP:example/example___tool,custom__tool___suffix",
      "--",
      "--enabled-tools",
      "custom___tool",
    ];
    expect(rewriteMcpToolArgs(args)).toBe(args);
  });

  test("rewrites only action-owned MCP names in prompts", () => {
    expect(
      rewriteMcpToolPrompt(
        "Call `github_comment___update_droid_comment`, github_ci___get_ci_status, " +
          "github_pr___submit_review, github_inline_comment___create_inline_comment or github___search_code. " +
          "Keep custom___tool, other-github_pr___tool, github_prep___tool and github_pr__submit_review.",
      ),
    ).toBe(
      "Call `github_comment__update_droid_comment`, github_ci__get_ci_status, " +
        "github_pr__submit_review, github_inline_comment__create_inline_comment or github__search_code. " +
        "Keep custom___tool, other-github_pr___tool, github_prep___tool and github_pr__submit_review.",
    );
  });
});
