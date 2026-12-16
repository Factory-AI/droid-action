import { spawn } from "node:child_process";
import { existsSync, readlinkSync, realpathSync } from "node:fs";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, posix } from "node:path";
import { pickEnv } from "../../utils/env";
import { git } from "./evidence/git";
import { REMOVE_WORKSPACE_OPTIONS } from "./evidence/workspace";
import { describeFailure } from "./plan";
import type {
  AutoapproveCheckRun,
  AutoapproveEvidenceWorkspace,
} from "./types";
import type { AutoapproveVerdict } from "./verdict";

const CHECK_TIMEOUT_MS = 300_000;
const ALL_CHECKS_TIMEOUT_MS = 600_000;
const KILL_GRACE_MS = 5_000;

type RerunCitedChecksOptions = {
  repoDir: string;
  headSha: string;
  /** The judge's workspace, still on disk: its saved check scripts are copied. */
  evidence: AutoapproveEvidenceWorkspace;
  checks: NonNullable<AutoapproveVerdict["checks"]>;
  env?: NodeJS.ProcessEnv;
  checkTimeoutMs?: number;
};

// A variable expanded into a path, such as `$HOME/x` or `${TMPDIR}/x`: the
// directory it names is only known when the command runs.
const EXPANDED_PATH = /\$(?:\{[^}]*\}|[A-Za-z_][A-Za-z0-9_]*)\//u;

const REDIR_OPS = new Set([
  "<",
  ">",
  ">>",
  "<>",
  ">|",
  "&>",
  "&>>",
  "<&",
  ">&",
]);
const SHELL_OPS = [
  ...REDIR_OPS,
  "<<<",
  "<<",
  "&&",
  "||",
  "|&",
  ";",
  "|",
  "&",
  "(",
  ")",
].sort((a, b) => b.length - a.length);

type ShellWordToken = {
  kind: "word";
  value: string;
  quotedOrEscaped: boolean;
  hasUnquotedGlob: boolean;
  unquotedAssignmentPrefix: boolean;
  hasExpansion: boolean;
  hasUnquotedExpansion: boolean;
};

type ShellToken = { kind: "op"; op: string } | ShellWordToken;

const SCALAR_TEST_UNARY_OPS = new Set(["-z", "-n"]);
const SCALAR_TEST_BINARY_OPS = new Set([
  "=",
  "==",
  "!=",
  "<",
  ">",
  "-eq",
  "-ne",
  "-lt",
  "-le",
  "-gt",
  "-ge",
]);
const DATA_ONLY_STDIN_COMMANDS = new Set([
  "cat",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "tr",
  "cut",
  "wc",
  "sort",
  "uniq",
  "head",
  "tail",
  "jq",
  "base64",
  "sha256sum",
  "shasum",
  "md5sum",
  "cksum",
  "rev",
  "nl",
]);

function isRedirOrHeredocToken(token: ShellToken | undefined): boolean {
  return (
    token?.kind === "op" &&
    (REDIR_OPS.has(token.op) || token.op === "<<" || token.op === "<<<")
  );
}

function hasGlobMeta(value: string): boolean {
  return /[*?]/u.test(value) || /\[[^\]]+\]/u.test(value);
}

function isUnquotedNegation(token: ShellWordToken): boolean {
  return !token.quotedOrEscaped && !token.hasExpansion && token.value === "!";
}

function effectiveCommandStart(tokens: readonly ShellWordToken[]): number {
  let idx = 0;
  while (tokens[idx] && isUnquotedNegation(tokens[idx]!)) {
    idx += 1;
  }
  if (
    tokens[idx] &&
    !tokens[idx]!.hasExpansion &&
    tokens[idx]!.value === "builtin"
  ) {
    idx += 1;
  }
  return idx;
}

function isDataOnlyStdinCommand(tokens: readonly ShellWordToken[]): boolean {
  const head = tokens[effectiveCommandStart(tokens)];
  return (
    head !== undefined &&
    !head.hasExpansion &&
    DATA_ONLY_STDIN_COMMANDS.has(head.value)
  );
}

function isSafeScalarOperand(token: ShellWordToken): boolean {
  return !token.hasExpansion || !token.hasUnquotedExpansion;
}

function isScalarOutputCommand(
  tokens: readonly ShellWordToken[],
  headIdx: number,
): boolean {
  const head = tokens[headIdx];
  if (!head || head.hasExpansion) return false;
  if (head.value === "echo") {
    return tokens.slice(headIdx + 1).every(isSafeScalarOperand);
  }
  if (head.value === "printf") {
    let argIdx = headIdx + 1;
    const afterDoubleDash =
      tokens[argIdx] !== undefined &&
      !tokens[argIdx]!.hasExpansion &&
      tokens[argIdx]!.value === "--";
    if (afterDoubleDash) argIdx += 1;
    const format = tokens[argIdx];
    if (!format || format.hasExpansion) return false;
    // Reject printf options such as `-v VAR` before `--`.
    if (!afterDoubleDash && format.value.startsWith("-")) return false;
    return tokens.slice(argIdx + 1).every(isSafeScalarOperand);
  }
  return false;
}

