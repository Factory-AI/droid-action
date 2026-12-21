import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { GITHUB_SERVER_URL } from "../../../github/api/config";
import { buildAutoapproveSnapshot } from "../snapshot";
import {
  AUTOAPPROVE_JUDGE_SKILL_NAME,
  AutoapproveError,
  failureReason,
  type AutoapproveEvidenceWorkspace,
  type AutoapproveIncremental,
  type AutoapproveIncrementalEvidence,
  type AutoapprovePriorDecline,
  type PullRequestAutoapproveSnapshot,
  type PullRequestAutoapproveTarget,
} from "../types";
import { git } from "./git";
import { readGuidelines, resolveDefaultBranchTip } from "./guidelines";
import { writeIncrementalEvidence } from "./incremental-evidence";
import { DIFF_OPTIONS, listChangedFiles } from "./inventory";

/** Where a judge saves a script it wrote for a check, under the workspace root. */
const CHECKS_DIR = join("evidence", "checks");
// The judge is shown this many changed files by name, which is as many as
// GitHub lists for a pull request; the rest are only counted.
const MAX_LISTED_FILES = 3000;
// Retries cover files that appear while a directory is being emptied.
export const REMOVE_WORKSPACE_OPTIONS = {
  recursive: true,
  force: true,
  maxRetries: 3,
  retryDelay: 200,
} as const;

/**
 * Creates the evidence workspace a judge reads: the merge-base diff written
 * straight to disk, the changed-file inventory, the default branch's
 * autoapprove guidelines when it has them, and the exact head checked out as a
 * detached checkout in its own repository. The job checkout is never mutated.
 */
