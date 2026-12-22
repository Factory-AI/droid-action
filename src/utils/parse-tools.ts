/**
 * Utility functions for parsing and sanitizing Droid CLI tool/output arguments
 * These functions are used by tag mode commands and review flows.
 */

import * as core from "@actions/core";
import { parse as parseShellArgs } from "shell-quote";

const ALLOWED_FLAG_PATTERN =
  /--(?:(?:allowedTools|allowed-tools|enabled-tools|enabledTools))\s+(?:"([^"]+)"|'([^']+)'|([^\s]+))/;

const TOOL_SELECTION_FLAGS = new Set([
  "--enabled-tools",
  "--disabled-tools",
  "--only-tools",
  "--add-tools",
  "--remove-tools",
  "--allowed-tools",
  "--allowedTools",
  "--enabledTools",
  "--disallowed-tools",
  "--disallowedTools",
  "--additional-tools",
  "--restrict-tools",
]);

const SAFE_UNQUOTED_TOKEN = /^[A-Za-z0-9_./:=,@+-]+$/;

// Single-quoting keeps wildcards (*, ?), $, backticks, and whitespace literal
// across subsequent shell-quote.parse calls; shell-quote.quote emits unquoted
// backslash escapes (e.g. \*) that shell-quote.parse re-parses as glob objects.
function quoteLiteralArg(token: string): string {
  return `'${token.replace(/'/g, "'\\''")}'`;
}

function formatArgTokens(tokens: readonly string[]): string {
  return tokens
    .map((token) =>
      SAFE_UNQUOTED_TOKEN.test(token) ? token : quoteLiteralArg(token),
    )
    .join(" ");
}

function tokenizeArgs(args: string): string[] {
  if (!args.trim()) {
    return [];
  }
  const tokens: string[] = [];
  for (const entry of parseShellArgs(args)) {
    if (typeof entry === "string") {
      tokens.push(entry);
    } else if (
      entry &&
      typeof entry === "object" &&
      "op" in entry &&
      entry.op === "glob" &&
      typeof entry.pattern === "string"
    ) {
      tokens.push(entry.pattern);
    }
  }
  return tokens;
}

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
export function stripToolSelectionArgs(
  args: string,
  dropped?: Set<string>,
): string {
  const tokens = tokenizeArgs(args);
  if (tokens.length === 0) {
    return "";
  }

  const kept: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (TOOL_SELECTION_FLAGS.has(token)) {
      dropped?.add(token);
      if (i + 1 < tokens.length && !tokens[i + 1]!.startsWith("-")) {
        i += 1;
      }
      continue;
    }

    const eqIndex = token.indexOf("=");
    if (eqIndex > 0 && TOOL_SELECTION_FLAGS.has(token.slice(0, eqIndex))) {
      dropped?.add(token.slice(0, eqIndex));
      continue;
    }

    kept.push(token);
  }

  return formatArgTokens(kept);
}

/**
 * Removes user-provided output format flags (`-o`, `--output-format`, in
 * space, `=`, and attached short-flag forms) so callers cannot disable
 * `--output-format stream-json` in flows that inspect stream-json result
 * events for `is_error`.
 */
export function stripOutputFormatArgs(
  args: string,
  dropped?: Set<string>,
): string {
  const tokens = tokenizeArgs(args);
  if (tokens.length === 0) {
    return "";
  }

  const kept: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === "-o" || token === "--output-format") {
      dropped?.add(token);
      if (i + 1 < tokens.length && !tokens[i + 1]!.startsWith("-")) {
        i += 1;
      }
      continue;
    }
    if (token.startsWith("--output-format=")) {
      dropped?.add("--output-format");
      continue;
    }
    if (token.startsWith("-o") && token.length > 2 && !token.startsWith("--")) {
      dropped?.add("-o");
      continue;
    }
    kept.push(token);
  }

  return formatArgTokens(kept);
}

/**
 * Sanitizes user-supplied `DROID_ARGS` for a single-pass file-only review:
 * normalizes aliases/MCP flags, strips every tool selector flag, and strips
 * output-format overrides so stream-json error detection stays intact.
 * Warns once, naming the dropped flags but not their values.
 */
export function sanitizeSinglePassDroidArgs(args: string): string {
  const dropped = new Set<string>();
  const sanitized = stripOutputFormatArgs(
    stripToolSelectionArgs(normalizeDroidArgs(args), dropped),
    dropped,
  );
  if (dropped.size > 0) {
    core.warning(
      `Single-pass review ignored ${[...dropped].join(", ")} from droid_args: single-pass reviews use a fixed tool list and stream-json output.`,
    );
  }
  return sanitized;
}
