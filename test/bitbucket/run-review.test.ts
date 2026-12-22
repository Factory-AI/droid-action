import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { testSiblingWorktrees } from "../helpers/sibling-worktrees";
import { BITBUCKET_CREDENTIAL_ENV_VARS } from "../../src/bitbucket/token";

const describeLinux = describe.skipIf(process.platform !== "linux");
const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const TOKEN = "bb-bot-token";
const BASE_REF = "b".repeat(40);
// A session user no real account uses, so the suite always runs the split-user
// branch, whoever runs it; the runuser stub never switches to it.
const SESSION_USER = "droid-session-stub";
const dirs: string[] = [];
// Bun 1.4.5 accepts a hook timeout, but the pinned types omit it.
const afterAllWithTimeout: (fn: () => void, timeout: number) => void = afterAll;
afterAllWithTimeout(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
}, 30_000);

/**
 * Stub `bun` (entrypoints), `git` (logging fetches) and `droid` binaries
 * record how bitbucket/run-review.sh drives them, so every part runs without
 * network, models or root. STUB_RUN picks what bitbucket-prepare.ts made of
 * the event. The validator gets a cleared environment, so the stubs read
 * their settings from stub.env.
 */
const BUN_STUB = `#!/usr/bin/env bash
. "__STUB_DIR__/stub.env"
if [[ "$3" == -e ]]; then exec "__STUB_DIR__/real-bun" "$@"; fi
echo "bun $*" >> "$STUB_LOG"
case "$*" in
  install*) ;;
  *"bitbucket-prepare.ts --check-head") exit "\${STUB_HEAD_CHECK:-0}" ;;
  *bitbucket-prepare.ts)
    echo "prepare cwd=$PWD workdir=$DROID_WORK_DIR token=\${DROID_BITBUCKET_TOKEN-unset} hosted=\${BITBUCKET_HOSTED-unset} prompt=$DROID_PROMPT_FILE" >> "$STUB_LOG"
    echo "prepare clone-headers=$(/usr/bin/git config --local --get-regexp 'extraheader' >/dev/null && echo kept || echo none)" >> "$STUB_LOG"
    if [ -n "\${STUB_FETCH_BASE:-}" ]; then
      (cd "$DROID_WORK_DIR" && git fetch -q --no-tags origin "$STUB_BASE_REF") || exit 1
    fi
    case "\${STUB_RUN:-review}" in
      draft)
        printf '{\\n  "shouldRunReview": false,\\n  "reason": "draft",\\n  "trackingCommentId": null\\n}' > "$DROID_STATE_FILE"
        ;;
      crash)
        printf '{\\n  "shouldRunReview": false,\\n  "reason": "prepare-incomplete",\\n  "trackingCommentId": 99\\n}' > "$DROID_STATE_FILE"
        echo "Invalid .factory/review.yaml: file exceeds 64 KiB" > "$DROID_PREPARE_ERROR_FILE"
        exit 1
        ;;
      review)
        printf '{\\n  "shouldRunReview": true,\\n  "trackingCommentId": 99\\n}' > "$DROID_STATE_FILE"
        [ -n "\${STUB_KILL_BEFORE:-}" ] && { kill -"\${STUB_SIGNAL:-KILL}" "$PPID"; exit 0; }
        mkdir -p "$(dirname "$DROID_PROMPT_FILE")"
        echo "candidates prompt" > "$DROID_PROMPT_FILE"
        echo '{"comments":[]}' > "$REVIEW_CANDIDATES_PATH"
        echo "the diff" > "$(dirname "$DROID_PROMPT_FILE")/pr.diff"
        printf "export RESOLVED_MODEL='openai-latest-premium'\\nexport RESOLVED_REASONING_EFFORT='high'\\nexport FACTORY_REVIEW_BASE_REF='%s'\\nexport DROID_PR_SOURCE_BRANCH='feature/c'\\nexport DROID_PR_SOURCE_REPO='%s'\\nexport DROID_SESSION_TAG_VALIDATOR='{\\"pass\\":\\"validator\\"}'\\n" "\${STUB_BASE_REF-}" "\${STUB_SOURCE_REPO:-acme/web-app}" > "$DROID_RESOLVED_ENV_FILE"
        ;;
    esac
    ;;
  *bitbucket-prepare-validator.ts)
    "__STUB_DIR__/real-bun" --config=/dev/null --env-file=/dev/null -e '
      const state = await Bun.file(process.env.DROID_STATE_FILE).json();
      if (state.candidatesPath !== process.env.TMPDIR + "/review_candidates.json") process.exit(1);
      await Bun.file(state.candidatesPath).json();
    ' || exit 1
    echo "validator-prompt token=\${DROID_BITBUCKET_TOKEN-unset} state=$DROID_STATE_FILE" >> "$STUB_LOG"
    if [ "\${STUB_CANDIDATES:-valid}" = invalid ]; then
      printf '{\\n  "shouldRunReview": true,\\n  "validatorSkippedReason": "no comments"\\n}' > "$DROID_STATE_FILE"
    fi
    echo "validator prompt" > "$DROID_PROMPT_FILE"
    ;;
  *bitbucket-post-review.ts)
    if [ -n "\${STUB_REPORT_SIZE:-}" ]; then
      wc -c "$REVIEW_CANDIDATES_PATH" "$REVIEW_VALIDATED_PATH" >> "$STUB_LOG"
      echo posted-results > "$REVIEW_POST_RESULTS_PATH"
      exit 0
    fi
    echo "candidates from=$REVIEW_CANDIDATES_PATH data=$(cat "$REVIEW_CANDIDATES_PATH" 2>/dev/null)" >> "$STUB_LOG"
    echo "post token=$DROID_BITBUCKET_TOKEN state=$DROID_STATE_FILE from=$REVIEW_VALIDATED_PATH validated=$(cat "$REVIEW_VALIDATED_PATH" 2>/dev/null) diff=$REVIEW_DIFF_PATH:$(cat "$REVIEW_DIFF_PATH" 2>/dev/null) git=$(git config --get droid.planted || echo unreadable)" >> "$STUB_LOG"
    echo posted-results > "$REVIEW_POST_RESULTS_PATH"
    [ -z "\${STUB_POST_ERROR:-}" ] || exit 1
    ;;
  *bitbucket-update-comment-link.ts)
    echo "finalize success=$DROID_SUCCESS state=$DROID_STATE_FILE key=$REVIEW_STATUS_KEY error=$(cat "$DROID_ERROR_FILE" 2>/dev/null) results=$(cat "$REVIEW_POST_RESULTS_PATH" 2>/dev/null) code=$DROID_ERROR_CODE" >> "$STUB_LOG"
    [ -z "\${STUB_FINALIZE_ERROR:-}" ] || exit 1
    ;;
esac
exit 0
`;