function hasOnlyAllowedExpansions(tokens: readonly ShellWordToken[]): boolean {
  const idx = effectiveCommandStart(tokens);
  if (isScalarOutputCommand(tokens, idx)) return true;
  const head = tokens[idx];
  if (
    !head ||
    head.hasExpansion ||
    (head.value !== "test" && head.value !== "[")
  ) {
    return false;
  }
  let end = tokens.length;
  if (head.value === "[") {
    const close = tokens[end - 1];
    if (!close || close.hasExpansion || close.value !== "]") return false;
    end -= 1;
  }
  const args = tokens.slice(idx + 1, end);
  if (args.length === 0) return false;

  const isLogicalCombinator = (token: ShellWordToken | undefined) =>
    token !== undefined &&
    !token.hasExpansion &&
    (token.value === "-a" || token.value === "-o");

  let pos = 0;
  while (pos < args.length) {
    const isBinaryAt = (start: number) =>
      start + 2 < args.length &&
      !args[start + 1]!.hasExpansion &&
      SCALAR_TEST_BINARY_OPS.has(args[start + 1]!.value);

    while (
      pos < args.length &&
      !args[pos]!.hasExpansion &&
      args[pos]!.value === "!" &&
      !isBinaryAt(pos)
    ) {
      pos += 1;
    }
    if (pos >= args.length) return false;

    if (isBinaryAt(pos)) {
      if (
        !isSafeScalarOperand(args[pos]!) ||
        !isSafeScalarOperand(args[pos + 2]!)
      ) {
        return false;
      }
      pos += 3;
    } else if (
      pos + 1 < args.length &&
      !args[pos]!.hasExpansion &&
      SCALAR_TEST_UNARY_OPS.has(args[pos]!.value)
    ) {
      if (!isSafeScalarOperand(args[pos + 1]!)) return false;
      pos += 2;
    } else if (
      pos + 1 < args.length &&
      !args[pos]!.hasExpansion &&
      /^-[A-Za-z]$/u.test(args[pos]!.value)
    ) {
      // Non-scalar unary primaries (e.g. -d, -f, -a) expect literal paths/fds.
      if (args[pos + 1]!.hasExpansion) return false;
      pos += 2;
    } else if (pos + 1 === args.length || isLogicalCombinator(args[pos + 1])) {
      if (!isSafeScalarOperand(args[pos]!)) return false;
      pos += 1;
    } else {
      return false;
    }

    if (pos < args.length) {
      if (!isLogicalCombinator(args[pos]) || pos + 1 >= args.length) {
        return false;
      }
      pos += 1;
    }
  }
  return true;
}

function consumeShellExpansion(
  line: string,
  index: number,
):
  | { end: number; kind: "literal" | "numeric_special" | "expansion" }
  | undefined {
  if (line[index] === "`") return undefined;
  const next = line[index + 1];
  if (next === "(") return undefined;
  if (next === "{") {
    const match = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}/u.exec(line.slice(index));
    if (!match) return undefined;
    return {
      end: index + match[0].length,
      kind: "expansion",
    };
  }
  if (next !== undefined && /^[?$#!]$/u.test(next)) {
    return {
      end: index + 2,
      kind: "numeric_special",
    };
  }
  if (next !== undefined && /^[*@0-9-]$/u.test(next)) {
    return {
      end: index + 2,
      kind: "expansion",
    };
  }
  if (next !== undefined && /^[A-Za-z_]$/u.test(next)) {
    let end = index + 2;
    while (end < line.length && /[A-Za-z0-9_]/u.test(line[end]!)) {
      end += 1;
    }
    return {
      end,
      kind: "expansion",
    };
  }
  return { end: index + 1, kind: "literal" };
}

function decodeAnsiCQuote(
  line: string,
  startAfterOpen: number,
): { end: number; text: string } | undefined {
  let out = "";
  let i = startAfterOpen;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === "'") {
      return { end: i + 1, text: out };
    }
    if (ch !== "\\") {
      out += ch;
      i += 1;
      continue;
    }
    if (i + 1 >= line.length) return undefined;
    const esc = line[i + 1]!;
    i += 2;
    switch (esc) {
      case "a":
        out += "\x07";
        break;
      case "b":
        out += "\b";
        break;
      case "e":
      case "E":
        out += "\x1b";
        break;
      case "f":
        out += "\f";
        break;
      case "n":
        out += "\n";
        break;
      case "r":
        out += "\r";
        break;
      case "t":
        out += "\t";
        break;
      case "v":
        out += "\v";
        break;
      case "\\":
      case "'":
      case '"':
      case "?":
        out += esc;
        break;
      case "x": {
        const hex = /^[0-9A-Fa-f]{1,2}/u.exec(line.slice(i));
        if (hex) {
          out += String.fromCharCode(Number.parseInt(hex[0], 16));
          i += hex[0].length;
        } else {
          out += "\\x";
        }
        break;
      }
      case "u":
      case "U": {
        const limit = esc === "u" ? 4 : 8;
        const hex = new RegExp(`^[0-9A-Fa-f]{1,${limit}}`, "u").exec(
          line.slice(i),
        );
        if (hex) {
          const codePoint = Number.parseInt(hex[0], 16);
          if (codePoint > 0x10ffff) return undefined;
          out += String.fromCodePoint(codePoint);
          i += hex[0].length;
        } else {
          out += `\\${esc}`;
        }
        break;
      }
      case "c": {
        if (i >= line.length) return undefined;
        out += String.fromCharCode(line[i]!.toUpperCase().charCodeAt(0) ^ 0x40);
        i += 1;
        break;
      }
      default: {
        if (esc >= "0" && esc <= "7") {
          const rest = /^[0-7]{0,2}/u.exec(line.slice(i));
          const oct = esc + (rest ? rest[0] : "");
          out += String.fromCharCode(Number.parseInt(oct, 8) & 0xff);
          i += rest ? rest[0].length : 0;
        } else {
          out += `\\${esc}`;
        }
        break;
      }
    }
  }
  return undefined;
}

