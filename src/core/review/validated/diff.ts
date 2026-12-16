/**
 * Line index shared by deterministic review-posting steps.
 *
 * Each hunk line is addressable from the new-file side, old-file side, or
 * both. Platform adapters use this to avoid sending anchors that their API
 * cannot resolve.
 */
export type FileLineIndex = {
  /** New-file line number -> "added", or the old line it pairs with. */
  newLines: Map<number, number | "added">;
  /** Old-file line number -> "removed", or the new line it pairs with. */
  oldLines: Map<number, number | "removed">;
};

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

type DiffLineState = {
  index: FileLineIndex;
  oldLine: number;
  newLine: number;
  oldRemaining: number;
  newRemaining: number;
  inHunk: boolean;
};

function createDiffLineState(): DiffLineState {
  return {
    index: { newLines: new Map(), oldLines: new Map() },
    oldLine: 0,
    newLine: 0,
    oldRemaining: 0,
    newRemaining: 0,
    inHunk: false,
  };
}

function indexDiffLine(state: DiffLineState, raw: string): void {
  const hunk = HUNK_HEADER.exec(raw);
  if (hunk) {
    state.oldLine = Number(hunk[1]);
    state.newLine = Number(hunk[3]);
    state.oldRemaining = Number(hunk[2] ?? 1);
    state.newRemaining = Number(hunk[4] ?? 1);
    state.inHunk = state.oldRemaining > 0 || state.newRemaining > 0;
    return;
  }
  if (!state.inHunk || raw.startsWith("\\")) return;

  if (raw.startsWith("+")) {
    state.index.newLines.set(state.newLine, "added");
    state.newLine += 1;
    state.newRemaining -= 1;
  } else if (raw.startsWith("-")) {
    state.index.oldLines.set(state.oldLine, "removed");
    state.oldLine += 1;
    state.oldRemaining -= 1;
  } else {
    // Context lines normally start with a space. Treat an empty line as
    // context too because some artifact producers strip the prefix.
    state.index.newLines.set(state.newLine, state.oldLine);
    state.index.oldLines.set(state.oldLine, state.newLine);
    state.newLine += 1;
    state.oldLine += 1;
    state.newRemaining -= 1;
    state.oldRemaining -= 1;
  }
  state.inHunk = state.oldRemaining > 0 || state.newRemaining > 0;
}

/** Indexes the hunks for one file diff. */
export function buildFileLineIndex(diff: string): FileLineIndex {
  const state = createDiffLineState();

  const lines = diff.split("\n");
  if (lines.at(-1) === "") lines.pop();

  for (const raw of lines) {
    indexDiffLine(state, raw);
  }

  return state.index;
}

function decodeGitQuotedPath(value: string): string {
  const bytes: number[] = [];

  for (let i = 0; i < value.length; i += 1) {
    const current = String.fromCodePoint(value.codePointAt(i)!);
    if (current !== "\\") {
      bytes.push(...Buffer.from(current));
      i += current.length - 1;
      continue;
    }

    const next = value[i + 1];
    if (next === undefined) {
      bytes.push("\\".charCodeAt(0));
      continue;
    }

    const octal = value.slice(i + 1).match(/^[0-7]{1,3}/)?.[0];
    if (octal) {
      bytes.push(Number.parseInt(octal, 8));
      i += octal.length;
      continue;
    }

    const escapes: Record<string, string> = {
      a: "\x07",
      b: "\b",
      f: "\f",
      n: "\n",
      r: "\r",
      t: "\t",
      v: "\v",
      "\\": "\\",
      '"': '"',
    };
    bytes.push(...Buffer.from(escapes[next] ?? next));
    i += 1;
  }

  return Buffer.from(bytes).toString("utf8");
}

/**
 * A path as git prints it in a patch, unquoted, with any trailing tab and
 * timestamp removed but its `a/` or `b/` prefix kept. Null for /dev/null.
 */
export function decodePatchPath(raw: string): string | null {
  let value = raw.replace(/\r$/, "");

  if (value.startsWith('"')) {
    let escaped = false;
    let closingQuote = -1;
    for (let i = 1; i < value.length; i += 1) {
      const current = value[i]!;
      if (current === '"' && !escaped) {
        closingQuote = i;
        break;
      }
      escaped = current === "\\" && !escaped;
      if (current !== "\\") escaped = false;
    }
    if (closingQuote > 0) {
      value = decodeGitQuotedPath(value.slice(1, closingQuote));
    }
  } else {
    value = value.split("\t", 1)[0]!;
  }

  return value === "/dev/null" ? null : value;
}

