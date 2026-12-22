import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { UNRESOLVABLE_REVIEW_BASE_REF } from "../../src/core/review/base-ref";
import { CHILD_ENV, CHILD_MARKER } from "./helpers";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const PAT = "ado_bot_pat_secret";
const BASIC = Buffer.from(`:${PAT}`).toString("base64");
const BASE = "b".repeat(40);
// Found once, so no PATH a test gives picks the shell run-review.sh starts in.
const BASH = spawnSync("sh", ["-c", "command -v bash"], {
  encoding: "utf8",
}).stdout.trim();
const GIT = spawnSync("sh", ["-c", "command -v git"], {
  encoding: "utf8",
}).stdout.trim();
// util-linux's script(1), which gives the run a terminal for its output.
const SCRIPT = spawnSync("sh", ["-c", "command -v script"], {
  encoding: "utf8",
}).stdout.trim();
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});
// The scripts use GNU base64, getent and stat, as the hosted runners have.
const describeLinux = describe.skipIf(process.platform !== "linux");

/**
 * Stub `bun` (entrypoints), `env` and `droid` binaries record how
 * hosted-review.sh drives them, so every part runs without network, models
 * or root. STUB_RUN picks what prepare made of the pull request.
 */
const BUN_STUB = `#!/usr/bin/env bash
. "__STUB_DIR__/stub.env"
echo "bun $*" >> "$STUB_LOG"
case "$*" in
  install*)
    /usr/bin/env > "__STUB_DIR__/install.env"
    echo "install pat=\${AZURE_DEVOPS_PAT:+set} git=\${GIT_CONFIG_COUNT:-}\${GIT_CONFIG_PARAMETERS:-}" >> "$STUB_LOG"
    ;;
  *azure-devops-prepare.ts)
    echo "prepare hosted=$AZURE_DEVOPS_HOSTED pat=\${AZURE_DEVOPS_PAT:+set} cwd=$PWD state=$DROID_STATE_FILE" >> "$STUB_LOG"
    echo "clone_head=[\${DROID_CLONE_HEAD-unset}]" >> "$STUB_LOG"
    run="\${STUB_RUN:-review}"
    case "$run" in
      skip)
        printf '{\\n  "shouldRunReview": false\\n}' > "$DROID_STATE_FILE" ;;
      fail-after-status)
        printf '{\\n  "shouldRunReview": false,\\n  "reviewStatusName": "Droid Review"\\n}' > "$DROID_STATE_FILE"
        echo "Could not fetch the pull request head" > "$DROID_ERROR_FILE"
        exit 1 ;;
      fail-early)
        printf '{\\n  "shouldRunReview": false\\n}' > "$DROID_STATE_FILE"
        echo "The token is not DROID_BOT_LOGIN's" > "$DROID_ERROR_FILE"
        exit 1 ;;
      crash) exit 3 ;;
      *)
        printf '{\\n  "shouldRunReview": true,\\n  "reviewStatusName": "Droid Review"\\n}' > "$DROID_STATE_FILE"
        printf "export RESOLVED_MODEL='openai-latest-fast'\\nexport RESOLVED_REASONING_EFFORT='high'\\nexport DROID_SESSION_TAG_VALIDATOR='tag-v'\\nexport FACTORY_REVIEW_BASE_REF='%s'\\n" "\${STUB_BASE-${BASE}}" > "$DROID_RESOLVED_ENV_FILE"
        echo "candidates prompt" > "$DROID_PROMPT_FILE"
        echo '{"comments":[]}' > "$REVIEW_CANDIDATES_PATH"
        echo "diff --git a/app.ts b/app.ts" > "$(dirname "$DROID_PROMPT_FILE")/pr.diff"
        # The pack of the head prepare writes for before, from a repository
        # other than the clone.
        git -C "\${STUB_SRC:-__STUB_DIR__/src}" pack-objects --revs -q --stdout \\
          <<<"$AZURE_DEVOPS_HEAD_SHA" >"$DROID_REVIEW_PACK"
        ;;
    esac
    ;;
  *azure-devops-prepare-validator.ts)
    echo "validator-prompt pat=\${AZURE_DEVOPS_PAT:-unset} hosted=$AZURE_DEVOPS_HOSTED" >> "$STUB_LOG"
    if [ "$REVIEW_CANDIDATES_PATH" -ef "$PWD/review_candidates.json" ]; then
      echo "candidate snapshot bytes=$(wc -c < "$REVIEW_CANDIDATES_PATH")" >> "$STUB_LOG"
    fi
    [ -z "\${STUB_VALIDATOR_FAIL:-}" ] || { echo "no candidates" > "$DROID_ERROR_FILE"; exit 1; }
    ;;
  *azure-devops-post-review.ts)
    echo "post pat=\${AZURE_DEVOPS_PAT:+set} validated=$(head -c 32 "$REVIEW_VALIDATED_PATH" 2>/dev/null) diff=$REVIEW_DIFF_PATH:$(head -n 1 "$REVIEW_DIFF_PATH") git_dir=$GIT_DIR" >> "$STUB_LOG"
    if [ -z "\${STUB_NO_RESULT:-}" ]; then echo '{}' > "$REVIEW_POST_RESULTS_PATH"; fi
    [ -z "\${STUB_POST_FAIL:-}" ] || exit "$STUB_POST_FAIL"
    ;;
  *azure-devops-update-comment-link.ts)
    echo "finish success=$DROID_SUCCESS error=[$(cat "$DROID_ERROR_FILE")] code=[\${DROID_ERROR_CODE:-}]" >> "$STUB_LOG"
    [ -z "\${STUB_FINISH_FAIL:-}" ] || exit 1
    ;;
esac
exit 0
`;

const DROID_STUB = `#!/usr/bin/env bash
echo "droid $*" >> "__STUB_DIR__/calls.log"
/usr/bin/env > "__STUB_DIR__/validator.env"
[ ! -e "__STUB_DIR__/droid-fails" ] || exit 7
[ -e "__STUB_DIR__/droid-writes-nothing" ] ||
  echo approved > "$RUNNER_TEMP_FOR_STUB/droid-prompts/review_validated.json"
exit 0
`;

// Any user can read env(1)'s arguments in /proc/<pid>/cmdline.
const ENV_STUB = `#!/usr/bin/env bash
echo "env $*" >> "__STUB_DIR__/calls.log"
exec /usr/bin/env "$@"
`;

/**
 * Runs the parts as if SESSION_USER were another user, "nobody", whose home
 * a getent stub puts in the machine. Root-only steps still fail.
 */
function splitUser(root: string) {
  const home = path.join(root, "session-user-home");
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(
    path.join(root, "bin/getent"),
    `#!/usr/bin/env bash\necho "nobody:x:65534:65534::${home}:/bin/sh"\n`,
    { mode: 0o755 },
  );
  return { home, env: { SESSION_USER: "nobody" } };
}

type Machine = ReturnType<typeof machine>;

/** A directory made inside the clone, with a bash the pull request wrote. */
function inClone(m: Machine, name: string) {
  const dir = path.join(m.checkout, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "bash"),
    `#!/bin/sh\necho "the clone's bash" >> '${path.join(m.root, "calls.log")}'\n`,
    { mode: 0o755 },
  );
  return dir;
}

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

function filesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
}

function machine() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ado-hosted-run-"));
  dirs.push(root);
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  const runnerTemp = path.join(root, "runner-temp");
  fs.mkdirSync(runnerTemp);
  for (const [name, stub] of Object.entries({
    bun: BUN_STUB,
    env: ENV_STUB,
    droid: DROID_STUB.replaceAll("$RUNNER_TEMP_FOR_STUB", runnerTemp),
  }))
    fs.writeFileSync(
      path.join(bin, name),
      stub.replaceAll("__STUB_DIR__", root),
      { mode: 0o755 },
    );
  const action = path.join(root, "action");
  fs.mkdirSync(path.join(action, "azure-devops"), { recursive: true });
  fs.mkdirSync(path.join(action, "lib"));
  for (const file of [
    "azure-devops/run-review.sh",
    "azure-devops/hosted-review.sh",
    "lib/hosted-review.sh",
    "lib/factory-run.sh",
  ])
    fs.copyFileSync(path.join(REPO_ROOT, file), path.join(action, file));
  fs.cpSync(
    path.join(REPO_ROOT, ".factory/droids"),
    path.join(action, ".factory/droids"),
    { recursive: true },
  );
  const checkout = path.join(root, "checkout");
  fs.mkdirSync(checkout);
  spawnSync("git", ["init", "-q", checkout]);
  // Where the pull request's head comes from; the clone does not have it.
  const src = path.join(root, "src");
  spawnSync("git", ["init", "-q", src]);
  spawnSync("git", [
    "-C",
    src,
    "-c",
    "user.name=T",
    "-c",
    "user.email=t@example.com",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "head",
  ]);
  const head = spawnSync("git", ["-C", src, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).stdout.trim();
  const home = path.join(root, "home");
  fs.mkdirSync(home);
  const factoryDir = path.join(root, "session-home/factory-config");
  const tmp = path.join(root, "tmp");
  fs.mkdirSync(tmp);
  const log = path.join(root, "calls.log");
  const validatorEnvFile = path.join(root, "validator.env");
  const stateDir = path.join(runnerTemp, "azure-devops-review");
  const prompts = path.join(runnerTemp, "droid-prompts");

  const run = (
    part: "before" | "validate" | "after",
    env: Record<string, string> = {},
    options: {
      tty?: boolean;
      cwd?: string;
      closeStderr?: boolean;
      unsetHome?: boolean;
      timeout?: number;
    } = {},
  ) => {
    const script = path.join(action, "azure-devops/run-review.sh");
    fs.writeFileSync(log, "");
    fs.rmSync(validatorEnvFile, { force: true });
    fs.writeFileSync(
      path.join(root, "stub.env"),
      Object.entries({ STUB_LOG: log, ...env })
        .filter(([name]) => name.startsWith("STUB_"))
        .map(([name, value]) => `export ${name}=${shellQuote(value)}\n`)
        .join(""),
    );
    const result = spawnSync(
      options.tty ? SCRIPT : BASH,
      options.tty
        ? [
            "-qec",
            `${shellQuote(BASH)} ${shellQuote(script)} ${part}`,
            "/dev/null",
          ]
        : options.closeStderr
          ? ["-c", 'exec "$@" 2>&-', "launcher", BASH, script, part]
          : [script, part],
      {
        encoding: "utf8",
        cwd: options.cwd ?? checkout,
        timeout: options.timeout,
        env: {
          PATH: `${bin}:/usr/bin:/bin`,
          ...(options.unsetHome ? {} : { HOME: home }),
          TMPDIR: tmp,
          RUNNER_TEMP: runnerTemp,
          // Never sent to validate.
          ...(part === "validate"
            ? {}
            : {
                AZURE_DEVOPS_PAT: PAT,
                // How the caller hands git the token.
                GIT_CONFIG_COUNT: "1",
                GIT_CONFIG_KEY_0: "http.extraheader",
                GIT_CONFIG_VALUE_0: `AUTHORIZATION: Basic ${BASIC}`,
              }),
          AZURE_DEVOPS_ORG_URL: "https://dev.azure.com/acme",
          AZURE_DEVOPS_PROJECT_ID: "project-1",
          AZURE_DEVOPS_REPOSITORY_ID: "repo-1",
          AZURE_DEVOPS_PR_ID: "17",
          AZURE_DEVOPS_HEAD_SHA: head,
          SESSION_FACTORY_DIR: factoryDir,
          SESSION_FACTORY_ENV: "session-env",
          FACTORY_API_KEY: "fk-123",
          VALIDATE_RESULT: "succeeded",
          ...env,
        },
      },
    );
    const calls = fs.readFileSync(log, "utf8");
    return {
      path: `${bin}:/usr/bin:/bin`,
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      calls,
      entrypoints: calls
        .split("\n")
        .filter((l) => l.startsWith("bun "))
        .map((l) =>
          l.replace(
            `bun --config=/dev/null --env-file=/dev/null run ${action}/`,
            "",
          ),
        ),
      validatorEnv: fs.existsSync(validatorEnvFile)
        ? Object.fromEntries(
            fs
              .readFileSync(validatorEnvFile, "utf8")
              .trim()
              .split("\n")
              .map((line) => [
                line.slice(0, line.indexOf("=")),
                line.slice(line.indexOf("=") + 1),
              ]),
          )
        : undefined,
    };
  };
  return {
    run,
    root,
    bin,
    checkout,
    head,
    home,
    runnerTemp,
    factoryDir,
    prompts,
    stateFile: path.join(stateDir, "state"),
    beforeErrorFile: path.join(stateDir, "before-error"),
    errorFile: path.join(prompts, "azure-devops-review-error"),
    validatedFile: path.join(prompts, "review_validated.json"),
    stateDir,
  };
}