function splitUnquotedLines(command: string): string[] {
  const lines: string[] = [];
  let start = 0;
  let quote: "'" | '"' | "$'" | undefined;
  let escaped = false;
  let inComment = false;
  let atWordStart = true;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (inComment) {
      if (ch === "\n") {
        lines.push(command.slice(start, i));
        start = i + 1;
        inComment = false;
        atWordStart = true;
      }
      continue;
    }
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      continue;
    }
    if (ch === "\\") {
      if (!quote && command[i + 1] === "\n") {
        i += 1;
        continue;
      }
      escaped = true;
      if (!quote) atWordStart = false;
      continue;
    }
    if (quote === "$'") {
      if (ch === "'") quote = undefined;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = undefined;
      continue;
    }
    if (ch === "#" && atWordStart) {
      inComment = true;
      continue;
    }
    if (ch === "$" && command[i + 1] === "'") {
      quote = "$'";
      atWordStart = false;
      i += 1;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      atWordStart = false;
    } else if (ch === "\n") {
      lines.push(command.slice(start, i));
      start = i + 1;
      atWordStart = true;
    } else {
      atWordStart = /[ \t;|&()<>]/u.test(ch);
    }
  }
  lines.push(command.slice(start));
  return lines;
}

function tokenizeShellLine(line: string): ShellToken[] | undefined {
  const tokens: ShellToken[] = [];
  let i = 0;

  while (i < line.length) {
    while (i < line.length) {
      if (/[ \t\n]/u.test(line[i]!)) {
        i += 1;
        continue;
      }
      if (line[i] === "\\" && line[i + 1] === "\n") {
        i += 2;
        continue;
      }
      break;
    }
    if (i >= line.length || line[i] === "#") break;

    let matchedOp: string | undefined;
    for (const op of SHELL_OPS) {
      if (line.startsWith(op, i)) {
        matchedOp = op;
        break;
      }
    }
    if (matchedOp) {
      tokens.push({ kind: "op", op: matchedOp });
      i += matchedOp.length;
      continue;
    }

    let value = "";
    let hasUnquotedGlob = false;
    let unquotedBracketAt = -1;
    let sawQuotedOrEscaped = false;
    let sawEquals = false;
    let unquotedAssignmentPrefix = false;
    let hasExpansion = false;
    let hasUnquotedExpansion = false;

    while (i < line.length) {
      const ch = line[i]!;
      if (/[ \t\n;|&()<>]/u.test(ch)) break;

      if (ch === "$" && line[i + 1] === "'") {
        sawQuotedOrEscaped = true;
        const decoded = decodeAnsiCQuote(line, i + 2);
        if (!decoded) return undefined;
        value += decoded.text;
        i = decoded.end;
        continue;
      }

      if (ch === "'") {
        sawQuotedOrEscaped = true;
        i += 1;
        const close = line.indexOf("'", i);
        if (close === -1) return undefined;
        value += line.slice(i, close);
        i = close + 1;
        continue;
      }

      if (ch === '"') {
        sawQuotedOrEscaped = true;
        i += 1;
        let closed = false;
        while (i < line.length) {
          const dch = line[i]!;
          if (dch === '"') {
            i += 1;
            closed = true;
            break;
          }
          if (dch === "\\") {
            if (i + 1 >= line.length) return undefined;
            const next = line[i + 1]!;
            if (next === "\n") {
              i += 2;
              continue;
            }
            if (next === '"' || next === "\\" || next === "$" || next === "`") {
              value += next;
              i += 2;
              continue;
            }
            value += dch;
            i += 1;
            continue;
          }
          if (dch === "$" || dch === "`") {
            const expanded = consumeShellExpansion(line, i);
            if (!expanded) return undefined;
            value += line.slice(i, expanded.end);
            if (expanded.kind !== "literal") hasExpansion = true;
            i = expanded.end;
            continue;
          }
          value += dch;
          i += 1;
        }
        if (!closed) return undefined;
        continue;
      }

      if (ch === "\\") {
        if (i + 1 >= line.length) return undefined;
        if (line[i + 1] === "\n") {
          i += 2;
          continue;
        }
        sawQuotedOrEscaped = true;
        value += line[i + 1]!;
        i += 2;
        continue;
      }

      if (ch === "$" || ch === "`") {
        const expanded = consumeShellExpansion(line, i);
        if (!expanded) return undefined;
        value += line.slice(i, expanded.end);
        if (expanded.kind !== "literal") {
          hasExpansion = true;
          if (expanded.kind === "expansion") hasUnquotedExpansion = true;
        }
        i = expanded.end;
        continue;
      }

      if (ch === "=" && !sawEquals) {
        sawEquals = true;
        unquotedAssignmentPrefix =
          !sawQuotedOrEscaped &&
          !hasExpansion &&
          /^[A-Za-z_][A-Za-z0-9_]*\+?$/u.test(value);
        value += "=";
        i += 1;
        continue;
      }

      if (hasGlobMeta(ch)) {
        hasUnquotedGlob = true;
      } else if (ch === "[" && unquotedBracketAt === -1) {
        unquotedBracketAt = value.length;
      } else if (
        ch === "]" &&
        unquotedBracketAt !== -1 &&
        value.length > unquotedBracketAt + 1 &&
        !/^\[[!^]$/u.test(value.slice(unquotedBracketAt))
      ) {
        hasUnquotedGlob = true;
        unquotedBracketAt = -1;
      }
      value += ch;
      i += 1;
    }

    if (
      !sawQuotedOrEscaped &&
      /^\d+$/u.test(value) &&
      !isRedirOrHeredocToken(tokens.at(-1)) &&
      (line[i] === "<" || line[i] === ">")
    ) {
      continue;
    }

    tokens.push({
      kind: "word",
      value,
      quotedOrEscaped: sawQuotedOrEscaped,
      hasUnquotedGlob,
      unquotedAssignmentPrefix,
      hasExpansion,
      hasUnquotedExpansion,
    });
  }

  return tokens;
}

function resolvePhysicalPath(base: string, raw: string): string {
  let current = raw.startsWith("/") ? "/" : base;
  for (const segment of raw.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      current = posix.dirname(current);
      continue;
    }
    current = posix.join(current, segment);
    try {
      current = realpathSync(current);
    } catch {
      try {
        const target = readlinkSync(current);
        current = target.startsWith("/")
          ? posix.normalize(target)
          : posix.resolve(posix.dirname(current), target);
      } catch {
        // Missing path segment; keep lexical resolution from the last real ancestor.
      }
    }
  }
  return current;
}

