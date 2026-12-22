import { describe, expect, it } from "bun:test";
import { withoutIgnoredFiles } from "../../src/bitbucket/data/review-artifacts";

const docs = (p: string) => p.startsWith("docs/");

describe("withoutIgnoredFiles", () => {
  it.each(["\u2028", "\u2029"])(
    "preserves a hunk after an embedded separator %s",
    (separator) => {
      const name = `src/name${separator}diff --git a/docs/a b/docs/a`;
      const diff = `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-old\n+new\n`;
      expect(withoutIgnoredFiles(diff, docs)).toEqual({ diff, skipped: [] });
    },
  );

  it.each(["rename", "copy"])(
    "prefers the explicit %s destination with a b/ separator",
    (kind) => {
      const patch = `diff --git a/src/a b/docs/release b/new.txt\nsimilarity index 100%\n${kind} from src/a\n${kind} to docs/release b/new.txt\n`;
      expect(withoutIgnoredFiles(patch, docs)).toEqual({
        diff: "",
        skipped: ["docs/release b/new.txt"],
      });
    },
  );
  it("drops a mode-only change by its full path when the path contains ' b/'", () => {
    const ignored =
      "diff --git a/docs/a b/f b/docs/a b/f\nold mode 100644\nnew mode 100755\n";
    const kept =
      "diff --git a/src/x.ts b/src/x.ts\nold mode 100644\nnew mode 100755\n";
    expect(withoutIgnoredFiles(ignored + kept, docs)).toEqual({
      diff: kept,
      skipped: ["docs/a b/f"],
    });
  });

  it("judges a pure rename by its new path", () => {
    const out =
      "diff --git a/docs/x.md b/src/x.md\nsimilarity index 100%\nrename from docs/x.md\nrename to src/x.md\n";
    const into =
      "diff --git a/src/y.md b/docs/y.md\nsimilarity index 100%\nrename from src/y.md\nrename to docs/y.md\n";
    expect(withoutIgnoredFiles(out + into, docs)).toEqual({
      diff: out,
      skipped: ["docs/y.md"],
    });
  });
});
