import { describe, expect, it } from "bun:test";
import {
  changedOwnPaths,
  importStem,
  importsModule,
  parseDiffFootprints,
  scanInterdiff,
} from "../../../src/core/autoapprove/incremental";

const diffAt = (start: number, context: string) =>
  [
    "diff --git a/src/a.ts b/src/a.ts",
    "index 1111111..2222222 100644",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    `@@ -${start},2 +${start},2 @@ function outer() {`,
    ` ${context}`,
    "-  return 1;",
    "+  return 2;",
    "",
  ].join("\n");

describe("parseDiffFootprints", () => {
  it("keeps a change's footprint when only the base moved it, and changes it when its lines did", () => {
    const prior = parseDiffFootprints(diffAt(10, "const a = 1;"));
    expect(
      changedOwnPaths(prior, parseDiffFootprints(diffAt(10, "const a = 1;"))),
    ).toEqual([]);
    // The base did not change the file, so the same lines elsewhere are the
    // author's edit moved: two functions that both returned 1, the first
    // changed at the prior head and the second at this one.
    expect(
      changedOwnPaths(prior, parseDiffFootprints(diffAt(40, "const b = 1;"))),
    ).toEqual([{ path: "src/a.ts", change: "changed" }]);
    expect(
      changedOwnPaths(
        prior,
        parseDiffFootprints(
          diffAt(10, "const a = 1;").replace("+  return 2;", "+  return 3;"),
        ),
      ),
    ).toEqual([{ path: "src/a.ts", change: "changed" }]);
    expect(
      changedOwnPaths(
        prior,
        parseDiffFootprints(diffAt(40, "x")),
        new Set(["src/a.ts"]),
      ),
    ).toEqual([{ path: "src/a.ts", change: "base_changed" }]);
  });

  it("tells a change that gained or lost its final newline apart, even where the base moved", () => {
    const withoutNewline = diffAt(10, "x").replace(
      "+  return 2;\n",
      "+  return 2;\n\\ No newline at end of file\n",
    );
    expect(
      changedOwnPaths(
        parseDiffFootprints(withoutNewline),
        parseDiffFootprints(diffAt(40, "x")),
        new Set(["src/a.ts"]),
      ),
    ).toEqual([{ path: "src/a.ts", change: "changed" }]);
  });

  it("reads rename paths as repository paths, so a directory named a/ keeps its name", () => {
    const renamed = [
      "diff --git a/a/old.ts b/a/new.ts",
      "similarity index 100%",
      "rename from a/old.ts",
      "rename to a/new.ts",
      "",
    ].join("\n");
    expect(changedOwnPaths(new Map(), parseDiffFootprints(renamed))).toEqual([
      { path: "a/new.ts", previousPaths: ["a/old.ts"], change: "added_to_pr" },
    ]);
  });

  it("keeps the source of a rename the author undid, so the inter-diff shows it restored", () => {
    const renamed = [
      "diff --git a/old.ts b/new.ts",
      "similarity index 100%",
      "rename from old.ts",
      "rename to new.ts",
      "",
    ].join("\n");
    expect(changedOwnPaths(parseDiffFootprints(renamed), new Map())).toEqual([
      { path: "new.ts", previousPaths: ["old.ts"], change: "removed_from_pr" },
    ]);
  });

  it("keys a file by its real path when git quotes or pads it", () => {
    // What `git diff` prints for "p q.ts" (a tab after a spaced path) and
    // "ü.ts" (octal-quoted under the default core.quotePath).
    const diff = [
      "diff --git a/p q.ts b/p q.ts",
      "index 587be6b..975fbec 100644",
      "--- a/p q.ts\t",
      "+++ b/p q.ts\t",
      "@@ -1 +1 @@",
      "-x",
      "+y",
      'diff --git "a/\\303\\274.ts" "b/\\303\\274.ts"',
      "index 7898192..6178079 100644",
      '--- "a/\\303\\274.ts"',
      '+++ "b/\\303\\274.ts"',
      "@@ -1 +1 @@",
      "-a",
      "+b",
      "",
    ].join("\n");
    expect([...parseDiffFootprints(diff).keys()]).toEqual(["p q.ts", "ü.ts"]);
    expect([...scanInterdiff(diff).keys()]).toEqual(["p q.ts", "ü.ts"]);
  });

  it("keeps both rename sources when an equal-content rename changes its source path", () => {
    const fromOld = [
      "diff --git a/old.ts b/new.ts",
      "similarity index 100%",
      "rename from old.ts",
      "rename to new.ts",
      "",
    ].join("\n");
    const fromAlt = [
      "diff --git a/alt.ts b/new.ts",
      "similarity index 100%",
      "rename from alt.ts",
      "rename to new.ts",
      "",
    ].join("\n");
    expect(
      changedOwnPaths(
        parseDiffFootprints(fromOld),
        parseDiffFootprints(fromAlt),
      ),
    ).toEqual([
      {
        path: "new.ts",
        previousPaths: ["alt.ts", "old.ts"],
        change: "changed",
      },
    ]);
  });

  it("counts hunk lines starting with +++ or --- as changed lines in scanInterdiff", () => {
    const diff = [
      "diff --git a/counter.ts b/counter.ts",
      "index 1111111..2222222 100644",
      "--- a/counter.ts",
      "+++ b/counter.ts",
      "@@ -1,2 +1,2 @@ function tick() {",
      "---count;",
      "+++count;",
      "",
    ].join("\n");
    expect(scanInterdiff(diff).get("counter.ts")).toEqual({
      symbols: ["tick"],
      contractLines: 0,
      lines: 2,
    });
  });

  it("tells files that joined or left the pull request apart, keyed by their new path", () => {
    const renamed = [
      "diff --git a/old.ts b/new.ts",
      "similarity index 90%",
      "rename from old.ts",
      "rename to new.ts",
      "",
    ].join("\n");
    const binary = [
      "diff --git a/logo.png b/logo.png",
      "index 3333333..4444444 100644",
      "Binary files a/logo.png and b/logo.png differ",
      "",
    ].join("\n");
    const otherBinary = binary.replace("4444444", "5555555");
    expect(
      changedOwnPaths(
        parseDiffFootprints(binary + diffAt(1, "x")),
        parseDiffFootprints(otherBinary + renamed),
      ),
    ).toEqual([
      { path: "logo.png", change: "changed" },
      { path: "new.ts", previousPaths: ["old.ts"], change: "added_to_pr" },
      { path: "src/a.ts", change: "removed_from_pr" },
    ]);
  });
});

