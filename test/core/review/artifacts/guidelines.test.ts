import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fsPromises from "fs/promises";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadStoredReviewGuidelines,
  prepareReviewGuidelines,
} from "../../../../src/core/review/artifacts/guidelines";

describe("prepareReviewGuidelines", () => {
  let writeFileSpy: ReturnType<typeof spyOn>;
  let mkdirSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    writeFileSpy = spyOn(fsPromises, "writeFile").mockResolvedValue();
    mkdirSpy = spyOn(fsPromises, "mkdir").mockResolvedValue(undefined);
  });

  afterEach(() => {
    writeFileSpy.mockRestore();
    mkdirSpy.mockRestore();
  });

  it("asks the reader for the skill file on the given ref and stores the body", async () => {
    const calls: Array<[string, string]> = [];
    const result = await prepareReviewGuidelines({
      ref: "release/2.0",
      promptsDir: "/tmp/p",
      diffPath: "/tmp/p/pr.diff",
      selectedPaths: { paths: [], hasChanges: false },
      read: async (filePath, ref) => {
        calls.push([filePath, ref]);
        return "---\nname: review-guidelines\n---\n# Rules\n- one\n";
      },
    });

    expect(calls).toEqual([
      [".factory/skills/review-guidelines/SKILL.md", "release/2.0"],
    ]);
    expect(result).toEqual({
      source: ".factory/skills/review-guidelines/SKILL.md@release/2.0",
      body: "# Rules\n- one",
      path: "/tmp/p/review_guidelines.md",
    });
    expect(mkdirSpy).toHaveBeenCalledWith("/tmp/p", { recursive: true });
    expect(writeFileSpy).toHaveBeenCalledWith(
      "/tmp/p/review_guidelines.md",
      "# Rules\n- one",
    );
  });

  it("returns nothing when the file does not exist on the ref", async () => {
    const result = await prepareReviewGuidelines({
      ref: "main",
      promptsDir: "/tmp/p",
      diffPath: "/tmp/p/pr.diff",
      selectedPaths: { paths: [], hasChanges: false },
      read: async () => null,
    });

    expect(result).toBeUndefined();
    expect(writeFileSpy).not.toHaveBeenCalled();
  });

  it("ignores a skill that is only frontmatter", async () => {
    const result = await prepareReviewGuidelines({
      ref: "main",
      promptsDir: "/tmp/p",
      diffPath: "/tmp/p/pr.diff",
      selectedPaths: { paths: [], hasChanges: false },
      read: async () => "---\nname: review-guidelines\n---\n",
    });

    expect(result).toBeUndefined();
    expect(writeFileSpy).not.toHaveBeenCalled();
  });

  it("warns and continues when the reader fails", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});

    const result = await prepareReviewGuidelines({
      ref: "main",
      promptsDir: "/tmp/p",
      diffPath: "/tmp/p/pr.diff",
      selectedPaths: { paths: [], hasChanges: false },
      read: async () => {
        throw new Error("rate limited");
      },
    });

    expect(result).toBeUndefined();
    expect(warnSpy.mock.calls[0]?.[0]).toContain("rate limited");
    warnSpy.mockRestore();
  });

  it("selects root and ancestors from both rename sides and the deleted path", async () => {
    const diff = [
      "diff --git a/server/move.ts b/web/ui/move.ts",
      "rename from server/move.ts",
      "rename to web/ui/move.ts",
      "diff --git a/web/ui/old.ts b/web/ui/old.ts",
      "--- a/web/ui/old.ts",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-old",
      'diff --git "a/web space/ok.ts" "b/web space/ok.ts"',
      "diff --git a/../escape/a.ts b/../escape/a.ts",
      "diff --git a//absolute/a.ts b//absolute/a.ts",
      "diff --git a/web/%2e%2e/a.ts b/web/%2e%2e/a.ts",
    ].join("\n");
    const readDiff = spyOn(fsPromises, "readFile").mockResolvedValue(diff);
    const calls: Array<[string, string]> = [];
    try {
      const result = await prepareReviewGuidelines({
        ref: "release/2.0",
        promptsDir: "/tmp/p",
        diffPath: "/tmp/p/pr.diff",
        read: async (filePath, ref) => {
          calls.push([filePath, ref]);
          if (filePath === "server/REVIEW.md") throw new Error("unavailable");
          return filePath.endsWith("SKILL.md") ? "Global rules" : filePath;
        },
      });
      expect(calls).toEqual(
        [
          ".factory/skills/review-guidelines/SKILL.md",
          "REVIEW.md",
          "server/REVIEW.md",
          "web space/REVIEW.md",
          "web/REVIEW.md",
          "web/ui/REVIEW.md",
        ].map((path) => [path, "release/2.0"]),
      );
      expect(result?.body).toContain("Global rules");
      expect(result?.body).toContain('Scope: `"web/ui/"`');
      expect(result?.body).toContain("web/ui/REVIEW.md");
      expect(result?.body).not.toContain("server/REVIEW.md");
      expect(result?.body).not.toContain("sibling/REVIEW.md");
    } finally {
      readDiff.mockRestore();
    }
  });

  it("leaves the legacy artifact unchanged if scoped files are missing", async () => {
    const readDiff = spyOn(fsPromises, "readFile").mockResolvedValue(
      "diff --git a/web/app.ts b/web/app.ts",
    );
    try {
      const result = await prepareReviewGuidelines({
        ref: "main",
        promptsDir: "/tmp/p",
        diffPath: "/tmp/p/pr.diff",
        read: async (path) =>
          path.endsWith("SKILL.md") ? "Global rules" : null,
      });
      expect(result).toEqual({
        source: ".factory/skills/review-guidelines/SKILL.md@main",
        body: "Global rules",
        path: "/tmp/p/review_guidelines.md",
      });
    } finally {
      readDiff.mockRestore();
    }
  });

  it("does not guess a directory from an ambiguous combined header without metadata", async () => {
    const readDiff = spyOn(fsPromises, "readFile").mockResolvedValue(
      "diff --git a/old/item.txt b/new b/b/item.txt",
    );
    try {
      const calls: string[] = [];
      const result = await prepareReviewGuidelines({
        ref: "main",
        promptsDir: "/tmp/p",
        diffPath: "/tmp/p/pr.diff",
        read: async (path) => {
          calls.push(path);
          return "Global rules";
        },
      });
      expect(calls).toEqual([
        ".factory/skills/review-guidelines/SKILL.md",
        "REVIEW.md",
      ]);
      expect(result?.body).toContain("Scope: entire repository");
    } finally {
      readDiff.mockRestore();
    }
  });

  it("keeps safe ancestors when only the basename or a deeper segment is unsafe", async () => {
    const calls: string[] = [];
    await prepareReviewGuidelines({
      ref: "main",
      promptsDir: "/tmp/p",
      diffPath: "/tmp/p/pr.diff",
      selectedPaths: {
        hasChanges: true,
        paths: ["frontend/path%2Fparams.json", "assets/%2e%2e/logo.png"],
      },
      read: async (path) => {
        calls.push(path);
        return null;
      },
    });
    expect(calls).toEqual([
      ".factory/skills/review-guidelines/SKILL.md",
      "REVIEW.md",
      "assets/REVIEW.md",
      "frontend/REVIEW.md",
    ]);
  });

  it("uses Git's actual rename and copy names instead of guessing sibling paths", async () => {
    const repo = await fsPromises.mkdtemp(join(tmpdir(), "droid-scope-diff-"));
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
    try {
      git("init", "-q");
      const files: Array<[string, string]> = [
        ["old/item.txt", "rename contents"],
        ["a/café/source.txt", "copy contents"],
      ];
      for (const [name, content] of files) {
        mkdirSync(join(repo, name, ".."), { recursive: true });
        writeFileSync(join(repo, name), content);
      }
      git("add", ".");
      const base = git("write-tree").trim();
      mkdirSync(join(repo, "new b/b"), { recursive: true });
      mkdirSync(join(repo, "b/café"), { recursive: true });
      git("mv", "old/item.txt", "new b/b/item.txt");
      await fsPromises.copyFile(
        join(repo, "a/café/source.txt"),
        join(repo, "b/café/copied.txt"),
      );
      git("add", ".");
      const diff = git(
        "-c",
        "core.quotePath=true",
        "diff",
        "--cached",
        "-M",
        "-C",
        "--find-copies-harder",
        base,
      );
      expect(diff).toContain("diff --git a/old/item.txt b/new b/b/item.txt");
      expect(diff).toContain("rename to new b/b/item.txt");
      expect(diff).toContain('copy from "a/caf');
      const diffSpy = spyOn(fsPromises, "readFile").mockResolvedValue(diff);
      try {
        const calls: string[] = [];
        await prepareReviewGuidelines({
          ref: "main",
          promptsDir: "/tmp/p",
          diffPath: "/tmp/p/pr.diff",
          read: async (path) => {
            calls.push(path);
            return null;
          },
        });
        expect(calls).toEqual([
          ".factory/skills/review-guidelines/SKILL.md",
          "REVIEW.md",
          "a/REVIEW.md",
          "b/REVIEW.md",
          "new b/REVIEW.md",
          "old/REVIEW.md",
          "a/café/REVIEW.md",
          "b/café/REVIEW.md",
          "new b/b/REVIEW.md",
        ]);
        expect(calls).not.toContain("old/item.txt b/REVIEW.md");
        expect(calls).not.toContain("café/REVIEW.md");
      } finally {
        diffSpy.mockRestore();
      }
    } finally {
      await fsPromises.rm(repo, { recursive: true, force: true });
    }
  });

  it("bounds scoped lookups and skips a document over the scoped byte budget", async () => {
    const readDiff = spyOn(fsPromises, "readFile").mockResolvedValue(
      Array.from(
        { length: 100 },
        (_, i) => `diff --git a/f${i}/a.ts b/f${i}/a.ts`,
      ).join("\n"),
    );
    const calls: string[] = [];
    try {
      const result = await prepareReviewGuidelines({
        ref: "main",
        promptsDir: "/tmp/p",
        diffPath: "/tmp/p/pr.diff",
        read: async (path) => {
          calls.push(path);
          if (path === "REVIEW.md") return "文".repeat(16_384);
          return path === "f0/REVIEW.md" ? "Scoped rule" : null;
        },
      });
      expect(calls).toHaveLength(25);
      expect(result?.body).toContain("Scoped rule");
      expect(result?.body).not.toContain("文");
    } finally {
      readDiff.mockRestore();
    }
  });
});

