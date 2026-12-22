import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { testSiblingWorktrees } from "../helpers/sibling-worktrees";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const TOKEN = "glpat-bot-token";
const SESSION_USER_LABEL = "SESSION_USER nobody";
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

/**
 * Stub `bun` (entrypoints), `git` (logging fetches) and `droid` binaries
 * record how gitlab/run-review.sh drives them, so every part runs without
 * network, models or root. STUB_RUN picks what gitlab-prepare.ts made of the
 * event. The validator gets a cleared environment, so the stubs read their
 * settings from stub.env.
 */
const BUN_STUB = `#!/usr/bin/env bash
. "__STUB_DIR__/stub.env"
echo "bun $*" >> "$STUB_LOG"
case "$*" in
  install*) ;;
  *gitlab-prepare.ts)
    echo "prepare cwd=$PWD token=\${GITLAB_TOKEN-unset} hosted=\${GITLAB_HOSTED-unset} bunfig=$* prompt=$DROID_PROMPT_FILE" >> "$STUB_LOG"
    echo "prepare git=\${GIT_CONFIG_COUNT-}:\${GIT_CONFIG_KEY_0-}:\${GIT_CONFIG_VALUE_0-} terminal=\${GIT_TERMINAL_PROMPT-}" >> "$STUB_LOG"
    case "\${STUB_RUN:-review}" in
      draft)
        printf '{\\n  "shouldRunReview": false,\\n  "reason": "draft MR. Comment @droid review to run anyway."\\n}' > "$DROID_STATE_FILE"
        ;;
      review)
        printf '{\\n  "shouldRunReview": true,\\n  "trackingNoteId": 99,\\n  "headSha": "%s"\\n}' "$STUB_PREPARED_HEAD" > "$DROID_STATE_FILE"
        [ -n "\${STUB_KILL_BEFORE:-}" ] && { kill -9 "$PPID"; exit 0; }
        mkdir -p "$(dirname "$DROID_PROMPT_FILE")"
        echo "candidates prompt" > "$DROID_PROMPT_FILE"
        printf "export RESOLVED_MODEL='openai-latest-premium'\\nexport RESOLVED_REASONING_EFFORT='high'\\nexport DROID_REVIEW_HEAD_SHA='%s'\\nexport DROID_SESSION_TAG_VALIDATOR='{\\"pass\\":\\"validator\\"}'\\nexport FACTORY_REVIEW_BASE_REF='%s'\\n" "$STUB_PREPARED_HEAD" "$STUB_BASE_REF" > "$DROID_RESOLVED_ENV_FILE"
        ;;
    esac
    if [ -n "\${STUB_STATUS_WRITTEN:-}" ] && [ -n "\${DROID_STATUS_WRITTEN_FILE:-}" ]; then
      printf '%s\\n4821\\n' "$GITLAB_RUN_ID" > "$DROID_STATUS_WRITTEN_FILE"
    fi
    [ -z "\${STUB_PREPARE_CRASH:-}" ] || exit 3
    ;;
  *gitlab-prepare-validator.ts)
    echo "validator-prompt token=\${GITLAB_TOKEN-unset} state=$DROID_STATE_FILE" >> "$STUB_LOG"
    if [ "\${STUB_CANDIDATES:-valid}" = invalid ]; then
      printf '{\\n  "shouldRunReview": true,\\n  "validatorSkippedReason": "no comments"\\n}' > "$DROID_STATE_FILE"
    fi
    echo "validator prompt" > "$DROID_PROMPT_FILE"
    ;;
  *gitlab-post-review.ts)
    echo "post token=$GITLAB_TOKEN state=$DROID_STATE_FILE from=$REVIEW_VALIDATED_PATH validated=$(cat "$REVIEW_VALIDATED_PATH" 2>/dev/null) git=$(git config --get droid.planted || echo unreadable)" >> "$STUB_LOG"
    echo posted-results > "$REVIEW_POST_RESULTS_PATH"
    [ -z "\${STUB_POST_ERROR:-}" ] || exit 1
    ;;
  *gitlab-update-comment-link.ts)
    echo "finalize success=$DROID_SUCCESS head=$DROID_REVIEW_HEAD_SHA marker=\${DROID_STATUS_WRITTEN_FILE-unset} state=$DROID_STATE_FILE error=$(cat "$DROID_ERROR_FILE" 2>/dev/null) results=$(cat "$REVIEW_POST_RESULTS_PATH" 2>/dev/null)" >> "$STUB_LOG"
    [ -z "\${STUB_FINALIZE_ERROR:-}" ] || exit 1
    ;;
esac
exit 0
`;

