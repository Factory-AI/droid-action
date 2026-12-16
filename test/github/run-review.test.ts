import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { UNRESOLVABLE_REVIEW_BASE_REF } from "../../src/core/review/base-ref";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const WRITE_TOKEN = "ghs_write_token";
const READ_TOKEN = "ghs_read_token";
// lib/factory-run.sh's SESSION_FILE_MAX_BYTES.
const SESSION_FILE_MAX_BYTES = 16 * 1024 * 1024;
// Webhook payloads, trimmed to a few fields for the stubs to print.
const EVENTS = {
  pull_request: {
    action: "synchronize",
    pull_request: { number: 7, head: { sha: HEAD } },
  },
  issue_comment: {
    action: "created",
    issue: { number: 7, pull_request: {} },
    comment: { id: 101, body: "@droid review" },
  },
  pull_request_review_comment: {
    action: "created",
    pull_request: { number: 7 },
    comment: { id: 102, body: "@droid review" },
  },
  pull_request_review: {
    action: "submitted",
    pull_request: { number: 7 },
    review: { id: 103, body: "@droid review" },
  },
};
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

/**
 * Stub `bun` (entrypoints), `runuser`, `chown` and `env` binaries record how
 * run-review.sh drives them, so every part is tested without network, models
 * or root. The entrypoint stubs report outputs the way @actions/core does;
 * STUB_RUN picks what prepare.ts made of the event. The validator and runuser
 * get cleared environments, so the stubs read their settings from stub.env;
 * the validator stub records the environment it received, and runuser runs
 * its command with the session user's HOME.
 */
const BUN_STUB = `#!/usr/bin/env bash
received_env="$(env)"
. "__STUB_DIR__/stub.env"
echo "bun $*" >> "$STUB_LOG"
out() { printf '%s<<EOF\\n%s\\nEOF\\n' "$1" "$2" >> "$GITHUB_OUTPUT"; }
# The event an entrypoint parses.
event() { printf 'event=%s:%s' "$GITHUB_EVENT_NAME" "$(cat "$GITHUB_EVENT_PATH")"; }
case "$*" in
  *prepare.ts)
    echo "prepare actor=$GITHUB_ACTOR $(event) automation=\${FACTORY_AUTOMATION-unset} auto=[\${AUTOMATIC_REVIEW-unset}] security=[\${AUTOMATIC_SECURITY_REVIEW-unset}] config=[\${REVIEW_CONFIG_JSON-unset}] override=$OVERRIDE_GITHUB_TOKEN cwd=$PWD prior=$REVIEW_PRIOR_FINDINGS_PATH prior_diff=$REVIEW_PRIOR_DIFF_PATH" >> "$STUB_LOG"
    echo "::add-mask::$OVERRIDE_GITHUB_TOKEN"
    out github_token "$OVERRIDE_GITHUB_TOKEN"
    out mcp_tools "{\\"env\\":{\\"GITHUB_TOKEN\\":\\"$OVERRIDE_GITHUB_TOKEN\\"}}"
    run="\${STUB_RUN:-review}"
    if [ "$run" = untriggered ]; then out contains_trigger false; exit 0; fi
    out contains_trigger true
    case "$run" in
      review | skipped-review)
        out pr_number 7
        out review_head_sha "\${STUB_REVIEW_HEAD-${HEAD}}"
        out review_base_sha "\${STUB_REVIEW_BASE-${BASE}}"
        out review_check_id 11
        out review_comment_id 22
        out droid_comment_id 22
        out droid_exec_run_type droid-review
        out review_security_only "\${STUB_SECURITY_ONLY:-false}"
        out review_config_json '{"review_depth":"shallow"}'
        out review_model openai-latest-fast
        out review_reasoning_effort default
        [ -z "\${STUB_FALLBACK_NOTE:-}" ] || out model_fallback_note "$STUB_FALLBACK_NOTE"
        printf 'REVIEW_DEPTH<<EOF\\nshallow\\nEOF\\n' >> "$GITHUB_ENV"
        if [ "$run" = skipped-review ]; then
          out run_code_review false
          out steward_skipped true
          exit 0
        fi
        out run_code_review true
        echo "candidates prompt" > "$RUNNER_TEMP/droid-prompts/droid-prompt.txt"
        [ -n "\${STUB_NO_DIFF:-}" ] || echo "diff --git a/f b/f" > "$RUNNER_TEMP/droid-prompts/pr.diff"
        ;;
      finished)
        out droid_exec_run_type droid-help
        out run_code_review false
        out steward_skipped true
        ;;
      fix | question | security-full)
        dir="$(mktemp -d "$RUNNER_TEMP/droid-command-XXXXXX")"
        echo '{"threads":[]}' > "$dir/context.json"
        echo "command prompt" > "$RUNNER_TEMP/droid-prompts/droid-prompt.txt"
        out droid_exec_run_type "droid-$run"
        out run_code_review false
        out command_mode "$run"
        out command_output_path "$dir/result"
        out command_expected_head ${HEAD}
        out command_fix_mode commit
        out command_pr_number 7
        out command_actor "$GITHUB_ACTOR"
        out command_root_comment_id 100
        [ "$run" != security-full ] || out install_security_skills true
        ;;
      steward)
        out droid_exec_run_type ci-steward
        ;;
    esac
    if [ -n "\${STUB_PREPARE_ERROR:-}" ]; then
      out prepare_error "$STUB_PREPARE_ERROR"
      [ -z "\${STUB_PREPARE_ERROR_CODE:-}" ] || out prepare_error_code "$STUB_PREPARE_ERROR_CODE"
      exit 1
    fi
    if [ -n "\${STUB_PREPARE_CRASH:-}" ]; then exit 3; fi
    # The check is open: stop run-review.sh the way a timeout's SIGKILL does.
    if [ -n "\${STUB_KILL_BEFORE:-}" ]; then kill -9 "$PPID"; exit 0; fi
    ;;
  *github-review-lifecycle.ts)
    echo "lifecycle-env automation=\${FACTORY_AUTOMATION-unset}" >> "$STUB_LOG"
    echo "lifecycle-note [\${MODEL_FALLBACK_NOTE-unset}]" >> "$STUB_LOG"
    [ -z "\${DROID_ERROR_MESSAGE:-}" ] || echo "lifecycle-droid-error [$DROID_ERROR_MESSAGE]" >> "$STUB_LOG"
    code="\${DROID_POST_ERROR_CODE:-}\${DROID_VALIDATOR_ERROR_CODE:-}\${DROID_ERROR_CODE:-}\${PREPARE_ERROR_CODE:-}"
    [ -z "$code" ] || echo "lifecycle-error-code [$code]" >> "$STUB_LOG"
    echo "lifecycle phase=$REVIEW_PHASE check=$REVIEW_CHECK_ID head=$REVIEW_HEAD_SHA success=\${DROID_SUCCESS-unset} error=\${DROID_POST_ERROR_MESSAGE:-}\${DROID_VALIDATOR_ERROR_MESSAGE:-}\${PREPARE_ERROR:-} pr=$PR_NUMBER" >> "$STUB_LOG"
    ;;
  *prepare-validator.ts)
    echo "validator-prompt effort=[$REASONING_EFFORT] depth=$REVIEW_DEPTH model=$REVIEW_MODEL comment=$DROID_COMMENT_ID token=$GITHUB_TOKEN prior=$REVIEW_PRIOR_FINDINGS_PATH $(event)" >> "$STUB_LOG"
    if [ "\${STUB_CANDIDATES:-valid}" = invalid ]; then out validator_should_run false; exit 0; fi
    out validator_should_run true
    [ -z "\${STUB_VALIDATOR_PROMPT_NOTE:-}" ] || out model_fallback_note "$STUB_VALIDATOR_PROMPT_NOTE"
    out droid_args '--enabled-tools "Read"'
    out mcp_tools '{"mcpServers":{}}'
    ;;
  *base-action/src/index.ts)
    printf '%s\\n' "$received_env" > "__STUB_DIR__/validator.env"
    [ -z "\${STUB_VALIDATOR_NOTE:-}" ] || out model_fallback_note "$STUB_VALIDATOR_NOTE"
    if [ -n "\${STUB_VALIDATOR_ERROR:-}" ]; then
      out error_message "$STUB_VALIDATOR_ERROR"
      [ -z "\${STUB_VALIDATOR_ERROR_CODE:-}" ] || out error_code "$STUB_VALIDATOR_ERROR_CODE"
      exit 1
    fi
    echo approved > "$(dirname "$INPUT_PROMPT_FILE")/review_validated.json"
    ;;
  *github-post-review.ts)
    echo "post token=$GITHUB_TOKEN effort=[$REASONING_EFFORT] check=$REVIEW_CHECK_ID automation=\${FACTORY_AUTOMATION-unset} note=[\${MODEL_FALLBACK_NOTE-unset}] bun_options=\${BUN_OPTIONS-unset} git_config=$(git config --get droid.planted || echo unreadable) validated=$(cat "$REVIEW_VALIDATED_PATH" 2>/dev/null) from=$REVIEW_VALIDATED_PATH diff=$REVIEW_DIFF_PATH:$(head -n 1 "$REVIEW_DIFF_PATH" 2>/dev/null) prior_diff=$REVIEW_PRIOR_DIFF_PATH $(event)" >> "$STUB_LOG"
    if [ -n "\${STUB_POST_ERROR:-}" ]; then
      out error_message "$STUB_POST_ERROR"
      [ -z "\${STUB_POST_ERROR_CODE:-}" ] || out error_code "$STUB_POST_ERROR_CODE"
      exit 1
    fi
    ;;
  *github-post-command.ts)
    echo "post-command token=$GITHUB_TOKEN mode=$COMMAND_MODE fix_mode=$COMMAND_FIX_MODE pr=$COMMAND_PR_NUMBER root=$COMMAND_ROOT_COMMENT_ID head=$COMMAND_EXPECTED_HEAD actor=$COMMAND_ACTOR repo=$REPO_OWNER/$REPO_NAME success=$DROID_SUCCESS output=$COMMAND_OUTPUT_PATH:$(cat "$COMMAND_OUTPUT_PATH" 2>/dev/null)" >> "$STUB_LOG"
    bundle="$(dirname "$COMMAND_OUTPUT_PATH")/security_report.bundle"
    [ ! -s "$bundle" ] || echo "bundle $(cat "$bundle")" >> "$STUB_LOG"
    if [ -n "\${STUB_POST_ERROR:-}" ]; then echo "::error::$STUB_POST_ERROR"; exit 1; fi
    ;;
esac
exit 0
`;

