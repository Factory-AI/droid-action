/**
 * Utility functions for parsing and sanitizing Droid CLI tool/output arguments
 * These functions are used by tag mode commands and review flows.
 */

import {
  formatShellArgs,
  stripOutputFormatTokens,
  tokenizeShellArgs,
} from "../../base-action/src/utils/shell-args";

export const SINGLE_PASS_REVIEW_TOOLS = [
  "Read",
  "Grep",
  "Glob",
  "LS",
  "Execute",
  "Edit",
  "Create",
  "ApplyPatch",
  "Task",
  "FetchUrl",
  "Skill",
] as const;

const ALLOWED_FLAG_PATTERN =
  /--(?:(?:allowedTools|allowed-tools|enabled-tools|enabledTools))\s+(?:"([^"]+)"|'([^']+)'|([^\s]+))/;

const TOOL_SELECTION_FLAGS = new Set([
  "--enabled-tools",
  "--disabled-tools",
  "--only-tools",
  "--add-tools",
  "--remove-tools",
  "--additional-tools",
  "--restrict-tools",
  "--allowed-tools",
  "--allowedTools",
  "--enabledTools",
  "--disallowed-tools",
  "--disallowedTools",
]);

export function parseAllowedTools(args: string): string[] {
  if (!args) {
    return [];
  }

  const match = args.match(ALLOWED_FLAG_PATTERN);
  if (!match) {
    return [];
  }

  // Determine which capturing group matched (double quotes, single quotes, or bare)
  const value = match[1] || match[2] || match[3];
  if (!value || value.startsWith("--")) {
    return [];
  }

  return value
    .split(",")
    .map((tool) => tool.trim())
    .filter(Boolean);
}

export function normalizeDroidArgs(args: string): string {
  if (!args) {
    return "";
  }

  return (
    args
      .replace(/--allowedTools/g, "--enabled-tools")
      .replace(/--allowed-tools/g, "--enabled-tools")
      .replace(/--enabledTools/g, "--enabled-tools")
      .replace(/--disallowedTools/g, "--disabled-tools")
      .replace(/--disabled-tools/g, "--disabled-tools")
      .replace(/--disallowed-tools/g, "--disabled-tools")
      // Strip unsupported MCP inline config flags to avoid CLI errors
      .replace(/--mcp-config=(?:"[^"]*"|'[^']*'|[^\s]+)/g, "")
      .replace(/--mcp-config\s+(?:"[^"]*"|'[^']*'|[^\s]+)/g, "")
      .trim()
  );
}

/**
 * Removes all user-provided tool selection flags from an argument string,
 * covering both `--flag value` and `--flag=value` forms.
 *
 * File-only review passes (single-pass and validator) own their exact tool
 * allowlist. Leaving any tool selector flag in custom args could re-enable
 * mutation tools or drop required review tools such as `Task` or `Skill`.
 */
export function stripToolSelectionArgs(args: string): string {
  const tokens = tokenizeShellArgs(args);
  if (tokens.length === 0) {
    return "";
  }

  const kept: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (TOOL_SELECTION_FLAGS.has(token)) {
      if (i + 1 < tokens.length && !tokens[i + 1]!.startsWith("-")) {
        i += 1;
      }
      continue;
    }

    const eqIndex = token.indexOf("=");
    if (eqIndex > 0 && TOOL_SELECTION_FLAGS.has(token.slice(0, eqIndex))) {
      continue;
    }

    kept.push(token);
  }

  return formatShellArgs(kept);
}

/**
 * Removes user-provided output format flags (`-o`, `--output-format`, in
 * space, `=`, and attached short-flag forms) so callers cannot disable
 * `--output-format stream-json` in flows that inspect stream-json result
 * events for `is_error`.
 */
export function stripOutputFormatArgs(args: string): string {
  const tokens = tokenizeShellArgs(args);
  if (tokens.length === 0) {
    return "";
  }
  return formatShellArgs(stripOutputFormatTokens(tokens));
}

/**
 * Sanitizes user-supplied `DROID_ARGS` for a single-pass file-only review:
 * normalizes aliases/MCP flags, strips every tool selector flag, and strips
 * output-format overrides so stream-json error detection stays intact.
 */
export function sanitizeSinglePassDroidArgs(args: string): string {
  return stripOutputFormatArgs(
    stripToolSelectionArgs(normalizeDroidArgs(args)),
  );
}