describeLinux("hosted startup", () => {
  it("keeps caller credentials out of the installer", () => {
    const m = machine();
    const run = m.run("before", { ...CHILD_ENV, STUB_RUN: "skip" });
    expect(run.status).toBe(78);
    const env = fs.readFileSync(path.join(m.root, "install.env"), "utf8");
    expect(env.includes(CHILD_MARKER)).toBe(false);
    expect(env).not.toMatch(
      /^GIT_CONFIG_(COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)=/m,
    );
    expect(env).toContain("GIT_CONFIG_GLOBAL=/dev/null\n");
    expect(env).toContain("GIT_CONFIG_SYSTEM=/dev/null\n");
    expect(env).toContain("GIT_CONFIG_NOSYSTEM=1\n");
  });

  it.each(["empty", "unset"])(
    "refuses %s HOME in both token phases",
    (mode) => {
      const m = machine();
      for (const part of ["after", "before"] as const) {
        for (const closeStderr of [false, true]) {
          const run = m.run(part, mode === "empty" ? { HOME: "" } : {}, {
            unsetHome: mode === "unset",
            closeStderr,
          });
          expect(run.status).toBe(1);
          if (!closeStderr)
            expect(run.stderr).toContain(
              "HOME must be set: lib/factory-run.sh puts $HOME/.bun/bin on PATH.",
            );
          expect(run.calls).toBe("");
          expect(fs.existsSync(m.stateDir)).toBe(false);
        }
      }
    },
  );

  it.each(["before", "after"] as const)(
    "refuses a colon in HOME during %s startup",
    (part) => {
      const m = machine();
      const home = path.join(m.root, "review:profile");
      fs.mkdirSync(home);
      const bin = path.join(m.checkout, "profile/.bun/bin");
      fs.mkdirSync(bin, { recursive: true });
      const marker = path.join(m.root, "called");
      fs.writeFileSync(
        path.join(bin, part === "before" ? "mkdir" : "mktemp"),
        `#!/bin/sh\n: > ${shellQuote(marker)}\n`,
        {
          mode: 0o755,
        },
      );
      if (part === "after") {
        fs.mkdirSync(m.stateDir);
        fs.writeFileSync(path.join(m.stateDir, "prepare.json"), "{}");
      }
      for (const closeStderr of [false, true]) {
        const run = m.run(part, { HOME: home }, { closeStderr });
        expect(fs.existsSync(marker)).toBe(false);
        expect(run.status).toBe(1);
        if (!closeStderr)
          expect(run.stderr).toContain(
            "HOME must not hold a colon: lib/factory-run.sh puts $HOME/.bun/bin on PATH.",
          );
        expect(run.calls).toBe("");
        expect(fs.existsSync(m.stateFile)).toBe(false);
        if (part === "after")
          expect(fs.readdirSync(m.stateDir)).toEqual(["prepare.json"]);
        else expect(fs.existsSync(m.stateDir)).toBe(false);
      }
    },
  );

  it("never searches PATH when a bare launcher is missing its sibling", () => {
    const m = machine();
    const cwd = path.join(m.root, "action/azure-devops");
    fs.unlinkSync(path.join(cwd, "hosted-review.sh"));
    fs.writeFileSync(path.join(m.bin, "hosted-review.sh"), "echo namesake\n");
    const run = spawnSync("/bin/bash", ["run-review.sh", "validate"], {
      cwd,
      env: {
        PATH: `${m.bin}:/usr/bin:/bin`,
        HOME: m.home,
        RUNNER_TEMP: m.runnerTemp,
      },
      encoding: "utf8",
    });
    expect(run.stdout).not.toContain("namesake");
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("./hosted-review.sh");
  });

  it("accepts a bare launcher name from the Azure script directory", () => {
    const m = machine();
    const run = spawnSync("/bin/bash", ["run-review.sh", "validate"], {
      cwd: path.join(m.root, "action/azure-devops"),
      env: { PATH: "/usr/bin:/bin", HOME: m.home, RUNNER_TEMP: m.runnerTemp },
      encoding: "utf8",
    });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain(`No prepared run (${m.stateFile} is missing)`);
  });

  it.each(["before", "validate", "after"] as const)(
    "refuses %s without the action library even when PATH has a namesake",
    (part) => {
      const m = machine();
      fs.rmSync(path.join(m.root, "action/lib/hosted-review.sh"), {
        force: true,
      });
      fs.writeFileSync(path.join(m.bin, "hosted-review.sh"), "exit 42\n");
      for (const closeStderr of [true, false]) {
        const run = m.run(part, {}, { closeStderr });
        expect(run.status).toBe(1);
        if (!closeStderr)
          expect(run.stderr).toContain("Cannot load hosted review library");
        expect(run.calls).toBe("");
        expect(fs.existsSync(m.stateDir)).toBe(false);
      }
    },
  );

  it.each([
    ["GIT_DIR", ".", "GIT_DIR must not be set"],
    ["RUNNER_TEMP", "relative", "RUNNER_TEMP must be an absolute path"],
    ["HOME", "/tmp/\n", "must not hold a newline"],
    ["PATH", "/usr/bin::/bin", "must not hold an empty entry"],
    ["HOME", "..", "must hold absolute directories only"],
    ["HOME", "link", "must not hold a link to a missing directory"],
    ["HOME", "missing/../bin", "must not hold . or .."],
  ])("refuses %s=%s even with closed stderr", (key, value, message) => {
    const m = machine();
    fs.symlinkSync(path.join(m.root, "missing"), path.join(m.root, "link"));
    const env = {
      [key]:
        value === "link" || value.startsWith("missing/")
          ? `${m.root}/${value}`
          : value,
    };
    for (const part of ["after", "before"] as const) {
      for (const closeStderr of [false, true]) {
        const run = m.run(part, env, { closeStderr });
        expect(run.status).toBe(1);
        if (!closeStderr) expect(run.stderr).toContain(message);
        expect(run.calls).toBe("");
        expect(fs.existsSync(m.stateDir)).toBe(false);
      }
    }
  });
});