const RUNUSER_STUB = `#!/usr/bin/env bash
. "__STUB_DIR__/stub.env"
[ "$1" = -u ] && [ "$3" = -- ] || exit 64
echo "runuser $2 token=\${GITHUB_TOKEN-unset} \${*:4}" >> "$STUB_LOG"
shift 3
HOME="__STUB_DIR__/session-home" exec "$@"
`;

const CHOWN_STUB = `#!/usr/bin/env bash
. "__STUB_DIR__/stub.env"
echo "chown $*" >> "$STUB_LOG"
[ -z "\${STUB_CHOWN_FAIL:-}" ] || exit 1
`;

// Serves any bun release download as a zip holding the bun stub, which the
// test moves to bin/bun-stub when it wants install_bun to run.
const CURL_STUB = `#!/usr/bin/env bash
while [ $# -gt 0 ]; do
  case "$1" in -o) out="$2"; shift ;; https://*) url="$1" ;; esac
  shift
done
build="\${url##*/bun-}"
python3 - "$out" "bun-\${build%.zip}/bun" "__STUB_DIR__/bin/bun-stub" <<'PY'
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w") as z:
    z.write(sys.argv[3], sys.argv[2])
PY
`;

const DROID_STUB = `#!/usr/bin/env bash
echo "droid FACTORY_ENV=\${FACTORY_ENV-unset} $*" >> "__STUB_DIR__/calls.log"
`;

