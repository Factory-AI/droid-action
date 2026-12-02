import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildReviewDiffNavigation } from "../../../src/core/review/artifacts/diff-navigation";

const changed = (path: string) =>
  `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+new\n`;

describe("buildReviewDiffNavigation", () => {
  for (const kind of ["mode-only", "rename-only", "binary"]) {
    it(`falls back for a real Git ${kind} header with ambiguous unquoted ' b/' paths`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "navigation-git-"));
      const git = (...args: string[]) => {
        const result = spawnSync("git", ["-C", dir, ...args], {
          encoding: "utf8",
        });
        if (result.status !== 0) throw new Error("Fixture Git command failed");
        return result.stdout;
      };
      try {
        git("init", "-q");
        const odd = "old b/file.ts";
        await mkdir(dirname(join(dir, odd)), { recursive: true });
        await writeFile(
          join(dir, odd),
          kind === "binary" ? "\0old" : "fixture\n",
        );
        await writeFile(join(dir, "ordinary.ts"), "old\n");
        git("add", "--all");
        const tree = git("write-tree").trim();
        await writeFile(join(dir, "ordinary.ts"), "new\n");
        if (kind === "rename-only") {
          await mkdir(join(dir, "new b"), { recursive: true });
          await rename(join(dir, odd), join(dir, "new b/file.ts"));
        } else if (kind === "binary") {
          await writeFile(join(dir, odd), "\0new");
        }
        git("add", "--all");
        if (kind === "mode-only") git("update-index", "--chmod=+x", "--", odd);
        const diff = git(
          "diff",
          "--cached",
          "--binary",
          "--find-renames=100%",
          tree,
        );
        expect(diff).toContain("diff --git a/old b/file.ts b/");
        expect(buildReviewDiffNavigation(diff)).toBeUndefined();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }

  it("retains quoted paths containing the apparent unquoted separator", () => {
    const diff =
      'diff --git "a/old b/file.ts" "b/old b/file.ts"\nold mode 100644\nnew mode 100755\n' +
      changed("ordinary.ts");
    const result = buildReviewDiffNavigation(diff);
    expect(result?.ranges[0]?.oldPath).toBe("old b/file.ts");
    expect(result?.ranges[0]?.newPath).toBe("old b/file.ts");
  });

  it("bounds serialized hint UTF-8 bytes at exactly 16 KiB, not UTF-16 characters", () => {
    const rows: {
      oldPath: string;
      newPath: string;
      startLine: number;
      lineCount: number;
    }[] = [];
    for (let i = 0; ; i++) {
      const path = `src/public-${i}.ts`;
      const row = {
        oldPath: path,
        newPath: path,
        startLine: i * 6 + 1,
        lineCount: 6,
      };
      if (
        Buffer.byteLength(JSON.stringify({ ranges: [...rows, row] }, null, 2)) >
        16384
      )
        break;
      rows.push(row);
    }
    const last = rows.at(-1);
    if (!last) throw new Error("Expected fixture rows");
    const remaining =
      16384 - Buffer.byteLength(JSON.stringify({ ranges: rows }, null, 2));
    const original = last.oldPath;
    last.oldPath +=
      "é".repeat(Math.floor(remaining / 2)) + (remaining % 2 ? "x" : "");
    const make = () =>
      rows
        .map((row) =>
          changed(row.newPath).replaceAll(
            `a/${row.newPath}`,
            `a/${row.oldPath}`,
          ),
        )
        .join("");
    const accepted = buildReviewDiffNavigation(make());
    expect(accepted).toBeDefined();
    expect(Buffer.byteLength(JSON.stringify(accepted, null, 2))).toBe(16384);
    expect(JSON.stringify(accepted, null, 2).length).toBeLessThan(16384);
    last.oldPath += "x";
    expect(Buffer.byteLength(JSON.stringify({ ranges: rows }, null, 2))).toBe(
      16385,
    );
    expect(buildReviewDiffNavigation(make())).toBeUndefined();
    expect(last.oldPath.startsWith(original)).toBe(true);
  });

  it("locates exact complete blocks, with no gaps, overlap, deduplication or body changes", () => {
    const blocks = [
      changed("src/a.ts").replace("+new\n", "+diff --git a/body b/body\n"),
      "diff --git a/old.ts b/new.ts\nsimilarity index 100%\nrename from old.ts\nrename to new.ts\n",
      "diff --git a/gone.ts b/gone.ts\ndeleted file mode 100644\n--- a/gone.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-removed\n",
      "diff --git a/new.ts b/new.ts\nnew file mode 100644\n--- /dev/null\n+++ b/new.ts\n@@ -0,0 +1 @@\n+added\n",
      'diff --git "a/a\\040b.ts" "b/a\\040b.ts"\nold mode 100644\nnew mode 100755\n',
      "diff --git a/image.png b/image.png\nBinary files a/image.png and b/image.png differ\n",
      'diff --git "a/a\\t\\\"b\\303\\251.ts" "b/a\\t\\\"b\\303\\251.ts"\nold mode 100644\nnew mode 100755\n',
      "diff --git a/blob.bin b/blob.bin\nGIT binary patch\nliteral 3\nKcmZQzU|?Vb0000\n\n",
      changed("src/a.ts"),
    ];
    for (const ending of ["\n", "\r\n"]) {
      for (const terminalNewline of [true, false]) {
        const originals = blocks.map((block, i) =>
          (i === blocks.length - 1 && !terminalNewline
            ? block.slice(0, -1)
            : block
          ).replaceAll("\n", ending),
        );
        const diff = originals.join("");
        const navigation = buildReviewDiffNavigation(diff);
        expect(navigation?.ranges).toHaveLength(blocks.length);
        if (!navigation) throw new Error("Expected complete navigation");
        const lines = diff.split("\n");
        for (const [i, range] of navigation.ranges.entries()) {
          const extracted = lines
            .slice(range.startLine - 1, range.startLine - 1 + range.lineCount)
            .join("\n");
          const expected = originals[i]!;
          expect(extracted).toBe(
            expected.endsWith("\n") ? expected.slice(0, -1) : expected,
          );
          if (i > 0) {
            const previous = navigation.ranges[i - 1]!;
            expect(range.startLine).toBe(
              previous.startLine + previous.lineCount,
            );
          }
        }
        expect(navigation.ranges[2]?.newPath).toBeNull();
        expect(navigation.ranges[3]?.oldPath).toBeNull();
        expect(navigation.ranges[4]?.newPath).toBe("a b.ts");
        expect(navigation.ranges[6]?.newPath).toBe('a\t"bé.ts');
        expect(navigation.ranges[8]?.newPath).toBe("src/a.ts");
      }
    }
  });

  it("falls back entirely for empty, single-file, headerless, combined or unknown headers", () => {
    for (const diff of [
      "",
      changed("a.ts"),
      "--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n",
      `unrecognized preamble\n${changed("a.ts")}${changed("b.ts")}`,
      `${changed("a.ts")}diff --cc other.ts\n@@@ combined @@@\n`,
      `${changed("a.ts")}diff --git broken\n+data\n`,
      `${changed("a.ts")}diff --git a/b.ts "b/unfinished\n+data\n`,
      `${changed("a.ts")}diff --git a/b.ts b/b.ts\n--- a/b.ts\n+++ "b/unfinished\n`,
    ])
      expect(buildReviewDiffNavigation(diff)).toBeUndefined();
  });

  it("falls back to the untouched full diff when large-file-count navigation exceeds its budget", () => {
    const blocks = Array.from({ length: 3000 }, (_, i) =>
      changed(`src/module-${i}.ts`).replace(
        "+new\n",
        "+diff --git a/not-a-file b/not-a-file\n",
      ),
    );
    const diff = blocks.join("");
    const result = buildReviewDiffNavigation(diff);
    expect(result).toBeUndefined();
    expect(diff.split("\n").length - 1).toBe(18000);
  });
});