// Logs fetches with the header git sees, and with STUB_LAG moves the source
// branch to the pull request's head only after the first fetch.
const GIT_STUB = `#!/usr/bin/env bash
. "__STUB_DIR__/stub.env"
if [ "$1" = fetch ]; then
  if [ -n "\${STUB_STALL_LATER_FETCHES:-}" ] && [ -e "__STUB_DIR__/fetched" ]; then
    echo "git $* stalled" >> "$STUB_LOG"
    exec sleep 30
  fi
  : > "__STUB_DIR__/fetched"
  echo "git $* header=\${GIT_CONFIG_KEY_0-}:\${GIT_CONFIG_VALUE_0-}" >> "$STUB_LOG"
  /usr/bin/git -c url."__STUB_DIR__/remote/".insteadOf=https://bitbucket.org/ "$@"
  status=$?
  if [ -n "\${STUB_LAG:-}" ]; then
    /usr/bin/git -C "__STUB_DIR__/remote/acme/web-app.git" fetch -q "__STUB_DIR__/work" "+$STUB_LAG:refs/heads/feature/c"
  fi
  exit $status
fi
exec /usr/bin/git "$@"
`;

// Runs the command as the current user. The session user's access to a
// directory is STUB_SESSION_CANNOT_ENTER's to say, since the tests are not root.
const RUNUSER_STUB = `#!/usr/bin/env bash
. "__STUB_DIR__/stub.env"
shift 3
echo "runuser $*" >> "$STUB_LOG"
if [ "$1" = test ] && [ -n "\${STUB_SESSION_CANNOT_ENTER:-}" ]; then exit 1; fi
if [ "$1" = test ] && [ "$3" = "\${STUB_INACCESSIBLE_PARENT:-}" ]; then exit 1; fi
exec "$@"
`;

const DROID_STUB = `#!/usr/bin/env bash
. "__STUB_DIR__/stub.env"
env > "__STUB_DIR__/validator.env"
echo "droid $*" >> "$STUB_LOG"
[ -z "\${STUB_VALIDATOR_FAIL:-}" ] || exit 4
while [ $# -gt 0 ]; do [ "$1" = -f ] && prompt="$2"; shift; done
[ -z "\${STUB_NO_OUTPUT:-}" ] || exit 0
[ -z "\${STUB_LINK_OUTPUT:-}" ] || { ln -s "$prompt" "$(dirname "$prompt")/review_validated.json"; exit 0; }
echo approved > "$(dirname "$prompt")/review_validated.json"
`;

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

function git(cwd: string, ...args: string[]) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: "/usr/bin:/bin",
      HOME: cwd,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}

/**
 * One machine: a target repository acme/web-app whose pull request comes
 * from its own branch feature/c, a fork fork-ws/web-app with the same
 * branch, and a clone of the target on main.
 */
function machine() {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "bb-run-")),
  );
  dirs.push(root);
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.symlinkSync(process.execPath, path.join(root, "real-bun"));
  for (const [name, stub] of Object.entries({
    bun: BUN_STUB,
    git: GIT_STUB,
    droid: DROID_STUB,
    runuser: RUNUSER_STUB,
    getent: "#!/bin/bash\necho 'session:x:1000:1000::/nonexistent:/bin/bash'\n",
    chown:
      '#!/bin/bash\n. "__STUB_DIR__/stub.env"\necho "chown $*" >> "$STUB_LOG"\n',
  }))
    fs.writeFileSync(
      path.join(bin, name),
      stub.replaceAll("__STUB_DIR__", root),
      { mode: 0o755 },
    );
  const action = path.join(root, "action");
  fs.mkdirSync(path.join(action, "bitbucket"), { recursive: true });
  fs.mkdirSync(path.join(action, "lib"));
  for (const file of [
    "bitbucket/run-review.sh",
    "lib/factory-run.sh",
    "lib/hosted-review.sh",
  ])
    fs.copyFileSync(path.join(REPO_ROOT, file), path.join(action, file));
  fs.cpSync(
    path.join(REPO_ROOT, ".factory/droids"),
    path.join(action, ".factory/droids"),
    { recursive: true },
  );

  const work = path.join(root, "work");
  fs.mkdirSync(work);
  git(work, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(work, "f.txt"), "base\n");
  git(work, "add", ".");
  git(work, "commit", "-qm", "base");
  const base = git(work, "rev-parse", "HEAD");
  git(work, "checkout", "-qb", "feature/c");
  fs.writeFileSync(path.join(work, "f.txt"), "change\n");
  git(work, "commit", "-qam", "change");
  const head = git(work, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(work, "f.txt"), "later\n");
  git(work, "commit", "-qam", "later");
  const later = git(work, "rev-parse", "HEAD");
  git(work, "checkout", "-q", "main");
  const origin = path.join(root, "remote/acme/web-app.git");
  const fork = path.join(root, "remote/fork-ws/web-app.git");
  fs.mkdirSync(path.dirname(origin), { recursive: true });
  fs.mkdirSync(path.dirname(fork), { recursive: true });
  // Only main, copied over the git protocol rather than hard-linked, so the
  // clone has none of the pull request's commits.
  for (const repo of [origin, fork])
    git(
      root,
      "clone",
      "-q",
      "--no-local",
      "--bare",
      "--single-branch",
      "--branch",
      "main",
      work,
      repo,
    );
  const checkout = path.join(root, "checkout");
  git(root, "clone", "-q", "--no-local", origin, checkout);
  for (const repo of [origin, fork])
    git(repo, "fetch", "-q", work, `+${head}:refs/heads/feature/c`);

  const runnerTemp = path.join(root, "runner-temp");
  fs.mkdirSync(runnerTemp);
  const home = path.join(root, "home");
  const tmp = path.join(root, "tmp");
  fs.mkdirSync(tmp);
  const log = path.join(root, "calls.log");
  const prompts = path.join(runnerTemp, "droid-prompts");
  const stateDir = path.join(runnerTemp, "bitbucket-review");
  const validatorEnv = path.join(root, "validator.env");

  const run = (
    part: "before" | "validate" | "after",
    env: Record<string, string | undefined> = {},
    { closeStderr = false } = {},
  ) => {
    fs.writeFileSync(log, "");
    fs.rmSync(validatorEnv, { force: true });
    const stub = { STUB_LOG: log, STUB_BASE_REF: BASE_REF, ...env };
    fs.writeFileSync(
      path.join(root, "stub.env"),
      Object.entries(stub)
        .filter(
          ([name, value]) => name.startsWith("STUB_") && value !== undefined,
        )
        .map(([name, value]) => `export ${name}=${shellQuote(value!)}\n`)
        .join(""),
    );
    const merged: Record<string, string | undefined> = {
      PATH: `${bin}:/usr/bin:/bin`,
      HOME: home,
      TMPDIR: tmp,
      RUNNER_TEMP: runnerTemp,
      BITBUCKET_WORKSPACE: "acme",
      BITBUCKET_REPO_SLUG: "web-app",
      BITBUCKET_PR_ID: "42",
      BITBUCKET_COMMIT: head,
      BITBUCKET_RUN_ID: "run-1",
      REVIEW_STATUS_KEY: "factory-droid-review",
      REVIEW_STATUS_NAME: "Droid Review",
      DROID_BITBUCKET_TOKEN: part === "validate" ? undefined : TOKEN,
      GIT_CONFIG_COUNT: part === "before" ? "1" : undefined,
      GIT_CONFIG_KEY_0: part === "before" ? "http.extraheader" : undefined,
      GIT_CONFIG_VALUE_0:
        part === "before" ? `Authorization: Bearer ${TOKEN}` : undefined,
      BITBUCKET_PR_REF_WAIT_SECONDS: "1",
      SESSION_FACTORY_DIR: path.join(home, ".factory-session"),
      SESSION_FACTORY_ENV: "session-env",
      FACTORY_API_KEY: "fk-123",
      VALIDATE_RESULT: "succeeded",
      ...env,
    };
    const script = path.join(action, "bitbucket/run-review.sh");
    const result = spawnSync(
      "/bin/bash",
      closeStderr
        ? ["-c", 'exec 2>&-; exec /bin/bash "$0" "$1"', script, part]
        : [script, part],
      {
        encoding: "utf8",
        cwd: checkout,
        env: Object.fromEntries(
          Object.entries(merged).filter(
            (entry): entry is [string, string] => entry[1] !== undefined,
          ),
        ),
      },
    );
    const calls = fs.readFileSync(log, "utf8");
    return {
      status: result.status,
      signal: result.signal,
      stdout: result.stdout,
      stderr: result.stderr,
      calls,
      entrypoints: calls
        .split("\n")
        .filter((l) => l.startsWith("bun "))
        .map((l) =>
          l.replace(
            `bun --config=/dev/null --env-file=/dev/null run ${action}/src/entrypoints/`,
            "",
          ),
        ),
      fetches: calls.split("\n").filter((l) => l.startsWith("git fetch")),
      validatorEnv: fs.existsSync(validatorEnv)
        ? fs.readFileSync(validatorEnv, "utf8")
        : undefined,
    };
  };
  return {
    run,
    root,
    bin,
    home,
    base,
    head,
    later,
    origin,
    fork,
    checkout,
    prompts,
    stateDir,
    stateFile: path.join(stateDir, "state"),
    beforeDir: path.join(stateDir, "before"),
    beforeErrorFile: path.join(stateDir, "before-error"),
    errorFile: path.join(prompts, "bitbucket-review-error"),
  };
}