// Any user can read env(1)'s arguments in /proc/<pid>/cmdline.
const ENV_STUB = `#!/usr/bin/env bash
echo "env $*" >> "__STUB_DIR__/calls.log"
exec /usr/bin/env "$@"
`;

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** One machine: every part of a run shares its RUNNER_TEMP and HOME. */
function machine() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gh-run-"));
  dirs.push(root);
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  const stubs = {
    bun: BUN_STUB,
    runuser: RUNUSER_STUB,
    chown: CHOWN_STUB,
    env: ENV_STUB,
    curl: CURL_STUB,
    droid: DROID_STUB,
  };
  for (const [name, stub] of Object.entries(stubs))
    fs.writeFileSync(
      path.join(bin, name),
      stub.replaceAll("__STUB_DIR__", root),
      {
        mode: 0o755,
      },
    );
  // A copy of droid-action, so that with SESSION_USER the directories above
  // it are the test's own.
  const action = path.join(root, "action");
  fs.mkdirSync(path.join(action, "github"), { recursive: true });
  fs.mkdirSync(path.join(action, "lib"));
  fs.copyFileSync(
    path.join(REPO_ROOT, "github/run-review.sh"),
    path.join(action, "github/run-review.sh"),
  );
  fs.copyFileSync(
    path.join(REPO_ROOT, "lib/factory-run.sh"),
    path.join(action, "lib/factory-run.sh"),
  );
  fs.cpSync(
    path.join(REPO_ROOT, ".factory/droids"),
    path.join(action, ".factory/droids"),
    { recursive: true },
  );
  const checkout = path.join(root, "checkout");
  fs.mkdirSync(checkout);
  spawnSync("git", ["init", "-q", checkout]);
  const runnerTemp = path.join(root, "runner-temp");
  fs.mkdirSync(runnerTemp);
  const home = path.join(root, "home");
  const sessionHome = path.join(root, "session-home");
  const factoryDir = path.join(sessionHome, "factory-config");
  const tmp = path.join(root, "tmp");
  fs.mkdirSync(tmp);
  const log = path.join(root, "calls.log");
  const validatorEnvFile = path.join(root, "validator.env");
  const prompts = path.join(runnerTemp, "droid-prompts");
  const stateDir = path.join(runnerTemp, "github-review");
  // The caller's copy of the webhook payload.
  const eventFile = path.join(root, "event.json");
  fs.writeFileSync(eventFile, JSON.stringify(EVENTS.pull_request));

  const run = (
    part: "before" | "validate" | "after",
    env: Record<string, string> = {},
  ) => {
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
      "bash",
      [path.join(action, "github/run-review.sh"), part],
      {
        encoding: "utf8",
        cwd: checkout,
        env: {
          PATH: `${bin}:/usr/bin:/bin`,
          HOME: home,
          TMPDIR: tmp,
          RUNNER_TEMP: runnerTemp,
          STUB_LOG: log,
          GITHUB_EVENT_NAME: "pull_request",
          GITHUB_EVENT_PATH: eventFile,
          GITHUB_REPOSITORY: "acme/app",
          GITHUB_TOKEN: part === "validate" ? READ_TOKEN : WRITE_TOKEN,
          GITHUB_RUN_ID: "run-1",
          GITHUB_ACTOR: "octocat",
          SESSION_FACTORY_DIR: factoryDir,
          SESSION_FACTORY_ENV: "session-env",
          FACTORY_API_KEY: "fk-123",
          // What a caller passes after when validate exited 0.
          VALIDATE_RESULT: "succeeded",
          ...env,
        },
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
  const stateFile = path.join(stateDir, "state");
  return {
    run,
    bin,
    action,
    checkout,
    runnerTemp,
    home,
    sessionHome,
    factoryDir,
    tmp,
    prompts,
    stateDir,
    stateFile,
    eventFile,
    beforeDir: path.join(stateDir, "before"),
    beforeErrorFile: path.join(stateDir, "before-error"),
    errorFile: path.join(prompts, "github-review-error"),
    /** Where the session writes a command's result, as before saved it. */
    commandOutput: () =>
      fs
        .readFileSync(stateFile, "utf8")
        .match(/^COMMAND_OUTPUT_PATH=(.+)$/m)![1]!,
  };
}

function filesUnder(dir: string): string[] {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
}

describe("github/run-review.sh before", () => {
  it("prepares the review without leaving the token in the log or on disk", () => {
    const m = machine();
    const run = m.run("before");
    expect(run.status).toBe(0);
    expect(run.entrypoints).toEqual([
      "bun install --frozen-lockfile",
      "src/entrypoints/prepare.ts",
      "src/entrypoints/github-review-lifecycle.ts",
    ]);
    // Entrypoints run from the PR checkout, as in action.yml, on the caller's
    // event, with its sender as actor, no review configuration carried in,
    // and no review setting forced.
    expect(run.calls).toContain(
      `prepare actor=octocat event=pull_request:${JSON.stringify(EVENTS.pull_request)} automation=true auto=[unset] security=[unset] config=[] override=${WRITE_TOKEN} cwd=${m.checkout} prior=${path.join(m.prompts, "review_prior_findings.json")} prior_diff=${path.join(m.stateDir, "review_prior_diff.json")}`,
    );
    // The token reaches prepare through its environment, not env(1)'s arguments.
    expect(run.calls).toContain("env REVIEW_CONFIG_JSON= TMPDIR=");
    for (const call of run.calls
      .split("\n")
      .filter((l) => l.startsWith("env ")))
      expect(call).not.toContain(WRITE_TOKEN);
    expect(run.calls).toContain(
      `lifecycle phase=reviewing check=11 head=${HEAD}`,
    );

    // The session can read these; the outputs holding the token are deleted.
    expect(run.stdout + run.stderr).not.toContain(WRITE_TOKEN);
    expect(fs.readdirSync(m.tmp)).toEqual([]);
    const readable = [
      ...filesUnder(m.runnerTemp),
      ...filesUnder(m.factoryDir),
      ...filesUnder(path.join(m.checkout, ".git")),
    ];
    expect(readable).toContain(m.stateFile);
    for (const file of readable)
      expect(fs.readFileSync(file, "utf8")).not.toContain(WRITE_TOKEN);
    const state = fs.readFileSync(m.stateFile, "utf8");
    expect(state).toContain("REVIEW_CHECK_ID=11\n");
    expect(state).toContain(`REVIEW_BASE_SHA=${BASE}\n`);
    expect(state).toContain('REVIEW_CONFIG_JSON={"review_depth":"shallow"}\n');
    expect(state).toContain("REVIEW_DEPTH=shallow\n");
    expect(
      fs.existsSync(path.join(m.factoryDir, "droids/security-reviewer.md")),
    ).toBe(true);
  });

  it("passes the caller's review settings to prepare instead of forcing them", () => {
    const m = machine();
    const run = m.run("before", {
      AUTOMATIC_REVIEW: "false",
      AUTOMATIC_SECURITY_REVIEW: "true",
    });
    expect(run.status).toBe(0);
    expect(run.calls).toContain("auto=[false] security=[true]");
  });

  it.each(Object.entries(EVENTS))(
    "keeps the %s event for validate and after, which read neither caller variable",
    (name, payload) => {
      const m = machine();
      const event = `event=${name}:${JSON.stringify(payload)}`;
      fs.writeFileSync(m.eventFile, JSON.stringify(payload));
      const before = m.run("before", { GITHUB_EVENT_NAME: name });
      expect(before.status).toBe(0);
      expect(before.calls).toContain(`prepare actor=octocat ${event} `);
      fs.writeFileSync(m.eventFile, '{"planted":true}');
      const later = { GITHUB_EVENT_NAME: "push" };
      const validate = m.run("validate", later);
      expect(validate.status).toBe(0);
      expect(validate.entrypoints).toEqual([]);
      const after = m.run("after", later);
      expect(after.status).toBe(0);
      expect(after.calls).toContain(` ${event}\n`);
      // The PR number is prepare's, as no caller passes one.
      expect(after.calls).toContain(
        `lifecycle phase=posting check=11 head=${HEAD} success=unset error= pr=7\n`,
      );
    },
  );

  it.each([
    ["prepare skipped the review and closed its check", "skipped-review"],
    ["prepare finished the event itself", "finished"],
    ["the event triggers nothing", "untriggered"],
  ])("tells the caller to skip the session when %s", (_case, STUB_RUN) => {
    const m = machine();
    const run = m.run("before", { STUB_RUN });
    expect(run.status).toBe(78);
    expect(run.calls).not.toContain("lifecycle");
    expect(fs.existsSync(m.stateFile)).toBe(false);
    expect(fs.existsSync(m.beforeErrorFile)).toBe(false);
  });

  it("fails on a run it has no steps for", () => {
    const m = machine();
    const run = m.run("before", { STUB_RUN: "steward" });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(
      "github/run-review.sh does not run ci-steward runs.",
    );
    expect(fs.existsSync(m.stateFile)).toBe(false);
    expect(fs.readFileSync(m.beforeErrorFile, "utf8")).toBe(
      "github/run-review.sh does not run ci-steward runs.\n",
    );
  });

  it.each([
    [{ STUB_PREPARE_ERROR: "gh pr checkout failed" }, "gh pr checkout failed"],
    [
      { STUB_PREPARE_CRASH: "1" },
      "Preparing the run failed with exit status 3.",
    ],
  ])("closes the check it opened when preparing fails (%p)", (env, error) => {
    const m = machine();
    const run = m.run("before", env);
    expect(run.status).toBe(1);
    expect(run.calls).toContain(
      `lifecycle-env automation=true\nlifecycle-note []\nlifecycle phase=finalize check=11 head=${HEAD} success=false error=${error} pr=7`,
    );
    expect(fs.existsSync(m.stateFile)).toBe(false);
  });

  it("names a failed droid copy on the check", () => {
    const m = machine();
    fs.rmSync(path.join(m.action, ".factory/droids"), { recursive: true });
    const run = m.run("before");
    expect(run.status).toBe(1);
    expect(run.calls).toContain(
      `lifecycle phase=finalize check=11 head=${HEAD} success=false error=Could not copy the review droids into ${m.factoryDir}/droids.`,
    );
  });

  it("names a failed diff copy on the check", () => {
    const m = machine();
    const run = m.run("before", { STUB_NO_DIFF: "1" });
    expect(run.status).toBe(1);
    expect(run.calls).toContain(
      `lifecycle phase=finalize check=11 head=${HEAD} success=false error=Could not keep a copy of the PR diff for posting.`,
    );
  });

  it("leaves GitHub alone when prepare fails before opening a check", () => {
    const m = machine();
    const run = m.run("before", {
      STUB_PREPARE_ERROR: "Actor does not have write permissions",
      STUB_REVIEW_HEAD: "",
    });
    expect(run.status).toBe(1);
    expect(run.calls).not.toContain("lifecycle");
    // For the caller to report instead.
    expect(fs.readFileSync(m.beforeErrorFile, "utf8")).toBe(
      "Actor does not have write permissions\n",
    );
  });

  it.each([
    "GITHUB_RUN_ID",
    "RUNNER_TEMP",
    "GITHUB_ACTOR",
    "GITHUB_EVENT_NAME",
    "GITHUB_EVENT_PATH",
    "SESSION_FACTORY_DIR",
    "SESSION_FACTORY_ENV",
  ])("fails before doing anything without %s", (name) => {
    const m = machine();
    const run = m.run("before", { [name]: "" });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(name);
    expect(run.entrypoints).toEqual([]);
  });
});

describe("github/run-review.sh validate", () => {
  const securityOnly = { STUB_SECURITY_ONLY: "true" };

  it("preserves session-written review_validated.json without running a validator for standard single-pass reviews", () => {
    const m = machine();
    expect(m.run("before").status).toBe(0);
    const validated = path.join(m.prompts, "review_validated.json");
    fs.writeFileSync(validated, "session-approved");
    fs.writeFileSync(m.errorFile, "stale error\n");
    const run = m.run("validate", { FACTORY_API_KEY: "" });
    expect(run.status).toBe(0);
    expect(run.entrypoints).toEqual([]);
    expect(run.stdout).toContain("Standard code review is single-pass");
    expect(fs.readFileSync(validated, "utf8")).toBe("session-approved");
    expect(fs.existsSync(m.errorFile)).toBe(false);
  });

  it("leaves after only its own outcome for security-only two-pass reviews", () => {
    const m = machine();
    expect(m.run("before", securityOnly).status).toBe(0);
    // Results the session wrote itself, and an earlier attempt's error.
    const validated = path.join(m.prompts, "review_validated.json");
    fs.writeFileSync(validated, "planted");
    fs.writeFileSync(m.errorFile, "stale error\n");
    const run = m.run("validate", { FACTORY_API_KEY: "" });
    expect(run.status).toBe(1);
    expect(run.entrypoints).toEqual([]);
    expect(fs.existsSync(validated)).toBe(false);
    expect(fs.readFileSync(m.errorFile, "utf8")).toBe(
      "FACTORY_API_KEY is required for the validator pass.\n",
    );
  });

  it.each(["SESSION_FACTORY_DIR", "SESSION_FACTORY_ENV"])(
    "runs nothing without %s and leaves after the reason",
    (name) => {
      const m = machine();
      expect(m.run("before", securityOnly).status).toBe(0);
      const run = m.run("validate", { [name]: "" });
      expect(run.status).toBe(1);
      expect(run.entrypoints).toEqual([]);
      expect(fs.readFileSync(m.errorFile, "utf8")).toBe(
        `${name} is required for the validator pass.\n`,
      );
    },
  );

  it("skips the validator after a failed security-only review session", () => {
    const m = machine();
    expect(m.run("before", securityOnly).status).toBe(0);
    fs.writeFileSync(m.errorFile, "stale error\n");
    const run = m.run("validate", {
      SESSION_ERROR_MESSAGE:
        "The review did not finish within the 60-minute limit.",
    });
    expect(run.status).toBe(0);
    expect(run.entrypoints).toEqual([]);
    expect(run.stdout).toContain(
      "The review session failed; skipping the validator pass.",
    );
    expect(fs.existsSync(m.errorFile)).toBe(false);
  });

  it("clears an earlier attempt's error when security-only validator succeeds", () => {
    const m = machine();
    expect(m.run("before", securityOnly).status).toBe(0);
    expect(
      m.run("validate", { STUB_VALIDATOR_ERROR: "turn cap reached" }).status,
    ).toBe(1);
    expect(m.run("validate").status).toBe(0);
    expect(fs.existsSync(m.errorFile)).toBe(false);
  });

  it("runs the security-only validator with no GitHub credential and leaves the check alone", () => {
    const m = machine();
    const before = m.run("before", securityOnly);
    expect(before.status).toBe(0);
    expect(before.calls).toContain(
      `lifecycle phase=candidates check=11 head=${HEAD}`,
    );
    const run = m.run("validate", {
      GH_TOKEN: "ghu_machine_token",
      OVERRIDE_GITHUB_TOKEN: WRITE_TOKEN,
      CALLER_SETTING: "kept out",
    });
    expect(run.status).toBe(0);
    expect(run.entrypoints).toEqual([
      "src/entrypoints/prepare-validator.ts",
      "base-action/src/index.ts",
    ]);
    // The validator prompt gets prepare's model and depth, and no effort for
    // the "default" label, as action.yml passes them.
    expect(run.calls).toContain(
      `validator-prompt effort=[] depth=shallow model=openai-latest-fast comment=22 token=${READ_TOKEN} prior=${path.join(m.prompts, "review_prior_findings.json")}`,
    );
    const { PWD, SHLVL, _, ...validatorEnv } = run.validatorEnv!;
    expect(validatorEnv).toEqual({
      PATH: expect.any(String),
      HOME: m.home,
      RUNNER_TEMP: m.runnerTemp,
      FACTORY_API_KEY: "fk-123",
      DROID_EXEC_RUN_TYPE: "droid-review",
      FACTORY_ENV: "session-env",
      SESSION_FACTORY_DIR: m.factoryDir,
      FACTORY_DROID_AUTO_UPDATE_ENABLED: "false",
      INPUT_MAX_TURNS: "40",
      INPUT_PROMPT_FILE: path.join(m.prompts, "droid-prompt.txt"),
      INPUT_DROID_ARGS: '--enabled-tools "Read"',
      INPUT_MCP_TOOLS: '{"mcpServers":{}}',
      TMPDIR: expect.stringContaining(m.tmp),
      GITHUB_OUTPUT: expect.any(String),
      // The validator reads REVIEW.md from the PR's base, never its head.
      FACTORY_REVIEW_BASE_REF: BASE,
    });
    expect(run.calls).not.toContain("lifecycle");
    expect(fs.existsSync(m.errorFile)).toBe(false);
  });

  it("runs the security-only validator with a base that never resolves when the PR has none", () => {
    const m = machine();
    expect(
      m.run("before", { ...securityOnly, STUB_REVIEW_BASE: "" }).status,
    ).toBe(0);
    const run = m.run("validate");
    expect(run.status).toBe(0);
    expect(run.validatorEnv?.FACTORY_REVIEW_BASE_REF).toBe(
      UNRESOLVABLE_REVIEW_BASE_REF,
    );
  });

  it.each([
    [
      { STUB_CANDIDATES: "invalid" },
      "The review session did not write valid candidates to",
    ],
    [{ STUB_VALIDATOR_ERROR: "turn cap reached" }, "turn cap reached"],
  ])("leaves its failure for after to report (%p)", (env, error) => {
    const m = machine();
    expect(m.run("before", securityOnly).status).toBe(0);
    const run = m.run("validate", env);
    expect(run.status).toBe(1);
    expect(fs.readFileSync(m.errorFile, "utf8")).toContain(error);
    expect(run.calls).not.toContain("lifecycle");
  });
});

describe("github/run-review.sh after", () => {
  const securityOnly = { STUB_SECURITY_ONLY: "true" };

  it("posts the single-pass session's review_validated.json through validate and after", () => {
    const m = machine();
    expect(m.run("before").status).toBe(0);
    fs.writeFileSync(
      path.join(m.prompts, "review_validated.json"),
      "session-approved",
    );
    expect(m.run("validate").status).toBe(0);
    const run = m.run("after");
    expect(run.status).toBe(0);
    expect(run.entrypoints).toEqual([
      "src/entrypoints/github-review-lifecycle.ts",
      "src/entrypoints/github-post-review.ts",
    ]);
    expect(run.calls).toContain(
      `lifecycle phase=posting check=11 head=${HEAD}`,
    );
    expect(run.calls).not.toContain("phase=validated");
    expect(run.calls).toContain(
      `post token=${WRITE_TOKEN} effort=[default] check=11 automation=true`,
    );
    expect(run.calls).toContain("validated=session-approved");
    // The prior diff prepare kept, in before's own directory.
    expect(run.calls).toContain(
      `prior_diff=${path.join(m.stateDir, "review_prior_diff.json")}`,
    );
    expect(run.calls).not.toContain("phase=finalize");
  });

  it("posts the security-only two-pass review with the token and closes the check", () => {
    const m = machine();
    expect(m.run("before", securityOnly).status).toBe(0);
    expect(m.run("validate").status).toBe(0);
    const run = m.run("after");
    expect(run.status).toBe(0);
    expect(run.entrypoints).toEqual([
      "src/entrypoints/github-review-lifecycle.ts",
      "src/entrypoints/github-review-lifecycle.ts",
      "src/entrypoints/github-post-review.ts",
    ]);
    expect(run.calls).toContain(
      `lifecycle phase=validated check=11 head=${HEAD}`,
    );
    expect(run.calls).toContain(`lifecycle phase=posted check=11 head=${HEAD}`);
    expect(run.calls).toContain(
      `post token=${WRITE_TOKEN} effort=[default] check=11 automation=true`,
    );
    expect(run.calls).toContain("validated=approved");
    expect(run.calls).not.toContain("phase=finalize");
  });

  it("stops reading a session file that never ends", () => {
    const m = machine();
    expect(m.run("before").status).toBe(0);
    fs.symlinkSync("/dev/zero", path.join(m.prompts, "review_validated.json"));
    const run = m.run("after");
    expect(run.calls).toContain("validated= from=");
  });

  it("keeps git away from config the session could have planted", () => {
    const m = machine();
    expect(m.run("before").status).toBe(0);
    // In the clone, and in a repository above after's private directory.
    spawnSync("git", ["-C", m.checkout, "config", "droid.planted", "yes"]);
    spawnSync("git", ["init", "-q", m.tmp]);
    spawnSync("git", ["-C", m.tmp, "config", "droid.planted", "yes"]);
    const run = m.run("after");
    expect(run.status).toBe(0);
    expect(run.calls).toContain("git_config=unreadable");
  });

  it.each([
    ["failed", "The validator pass failed."],
    ["timed-out", "The validator pass failed."],
    ["", "VALIDATE_RESULT is required to post the review."],
  ])(
    "closes the check without posting when validate's result is [%s]",
    (result, error) => {
      const m = machine();
      expect(m.run("before").status).toBe(0);
      expect(m.run("validate").status).toBe(0);
      const run = m.run("after", { VALIDATE_RESULT: result });
      expect(run.status).toBe(1);
      expect(run.calls).toContain(
        `lifecycle phase=finalize check=11 head=${HEAD} success=false error=${error}`,
      );
      expect(run.calls).not.toContain("github-post-review.ts");
    },
  );

  it.each(["succeeded", "failed"])(
    "closes the check with the session's error before validate's result [%s]",
    (result) => {
      const m = machine();
      expect(m.run("before").status).toBe(0);
      const error =
        "The review session exceeded the maximum of 100 turns and was stopped.";
      const run = m.run("after", {
        SESSION_ERROR_MESSAGE: error,
        VALIDATE_RESULT: result,
        VALIDATE_ERROR_MESSAGE: "The validate script did not finish.",
      });
      expect(run.status).toBe(1);
      expect(run.stderr).toContain(error);
      expect(run.calls).toContain(
        `lifecycle-droid-error [${error}]\nlifecycle phase=finalize check=11 head=${HEAD} success=false error= pr=7`,
      );
      expect(run.calls).not.toContain("github-post-review.ts");
    },
  );

  it.each([
    [
      false,
      "The validate script did not finish within the run's 60-minute limit.",
    ],
    [true, "turn cap reached"],
  ])(
    "reports VALIDATE_ERROR_MESSAGE only without validate's own error (error file: %p)",
    (errorFile, error) => {
      const m = machine();
      expect(m.run("before", securityOnly).status).toBe(0);
      if (errorFile)
        expect(
          m.run("validate", { STUB_VALIDATOR_ERROR: "turn cap reached" })
            .status,
        ).toBe(1);
      const run = m.run("after", {
        VALIDATE_RESULT: "failed",
        VALIDATE_ERROR_MESSAGE:
          "The validate script did not finish within the run's 60-minute limit.",
      });
      expect(run.status).toBe(1);
      expect(run.calls).toContain(
        `lifecycle phase=finalize check=11 head=${HEAD} success=false error=${error} pr=7`,
      );
    },
  );

  it("closes the check when posting fails", () => {
    const m = machine();
    expect(m.run("before").status).toBe(0);
    const run = m.run("after", { STUB_POST_ERROR: "422 Unprocessable" });
    expect(run.status).toBe(1);
    // FACTORY_AUTOMATION makes the failed check a failure, not neutral.
    expect(run.calls).toContain(
      `lifecycle-env automation=true\nlifecycle-note []\nlifecycle phase=finalize check=11 head=${HEAD} success=false error=422 Unprocessable`,
    );
  });

  it("forwards structured error_code from prepare, session, validate, and post failures", () => {
    const m1 = machine();
    const prepFail = m1.run("before", {
      STUB_PREPARE_ERROR: "Actor lacks write access",
      STUB_PREPARE_ERROR_CODE: "permission_denied",
    });
    expect(prepFail.status).toBe(1);
    expect(prepFail.calls).toContain(
      "lifecycle-error-code [permission_denied]",
    );

    const m2 = machine();
    expect(m2.run("before", securityOnly).status).toBe(0);
    expect(
      m2.run("validate", {
        STUB_VALIDATOR_ERROR: "Billing quota reached",
        STUB_VALIDATOR_ERROR_CODE: "usage_limit",
      }).status,
    ).toBe(1);
    const valAfter = m2.run("after", { VALIDATE_RESULT: "failed" });
    expect(valAfter.status).toBe(1);
    expect(valAfter.calls).toContain("lifecycle-error-code [usage_limit]");

    const m3 = machine();
    expect(m3.run("before").status).toBe(0);
    const sessAfter = m3.run("after", {
      SESSION_ERROR_MESSAGE: "Turn limit reached",
      SESSION_ERROR_CODE: "max_turns_exceeded",
    });
    expect(sessAfter.status).toBe(1);
    expect(sessAfter.calls).toContain(
      "lifecycle-error-code [max_turns_exceeded]",
    );

    const m4 = machine();
    expect(m4.run("before").status).toBe(0);
    const postAfter = m4.run("after", {
      STUB_POST_ERROR: "Output exceeded budget",
      STUB_POST_ERROR_CODE: "output_too_large",
    });
    expect(postAfter.status).toBe(1);
    expect(postAfter.calls).toContain(
      "lifecycle-error-code [output_too_large]",
    );

    const m5 = machine();
    expect(m5.run("before").status).toBe(0);
    const valFallback = m5.run("after", {
      VALIDATE_RESULT: "failed",
      VALIDATE_ERROR_MESSAGE: "Validator timed out",
      VALIDATE_ERROR_CODE: "timeout",
    });
    expect(valFallback.status).toBe(1);
    expect(valFallback.calls).toContain("lifecycle-error-code [timeout]");

    // Do not apply caller fallback VALIDATE_ERROR_CODE when validate wrote its own error without a code.
    const m5b = machine();
    expect(m5b.run("before", securityOnly).status).toBe(0);
    expect(
      m5b.run("validate", { STUB_VALIDATOR_ERROR: "uncoded validator error" })
        .status,
    ).toBe(1);
    const valNoLeak = m5b.run("after", {
      VALIDATE_RESULT: "failed",
      VALIDATE_ERROR_MESSAGE: "Validator timed out",
      VALIDATE_ERROR_CODE: "timeout",
    });
    expect(valNoLeak.status).toBe(1);
    expect(valNoLeak.calls).not.toContain("lifecycle-error-code [timeout]");

    const m6 = machine();
    expect(m6.run("before").status).toBe(0);
    const codeOnlySession = m6.run("after", {
      SESSION_ERROR_CODE: "usage_limit",
    });
    expect(codeOnlySession.status).toBe(1);
    expect(codeOnlySession.calls).toContain(
      "lifecycle-error-code [usage_limit]",
    );
  });

  // action.yml's order: prepare's note, the validator prompt's, the validator's.
  it.each([
    [{}, { STUB_VALIDATOR_NOTE: "validator note" }, "validator note"],
    [
      {},
      {
        STUB_VALIDATOR_PROMPT_NOTE: "prompt note",
        STUB_VALIDATOR_NOTE: "validator note",
      },
      "prompt note",
    ],
    [
      { STUB_FALLBACK_NOTE: "prepare note" },
      { STUB_VALIDATOR_PROMPT_NOTE: "prompt note" },
      "prepare note",
    ],
  ])(
    "posts with validate's fallback note after prepare's (%p, %p)",
    (beforeEnv, validateEnv, note) => {
      const m = machine();
      expect(m.run("before", { ...securityOnly, ...beforeEnv }).status).toBe(0);
      expect(m.run("validate", validateEnv).status).toBe(0);
      expect(m.run("after").calls).toContain(`automation=true note=[${note}] `);
    },
  );

  it("finalizes with the note of a validator that failed", () => {
    const m = machine();
    expect(m.run("before", securityOnly).status).toBe(0);
    const validate = m.run("validate", {
      STUB_VALIDATOR_NOTE: "validator note",
      STUB_VALIDATOR_ERROR: "turn cap reached",
    });
    expect(validate.status).toBe(1);
    const run = m.run("after", { VALIDATE_RESULT: "failed" });
    expect(run.calls).toContain(
      "lifecycle-note [validator note]\nlifecycle phase=finalize",
    );
  });

  it("finalizes a failed post with the fallback note prepare output", () => {
    const m = machine();
    const note = "The code review model `x` is not allowed.";
    expect(m.run("before", { STUB_FALLBACK_NOTE: note }).status).toBe(0);
    const run = m.run("after", { STUB_POST_ERROR: "422 Unprocessable" });
    expect(run.calls).toContain(
      `lifecycle-note [${note}]\nlifecycle phase=finalize`,
    );
  });

  it("closes the check that a stopped before left open", () => {
    const m = machine();
    expect(m.run("before", { STUB_KILL_BEFORE: "1" }).signal).toBe("SIGKILL");
    expect(fs.existsSync(m.beforeDir)).toBe(true);
    const validate = m.run("validate");
    expect(validate.status).toBe(0);
    expect(validate.entrypoints).toEqual([]);
    const run = m.run("after");
    expect(run.status).toBe(1);
    expect(run.entrypoints).toEqual([
      "src/entrypoints/github-review-lifecycle.ts",
    ]);
    expect(run.calls).toContain(
      `lifecycle phase=finalize check=11 head=${HEAD} success=false error=Droid was stopped while preparing the review of ${HEAD}; nothing was posted. pr=7`,
    );
    // It held prepare's outputs, the token among them.
    expect(fs.existsSync(m.beforeDir)).toBe(false);
  });

  it("only cleans up after a before stopped before it opened a check", () => {
    const m = machine();
    expect(
      m.run("before", { STUB_KILL_BEFORE: "1", STUB_REVIEW_HEAD: "" }).signal,
    ).toBe("SIGKILL");
    const run = m.run("after");
    expect(run.status).toBe(0);
    expect(run.entrypoints).toEqual([]);
    expect(fs.existsSync(m.beforeDir)).toBe(false);
  });

  it.each(["validate", "after"] as const)(
    "%s does nothing when before prepared no run",
    (part) => {
      const m = machine();
      const run = m.run(part);
      expect(run.status).toBe(0);
      expect(run.entrypoints).toEqual([]);
      expect(run.stdout).toContain("nothing to do");
    },
  );

  it("sets only the allowlisted values from the state file", () => {
    const m = machine();
    expect(m.run("before").status).toBe(0);
    fs.appendFileSync(m.stateFile, "BUN_OPTIONS=--preload=/tmp/evil.ts\n");
    const run = m.run("after");
    expect(run.status).toBe(0);
    expect(run.calls).toContain("bun_options=unset");
  });
});

describe("github/run-review.sh with @droid fix or a question", () => {
  it("skips the validator and publishes a copy of the session's result", () => {
    const m = machine();
    const before = m.run("before", {
      GITHUB_EVENT_NAME: "pull_request_review_comment",
      STUB_RUN: "question",
    });
    expect(before.status).toBe(0);
    expect(before.entrypoints).toEqual([
      "bun install --frozen-lockfile",
      "src/entrypoints/prepare.ts",
    ]);
    const output = m.commandOutput();
    expect(path.dirname(path.dirname(output))).toBe(m.runnerTemp);
    // Without the validator's key too.
    const validate = m.run("validate", { FACTORY_API_KEY: "" });
    expect(validate.status).toBe(0);
    expect(validate.entrypoints).toEqual([]);
    expect(validate.stdout).toContain("nothing to do");

    fs.writeFileSync(output, "It leaks the token.");
    // A command has no validator pass to wait for.
    const after = m.run("after", { VALIDATE_RESULT: "" });
    expect(after.status).toBe(0);
    expect(after.entrypoints).toEqual([
      "src/entrypoints/github-post-command.ts",
    ]);
    expect(after.calls).toMatch(
      new RegExp(
        `post-command token=${WRITE_TOKEN} mode=question fix_mode=commit pr=7 root=100 head=${HEAD} actor=octocat repo=acme/app success=true output=\\S+:It leaks the token\\.\\n`,
      ),
    );
    // Read through the copy, not the path the session controls.
    expect(after.calls).not.toContain(`output=${output}`);
  });

  it("installs a full scan's plugin and hands its commits to the publisher", () => {
    const m = machine();
    expect(m.run("before", { STUB_RUN: "security-full" }).calls).toContain(
      "droid FACTORY_ENV=session-env plugin install security-engineer@factory-plugins --scope user\n",
    );
    fs.writeFileSync(path.join(m.prompts, "security_report.bundle"), "commits");
    expect(m.run("after").calls).toContain("bundle commits\n");
  });

  it("tells the publisher when the session left no result", () => {
    const m = machine();
    expect(m.run("before", { STUB_RUN: "fix" }).status).toBe(0);
    const run = m.run("after");
    expect(run.status).toBe(0);
    expect(run.calls).toMatch(/ mode=fix .* success=false output=\S+:\n/);
  });

  it("tells the publisher a stopped session failed, even with a result", () => {
    const m = machine();
    expect(m.run("before", { STUB_RUN: "fix" }).status).toBe(0);
    fs.writeFileSync(m.commandOutput(), '{"summary":"s","files":[]}');
    const run = m.run("after", {
      SESSION_ERROR_MESSAGE:
        "The review did not finish within the 60-minute limit.",
    });
    expect(run.status).toBe(0);
    expect(run.calls).toMatch(
      / mode=fix .* success=false output=\S+:\{"summary"/,
    );
  });

  it("fails without touching a check when publishing fails", () => {
    const m = machine();
    expect(m.run("before", { STUB_RUN: "fix" }).status).toBe(0);
    fs.writeFileSync(m.commandOutput(), '{"summary":"s","files":[]}');
    const run = m.run("after", { STUB_POST_ERROR: "the PR head moved" });
    expect(run.status).toBe(1);
    expect(run.stdout).toContain("::error::the PR head moved");
    expect(run.calls).not.toContain("lifecycle");
  });
});

// runuser, and the stat and realpath flags the checks use, are Linux's.
describe.skipIf(process.platform !== "linux")(
  "github/run-review.sh with SESSION_USER",
  () => {
    const asRoot = { SESSION_USER: "reviewer" };

    it("hands the clone over and reads the session's files as the session user", () => {
      const m = machine();
      const before = m.run("before", asRoot);
      expect(before.status).toBe(0);
      expect(before.calls).toContain(
        `chown -R reviewer: -- ${m.prompts} ${m.checkout}\n`,
      );
      // The droids are copied as the session user, into SESSION_FACTORY_DIR.
      expect(before.calls).toContain("runuser reviewer token=unset sh -c");
      expect(
        fs.existsSync(path.join(m.factoryDir, "droids/security-reviewer.md")),
      ).toBe(true);
      expect(fs.existsSync(path.join(m.home, ".factory"))).toBe(false);

      fs.writeFileSync(
        path.join(m.prompts, "review_validated.json"),
        "approved",
      );
      expect(m.run("validate", { HOME: m.sessionHome }).status).toBe(0);
      const after = m.run("after", asRoot);
      expect(after.status).toBe(0);
      for (const name of ["review_candidates.json", "review_validated.json"])
        expect(after.calls).toContain(
          `runuser reviewer token=unset timeout 30 head -c ${SESSION_FILE_MAX_BYTES} -- ${path.join(m.prompts, name)}\n`,
        );
      // Posting reads those copies and before's own copy of the diff.
      expect(after.calls).toContain("validated=approved from=");
      expect(after.calls).not.toContain(`from=${m.prompts}`);
      expect(after.calls).toContain(
        `diff=${path.join(m.stateDir, "pr.diff")}:diff --git a/f b/f`,
      );
    });

    it("hands a command's directory over and reads its result as the session user", () => {
      const m = machine();
      const before = m.run("before", { ...asRoot, STUB_RUN: "fix" });
      expect(before.status).toBe(0);
      const output = m.commandOutput();
      expect(before.calls).toContain(
        `chown -R reviewer: -- ${m.prompts} ${m.checkout} ${path.dirname(output)}\n`,
      );
      fs.writeFileSync(output, '{"summary":"s","files":[]}');
      const after = m.run("after", asRoot);
      expect(after.status).toBe(0);
      expect(after.calls).toContain(
        `runuser reviewer token=unset timeout 30 head -c ${SESSION_FILE_MAX_BYTES} -- ${output}\n`,
      );
      expect(after.calls).toContain("success=true output=");
      expect(after.calls).toContain(':{"summary":"s","files":[]}\n');
    });

    it("reads validate's error as the session user", () => {
      const m = machine();
      expect(
        m.run("before", { ...asRoot, STUB_SECURITY_ONLY: "true" }).status,
      ).toBe(0);
      expect(
        m.run("validate", {
          HOME: m.sessionHome,
          STUB_VALIDATOR_ERROR: "turn cap reached",
        }).status,
      ).toBe(1);
      const run = m.run("after", { ...asRoot, VALIDATE_RESULT: "failed" });
      expect(run.status).toBe(1);
      expect(run.calls).toContain(
        `runuser reviewer token=unset timeout 30 head -c 2000 -- ${m.errorFile}\n`,
      );
      expect(run.calls).toContain(
        `lifecycle phase=finalize check=11 head=${HEAD} success=false error=turn cap reached`,
      );
    });

    it.each([
      ["before refuses a RUNNER_TEMP", {}],
      ["after refuses state", {}],
      ["after refuses what a stopped before left", { STUB_KILL_BEFORE: "1" }],
    ])("%s another user could change", (name, beforeEnv) => {
      const m = machine();
      const part = name.startsWith("before") ? "before" : "after";
      if (part === "after") m.run("before", { ...asRoot, ...beforeEnv });
      const dir = part === "before" ? m.runnerTemp : m.stateDir;
      fs.chmodSync(dir, 0o777);
      const run = m.run(part, asRoot);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain(`Only root may be able to change ${dir} `);
      expect(run.entrypoints).toEqual([]);
    });

    it("before refuses a RUNNER_TEMP reached through a symbolic link", () => {
      const m = machine();
      const link = `${m.runnerTemp}-link`;
      fs.symlinkSync(m.runnerTemp, link);
      const run = m.run("before", { ...asRoot, RUNNER_TEMP: link });
      expect(run.status).toBe(1);
      expect(run.stderr).toContain(`Give ${link} as ${m.runnerTemp},`);
      expect(run.entrypoints).toEqual([]);
    });

    it("before names the failed hand-over on the check", () => {
      const m = machine();
      const run = m.run("before", { ...asRoot, STUB_CHOWN_FAIL: "1" });
      expect(run.status).toBe(1);
      expect(run.calls).toContain(
        `lifecycle phase=finalize check=11 head=${HEAD} success=false error=Could not hand the clone and prompts over to reviewer.`,
      );
      expect(fs.existsSync(m.stateFile)).toBe(false);
    });

    it("before installs no bun whose SHA-256 differs from the pinned one", () => {
      const m = machine();
      fs.renameSync(path.join(m.bin, "bun"), path.join(m.bin, "bun-stub"));
      const run = m.run("before", asRoot);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("did NOT match");
      expect(run.entrypoints).toEqual([]);
      expect(fs.existsSync(path.join(m.home, ".bun/bin/bun"))).toBe(false);
    });
  },
);
