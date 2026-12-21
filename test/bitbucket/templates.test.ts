import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "fs";
import * as path from "path";
import { parse } from "yaml";
import { parseBitbucketContext } from "../../src/bitbucket/context";

const ROOT = path.resolve(import.meta.dir, "../..");
const read = (p: string) => readFileSync(path.join(ROOT, p), "utf8");

const CLONE =
  'git clone --depth 1 --branch "${DROID_ACTION_REF:-main}" https://github.com/Factory-AI/droid-action.git /tmp/droid-action';
const RUN = "bash /tmp/droid-action/bitbucket/droid-review.sh";

function expectReviewStep(step: any) {
  expect(step.name).toBe("Droid code review");
  expect(step.image).toBe("oven/bun:1.4.5");
  expect(step["max-time"]).toBeGreaterThan(0);
  expect(step.script).toHaveLength(3);
  expect(step.script[0]).toContain("apt-get install");
  expect(step.script[0]).toContain("git");
  expect(step.script[0]).toContain("curl");
  expect(step.script[1]).toBe(CLONE);
  expect(step.script[2]).toBe(RUN);
  expect(step.artifacts).toEqual([".droid-debug/**"]);
}

describe("Bitbucket Pipelines templates", () => {
  it("single-repo template runs the review on every pull request", () => {
    const doc = parse(read("bitbucket/pipelines/bitbucket-pipelines.yml"));
    expect(Object.keys(doc)).toEqual(["pipelines"]);
    expect(Object.keys(doc.pipelines)).toEqual(["pull-requests"]);
    const steps = doc.pipelines["pull-requests"]["**"];
    expect(steps).toHaveLength(1);
    expectReviewStep(steps[0].step);
  });

  it("shared pipeline exports the droid-review pipeline with the same step", () => {
    const doc = parse(read("bitbucket/pipelines/shared-pipeline.yml"));
    expect(doc.export).toBe(true);
    const pipeline = doc.definitions.pipelines["droid-review"];
    expect(pipeline).toHaveLength(1);
    expectReviewStep(pipeline[0].step);
    // The import line documented for consumers names this pipeline.
    expect(read("bitbucket/pipelines/shared-pipeline.yml")).toContain(
      "import: droid-pipelines:main:droid-review",
    );
  });
});