type Machine = ReturnType<typeof machine>;

function inClone(m: Machine, name: string) {
  const dir = path.join(m.checkout, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

describeLinux("bitbucket/run-review.sh search paths", () => {
  it.each([
    `\u00a0${TOKEN}\u00a0`,
    ` ${TOKEN}\n`,
    ` ${TOKEN}`,
    `${TOKEN} `,
    `\ufeff${TOKEN}`,
    `${TOKEN}\u202f`,
    `${TOKEN}\tcontrol`,
    `${TOKEN}\u007fcontrol`,
    `${TOKEN}\u0085control`,
  ])(
    "refuses a noncanonical hosted token before inspecting Git config (%#)",
    (value) => {
      const m = machine();
      const basic = Buffer.from(`:${TOKEN}`).toString("base64");
      git(
        m.checkout,
        "config",
        "http.extraheader",
        `Authorization: Basic ${basic}`,
      );
      const invoked = path.join(m.root, "git-invoked");
      fs.writeFileSync(
        path.join(m.bin, "git"),
        `#!/bin/sh\n: > '${invoked}'\nexec /usr/bin/git "$@"\n`,
        { mode: 0o755 },
      );
      for (const part of ["before", "after"] as const) {
        const run = m.run(part, {
          LC_ALL: "C.UTF-8",
          DROID_BITBUCKET_TOKEN: value,
        });
        expect(run.status).toBe(1);
        expect(run.stderr).toContain("DROID_BITBUCKET_TOKEN must");
        expect(run.stdout + run.stderr + run.calls).not.toContain(TOKEN);
        expect(run.stdout + run.stderr + run.calls).not.toContain(basic);
        expect(run.calls).toBe("");
        expect(fs.existsSync(invoked)).toBe(false);
        expect(fs.existsSync(m.stateDir)).toBe(false);
      }
    },
  );

  it("never searches PATH for a missing hosted library", () => {
    const m = machine();
    fs.unlinkSync(path.join(m.root, "action/lib/hosted-review.sh"));
    fs.writeFileSync(path.join(m.bin, "hosted-review.sh"), "exit 42\n");
    const r = m.run("before", {}, { closeStderr: true });
    expect(r.status).toBe(1);
    expect(r.calls).toBe("");
    expect(fs.existsSync(m.stateDir)).toBe(false);
  });

  it.each([
    [
      "an empty PATH entry",
      (m: Machine) => ({ PATH: `${m.bin}::/usr/bin:/bin` }),
      "PATH must not hold an empty entry",
    ],
    [
      "a trailing empty PATH entry",
      (m: Machine) => ({ PATH: `${m.bin}:/usr/bin:/bin:` }),
      "PATH must not hold an empty entry",
    ],
    [
      "a relative PATH entry",
      (m: Machine) => ({ PATH: `bin:${m.bin}:/usr/bin:/bin` }),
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
    [
      "a doubled-slash PATH entry in the clone",
      (m: Machine) => ({ PATH: `${m.bin}:/${m.checkout}:/usr/bin:/bin` }),
      "PATH and HOME must be outside the clone",
    ],
  ])(
    "refuses %s before running anything, in before and after",
    (_name, env, message) => {
      for (const part of ["before", "after"] as const) {
        const m = machine();
        const input = env(m);
        for (const closeStderr of [false, true]) {
          const run = m.run(part, input, { closeStderr });
          expect(run.status).toBe(1);
          expect(run.calls).toBe("");
          if (!closeStderr) expect(run.stderr).toContain(message);
          expect(run.stderr).not.toContain(TOKEN);
          expect(fs.existsSync(m.stateDir)).toBe(false);
        }
      }
    },
  );

  it("refuses a relative RUNNER_TEMP before running anything", () => {
    for (const part of ["before", "validate", "after"] as const) {
      const m = machine();
      const run = m.run(part, { RUNNER_TEMP: "runner-temp" });
      expect(run.status).toBe(1);
      expect(run.calls).toBe("");
      expect(run.stderr).toContain("RUNNER_TEMP must be an absolute path.");
      expect(fs.existsSync(m.stateDir)).toBe(false);
    }
  });

  it("accepts a symlinked PATH directory outside the clone", () => {
    const m = machine();
    const link = path.join(m.root, "outside");
    fs.symlinkSync(m.bin, link);
    expect(m.run("before", { PATH: `${link}:/usr/bin:/bin` }).status).toBe(0);
  });

  it("takes a PATH entry outside the clone that does not exist yet", () => {
    const m = machine();
    const run = m.run("before", {
      PATH: `${m.bin}:${path.join(m.root, "later/bin")}:/usr/bin:/bin`,
    });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
  });

  it("refuses doubled-slash RUNNER_TEMP at the ownership check", () => {
    const m = machine();
    const dir = inClone(m, "temp");
    const run = m.run("before", { SESSION_USER, RUNNER_TEMP: `/${dir}` });
    expect(run.status).toBe(1);
    expect(run.entrypoints).toEqual([]);
    expect(run.stderr).toContain(
      `Give /${dir} as ${dir}, without symbolic links`,
    );
  });

  it("checks a doubled-slash RUNNER_TEMP by directory identity", () => {
    const m = machine();
    const dir = inClone(m, "temp");
    // Linux realpath normally collapses //, so check_owned refuses it first.
    // Preserve the spelling here to exercise the subsequent identity check.
    fs.writeFileSync(
      path.join(m.bin, "realpath"),
      '#!/bin/bash\nif [[ "$3" == //* ]]; then printf /; fi\nexec /usr/bin/realpath "$@"\n',
      { mode: 0o755 },
    );
    const run = m.run("before", { SESSION_USER, RUNNER_TEMP: `/${dir}` });
    expect(run.status).toBe(1);
    expect(run.entrypoints).toEqual([]);
    expect(run.stderr).toContain("RUNNER_TEMP must be outside the clone");
  });

  it("allows the session to use PATH and HOME in the clone during validate", () => {
    const m = machine();
    expect(m.run("before").status).toBe(0);
    const run = m.run("validate", {
      PATH: `${m.bin}:${m.checkout}:/usr/bin:/bin`,
      HOME: m.checkout,
    });
    expect(run.status).toBe(0);
    expect(run.calls).toContain("droid exec");
  });
});

describeLinux("bitbucket/run-review.sh before", () => {
  it("rejects a sparse clone before installation", () => {
    const m = machine();
    git(m.checkout, "config", "core.sparseCheckout", "true");
    const r = m.run("before");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("sparse checkout");
    expect(r.entrypoints).toEqual([]);
  });

  it("rejects the review token in Git config before installation", () => {
    const m = machine();
    git(m.checkout, "config", "review.token", TOKEN);
    const r = m.run("before");
    expect(r.status).toBe(1);
    expect(r.stderr).not.toContain(TOKEN);
    expect(r.entrypoints).toEqual([]);
  });

  it("checks out the admitted tree as the session user after handoff", () => {
    const m = machine();
    git(m.checkout, "update-ref", `refs/replace/${m.head}`, m.base);
    const hooks = path.join(m.checkout, "hooks");
    fs.mkdirSync(hooks);
    fs.writeFileSync(path.join(hooks, "post-checkout"), "#!/bin/sh\nexit 1\n", {
      mode: 0o755,
    });
    git(m.checkout, "config", "core.hooksPath", "hooks");
    const r = m.run("before", { SESSION_USER });
    expect(r.status).toBe(0);
    expect(r.calls).toMatch(
      /chown -R .*[\s\S]+runuser env -i .*--no-replace-objects .*core.hooksPath=\/dev\/null .*checkout .*refs\/droid-review\/bitbucket\/head\^\{commit\}/,
    );
    expect(git(m.checkout, "rev-parse", "HEAD")).toBe(m.head);
    expect(fs.readFileSync(path.join(m.checkout, "f.txt"), "utf8")).toBe(
      "change\n",
    );
  });

  it.each(["7s", "9223372036854775808"])(
    "refuses a fetch wait of %s before installing anything",
    (wait) => {
      const r = machine().run("before", {
        BITBUCKET_PR_REF_WAIT_SECONDS: wait,
      });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(
        "BITBUCKET_PR_REF_WAIT_SECONDS must be a whole number of seconds.",
      );
      expect(r.calls).toBe("");
    },
  );

  it.each(["0", "007", "60", "00999999999999999999"])(
    "accepts a decimal fetch wait of %s",
    (wait) => {
      const r = machine().run("before", {
        BITBUCKET_PR_REF_WAIT_SECONDS: wait,
      });
      expect(r.status).toBe(0);
      expect(r.fetches).toHaveLength(1);
    },
  );

  it("prepares a hosted review and checks the pull request head out in the target clone", () => {
    const m = machine();
    const r = m.run("before");
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(r.entrypoints).toEqual([
      "bun install --frozen-lockfile",
      "bitbucket-prepare.ts",
      "bitbucket-prepare.ts --check-head",
    ]);
    expect(r.calls).toContain(
      `prepare cwd=${m.checkout} workdir=${m.stateDir}/before/fetch.git token=${TOKEN} hosted=true prompt=${m.prompts}/droid-prompt.txt`,
    );
    // The source branch, into a ref of its own, with the caller's header.
    expect(r.fetches).toHaveLength(1);
    expect(r.fetches[0]).toContain(
      `https://bitbucket.org/acme/web-app.git +refs/heads/feature/c:refs/droid/pr-head header=http.extraheader:Authorization: Bearer ${TOKEN}`,
    );
    expect(git(m.checkout, "rev-parse", "HEAD")).toBe(m.head);
    expect(git(m.checkout, "remote", "get-url", "origin")).toBe(m.origin);
    expect(fs.readFileSync(m.stateFile, "utf8")).toBe(
      `REVIEW_MODEL=openai-latest-premium\nREASONING_EFFORT=high\nREVIEW_BASE_SHA=${BASE_REF}\n`,
    );
    expect(fs.readFileSync(path.join(m.stateDir, "pr.diff"), "utf8")).toBe(
      "the diff\n",
    );
    expect(
      fs.existsSync(
        path.join(m.root, "home/.factory-session/droids/security-reviewer.md"),
      ),
    ).toBe(true);
    expect(fs.existsSync(m.beforeDir)).toBe(false);
    expect(fs.existsSync(m.beforeErrorFile)).toBe(false);
  });

  it("writes an empty REVIEW_BASE_SHA= line when prepare found no base", () => {
    const m = machine();
    expect(m.run("before", { STUB_BASE_REF: "" }).status).toBe(0);
    expect(fs.readFileSync(m.stateFile, "utf8")).toContain(
      "REVIEW_BASE_SHA=\n",
    );
  });

  function markCloneCallbacks(m: ReturnType<typeof machine>) {
    const marker = path.join(m.root, "called");
    const hook = path.join(m.checkout, ".git/hooks/reference-transaction");
    fs.writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    git(m.checkout, "config", "credential.helper", hook);
    git(m.checkout, "update-ref", "refs/test/control", m.base);
    expect(fs.existsSync(marker)).toBe(true);
    fs.unlinkSync(marker);
    return marker;
  }

  it("isolates source fetches from clone callbacks", () => {
    const m = machine();
    const marker = markCloneCallbacks(m);
    const r = m.run("before");
    expect(r.status).toBe(0);
    expect(fs.existsSync(marker)).toBe(false);
    expect(git(m.checkout, "rev-parse", "HEAD")).toBe(m.head);
  });

  it("isolates the base fetch and imports a base outside the source history", () => {
    const m = machine();
    git(
      m.origin,
      "fetch",
      "-q",
      path.join(m.root, "work"),
      `+${m.later}:refs/heads/main`,
    );
    const marker = markCloneCallbacks(m);
    const r = m.run("before", { STUB_FETCH_BASE: "1", STUB_BASE_REF: m.later });
    expect(r.status).toBe(0);
    expect(r.fetches).toHaveLength(2);
    expect(fs.existsSync(marker)).toBe(false);
    expect(git(m.checkout, "show", `${m.later}:f.txt`)).toBe("later");
  });

  it("fetches a fork's branch from the fork", () => {
    const m = machine();
    git(m.origin, "update-ref", "-d", "refs/heads/feature/c");
    const r = m.run("before", { STUB_SOURCE_REPO: "fork-ws/web-app" });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(r.fetches[0]).toContain(
      `https://bitbucket.org/fork-ws/web-app.git +refs/heads/feature/c:refs/droid/pr-head`,
    );
    expect(git(m.checkout, "rev-parse", "HEAD")).toBe(m.head);
  });

  it("reviews the event's head when the branch already moved past it", () => {
    const m = machine();
    git(
      m.origin,
      "fetch",
      "-q",
      path.join(m.root, "work"),
      `+${m.later}:refs/heads/feature/c`,
    );
    const r = m.run("before");
    expect(r.status).toBe(0);
    expect(git(m.checkout, "rev-parse", "HEAD")).toBe(m.head);
  });

  it("rejects included local configuration before prepare", () => {
    const m = machine();
    fs.writeFileSync(
      path.join(m.checkout, ".git", "included"),
      "[http]\nextraHeader = fixture\n",
    );
    git(m.checkout, "config", "include.path", "included");
    const r = m.run("before");
    expect(r.status).toBe(1);
    expect(r.calls).not.toContain("prepare cwd=");
  });

  it("rejects padded heads before prepare", () => {
    const m = machine();
    const r = m.run("before", {
      BITBUCKET_COMMIT: ` ${m.head} `,
      BITBUCKET_PR_REF_WAIT_SECONDS: "0",
    });
    expect(r.status).toBe(1);
    expect(r.calls).not.toContain("prepare cwd=");
  });

  it.each(["remove", "locked", "unreadable"])(
    "cleans active worktree headers before handoff: %s",
    (scenario) => {
      const m = machine();
      git(m.checkout, "config", "extensions.worktreeConfig", "true");
      const key = "http.https://bitbucket.org/.extraheader";
      git(m.checkout, "config", "--local", key, "local-fixture");
      git(m.checkout, "config", "--worktree", "review.keep", "yes");
      for (const value of ["first-fixture", "second-fixture"])
        git(m.checkout, "config", "--worktree", "--add", key, value);
      git(
        m.checkout,
        "config",
        "--worktree",
        "http.extraheader",
        "other-fixture",
      );
      const config = path.join(m.checkout, ".git/config.worktree");
      if (scenario === "locked") fs.writeFileSync(`${config}.lock`, "");
      if (scenario === "unreadable") fs.appendFileSync(config, "[invalid\n");
      const run = m.run("before", { SESSION_USER });
      if (scenario === "remove") {
        expect(run.status).toBe(0);
        expect(run.calls).toContain("chown -R");
        for (const scope of ["--local", "--worktree"])
          expect(git(m.checkout, "config", scope, "--list")).not.toContain(
            "extraheader",
          );
        expect(git(m.checkout, "config", "--worktree", "review.keep")).toBe(
          "yes",
        );
      } else {
        expect(run.status).toBe(1);
        expect(run.calls).not.toContain("chown -R");
        expect(run.entrypoints).toEqual([]);
      }
    },
  );

  testSiblingWorktrees(machine, git);

  it("accepts a hosted clone with a clean HTTPS origin and proxy", () => {
    const m = machine();
    const origin = "https://bitbucket.org/acme/web-app.git";
    git(m.checkout, "remote", "set-url", "origin", origin);
    git(m.checkout, "config", "http.proxy", "http://localhost:29418");
    const run = m.run("before");
    expect(run.status, run.stderr).toBe(0);
    expect(git(m.checkout, "config", "remote.origin.url")).toBe(origin);
  });

  it.each([
    ["false", false],
    ["false", true],
    ["true", false],
    ["true", true],
    [undefined, true],
  ] as const)(
    "removes clone headers with worktreeConfig=%p and additional worktree=%p",
    (enabled, additional) => {
      const m = machine();
      if (additional)
        git(
          m.checkout,
          "worktree",
          "add",
          "--detach",
          path.join(m.root, "extra"),
        );
      if (enabled !== undefined)
        git(
          m.checkout,
          "config",
          "--local",
          "extensions.worktreeConfig",
          enabled,
        );
      git(
        m.checkout,
        "config",
        "--local",
        "http.https://bitbucket.org/.extraheader",
        "local-fixture",
      );
      if (enabled === "true")
        git(
          m.checkout,
          "config",
          "--worktree",
          "http.extraheader",
          "worktree-fixture",
        );
      const run = m.run("before");
      expect(run.status, run.stderr).toBe(0);
      expect(git(m.checkout, "config", "--list")).not.toContain("extraheader");
    },
  );

  it("rejects a prepended Bun search directory pointing into the checkout", () => {
    const m = machine();
    const home = path.join(m.root, "home");
    fs.mkdirSync(path.join(home, ".bun"), { recursive: true });
    fs.symlinkSync(m.checkout, path.join(home, ".bun", "bin"));
    const r = m.run("before", { SESSION_USER });
    expect(r.status).toBe(1);
    expect(r.entrypoints).toEqual([]);
    expect(r.stderr).toContain("PATH and HOME must be outside the clone");
  });

  it("refuses inaccessible checkout ancestors before opening a review", () => {
    const m = machine();
    const r = m.run("before", {
      SESSION_USER,
      STUB_INACCESSIBLE_PARENT: path.dirname(m.checkout),
    });
    expect(r.status).toBe(1);
    expect(r.entrypoints).toEqual([]);
    expect(r.stderr).toContain("cannot enter");
  });

  it("refuses a run directory the session user cannot enter, before opening a review", () => {
    const m = machine();
    const sessionUser = { SESSION_USER: SESSION_USER };
    const r = m.run("before", {
      ...sessionUser,
      STUB_SESSION_CANNOT_ENTER: "1",
    });
    expect(r.status).toBe(1);
    expect(r.entrypoints).toEqual([]);
    expect(r.stderr).toContain(`SESSION_USER ${SESSION_USER} cannot enter`);
    expect(r.calls).toContain(`runuser test -x ${path.dirname(m.prompts)}\n`);
    // A run directory the session user can enter passes this check.
    expect(m.run("before", sessionUser).stderr).not.toContain("cannot enter");
  });

  it("refuses droid-action inside the clone it hands over, before opening a review", () => {
    const m = machine();
    const action = path.join(m.root, "action");
    const inside = path.join(m.checkout, "action");
    fs.renameSync(action, inside);
    fs.symlinkSync(inside, action);
    const r = m.run("before", { SESSION_USER: SESSION_USER });
    expect(r.status).toBe(1);
    expect(r.entrypoints).toEqual([]);
    expect(r.stderr).toContain("droid-action must be outside the clone");
  });

  it("refuses droid-action inside the clone even when it cannot say why", () => {
    const m = machine();
    const action = path.join(m.root, "action");
    const inside = path.join(m.checkout, "action");
    fs.renameSync(action, inside);
    fs.symlinkSync(inside, action);
    const r = m.run("before", { SESSION_USER }, { closeStderr: true });
    expect(r.status).toBe(1);
    expect(r.entrypoints).toEqual([]);
  });

  it("refuses a run directory inside the clone it hands over, before opening a review", () => {
    const m = machine();
    const inside = path.join(fs.realpathSync(m.checkout), "runner-temp");
    fs.mkdirSync(inside);
    const r = m.run("before", {
      SESSION_USER: SESSION_USER,
      RUNNER_TEMP: inside,
    });
    expect(r.status).toBe(1);
    expect(r.entrypoints).toEqual([]);
    expect(r.stderr).toContain("RUNNER_TEMP must be outside the clone");
    // Outside the clone, as machine() lays it out, passes this check.
    expect(
      m.run("before", { SESSION_USER: SESSION_USER }).stderr,
    ).not.toContain("must be outside the clone");
  });

  it("refuses the clone itself as the run directory, before opening a review", () => {
    const m = machine();
    const top = fs.realpathSync(m.checkout);
    const r = m.run("before", { SESSION_USER: SESSION_USER, RUNNER_TEMP: top });
    expect(r.status).toBe(1);
    expect(r.entrypoints).toEqual([]);
    expect(r.stderr).toContain("RUNNER_TEMP must be outside the clone");
  });

  it("accepts a run directory next to the clone whose name starts with the clone's", () => {
    const m = machine();
    const sibling = `${fs.realpathSync(m.checkout)}x`;
    fs.mkdirSync(sibling);
    const r = m.run("before", {
      SESSION_USER: SESSION_USER,
      RUNNER_TEMP: sibling,
    });
    expect(r.calls).toContain(`runuser test -x ${sibling}\n`);
    expect(r.status).toBe(0);
  });

  it("refuses a clone whose remote URL holds credentials, before opening a review", () => {
    const m = machine();
    git(
      m.checkout,
      "remote",
      "set-url",
      "origin",
      "https://x-token-auth:secret@bitbucket.org/acme/web-app.git",
    );
    const r = m.run("before");
    expect(r.status).toBe(1);
    expect(r.entrypoints).toEqual([]);
    expect(r.stderr).toContain("remote URL holds credentials");
    expect(r.stderr).not.toContain("secret");
  });

  it("retries until the source branch has the head", () => {
    const m = machine();
    git(m.origin, "update-ref", "refs/heads/feature/c", m.base);
    const r = m.run("before", {
      STUB_LAG: m.head,
      BITBUCKET_PR_REF_WAIT_SECONDS: "2",
    });
    expect(r.status).toBe(0);
    expect(r.fetches).toHaveLength(2);
    expect(git(m.checkout, "rev-parse", "HEAD")).toBe(m.head);
  }, 20_000);

  it.each(["fetched", "unreachable", "unreadable"])(
    "rechecks the head before checkout: %s",
    (kind) => {
      const m = machine();
      if (kind === "unreachable")
        git(m.origin, "update-ref", "refs/heads/feature/c", m.base);
      const r = m.run("before", {
        STUB_HEAD_CHECK: kind === "unreadable" ? "1" : "78",
        BITBUCKET_PR_REF_WAIT_SECONDS: "0",
      });
      expect(r.status).toBe(kind === "unreadable" ? 1 : 78);
      expect(r.fetches).toHaveLength(1);
      expect(r.calls).not.toContain("finalize success=");
      expect(git(m.checkout, "rev-parse", "HEAD")).toBe(m.base);
      expect(fs.existsSync(path.join(m.stateDir, "prepare-state.json"))).toBe(
        true,
      );
      expect(m.run("after").entrypoints).toEqual([]);
    },
  );

  it("fails with the reason when the head never arrives, and closes the review", () => {
    const m = machine();
    git(m.origin, "update-ref", "refs/heads/feature/c", m.base);
    const r = m.run("before", { BITBUCKET_PR_REF_WAIT_SECONDS: "2" });
    expect(r.status).toBe(1);
    const reason = `Branch feature/c of acme/web-app did not reach ${m.head} within 2s.`;
    expect(fs.readFileSync(m.beforeErrorFile, "utf8")).toBe(`${reason}\n`);
    expect(r.calls).toContain(
      `finalize success=false state=${m.beforeDir}/prepare-state.json key=factory-droid-review error=${reason}`,
    );
    expect(fs.existsSync(m.stateFile)).toBe(false);
    expect(git(m.checkout, "rev-parse", "HEAD")).toBe(m.base);
    expect(m.run("after").entrypoints).toEqual([]);
  });

  it("exits 78 for a skip, after which validate and after do nothing", () => {
    const m = machine();
    const r = m.run("before", { STUB_RUN: "draft" });
    expect(r.status).toBe(78);
    expect(r.stdout).toContain("Nothing to review: draft.");
    expect(r.fetches).toHaveLength(0);
    expect(r.calls).not.toContain("finalize");
    expect(fs.existsSync(m.stateFile)).toBe(false);
    expect(fs.existsSync(m.beforeErrorFile)).toBe(false);
    for (const part of ["validate", "after"] as const) {
      const later = m.run(part);
      expect(later.status).toBe(0);
      expect(later.entrypoints).toEqual([]);
    }
  });

  it("reports prepare's reason and closes a review it opened when prepare fails", () => {
    const m = machine();
    const r = m.run("before", { STUB_RUN: "crash" });
    expect(r.status).toBe(1);
    const reason = "Invalid .factory/review.yaml: file exceeds 64 KiB";
    expect(fs.readFileSync(m.beforeErrorFile, "utf8")).toBe(`${reason}\n`);
    expect(r.calls).toContain(`finalize success=false`);
    expect(r.calls).toContain(`error=${reason}`);
    expect(r.fetches).toHaveLength(0);
  });

  it.each(["KILL", "TERM"])(
    "is closed by after when it was stopped mid-preparation: %s",
    (signal) => {
      const m = machine();
      const r = m.run("before", { STUB_KILL_BEFORE: "1", STUB_SIGNAL: signal });
      expect(r.signal).toBe(signal === "TERM" ? "SIGTERM" : "SIGKILL");
      const closed = m.run("after");
      expect(closed.status).toBe(1);
      expect(closed.calls).toContain("finalize success=false");
      expect(closed.calls).toContain("stopped while preparing the review");
      expect(fs.existsSync(m.beforeDir)).toBe(false);
    },
  );

  it("keeps a stopped before's review until an after closes it", () => {
    const m = machine();
    m.run("before", { STUB_KILL_BEFORE: "1" });
    expect(m.run("after", { STUB_FINALIZE_ERROR: "1" }).status).toBe(1);
    expect(fs.existsSync(path.join(m.beforeDir, "prepare-state.json"))).toBe(
      true,
    );
    const closed = m.run("after");
    expect(closed.calls).toContain("finalize success=false");
    expect(fs.existsSync(m.beforeDir)).toBe(false);
  });

  it("keeps a review whose close failed for after to close, with prepare's reason", () => {
    const m = machine();
    const r = m.run("before", { STUB_RUN: "crash", STUB_FINALIZE_ERROR: "1" });
    expect(r.status).toBe(1);
    expect(r.calls).toContain("finalize success=false");
    expect(fs.existsSync(path.join(m.beforeDir, "prepare-state.json"))).toBe(
      true,
    );
    const failed = m.run("after", { STUB_FINALIZE_ERROR: "1" });
    expect(failed.status).toBe(1);
    expect(fs.existsSync(m.beforeDir)).toBe(true);
    const closed = m.run("after");
    expect(closed.status).toBe(1);
    expect(closed.calls).toContain(
      "finalize success=false state=" +
        `${m.beforeDir}/prepare-state.json key=factory-droid-review ` +
        "error=Invalid .factory/review.yaml: file exceeds 64 KiB",
    );
    expect(fs.existsSync(m.beforeDir)).toBe(false);
    expect(m.run("after").entrypoints).toEqual([]);
  });

  it("closes a stopped before's review with the reason before saved first", () => {
    const m = machine();
    m.run("before", { STUB_RUN: "crash", STUB_FINALIZE_ERROR: "1" });
    // As if before was stopped between its two copies of the reason.
    fs.rmSync(path.join(m.beforeDir, "error"));
    const closed = m.run("after");
    expect(closed.calls).toContain(
      "finalize success=false state=" +
        `${m.beforeDir}/prepare-state.json key=factory-droid-review ` +
        "error=Invalid .factory/review.yaml: file exceeds 64 KiB",
    );
  });

  it("removes the clone's credential header before prepare fetches anything", () => {
    const m = machine();
    git(
      m.checkout,
      "config",
      "http.https://bitbucket.org/.extraheader",
      "Authorization: Bearer secret",
    );
    const r = m.run("before");
    expect(r.status).toBe(0);
    expect(r.calls).toContain("prepare clone-headers=none");
  });

  it("starts no fetch once the wait is used up", () => {
    const m = machine();
    git(m.origin, "update-ref", "refs/heads/feature/c", m.base);
    const started = Date.now();
    const r = m.run("before", {
      STUB_STALL_LATER_FETCHES: "1",
      BITBUCKET_PR_REF_WAIT_SECONDS: "2",
    });
    expect(r.status).toBe(1);
    expect(r.fetches).toHaveLength(2);
    expect(Date.now() - started).toBeLessThan(8_000);
  }, 30_000);
});

describeLinux("bitbucket/run-review.sh validate", () => {
  it.each([...BITBUCKET_CREDENTIAL_ENV_VARS, "GIT_CONFIG_KEY_0"])(
    "rejects %s at validate startup",
    (key) => {
      const m = machine();
      fs.mkdirSync(m.prompts);
      const r = m.run("validate", {
        [key]: key === "GIT_CONFIG_KEY_0" ? "http.extraheader" : TOKEN,
      });
      expect(r.status).toBe(1);
      expect(r.calls).toBe("");
      expect(r.stderr).toContain("validate");
      expect(r.stderr).not.toContain(TOKEN);
    },
  );

  it.each(["missing", "directory", "FIFO", "oversized"])(
    "refuses %s candidates before preparing a validator prompt",
    (kind) => {
      const m = machine();
      expect(m.run("before").status).toBe(0);
      const file = path.join(m.prompts, "review_candidates.json");
      if (kind === "oversized") fs.truncateSync(file, 16 * 1024 * 1024 + 1);
      else {
        fs.unlinkSync(file);
        if (kind === "directory") fs.mkdirSync(file);
        if (kind === "FIFO") expect(spawnSync("mkfifo", [file]).status).toBe(0);
      }
      const r = m.run("validate");
      expect(r.status).toBe(1);
      expect(r.entrypoints).toEqual([]);
      expect(r.calls).not.toContain("droid exec");
    },
  );

  it("runs with no Bitbucket token, and gives the validator none, with the review base", () => {
    const m = machine();
    expect(m.run("before").status).toBe(0);
    for (const options of [
      {},
      { SHELLOPTS: "braceexpand", BASHOPTS: "extquote" },
    ]) {
      const r = m.run("validate", {
        ...options,
        BITBUCKET_WORKSPACE: undefined,
        BITBUCKET_PR_ID: undefined,
        SESSION_FACTORY_DIR: undefined,
      });
      expect(r.stderr).toBe("");
      expect(r.status).toBe(0);
      expect(r.entrypoints).toEqual(["bitbucket-prepare-validator.ts"]);
      expect(r.calls).toContain("validator-prompt token=unset");
      expect(r.calls).toContain(
        `droid exec -f ${m.prompts}/droid-prompt.txt --enabled-tools Read,Grep,Glob,LS,Execute,Edit,Create,ApplyPatch,Skill --output-format stream-json --skip-permissions-unsafe --model openai-latest-premium --reasoning-effort high --tag {"pass":"validator"}`,
      );
      expect(r.validatorEnv).toContain("FACTORY_ENV=session-env");
      expect(r.validatorEnv).toContain("FACTORY_API_KEY=fk-123");
      expect(r.validatorEnv).toContain(`FACTORY_REVIEW_BASE_REF=${BASE_REF}`);
      expect(r.validatorEnv).not.toContain("BITBUCKET");
      expect(r.validatorEnv).not.toContain("SHELLOPTS=");
      expect(r.validatorEnv).not.toContain("BASHOPTS=");
      expect(
        fs.readFileSync(`${m.prompts}/review_validated.json`, "utf8"),
      ).toBe("approved\n");
    }
  });

  it("preserves validator inputs when local names are exported", () => {
    const m = machine();
    expect(m.run("before").status).toBe(0);
    const r = m.run("validate", {
      factory_env: "other",
      base: "old",
      args: "other",
    });
    expect(r.status).toBe(0);
    expect(r.validatorEnv).toContain("FACTORY_ENV=session-env");
    expect(r.validatorEnv).toContain(`FACTORY_REVIEW_BASE_REF=${BASE_REF}`);
    expect(r.validatorEnv).not.toContain("factory_env=");
    expect(r.validatorEnv).not.toContain("args=");
  });

  it("refuses stale validator output when cleanup fails", () => {
    const m = machine();
    expect(m.run("before").status).toBe(0);
    expect(m.run("validate").status).toBe(0);
    fs.writeFileSync(
      path.join(m.root, "bin", "rm"),
      '#!/bin/bash\nif [[ "$*" == *review_validated.json* ]]; then exit 1; fi\nexec /bin/rm "$@"\n',
      { mode: 0o755 },
    );
    const r = m.run("validate", { STUB_NO_OUTPUT: "1" });
    expect(r.status).toBe(1);
    expect(r.calls).not.toContain("droid exec");
  });

  it("rejects symlink validator output", () => {
    const m = machine();
    expect(m.run("before").status).toBe(0);
    expect(m.run("validate", { STUB_LINK_OUTPUT: "1" }).status).toBe(1);
  });

  it("gives the validator 40 zeros as the review base when there is none", () => {
    const m = machine();
    expect(m.run("before", { STUB_BASE_REF: "" }).status).toBe(0);
    const r = m.run("validate");
    expect(r.status).toBe(0);
    expect(r.validatorEnv).toContain(
      `FACTORY_REVIEW_BASE_REF=${"0".repeat(40)}`,
    );
  });

  it("gives the validator the review base prepare resolved", () => {
    const m = machine();
    expect(m.run("before").status).toBe(0);
    fs.writeFileSync(
      m.stateFile,
      fs.readFileSync(m.stateFile, "utf8").replace(BASE_REF, "c".repeat(40)),
    );
    const r = m.run("validate");
    expect(r.status).toBe(0);
    expect(r.validatorEnv).toContain(`FACTORY_REVIEW_BASE_REF=${BASE_REF}`);
  });
  it("fails when the session wrote no usable candidates", () => {
    const m = machine();
    m.run("before");
    const r = m.run("validate", { STUB_CANDIDATES: "invalid" });
    expect(r.status).toBe(1);
    expect(r.calls).not.toContain("droid exec");
    expect(fs.readFileSync(m.errorFile, "utf8")).toContain(
      "did not write valid candidates",
    );
    const after = m.run("after", { VALIDATE_RESULT: "failed" });
    expect(after.status).toBe(1);
    expect(after.entrypoints).toEqual(["bitbucket-update-comment-link.ts"]);
    expect(after.calls).toContain("finalize success=false");
    expect(after.calls).toContain("did not write valid candidates");
  });

  it("skips the validator after a failed session", () => {
    const m = machine();
    m.run("before");
    for (const env of [
      { SESSION_ERROR_MESSAGE: "session timed out" },
      { SESSION_ERROR_CODE: "timeout" },
    ]) {
      const r = m.run("validate", env);
      expect(r.status).toBe(0);
      expect(r.entrypoints).toEqual([]);
    }
  });
});

describeLinux("bitbucket/run-review.sh after", () => {
  it.each(["candidates", "validated"])(
    "refuses oversized %s before posting but accepts the exact limit",
    (name) => {
      const m = machine();
      expect(m.run("before").status).toBe(0);
      const limit = 16 * 1024 * 1024;
      for (const file of ["candidates", "validated"]) {
        fs.writeFileSync(
          path.join(m.prompts, `review_${file}.json`),
          file === "candidates" ? '{"comments":[]}' : '{"results":[]}',
        );
      }
      const file = path.join(m.prompts, `review_${name}.json`);
      fs.appendFileSync(file, Buffer.alloc(limit - fs.statSync(file).size, 32));
      fs.appendFileSync(file, "!");
      const refused = m.run("after", { STUB_REPORT_SIZE: "1" });
      expect(refused.status).toBe(1);
      expect(refused.entrypoints).toEqual([]);
      expect(fs.existsSync(path.join(m.stateDir, "closed"))).toBe(false);
      fs.truncateSync(file, limit);
      const accepted = m.run("after", { STUB_REPORT_SIZE: "1" });
      expect(accepted.status).toBe(0);
      expect(accepted.calls).toMatch(
        new RegExp(`${limit} .*review_${name}.json`),
      );
    },
  );
  it("posts the validated review from its own copies and closes it, running no git in the clone", () => {
    const m = machine();
    m.run("before");
    m.run("validate");
    git(m.checkout, "config", "droid.planted", "yes");
    // The session can rewrite its own diff; after posts against before's copy.
    fs.writeFileSync(path.join(m.prompts, "pr.diff"), "tampered\n");
    fs.writeFileSync(
      path.join(m.prompts, "review_candidates.json"),
      "one candidate",
    );
    const r = m.run("after", { TMPDIR: m.checkout });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(r.entrypoints).toEqual([
      "bitbucket-post-review.ts",
      "bitbucket-update-comment-link.ts",
    ]);
    expect(r.calls).toContain(`candidates from=${m.stateDir}/`);
    expect(r.calls).not.toContain(`from=${m.checkout}/`);
    expect(r.calls).toContain(
      `post token=${TOKEN} state=${m.stateDir}/prepare-state.json`,
    );
    expect(r.calls).toContain(
      `validated=approved diff=${m.stateDir}/pr.diff:the diff git=unreadable`,
    );
    expect(r.calls).not.toContain(`from=${m.prompts}`);
    expect(r.calls).toContain("data=one candidate");
    expect(r.calls).toContain(
      "finalize success=true state=" +
        `${m.stateDir}/prepare-state.json key=factory-droid-review`,
    );
  });

  it("closes the review with the session's error and posts nothing", () => {
    const m = machine();
    m.run("before");
    const r = m.run("after", {
      SESSION_ERROR_MESSAGE: "session timed out",
      VALIDATE_RESULT: "failed",
    });
    expect(r.status).toBe(1);
    expect(r.entrypoints).toEqual(["bitbucket-update-comment-link.ts"]);
    expect(r.calls).toContain("finalize success=false");
    expect(r.calls).toContain("error=session timed out");
    expect(r.stderr).not.toContain("session timed out");
    expect(r.stderr).toContain("Bitbucket review failed.");
  });

  it("closes the review with the caller's reason when validate died silently", () => {
    const m = machine();
    m.run("before");
    const r = m.run("after", {
      VALIDATE_RESULT: "failed",
      VALIDATE_ERROR_MESSAGE: "validate was killed",
    });
    expect(r.status).toBe(1);
    expect(r.calls).toContain("error=validate was killed");
    expect(r.stderr).not.toContain("validate was killed");
    expect(r.stderr).toContain("Bitbucket review failed.");
    expect(r.calls).not.toContain("post token");
  });

  it("closes the review instead of posting when the caller sets VALIDATE_ERROR_CODE", () => {
    const m = machine();
    m.run("before");
    m.run("validate");
    const r = m.run("after", { VALIDATE_ERROR_CODE: "oom" });
    expect(r.status).toBe(1);
    expect(r.entrypoints).toEqual(["bitbucket-update-comment-link.ts"]);
    expect(r.calls).toContain("finalize success=false");
  });

  it("passes the session's error code to the finalizer", () => {
    const m = machine();
    m.run("before");
    const r = m.run("after", {
      SESSION_ERROR_MESSAGE: "session hit its quota",
      SESSION_ERROR_CODE: "usage_limit",
      VALIDATE_RESULT: "failed",
    });
    expect(r.status).toBe(1);
    expect(r.calls).toContain("finalize success=false");
    expect(r.calls).toMatch(/ code=usage_limit$/m);
  });

  it("passes VALIDATE_ERROR_CODE to the finalizer only when validate wrote no error", () => {
    const silent = machine();
    silent.run("before");
    const r = silent.run("after", {
      VALIDATE_RESULT: "failed",
      VALIDATE_ERROR_CODE: "timeout",
    });
    expect(r.status).toBe(1);
    expect(r.calls).toMatch(/ code=timeout$/m);

    const wrote = machine();
    wrote.run("before");
    expect(wrote.run("validate", { STUB_VALIDATOR_FAIL: "1" }).status).toBe(1);
    const own = wrote.run("after", {
      VALIDATE_RESULT: "failed",
      VALIDATE_ERROR_CODE: "timeout",
    });
    expect(own.calls).toContain(
      "error=The validator pass failed with exit status 4.",
    );
    expect(own.calls).toMatch(/ code=$/m);
  });

  it("only closes a review it already posted when run again", () => {
    const m = machine();
    m.run("before");
    m.run("validate");
    const first = m.run("after", { STUB_FINALIZE_ERROR: "1" });
    expect(first.status).toBe(1);
    expect(first.calls).toContain("finalize success=true");
    expect(first.calls).not.toContain("finalize success=false");
    const retry = m.run("after");
    expect(retry.status).toBe(0);
    expect(retry.entrypoints).toEqual(["bitbucket-update-comment-link.ts"]);
    expect(retry.calls).toContain("results=posted-results");
    expect(m.run("after").entrypoints).toEqual([]);
  });

  it.each(["claim", "result"])(
    "does not proceed after a failed %s sync",
    (phase) => {
      const m = machine();
      m.run("before");
      m.run("validate");
      const sync = path.join(m.bin, "sync");
      fs.writeFileSync(
        sync,
        phase === "claim"
          ? "#!/bin/sh\nexit 1\n"
          : `#!/bin/sh\ntest ! -e '${m.stateDir}/review_post_results.json'\n`,
        { mode: 0o755 },
      );
      const first = m.run("after");
      expect(first.status).toBe(1);
      expect(first.entrypoints).toEqual(
        phase === "claim" ? [] : ["bitbucket-post-review.ts"],
      );
      fs.unlinkSync(sync);
      const retry = m.run("after");
      expect(retry.status).toBe(phase === "claim" ? 1 : 0);
      expect(retry.entrypoints).toEqual(
        phase === "claim" ? [] : ["bitbucket-update-comment-link.ts"],
      );
    },
  );

  it("closes the review as failed when posting fails", () => {
    const m = machine();
    m.run("before");
    m.run("validate");
    const r = m.run("after", { STUB_POST_ERROR: "1" });
    expect(r.status).toBe(1);
    expect(r.calls).toContain("finalize success=false");
    expect(r.calls).toContain("error=Posting the review failed");
  });
});
