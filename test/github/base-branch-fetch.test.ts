import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { git } from "../helpers/git";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

describe("the diff step's git fetches", () => {
  it("keep shell syntax in the base branch name away from any shell", () => {
    // A valid branch name: git allows ; $ ( ) ` | and & in refs.
    const base =
      "base;touch${IFS}p1;$(touch${IFS}p2)`touch${IFS}p3`|touch${IFS}p4&";
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gh-diff-"));
    dirs.push(root);
    const work = path.join(root, "work");
    fs.mkdirSync(work);
    git(work, "init", "-q", "-b", "main");
    git(work, "config", "user.email", "test@example.com");
    git(work, "config", "user.name", "Test");
    // The base branch is main's first commit, so a depth-1 clone of main has
    // neither the branch nor its commit until the diff step fetches them.
    for (const content of ["one\n", "two\n"]) {
      fs.writeFileSync(path.join(work, "app.ts"), content);
      git(work, "add", ".");
      git(work, "commit", "-qm", content.trim());
      if (content === "one\n") git(work, "branch", base);
    }
    const remote = path.join(root, "app.git");
    git(root, "clone", "-q", "--bare", work, remote);
    const checkout = path.join(root, "checkout");
    git(root, "clone", "-q", "--depth", "1", `file://${remote}`, checkout);
    const diff = spawnSync(
      "bun",
      [
        "-e",
        `const { computeAndStoreDiff } = await import(${JSON.stringify(path.join(REPO_ROOT, "src/github/data/review-artifacts.ts"))});
await computeAndStoreDiff(${JSON.stringify(base)}, ${JSON.stringify(root)}, { githubToken: "ghs_write_token" });`,
      ],
      { cwd: checkout, encoding: "utf8" },
    );
    expect(diff.status).toBe(0);
    // git diffed against the base branch, taking its name as one argument.
    expect(
      fs.readFileSync(path.join(root, "droid-prompts/pr.diff"), "utf8"),
    ).toContain("+two");
    expect(
      ["p1", "p2", "p3", "p4"].filter((name) =>
        fs.existsSync(path.join(checkout, name)),
      ),
    ).toEqual([]);
  });
});
