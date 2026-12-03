import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import * as path from "path";
import { currentPin } from "../scripts/pin-droid-action-ref";

// Every template fetches droid-action with the same five commands. Run them,
// as written in each file, against a local repository standing in for the
// clone URL.

const ROOT = path.resolve(import.meta.dir, "..");
const UPSTREAM = "https://github.com/Factory-AI/droid-action.git";
const TEMPLATES = [
  "templates/droid-review.yml",
  "azure-devops/droid-review.yml",
  "bitbucket/pipelines/bitbucket-pipelines.yml",
  "bitbucket/pipelines/shared-pipeline.yml",
  "bitbucket/examples/Jenkinsfile",
  "bitbucket/examples/bamboo-specs.yml",
];

function fetchCommands(file: string): string[] {
  const lines = readFileSync(path.join(ROOT, file), "utf8")
    .split("\n")
    .map((l) => l.trim().replace(/^- /, ""));
  const start = lines.findIndex(
    (l, i) =>
      l.startsWith("mkdir ") && lines[i + 1]?.startsWith("git init -q "),
  );
  expect(start).toBeGreaterThanOrEqual(0);
  // Bitbucket Pipelines templates set the pinned default on the line before.
  const from = lines[start - 1]?.startsWith("DROID_ACTION_REF=")
    ? start - 1
    : start;
  return lines.slice(from, start + 5);
}

let tmp: string;
let remote: string;
let first: string;
let tip: string;

function git(...args: string[]): string {
  const run = Bun.spawnSync(["git", ...args], { stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  return run.stdout.toString().trim();
}

beforeAll(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "droid-action-fetch-"));
  const src = path.join(tmp, "src");
  git("init", "-q", "-b", "main", src);
  git("-C", src, "config", "user.email", "test@example.com");
  git("-C", src, "config", "user.name", "test");
  for (const n of ["one", "two"]) {
    writeFileSync(path.join(src, "file"), n);
    git("-C", src, "add", "file");
    git("-C", src, "commit", "-q", "-m", n);
  }
  first = git("-C", src, "rev-parse", "HEAD~1");
  tip = git("-C", src, "rev-parse", "HEAD");
  git("-C", src, "tag", "v1", first);
  remote = path.join(tmp, "remote.git");
  git("clone", "-q", "--bare", src, remote);
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function run(
  file: string,
  ref: string | undefined,
  {
    gitShim,
    dir = mkdtempSync(path.join(tmp, "checkout-")) + "/droid-action",
  }: {
    gitShim?: string;
    dir?: string;
  } = {},
) {
  // The local remote does not have the real pinned commit; `first` stands
  // in for it.
  const script = fetchCommands(file)
    .join("\n")
    .replaceAll("/tmp/droid-action", dir)
    .replaceAll(currentPin(ROOT), first);
  const env: Record<string, string> = {
    PATH: process.env.PATH!,
    HOME: tmp,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.file://${remote}.insteadOf`,
    GIT_CONFIG_VALUE_0: UPSTREAM,
    DROID_ACTION_DIR: dir,
    DROID_ACTION_REPO: UPSTREAM,
    DROID_TMP: path.dirname(dir),
  };
  if (ref !== undefined) {
    env.DROID_ACTION_REF = ref;
    env.bamboo_DROID_ACTION_REF = ref;
  }
  if (gitShim) env.PATH = `${gitShim}:${env.PATH}`;
  const proc = Bun.spawnSync(["bash", "-e", "-c", script], {
    env,
    stderr: "pipe",
  });
  const head = Bun.spawnSync(["git", "-C", dir, "rev-parse", "HEAD"]);
  return {
    exitCode: proc.exitCode,
    stderr: proc.stderr.toString(),
    head: head.stdout.toString().trim(),
  };
}

// A git whose `rev-parse HEAD` reports another commit stands in for a fetch
// that resolved the SHA to something else.
function wrongHeadShim(): string {
  const shim = mkdtempSync(path.join(tmp, "shim-"));
  const realGit = Bun.which("git")!;
  writeFileSync(
    path.join(shim, "git"),
    `#!/bin/sh\ncase "$*" in *"rev-parse HEAD") echo ${tip};; *) exec ${realGit} "$@";; esac\n`,
    { mode: 0o755 },
  );
  return shim;
}

// The other templates take the default from a pipeline variable, which
// test/pin-droid-action-ref.test.ts checks.
describe.each([
  "bitbucket/pipelines/bitbucket-pipelines.yml",
  "bitbucket/pipelines/shared-pipeline.yml",
])("%s without DROID_ACTION_REF", (file) => {
  it("checks out the pinned commit", () => {
    expect(run(file, undefined)).toMatchObject({ exitCode: 0, head: first });
  });

  it("fails when the checkout does not match the pinned commit", () => {
    const pinned = run(file, undefined, { gitShim: wrongHeadShim() });
    expect(pinned.exitCode).not.toBe(0);
    expect(pinned.stderr).toContain(
      `droid-action checkout does not match the pinned commit ${first}`,
    );
  });
});

describe.each(TEMPLATES)("%s fetches droid-action", (file) => {
  it("does not use git clone --branch, which rejects SHAs", () => {
    expect(readFileSync(path.join(ROOT, file), "utf8")).not.toContain(
      "--branch",
    );
  });

  it("checks out a branch", () => {
    expect(run(file, "main")).toMatchObject({ exitCode: 0, head: tip });
  });

  it("checks out a tag", () => {
    expect(run(file, "v1")).toMatchObject({ exitCode: 0, head: first });
  });

  it("checks out a commit SHA that is not a branch tip", () => {
    expect(run(file, first)).toMatchObject({ exitCode: 0, head: first });
  });

  it("fails for a SHA the remote does not have", () => {
    expect(run(file, "0".repeat(40)).exitCode).not.toBe(0);
  });

  it("fails when the checkout does not match a pinned SHA", () => {
    const shim = wrongHeadShim();
    const pinned = run(file, first, { gitShim: shim });
    expect(pinned.exitCode).not.toBe(0);
    expect(pinned.stderr).toContain(
      `droid-action checkout does not match the pinned commit ${first}`,
    );
    // Only full SHAs are checked; a branch moves by design.
    expect(run(file, "main", { gitShim: shim }).exitCode).toBe(0);
  });

  it("refuses to reuse a checkout directory left by an earlier job", () => {
    // git clone rejected a non-empty destination; git init would reuse it and
    // let checkout run whatever hooks were planted there.
    const dir = mkdtempSync(path.join(tmp, "stale-")) + "/droid-action";
    git("init", "-q", dir);
    const marker = path.join(
      tmp,
      `hook-ran-${path.basename(path.dirname(dir))}`,
    );
    writeFileSync(
      path.join(dir, ".git/hooks/post-checkout"),
      `#!/bin/sh\ntouch ${marker}\n`,
      { mode: 0o755 },
    );
    const stale = run(file, "main", { dir });
    expect(stale.exitCode).not.toBe(0);
    expect(existsSync(marker)).toBe(false);
  });
});