describe("Bitbucket Data Center CI examples", () => {
  it("Bamboo spec builds pull-request plan branches and runs the entrypoint", () => {
    const doc = parse(read("bitbucket/examples/bamboo-specs.yml"));
    expect(doc.version).toBe(2);
    expect(doc.branches.create).toBe("for-pull-request");
    for (const v of [
      "BITBUCKET_SERVER_URL",
      "BITBUCKET_PROJECT_KEY",
      "BITBUCKET_REPO_SLUG",
      "DROID_ACTION_REF",
    ]) {
      expect(doc.variables[v]).toBeTruthy();
    }
    const jobName = doc.stages[0].Review.jobs[0];
    const script = doc[jobName].tasks[0].script.scripts[0] as string;
    expect(script).toContain("bamboo_repository_pr_key");
    expect(script).toContain(
      'export DROID_BITBUCKET_TOKEN="$bamboo_DROID_BITBUCKET_TOKEN_SECRET"',
    );
    expect(script).toContain(
      'export FACTORY_API_KEY="$bamboo_FACTORY_API_KEY_SECRET"',
    );
    expect(script).toContain('DROID_TMP="$(mktemp -d)"');
    expect(script).toContain(
      'bash "$DROID_TMP/droid-action/bitbucket/droid-review.sh"',
    );
    // Non-PR builds exit before .droid-debug exists, and Bamboo YAML
    // artifacts are required unless marked otherwise.
    expect(doc[jobName].artifacts).toEqual([
      {
        name: "droid-debug",
        pattern: ".droid-debug/**",
        shared: false,
        required: false,
      },
    ]);
  });

  it.each([
    ["absent plan value", undefined, undefined, undefined, true],
    ["empty plan value", "", undefined, undefined, true],
    ["absent (inherits opt-out)", undefined, "false", "false", false],
    ["empty (inherits opt-out)", "", "false", "false", false],
    ["explicit opt-out", "false", undefined, "false", false],
    ["explicit opt-in over inherited opt-out", "true", "false", "true", true],
  ] as const)(
    "Bamboo security review: %s",
    (_name, plan, inherited, exported, enabled) => {
      const doc = parse(read("bitbucket/examples/bamboo-specs.yml"));
      const jobName = doc.stages[0].Review.jobs[0];
      const script: string = doc[jobName].tasks[0].script.scripts[0];
      // Stub the clone and replace the runner at its launch boundary. The
      // probe is a child process, so it sees exported variables only.
      const probe = `
        git() { :; }
        bash() {
          [[ "$1" == "$DROID_TMP/droid-action/bitbucket/droid-review.sh" ]] || return 1
          "$PROBE_BUN" --config=/dev/null --env-file=/dev/null -e '
            const keys = ["BITBUCKET_VARIANT", "BITBUCKET_SERVER_URL",
              "BITBUCKET_PROJECT_KEY", "BITBUCKET_REPO_SLUG",
              "bamboo_repository_pr_key", "AUTOMATIC_SECURITY_REVIEW"];
            console.log(JSON.stringify(Object.fromEntries(keys.map(key => [key, process.env[key]]))));
          '
        }
      `;
      const run = Bun.spawnSync(["bash", "-euc", probe + script], {
        cwd: ROOT,
        stdout: "pipe",
        stderr: "pipe",
        env: {
          PATH: "/usr/bin:/bin",
          PROBE_BUN: process.execPath,
          bamboo_repository_pr_key: "42",
          bamboo_BITBUCKET_SERVER_URL: "https://bitbucket.example.com",
          bamboo_BITBUCKET_PROJECT_KEY: "PROJ",
          bamboo_BITBUCKET_REPO_SLUG: "my-repo",
          bamboo_FACTORY_API_KEY_SECRET: "fixture",
          bamboo_DROID_BITBUCKET_TOKEN_SECRET: "fixture",
          bamboo_DROID_ACTION_REF: "main",
          bamboo_AUTOMATIC_SECURITY_REVIEW: plan,
          AUTOMATIC_SECURITY_REVIEW: inherited,
        },
      });
      expect(run.stderr.toString()).toBe("");
      expect(run.exitCode).toBe(0);
      const env: NodeJS.ProcessEnv = JSON.parse(run.stdout.toString());
      if (exported === undefined) {
        expect(env.AUTOMATIC_SECURITY_REVIEW).toBeUndefined();
      } else {
        expect(env.AUTOMATIC_SECURITY_REVIEW).toBe(exported);
      }
      expect(parseBitbucketContext(env).inputs.automaticSecurityReview).toBe(
        enabled,
      );
    },
  );

  it.each([
    "bitbucket/examples/Jenkinsfile",
    "bitbucket/examples/bamboo-specs.yml",
  ])("%s never shares a fixed clone path between concurrent builds", (file) => {
    expect(read(file)).not.toContain("/tmp/droid-action");
  });

  it("Jenkinsfile runs only for change requests with both credentials bound", () => {
    const jenkinsfile = read("bitbucket/examples/Jenkinsfile");
    expect(jenkinsfile).toContain("when { changeRequest() }");
    expect(jenkinsfile).toContain("variable: 'FACTORY_API_KEY'");
    expect(jenkinsfile).toContain("variable: 'DROID_BITBUCKET_TOKEN'");
    expect(jenkinsfile).toContain(
      'DROID_ACTION_DIR="$WORKSPACE@tmp/droid-action"',
    );
    expect(jenkinsfile).toContain(
      'bash "$DROID_ACTION_DIR/bitbucket/droid-review.sh"',
    );
    // Balanced braces: a cheap guard against a broken Groovy edit.
    const opens = (jenkinsfile.match(/{/g) ?? []).length;
    const closes = (jenkinsfile.match(/}/g) ?? []).length;
    expect(opens).toBe(closes);
  });
});

describe("droid-review.sh", () => {
  const script = read("bitbucket/droid-review.sh");

  it("runs every bun entrypoint without the working directory's bunfig.toml or .env", () => {
    const code = script
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));
    const entrypointCalls = code.filter((l) => l.includes("src/entrypoints/"));
    expect(entrypointCalls.length).toBeGreaterThanOrEqual(5);
    for (const line of entrypointCalls) {
      expect(line).toMatch(
        /^(if ! )?bun_run "\$DROID_ACTION_DIR\/src\/entrypoints\//,
      );
    }
    expect(code).toContain(
      '(cd "$DROID_ACTION_DIR" && bun --config=/dev/null --env-file=/dev/null run "$@")',
    );
    expect(code.filter((l) => /\bbun run\b/.test(l))).toEqual([]);
  });

  it("calls entrypoints that exist", () => {
    const entrypoints = [
      ...script.matchAll(/src\/entrypoints\/([\w-]+\.ts)/g),
    ].map((m) => m[1]!);
    expect(new Set(entrypoints)).toEqual(
      new Set([
        "bitbucket-update-comment-link.ts",
        "bitbucket-prepare.ts",
        "bitbucket-prepare-validator.ts",
        "bitbucket-post-review.ts",
        "bitbucket-collect-debug-artifacts.ts",
      ]),
    );
    for (const e of entrypoints) {
      expect(existsSync(path.join(ROOT, "src/entrypoints", e))).toBe(true);
    }
  });
});
