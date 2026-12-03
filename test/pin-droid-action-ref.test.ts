import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import * as path from "path";
import {
  FULL_SHA,
  PIN_SITES,
  checkRelease,
  currentPin,
  setPin,
} from "../scripts/pin-droid-action-ref";

const ROOT = path.resolve(import.meta.dir, "..");

function git(cwd: string, ...args: string[]): string {
  const run = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.email=test@example.com",
      "-c",
      "user.name=test",
      "-C",
      cwd,
      ...args,
    ],
    { stderr: "pipe" },
  );
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  return run.stdout.toString().trim();
}

describe("default droid_action_ref", () => {
  it("is the same full commit SHA at every site", () => {
    expect(currentPin(ROOT)).toMatch(FULL_SHA);
  });

  it("covers every file that fetches droid-action", () => {
    const fetches = git(ROOT, "ls-files")
      .split("\n")
      .filter((f) => !f.startsWith("test/"))
      .filter((f) => {
        try {
          return /git -C \S+ fetch (?:--quiet )?--depth 1 /.test(
            readFileSync(path.join(ROOT, f), "utf8"),
          );
        } catch {
          return false;
        }
      });
    expect(fetches.sort()).toEqual(PIN_SITES.map((s) => s.file).sort());
  });
});

describe("release pin check", () => {
  let repo: string;
  let base: string;

  // Like a release: commit the code, then pin that commit.
  function commitAll(message: string): string {
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", message);
    return git(repo, "rev-parse", "HEAD");
  }

  beforeAll(() => {
    repo = mkdtempSync(path.join(tmpdir(), "droid-action-pin-"));
    git(repo, "init", "-q", "-b", "dev");
    for (const { file } of PIN_SITES) {
      mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
      copyFileSync(path.join(ROOT, file), path.join(repo, file));
    }
    writeFileSync(path.join(repo, "code.ts"), "one\n");
    base = commitAll("code");
  });

  afterAll(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  function branchFrom(commit: string) {
    git(repo, "checkout", "-q", "--detach", commit);
  }

  it("passes when only the pin changed after the pinned commit", () => {
    branchFrom(base);
    setPin(repo, base);
    commitAll("pin");
    expect(checkRelease(repo)).toEqual([]);
  });

  it("fails when code changed after the pinned commit", () => {
    branchFrom(base);
    setPin(repo, base);
    commitAll("pin");
    writeFileSync(path.join(repo, "code.ts"), "two\n");
    commitAll("more code");
    expect(checkRelease(repo)).toEqual([
      `code.ts changed after the pinned commit ${base}`,
    ]);
  });

  it("fails when a pin site changed beyond the pin", () => {
    branchFrom(base);
    setPin(repo, base);
    const file = path.join(repo, "templates/droid-review.yml");
    writeFileSync(file, readFileSync(file, "utf8") + "# edited\n");
    commitAll("pin and edit");
    expect(checkRelease(repo)).toEqual([
      `templates/droid-review.yml changed after the pinned commit ${base} beyond the pin`,
    ]);
  });

  it("fails when the pinned commit is not an ancestor", () => {
    branchFrom(base);
    writeFileSync(path.join(repo, "code.ts"), "side\n");
    const side = commitAll("side branch");
    branchFrom(base);
    setPin(repo, side);
    commitAll("pin a commit from another branch");
    expect(checkRelease(repo)).toEqual([
      `pinned commit ${side} is not an ancestor of HEAD`,
    ]);
  });

  it("fails when the sites disagree", () => {
    branchFrom(base);
    setPin(repo, base);
    const file = path.join(repo, "bitbucket/examples/Jenkinsfile");
    writeFileSync(file, readFileSync(file, "utf8").replace(base, "main"));
    commitAll("one site on main");
    const [problem] = checkRelease(repo);
    expect(problem).toContain("must all be the same full commit SHA");
    expect(problem).toContain("bitbucket/examples/Jenkinsfile: main");
  });
});
