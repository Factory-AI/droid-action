import { normalizePatchPath, pathsFromDiffHeader } from "../validated/diff";

/**
 * Splits a unified diff into its files and drops the ones `isIgnored`
 * matches, by new path, or old path for a deletion.
 */
export function filterDiffFiles(
  diff: string,
  isIgnored: (filePath: string) => boolean,
): { diff: string; reviewed: number; ignored: number } {
  let reviewed = 0;
  let ignored = 0;
  const kept = diff
    // Not the m flag: it also breaks lines at U+2028 and U+2029, which a
    // file name can hold.
    .split(/(?<=^|\n)(?=diff --git )/)
    .filter((block) => {
      if (!block.startsWith("diff --git ")) return true;
      const filePath = diffBlockPath(block.split("\n@@", 1)[0]!);
      if (!filePath) return true;
      const skip = isIgnored(filePath);
      if (skip) ignored++;
      else reviewed++;
      return !skip;
    })
    .join("");
  return { diff: kept, reviewed, ignored };
}

/**
 * A file block's path, from the lines that name it unambiguously first: a
 * pure rename or a binary file has no ---/+++ lines, and a path with " b/"
 * in it splits the `diff --git` line in the wrong place.
 */
function diffBlockPath(headers: string): string | null {
  const lines = headers.split("\n");
  const after = (prefix: string) => {
    const value = lines
      .find((line) => line.startsWith(`${prefix} `))
      ?.slice(prefix.length + 1)
      .replace(/\r$/, "");
    return value ? value : null;
  };
  const field = (name: string) => {
    const value = after(name);
    if (value === null) return null;
    // Unprefixed, so only the quoting is undone.
    return value.startsWith('"')
      ? normalizePatchPath(`"b/${value.slice(1)}`)
      : value;
  };
  const patchPath = (marker: string) => {
    const value = after(marker);
    return value === null ? null : normalizePatchPath(value);
  };
  const header = lines[0]!.replace(/\r$/, "");
  const line = header.slice("diff --git ".length);
  const half = (line.length - 1) / 2;
  const samePath =
    !line.startsWith('"') &&
    line[half] === " " &&
    line.startsWith("a/") &&
    line.slice(half + 1).startsWith("b/") &&
    line.slice(2, half) === line.slice(half + 3)
      ? line.slice(half + 3)
      : null;
  const paths = pathsFromDiffHeader(header);
  return (
    field("rename to") ??
    field("copy to") ??
    patchPath("+++") ??
    patchPath("---") ??
    samePath ??
    paths.newPath ??
    paths.oldPath
  );
}