describe("importsModule", () => {
  it("resolves relative specifiers against the importer and matches aliases by their last two segments", () => {
    const stem = importStem("apps/x/src/features/pr-risk/carry.ts");
    expect(stem).toBe("apps/x/src/features/pr-risk/carry");
    if (!stem) throw new Error("no stem");
    expect(
      importsModule("apps/x/src/features/pr-risk/begin.ts", "./carry", stem),
    ).toBe(true);
    expect(importsModule("apps/x/src/other/begin.ts", "./carry", stem)).toBe(
      false,
    );
    expect(
      importsModule("apps/x/src/a.ts", "@/features/pr-risk/carry.js", stem),
    ).toBe(true);
    expect(
      importsModule("apps/x/src/a.ts", "@/features/other/carry", stem),
    ).toBe(false);
    expect(importStem("src/lib/index.ts")).toBe("src/lib");
    expect(importsModule("src/main.ts", "./lib", "src/lib")).toBe(true);
    expect(importStem("README.md")).toBeNull();
    // A root index is named like any other: by `./index`, or by `.`.
    const root = importStem("index.ts");
    if (!root) throw new Error("no stem");
    expect(importsModule("main.ts", "./index", root)).toBe(true);
    expect(importsModule("main.ts", ".", root)).toBe(true);
    expect(importsModule("main.ts", "./", root)).toBe(true);
    expect(importsModule("src/main.ts", "../", root)).toBe(true);
    expect(importsModule("src/sub/main.ts", "../", "src")).toBe(true);
    expect(importsModule("src/main.ts", "./index", root)).toBe(false);
  });
});
