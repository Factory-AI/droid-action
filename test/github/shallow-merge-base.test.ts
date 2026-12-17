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

/** One fetch of both tips `depth` deep, with the PR's head checked out. */
function shallowCheckout(root: string, url: string, depth: number): string {
  const checkout = path.join(root, "checkout");
  git(root, "init", "-q", checkout);
  git(checkout, "remote", "add", "origin", url);
  git(
    checkout,
    "fetch",
    "-q",
    `--depth=${depth}`,
    "origin",
    "refs/heads/main:refs/remotes/origin/main",
    "refs/heads/feature:refs/remotes/origin/feature",
  );
  git(checkout, "checkout", "-q", "--detach", "origin/feature");
  return checkout;
}

function diffStep(
  checkout: string,
  root: string,
  options: { baseSha?: string; incrementalBaseSha?: string } = {},
) {
  const run = spawnSync(
    "bun",
    [
      "-e",
      `const { computeAndStoreDiff } = await import(${JSON.stringify(path.join(REPO_ROOT, "src/github/data/review-artifacts.ts"))});
await computeAndStoreDiff("main", ${JSON.stringify(root)}, ${JSON.stringify(options)});`,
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
    const checkout = shallowCheckout(root, url, 4);
    const baseSha = git(checkout, "rev-parse", "origin/main");
    // Fetching would fail, so a fetch would show as a failed diff step.
    git(
      checkout,
      "remote",
      "set-url",
      "origin",
      path.join(root, "missing.git"),
    );

    const result = diffStep(checkout, root, { baseSha });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("skipping unshallow");
    expect(result.shallow).toBe("true");
    expect(result.diff).toContain("+feature 2");
    expect(result.diff).not.toContain("a.ts");
  });

  it("unshallows actions/checkout's depth-1 clone, as before", () => {
    let baseSha = "";
    const { root, url } = origin((work) => {
      commit(work, "a.ts", "1\n");
      git(work, "checkout", "-qb", "feature");
      commit(work, "f.ts", "feature\n");
      git(work, "checkout", "-q", "main");
      baseSha = commit(work, "a.ts", "2\n");
    });
    const checkout = path.join(root, "checkout");
    git(root, "clone", "-q", "--depth", "1", "-b", "feature", url, checkout);

    const result = diffStep(checkout, root, { baseSha });

    expect(result.status).toBe(0);
    // A single-branch clone has no origin/<base>, so the check declines.
    expect(result.stdout).toContain(
      "git rev-parse --verify refs/remotes/origin/main^{commit} exited 128",
    );
    expect(result.stdout).not.toContain("skipping unshallow");
    expect(result.stdout).toContain("Unshallowed repository");
    expect(result.shallow).toBe("false");
    expect(result.diff).toContain("+feature");
    expect(result.diff).not.toContain("a.ts");
  });

  it("unshallows when the fetched depth misses the merge base", () => {
    const { root, url } = origin((work) => {
      commit(work, "a.ts", "0\n");
      git(work, "checkout", "-qb", "feature");
      for (const n of [1, 2, 3]) commit(work, "f.ts", `feature ${n}\n`);
      git(work, "checkout", "-q", "main");
      for (const n of [1, 2, 3]) commit(work, "a.ts", `${n}\n`);
    });
    const checkout = shallowCheckout(root, url, 1);

    const result = diffStep(checkout, root, {
      baseSha: git(checkout, "rev-parse", "origin/main"),
    });

    expect(result.status).toBe(0);
    // merge-base prints nothing when the clone holds no common commit.
    expect(result.stdout).toContain(
      "(git merge-base HEAD refs/remotes/origin/main exited 1)",
    );
    expect(result.shallow).toBe("false");
    expect(result.diff).toContain("+feature 3");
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
    const checkout = shallowCheckout(root, url, 3);
    const x = git(checkout, "rev-parse", "origin/main~1");
    const shallowMergeBase = git(checkout, "merge-base", "HEAD", "origin/main");
    // The clone is the case this guards: git's shallow answer is not x.
    expect(shallowMergeBase).not.toBe(x);

    const result = diffStep(checkout, root, {
      baseSha: git(checkout, "rev-parse", "origin/main"),
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("a shallow boundary at");
    expect(result.shallow).toBe("false");
    // Diffed from x: main's own change to a.ts is not in the PR's diff.
    expect(result.diff).not.toContain("a.ts");
    expect(result.diff).toContain("+p1");
  });
  it("fetches when origin/<base> is not at the PR's base commit", () => {
    // feature merges main after main moved, so a stale origin/main would put
    // main's own changes into the PR's diff.
    let stale = "";
    const { root, url } = origin((work) => {
      commit(work, "a.ts", "0\n");
      commit(work, "a.ts", "1\n");
      stale = commit(work, "a.ts", "2\n");
      git(work, "checkout", "-qb", "feature");
      commit(work, "f.ts", "feature\n");
      git(work, "checkout", "-q", "main");
      commit(work, "a.ts", "3\n");
      commit(work, "a.ts", "4\n");
      git(work, "checkout", "-q", "feature");
      git(work, "merge", "-q", "--no-edit", "main");
    });
    const checkout = shallowCheckout(root, url, 4);
    const baseSha = git(checkout, "rev-parse", "origin/main");
    git(checkout, "update-ref", "refs/remotes/origin/main", stale);

    const result = diffStep(checkout, root, { baseSha });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`not the PR's base ${baseSha}`);
    expect(result.stdout).not.toContain("skipping unshallow");
    expect(result.diff).toContain("+feature");
    expect(result.diff).not.toContain("a.ts");
  });

  it("fetches when the previously reviewed commit is not in the clone", () => {
    let reviewed = "";
    const { root, url } = origin((work) => {
      reviewed = commit(work, "a.ts", "0\n");
      for (const n of [1, 2, 3]) commit(work, "a.ts", `${n}\n`);
      git(work, "checkout", "-qb", "feature");
      commit(work, "f.ts", "feature\n");
      git(work, "checkout", "-q", "main");
      commit(work, "a.ts", "4\n");
    });
    const checkout = shallowCheckout(root, url, 2);
    const baseSha = git(checkout, "rev-parse", "origin/main");

    const result = diffStep(checkout, root, {
      baseSha,
      incrementalBaseSha: reviewed,
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      `lacks the previously reviewed commit ${reviewed}`,
    );
    expect(result.stdout).not.toContain(
      "previous reviewed commit is unavailable",
    );
    expect(result.shallow).toBe("false");
  });

  it("stays incremental when the previously reviewed commit is in the clone", () => {
    let reviewed = "";
    const { root, url } = origin((work) => {
      for (const n of [1, 2, 3]) commit(work, "a.ts", `${n}\n`);
      git(work, "checkout", "-qb", "feature");
      reviewed = commit(work, "f.ts", "feature 1\n");
      commit(work, "f.ts", "feature 2\n");
      git(work, "checkout", "-q", "main");
      commit(work, "a.ts", "4\n");
    });
    const checkout = shallowCheckout(root, url, 3);
    git(
      checkout,
      "remote",
      "set-url",
      "origin",
      path.join(root, "missing.git"),
    );

    const result = diffStep(checkout, root, {
      baseSha: git(checkout, "rev-parse", "origin/main"),
      incrementalBaseSha: reviewed,
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("skipping unshallow");
    expect(result.shallow).toBe("true");
    // Diffed from the reviewed commit, not from the merge base.
    expect(result.diff).toContain("-feature 1");
    expect(result.diff).toContain("+feature 2");
    expect(result.diff).not.toContain("new file mode");
  });
});
