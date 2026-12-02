import { mkdir, readFile, writeFile } from "fs/promises";
import type { RepoReviewGuidelines } from "../prompts/types";
import {
  INLINE_GUIDELINES_MAX_BYTES,
  REVIEW_GUIDELINES_SKILL_PATH,
  stripSkillFrontmatter,
} from "../prompts/guidelines";
import { reviewPathsFromDiff } from "../validated/diff";
import { redactCredentials } from "../../../utils/redact-credentials";

/** Basename of the on-disk copy, next to the diff and description. */
export const REVIEW_GUIDELINES_ARTIFACT = "review_guidelines.md";
const MAX_SCOPED_LOOKUPS = 24;
const SCOPED_LOOKUP_BATCH = 6;
const SCOPED_PREAMBLE =
  "Apply global guidance to all reviewed files. Apply each directory's guidance only to changed paths under the exact repository-relative directory shown, including its descendants. Matching guidance is additive; a directory section does not replace global guidance or apply to sibling directories.";

/**
 * What a platform's prepare state keeps about the guidelines so the
 * validator prepare, which makes no API calls, can reload the text.
 */
export type StoredReviewGuidelines = Pick<
  RepoReviewGuidelines,
  "source" | "path"
>;

/**
 * Read the repository's review guidelines skill and applicable REVIEW.md
 * files from `ref` and keep a single copy under `promptsDir`.
 *
 * `ref` is the branch the change merges into, never the change itself:
 * the text goes straight into the reviewer's prompt, and reading it from
 * the target also covers changes branched before the guidelines landed.
 * `read` resolves to null when the file does not exist on that branch.
 * Returns undefined when there are no guidelines or they cannot be read;
 * a review without guidelines is still a review.
 */
export async function prepareReviewGuidelines(opts: {
  ref: string;
  promptsDir: string;
  diffPath: string;
  selectedPaths?: { paths: readonly string[]; hasChanges: boolean };
  read: (filePath: string, ref: string) => Promise<string | null>;
}): Promise<RepoReviewGuidelines | undefined> {
  const { ref, promptsDir, diffPath, read } = opts;
  const source = `${REVIEW_GUIDELINES_SKILL_PATH}@${ref}`;
  const global = await readGlobalGuidelines(source, () =>
    read(REVIEW_GUIDELINES_SKILL_PATH, ref),
  );
  const scoped = await readScopedGuidelines(
    diffPath,
    ref,
    read,
    opts.selectedPaths,
  );
  const body = scoped.length
    ? [
        SCOPED_PREAMBLE,
        ...(global ? [`### Global guidance\n\n${global}`] : []),
        ...scoped,
      ].join("\n\n")
    : global;
  if (!body) return undefined;

  await mkdir(promptsDir, { recursive: true });
  const path = `${promptsDir}/${REVIEW_GUIDELINES_ARTIFACT}`;
  await writeFile(path, body);
  const guidelines = { source: guidelineSource(source, body), body, path };
  console.log(
    `Stored review guidelines (${body.length} chars, from ${guidelines.source}) at ${path}`,
  );
  return guidelines;
}

