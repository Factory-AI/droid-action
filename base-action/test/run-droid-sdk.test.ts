import { afterEach, expect, mock, spyOn, test } from "bun:test";
import * as core from "@actions/core";
import * as sdk from "@factory/droid-sdk/node";
import { mkdtemp, readFile, rm, symlink, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { runDroid } from "../src/run-droid";

const tag = {
  name: "code-review",
  metadata: { pass: "full", platform: "github", reviewType: "code" },
};
const args = `--enabled-tools "Read,Grep" --tag '${JSON.stringify(tag)}'`;

test("the SDK runs only when it is the chosen launcher, and never falls back to exec", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "root-review-"));
  try {
    const wrapper = join(cwd, "droid");
    const prompt = join(cwd, "prompt");
    await writeFile(prompt, "review");
    await writeFile(
      wrapper,
      `#!/bin/sh\nprintf '%s\\n' "$1" >> "$0.calls"\ntest "$1" = exec\n`,
      { mode: 0o755 },
    );
    const launch = (overrides: NodeJS.ProcessEnv = {}) =>
      Bun.spawnSync(
        [process.execPath, join(import.meta.dir, "../src/index.ts")],
        {
          cwd,
          stderr: "pipe",
          env: {
            PATH: "/usr/bin:/bin",
            HOME: cwd,
            TMPDIR: cwd,
            INPUT_PATH_TO_DROID_EXECUTABLE: wrapper,
            INPUT_PROMPT_FILE: prompt,
            INPUT_SINGLE_PASS_OUTPUT: join(cwd, "review.json"),
            INPUT_DROID_ARGS: args,
            FACTORY_API_KEY: "synthetic-only",
            ...overrides,
          },
        },
      );
    const sdk = { INPUT_LAUNCHER: "sdk" };
    expect(launch().exitCode).toBe(0);
    for (const mode of ["fix", "question"])
      expect(launch({ ...sdk, DROID_COMMAND_MODE: mode }).exitCode).toBe(0);
    // The shell wrapper is not a droid the SDK can start.
    const result = launch(sdk);
    expect(result.exitCode).toBe(1);
    const log = result.stdout.toString() + result.stderr.toString();
    // The wording is the SDK's own and varies by version.
    expect(log).toMatch(/native droid executable|exited before it was ready/);
    // No prompt was sent, so the launch is retried, and never through exec.
    expect(log).toMatch(/Attempt 3 of 3/);
    expect(log).not.toMatch(/synthetic-only/);
    expect(
      (await readFile(wrapper + ".calls", "utf8")).match(/^exec$/gm),
    ).toHaveLength(3);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 40000);

