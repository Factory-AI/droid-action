import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import {
  filterDiffFiles,
  flattenThreads,
  resolveDiffRange,
  selectIteration,
  writeAzureDevopsReviewArtifacts,
} from "../../src/azure-devops/data/review-artifacts";
import {
  CommitNotAvailableError,
  checkoutDetached,
  diffCommits,
} from "../../src/azure-devops/git";
import { createGitRunner } from "../../src/utils/git";
import { buildUnifiedDiffIndex } from "../../src/core/review/validated/diff";
import { createPrRepo, git, tempDir } from "./helpers";

const repo = createPrRepo();
const runner = createGitRunner(repo.dir);
afterAll(() => fs.rmSync(repo.dir, { recursive: true, force: true }));

const iteration = (id: number, source: string, common?: string) => ({
  id,
  sourceRefCommit: { commitId: source },
  targetRefCommit: { commitId: repo.target },
  ...(common ? { commonRefCommit: { commitId: common } } : {}),
});

describe("filterDiffFiles", () => {
  it("matches the whole path of renamed and binary files with ' b/' in it", () => {
    const dir = tempDir("ado-filter-");
    try {
      git(dir, "init", "-q", "-b", "main");
      git(dir, "config", "user.email", "test@example.com");
      git(dir, "config", "user.name", "Test");
      const spaced = path.join(dir, "assets/release b");
      fs.mkdirSync(spaced, { recursive: true });
      fs.writeFileSync(path.join(spaced, "old.txt"), "same\n".repeat(20));
      fs.writeFileSync(path.join(dir, "app.ts"), "one\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "base");
      const base = git(dir, "rev-parse", "HEAD");
      git(dir, "mv", "assets/release b/old.txt", "assets/release b/new.txt");
      fs.writeFileSync(path.join(spaced, "sprite.png"), Buffer.from([0, 1, 2]));
      fs.writeFileSync(path.join(dir, "app.ts"), "two\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "change");
      const diff = diffCommits(createGitRunner(dir), base, "HEAD");
      expect(diff).toContain("rename to assets/release b/new.txt");
      expect(diff).toContain("Binary files");

      const seen: string[] = [];
      const result = filterDiffFiles(diff, (p) => {
        seen.push(p);
        return p.startsWith("assets/");
      });
      expect(seen.sort()).toEqual([
        "app.ts",
        "assets/release b/new.txt",
        "assets/release b/sprite.png",
      ]);
      expect(result).toMatchObject({ reviewed: 1, ignored: 2 });
      expect(result.diff).not.toContain("assets/");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ["diff.submodule", "log"],
    ["diff.ignoreSubmodules", "all"],
  ])(
    "keeps a submodule pointer change a file block whatever %s says",
    (key, value) => {
      const dir = tempDir("ado-submodule-");
      try {
        git(dir, "init", "-q", "-b", "main");
        git(dir, "config", "user.email", "test@example.com");
        git(dir, "config", "user.name", "Test");
        git(dir, "config", key, value);
        git(dir, "commit", "-q", "--allow-empty", "-m", "base");
        const base = git(dir, "rev-parse", "HEAD");
        git(
          dir,
          "update-index",
          "--add",
          "--cacheinfo",
          `160000,${"1".repeat(40)},vendor/lib`,
        );
        git(dir, "commit", "-q", "-m", "add submodule pointer");
        const diff = diffCommits(createGitRunner(dir), base, "HEAD", {
          fixedFormat: true,
        });
        expect(diff).toContain("diff --git a/vendor/lib b/vendor/lib");
        expect(filterDiffFiles(diff, () => false).reviewed).toBe(1);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.each([
    "docs/a\u2028b.md",
    "docs/a\u2029b.md",
    "docs/a\u2028diff --git b.md",
  ])("reads a path with a Unicode line separator whole (%j)", (name) => {
    const diff =
      `diff --git a/${name} b/${name}\nindex 1111111..2222222 100644\n` +
      `--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-x\n+y\n`;
    const seen: string[] = [];
    const result = filterDiffFiles(diff, (p) => {
      seen.push(p);
      return p.endsWith(".md");
    });
    expect(seen).toEqual([name]);
    expect(result).toEqual({ diff: "", reviewed: 0, ignored: 1 });
  });
});

describe("selectIteration", () => {
  it("picks the iteration matching the build's source commit", () => {
    const its = [iteration(2, "bbb"), iteration(1, "AAA"), iteration(3, "ccc")];
    expect(selectIteration(its, "aaa").id).toBe(1);
  });
  it("picks the latest iteration for a source commit, as after a retarget", () => {
    const retargeted = {
      ...iteration(4, "aaa"),
      targetRefCommit: { commitId: "ddd" },
    };
    const its = [retargeted, iteration(2, "bbb"), iteration(1, "aaa")];
    expect(selectIteration(its, "aaa")).toBe(retargeted);
  });
  it("falls back to the latest iteration when the build has no source commit", () => {
    const its = [iteration(2, "bbb"), iteration(3, "ccc"), iteration(1, "aaa")];
    expect(selectIteration(its, null).id).toBe(3);
  });
  it("refuses to review another iteration than the queued commit's", () => {
    const its = [iteration(2, "bbb"), iteration(3, "ccc"), iteration(1, "aaa")];
    expect(() => selectIteration(its, "zzz")).toThrow(
      "No pull request iteration has source commit zzz (latest is iteration 3)",
    );
  });
  it("throws without iterations", () => {
    expect(() => selectIteration([], null)).toThrow("no iterations");
  });
});

describe("resolveDiffRange + diff", () => {
  it("diffs the source commit against the common commit, excluding target-only changes", async () => {
    const range = resolveDiffRange(
      runner,
      iteration(1, repo.source, repo.common),
    );
    expect(range).toEqual({ base: repo.common, head: repo.source });
    const out = tempDir("ado-artifacts-");
    const artifacts = await writeAzureDevopsReviewArtifacts({
      git: runner,
      pr: {
        pullRequestId: 17,
        status: "active",
        title: "Add line4",
        description: "Body",
        sourceRefName: "refs/heads/feature",
        targetRefName: "refs/heads/main",
      },
      threads: [],
      postingAccountId: null,
      range,
      outDir: out,
    });
    const diff = fs.readFileSync(artifacts.diffPath, "utf8");
    expect(diff).toContain("+line2 changed");
    expect(diff).toContain("deleted file mode");
    expect(diff).not.toContain("main-only.ts");
    const index = buildUnifiedDiffIndex(diff);
    expect(index.get("app.ts")?.newLines.get(4)).toBe("added");
    expect(index.get("old.ts")?.oldLines.get(1)).toBe("removed");
    expect(fs.readFileSync(artifacts.descriptionPath, "utf8")).toBe(
      "Title: Add line4\n\nBody\n",
    );
    expect(path.basename(artifacts.diffPath)).toBe("pr.diff");
  });

  it("computes the merge base when the iteration has no common commit", () => {
    const range = resolveDiffRange(runner, iteration(1, repo.source));
    expect(range.base).toBe(repo.common);
  });

  it("explains a shallow checkout", () => {
    expect(() =>
      resolveDiffRange(
        runner,
        iteration(1, "0123456789abcdef0123456789abcdef01234567", repo.common),
      ),
    ).toThrow(CommitNotAvailableError);
    expect(() =>
      resolveDiffRange(
        runner,
        iteration(1, "0123456789abcdef0123456789abcdef01234567"),
      ),
    ).toThrow("fetchDepth: 0");
  });

  it("checks out the source commit detached", () => {
    checkoutDetached(runner, repo.source);
    expect(git(repo.dir, "rev-parse", "HEAD")).toBe(repo.source);
    expect(fs.readFileSync(path.join(repo.dir, "app.ts"), "utf8")).toContain(
      "line4",
    );
  });
});

describe("flattenThreads", () => {
  const ownerId = "41113706-4320-4083-9150-925feb93fc22";

  it("drops all comments when the posting identity is not verified", () => {
    const threads = [
      {
        id: 1,
        comments: [{ id: 1, content: "Own finding", author: { id: ownerId } }],
      },
    ];
    expect(flattenThreads(threads, null)).toEqual([]);
    expect(flattenThreads(threads, "not-a-guid")).toEqual([]);
    expect(threads[0]?.comments[0]?.content).toBe("Own finding");
  });

  it("keeps own comments with their file position and drops system/deleted ones", () => {
    const out = flattenThreads(
      [
        {
          id: 1,
          status: "active",
          threadContext: {
            filePath: "/src/a.ts",
            rightFileStart: { line: 4, offset: 1 },
            rightFileEnd: { line: 6, offset: 1 },
          },
          comments: [
            {
              id: 1,
              content: "Looks off",
              author: { id: ownerId.toUpperCase(), displayName: "Bo" },
              commentType: "text",
              publishedDate: "2026-10-01T00:00:00Z",
            },
            { id: 2, content: "gone", isDeleted: true },
          ],
        },
        {
          id: 2,
          comments: [{ id: 1, content: "Ada voted 10", commentType: "system" }],
        },
        { id: 3, isDeleted: true, comments: [{ id: 1, content: "x" }] },
      ],
      ownerId,
    );
    expect(out).toEqual([
      {
        threadId: 1,
        status: "active",
        filePath: "src/a.ts",
        line: 6,
        side: "RIGHT",
        comments: [
          {
            id: 1,
            author: "Bo",
            content: "Looks off",
            publishedDate: "2026-10-01T00:00:00Z",
          },
        ],
      },
    ]);
  });
});