async function readGlobalGuidelines(
  source: string,
  read: () => Promise<string | null>,
): Promise<string | undefined> {
  let raw: string | null;
  try {
    raw = await read();
  } catch (error) {
    console.warn(
      `Could not read review guidelines from ${source}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return undefined;
  }
  if (raw === null) {
    console.log(`No review guidelines found at ${source}`);
    return undefined;
  }

  const body = stripSkillFrontmatter(raw);
  if (!body) {
    console.log(`Review guidelines at ${source} are empty; skipping`);
    return undefined;
  }
  return body;
}

function guidelineSource(source: string, body: string): string {
  // GitHub validator preparation starts with the legacy source label and
  // reloads only this artifact, without making any repository requests.
  const skillPrefix = `${REVIEW_GUIDELINES_SKILL_PATH}@`;
  return source.startsWith(skillPrefix) &&
    body.startsWith(`${SCOPED_PREAMBLE}\n\n`)
    ? `repository review guidelines@${source.slice(skillPrefix.length)}`
    : source;
}

function scopedDirectories(paths: Iterable<string>): string[] {
  const directories = new Map<string, number>();
  for (const path of paths) {
    const segments = path.split("/");
    if (!segments.at(-1) || /^[a-z]:/i.test(path)) continue;
    let directory = "";
    for (
      let i = 0;
      i < segments.length - 1 && i < MAX_SCOPED_LOOKUPS - 1;
      i++
    ) {
      const segment = segments[i];
      if (
        !segment ||
        segment === "." ||
        segment === ".." ||
        /[\\\x00-\x1f\x7f-\x9f]|%(?:25|2e|2f|5c)/i.test(segment)
      ) {
        break;
      }
      directory += `${segment}/`;
      directories.set(directory, i + 1);
    }
  }
  return [...directories.keys()].sort(
    (a, b) =>
      directories.get(a)! - directories.get(b)! || (a < b ? -1 : a > b ? 1 : 0),
  );
}

async function readScopedGuidelines(
  diffPath: string,
  ref: string,
  read: (filePath: string, ref: string) => Promise<string | null>,
  selectedPaths?: { paths: readonly string[]; hasChanges: boolean },
): Promise<string[]> {
  if (!selectedPaths) {
    try {
      const diff = await readFile(diffPath, "utf8");
      selectedPaths = {
        paths: reviewPathsFromDiff(diff),
        hasChanges: Boolean(diff.trim()),
      };
    } catch {
      console.warn(
        "Could not read the review diff for directory guideline discovery",
      );
      return [];
    }
  }
  if (!selectedPaths.hasChanges) return [];
  const directories = ["", ...scopedDirectories(selectedPaths.paths)];
  if (directories.length > MAX_SCOPED_LOOKUPS) {
    console.warn(
      `Directory review guideline discovery limited to ${MAX_SCOPED_LOOKUPS} lookups`,
    );
  }
  const selected = directories.slice(0, MAX_SCOPED_LOOKUPS);
  const sections: string[] = [];
  let remaining = INLINE_GUIDELINES_MAX_BYTES;
  for (let start = 0; start < selected.length; start += SCOPED_LOOKUP_BATCH) {
    const batch = await Promise.all(
      selected
        .slice(start, start + SCOPED_LOOKUP_BATCH)
        .map(async (directory) => {
          try {
            const body = (await read(`${directory}REVIEW.md`, ref))?.trim();
            if (!body) return undefined;
            const scope = JSON.stringify(redactCredentials(directory)).replace(
              /[<>`]/g,
              (char) =>
                `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
            );
            return `### Scope: ${
              directory ? `\`${scope}\`` : "entire repository (root REVIEW.md)"
            }\n\n${body}`;
          } catch {
            console.warn(
              "Could not read a directory review guideline from the target ref",
            );
            return undefined;
          }
        }),
    );
    for (const section of batch) {
      if (!section) continue;
      const bytes = Buffer.byteLength(section, "utf8") + 2;
      if (bytes > remaining) {
        console.warn(
          "A directory review guideline exceeded the remaining scoped byte budget; skipping it",
        );
        continue;
      }
      sections.push(section);
      remaining -= bytes;
    }
  }
  return sections;
}

/**
 * Reload guidelines that Pass 1 stored, for the Pass 2 prompt. Returns
 * undefined when Pass 1 found none (no record, or no file where a record
 * was never kept) or the copy has gone missing.
 */
export async function loadStoredReviewGuidelines(
  stored: StoredReviewGuidelines | null | undefined,
): Promise<RepoReviewGuidelines | undefined> {
  if (!stored) {
    return undefined;
  }
  try {
    const body = await readFile(stored.path, "utf8");
    return body
      ? { ...stored, source: guidelineSource(stored.source, body), body }
      : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      console.log(`No stored review guidelines at ${stored.path}`);
      return undefined;
    }
    console.warn(
      `Could not reload review guidelines from ${stored.path}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return undefined;
  }
}
