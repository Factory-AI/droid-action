import { describe, expect, test } from "bun:test";
import {
  normalizeDroidArgs,
  parseAllowedTools,
  stripToolSelectionArgs,
} from "../../src/utils/parse-tools";

describe("tool selection arguments", () => {
  test("parses legacy, current, and built-in tool names in the same list", () => {
    expect(
      parseAllowedTools(
        '--allowed-tools "Read, github_ci___get_ci_status, custom__tool___suffix"',
      ),
    ).toEqual(["Read", "github_ci__get_ci_status", "custom__tool___suffix"]);
  });

  test("normalizes tool flags without changing other arguments", () => {
    const args = [
      "--allowedTools='Read, github___search_code'",
      "--disallowed-tools github_pr___submit_review",
      '--append-system-prompt "Keep example___text unchanged"',
    ].join(" ");
    const normalized = [
      "--enabled-tools='Read, github__search_code'",
      "--disabled-tools github_pr__submit_review",
      '--append-system-prompt "Keep example___text unchanged"',
    ].join(" ");

    expect(normalizeDroidArgs(args)).toBe(normalized);
    expect(parseAllowedTools(normalized)).toEqual([
      "Read",
      "github__search_code",
    ]);
    expect(stripToolSelectionArgs(normalized)).toBe(
      '--append-system-prompt "Keep example___text unchanged"',
    );
  });
});
