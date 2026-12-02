import { normalizePatchPath, pathsFromDiffHeader } from "../validated/diff";

export type ReviewDiffRange = {
  oldPath: string | null;
  newPath: string | null;
  /** One-based physical line in the precomputed diff, not a source anchor. */
  startLine: number;
  lineCount: number;
};

export type ReviewDiffNavigation = { ranges: ReviewDiffRange[] };

const FILE_HEADER =
  /^diff --git (?:"(?:\\.|[^"\\])*"|a\/[^"]+) (?:"(?:\\.|[^"\\])*"|b\/[^"]+)$/;
const QUOTED_PATCH_PATH = /^"(?:\\.|[^"\\])*"(?:\t.*)?$/;
const MAX_NAVIGATION_UTF8_BYTES = 16 * 1024;

/**
 * Navigation only: retain every complete file block, including rename-only,
 * binary and mode-only changes. Unknown formats use the original full diff.
 */
export function buildReviewDiffNavigation(
  diff: string,
): ReviewDiffNavigation | undefined {
  const lines = diff.split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (!lines[0]?.startsWith("diff --git ")) return undefined;
  const ranges: ReviewDiffRange[] = [];
  let current: ReviewDiffRange | undefined;
  let inBody = false;
  for (const [index, raw] of lines.entries()) {
    const line = raw.replace(/\r$/, "");
    if (line.startsWith("diff --git ")) {
      if (!FILE_HEADER.test(line)) return undefined;
      // Unquoted paths can themselves contain the apparent path separator.
      // Do not publish assignment labels from the shared parser in that case.
      if (
        !line.includes('"') &&
        line.indexOf(" b/") !== line.lastIndexOf(" b/")
      )
        return undefined;
      if (current) current.lineCount = index + 1 - current.startLine;
      const paths = pathsFromDiffHeader(line);
      if (!paths.oldPath && !paths.newPath) return undefined;
      current = { ...paths, startLine: index + 1, lineCount: 0 };
      ranges.push(current);
      inBody = false;
    } else if (line.startsWith("diff ")) {
      return undefined;
    } else if (current) {
      if (line.startsWith("@@") || line === "GIT binary patch") inBody = true;
      if (!inBody && (line.startsWith("--- ") || line.startsWith("+++ "))) {
        const path = line.slice(4);
        if (path.startsWith('"') && !QUOTED_PATCH_PATH.test(path))
          return undefined;
        if (line.startsWith("--- ")) current.oldPath = normalizePatchPath(path);
        else current.newPath = normalizePatchPath(path);
      }
    }
  }
  if (current) current.lineCount = lines.length + 1 - current.startLine;
  if (ranges.length < 2 || ranges.some((row) => !row.oldPath && !row.newPath))
    return undefined;
  const navigation = { ranges };
  if (
    Buffer.byteLength(JSON.stringify(navigation, null, 2), "utf8") >
    MAX_NAVIGATION_UTF8_BYTES
  )
    return undefined;
  return navigation;
}