describe("loadStoredReviewGuidelines", () => {
  it("returns nothing when Pass 1 stored none", async () => {
    expect(await loadStoredReviewGuidelines(null)).toBeUndefined();
    expect(await loadStoredReviewGuidelines(undefined)).toBeUndefined();
  });

  it("reloads the body from the stored copy", async () => {
    const readSpy = spyOn(fsPromises, "readFile").mockResolvedValue(
      "# Rules\n- one" as never,
    );

    const result = await loadStoredReviewGuidelines({
      source: ".factory/skills/review-guidelines/SKILL.md@main",
      path: "/tmp/p/review_guidelines.md",
    });

    expect(readSpy).toHaveBeenCalledWith("/tmp/p/review_guidelines.md", "utf8");
    expect(result).toEqual({
      source: ".factory/skills/review-guidelines/SKILL.md@main",
      path: "/tmp/p/review_guidelines.md",
      body: "# Rules\n- one",
    });
    readSpy.mockRestore();
  });

  it("warns and continues when the stored copy is gone", async () => {
    const readSpy = spyOn(fsPromises, "readFile").mockRejectedValue(
      new Error("ENOENT"),
    );
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});

    const result = await loadStoredReviewGuidelines({
      source: "x",
      path: "/tmp/p/missing.md",
    });

    expect(result).toBeUndefined();
    expect(warnSpy.mock.calls[0]?.[0]).toContain("ENOENT");
    readSpy.mockRestore();
    warnSpy.mockRestore();
  });
});