// Logs fetches with the header git sees, and with STUB_LAG moves the merge
// request ref to its real head only after the first fetch, as GitLab does
// a little after a push.
const GIT_STUB = `#!/usr/bin/env bash
. "__STUB_DIR__/stub.env"
if [ "$1" = fetch ]; then
  echo "git $* header=\${GIT_CONFIG_KEY_0-}:\${GIT_CONFIG_VALUE_0-}" >> "$STUB_LOG"
  /usr/bin/git "$@"
  status=$?
  if [ -n "\${STUB_LAG:-}" ]; then
    /usr/bin/git -C "__STUB_DIR__/origin.git" update-ref refs/merge-requests/1/head "$STUB_LAG"
  fi
  exit $status
fi
case " $* " in
  *" checkout "*) echo "git $* header=\${GIT_CONFIG_KEY_0-}:\${GIT_CONFIG_VALUE_0-}" >> "$STUB_LOG" ;;
esac
exec /usr/bin/git "$@"
`;

// Runs the command as the current user. The session user's access to a
// directory is STUB_SESSION_CANNOT_ENTER's to say, since the tests are not root.
const RUNUSER_STUB = `#!/usr/bin/env bash
. "__STUB_DIR__/stub.env"
shift 3
echo "runuser $*" >> "$STUB_LOG"
if [ "$1" = test ] && [ -n "\${STUB_SESSION_CANNOT_ENTER:-}" ]; then exit 1; fi
exec "$@"
`;

