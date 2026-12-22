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

function commit(work: string, file: string, content: string): string {
  fs.writeFileSync(path.join(work, file), content);
  git(work, "add", ".");
  git(work, "commit", "-qm", `${file}: ${content.trim()}`);
  return git(work, "rev-parse", "HEAD");
}

/**
 * A full clone of a PR whose branch was reviewed at `reviewed`, then moved
 * on with `update`. `origin/main` and the checked-out head are as the diff
 * step finds them on a runner.
 */
function pullRequest(update: (work: string) => void) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gh-incremental-"));
  dirs.push(root);
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  git(work, "init", "-q", "-b", "main");
  git(work, "config", "user.email", "test@example.com");
  git(work, "config", "user.name", "Test");
  commit(work, "app.ts", "app 1\n");
  git(work, "checkout", "-qb", "feature");
  const reviewed = commit(work, "feature.ts", "feature 1\n");
  update(work);
  const checkout = path.join(root, "checkout");
  git(root, "clone", "-q", "--no-local", work, checkout);
  git(checkout, "checkout", "-q", "--detach", "origin/feature");
  return { root, checkout, reviewed };
}

function diffStep(root: string, checkout: string, incrementalBaseSha: string) {
  const run = spawnSync(
    "bun",
    [
      "-e",
      `const { computeAndStoreDiff } = await import(${JSON.stringify(path.join(REPO_ROOT, "src/github/data/review-artifacts.ts"))});
let selected;
await computeAndStoreDiff("main", ${JSON.stringify(root)}, {
  incrementalBaseSha: ${JSON.stringify(incrementalBaseSha)},
  onRangeSelected: (base, incremental) => { selected = { base, incremental }; },
});
console.log("SELECTED " + JSON.stringify(selected));`,
    ],
    { cwd: checkout, encoding: "utf8" },
  );
  const selected = /SELECTED (.*)/.exec(run.stdout)?.[1];
  return {
    status: run.status,
    stdout: run.stdout,
    selected: selected
      ? (JSON.parse(selected) as { base: string; incremental: boolean })
      : undefined,
    diff: fs.readFileSync(path.join(root, "droid-prompts/pr.diff"), "utf8"),
  };
}

describe("incremental review after the PR picks up base-branch commits", () => {
  it("reviews the full PR, not upstream code, after the base branch is merged in", () => {
    const { root, checkout, reviewed } = pullRequest((work) => {
      git(work, "checkout", "-q", "main");
      commit(work, "upstream.ts", "someone else's change\n");
      git(work, "checkout", "-q", "feature");
      // GitHub's "Update branch" button.
      git(work, "merge", "-q", "--no-edit", "main");
      commit(work, "feature.ts", "feature 2\n");
    });

    const result = diffStep(root, checkout, reviewed);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("The merge base with main moved");
    expect(result.selected?.incremental).toBe(false);
    expect(result.diff).toContain("+feature 2");
    expect(result.diff).not.toContain("upstream.ts");
    expect(result.diff).not.toContain("someone else's change");
  });

  it("reviews the full PR after the branch is rebased onto a newer base", () => {
    const { root, checkout, reviewed } = pullRequest((work) => {
      git(work, "checkout", "-q", "main");
      commit(work, "upstream.ts", "someone else's change\n");
      git(work, "checkout", "-q", "feature");
      git(work, "rebase", "-q", "main");
      commit(work, "feature.ts", "feature 2\n");
    });
    // The pre-rebase head is still reachable in this clone, as it is when
    // the runner has fetched it before.
    git(checkout, "fetch", "-q", "origin", `${reviewed}`);

    const result = diffStep(root, checkout, reviewed);

    expect(result.status).toBe(0);
    expect(result.selected?.incremental).toBe(false);
    expect(result.diff).not.toContain("upstream.ts");
  });

  it("keeps the incremental range when the PR only added commits", () => {
    const { root, checkout, reviewed } = pullRequest((work) => {
      git(work, "checkout", "-q", "main");
      // The base moves on without the PR merging it.
      commit(work, "upstream.ts", "someone else's change\n");
      git(work, "checkout", "-q", "feature");
      commit(work, "feature.ts", "feature 2\n");
    });

    const result = diffStep(root, checkout, reviewed);

    expect(result.status).toBe(0);
    expect(result.selected).toEqual({ base: reviewed, incremental: true });
    expect(result.diff).toContain("-feature 1");
    expect(result.diff).toContain("+feature 2");
    expect(result.diff).not.toContain("upstream.ts");
  });
});