const dirs: string[] = [];
afterEach(async () => {
  mock.restore();
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

async function fixture(extraArgs = "", reviewArgs = args) {
  const dir = await mkdtemp(join(tmpdir(), "review-attempt-"));
  dirs.push(dir);
  const prompt = join(dir, "prompt");
  const output = join(dir, "result");
  const executable = join(dir, "selected droid");
  await symlink(process.execPath, executable);
  await writeFile(prompt, "  review\n");
  await writeFile(output, "stale");
  const outputs: Record<string, string> = {};
  spyOn(core, "setOutput").mockImplementation((name, value) => {
    outputs[name] = String(value);
  });
  spyOn(process, "exit").mockImplementation((code) => {
    throw new Error(`exit ${code}`);
  });
  // Retry backoff would otherwise wait 5 and 10 seconds.
  const timers: { setTimeout(fn: () => void): unknown } = globalThis;
  const schedule = setTimeout;
  spyOn(timers, "setTimeout").mockImplementation((fn) => schedule(fn, 0));
  const lifecycle: string[] = [];
  let notify: (event: unknown) => void;
  const assistant = (id: string) =>
    notify({
      type: "create_message",
      message: { role: "assistant", id, content: [{ type: "tool_use" }] },
    });
  const result = {
    type: "result",
    success: true,
    completionReason: "completed",
    error: { message: "" },
  };
  const session = {
    id: "test-session",
    onNotification(callback: typeof notify) {
      notify = callback;
      return () => lifecycle.push("unsubscribe");
    },
    stream: mock(async function* (_prompt: string): AsyncGenerator<unknown> {
      assistant("a");
      assistant("a");
      yield result;
    }),
    waitForBackgroundWork: mock(async () => {
      lifecycle.push("wait");
    }),
    interrupt: async () => {
      lifecycle.push("interrupt");
    },
    close: mock(async () => {
      lifecycle.push("close");
    }),
  };
  const create = mock(
    async (_options: Parameters<sdk.StartedDroid["sessions"]["create"]>[0]) =>
      session,
  );
  const exited = mock(async () => {
    lifecycle.push("exit");
  });
  const daemon = {
    sessions: { create },
    disconnect: () => lifecycle.push("disconnect"),
    get exited() {
      return exited();
    },
  };
  const start = spyOn(sdk, "startDaemon").mockResolvedValue(
    daemon as unknown as sdk.StartedDroid,
  );
  const run = () =>
    runDroid(prompt, {
      launch: { kind: "sdk" },
      pathToDroidExecutable: executable,
      singlePassOutput: output,
      droidArgs: `${reviewArgs} ${extraArgs}`,
      maxTurns: "1",
    });
  return {
    dir,
    run,
    start,
    create,
    exited,
    session,
    assistant,
    result,
    lifecycle,
    outputs,
    output,
    executable,
  };
}

function refusal(reason: string) {
  return new sdk.JsonRpcRequestError(
    "refused",
    { code: -32602, message: "refused", data: { reason } },
    "1",
  );
}

test("maps the review's exec flags to session options", async () => {
  const f = await fixture(
    '--model a -mb -r high --reasoning-effort=max --append-system-prompt "two words" --append-system-prompt-file append.txt --tag extra --enabled-tools Task',
  );
  await writeFile(join(f.dir, "append.txt"), "  from file\n");
  const cwd = process.cwd();
  process.chdir(f.dir);
  try {
    await f.run();
  } finally {
    process.chdir(cwd);
  }
  const [launch] = f.start.mock.calls[0]!;
  expect(launch?.execPath).toBe(f.executable);
  expect(launch?.download).toBe(false);
  const [options] = f.create.mock.calls[0]!;
  expect(options).toMatchObject({
    title: "Code Review",
    interactionMode: "auto",
    autonomyLevel: "low",
    skipPermissionsUnsafe: true,
    restrictToolIds: ["Read", "Grep", "Task"],
    blockOnStartupLoad: true,
    tags: [{ name: "exec" }, tag, { name: "extra" }],
    modelId: "b",
    reasoningEffort: "max",
    systemPrompt: {
      type: "preset",
      preset: "droid",
      append: "from file\n\ntwo words",
    },
  });
  // Refusing a prompt ends the turn as exec does; auto-reject lets it continue.
  expect(options).not.toHaveProperty("autoRejectPermissionRequests");
  expect(await options.permissionHandler?.({} as never)).toBe("cancel");
  expect(f.session.stream.mock.calls[0]?.[0]).toBe("  review\n");
  expect(await Bun.file(f.output).exists()).toBe(false);
  expect(f.lifecycle).toEqual([
    "wait",
    "unsubscribe",
    "close",
    "disconnect",
    "exit",
  ]);
  expect(f.outputs).toEqual({
    conclusion: "success",
    session_id: "test-session",
  });
});

test("starts droid with the prepared PATH and without withheld variables", async () => {
  const f = await fixture();
  const values = {
    PATH: `/synthetic-runner/bin:${process.env.PATH}`,
    FACTORY_SHELL_ENV_FROM_PARENT: "0",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "synthetic-only",
    INPUT_MCP_TOOLS: "synthetic-only",
  };
  const before = Object.keys(values).map((k) => [k, process.env[k]] as const);
  try {
    Object.assign(process.env, values);
    await f.run();
    const env = { ...process.env, ...f.start.mock.calls[0]![0]?.env };
    expect(env.PATH).toBe(values.PATH);
    expect(env.ACTIONS_ID_TOKEN_REQUEST_TOKEN).toBeUndefined();
    expect(env.INPUT_MCP_TOOLS).toBeUndefined();
    expect(env.FACTORY_SHELL_ENV_FROM_PARENT).toBe("1");
  } finally {
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("a rejected tier alias retries with the equivalent model after droid exits", async () => {
  const f = await fixture(
    "--model openai-latest-balanced --reasoning-effort medium",
  );
  f.create.mockImplementationOnce(async () => {
    await writeFile(f.output, "partial");
    throw refusal("model_unavailable");
  });
  await f.run();
  expect(f.start).toHaveBeenCalledTimes(2);
  expect(f.create.mock.calls[1]![0]).toMatchObject({
    modelId: "gpt-5.6-sol",
    reasoningEffort: "medium",
  });
  expect(f.lifecycle.slice(0, 3)).toEqual(["disconnect", "exit", "wait"]);
  expect(await Bun.file(f.output).exists()).toBe(false);
  expect(f.outputs).toEqual({
    conclusion: "success",
    session_id: "test-session",
  });
});

test("a launch that fails before the prompt is sent is retried", async () => {
  const f = await fixture();
  f.start.mockRejectedValueOnce(
    new sdk.ConnectionError("droid exited before it was ready"),
  );
  await f.run();
  expect(f.start).toHaveBeenCalledTimes(2);
  expect(f.session.stream).toHaveBeenCalledTimes(1);
  expect(f.outputs).toEqual({
    conclusion: "success",
    session_id: "test-session",
  });
});

test.each([
  ["argument", /Unsupported review argument/],
  ["tools", /tool list is missing/],
  ["executable", /executable not found/],
  ["start", /exited before it was ready/],
  ["coded start", /exited before it was ready/],
  ["create", /lost/],
  ["refusal", /refused/],
] as const)(
  "%s failure before the prompt is sent uses every attempt, then fails with its message",
  async (stage, message) => {
    const f = await fixture(
      stage === "argument" ? "--only-tools Execute" : "",
      stage === "tools" ? "--model m" : args,
    );
    const log = spyOn(console, "log");
    const ready = new sdk.ConnectionError("droid exited before it was ready");
    if (stage === "executable") await rm(f.executable);
    if (stage === "start") f.start.mockRejectedValue(ready);
    if (stage === "coded start")
      f.start.mockRejectedValue(
        Object.assign(ready, { errorCode: "auth_error" }),
      );
    if (stage === "create")
      f.create.mockRejectedValue(new sdk.ConnectionError("lost"));
    if (stage === "refusal") f.create.mockRejectedValue(refusal("other"));
    await expect(f.run()).rejects.toThrow("exit 1");
    expect(log.mock.calls.flat().join("\n")).toContain("Attempt 3 of 3");
    expect(f.session.stream).not.toHaveBeenCalled();
    // Each droid that started has exited before the next attempt.
    const started = stage === "create" || stage === "refusal" ? 3 : 0;
    expect(f.exited).toHaveBeenCalledTimes(started);
    expect(f.outputs.conclusion).toBe("failure");
    expect(f.outputs.error_message).toMatch(message);
    expect(f.outputs.session_id).toBeUndefined();
    // Only a code the failure already carries is reported.
    if (stage === "coded start")
      expect(f.outputs.error_code).toBe("auth_error");
    else expect(f.outputs.error_code).toBeUndefined();
  },
);

test("a refusal after the session exists is not read as a model refusal", async () => {
  const f = await fixture("--model m");
  f.session.stream.mockImplementation(async function* () {
    throw refusal("model_unavailable");
  });
  await expect(f.run()).rejects.toThrow("exit 1");
  expect(f.start).toHaveBeenCalledTimes(1);
  expect(f.outputs.error_code).toBeUndefined();
  expect(f.outputs.model_fallback_note).toBeUndefined();
});

const unconfirmed = async () => {
  throw new Error("unconfirmed");
};

test.each(["close", "exit"])(
  "%s failing does not replace a completed review",
  async (stage) => {
    const f = await fixture();
    const warn = spyOn(console, "warn");
    if (stage === "close") f.session.close.mockImplementation(unconfirmed);
    if (stage === "exit") f.exited.mockImplementation(unconfirmed);
    await f.run();
    expect(f.outputs).toEqual({
      conclusion: "success",
      session_id: "test-session",
    });
    expect(warn.mock.calls.flat().join("\n")).toContain("unconfirmed");
    expect(f.start).toHaveBeenCalledTimes(1);
    expect(f.lifecycle).toContain("disconnect");
  },
);

test.each(["openai-latest-balanced", "m"])(
  "a refused model %s starts no other droid while the first may still run",
  async (model) => {
    const f = await fixture(`--model ${model}`);
    f.create.mockRejectedValue(refusal("model_unavailable"));
    f.exited.mockImplementation(unconfirmed);
    await expect(f.run()).rejects.toThrow("exit 1");
    expect(f.start).toHaveBeenCalledTimes(1);
    expect(f.outputs.error_code).toBe("invalid_model");
    expect(f.outputs.model_fallback_note).toBeUndefined();
  },
);

test("an SDK that cannot report droid's exit rules out another attempt", async () => {
  const f = await fixture();
  f.create.mockRejectedValue(new sdk.ConnectionError("lost"));
  f.start.mockResolvedValue({
    sessions: { create: f.create },
    disconnect: () => {},
  } as unknown as sdk.StartedDroid);
  await expect(f.run()).rejects.toThrow("exit 1");
  expect(f.start).toHaveBeenCalledTimes(1);
  expect(f.outputs.error_message).toBe("lost");
});

test("a start that is not reported as exited is not retried", async () => {
  const f = await fixture();
  f.start.mockRejectedValue(
    new sdk.ConnectionError("droid did not report ready within 30 seconds."),
  );
  await expect(f.run()).rejects.toThrow("exit 1");
  expect(f.start).toHaveBeenCalledTimes(1);
  expect(f.outputs.error_message).toContain("did not report ready");
});

test("a teardown failure keeps a failed review's own error and rules out another attempt", async () => {
  const f = await fixture();
  Object.assign(f.result, {
    success: false,
    completionReason: "model_rate_limited",
    error: { message: "slow down" },
  });
  f.exited.mockImplementation(unconfirmed);
  await expect(f.run()).rejects.toThrow("exit 1");
  expect(f.outputs.error_code).toBe("rate_limit");
  expect(f.outputs.error_message).toBe("slow down");
  expect(f.start).toHaveBeenCalledTimes(1);
});

test("redacts a credential before the error message is cut", async () => {
  const f = await fixture();
  const secret = "synthetic-credential-0123456789abcdef";
  const before = process.env.FACTORY_API_KEY;
  process.env.FACTORY_API_KEY = secret;
  try {
    f.session.stream.mockImplementation(async function* () {
      throw new Error("x".repeat(1490) + secret);
    });
    await expect(f.run()).rejects.toThrow("exit 1");
  } finally {
    if (before === undefined) delete process.env.FACTORY_API_KEY;
    else process.env.FACTORY_API_KEY = before;
  }
  expect(f.outputs.error_message).not.toContain(secret.slice(0, 10));
});

test("an SDK run is not logged as Droid Exec", async () => {
  const f = await fixture();
  const lines: string[] = [];
  for (const level of ["log", "warn", "error"] as const)
    spyOn(console, level).mockImplementation((...args) => {
      lines.push(args.join(" "));
    });
  f.start.mockRejectedValue(
    new sdk.ConnectionError("droid exited before it was ready"),
  );
  await expect(f.run()).rejects.toThrow("exit 1");
  const log = lines.join("\n");
  expect(log).toContain("Droid failed after 3 total attempts");
  expect(log).not.toContain("Droid Exec");
});

test.each(["teardown", "stream", "wait", "cap", "quota"])(
  "%s failure fails the review without a second session",
  async (stage) => {
    const f = await fixture();
    // No prompt was sent, but the droid that started may still be running.
    if (stage === "teardown") {
      f.create.mockRejectedValue(new sdk.ConnectionError("lost"));
      f.exited.mockImplementation(unconfirmed);
    }
    if (stage === "stream")
      f.session.stream.mockImplementation(async function* () {
        throw new sdk.ConnectionError("lost");
      });
    if (stage === "wait")
      f.session.waitForBackgroundWork.mockImplementation(unconfirmed);
    if (stage === "cap")
      f.session.waitForBackgroundWork.mockImplementation(async () => {
        f.assistant("wake");
      });
    if (stage === "quota")
      Object.assign(f.result, {
        success: false,
        completionReason: "model_usage_exhausted",
        error: { message: "password=synthetic-private" },
      });
    await expect(f.run()).rejects.toThrow("exit 1");
    expect(f.outputs.conclusion).toBe("failure");
    // The session exists from the moment create returns.
    if (stage === "teardown") {
      expect(f.outputs.session_id).toBeUndefined();
      // The failed shutdown does not replace the error that came first.
      expect(f.outputs.error_message).toBe("lost");
    } else expect(f.outputs.session_id).toBe("test-session");
    expect(f.start).toHaveBeenCalledTimes(1);
    expect(f.exited).toHaveBeenCalledTimes(1);
    expect(f.lifecycle).toContain("disconnect");
    if (stage === "cap") {
      expect(f.lifecycle).toContain("interrupt");
      expect(f.outputs.error_code).toBe("max_turns_exceeded");
      expect(f.outputs.error_message).toStartWith(
        "Droid exceeded the maximum of 1 turns",
      );
    } else if (stage === "quota") {
      expect(f.outputs.error_code).toBe("usage_limit");
      expect(f.outputs.error_message).not.toContain("synthetic-private");
    } else expect(f.outputs.error_code).toBeUndefined();
  },
);

test("keeps Task callable, as exec does under --skip-permissions-unsafe", async () => {
  const f = await fixture();
  await f.run();
  expect(f.create.mock.calls[0]?.[0].restrictToolIds).toEqual([
    "Read",
    "Grep",
    "Task",
  ]);
});

test("maps the caller's other exec flags to their SDK options", async () => {
  const f = await fixture(
    "--additional-tools LS,Glob --disable-builtin-skills --spec-reasoning-effort low --settings rules.json --cwd sub --require-folder-trust --trust-folder --no-telemetry --no-cloud-sync",
  );
  const cwd = process.cwd();
  process.chdir(f.dir);
  const launchDir = process.cwd();
  try {
    await f.run();
  } finally {
    process.chdir(cwd);
  }
  expect(f.start.mock.calls[0]).toMatchObject([
    {
      settings: { telemetry: { enabled: false }, cloudSessionSync: false },
      env: { FACTORY_REQUIRE_FOLDER_TRUST: "1", FACTORY_TRUST_FOLDER: "1" },
    },
    { cwd: join(launchDir, "sub") },
  ]);
  expect(f.create.mock.calls[0]?.[0]).toMatchObject({
    cwd: join(launchDir, "sub"),
    restrictToolIds: ["Read", "Grep", "LS", "Glob", "Task"],
    disableBuiltinSkills: true,
    specModeReasoningEffort: "low",
    runtimeSettingsPath: join(launchDir, "rules.json"),
  });
});

test("leaves droid's telemetry and Cloud Sync settings alone by default", async () => {
  const f = await fixture();
  await f.run();
  const [launch] = f.start.mock.calls[0]!;
  expect(launch).not.toHaveProperty("settings");
  expect(launch?.env).not.toHaveProperty("FACTORY_TRUST_FOLDER");
});

test("applies --restrict-tools as exec does", async () => {
  const kept = await fixture(
    "--additional-tools LS,Glob --restrict-tools Read,Grep,LS",
  );
  await kept.run();
  // Exec intersects after adding Task, so an unlisted Task is dropped.
  expect(kept.create.mock.calls[0]?.[0].restrictToolIds).toEqual([
    "Read",
    "Grep",
    "LS",
  ]);
  mock.restore();
  const refused = await fixture("--restrict-tools Read,Task");
  await expect(refused.run()).rejects.toThrow("exit 1");
  expect(refused.create).not.toHaveBeenCalled();
  expect(refused.outputs.error_message).toContain(
    "every legacy --enabled-tools entry must also appear in --restrict-tools",
  );
});
test.each([
  ["model_authentication_failed", "auth_error", 3],
  ["model_usage_exhausted", "usage_limit", 1],
  ["model_rate_limited", "rate_limit", 3],
  ["model_request_rejected", undefined, 3],
  ["model_provider_unreachable", "timeout", 3],
  ["permission_rejected", "permission_denied", 3],
  ["cancelled", "aborted", 1],
] as const)(
  "reports %s as %s after %i attempts",
  async (completionReason, code, attempts) => {
    const f = await fixture("--model m");
    f.session.stream.mockImplementation(async function* () {
      const first = {
        type: "error",
        message: "initial",
        errorType:
          completionReason === "model_provider_unreachable"
            ? sdk.DroidErrorType.TIMEOUT_ERROR
            : sdk.DroidErrorType.ERROR,
      };
      yield first;
      yield {
        type: "error",
        errorType: sdk.DroidErrorType.ERROR,
        message: "final",
      };
      yield {
        ...f.result,
        success: false,
        interrupted: code === "permission_denied" || code === "aborted",
        completionReason,
        error: first,
      };
    });
    await expect(f.run()).rejects.toThrow("exit 1");
    if (code) expect(f.outputs.error_code).toBe(code);
    else expect(f.outputs.error_code).toBeUndefined();
    expect(f.outputs.error_message).toContain("final");
    expect(f.session.stream).toHaveBeenCalledTimes(attempts);
    expect(f.outputs.model_fallback_note).toBeUndefined();
  },
);

test("words a refused operation as exec does", async () => {
  const f = await fixture();
  Object.assign(f.result, {
    success: false,
    completionReason: "permission_rejected",
  });
  await expect(f.run()).rejects.toThrow("exit 1");
  expect(f.outputs.error_message).toBe(
    "Exec ended early: insufficient permission to proceed.",
  );
});

test("keeps a prompt veto as a CLI diagnostic, not a usage limit", async () => {
  const f = await fixture();
  const message = "credit limit reached";
  const error = { type: "error", message, errorType: "Error" };
  f.session.stream.mockImplementation(async function* () {
    yield error;
    yield {
      ...f.result,
      success: false,
      completionReason: "prompt_rejected",
      error,
    };
  });
  await expect(f.run()).rejects.toThrow("exit 1");
  expect(f.outputs.error_code).toBeUndefined();
  expect(f.outputs.error_message).toBe(message);
  expect(f.session.stream).toHaveBeenCalledTimes(3);
});
