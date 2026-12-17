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

/** A bare origin built by `build` in a work tree, and a scratch root. */
function origin(build: (work: string) => void): { root: string; url: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gh-shallow-"));
  dirs.push(root);
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  git(work, "init", "-q", "-b", "main");
  git(work, "config", "user.email", "test@example.com");
  git(work, "config", "user.name", "Test");
  build(work);
  const remote = path.join(root, "app.git");
  git(root, "clone", "-q", "--bare", work, remote);
  return { root, url: `file://${remote}` };
}

function diffStep(checkout: string, root: string) {
  const run = spawnSync(
    "bun",
    [
      "-e",
      `const { computeAndStoreDiff } = await import(${JSON.stringify(path.join(REPO_ROOT, "src/github/data/review-artifacts.ts"))});
await computeAndStoreDiff("main", ${JSON.stringify(root)});`,
    ],
    { cwd: checkout, encoding: "utf8" },
  );
  return {
    status: run.status,
    stdout: run.stdout,
    diff: fs.readFileSync(path.join(root, "droid-prompts/pr.diff"), "utf8"),
    shallow: git(checkout, "rev-parse", "--is-shallow-repository"),
  };
}

describe("the diff step in a shallow clone", () => {
  it("keeps a clone that already holds the merge base shallow and fetches nothing", () => {
    // main moves on after feature branches off, as a PR's base does.
    const { root, url } = origin((work) => {
      commit(work, "a.ts", "1\n");
      commit(work, "a.ts", "2\n");
      git(work, "checkout", "-qb", "feature");
      commit(work, "f.ts", "feature 1\n");
      commit(work, "f.ts", "feature 2\n");
      git(work, "checkout", "-q", "main");
      for (const n of [3, 4, 5]) commit(work, "a.ts", `${n}\n`);
    });
    // One fetch of both tips, as deep as the longer side plus the merge base.
    const checkout = path.join(root, "checkout");
    git(root, "init", "-q", checkout);
    git(checkout, "remote", "add", "origin", url);
    git(
      checkout,
      "fetch",
      "-q",
      "--depth=4",
      "origin",
      "refs/heads/main:refs/remotes/origin/main",
      "refs/heads/feature:refs/remotes/origin/feature",
    );
    git(checkout, "checkout", "-q", "--detach", "origin/feature");
    // Fetching would fail, so a fetch would show as a failed diff step.
    git(
      checkout,
      "remote",
      "set-url",
      "origin",
      path.join(root, "missing.git"),
    );

    const result = diffStep(checkout, root);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("skipping unshallow");
    expect(result.shallow).toBe("true");
    expect(result.diff).toContain("+feature 2");
    expect(result.diff).not.toContain("a.ts");
  });

  it("unshallows actions/checkout's depth-1 clone, as before", () => {
    const { root, url } = origin((work) => {
      commit(work, "a.ts", "1\n");
      git(work, "checkout", "-qb", "feature");
      commit(work, "f.ts", "feature\n");
      git(work, "checkout", "-q", "main");
      commit(work, "a.ts", "2\n");
    });
    const checkout = path.join(root, "checkout");
    git(root, "clone", "-q", "--depth", "1", "-b", "feature", url, checkout);

    const result = diffStep(checkout, root);

    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain("skipping unshallow");
    expect(result.stdout).toContain("Unshallowed repository");
    expect(result.shallow).toBe("false");
    expect(result.diff).toContain("+feature");
    expect(result.diff).not.toContain("a.ts");
  });

  it("unshallows when a shallow boundary hides a newer common ancestor", () => {
    // feature reaches y in two steps, but reaches x, the true merge base,
    // only through a long chain that a depth-3 fetch cuts. main reaches x in
    // one step, so x is in the clone, but git would answer y.
    const { root, url } = origin((work) => {
      const y = commit(work, "a.ts", "y\n");
      commit(work, "a.ts", "x\n");
      git(work, "checkout", "-qb", "long");
      for (const n of [1, 2, 3, 4]) commit(work, "q.ts", `q${n}\n`);
      git(work, "checkout", "-qb", "feature", y);
      commit(work, "p.ts", "p1\n");
      git(work, "merge", "-q", "--no-edit", "long");
      git(work, "checkout", "-q", "main");
      commit(work, "a.ts", "main moved\n");
    });
    const checkout = path.join(root, "checkout");
    git(root, "init", "-q", checkout);
    git(checkout, "remote", "add", "origin", url);
    git(
      checkout,
      "fetch",
      "-q",
      "--depth=3",
      "origin",
      "refs/heads/main:refs/remotes/origin/main",
      "refs/heads/feature:refs/remotes/origin/feature",
    );
    git(checkout, "checkout", "-q", "--detach", "origin/feature");
    const x = git(checkout, "rev-parse", "origin/main~1");
    const shallowMergeBase = git(checkout, "merge-base", "HEAD", "origin/main");
    // The clone is the case this guards: git's shallow answer is not x.
    expect(shallowMergeBase).not.toBe(x);

    const result = diffStep(checkout, root);

    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain("skipping unshallow");
    expect(result.shallow).toBe("false");
    // Diffed from x: main's own change to a.ts is not in the PR's diff.
    expect(result.diff).not.toContain("a.ts");
    expect(result.diff).toContain("+p1");
  });
});
