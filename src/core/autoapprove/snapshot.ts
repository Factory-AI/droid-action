import {
  AUTOAPPROVE_SNAPSHOT_PLACEHOLDER,
  type AutoapproveEvidenceWorkspace,
  type AutoapproveIncremental,
  type AutoapprovePriorDecline,
  type PullRequestAutoapproveFile,
  type PullRequestAutoapproveFileKind,
  type PullRequestAutoapproveInput,
  type PullRequestAutoapproveSnapshot,
  type PullRequestAutoapproveSnapshotFile,
} from "./types";

// The focus list is inlined for this many paths; the file holds all of them.
const MAX_INLINE_FOCUS_PATHS = 50;

export const TEST_PATH =
  /(?:^|\/)(?:__tests__|e2e|test|tests)(?:\/|$)|\.(?:spec|test)\.[^.]+$/i;
const DOCS_PATH = /(?:^|\/)(?:docs?|examples?)(?:\/|$)|\.(?:md|mdx|rst|txt)$/i;
const EXECUTABLE_MARKDOWN_PATH =
  /(?:^|\/)(?:prompts?|skills?|\.factory)(?:\/|$)|(?:^|\/)(?:AGENTS|CLAUDE|GEMINI)\.md$/i;
const GENERATED_OR_LOCK_PATH =
  /(?:^|\/)(?:__snapshots__|fixtures?|generated|dist|coverage)(?:\/|$)|(?:^|\/)(?:package-lock\.json|bun\.lock|yarn\.lock|pnpm-lock\.yaml|dependency-graph\.json)$/i;
const WORKSPACE_PATH = /^(apps|packages|internal|infra|evals)\/([^/]+)\//;

function classifyFile(filename: string): PullRequestAutoapproveFileKind {
  if (GENERATED_OR_LOCK_PATH.test(filename)) return "generated_or_lock";
  if (TEST_PATH.test(filename)) return "test";
  // Prompts, skills and agent instructions are Markdown that changes behavior.
  if (EXECUTABLE_MARKDOWN_PATH.test(filename)) return "runtime";
  if (DOCS_PATH.test(filename)) return "docs";
  return "runtime";
}

function deriveWorkspaces(paths: readonly string[]): string[] {
  const workspaces = new Set<string>();
  for (const path of paths) {
    const match = WORKSPACE_PATH.exec(path);
    workspaces.add(match ? `${match[1]}/${match[2]}` : "root");
  }
  return [...workspaces].sort();
}

/**
 * Builds the compact exact-head inventory presented to the judge. Patch
 * bodies live in the on-disk diff and never enter this snapshot.
 */
export function buildAutoapproveSnapshot(
  pullRequest: PullRequestAutoapproveInput,
  files: readonly PullRequestAutoapproveFile[],
  priorDeclines: readonly AutoapprovePriorDecline[] = [],
): PullRequestAutoapproveSnapshot {
  const categorized = files
    .map<PullRequestAutoapproveSnapshotFile>((file) => ({
      ...file,
      kind: classifyFile(file.filename),
    }))
    .sort((left, right) => left.filename.localeCompare(right.filename));

  const ofKind = (kind: PullRequestAutoapproveFileKind) =>
    categorized.filter((file) => file.kind === kind);
  const runtimeFiles = ofKind("runtime");
  const testFiles = ofKind("test");
  const linesChanged = (rows: readonly PullRequestAutoapproveFile[]): number =>
    rows.reduce((total, file) => total + file.additions + file.deletions, 0);

  return {
    pullRequest,
    priorDeclines,
    summary: {
      runtimeFiles: runtimeFiles.length,
      testFiles: testFiles.length,
      docsFiles: ofKind("docs").length,
      generatedOrLockFiles: ofKind("generated_or_lock").length,
      runtimeLinesChanged: linesChanged(runtimeFiles),
      testLinesChanged: linesChanged(testFiles),
      unlistedFiles: Math.max(0, pullRequest.changedFiles - files.length),
      workspaces: deriveWorkspaces(
        categorized
          .filter((file) => file.kind === "runtime" || file.kind === "test")
          .map((file) => file.filename),
      ),
    },
    files: categorized,
  };
}

/**
 * Renders the judge's skill for one pull request: the snapshot (without the
 * base revision, which the judge never sees) replaces the placeholder in the
 * skill body, or is appended when the skill carries none. An incremental
 * judgment adds the prior verdict and its evidence under `incremental`, and
 * only when that evidence was built: without it the judge sees a plain full
 * snapshot and judges afresh.
 */
export function renderAutoapproveSkill(
  skill: string,
  snapshot: PullRequestAutoapproveSnapshot,
  evidence: AutoapproveEvidenceWorkspace,
  incremental?: AutoapproveIncremental,
): string {
  const { baseSha: _baseSha, ...pullRequest } = snapshot.pullRequest;
  const built = incremental ? evidence.incremental : undefined;
  const snapshotJson = JSON.stringify(
    {
      pullRequest,
      summary: snapshot.summary,
      changedFiles: snapshot.files,
      priorDeclines: snapshot.priorDeclines,
      evidence: {
        diffPath: evidence.diffPath,
        headTreePath: evidence.headTreeDir,
        inventoryPath: evidence.inventoryPath,
        guidelinesPath: evidence.guidelinesPath,
      },
      ...(incremental && built
        ? {
            incremental: {
              priorHeadSha: incremental.priorHeadSha,
              baseMoved: built.focus.baseMoved,
              prior: incremental.prior,
              totals: built.focus.totals,
              focus: built.focus.paths.slice(0, MAX_INLINE_FOCUS_PATHS),
              testsToRerun: built.focus.testsToRerun,
              evidence: {
                interdiffPath: built.interdiffPath,
                priorDiffPath: built.priorDiffPath,
                focusPath: built.focusPath,
              },
            },
          }
        : {}),
    },
    null,
    2,
  );
  if (skill.includes(AUTOAPPROVE_SNAPSHOT_PLACEHOLDER)) {
    // A replacer function, because a replacement string would expand `$&` and
    // similar patterns that a pull request title can contain.
    return skill.replaceAll(
      AUTOAPPROVE_SNAPSHOT_PLACEHOLDER,
      () => snapshotJson,
    );
  }
  return `${skill.trimEnd()}\n\n## PR snapshot\n\n\`\`\`json\n${snapshotJson}\n\`\`\`\n`;
}