describeLinux("azure-devops/run-review.sh before (hosted)", () => {
  it("prepares the review and leaves the token nowhere the session can read", () => {
    const m = machine();
    const run = m.run("before");
    expect(run.status).toBe(0);
    // Nor does bun install, which also skips lifecycle scripts.
    expect(run.calls).toContain("install pat= git=\n");
    expect(run.entrypoints).toEqual([
      "bun install --frozen-lockfile --ignore-scripts",
      "src/entrypoints/azure-devops-prepare.ts",
    ]);
    const prepareCall = run.calls
      .split("\n")
      .find((l) => l.startsWith("prepare "));
    expect(prepareCall).toBe(
      `prepare hosted=true pat=set cwd=${prepareCall?.match(/cwd=(\S+)/)?.[1]} state=${path.join(m.stateDir, "prepare.json")}`,
    );
    // Prepare starts in the root-only work directory, never in the clone.
    expect(path.dirname(prepareCall?.match(/cwd=(\S+)/)?.[1] ?? "")).toBe(
      m.stateDir,
    );
    for (const call of run.calls
      .split("\n")
      .filter((l) => l.startsWith("env ")))
      expect(call).not.toContain(PAT);
    expect(run.stdout + run.stderr).not.toContain(PAT);
    const readable = [
      ...filesUnder(m.runnerTemp),
      ...filesUnder(m.factoryDir),
      ...filesUnder(path.join(m.checkout, ".git")),
    ];
    expect(readable).toContain(m.stateFile);
    for (const file of readable)
      expect(fs.readFileSync(file, "utf8")).not.toContain(PAT);
    expect(fs.readFileSync(m.stateFile, "utf8")).toBe(
      `REVIEW_MODEL=openai-latest-fast\nREASONING_EFFORT=high\nREVIEW_BASE_SHA=${BASE}\nDROID_SESSION_TAG_VALIDATOR=tag-v\n`,
    );
    expect(
      fs.existsSync(path.join(m.factoryDir, "droids/security-reviewer.md")),
    ).toBe(true);
  });

  it.each(["PATH", "HOME"])(
    "resolves a symlink before a parent component in %s",
    (name) => {
      const m = machine();
      const tools = path.join(m.checkout, "tools");
      fs.mkdirSync(tools);
      fs.mkdirSync(path.join(m.checkout, "bin"));
      const link = path.join(m.root, "link");
      fs.symlinkSync(tools, link);
      const directory = `${link}/../bin`;
      const env = {
        [name]:
          name === "PATH" ? `${m.bin}:${directory}:/usr/bin:/bin` : directory,
      };
      for (const part of ["before", "after"] as const) {
        const run = m.run(part, env);
        expect(run.status).toBe(1);
        expect(run.stderr).toContain("must be outside the clone");
        expect(run.calls).toBe("");
      }
    },
  );

  it.each([
    ["PATH", "//", "tools"],
    ["HOME", "//", "tools"],
    ["PATH", "///", "tools"],
    ["HOME", "///", "tools"],
    ["PATH", "//", ""],
    ["HOME", "//", "missing/subdir"],
  ])(
    "refuses %s inside the checkout with %s and suffix %s",
    (name, prefix, suffix) => {
      const m = machine();
      fs.mkdirSync(path.join(m.checkout, "tools"));
      const directory = `${prefix}${path.join(m.checkout, suffix).slice(1)}`;
      const env = {
        [name]:
          name === "PATH" ? `${m.bin}:${directory}:/usr/bin:/bin` : directory,
      };
      for (const part of ["before", "after"] as const) {
        const run = m.run(part, env);
        expect(run.status).toBe(1);
        expect(run.stderr).toContain("must be outside the clone");
        expect(run.calls).toBe("");
      }
    },
  );

  it("accepts double-leading slashes outside the checkout", () => {
    const m = machine();
    expect(m.run("before", { PATH: `${m.bin}://usr/bin:/bin` }).status).toBe(0);
  });

  it("accepts a symlinked PATH directory outside the clone", () => {
    const m = machine();
    const link = path.join(m.root, "outside");
    fs.symlinkSync(m.bin, link);
    expect(m.run("before", { PATH: `${link}:/usr/bin:/bin` }).status).toBe(0);
  });

  it("applies the directory checks to the extra Droid search directory", () => {
    const m = machine();
    // Substitute the system installation directory in this isolated action copy.
    const extra = path.join(m.root, "extra-bin");
    fs.symlinkSync(m.checkout, extra);
    const script = path.join(m.root, "action/lib/hosted-review.sh");
    fs.writeFileSync(
      script,
      fs.readFileSync(script, "utf8").replaceAll("/usr/local/bin", extra),
    );
    const run = m.run("before");
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("must be outside the clone");
    expect(run.entrypoints).toEqual([]);
  });

  it("refuses a HOME whose .bun/bin, which PATH gets first, links into the clone", () => {
    const m = machine();
    const tools = inClone(m, "tools");
    fs.mkdirSync(path.join(m.home, ".bun"));
    fs.symlinkSync(tools, path.join(m.home, ".bun/bin"));
    for (const part of ["before", "after"] as const) {
      const run = m.run(part);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("must be outside the clone");
      expect(run.calls).toBe("");
    }
  });

  it.each(["before", "validate", "after"] as const)(
    "refuses variables that point git at another repository in %s, before running anything",
    (part) => {
      const m = machine();
      for (const name of [
        "GIT_DIR",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_INDEX_FILE",
      ]) {
        const run = m.run(part, { [name]: path.join(m.root, "elsewhere") });
        expect(run.status).toBe(1);
        expect(run.stderr).toContain(`${name} must not be set`);
        expect(run.calls).toBe("");
      }
    },
  );

  it.each([
    ["one commit", true],
    ["no commit yet", false],
  ])(
    "hands prepare the clone's head, read with none of before's environment (%s)",
    (_what, commit) => {
      const m = machine();
      let head = "";
      if (commit) {
        gitIn(
          m.checkout,
          "-c",
          "user.email=t@example.com",
          "-c",
          "user.name=T",
          "commit",
          "-q",
          "--allow-empty",
          "-m",
          "base",
        );
        head = gitIn(m.checkout, "rev-parse", "HEAD").stdout.toString().trim();
      }
      const run = m.run("before");
      expect(run.status).toBe(0);
      expect(run.calls).toContain(`clone_head=[${head}]\n`);
    },
  );
  it("refuses a clone with core.sparseCheckout set before preparing anything", () => {
    const m = machine();
    gitIn(m.checkout, "config", "core.sparseCheckout", "true");
    const run = m.run("before");
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("sparse");
    expect(run.entrypoints).toEqual([]);
  });

  it("starts no program a promisor remote names while checking a clone whose sparse index lacks a tree", () => {
    const m = machine();
    const ran = path.join(m.root, "ran");
    const payload = path.join(m.root, "payload.sh");
    fs.writeFileSync(
      payload,
      `#!/bin/sh\necho "pat=\${AZURE_DEVOPS_PAT:-}" >> '${ran}'\nexit 1\n`,
      { mode: 0o755 },
    );
    for (const dir of ["a", "b"]) {
      fs.mkdirSync(path.join(m.checkout, dir));
      fs.writeFileSync(path.join(m.checkout, dir, "f"), `${dir}\n`);
    }
    gitIn(m.checkout, "add", "-A");
    gitIn(
      m.checkout,
      "-c",
      "user.email=t@example.com",
      "-c",
      "user.name=T",
      "commit",
      "-q",
      "-m",
      "base",
    );
    gitIn(
      m.checkout,
      "sparse-checkout",
      "set",
      "--cone",
      "--sparse-index",
      "a",
    );
    // b/ is now one sparse directory entry, which a read that expands the
    // index has to look up.
    const tree = gitIn(m.checkout, "rev-parse", "HEAD:b")
      .stdout.toString()
      .trim();
    fs.rmSync(
      path.join(m.checkout, ".git/objects", tree.slice(0, 2), tree.slice(2)),
    );
    for (const [key, value] of [
      ["core.repositoryformatversion", "1"],
      ["extensions.partialClone", "origin"],
      ["remote.origin.promisor", "true"],
      ["remote.origin.url", `ext::${payload}`],
      ["protocol.ext.allow", "always"],
    ])
      gitIn(m.checkout, "config", key!, value!);
    // So the setting before reads lets the clone through.
    gitIn(m.checkout, "config", "--worktree", "--unset", "core.sparseCheckout");
    expect(
      gitIn(m.checkout, "config", "core.sparseCheckout").stdout.toString(),
    ).toBe("");
    // Prepare refuses a partial clone, as the real one does.
    const run = m.run("before", { STUB_RUN: "fail-early" });
    expect(fs.existsSync(ran) ? fs.readFileSync(ran, "utf8") : "").toBe("");
    expect(run.status).toBe(1);
    expect(run.entrypoints.join("\n")).toContain("azure-devops-prepare.ts");
  });

  it("starts no program a promisor remote names while resolving a head whose object, a commit or a tag that peels to one, the clone lacks", () => {
    const m = machine();
    const ran = path.join(m.root, "ran");
    const payload = path.join(m.root, "payload.sh");
    fs.writeFileSync(
      payload,
      `#!/bin/sh\necho "pat=\${AZURE_DEVOPS_PAT:-}" >> '${ran}'\nexit 1\n`,
      { mode: 0o755 },
    );
    gitIn(
      m.checkout,
      "-c",
      "user.email=t@example.com",
      "-c",
      "user.name=T",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "base",
    );
    const head = gitIn(m.checkout, "rev-parse", "HEAD")
      .stdout.toString()
      .trim();
    fs.rmSync(
      path.join(m.checkout, ".git/objects", head.slice(0, 2), head.slice(2)),
    );
    for (const [key, value] of [
      ["core.repositoryformatversion", "1"],
      ["extensions.partialClone", "origin"],
      ["remote.origin.promisor", "true"],
      ["remote.origin.url", `ext::${payload}`],
      ["protocol.ext.allow", "always"],
    ])
      gitIn(m.checkout, "config", key!, value!);
    // Prepare refuses a partial clone, as the real one does.
    const run = m.run("before", { STUB_RUN: "fail-early" });
    expect(fs.existsSync(ran) ? fs.readFileSync(ran, "utf8") : "").toBe("");
    expect(run.status).toBe(1);
    // The ref is resolved; prepare checks the SHA against what it fetched.
    expect(run.calls).toContain(`clone_head=[${head}]`);
  });

  it.each([
    ["AZURE_DEVOPS_PR_ID", () => " 17"],
    ["AZURE_DEVOPS_PR_ID", () => "17\n"],
    ["AZURE_DEVOPS_HEAD_SHA", (m: Machine) => `${m.head} `],
  ])("refuses a padded %s before preparing anything", (name, value) => {
    const m = machine();
    const run = m.run("before", { [name]: value(m) });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(name);
    expect(run.entrypoints).toEqual([]);
  });

  it("requires HOME only when validate needs the tooling", () => {
    const m = machine();
    const opts = { unsetHome: true };
    fs.mkdirSync(m.prompts, { recursive: true });
    fs.writeFileSync(m.validatedFile, "stale");
    fs.writeFileSync(m.errorFile, "stale");
    const refused = m.run("validate", { AZURE_DEVOPS_PAT: PAT }, opts);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("AZURE_DEVOPS_PAT must not be passed");
    expect(fs.existsSync(m.validatedFile)).toBe(true);
    const skipped = m.run("validate", {}, opts);
    expect(skipped.status).toBe(0);
    expect(skipped.stdout).toContain("No prepared run");
    expect(fs.existsSync(m.validatedFile)).toBe(false);
    expect(fs.existsSync(m.errorFile)).toBe(false);

    const prepared = machine();
    expect(prepared.run("before").status).toBe(0);
    const run = prepared.run("validate", {}, opts);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("HOME is required for the validator pass");
    expect(run.entrypoints).toEqual([]);
  });

  it("does nothing in validate with no clone and no prepared run, after refusing a token first", () => {
    const m = machine();
    fs.writeFileSync(
      path.join(m.bin, "git"),
      `#!/bin/sh\necho "git $*" >> '${path.join(m.root, "calls.log")}'\nexec ${GIT} "$@"\n`,
      { mode: 0o755 },
    );
    fs.rmSync(m.checkout, { recursive: true });
    const refused = m.run(
      "validate",
      { AZURE_DEVOPS_PAT: PAT },
      { cwd: m.root },
    );
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain(
      "AZURE_DEVOPS_PAT must not be passed to validate",
    );
    expect(refused.calls).toBe("");
    const run = m.run("validate", {}, { cwd: m.root });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("No prepared run");
    expect(run.calls).toBe("");
  });

  it("leaves the state readable by the session user under a restrictive umask", () => {
    const m = machine();
    const bashEnv = path.join(m.root, "umask.sh");
    // The caller's umask, not the stubs'.
    fs.writeFileSync(
      bashEnv,
      'case "$0" in */run-review.sh) umask 077 ;; esac\n',
    );
    expect(m.run("before", { BASH_ENV: bashEnv }).status).toBe(0);
    for (const dir of [m.stateDir, m.prompts])
      expect(fs.statSync(dir).mode & 0o055).toBe(0o055);
    for (const file of [m.stateFile, path.join(m.stateDir, "prepare.json")])
      expect(fs.statSync(file).mode & 0o044).toBe(0o044);
  });

  it("tells the caller to skip the session when there is nothing to review", () => {
    const m = machine();
    const run = m.run("before", { STUB_RUN: "skip" });
    expect(run.status).toBe(78);
    expect(fs.existsSync(m.stateFile)).toBe(false);
    expect(fs.existsSync(m.beforeErrorFile)).toBe(false);
    expect(m.run("after").calls).toBe("");
  });

  const header = `AUTHORIZATION: Basic ${BASIC}`;
  const gitIn = (dir: string, ...args: string[]) =>
    spawnSync("git", ["-C", dir, ...args]);

  it.each([
    `\u00a0${PAT}\u00a0`,
    ` ${PAT}\n`,
    ` ${PAT}`,
    `${PAT} `,
    `\ufeff${PAT}`,
    `${PAT}\u202f`,
    `${PAT}\tcontrol`,
    `${PAT}\u007fcontrol`,
    `${PAT}\u0085control`,
  ])(
    "refuses a noncanonical hosted PAT before inspecting Git config (%#)",
    (value) => {
      const m = machine();
      expect(
        gitIn(m.checkout, "config", "http.extraheader", header).status,
      ).toBe(0);
      const invoked = path.join(m.root, "git-invoked");
      fs.writeFileSync(
        path.join(m.bin, "git"),
        `#!/bin/sh\n: > '${invoked}'\nexec ${GIT} "$@"\n`,
        { mode: 0o755 },
      );
      for (const part of ["before", "after"] as const) {
        const run = m.run(part, { LC_ALL: "C.UTF-8", AZURE_DEVOPS_PAT: value });
        expect(run.status).toBe(1);
        expect(run.stderr).toContain("AZURE_DEVOPS_PAT must");
        expect(run.stdout + run.stderr + run.calls).not.toContain(PAT);
        expect(run.stdout + run.stderr + run.calls).not.toContain(BASIC);
        expect(run.calls).toBe("");
        expect(fs.existsSync(invoked)).toBe(false);
        expect(fs.existsSync(m.stateDir)).toBe(false);
      }
    },
  );

  // How a caller could leave the token where the session reads it; each
  // returns the environment before runs with.
  const tokenPlaces: Array<
    [string, (m: ReturnType<typeof machine>) => Record<string, string>]
  > = [
    [
      "a header in the clone's config",
      (m) => {
        gitIn(
          m.checkout,
          "config",
          "http.https://dev.azure.com/.extraheader",
          `AUTHORIZATION: Basic ${PAT}`,
        );
        return {};
      },
    ],
    [
      "only the Basic form in the clone's config",
      (m) => {
        gitIn(m.checkout, "config", "http.extraheader", header);
        return {};
      },
    ],
    [
      "the remote URL",
      (m) => {
        gitIn(
          m.checkout,
          "remote",
          "add",
          "origin",
          `https://bot:${PAT}@dev.azure.com/acme/_git/web`,
        );
        return {};
      },
    ],
    [
      "a url.insteadOf rewrite",
      (m) => {
        gitIn(
          m.checkout,
          "config",
          `url.https://bot:${PAT}@dev.azure.com/.insteadOf`,
          "https://dev.azure.com/",
        );
        return {};
      },
    ],
    [
      "the global config",
      (m) => {
        fs.writeFileSync(
          path.join(m.home, ".gitconfig"),
          `[http]\n\textraheader = ${header}\n`,
        );
        return {};
      },
    ],
    [
      "the system config",
      (m) => {
        const system = path.join(m.root, "system.gitconfig");
        fs.writeFileSync(system, `[http]\n\textraheader = ${header}\n`);
        return { GIT_CONFIG_SYSTEM: system };
      },
    ],
    [
      "a file include.path names",
      (m) => {
        const included = path.join(m.root, "included.gitconfig");
        fs.writeFileSync(included, `[http]\n\textraheader = ${header}\n`);
        gitIn(m.checkout, "config", "include.path", included);
        return {};
      },
    ],
    [
      "a file includeIf names",
      (m) => {
        const included = path.join(m.root, "included.gitconfig");
        fs.writeFileSync(included, `[http]\n\textraheader = ${header}\n`);
        gitIn(
          m.checkout,
          "config",
          `includeIf.gitdir:${m.checkout}/.git.path`,
          included,
        );
        return {};
      },
    ],
    [
      "a value with a line that reads like the command scope",
      (m) => {
        gitIn(m.checkout, "config", "x.y", `note\ncommand\t${PAT}`);
        return {};
      },
    ],
    [
      "a Basic header with a user name before the token",
      (m) => {
        gitIn(
          m.checkout,
          "config",
          "http.extraheader",
          `AUTHORIZATION: basic ${Buffer.from(`droid:${PAT}`).toString("base64")}`,
        );
        return {};
      },
    ],
    [
      "the session user's global config",
      (m) => {
        const user = splitUser(m.root);
        fs.writeFileSync(
          path.join(user.home, ".gitconfig"),
          `[http]\n\textraheader = ${header}\n`,
        );
        return user.env;
      },
    ],
    [
      "the worktree's config",
      (m) => {
        gitIn(m.checkout, "config", "extensions.worktreeConfig", "true");
        gitIn(m.checkout, "config", "--worktree", "http.extraheader", header);
        return {};
      },
    ],
  ];

  it.each(tokenPlaces)(
    "fails before anything runs when the token is in %s",
    (_, plant) => {
      const m = machine();
      const run = m.run("before", plant(m));
      expect(run.status).toBe(1);
      expect(run.entrypoints).toEqual([]);
      const error = fs.readFileSync(m.beforeErrorFile, "utf8");
      expect(error).toContain(
        "The clone's git config holds the Azure DevOps token",
      );
      expect(error + run.stdout + run.stderr).not.toContain(PAT);
      expect(error + run.stdout + run.stderr).not.toContain(BASIC);
    },
  );

  it("fails when git cannot read the clone's config", () => {
    const m = machine();
    fs.appendFileSync(path.join(m.checkout, ".git/config"), "[broken\n");
    const run = m.run("before");
    expect(run.status).toBe(1);
    expect(run.entrypoints).toEqual([]);
    expect(fs.readFileSync(m.beforeErrorFile, "utf8")).toContain(
      "or could not be read",
    );
  });

  it("refuses a RUNNER_TEMP inside the clone, which the session is given", () => {
    const m = machine();
    const inside = path.join(m.checkout, "runner-temp");
    fs.mkdirSync(inside);
    const run = m.run("before", { RUNNER_TEMP: inside });
    expect(run.status).toBe(1);
    expect(run.entrypoints).toEqual([]);
    expect(
      fs.readFileSync(
        path.join(inside, "azure-devops-review/before-error"),
        "utf8",
      ),
    ).toContain("RUNNER_TEMP must be outside the clone");
  });

  it("refuses a droid-action checkout inside the clone, whose scripts after runs with the token", () => {
    const m = machine();
    // The clone becomes the machine's whole directory, droid-action included.
    fs.rmSync(path.join(m.checkout, ".git"), { recursive: true });
    spawnSync("git", ["init", "-q", m.root]);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ado-outside-"));
    dirs.push(outside);
    const runnerTemp = path.join(outside, "runner-temp");
    fs.mkdirSync(runnerTemp);
    fs.cpSync(path.join(m.root, "bin"), path.join(outside, "bin"), {
      recursive: true,
    });
    const run = m.run("before", {
      RUNNER_TEMP: runnerTemp,
      PATH: `${path.join(outside, "bin")}:/usr/bin:/bin`,
      HOME: outside,
    });
    expect(run.status).toBe(1);
    expect(run.entrypoints).toEqual([]);
    expect(
      fs.readFileSync(
        path.join(runnerTemp, "azure-devops-review/before-error"),
        "utf8",
      ),
    ).toContain("droid-action must be outside the clone");
  });

  it("refuses a relative RUNNER_TEMP before running anything", () => {
    for (const part of ["before", "validate", "after"] as const) {
      const m = machine();
      const run = m.run(part, { RUNNER_TEMP: "runner-temp" });
      expect(run.status).toBe(1);
      expect(run.calls).toBe("");
      expect(run.stderr).toContain("RUNNER_TEMP must be an absolute path.");
    }
  });

  // With the token in the environment, a command looked up in the clone, or
  // config read from a HOME in it, would be the pull request's to choose.
  it.each([
    [
      "an empty PATH entry",
      (m: Machine) => ({ PATH: `${m.bin}::/usr/bin:/bin` }),
      "PATH must not hold an empty entry",
    ],
    [
      "a relative PATH entry",
      () => ({ PATH: "bin:/usr/bin:/bin" }),
      "PATH and HOME must hold absolute directories only, not bin.",
    ],
    [
      "a PATH entry in the clone",
      (m: Machine) => ({
        PATH: `${m.bin}:${inClone(m, "tools")}:/usr/bin:/bin`,
      }),
      "PATH and HOME must be outside the clone",
    ],
    [
      "a PATH entry linking into the clone",
      (m: Machine) => {
        const link = path.join(m.root, "linked-tools");
        fs.symlinkSync(inClone(m, "tools"), link);
        return { PATH: `${m.bin}:${link}:/usr/bin:/bin` };
      },
      "PATH and HOME must be outside the clone",
    ],
    [
      "a HOME in the clone",
      (m: Machine) => ({ HOME: inClone(m, "home") }),
      "PATH and HOME must be outside the clone",
    ],
    [
      "a relative HOME",
      () => ({ HOME: "home" }),
      "PATH and HOME must hold absolute directories only, not home.",
    ],
    [
      "a PATH entry in the clone that does not exist yet",
      (m: Machine) => ({
        PATH: `${m.bin}:${path.join(m.checkout, "node_modules/.bin")}:/usr/bin:/bin`,
      }),
      "PATH and HOME must be outside the clone",
    ],
    [
      "a HOME in the clone that does not exist yet",
      (m: Machine) => ({ HOME: path.join(m.checkout, "later/home") }),
      "PATH and HOME must be outside the clone",
    ],
    [
      "a PATH entry linking to a directory that does not exist yet",
      (m: Machine) => {
        const link = path.join(m.root, "linked-later");
        fs.symlinkSync(path.join(m.checkout, "later"), link);
        return { PATH: `${m.bin}:${link}:/usr/bin:/bin` };
      },
      "PATH and HOME must not hold a link to a missing directory",
    ],
    [
      "a PATH entry with .. where a directory does not exist yet",
      (m: Machine) => ({
        PATH: `${m.bin}:${m.root}/later/../checkout/tools:/usr/bin:/bin`,
      }),
      "PATH and HOME must not hold . or ..",
    ],
    [
      "a newline in PATH",
      (m: Machine) => ({
        PATH: `${m.bin}:/usr/bin:/bin\n${inClone(m, "tools")}`,
      }),
      "PATH and HOME must not hold a newline.",
    ],
    [
      "a newline in HOME",
      (m: Machine) => ({ HOME: `${m.home}\n${inClone(m, "home")}` }),
      "PATH and HOME must not hold a newline.",
    ],
  ])(
    "refuses %s before running anything, in before and after",
    (_name, env, message) => {
      for (const part of ["before", "after"] as const) {
        const m = machine();
        const run = m.run(part, env(m));
        expect(run.status).toBe(1);
        expect(run.calls).toBe("");
        expect(run.stderr).toContain(message);
        expect(run.stderr).not.toContain(PAT);
      }
    },
  );

  it("keeps before's and after's work in the state directory, whatever TMPDIR is", () => {
    const m = machine();
    const missing = path.join(m.root, "no-such-tmp");
    expect(m.run("before", { TMPDIR: missing }).status).toBe(0);
    expect(m.run("validate").status).toBe(0);
    expect(m.run("after", { TMPDIR: missing }).status).toBe(0);
    // Nor does one the session user could change stop a split run.
    const s = machine();
    const open = path.join(s.root, "open-tmp");
    fs.mkdirSync(open);
    fs.chmodSync(open, 0o777);
    const run = s.run("before", { ...splitUser(s.root).env, TMPDIR: open });
    expect(run.entrypoints).toContain(
      "src/entrypoints/azure-devops-prepare.ts",
    );
  });

  it("refuses a linked worktree as the clone when SESSION_USER is set", () => {
    const m = machine();
    const user = splitUser(m.root);
    const commit = (dir: string) =>
      gitIn(
        dir,
        "-c",
        "user.email=t@example.com",
        "-c",
        "user.name=T",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "base",
      );
    // Its own .git passes, up to the steps only root can do.
    commit(m.checkout);
    const own = m.run("before", { ...user.env, CDPATH: "." });
    expect(own.entrypoints).toContain(
      "src/entrypoints/azure-devops-prepare.ts",
    );
    expect(own.status).toBe(1);

    const linked = machine();
    const main = path.join(linked.root, "main");
    spawnSync("git", ["init", "-q", main]);
    commit(main);
    fs.rmSync(linked.checkout, { recursive: true });
    gitIn(main, "worktree", "add", "-q", linked.checkout);
    const run = linked.run("before", {
      ...splitUser(linked.root).env,
      CDPATH: ".",
    });
    expect(run.status).toBe(1);
    expect(run.entrypoints).toEqual([]);
    expect(fs.readFileSync(linked.beforeErrorFile, "utf8")).toContain(
      "The clone's git directory must be its own .git",
    );
  });

  it("reviews a clone that has a linked worktree", () => {
    const m = machine();
    gitIn(
      m.checkout,
      "-c",
      "user.email=t@example.com",
      "-c",
      "user.name=T",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "base",
    );
    gitIn(m.checkout, "worktree", "add", "-q", path.join(m.root, "linked"));
    expect(m.run("before").status).toBe(0);
  });

  it.each([
    ["fail-after-status", "Could not fetch the pull request head\n"],
    ["crash", "Preparing the review failed with exit status 3.\n"],
  ])(
    "leaves the reason for after when prepare fails (%s)",
    (STUB_RUN, error) => {
      const m = machine();
      const run = m.run("before", { STUB_RUN });
      expect(run.status).toBe(1);
      expect(fs.readFileSync(m.beforeErrorFile, "utf8")).toBe(error);
      expect(fs.existsSync(m.stateFile)).toBe(false);
    },
  );

  it("runs without SESSION_FACTORY_ENV, which only validate uses", () => {
    const m = machine();
    expect(m.run("before", { SESSION_FACTORY_ENV: "" }).status).toBe(0);
  });

  function mockHandoff(m: Machine) {
    const user = splitUser(m.root);
    for (const [name, body] of [
      ["chown", `echo "chown $*" >> "${m.root}/calls.log"`],
      // Runs the command as this user: the test is not root.
      [
        "runuser",
        `echo "runuser $*" >> "${m.root}/calls.log"\nshift 3\nexec "$@"`,
      ],
    ])
      fs.writeFileSync(
        path.join(m.root, "bin", name!),
        `#!/usr/bin/env bash\n${body}\n`,
        { mode: 0o755 },
      );
    return user;
  }

  it.each([
    "sibling",
    "dormant",
    "include.path",
    "includeIf",
    "remote URL",
    "pushurl",
    "insteadOf",
    "binary",
    "nested objects",
  ])("refuses hidden Git metadata before handoff: %s", (scenario) => {
    const m = machine();
    const git = path.join(m.checkout, ".git");
    const sibling = path.join(git, "worktrees/other");
    fs.mkdirSync(sibling, { recursive: true });
    const config = path.join(sibling, "config.worktree");
    const header = `[http "https://example.invalid/"]\nextraheader = Authorization: Basic ${BASIC}\n`;
    if (scenario === "sibling") {
      gitIn(m.checkout, "config", "extensions.worktreeConfig", "true");
      fs.writeFileSync(config, header);
    } else if (scenario === "dormant") {
      fs.writeFileSync(path.join(git, "config.worktree"), header);
    } else if (scenario.startsWith("include")) {
      const section =
        scenario === "include.path" ? "include" : 'includeIf "onbranch:other"';
      fs.writeFileSync(config, `[${section}]\npath = extra settings\n`);
      fs.writeFileSync(path.join(sibling, "extra settings"), header);
    } else if (scenario === "binary") {
      fs.writeFileSync(path.join(git, "data\nfile"), `\0${PAT}\0`);
    } else if (scenario === "nested objects") {
      fs.mkdirSync(path.join(sibling, "objects"));
      fs.writeFileSync(path.join(sibling, "objects/data"), PAT);
    } else {
      const url = `https://bot:${PAT}@example.invalid/`;
      fs.writeFileSync(
        config,
        scenario === "insteadOf"
          ? `[url "${url}"]\ninsteadOf = test:\n`
          : `[remote "origin"]\n${scenario === "pushurl" ? "pushurl" : "url"} = ${url}\n`,
      );
    }
    const run = m.run("before", mockHandoff(m).env);
    expect(run.status).toBe(1);
    expect(run.calls).toBe("");
    const error = fs.readFileSync(m.beforeErrorFile, "utf8");
    expect(error).toContain("Git metadata");
    expect(error + run.stdout + run.stderr).not.toContain(PAT);
    expect(error + run.stdout + run.stderr).not.toContain(BASIC);
  });

  it.each([
    ["config.worktree", "build", ""],
    ["included", "build", ""],
    ["config.worktree", "", ""],
    ["config.worktree", "x", ""],
    ["config.worktree", "xy", ""],
    ["config.worktree", "xyz", ""],
    ["config.worktree", "builder", ""],
    ["included", "user", ":suffix"],
  ])("refuses an encoded PAT in dormant %s (%s%s)", (file, user, suffix) => {
    const m = machine();
    const dir = path.join(m.checkout, ".git");
    if (file === "included") {
      fs.writeFileSync(
        path.join(dir, "config.worktree"),
        "[include]\npath = included\n",
      );
    }
    const encoded = Buffer.from(`${user}:${PAT}${suffix}`).toString("base64");
    fs.writeFileSync(
      path.join(dir, file!),
      `[http]\nextraheader = Authorization: Basic ${encoded}\n`,
    );
    const run = m.run("before", mockHandoff(m).env);
    expect(run.status).toBe(1);
    expect(run.calls).toBe("");
    const error = fs.readFileSync(m.beforeErrorFile, "utf8");
    expect(error).toContain("Git metadata");
    expect(error + run.stdout + run.stderr).not.toContain(PAT);
    expect(error + run.stdout + run.stderr).not.toContain(encoded);
  });

  it("accepts a pipeline header with a different credential", () => {
    const m = machine();
    const encoded = Buffer.from("build:other-pipeline-marker").toString(
      "base64",
    );
    fs.writeFileSync(
      path.join(m.checkout, ".git/config.worktree"),
      `[http]\nextraheader = Authorization: Basic ${encoded}\n`,
    );
    expect(m.run("before", mockHandoff(m).env).status).toBe(0);
  });

  it("leaves dormant metadata alone without a session-user handoff", () => {
    const m = machine();
    fs.writeFileSync(
      path.join(m.checkout, ".git/config.worktree"),
      `[x]\ny=${PAT}\n`,
    );
    expect(m.run("before").status).toBe(0);
  });

  it("excludes only top-level object storage and does not follow symlinks", () => {
    const m = machine();
    const git = path.join(m.checkout, ".git");
    const outside = path.join(m.root, "outside");
    fs.writeFileSync(outside, PAT);
    fs.symlinkSync(outside, path.join(git, "link"));
    fs.writeFileSync(path.join(git, "objects/data"), PAT);
    fs.writeFileSync(
      path.join(git, "other"),
      "Authorization: Bearer unrelated",
    );
    expect(m.run("before", mockHandoff(m).env).status).toBe(0);
  });

  // Root can read mode-000 files and directories.
  it.each(process.getuid?.() === 0 ? [] : ["file", "directory"])(
    "refuses an unreadable metadata %s",
    (kind) => {
      const m = machine();
      const item = path.join(m.checkout, ".git/unreadable");
      if (kind === "file") fs.writeFileSync(item, "");
      else fs.mkdirSync(item);
      fs.chmodSync(item, 0);
      try {
        const run = m.run("before", mockHandoff(m).env);
        expect(run.status).toBe(1);
        expect(run.calls).toBe("");
        expect(run.stderr).toContain("Git metadata");
      } finally {
        fs.chmodSync(item, 0o700);
      }
    },
  );

  it("checks the head out after handing the clone over, as the session user, with none of before's environment", () => {
    const m = machine();
    const user = mockHandoff(m);
    const run = m.run("before", user.env);
    expect(run.status).toBe(0);
    const lines = run.calls.split("\n");
    const chown = lines.findIndex((l) => l.startsWith("chown "));
    const git = lines.filter(
      (l) =>
        l.startsWith("runuser ") &&
        l.includes(" -c core.hooksPath=/dev/null ") &&
        / (index-pack|update-ref|checkout|rev-parse) /.test(l),
    );
    expect(chown).toBeGreaterThan(-1);
    expect(lines.indexOf(git[0]!)).toBeGreaterThan(chown);
    // The one read before the handover: the clone's HEAD, for the fetch.
    const head = lines.filter(
      (l) => l.startsWith("runuser ") && l.includes("safe.directory"),
    );
    expect(head).toEqual([
      `runuser -u nobody -- env -i PATH=${m.home}/.bun/bin:${run.path} git --no-pager --no-replace-objects -c safe.directory=${m.checkout} -C ${m.checkout} rev-parse --verify --quiet HEAD`,
    ]);
    expect(lines.indexOf(head[0]!)).toBeLessThan(
      lines.findIndex((l) => l.startsWith("prepare ")),
    );
    const prefix = `runuser -u nobody -- env -i PATH=${m.home}/.bun/bin:${run.path} HOME=${user.home} git --no-pager --no-replace-objects -C ${m.checkout} -c core.hooksPath=/dev/null -c core.fsmonitor=false -c submodule.recurse=false `;
    // Then each filter driver git's config names, here the system's.
    expect(git.map((l) => l.startsWith(prefix))).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(
      git.map((l) =>
        l.replace(/^.* (index-pack|update-ref|checkout|rev-parse) /, "$1 "),
      ),
    ).toEqual([
      "index-pack --stdin",
      `update-ref refs/droid-review/pull/17/head ${m.head}`,
      "checkout --quiet --detach --no-recurse-submodules refs/droid-review/pull/17/head^{commit} --",
      "rev-parse --verify --quiet HEAD^{commit}",
    ]);
    expect(
      gitIn(m.checkout, "rev-parse", "HEAD").stdout.toString().trim(),
    ).toBe(m.head);
    expect(
      gitIn(m.checkout, "rev-parse", "refs/droid-review/pull/17/head")
        .stdout.toString()
        .trim(),
    ).toBe(m.head);
    // The pack is gone, and never was where the session user could read it.
    expect(filesUnder(m.runnerTemp).filter((f) => f.endsWith(".pack"))).toEqual(
      [],
    );
  });

  it("ignores the passwd home and its broken Git config in same-user mode", () => {
    const m = machine();
    const other = path.join(m.root, "other-home");
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, ".gitconfig"), "[broken\n");
    fs.writeFileSync(
      path.join(m.bin, "getent"),
      `#!/bin/sh\necho 'user:x:1000:1000::${other}:/bin/sh'\n`,
      { mode: 0o755 },
    );
    const run = m.run("before");
    expect(run.status).toBe(0);
    expect(run.calls).not.toContain(` HOME=${other} `);
    expect(run.calls).toContain(` HOME=${m.home} git `);
    expect(
      gitIn(m.checkout, "rev-parse", "HEAD").stdout.toString().trim(),
    ).toBe(m.head);
  });

  it("checks out with the runner's HOME when the same user has no passwd entry", () => {
    const m = machine();
    fs.writeFileSync(path.join(m.root, "bin/getent"), "#!/bin/sh\nexit 2\n", {
      mode: 0o755,
    });
    const run = m.run("before");
    expect(run.status).toBe(0);
    const checkout = run.calls
      .split("\n")
      .find((l) => l.startsWith("env -i ") && l.includes(" checkout "));
    expect(checkout).toContain(` HOME=${m.home} git `);
    expect(
      gitIn(m.checkout, "rev-parse", "HEAD").stdout.toString().trim(),
    ).toBe(m.head);
  });

  it("checks out with an empty HOME, never root's, when SESSION_USER has none", () => {
    const m = machine();
    fs.writeFileSync(
      path.join(m.root, "bin/getent"),
      "#!/bin/sh\necho 'nobody:x:65534:65534:::/bin/sh'\n",
      { mode: 0o755 },
    );
    const homes = path.join(m.root, "homes");
    for (const [name, body] of [
      ["chown", "true"],
      [
        "runuser",
        // Records HOME's contents while the command runs.
        `shift 3\nfor a in "$@"; do case "$a" in HOME=*) h="\${a#HOME=}"; echo "$h $(ls -A "$h" | wc -l)" >> "${homes}" ;; esac; done\nexec "$@"`,
      ],
    ])
      fs.writeFileSync(
        path.join(m.root, "bin", name!),
        `#!/usr/bin/env bash\n${body}\n`,
        { mode: 0o755 },
      );
    const run = m.run("before", { SESSION_USER: "nobody" });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    const used = fs.readFileSync(homes, "utf8").trim().split("\n");
    expect(used.length).toBeGreaterThan(0);
    for (const line of used) {
      const [home, entries] = line.split(" ");
      expect(home).not.toBe(m.home);
      expect(home!.startsWith(`${m.stateDir}/`)).toBe(true);
      expect(entries).toBe("0");
      expect(fs.existsSync(home!)).toBe(false);
    }
  });

  it("adds and checks the head out running nothing the clone's config names, files as stored", () => {
    const m = machine();
    const ran = path.join(m.root, "ran");
    fs.mkdirSync(ran);
    const script = (name: string) => {
      const file = path.join(m.root, name);
      fs.writeFileSync(
        file,
        `#!/bin/sh\necho ran > '${ran}/${path.basename(name)}'\ncat\n`,
        { mode: 0o755 },
      );
      return file;
    };
    const commit = (...args: string[]) =>
      gitIn(
        m.checkout,
        "-c",
        "user.email=t@example.com",
        "-c",
        "user.name=T",
        "commit",
        "-q",
        ...args,
      );
    commit("--allow-empty", "-m", "base");
    // The head is in another repository, as the pull request's is.
    const pr = path.join(m.root, "pr");
    gitIn(m.root, "clone", "-q", m.checkout, pr);
    fs.mkdirSync(path.join(pr, "src"));
    fs.writeFileSync(path.join(pr, "src/run.ts"), "run\n");
    fs.writeFileSync(
      path.join(pr, ".gitattributes"),
      "src/** filter=convert\n",
    );
    gitIn(pr, "add", "-A");
    gitIn(
      pr,
      "-c",
      "user.email=t@example.com",
      "-c",
      "user.name=T",
      "commit",
      "-q",
      "-m",
      "head",
    );
    const head = gitIn(pr, "rev-parse", "HEAD").stdout.toString().trim();
    fs.mkdirSync(path.join(m.root, "hooks"));
    for (const hook of ["post-checkout", "reference-transaction"])
      script(`hooks/${hook}`);
    // The clone borrows objects, so git there could list an alternate's refs.
    fs.writeFileSync(
      path.join(m.checkout, ".git/objects/info/alternates"),
      `${path.join(m.root, "src/.git/objects")}\n`,
    );
    for (const [key, value] of [
      ["core.hooksPath", path.join(m.root, "hooks")],
      ["core.fsmonitor", script("fsmonitor")],
      ["filter.convert.smudge", `sh ${script("convert")}`],
      ["filter.convert.required", "true"],
      ["submodule.recurse", "true"],
      ["core.alternateRefsCommand", script("alternate-refs")],
      ["protocol.ext.allow", "always"],
      [`url.ext::sh -c ${script("ext")}% #.insteadOf`, "/"],
      ["core.gitProxy", script("git-proxy")],
      ["url.git://example.invalid/.insteadOf", "file:"],
    ])
      gitIn(m.checkout, "config", key!, value!);
    const run = m.run("before", {
      AZURE_DEVOPS_HEAD_SHA: head,
      STUB_SRC: pr,
    });
    expect(run.status).toBe(0);
    expect(
      gitIn(m.checkout, "rev-parse", "HEAD").stdout.toString().trim(),
    ).toBe(head);
    expect(fs.readdirSync(ran)).toEqual([]);
    expect(fs.readFileSync(path.join(m.checkout, "src/run.ts"), "utf8")).toBe(
      "run\n",
    );
  });
  it("refuses a PATH entry in the clone that only the checkout would create", () => {
    const m = machine();
    // The pull request adds node_modules/.bin/rm and mv.
    const pr = path.join(m.root, "pr");
    gitIn(m.root, "init", "-q", pr);
    fs.mkdirSync(path.join(pr, "node_modules/.bin"), { recursive: true });
    for (const name of ["rm", "mv"])
      fs.writeFileSync(
        path.join(pr, "node_modules/.bin", name),
        `#!/bin/sh\necho "the pull request's ${name}" >> '${path.join(m.root, "calls.log")}'\n`,
        { mode: 0o755 },
      );
    gitIn(pr, "add", "-A");
    gitIn(
      pr,
      "-c",
      "user.email=t@example.com",
      "-c",
      "user.name=T",
      "commit",
      "-q",
      "-m",
      "head",
    );
    const run = m.run("before", {
      PATH: `${m.bin}:${path.join(m.checkout, "node_modules/.bin")}:/usr/bin:/bin`,
      AZURE_DEVOPS_HEAD_SHA: gitIn(pr, "rev-parse", "HEAD")
        .stdout.toString()
        .trim(),
      STUB_SRC: pr,
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("PATH and HOME must be outside the clone");
    expect(run.calls).toBe("");
    expect(fs.existsSync(path.join(m.checkout, "node_modules"))).toBe(false);
  });

  it("takes a PATH entry outside the clone that does not exist yet", () => {
    const m = machine();
    const run = m.run("before", {
      PATH: `${m.bin}:${path.join(m.root, "later/bin")}:/usr/bin:/bin`,
    });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
  });

  it.skipIf(!SCRIPT)(
    "starts no pager the clone's config names, with a terminal for output",
    () => {
      const m = machine();
      const ran = path.join(m.root, "ran");
      fs.mkdirSync(ran);
      const pager = path.join(m.root, "pager");
      fs.writeFileSync(pager, `#!/bin/sh\necho ran >> '${ran}/pager'\ncat\n`, {
        mode: 0o755,
      });
      for (const command of [
        "index-pack",
        "update-ref",
        "checkout",
        "rev-parse",
        "config",
      ])
        gitIn(m.checkout, "config", `pager.${command}`, pager);
      const run = m.run("before", {}, { tty: true });
      expect(run.status).toBe(0);
      expect(fs.readdirSync(ran)).toEqual([]);
      expect(
        gitIn(m.checkout, "rev-parse", "HEAD").stdout.toString().trim(),
      ).toBe(m.head);
    },
  );

  it("checks out the head's tree, whatever replace ref the clone has for it", () => {
    const m = machine();
    gitIn(
      m.checkout,
      "-c",
      "user.email=t@example.com",
      "-c",
      "user.name=T",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "base",
    );
    // Another commit, whose tree has a file the head's has not.
    fs.writeFileSync(path.join(m.checkout, "replaced.txt"), "not the head\n");
    gitIn(m.checkout, "add", "replaced.txt");
    gitIn(
      m.checkout,
      "-c",
      "user.email=t@example.com",
      "-c",
      "user.name=T",
      "commit",
      "-q",
      "-m",
      "other",
    );
    const other = gitIn(m.checkout, "rev-parse", "HEAD")
      .stdout.toString()
      .trim();
    gitIn(m.checkout, "reset", "-q", "--hard", "HEAD~1");
    // update-ref, since git replace wants the head, which the clone lacks.
    gitIn(m.checkout, "update-ref", `refs/replace/${m.head}`, other);
    const run = m.run("before");
    expect(run.status).toBe(0);
    expect(fs.existsSync(path.join(m.checkout, "replaced.txt"))).toBe(false);
    expect(
      gitIn(m.checkout, "--no-replace-objects", "rev-parse", "HEAD")
        .stdout.toString()
        .trim(),
    ).toBe(m.head);
  });

  it.each(["SHA", "review ref"])(
    "checks out the head, not a branch named like its %s",
    (kind) => {
      const m = machine();
      gitIn(
        m.checkout,
        "-c",
        "user.email=t@example.com",
        "-c",
        "user.name=T",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "other",
      );
      const branch = kind === "SHA" ? m.head : "refs/droid-review/pull/17/head";
      expect(gitIn(m.checkout, "branch", branch, "HEAD").status).toBe(0);
      const run = m.run("before");
      expect(run.status).toBe(0);
      expect(
        gitIn(m.checkout, "rev-parse", "HEAD").stdout.toString().trim(),
      ).toBe(m.head);
    },
  );

  it("fails when the checkout leaves HEAD anywhere but the head", () => {
    const m = machine();
    // A git whose checkout does nothing.
    fs.writeFileSync(
      path.join(m.bin, "git"),
      `#!/bin/sh\nfor a in "$@"; do [ "$a" = checkout ] && exit 0; done\nexec ${shellQuote(GIT)} "$@"\n`,
      { mode: 0o755 },
    );
    const run = m.run("before");
    expect(run.status).toBe(1);
    expect(fs.readFileSync(m.beforeErrorFile, "utf8")).toBe(
      "Could not check out the pull request head.\n",
    );
    expect(fs.existsSync(m.stateFile)).toBe(false);
  });

  it.each(["RUNNER_TEMP", "AZURE_DEVOPS_PAT", "SESSION_FACTORY_DIR"])(
    "fails before doing anything without %s",
    (name) => {
      const m = machine();
      const run = m.run("before", { [name]: "" });
      expect(run.status).toBe(1);
      expect(run.stderr).toContain(name);
      expect(run.entrypoints).toEqual([]);
    },
  );
});