const DROID_STUB = `#!/usr/bin/env bash
. "__STUB_DIR__/stub.env"
env > "__STUB_DIR__/validator.env"
echo "droid $*" >> "$STUB_LOG"
[ -z "\${STUB_VALIDATOR_FAIL:-}" ] || exit 4
while [ $# -gt 0 ]; do [ "$1" = -f ] && prompt="$2"; shift; done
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

/** One machine: a target project with a merge request, and its clone. */
function machine() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gl-run-"));
  dirs.push(root);
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  for (const [name, stub] of Object.entries({
    bun: BUN_STUB,
    git: GIT_STUB,
    droid: DROID_STUB,
    runuser: RUNUSER_STUB,
  }))
    fs.writeFileSync(
      path.join(bin, name),
      stub.replaceAll("__STUB_DIR__", root),
      {
        mode: 0o755,
      },
    );
  const action = path.join(root, "action");
  fs.mkdirSync(path.join(action, "gitlab"), { recursive: true });
  fs.mkdirSync(path.join(action, "lib"));
  for (const file of [
    "gitlab/run-review.sh",
    "lib/factory-run.sh",
    "lib/hosted-review.sh",
  ])
    fs.copyFileSync(path.join(REPO_ROOT, file), path.join(action, file));
  fs.cpSync(
    path.join(REPO_ROOT, ".factory/droids"),
    path.join(action, ".factory/droids"),
    { recursive: true },
  );

  // The target project: main, and a merge request whose head (from a fork
  // or not) exists only as refs/merge-requests/1/head.
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  git(work, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(work, "f.txt"), "base\n");
  git(work, "add", ".");
  git(work, "commit", "-qm", "base");
  const base = git(work, "rev-parse", "HEAD");
  git(work, "checkout", "-qb", "fork-branch");
  fs.writeFileSync(path.join(work, "f.txt"), "change\n");
  git(work, "commit", "-qam", "change");
  const head = git(work, "rev-parse", "HEAD");
  const origin = path.join(root, "origin.git");
  git(root, "clone", "-q", "--bare", "--branch", "main", work, origin);
  git(origin, "fetch", "-q", work, `${head}:refs/merge-requests/1/head`);
  git(origin, "branch", "-q", "-D", "fork-branch").toString();
  const checkout = path.join(root, "checkout");
  git(root, "clone", "-q", origin, checkout);

  const runnerTemp = path.join(root, "runner-temp");
  fs.mkdirSync(runnerTemp);
  const home = path.join(root, "home");
  const tmp = path.join(root, "tmp");
  fs.mkdirSync(tmp);
  const log = path.join(root, "calls.log");
  const prompts = path.join(runnerTemp, "droid-prompts");
  const stateDir = path.join(runnerTemp, "gitlab-review");
  const validatorEnv = path.join(root, "validator.env");

  const run = (
    part: "before" | "validate" | "after",
    env: Record<string, string | undefined> = {},
  ) => {
    fs.writeFileSync(log, "");
    fs.rmSync(validatorEnv, { force: true });
    const stub = {
      STUB_LOG: log,
      STUB_PREPARED_HEAD: head,
      STUB_BASE_REF: base,
      ...env,
    };
    fs.writeFileSync(
      path.join(root, "stub.env"),
      Object.entries(stub)
        .filter(([name, value]) => name.startsWith("STUB_") && value)
        .map(([name, value]) => `export ${name}=${shellQuote(value!)}\n`)
        .join(""),
    );
    const merged: Record<string, string | undefined> = {
      PATH: `${bin}:/usr/bin:/bin`,
      HOME: home,
      TMPDIR: tmp,
      RUNNER_TEMP: runnerTemp,
      GITLAB_HOSTED: "true",
      GITLAB_SERVER_URL: "https://gitlab.example",
      GITLAB_API_URL: "https://gitlab.example/api/v4",
      GITLAB_PROJECT_ID: "42",
      GITLAB_PROJECT_PATH: "group/repo",
      GITLAB_SOURCE_PROJECT_ID: "77",
      GITLAB_MR_IID: "1",
      GITLAB_HEAD_SHA: head,
      GITLAB_EVENT_NAME: "merge_request",
      GITLAB_ACTOR: "author",
      GITLAB_RUN_ID: "run-1",
      GITLAB_TOKEN: part === "validate" ? undefined : TOKEN,
      GITLAB_MR_REF_WAIT_SECONDS: "1",
      SESSION_FACTORY_DIR: path.join(home, ".factory-session"),
      SESSION_FACTORY_ENV: "session-env",
      FACTORY_API_KEY: "fk-123",
      VALIDATE_RESULT: "succeeded",
      ...env,
    };
    const result = spawnSync(
      "bash",
      [path.join(action, "gitlab/run-review.sh"), part],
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
    base,
    head,
    origin,
    checkout,
    prompts,
    stateDir,
    stateFile: path.join(stateDir, "state"),
    beforeDir: path.join(stateDir, "before"),
    beforeErrorFile: path.join(stateDir, "before-error"),
    errorFile: path.join(prompts, "gitlab-review-error"),
  };
}

describe("gitlab/run-review.sh before", () => {
  it("prepares the review and checks the merge request head out in the target clone", () => {
    const m = machine();
    const r = m.run("before");
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(r.entrypoints).toEqual([
      "bun install --frozen-lockfile",
      "gitlab-prepare.ts",
    ]);
    expect(r.calls).toContain(
      `prepare cwd=${m.checkout} token=${TOKEN} hosted=true`,
    );
    expect(r.calls).toContain(`prompt=${m.prompts}/droid-prompt.txt`);
    // Fetched from the target project into a ref of its own, with the token
    // in a header only, never on a command line.
    expect(r.fetches).toHaveLength(1);
    expect(r.fetches[0]).toContain(
      "origin +refs/merge-requests/1/head:refs/droid/mr-head",
    );
    expect(r.fetches[0]).toContain(
      `header=http.${m.origin}.extraheader:Authorization: Basic ${Buffer.from(`oauth2:${TOKEN}`).toString("base64")}`,
    );
    expect(git(m.checkout, "rev-parse", "refs/droid/mr-head")).toBe(m.head);
    expect(git(m.checkout, "rev-parse", "HEAD")).toBe(m.head);
    expect(git(m.checkout, "rev-parse", "--show-toplevel")).toBe(
      fs.realpathSync(m.checkout),
    );
    expect(git(m.checkout, "remote", "get-url", "origin")).toBe(m.origin);
    expect(git(m.checkout, "config", "--list")).not.toContain(TOKEN);
    expect(fs.readFileSync(m.stateFile, "utf8")).toBe(
      "REVIEW_MODEL=openai-latest-premium\nREASONING_EFFORT=high\n",
    );
    expect(fs.readFileSync(`${m.prompts}/droid-prompt.txt`, "utf8")).toBe(
      "candidates prompt\n",
    );
    expect(fs.existsSync(m.beforeDir)).toBe(false);
    expect(fs.existsSync(m.beforeErrorFile)).toBe(false);
  });

  it("lets prepare's git fetch the review base with the token in a header only", () => {
    const m = machine();
    const r = m.run("before");
    expect(r.status).toBe(0);
    expect(r.calls).toContain(
      `prepare git=1:http.${m.origin}.extraheader:Authorization: Basic ${Buffer.from(`oauth2:${TOKEN}`).toString("base64")} terminal=0\n`,
    );
    // Not on a command line, which any user can read.
    expect(r.calls).not.toMatch(/^bun .*Authorization/m);
    expect(git(m.checkout, "config", "--list")).not.toContain(TOKEN);
  });

  it("refuses a run directory the session user cannot enter, before opening a review", () => {
    const m = machine();
    fs.chmodSync(m.root, 0o755);
    const sessionUser = { SESSION_USER: "nobody" };
    // Searchable by others, yet the session user cannot enter it (for
    // example mode 0701 with the session user in the owning group).
    fs.chmodSync(path.dirname(m.prompts), 0o711);
    const r = m.run("before", {
      ...sessionUser,
      STUB_SESSION_CANNOT_ENTER: "1",
    });
    expect(r.status).toBe(1);
    expect(r.entrypoints).toEqual([]);
    expect(r.stderr).toContain(`${SESSION_USER_LABEL} cannot enter`);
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
    const r = m.run("before", { SESSION_USER: "nobody" });
    expect(r.status).toBe(1);
    expect(r.entrypoints).toEqual([]);
    expect(r.stderr).toContain(
      `${fs.realpathSync(inside)} is inside the clone, which before hands over to SESSION_USER.`,
    );
  });

  it("refuses a run directory inside the clone it hands over, before opening a review", () => {
    const m = machine();
    const inside = path.join(fs.realpathSync(m.checkout), "runner-temp");
    fs.mkdirSync(inside);
    const r = m.run("before", { SESSION_USER: "nobody", RUNNER_TEMP: inside });
    expect(r.status).toBe(1);
    expect(r.entrypoints).toEqual([]);
    expect(r.stderr).toContain(`${inside} is inside the clone`);
    // Outside the clone, as machine() lays it out, passes this check.
    expect(m.run("before", { SESSION_USER: "nobody" }).stderr).not.toContain(
      "is inside the clone",
    );
  });

  it("refuses a clone with no origin remote, before opening a review", () => {
    const m = machine();
    git(m.checkout, "remote", "rename", "origin", "upstream");
    const r = m.run("before");
    expect(r.status).toBe(1);
    expect(r.entrypoints).toEqual(["bun install --frozen-lockfile"]);
    expect(r.stderr).toContain("The clone has no origin remote.");
  });

  it("checks the merge request head out with the token header for origin only", () => {
    const m = machine();
    const r = m.run("before");
    expect(r.status).toBe(0);
    // A partial clone's checkout fetches missing blobs from origin.
    expect(r.calls).toContain(
      `checkout -q --detach refs/droid/mr-head header=http.${m.origin}.extraheader:Authorization: Basic ${Buffer.from(`oauth2:${TOKEN}`).toString("base64")}\n`,
    );
    expect(git(m.checkout, "config", "--list")).not.toContain(TOKEN);
  });

  testSiblingWorktrees(machine, git);

  it("accepts a hosted clone with a clean HTTPS origin and transient auth", () => {
    const m = machine();
    const origin = "https://gitlab.example/group/repo.git";
    git(m.checkout, "remote", "set-url", "origin", origin);
    // Route the fixture's HTTPS fetch to the local bare repository.
    git(m.checkout, "config", `url.${m.origin}.insteadOf`, origin);
    const run = m.run("before");
    expect(run.status, run.stderr).toBe(0);
    expect(git(m.checkout, "config", "remote.origin.url")).toBe(origin);
    expect(git(m.checkout, "config", "--list")).not.toContain("extraheader");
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
        "http.https://gitlab.example/.extraheader",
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

  it("refuses a clone whose remote URL holds credentials, before opening a review", () => {
    const m = machine();
    git(
      m.checkout,
      "remote",
      "set-url",
      "origin",
      "https://oauth2:secret@gitlab.example/group/repo.git",
    );
    const r = m.run("before");
    expect(r.status).toBe(1);
    expect(r.entrypoints).toEqual(["bun install --frozen-lockfile"]);
    expect(r.stderr).toContain("remote URL holds credentials");
    expect(r.stderr).not.toContain("secret");
  });

  it("refuses a wait that is not whole seconds before opening a review", () => {
    const m = machine();
    const r = m.run("before", { GITLAB_MR_REF_WAIT_SECONDS: "1e2" });
    expect(r.status).toBe(1);
    expect(r.entrypoints).toEqual(["bun install --frozen-lockfile"]);
    expect(r.stderr).toContain("whole number of seconds");
  });

  it("reads a zero-padded wait as decimal seconds", () => {
    const m = machine();
    const r = m.run("before", { GITLAB_MR_REF_WAIT_SECONDS: "08" });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });

  it("retries until the merge request ref reaches the head", () => {
    const m = machine();
    git(m.origin, "update-ref", "refs/merge-requests/1/head", m.base);
    const r = m.run("before", {
      STUB_LAG: m.head,
      GITLAB_MR_REF_WAIT_SECONDS: "10",
    });
    expect(r.status).toBe(0);
    expect(r.fetches).toHaveLength(2);
    expect(git(m.checkout, "rev-parse", "HEAD")).toBe(m.head);
  }, 20_000);

  it("fails with the reason when the ref never reaches the head, and closes the review", () => {
    const m = machine();
    git(m.origin, "update-ref", "refs/merge-requests/1/head", m.base);
    // A slow first fetch can use up a short wait, so the retry itself is
    // covered by the test above.
    const r = m.run("before", { GITLAB_MR_REF_WAIT_SECONDS: "2" });
    expect(r.status).toBe(1);
    expect(r.fetches.length).toBeGreaterThanOrEqual(1);
    const reason = `refs/merge-requests/1/head did not reach ${m.head} within 2s (it is at ${m.base}).`;
    expect(fs.readFileSync(m.beforeErrorFile, "utf8")).toBe(`${reason}\n`);
    expect(r.calls).toContain(`finalize success=false head=${m.head}`);
    expect(r.calls).toContain(`error=${reason}`);
    expect(fs.existsSync(m.stateFile)).toBe(false);
    expect(git(m.checkout, "rev-parse", "HEAD")).toBe(m.base);
    // after then has nothing left to close.
    expect(m.run("after").entrypoints).toEqual([]);
  });

  it("fails when the merge request moved on while preparing", () => {
    const m = machine();
    const r = m.run("before", { STUB_PREPARED_HEAD: m.base });
    expect(r.status).toBe(1);
    expect(fs.readFileSync(m.beforeErrorFile, "utf8")).toContain(
      `moved from ${m.head} to ${m.base}`,
    );
    expect(r.fetches).toHaveLength(0);
  });

  it("exits 78 for a skipped draft, after which validate and after do nothing", () => {
    const m = machine();
    const r = m.run("before", { STUB_RUN: "draft" });
    expect(r.status).toBe(78);
    expect(r.stdout).toContain("Nothing to review");
    expect(r.fetches).toHaveLength(0);
    expect(fs.existsSync(m.stateFile)).toBe(false);
    expect(fs.existsSync(m.beforeErrorFile)).toBe(false);
    for (const part of ["validate", "after"] as const) {
      const later = m.run(part);
      expect(later.status).toBe(0);
      expect(later.entrypoints).toEqual([]);
    }
  });

  it("is closed by after when it was stopped mid-preparation", () => {
    const m = machine();
    const r = m.run("before", { STUB_KILL_BEFORE: "1" });
    expect(r.signal).toBe("SIGKILL");
    const closed = m.run("after");
    expect(closed.status).toBe(1);
    expect(closed.calls).toContain(
      `finalize success=false head=${m.head} marker=${m.stateDir}/status-written state=`,
    );
    expect(closed.calls).toContain("stopped while preparing the review");
    expect(fs.existsSync(m.beforeDir)).toBe(false);
  });

  it("leaves the job-opened marker when preparing fails after the status write", () => {
    const m = machine();
    const r = m.run("before", {
      STUB_STATUS_WRITTEN: "1",
      STUB_PREPARE_CRASH: "1",
    });
    expect(r.status).toBe(1);
    expect(
      fs.readFileSync(path.join(m.stateDir, "status-written"), "utf8"),
    ).toBe("run-1\n4821\n");
    // The finish trap closes the review knowing where the marker is.
    expect(r.calls).toContain(
      `finalize success=false head=${m.head} marker=${m.stateDir}/status-written`,
    );
    expect(fs.existsSync(m.beforeDir)).toBe(false);
  });
});

describe("gitlab/run-review.sh validate", () => {
  it("runs with no GitLab token, and gives the validator none", () => {
    const m = machine();
    expect(m.run("before").status).toBe(0);
    for (const token of [undefined, "leaked-token"]) {
      // Nor does it need the GitLab API's variables, or the session's profile.
      const r = m.run("validate", {
        GITLAB_TOKEN: token,
        GITLAB_API_URL: undefined,
        GITLAB_PROJECT_ID: undefined,
        GITLAB_MR_IID: undefined,
        GITLAB_RUN_ID: undefined,
        SESSION_FACTORY_DIR: undefined,
      });
      expect(r.stderr).toBe("");
      expect(r.status).toBe(0);
      expect(r.entrypoints).toEqual(["gitlab-prepare-validator.ts"]);
      expect(r.calls).toContain("validator-prompt token=unset");
      expect(r.calls).toContain(
        `droid exec -f ${m.prompts}/droid-prompt.txt --enabled-tools Read,Grep,Glob,LS,Execute,Edit,Create,ApplyPatch,Skill --output-format stream-json --skip-permissions-unsafe --model openai-latest-premium --reasoning-effort high --tag {"pass":"validator"}`,
      );
      expect(r.validatorEnv).toContain("FACTORY_ENV=session-env");
      expect(r.validatorEnv).toContain("FACTORY_API_KEY=fk-123");
      expect(r.validatorEnv).not.toContain("GITLAB");
      expect(r.validatorEnv).not.toContain("leaked-token");
      expect(
        fs.readFileSync(`${m.prompts}/review_validated.json`, "utf8"),
      ).toBe("approved\n");
    }
  });

  it("gives the validator the trusted review base, so it reads no REVIEW.md from the merge request", () => {
    const m = machine();
    expect(m.run("before").status).toBe(0);
    const r = m.run("validate");
    expect(r.status).toBe(0);
    expect(r.validatorEnv).toContain(`FACTORY_REVIEW_BASE_REF=${m.base}\n`);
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
    expect(after.entrypoints).toEqual(["gitlab-update-comment-link.ts"]);
    expect(after.calls).toContain("finalize success=false");
    expect(after.calls).toContain("did not write valid candidates");
  });

  it("skips the validator after a failed session", () => {
    const m = machine();
    m.run("before");
    const r = m.run("validate", { SESSION_ERROR_MESSAGE: "session timed out" });
    expect(r.status).toBe(0);
    expect(r.entrypoints).toEqual([]);
  });
});

describe("gitlab/run-review.sh after", () => {
  it("requires GITLAB_RUN_ID, which says whether the status marker is this run's", () => {
    const m = machine();
    m.run("before", { STUB_STATUS_WRITTEN: "1" });
    m.run("validate");
    const r = m.run("after", { GITLAB_RUN_ID: undefined });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("GITLAB_RUN_ID");
    expect(r.entrypoints).toEqual([]);
  });
  it("posts the validated review and closes it, running no git in the clone", () => {
    const m = machine();
    m.run("before");
    m.run("validate");
    git(m.checkout, "config", "droid.planted", "yes");
    const r = m.run("after");
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(r.entrypoints).toEqual([
      "gitlab-post-review.ts",
      "gitlab-update-comment-link.ts",
    ]);
    expect(r.calls).toContain(
      `post token=${TOKEN} state=${m.stateDir}/prepare-state.json`,
    );
    expect(r.calls).toContain("validated=approved git=unreadable");
    expect(r.calls).not.toContain(`from=${m.prompts}`);
    expect(r.calls).toContain(`finalize success=true head=${m.head}`);
  });

  it("closes the review with the session's error and posts nothing", () => {
    const m = machine();
    m.run("before");
    const r = m.run("after", {
      SESSION_ERROR_MESSAGE: "session timed out",
      VALIDATE_RESULT: "failed",
    });
    expect(r.status).toBe(1);
    expect(r.entrypoints).toEqual(["gitlab-update-comment-link.ts"]);
    expect(r.calls).toContain("finalize success=false");
    expect(r.calls).toContain("error=session timed out");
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
    expect(r.calls).not.toContain("post token");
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
    expect(retry.entrypoints).toEqual(["gitlab-update-comment-link.ts"]);
    expect(retry.calls).toContain(`finalize success=true head=${m.head}`);
    expect(retry.calls).toContain("results=posted-results");
  });

  it("does nothing when run again after closing the review", () => {
    const m = machine();
    m.run("before");
    m.run("validate");
    expect(m.run("after").status).toBe(0);
    const replay = m.run("after");
    expect(replay.status).toBe(0);
    expect(replay.entrypoints).toEqual([]);
    const failed = machine();
    failed.run("before");
    expect(failed.run("after", { VALIDATE_RESULT: "failed" }).status).toBe(1);
    expect(failed.run("after").entrypoints).toEqual([]);
  });

  it("fails when it cannot record the review as closed, so a retry closes it", () => {
    const m = machine();
    m.run("before");
    m.run("validate");
    expect(m.run("after", { STUB_FINALIZE_ERROR: "1" }).status).toBe(1);
    const closed = path.join(m.stateDir, "closed");
    fs.mkdirSync(closed);
    const unrecorded = m.run("after");
    expect(unrecorded.calls).toContain("finalize success=true");
    expect(unrecorded.status).toBe(1);
    fs.rmdirSync(closed);
    const retry = m.run("after");
    expect(retry.status).toBe(0);
    expect(retry.entrypoints).toEqual(["gitlab-update-comment-link.ts"]);
    expect(m.run("after").entrypoints).toEqual([]);
  });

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