/**
 * Why a cited command is not run: it names a file outside the clean
 * workspace that the judge could have left behind, such as a scratch script
 * in the temp directory or the home directory. A script the judge wrote
 * counts only when it was saved under `evidence/checks/`, which is copied.
 * The scan reads the command as written, so it catches a path the judge
 * cited, not one a command goes out of its way to build.
 */
export function rejectCheckCommand(
  command: string,
  homeDir: string = homedir(),
  tempDir: string = tmpdir(),
  workspaceDir?: string,
): string | undefined {
  const roots = [...new Set([tempDir, "/tmp", "/var/tmp", "/dev/shm", homeDir])]
    .filter((root) => root.length > 1)
    .map((root) => posix.normalize(root).replace(/\/+$/u, ""));
  const workspace =
    workspaceDir === undefined
      ? undefined
      : posix.normalize(workspaceDir).replace(/\/+$/u, "");
  let physicalWorkspace: string | undefined;
  if (workspace !== undefined) {
    try {
      physicalWorkspace = realpathSync(workspace).replace(/\/+$/u, "");
    } catch {
      // Lexical-only checks still work when workspaceDir does not exist on disk.
    }
  }
  const isUnder = (path: string, root: string) =>
    path === root || path.startsWith(`${root}/`);
  if (EXPANDED_PATH.test(command)) return "expanded_path";

  const baseWorkspace = physicalWorkspace ?? workspace;
  const resolveRelative = (base: string, raw: string) =>
    physicalWorkspace
      ? resolvePhysicalPath(base, raw)
      : workspace
        ? posix.resolve(base, raw)
        : posix.normalize(posix.join(base, raw));
  const escapesWorkspace = (resolved: string) =>
    baseWorkspace
      ? !isUnder(resolved, baseWorkspace)
      : resolved === ".." || resolved.startsWith("../");

  const checkWord = (
    word: string,
    cwd: string,
    commandPosition = false,
  ): string | undefined => {
    if (commandPosition && !word.includes("/") && !word.startsWith("~")) {
      return undefined;
    }
    for (const raw of word.split(/[\s"'`=()<>]+/u)) {
      if (!raw) continue;
      if (raw.startsWith("~")) return "home_path";
      if (raw.startsWith("/")) {
        // `/tmp/ws/../x` is `/tmp/x`.
        const token = posix.normalize(raw);
        if (workspace && isUnder(token, workspace)) {
          if (physicalWorkspace) {
            const physical = resolvePhysicalPath("/", raw);
            if (!isUnder(physical, physicalWorkspace)) return "outside_path";
          }
          continue;
        }
        if (physicalWorkspace && isUnder(token, physicalWorkspace)) {
          const physical = resolvePhysicalPath("/", raw);
          if (!isUnder(physical, physicalWorkspace)) return "outside_path";
          continue;
        }
        if (roots.some((root) => isUnder(token, root))) {
          return "outside_path";
        }
        continue;
      }
      const normalized = posix.normalize(raw);
      if (normalized === ".." || normalized.startsWith("../")) {
        const resolved = resolveRelative(cwd, raw);
        if (escapesWorkspace(resolved)) return "outside_path";
      } else if (physicalWorkspace) {
        const resolved = resolvePhysicalPath(cwd, raw);
        if (!isUnder(resolved, physicalWorkspace)) return "outside_path";
      }
    }
    return undefined;
  };

  // Track glob-widening options monotonically across the command so child
  // scopes, short-circuited branches, or clearing GLOBIGNORE cannot narrow
  // containment scanning after dotfiles or extended globbing may be enabled.
  let globDotEnabled = false;
  let globUnsupported = false;
  const applyGlobIgnoreAssignments = (words: string[]) => {
    for (const word of words) {
      const match = /^GLOBIGNORE\+?=(.*)$/u.exec(word);
      if (match && match[1]!.length > 0) {
        globDotEnabled = true;
      }
    }
  };
  const updateGlobOptions = (
    cmdTokens: readonly ShellWordToken[],
    assignments: string[],
  ) => {
    const start = effectiveCommandStart(cmdTokens);
    const effective = cmdTokens.slice(start);
    if (effective.length === 0) {
      applyGlobIgnoreAssignments(assignments);
      return;
    }
    const cmd = effective[0]!.value;
    const args = effective.slice(1).map((token) => token.value);
    if (cmd === "source" || cmd === "." || cmd === "eval") {
      globUnsupported = true;
      return;
    }
    if (
      cmd === "export" ||
      cmd === "declare" ||
      cmd === "typeset" ||
      cmd === "local"
    ) {
      applyGlobIgnoreAssignments(args);
      return;
    }
    if (cmd === "shopt") {
      if (cmdTokens.some((token) => token.hasUnquotedGlob)) {
        globUnsupported = true;
        return;
      }
      let mode: "set" | "unset" | undefined;
      let shellSetOption = false;
      let idx = 0;
      while (idx < args.length) {
        const arg = args[idx]!;
        if (arg === "--") {
          idx += 1;
          break;
        }
        if (!arg.startsWith("-") || arg === "-") break;
        if (arg.includes("o")) shellSetOption = true;
        if (arg.includes("s")) mode = "set";
        if (arg.includes("u")) mode = "unset";
        idx += 1;
      }
      if (shellSetOption || mode !== "set") return;
      for (const opt of args.slice(idx)) {
        if (opt === "dotglob") globDotEnabled = true;
        else if (
          opt === "nocaseglob" ||
          opt === "extglob" ||
          opt === "nullglob"
        ) {
          globUnsupported = true;
        }
      }
    }
  };

  const checkGlobPattern = (
    pattern: string,
    cwd: string,
  ): string | undefined => {
    const lexicalRejected = checkWord(pattern, cwd);
    if (lexicalRejected) return lexicalRejected;
    if (!physicalWorkspace) return undefined;

    const isAbsolute = pattern.startsWith("/");
    const segments = pattern.split("/").filter((s) => s.length > 0);
    let firstGlob = segments.findIndex(hasGlobMeta);
    if (firstGlob === -1) return undefined;
    const prefix = segments.slice(0, firstGlob).join("/");
    const globSegments = segments.slice(firstGlob);
    if (globSegments.includes("..")) return "outside_path";
    const scanDir = isAbsolute
      ? resolvePhysicalPath("/", `/${prefix}`)
      : prefix
        ? resolvePhysicalPath(cwd, prefix)
        : cwd;
    if (!isUnder(scanDir, physicalWorkspace)) {
      return isAbsolute && !roots.some((root) => isUnder(scanDir, root))
        ? undefined
        : "outside_path";
    }
    if (!existsSync(scanDir)) return undefined;

    if (globUnsupported) {
      return "unsupported_syntax";
    }
    const matchDotfiles = globDotEnabled;

    // Validate each glob prefix level so directory symlinks matched by an
    // intermediate wildcard (e.g. `evidence/head/*/probe.sh`) are caught
    // without following symlinks into cycles.
    try {
      for (let i = 0; i < globSegments.length; i += 1) {
        const levelPattern = globSegments.slice(0, i + 1).join("/");
        const glob = new Bun.Glob(levelPattern);
        for (const match of glob.scanSync({
          cwd: scanDir,
          dot: matchDotfiles,
          onlyFiles: false,
          followSymlinks: false,
        })) {
          if (
            !isUnder(resolvePhysicalPath(scanDir, match), physicalWorkspace)
          ) {
            return "outside_path";
          }
        }
      }
    } catch {
      return "outside_path";
    }
    return undefined;
  };

  const parseCdTarget = (
    words: string[],
  ): { physical: boolean; target: string | undefined } | undefined => {
    if (words[0] !== "cd") return undefined;
    let physical = false;
    let idx = 1;
    while (idx < words.length) {
      const arg = words[idx]!;
      if (arg === "--") {
        idx += 1;
        break;
      }
      if (arg === "-P") {
        physical = true;
        idx += 1;
        continue;
      }
      if (arg === "-L") {
        physical = false;
        idx += 1;
        continue;
      }
      break;
    }
    if (idx === words.length) return { physical, target: undefined };
    if (idx === words.length - 1) return { physical, target: words[idx] };
    return undefined;
  };

  for (const line of splitUnquotedLines(command)) {
    const tokens = tokenizeShellLine(line);
    if (!tokens) return "unsupported_syntax";
    let logicalCwd = baseWorkspace ?? ".";
    let physicalCwd = baseWorkspace ?? ".";
    let segment: ShellToken[] = [];

    const resetCwd = () => {
      logicalCwd = baseWorkspace ?? ".";
      physicalCwd = baseWorkspace ?? ".";
    };

    const flushSegment = (followedByAnd: boolean): string | undefined => {
      const words = segment.every(
        (token): token is Extract<ShellToken, { kind: "word" }> =>
          token.kind === "word" &&
          !token.hasUnquotedGlob &&
          !token.hasExpansion,
      )
        ? segment.map((token) => token.value)
        : undefined;
      const cdSpec = words ? parseCdTarget(words) : undefined;
      if (cdSpec) {
        const rawTarget = cdSpec.target;
        if (!rawTarget) return "home_path";
        if (rawTarget.startsWith("~")) return "home_path";
        if (rawTarget === "-") {
          resetCwd();
        } else if (cdSpec.physical) {
          const nextPhysical = rawTarget.startsWith("/")
            ? physicalWorkspace
              ? resolvePhysicalPath("/", rawTarget)
              : posix.normalize(rawTarget)
            : resolveRelative(physicalCwd, rawTarget);
          if (escapesWorkspace(nextPhysical)) return "outside_path";
          if (followedByAnd) {
            logicalCwd = nextPhysical;
            physicalCwd = nextPhysical;
          } else {
            resetCwd();
          }
        } else {
          // Bash's default logical `cd` normalizes `..` against logical `$PWD`
          // before resolving symlinks on the target directory.
          const nextLogical = rawTarget.startsWith("/")
            ? posix.normalize(rawTarget)
            : baseWorkspace
              ? posix.resolve(logicalCwd, rawTarget)
              : posix.normalize(posix.join(logicalCwd, rawTarget));
          if (escapesWorkspace(nextLogical)) return "outside_path";
          const nextPhysical = physicalWorkspace
            ? resolvePhysicalPath("/", nextLogical)
            : nextLogical;
          if (escapesWorkspace(nextPhysical)) return "outside_path";
          if (followedByAnd) {
            logicalCwd = nextLogical;
            physicalCwd = nextPhysical;
          } else {
            resetCwd();
          }
        }
        segment = [];
        return undefined;
      }

      let redirOp: string | undefined;
      let cmdTokens: ShellWordToken[] = [];
      let cmdAssignments: string[] = [];
      let cmdHereStrings: ShellWordToken[] = [];
      let pipelineHasExpandedStdin = false;
      const flushSimpleCmd = (pipesToNext: boolean): string | undefined => {
        const hasStage =
          cmdTokens.length > 0 ||
          cmdAssignments.length > 0 ||
          cmdHereStrings.length > 0;
        if (hasStage) {
          if (pipelineHasExpandedStdin && !isDataOnlyStdinCommand(cmdTokens)) {
            return "expanded_path";
          }
          if (cmdHereStrings.length > 0 && !isDataOnlyStdinCommand(cmdTokens)) {
            for (const body of cmdHereStrings) {
              const rejected = checkWord(body.value, physicalCwd, false);
              if (rejected) return rejected;
              if (body.hasExpansion) return "expanded_path";
            }
            return "unsupported_syntax";
          }
          const stageHasExpansion = cmdTokens.some(
            (token) => token.hasExpansion,
          );
          if (stageHasExpansion && !hasOnlyAllowedExpansions(cmdTokens)) {
            return "expanded_path";
          }
          updateGlobOptions(cmdTokens, cmdAssignments);
          pipelineHasExpandedStdin =
            pipesToNext &&
            (pipelineHasExpandedStdin ||
              stageHasExpansion ||
              cmdHereStrings.length > 0);
          cmdTokens = [];
          cmdAssignments = [];
          cmdHereStrings = [];
        } else if (!pipesToNext) {
          pipelineHasExpandedStdin = false;
        }
        return undefined;
      };
      for (const token of segment) {
        if (token.kind === "op") {
          if (REDIR_OPS.has(token.op) || token.op === "<<<") {
            redirOp = token.op;
          } else if (token.op === "|" || token.op === "|&") {
            const rejected = flushSimpleCmd(true);
            if (rejected) return rejected;
            redirOp = undefined;
          } else if (token.op === "(" || token.op === ")" || token.op === "&") {
            if (token.op === "(" && pipelineHasExpandedStdin) {
              return "expanded_path";
            }
            const rejected = flushSimpleCmd(false);
            if (rejected) return rejected;
            redirOp = undefined;
          } else {
            redirOp = undefined;
          }
          continue;
        }
        if (redirOp) {
          const op = redirOp;
          redirOp = undefined;
          if (op === "<<<") {
            cmdHereStrings.push(token);
            continue;
          }
          if (token.hasExpansion) return "expanded_path";
          if (token.hasUnquotedGlob) {
            const rejected = checkGlobPattern(token.value, physicalCwd);
            if (rejected) return rejected;
            continue;
          }
          const isFdDup =
            (op === ">&" || op === "<&") && /^(?:\d+|-)$/u.test(token.value);
          if (!isFdDup) {
            const rejected = checkWord(token.value, physicalCwd, false);
            if (rejected) return rejected;
          }
          continue;
        }
        const atCommandPosition = cmdTokens.every(isUnquotedNegation);
        if (atCommandPosition && token.unquotedAssignmentPrefix) {
          // Bash does not perform pathname expansion on genuine prefix-assignment values.
          const rejected = checkWord(token.value, physicalCwd, false);
          if (rejected) return rejected;
          cmdAssignments.push(token.value);
          continue;
        }
        if (token.hasExpansion) {
          cmdTokens.push(token);
          continue;
        }
        if (token.hasUnquotedGlob) {
          const rejected = checkGlobPattern(token.value, physicalCwd);
          if (rejected) return rejected;
          cmdTokens.push(token);
          continue;
        }
        const rejected = checkWord(token.value, physicalCwd, atCommandPosition);
        if (rejected) return rejected;
        cmdTokens.push(token);
      }
      const simpleCmdRejected = flushSimpleCmd(false);
      if (simpleCmdRejected) return simpleCmdRejected;

      if (!followedByAnd) resetCwd();
      segment = [];
      return undefined;
    };

    for (const token of tokens) {
      if (
        token.kind === "op" &&
        (token.op === "&&" || token.op === "||" || token.op === ";")
      ) {
        const rejected = flushSegment(token.op === "&&");
        if (rejected) return rejected;
        continue;
      }
      segment.push(token);
    }
    const rejected = flushSegment(false);
    if (rejected) return rejected;
  }
  return undefined;
}

/**
 * Rewrites every mention of the judge's workspace root in a copied file or
 * symlink, or in each under a copied directory, to the clean one, as for the
 * commands: a saved script naming the judge's head tree by its absolute path
 * would otherwise read that tree, with whatever the judge changed in it.
 */
async function retargetCopied(
  path: string,
  from: readonly string[],
  to: string,
): Promise<void> {
  const retarget = (text: string, roots: readonly string[], next: string) =>
    roots.reduce((value, root) => value.split(root).join(next), text);
  // File contents are rewritten byte for byte, whatever their encoding.
  const asBytes = (text: string) => Buffer.from(text).toString("latin1");
  const stat = await lstat(path);
  if (stat.isSymbolicLink()) {
    const target = await readlink(path);
    const next = retarget(target, from, to);
    if (next !== target) {
      await rm(path);
      await symlink(next, path);
    }
  } else if (stat.isDirectory()) {
    for (const entry of await readdir(path)) {
      await retargetCopied(join(path, entry), from, to);
    }
  } else if (stat.isFile()) {
    const content = await readFile(path);
    if (from.some((root) => content.includes(root))) {
      // Written in place, so the file keeps its mode.
      await writeFile(
        path,
        retarget(content.toString("latin1"), from.map(asBytes), asBytes(to)),
        "latin1",
      );
    }
  }
}

/**
 * The environment a re-run check gets: enough to find tools and caches, and
 * none of the job's credentials, so a check cannot reach more than the
 * judge's session could.
 */
function checkEnvironment(
  source: NodeJS.ProcessEnv,
  tempDir: string,
): NodeJS.ProcessEnv {
  return {
    ...pickEnv(source, ["PATH", "HOME", "LANG"]),
    TMPDIR: tempDir,
    CI: "true",
  };
}

function runOne(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<{ exitCode: number | null; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn("bash", ["--noprofile", "--norc", "-c", command], {
      cwd,
      env,
      detached: true,
      stdio: "ignore",
    });
    let timedOut = false;
    const killGroup = (signal: NodeJS.Signals) => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, signal);
      } catch {
        // The group is already gone.
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup("SIGTERM");
      setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS).unref();
    }, timeoutMs);
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ exitCode: null, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      // A check that leaves a server or watcher behind must not outlive it.
      killGroup("SIGKILL");
      resolve({ exitCode: timedOut ? null : code, timedOut });
    });
  });
}