export async function createAutoapproveEvidenceWorkspace(
  pullRequest: PullRequestAutoapproveTarget,
  options: {
    repoDir: string;
    remoteUrl?: string;
    githubToken: string;
    priorDeclines?: readonly AutoapprovePriorDecline[];
    incremental?: AutoapproveIncremental;
  },
): Promise<{
  snapshot: PullRequestAutoapproveSnapshot;
  evidence: AutoapproveEvidenceWorkspace;
  /** Why the incremental evidence asked for could not be built. */
  incrementalFallback?: string;
}> {
  const { baseSha, headSha, prNumber } = pullRequest;
  const rootDir = await realpath(
    await mkdtemp(join(tmpdir(), "autoapprove-evidence-")),
  );
  try {
    const evidenceDir = join(rootDir, "evidence");
    const headTreeDir = join(evidenceDir, "head");
    await mkdir(headTreeDir, { recursive: true });
    const repo = { cwd: headTreeDir, githubToken: options.githubToken };
    await git(["init", "--quiet", "--template="], repo);
    // Local fixtures and offline clones can use a file origin. Never copy an
    // HTTPS remote from a checkout: it may contain embedded credentials.
    const origin =
      options.remoteUrl ??
      (await git(["config", "--get", "remote.origin.url"], {
        cwd: options.repoDir,
      }));
    const url =
      isAbsolute(origin) || origin.startsWith("file://")
        ? origin
        : `${GITHUB_SERVER_URL}/${pullRequest.repo}.git`;
    await git(["remote", "add", "origin", url], repo);
    const guidelinesSha = await resolveDefaultBranchTip(repo);
    await git(
      [
        "fetch",
        "--no-tags",
        "origin",
        baseSha,
        headSha,
        `refs/pull/${prNumber}/head`,
        guidelinesSha,
      ],
      repo,
    );
    const resolvedBase = await git(
      ["rev-parse", "--verify", `${baseSha}^{commit}`],
      repo,
    );
    const resolvedHead = await git(
      ["rev-parse", "--verify", `${headSha}^{commit}`],
      repo,
    );
    const resolvedGuidelines = await git(
      ["rev-parse", "--verify", `${guidelinesSha}^{commit}`],
      repo,
    );
    if (
      resolvedBase !== baseSha ||
      resolvedHead !== headSha ||
      resolvedGuidelines !== guidelinesSha
    ) {
      throw new AutoapproveError(
        "pr_risk_revision_mismatch",
        "Autoapprove revisions did not resolve exactly",
      );
    }
    const mergeBase = await git(["merge-base", baseSha, headSha], repo);
    const { text: guidelines, blobSha: guidelinesBlobSha } =
      await readGuidelines(guidelinesSha, repo);
    const changed = await listChangedFiles(mergeBase, headSha, repo);
    const linesChanged = (kind: "additions" | "deletions") =>
      changed.reduce((total, file) => total + file[kind], 0);
    const snapshot = buildAutoapproveSnapshot(
      {
        ...pullRequest,
        additions: linesChanged("additions"),
        deletions: linesChanged("deletions"),
        changedFiles: changed.length,
      },
      changed.slice(0, MAX_LISTED_FILES),
      options.priorDeclines,
    );

    const diffPath = join(evidenceDir, "pr.diff");
    const inventoryPath = join(evidenceDir, "changed-files.json");
    await mkdir(evidenceDir, { recursive: true });
    await git(
      [
        "--no-pager",
        "diff",
        ...DIFF_OPTIONS,
        `--output=${diffPath}`,
        mergeBase,
        headSha,
      ],
      repo,
    );
    await writeFile(
      inventoryPath,
      `${JSON.stringify(
        {
          totals: {
            files: snapshot.pullRequest.changedFiles,
            additions: snapshot.pullRequest.additions,
            deletions: snapshot.pullRequest.deletions,
          },
          files: snapshot.files,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    let guidelinesPath: string | null = null;
    if (guidelines !== null) {
      guidelinesPath = join(evidenceDir, "autoapprove-guidelines.md");
      await writeFile(guidelinesPath, `${guidelines}\n`, "utf8");
    }
    let incremental: AutoapproveIncrementalEvidence | undefined;
    let incrementalFallback: string | undefined;
    if (options.incremental) {
      try {
        const written = await writeIncrementalEvidence({
          repo,
          evidenceDir,
          diffPath,
          mergeBase,
          headSha,
          incremental: options.incremental,
        });
        // Where the judge saves a script it writes for a check, so the
        // runner can run that check again.
        await mkdir(join(rootDir, CHECKS_DIR));
        incremental = written;
      } catch (error) {
        // The full evidence is already on disk, so the head is judged
        // afresh rather than not at all.
        incrementalFallback = failureReason(error);
        console.warn(
          `Autoapprove incremental evidence unavailable (${incrementalFallback}); judging the full change`,
        );
      }
    }
    await git(["checkout", "--quiet", "--detach", headSha], repo);
    const hash = createHash("sha256")
      .update(headSha)
      .update("\0")
      .update(JSON.stringify(snapshot))
      .update("\0");
    for await (const chunk of createReadStream(diffPath)) hash.update(chunk);
    // Appended only when present, so hashes of repositories without
    // guidelines are unchanged.
    if (guidelines !== null) hash.update("\0").update(guidelines);
    if (incremental && options.incremental) {
      hash
        .update("\0incremental\0")
        .update(JSON.stringify(options.incremental))
        .update("\0");
      for await (const chunk of createReadStream(incremental.interdiffPath)) {
        hash.update(chunk);
      }
    }
    return {
      snapshot,
      evidence: {
        rootDir,
        headTreeDir,
        diffPath,
        inventoryPath,
        guidelinesPath,
        guidelinesBlobSha,
        snapshotHash: hash.digest("hex"),
        ...(incremental ? { incremental } : {}),
      },
      ...(incrementalFallback ? { incrementalFallback } : {}),
    };
  } catch (error) {
    await rm(rootDir, { recursive: true, force: true });
    throw error;
  }
}

export async function removeAutoapproveEvidenceWorkspace(
  evidence: AutoapproveEvidenceWorkspace,
): Promise<void> {
  await rm(evidence.rootDir, REMOVE_WORKSPACE_OPTIONS);
}

/**
 * Installs the rendered skill as the workspace's one project skill, where
 * `droid exec` discovers it for the skill prompt.
 */
export async function writeAutoapproveSkill(
  evidence: AutoapproveEvidenceWorkspace,
  skill: string,
): Promise<string> {
  const skillDir = join(
    evidence.rootDir,
    ".factory",
    "skills",
    AUTOAPPROVE_JUDGE_SKILL_NAME,
  );
  await mkdir(skillDir, { recursive: true });
  const skillPath = join(skillDir, "SKILL.md");
  await writeFile(skillPath, skill, "utf8");
  return skillPath;
}

/** Writes the judge session's settings file exactly as Factory served it. */
export async function writeAutoapproveSettings(
  evidence: AutoapproveEvidenceWorkspace,
  settings: Record<string, unknown>,
): Promise<string> {
  const settingsPath = join(evidence.rootDir, "settings.json");
  await writeFile(settingsPath, JSON.stringify(settings), "utf8");
  return settingsPath;
}