export function normalizePatchPath(raw: string): string | null {
  const value = decodePatchPath(raw);
  if (value === null) return null;
  return value.startsWith("a/") || value.startsWith("b/")
    ? value.slice(2)
    : value;
}

export function pathsFromDiffHeader(line: string): {
  oldPath: string | null;
  newPath: string | null;
} {
  const value = line.slice("diff --git ".length);
  if (value.startsWith('"')) {
    const quoted = /^("(?:\\.|[^"\\])*") (.+)$/.exec(value);
    return quoted
      ? {
          oldPath: normalizePatchPath(quoted[1]!),
          newPath: normalizePatchPath(quoted[2]!),
        }
      : { oldPath: null, newPath: null };
  }

  const quotedNew = value.lastIndexOf(' "b/');
  if (quotedNew >= 0) {
    return {
      oldPath: normalizePatchPath(value.slice(0, quotedNew)),
      newPath: normalizePatchPath(value.slice(quotedNew + 1)),
    };
  }

  // Same-path headers (`a/<path> b/<path>`) split at the exact midpoint even
  // when `<path>` itself contains `" b/"`.
  if (value.length % 2 === 1) {
    const mid = (value.length - 1) / 2;
    if (
      value[mid] === " " &&
      value.startsWith("a/") &&
      value.slice(mid + 1).startsWith("b/") &&
      value.slice(2, mid) === value.slice(mid + 3)
    ) {
      const path = normalizePatchPath(value.slice(0, mid));
      return { oldPath: path, newPath: path };
    }
  }

  const separator = value.lastIndexOf(" b/");
  if (separator < 0) return { oldPath: null, newPath: null };
  return {
    oldPath: normalizePatchPath(value.slice(0, separator)),
    newPath: normalizePatchPath(value.slice(separator + 1)),
  };
}

/**
 * Splits a combined `git diff`/`gh pr diff` artifact and indexes each file.
 * Renames are registered under both the old and new paths.
 */
export function buildUnifiedDiffIndex(
  diff: string,
): Map<string, FileLineIndex> {
  const files = new Map<string, FileLineIndex>();
  let current:
    | {
        oldPath: string | null;
        newPath: string | null;
        state: DiffLineState;
      }
    | undefined;

  const flush = (): void => {
    if (!current) return;
    if (current.newPath) files.set(current.newPath, current.state.index);
    if (current.oldPath && current.oldPath !== current.newPath) {
      files.set(current.oldPath, current.state.index);
    }
  };

  const lines = diff.split("\n");
  if (lines.at(-1) === "") lines.pop();

  for (const raw of lines) {
    if (raw.startsWith("diff --git ")) {
      flush();
      current = {
        ...pathsFromDiffHeader(raw),
        state: createDiffLineState(),
      };
      continue;
    }
    // GitLab also supplies headerless unified patches. Hunk counts distinguish
    // the next file's headers from removed/added source beginning with --/++.
    if (!current?.state.inHunk && raw.startsWith("--- ")) {
      if (
        current?.state.index.oldLines.size ||
        current?.state.index.newLines.size
      )
        flush();
      current = {
        oldPath: normalizePatchPath(raw.slice(4)),
        newPath: null,
        state: createDiffLineState(),
      };
      continue;
    }
    if (!current) continue;
    if (!current.state.inHunk && raw.startsWith("+++ ")) {
      current.newPath = normalizePatchPath(raw.slice(4));
      continue;
    }
    if (!current.state.inHunk && raw.startsWith("rename from ")) {
      current.oldPath = decodePatchPath(raw.slice("rename from ".length));
      continue;
    }
    if (!current.state.inHunk && raw.startsWith("rename to ")) {
      current.newPath = decodePatchPath(raw.slice("rename to ".length));
      continue;
    }
    if (!current.state.inHunk && raw.startsWith("copy from ")) {
      // Unlike a rename, a copy leaves its source intact; never overwrite the
      // source file's diff index entry with a header-only copy section.
      current.oldPath = null;
      continue;
    }
    if (!current.state.inHunk && raw.startsWith("copy to ")) {
      current.newPath = decodePatchPath(raw.slice("copy to ".length));
      continue;
    }

    indexDiffLine(current.state, raw);
  }
  flush();

  return files;
}