/**
 * Runs the checks a re-check cited again, in a clean workspace laid out like
 * the judge's: a fresh worktree of the head at `evidence/head`, and the
 * scripts the judge saved at `evidence/checks`. Factory decides from these
 * exit codes only, never from the ones the judge reported. Checks run in the
 * order cited, and stop at the first that passes and covers a changed path.
 * Output is discarded: it is pull request code's, and only the exit code is
 * evidence. Never throws: a workspace that cannot be built leaves every
 * check unrun.
 */
export async function rerunCitedChecks(
  options: RerunCitedChecksOptions,
): Promise<AutoapproveCheckRun[]> {
  const env = options.env ?? process.env;
  const checkTimeoutMs = options.checkTimeoutMs ?? CHECK_TIMEOUT_MS;
  const deadline = Date.now() + ALL_CHECKS_TIMEOUT_MS;
  const changed = new Set(
    options.evidence.incremental?.focus.paths.map(({ path }) => path) ?? [],
  );
  const runs: AutoapproveCheckRun[] = [];
  let rootDir: string | undefined;
  let headTreeDir: string | undefined;
  try {
    rootDir = await realpath(
      await mkdtemp(join(tmpdir(), "autoapprove-checks-")),
    );
    const workspace = rootDir;
    const tempDir = join(workspace, "tmp");
    await mkdir(join(workspace, "evidence"), { recursive: true });
    // Longest first, so a root that contains the other is replaced whole.
    const judgeRoots = [
      ...new Set([
        options.evidence.rootDir,
        await realpath(options.evidence.rootDir),
      ]),
    ].sort((left, right) => right.length - left.length);
    // Everything but the head checkout: a saved script may read the diff,
    // the interdiff, or the focus list beside it. The scripts are the
    // judge's own, so a file it edited there gives it nothing it lacked.
    const evidenceDir = join(options.evidence.rootDir, "evidence");
    const copied = (await readdir(evidenceDir)).filter(
      (entry) => entry !== "head",
    );
    // Lays out everything but the head tree afresh, dropping whatever an
    // earlier check left beside it.
    const stageEvidence = async () => {
      for (const entry of await readdir(workspace)) {
        if (entry === "evidence") continue;
        await rm(join(workspace, entry), REMOVE_WORKSPACE_OPTIONS);
      }
      for (const entry of await readdir(join(workspace, "evidence"))) {
        if (entry === "head") continue;
        await rm(join(workspace, "evidence", entry), REMOVE_WORKSPACE_OPTIONS);
      }
      await mkdir(tempDir);
      for (const entry of copied) {
        const target = join(workspace, "evidence", entry);
        await cp(join(evidenceDir, entry), target, {
          recursive: true,
          verbatimSymlinks: true,
        });
        await retargetCopied(target, judgeRoots, workspace);
      }
    };
    await stageEvidence();
    headTreeDir = join(workspace, "evidence", "head");
    const headTree = { cwd: headTreeDir };
    await git(["worktree", "add", "--detach", headTreeDir, options.headSha], {
      cwd: options.repoDir,
    });
    const childEnv = checkEnvironment(env, tempDir);
    let dirty = false;
    for (const [index, check] of options.checks.entries()) {
      // The judge ran from its own workspace root; the same paths name the
      // same files here.
      const command = judgeRoots.reduce(
        (value, root) => value.split(root).join(workspace),
        check.command,
      );
      if (deadline - Date.now() <= 0) {
        runs.push({ index, outcome: "skipped", reason: "time_budget" });
        continue;
      }
      if (dirty) {
        // A check that failed after changing the head tree, a saved script,
        // or a temp file must not make a later one pass. Ignored files, such
        // as dependencies a check installed, are kept for the next.
        await git(["reset", "--quiet", "--hard", options.headSha], headTree);
        await git(["clean", "--quiet", "--force", "-d"], headTree);
        await stageEvidence();
        dirty = false;
      }
      const rejected = rejectCheckCommand(
        command,
        env.HOME,
        tmpdir(),
        workspace,
      );
      if (rejected) {
        runs.push({ index, outcome: "rejected", reason: rejected });
        continue;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        runs.push({ index, outcome: "skipped", reason: "time_budget" });
        continue;
      }
      dirty = true;
      const startedAt = Date.now();
      const { exitCode, timedOut } = await runOne(
        command,
        workspace,
        childEnv,
        Math.min(checkTimeoutMs, remaining),
      );
      const durationMs = Date.now() - startedAt;
      runs.push(
        timedOut
          ? { index, outcome: "timed_out", durationMs }
          : exitCode === null
            ? { index, outcome: "failed_to_start", durationMs }
            : { index, outcome: "ran", exitCode, durationMs },
      );
      console.log(
        `Autoapprove check ${index + 1} of ${options.checks.length}: ${
          timedOut ? "timed out" : `exit ${exitCode ?? "none"}`
        } in ${(durationMs / 1000).toFixed(1)}s`,
      );
      if (
        exitCode === 0 &&
        !timedOut &&
        check.covers.some((path) => changed.has(path.replace(/^\.\//u, "")))
      ) {
        break;
      }
    }
  } catch (error) {
    console.warn(
      `Autoapprove cited checks could not be re-run: ${describeFailure(error)}`,
    );
    const ran = new Set(runs.map(({ index }) => index));
    for (const index of options.checks.keys()) {
      if (!ran.has(index)) {
        runs.push({ index, outcome: "skipped", reason: "workspace_failed" });
      }
    }
  } finally {
    if (headTreeDir) {
      await git(["worktree", "remove", "--force", headTreeDir], {
        cwd: options.repoDir,
      }).catch(() => undefined);
    }
    if (rootDir) {
      await rm(rootDir, REMOVE_WORKSPACE_OPTIONS).catch(() => undefined);
    }
  }
  return runs;
}