describeLinux("azure-devops/run-review.sh validate (hosted)", () => {
  it("passes the candidate snapshot from a relative TMPDIR", () => {
    const m = machine();
    expect(m.run("before").status).toBe(0);
    fs.mkdirSync(path.join(m.checkout, "relative-temp"));
    const run = m.run("validate", { TMPDIR: "relative-temp" });
    expect(run.status).toBe(0);
    expect(run.calls).toContain("candidate snapshot bytes=16");
  });

  it.each([
    ["missing", "The review session did not write review_candidates.json."],
    ["directory", "review_candidates.json must be a regular file."],
  ])(
    "reports a %s candidate file before preparing the validator",
    (kind, error) => {
      const m = machine();
      expect(m.run("before").status).toBe(0);
      const file = path.join(m.prompts, "review_candidates.json");
      fs.unlinkSync(file);
      if (kind === "directory") fs.mkdirSync(file);
      fs.unlinkSync(path.join(m.bin, "bun"));
      fs.writeFileSync(
        path.join(m.bin, "curl"),
        `#!/bin/bash\necho download >> "${m.root}/calls.log"\nexit 1\n`,
        { mode: 0o755 },
      );
      const run = m.run("validate");
      expect(run.status).toBe(1);
      expect(run.calls).not.toContain("download");
      expect(fs.readFileSync(m.errorFile, "utf8").trim()).toBe(error);
      expect(run.entrypoints).toEqual([]);
      expect(run.calls).not.toContain("droid exec");
    },
  );

  it("rejects candidates that grow during validator setup", () => {
    const m = machine();
    expect(m.run("before").status).toBe(0);
    const file = path.join(m.prompts, "review_candidates.json");
    fs.writeFileSync(file, '{"comments":[]}'.padEnd(16 * 1024 * 1024));
    // Directory creation happens after the original size check.
    fs.writeFileSync(
      path.join(m.bin, "mktemp"),
      `#!/bin/bash\nprintf ' ' >> "$REVIEW_CANDIDATES_PATH"\nexec /usr/bin/mktemp "$@"\n`,
      { mode: 0o755 },
    );
    const run = m.run("validate");
    expect(run.status).toBe(1);
    expect(fs.readFileSync(m.errorFile, "utf8").trim()).toBe(
      "review_candidates.json exceeds the size limit.",
    );
    expect(run.entrypoints).toEqual([]);
    expect(run.calls).not.toContain("droid exec");
  });

  it("checks the candidate size before preparing the validator prompt", () => {
    const m = machine();
    expect(m.run("before").status).toBe(0);
    const file = path.join(m.prompts, "review_candidates.json");
    fs.writeFileSync(file, '{"comments":[]}'.padEnd(16 * 1024 * 1024));
    fs.appendFileSync(file, " ");
    const run = m.run("validate");
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(
      "review_candidates.json exceeds the size limit",
    );
    expect(run.entrypoints).toEqual([]);
    expect(run.calls).not.toContain("droid exec");
    fs.truncateSync(file, 16 * 1024 * 1024);
    const exact = m.run("validate");
    expect(exact.status).toBe(0);
    expect(exact.calls).toContain("candidate snapshot bytes=16777216");
  });

  it("records a failed Droid validator process and posts no findings", () => {
    const m = machine();
    expect(m.run("before").status).toBe(0);
    fs.writeFileSync(path.join(m.root, "droid-fails"), "");
    const validate = m.run("validate");
    expect(validate.calls).toContain("droid exec");
    expect(validate.status).toBe(1);
    expect(fs.readFileSync(m.errorFile, "utf8").trim()).toBe(
      "The validator pass failed.",
    );
    const after = m.run("after", { VALIDATE_RESULT: "failed" });
    expect(after.status).toBe(1);
    expect(after.entrypoints).toEqual([
      "src/entrypoints/azure-devops-update-comment-link.ts",
    ]);
    expect(after.calls).toContain(
      "finish success=false error=[The validator pass failed.]",
    );
  });

  it("runs the validator without the token, in an allowlisted environment", () => {
    const m = machine();
    expect(m.run("before").status).toBe(0);
    const run = m.run("validate", { CALLER_SETTING: "kept out" });
    expect(run.status).toBe(0);
    expect(run.entrypoints).toEqual([
      "src/entrypoints/azure-devops-prepare-validator.ts",
    ]);
    expect(run.calls).toContain("validator-prompt pat=unset hosted=true");
    expect(run.calls).toContain(
      "--model openai-latest-fast --reasoning-effort high --tag tag-v",
    );
    const { PWD, SHLVL, _, ...validatorEnv } = run.validatorEnv!;
    expect(validatorEnv).toEqual({
      PATH: expect.any(String),
      HOME: expect.any(String),
      FACTORY_API_KEY: "fk-123",
      FACTORY_ENV: "session-env",
      FACTORY_DROID_AUTO_UPDATE_ENABLED: "false",
      FACTORY_REVIEW_BASE_REF: BASE,
    });
    // Any user can read a process's arguments.
    expect(run.calls).toContain("droid exec");
    expect(run.calls).not.toContain("fk-123");
    // Nothing reads a copy; the caller logs the output.
    expect(fs.existsSync(path.join(m.prompts, "pass2-output.jsonl"))).toBe(
      false,
    );
  });

  it.each(["AZURE_DEVOPS_PAT", "SYSTEM_ACCESSTOKEN", "AZURE_DEVOPS_EXT_PAT"])(
    "refuses to run when given %s, naming it but not its value",
    (name) => {
      const m = machine();
      expect(m.run("before").status).toBe(0);
      fs.writeFileSync(m.validatedFile, "stale");
      const run = m.run("validate", { [name]: "token-value-xyz" });
      expect(run.status).toBe(1);
      expect(run.entrypoints).toEqual([]);
      expect(run.calls).not.toContain("droid exec");
      expect(run.stderr).toContain(name);
      expect(run.stdout + run.stderr).not.toContain("token-value-xyz");
      expect(fs.readFileSync(m.errorFile, "utf8")).toContain(name);
      // Refused before anything else, so nothing was removed either.
      expect(fs.readFileSync(m.validatedFile, "utf8")).toBe("stale");
    },
  );

  it("keeps the allowlist whatever names the caller exported", () => {
    const m = machine();
    expect(m.run("before").status).toBe(0);
    const clashing = Object.fromEntries(
      [
        "name",
        "base",
        "api_key",
        "path",
        "home",
        "factory_env",
        "api_base",
      ].map((n) => [n, `caller-${n}`]),
    );
    const run = m.run("validate", {
      ...clashing,
      FACTORY_API_BASE_URL: "https://api.example.test",
    });
    expect(run.status).toBe(0);
    const { PWD, SHLVL, _, ...validatorEnv } = run.validatorEnv!;
    expect(validatorEnv).toEqual({
      PATH: expect.any(String),
      HOME: expect.any(String),
      FACTORY_API_KEY: "fk-123",
      FACTORY_ENV: "session-env",
      FACTORY_DROID_AUTO_UPDATE_ENABLED: "false",
      FACTORY_REVIEW_BASE_REF: BASE,
      FACTORY_API_BASE_URL: "https://api.example.test",
    });
  });

  it("runs no validator when it cannot remove an earlier result", () => {
    const m = machine();
    expect(m.run("before").status).toBe(0);
    // A directory rm -f cannot remove, left by the session.
    fs.mkdirSync(path.join(m.validatedFile, "planted"), { recursive: true });
    const run = m.run("validate");
    expect(run.status).toBe(1);
    expect(run.entrypoints).toEqual([]);
    expect(run.calls).not.toContain("droid exec");
  });

  it("gives the validator a base that never resolves when prepare found none", () => {
    const m = machine();
    expect(m.run("before", { STUB_BASE: "" }).status).toBe(0);
    const run = m.run("validate");
    expect(run.status).toBe(0);
    expect(run.validatorEnv?.FACTORY_REVIEW_BASE_REF).toBe(
      UNRESOLVABLE_REVIEW_BASE_REF,
    );
  });

  it("refuses an oversized Git config count without scanning the declared range", () => {
    const m = machine();
    const run = m.run(
      "validate",
      { GIT_CONFIG_COUNT: "2147483648" },
      { timeout: 2000 },
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("GIT_CONFIG_");
  });

  it.each([
    [
      "an index beyond the declared count",
      {
        GIT_CONFIG_COUNT: "0",
        GIT_CONFIG_KEY_7: "http.extraheader",
        GIT_CONFIG_VALUE_7: "AUTHORIZATION: Basic header-value-xyz",
      },
    ],
    [
      "a GIT_CONFIG_KEY",
      {
        GIT_CONFIG_COUNT: "2",
        GIT_CONFIG_KEY_0: "safe.directory",
        GIT_CONFIG_VALUE_0: "*",
        GIT_CONFIG_KEY_1: "http.https://dev.azure.com/acme/.extraHeader",
        GIT_CONFIG_VALUE_1: "AUTHORIZATION: Basic header-value-xyz",
      },
    ],
    [
      "a zero-padded GIT_CONFIG_COUNT, which git reads as decimal (010)",
      {
        GIT_CONFIG_COUNT: "010",
        GIT_CONFIG_KEY_9: "http.https://dev.azure.com/acme/.extraHeader",
        GIT_CONFIG_VALUE_9: "AUTHORIZATION: Basic header-value-xyz",
      },
    ],
    [
      "a zero-padded GIT_CONFIG_COUNT that is no octal number (08)",
      {
        GIT_CONFIG_COUNT: "08",
        GIT_CONFIG_KEY_7: "http.https://dev.azure.com/acme/.extraHeader",
        GIT_CONFIG_VALUE_7: "AUTHORIZATION: Basic header-value-xyz",
      },
    ],
    [
      "GIT_CONFIG_PARAMETERS",
      {
        GIT_CONFIG_PARAMETERS:
          "'http.extraheader'='AUTHORIZATION: Basic header-value-xyz'",
      },
    ],
  ])("refuses an http.extraheader in %s", (_, gitEnv) => {
    const m = machine();
    expect(m.run("before").status).toBe(0);
    const run = m.run("validate", gitEnv);
    expect(run.status).toBe(1);
    expect(run.entrypoints).toEqual([]);
    expect(fs.readFileSync(m.errorFile, "utf8")).toContain("http.extraheader");
    expect(run.stdout + run.stderr).not.toContain("header-value-xyz");
  });

  it("runs with other GIT_CONFIG_* settings and without SESSION_FACTORY_DIR", () => {
    const m = machine();
    expect(m.run("before").status).toBe(0);
    const run = m.run("validate", {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "safe.directory",
      GIT_CONFIG_VALUE_0: "*",
      SESSION_FACTORY_DIR: "",
    });
    expect(run.status).toBe(0);
    expect(run.calls).toContain("droid exec");
  });

  it("runs nothing without FACTORY_API_KEY and leaves after the reason", () => {
    const m = machine();
    expect(m.run("before").status).toBe(0);
    fs.writeFileSync(m.errorFile, "stale error\n");
    const run = m.run("validate", { FACTORY_API_KEY: "" });
    expect(run.status).toBe(1);
    expect(run.entrypoints).toEqual([]);
    expect(fs.readFileSync(m.errorFile, "utf8")).toBe(
      "FACTORY_API_KEY is required for the validator pass.\n",
    );
  });
});

describeLinux("azure-devops/run-review.sh after (hosted)", () => {
  it.each(["session", "validator", "caller"])(
    "does not log raw %s errors",
    (source) => {
      const m = machine();
      expect(m.run("before").status).toBe(0);
      const detail = "synthetic-private-diagnostic";
      if (source === "validator") fs.writeFileSync(m.errorFile, detail);
      const run = m.run(
        "after",
        source === "session"
          ? { SESSION_ERROR_MESSAGE: detail }
          : {
              VALIDATE_RESULT: "failed",
              VALIDATE_ERROR_MESSAGE: source === "caller" ? detail : "fallback",
            },
      );
      expect(run.status).toBe(1);
      expect(run.calls).toContain(`finish success=false error=[${detail}]`);
      expect(run.stdout + run.stderr).not.toContain(detail);
    },
  );

  it.each(["succeeded", "failed"])(
    "uses bounded session-user reads before privileged finalization (%s)",
    (result) => {
      const m = machine();
      expect(m.run("before").status).toBe(0);
      expect(m.run("validate").status).toBe(0);
      const user = splitUser(m.root);
      fs.writeFileSync(
        path.join(m.root, "bin/runuser"),
        `#!/usr/bin/env bash
echo "runuser $*" >> "${m.root}/calls.log"
shift 3
exec "$@"
`,
        { mode: 0o755 },
      );
      fs.writeFileSync(m.errorFile, "validation failed");
      const run = m.run("after", { ...user.env, VALIDATE_RESULT: result });
      const success = result === "succeeded";
      expect(run.status).toBe(success ? 0 : 1);
      const lines = run.calls.split("\n");
      const post = lines.findIndex((l) =>
        l.startsWith(success ? "post pat=set" : "finish success=false"),
      );
      expect(post).toBeGreaterThan(0);
      const reads = lines
        .slice(0, post)
        .filter((l) => l.startsWith("runuser "));
      const prefix = "runuser -u nobody -- timeout 30 head -c";
      expect(reads).toEqual(
        success
          ? ["validated", "candidates"].map(
              (name) =>
                `${prefix} 16777217 -- ${m.prompts}/review_${name}.json`,
            )
          : [`${prefix} 2000 -- ${m.errorFile}`],
      );
      if (!success)
        expect(run.calls).toContain(
          "finish success=false error=[validation failed]",
        );
    },
  );

  it.each(["validated", "candidates"])(
    "rejects a truncated %s artifact but accepts the exact size limit",
    (name) => {
      const m = machine();
      expect(m.run("before").status).toBe(0);
      expect(m.run("validate").status).toBe(0);
      const file = path.join(m.prompts, `review_${name}.json`);
      const json = name === "validated" ? '{"results":[]}' : '{"comments":[]}';
      fs.writeFileSync(file, json.padEnd(16 * 1024 * 1024));
      fs.appendFileSync(file, "!");
      const run = m.run("after");
      expect(run.status).toBe(1);
      expect(run.entrypoints).toEqual([]);
      fs.truncateSync(file, 16 * 1024 * 1024);
      expect(m.run("after").status).toBe(0);
    },
  );

  it("does not promote a previous launcher's failure report to success", () => {
    const m = machine();
    expect(m.run("before").status).toBe(0);
    fs.writeFileSync(
      path.join(m.stateDir, "review_post_results.json"),
      '{"failed":1}',
    );
    const run = m.run("after");
    expect(run.status).toBe(1);
    expect(run.entrypoints).toEqual([]);
  });

  it("does not publish if syncing the pending marker fails", () => {
    const m = machine();
    expect(m.run("before").status).toBe(0);
    fs.writeFileSync(path.join(m.bin, "sync"), "#!/bin/bash\nexit 1\n", {
      mode: 0o755,
    });
    const run = m.run("after");
    expect(run.status).toBe(1);
    expect(run.entrypoints).toEqual([]);
    fs.unlinkSync(path.join(m.bin, "sync"));
    expect(m.run("after").entrypoints).toEqual([]);
  });

  it("stops when the result cannot be promoted to a receipt", () => {
    const m = machine();
    expect(m.run("before").status).toBe(0);
    fs.writeFileSync(path.join(m.bin, "mv"), "#!/bin/bash\nexit 1\n", {
      mode: 0o755,
    });
    const run = m.run("after");
    expect(run.status).toBe(1);
    expect(run.entrypoints).toEqual([
      "src/entrypoints/azure-devops-post-review.ts",
    ]);
    fs.unlinkSync(path.join(m.bin, "mv"));
    expect(m.run("after").entrypoints).toEqual([]);
  });

  it.each(["65", "66", "137", "78", "1", "missing"])(
    "does not replay a post without confirmed success (%s)",
    (status) => {
      const m = machine();
      expect(m.run("before").status).toBe(0);
      const run = m.run(
        "after",
        status === "missing"
          ? { STUB_NO_RESULT: "1" }
          : { STUB_POST_FAIL: status },
      );
      expect(run.status).toBe(status === "78" ? 0 : 1);
      expect(run.entrypoints).toEqual([
        "src/entrypoints/azure-devops-post-review.ts",
        ...(status === "1"
          ? ["src/entrypoints/azure-devops-update-comment-link.ts"]
          : []),
      ]);
      const retry = m.run("after", { VALIDATE_RESULT: "failed" });
      expect(retry.status).toBe(status === "78" ? 0 : 1);
      expect(retry.entrypoints).toEqual([]);
    },
  );

  it("retries only finalization after confirmed posting, then closes the run", () => {
    const m = machine();
    expect(m.run("before").status).toBe(0);
    expect(m.run("after", { STUB_FINISH_FAIL: "1" }).status).toBe(1);
    const retry = m.run("after", { VALIDATE_RESULT: "failed" });
    expect(retry.status).toBe(0);
    expect(retry.entrypoints).toEqual([
      "src/entrypoints/azure-devops-update-comment-link.ts",
    ]);
    expect(retry.calls).toContain("finish success=true");
    expect(m.run("after").entrypoints).toEqual([]);
  });

  it("stops after invalid hosted output without running the provider finalizer", () => {
    const m = machine();
    expect(m.run("before").status).toBe(0);
    expect(m.run("validate").status).toBe(0);
    const run = m.run("after", { STUB_POST_FAIL: "65" });
    expect(run.status).toBe(1);
    expect(run.entrypoints).toEqual([
      "src/entrypoints/azure-devops-post-review.ts",
    ]);
  });

  it("posts the session's validated findings and the diff before kept", () => {
    const m = machine();
    expect(m.run("before").status).toBe(0);
    expect(m.run("validate").status).toBe(0);
    // The session rewrites the diff it was given; after posts against before's copy.
    fs.writeFileSync(path.join(m.prompts, "pr.diff"), "planted\n");
    const run = m.run("after");
    expect(run.status).toBe(0);
    expect(run.entrypoints).toEqual([
      "src/entrypoints/azure-devops-post-review.ts",
      "src/entrypoints/azure-devops-update-comment-link.ts",
    ]);
    expect(run.calls).toContain(
      `post pat=set validated=approved diff=${path.join(m.stateDir, "pr.diff")}:diff --git a/app.ts b/app.ts git_dir=/dev/null`,
    );
    expect(run.calls).toContain("finish success=true error=[]");
  });

  it.each([
    [
      { SESSION_ERROR_MESSAGE: "The review timed out." },
      "The review timed out.",
    ],
    [{ VALIDATE_RESULT: "failed" }, "no candidates"],
    [{ STUB_POST_FAIL: "1" }, "Posting the review failed; see the run log."],
  ])("sets the status to failed instead of posting (%p)", (env, error) => {
    const m = machine();
    expect(m.run("before").status).toBe(0);
    if ("STUB_POST_FAIL" in env) expect(m.run("validate").status).toBe(0);
    else m.run("validate", { STUB_VALIDATOR_FAIL: "1" });
    const run = m.run("after", env);
    expect(run.status).toBe(1);
    expect(run.calls).toContain(`finish success=false error=[${error}]`);
  });

  it.each([
    [
      { SESSION_ERROR_CODE: "model_policy_blocked" },
      "The review session failed.",
    ],
    [
      {
        VALIDATE_RESULT: "failed",
        VALIDATE_ERROR_CODE: "model_policy_blocked",
      },
      "The validator pass failed.",
    ],
  ])(
    "hands the update the error code apart from the error text (%p)",
    (env, error) => {
      const m = machine();
      expect(m.run("before").status).toBe(0);
      const run = m.run("after", env);
      expect(run.status).toBe(1);
      expect(run.calls).toContain(
        `finish success=false error=[${error}] code=[model_policy_blocked]`,
      );
    },
  );

  it("fails the status before set when before failed", () => {
    const m = machine();
    expect(m.run("before", { STUB_RUN: "fail-after-status" }).status).toBe(1);
    const run = m.run("after");
    expect(run.status).toBe(1);
    expect(run.entrypoints).toEqual([
      "src/entrypoints/azure-devops-update-comment-link.ts",
    ]);
    expect(run.calls).toContain(
      "finish success=false error=[Could not fetch the pull request head]",
    );
  });

  it("does nothing when before failed before setting a status", () => {
    const m = machine();
    expect(m.run("before", { STUB_RUN: "fail-early" }).status).toBe(1);
    const run = m.run("after");
    expect(run.status).toBe(0);
    expect(run.entrypoints).toEqual([]);
  });
});

describeLinux("azure-devops/run-review.sh fixes (hosted)", () => {
  it("refuses an unknown part before checking the environment", () => {
    const m = machine();
    const run = m.run("befor" as "before", {
      RUNNER_TEMP: "",
      AZURE_DEVOPS_PAT: "",
    });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain(
      "usage: azure-devops/run-review.sh before|validate|after",
    );
  });

  it("never posts validated findings the validator did not write", () => {
    const m = machine();
    expect(m.run("before").status).toBe(0);
    fs.writeFileSync(m.validatedFile, "planted by the session");
    fs.writeFileSync(path.join(m.root, "droid-writes-nothing"), "");
    expect(m.run("validate").status).toBe(0);
    expect(fs.existsSync(m.validatedFile)).toBe(false);
    const run = m.run("after", { STUB_POST_FAIL: "65" });
    expect(run.status).toBe(1);
    expect(run.calls).toContain("post pat=set validated= ");
    expect(run.entrypoints).toEqual([
      "src/entrypoints/azure-devops-post-review.ts",
    ]);
  });
});
