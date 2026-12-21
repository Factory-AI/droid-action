import { parse as parseShellArgs } from "shell-quote";

const SAFE_UNQUOTED_TOKEN = /^[A-Za-z0-9_./:=,@+-]+$/;

/**
 * Single-quotes an argument so wildcards (`*`, `?`), `$`, backticks, and
 * whitespace stay literal across subsequent `shell-quote.parse` calls.
 * `shell-quote.quote` emits unquoted backslash escapes (e.g. `\*`) that
 * `shell-quote.parse` re-parses as glob objects.
 */
export function quoteLiteralArg(token: string): string {
  return `'${token.replace(/'/g, "'\\''")}'`;
}

export function formatShellArgs(tokens: readonly string[]): string {
  return tokens
    .map((token) =>
      SAFE_UNQUOTED_TOKEN.test(token) ? token : quoteLiteralArg(token),
    )
    .join(" ");
}

/**
 * Tokenizes a shell-style argument string while preserving unquoted wildcard
 * tokens (`*`, `?`, `[...]`) as literal pattern strings instead of dropping
 * `shell-quote`'s `{ op: "glob", pattern }` entries.
 */
export function tokenizeShellArgs(args: string): string[] {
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

/**
 * Strips output-format flags (`-o`, `--output-format` in space, `=`, and
 * attached short-flag forms) from tokenized CLI arguments.
 */
export function stripOutputFormatTokens(tokens: readonly string[]): string[] {
  const kept: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === "-o" || token === "--output-format") {
      if (i + 1 < tokens.length && !tokens[i + 1]!.startsWith("-")) {
        i += 1;
      }
      continue;
    }
    if (
      token.startsWith("--output-format=") ||
      (token.startsWith("-o") && token.length > 2 && !token.startsWith("--"))
    ) {
      continue;
    }
    kept.push(token);
  }
  return kept;
}
