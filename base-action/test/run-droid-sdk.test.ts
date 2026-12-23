import { afterEach, expect, mock, spyOn, test } from "bun:test";
import * as core from "@actions/core";
import * as sdk from "@factory/droid-sdk/node";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { runDroid, type ReviewSessionOptions } from "../src/run-droid";

const tag = {
  name: "code-review",
  metadata: { pass: "full", platform: "github", reviewType: "code" },
};
const args = `--enabled-tools "Read,Grep" --tag '${JSON.stringify(tag)}'`;
const chosen: ReviewSessionOptions = {
  restrictToolIds: ["Read", "Grep"],
  tags: [tag],
};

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
    const sdk = {
      INPUT_LAUNCHER: "sdk",
      INPUT_SESSION_OPTIONS: JSON.stringify(chosen),
      // The action sends an SDK run no exec arguments.
      INPUT_DROID_ARGS: "",
    };
    expect(launch().exitCode).toBe(0);
    for (const mode of ["fix", "question"])
      expect(launch({ ...sdk, DROID_COMMAND_MODE: mode }).exitCode).toBe(0);
    // Only an SDK launch changes the user settings.
    const settings = join(cwd, ".factory", "settings.json");
    expect(await Bun.file(settings).exists()).toBe(false);
    // A native program that is not droid: the SDK starts it, and it exits.
    const result = launch({
      ...sdk,
      INPUT_PATH_TO_DROID_EXECUTABLE: Bun.which("true")!,
    });
    expect(result.exitCode).toBe(1);
    const log = result.stdout.toString() + result.stderr.toString();
    expect(log).toMatch(/exited before it was ready/);
    // No prompt was sent, so the launch is retried. Exec would have exited 0.
    expect(log).toMatch(/Attempt 3 of 3/);
    expect(log).not.toMatch(/synthetic-only/);
    expect(await Bun.file(settings).json()).toEqual({
      omitReasoningSummary: true,
    });
    // Only the three exec launches above ran the wrapper.
    expect(
      (await readFile(wrapper + ".calls", "utf8")).match(/^exec$/gm),
    ).toHaveLength(3);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 40000);

const dirs: string[] = [];
const home = process.env.HOME;
afterEach(async () => {
  mock.restore();
  if (home === undefined) delete process.env.HOME;
  else process.env.HOME = home;
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

async function fixture(options: Partial<ReviewSessionOptions> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "review-attempt-"));
  dirs.push(dir);
  // An SDK launch writes to the user settings of this home.
  process.env.HOME = dir;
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
      launch: { kind: "sdk", session: { ...chosen, ...options } },
      pathToDroidExecutable: executable,
      singlePassOutput: output,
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

test("creates the session from the options the producer chose", async () => {
  const f = await fixture({ modelId: "m", reasoningEffort: "high" });
  await f.run();
  const [launch] = f.start.mock.calls[0]!;
  expect(launch?.execPath).toBe(f.executable);
  expect(launch?.download).toBe(false);
  const [options] = f.create.mock.calls[0]!;
  expect(options).toMatchObject({
    title: "Code Review",
    interactionMode: "auto",
    autonomyLevel: "low",
    skipPermissionsUnsafe: true,
    blockOnStartupLoad: true,
    tags: [{ name: "exec" }, tag],
    modelId: "m",
    reasoningEffort: "high",
  });
  // The list is the whole ceiling: nothing is added to it.
  expect(options.restrictToolIds).toEqual(["Read", "Grep"]);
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

test("session options cannot replace what the launcher fixes", async () => {
  const f = await fixture({
    autonomyLevel: "high",
    cwd: "/elsewhere",
  } as object);
  await f.run();
  expect(f.create.mock.calls[0]![0]).toMatchObject({
    autonomyLevel: "low",
    cwd: process.cwd(),
  });
});

test("an SDK launch without session options fails, and never runs exec", async () => {
  const f = await fixture();
  await expect(
    runDroid(join(f.dir, "prompt"), {
      launch: { kind: "sdk", session: null as never },
      pathToDroidExecutable: f.executable,
    }),
  ).rejects.toThrow("exit 1");
  expect(f.outputs.error_message).toContain("Review tool list is missing");
  expect(f.start).not.toHaveBeenCalled();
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

test.each([
  ["no file", undefined, { omitReasoningSummary: true }],
  [
    "other settings",
    '{"hooksDisabled":true}',
    { hooksDisabled: true, omitReasoningSummary: true },
  ],
  // Anything else is left byte for byte, and the review still runs.
  ["summaries already off", '{"omitReasoningSummary":true}', undefined],
  // The CLI also accepts comments.
  ["comments", '{\n  // mine\n  "hooksDisabled": true\n}', undefined],
  ["no object", "[]", undefined],
] as const)(
  "user settings with %s, when the SDK session starts",
  async (_name, existing, merged) => {
    const f = await fixture();
    const warn = spyOn(console, "warn");
    const dir = join(f.dir, ".factory");
    const path = join(dir, "settings.json");
    if (existing) {
      await mkdir(dir);
      await writeFile(path, existing);
    }
    // The key must be in place before the session, and so any subagent, starts.
    let seen: string | undefined;
    f.create.mockImplementationOnce(async () => {
      seen = await readFile(path, "utf8").catch(() => undefined);
      return f.session;
    });
    await f.run();
    expect(f.outputs.conclusion).toBe("success");
    if (merged) expect(seen && JSON.parse(seen)).toEqual(merged);
    else expect(seen).toBe(existing);
    // The file can hold credentials.
    expect(warn.mock.calls.flat().join("\n")).not.toContain("mine");
  },
);

test("a rejected tier alias retries with the equivalent model after droid exits", async () => {
  const f = await fixture({
    modelId: "openai-latest-balanced",
    reasoningEffort: "medium",
  });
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

test("a refused model falls back to the organization's default model", async () => {
  const f = await fixture({ modelId: "m", reasoningEffort: "high" });
  f.create.mockRejectedValueOnce(refusal("policy_blocked"));
  await f.run();
  const [options] = f.create.mock.calls[1]!;
  expect(options.modelId).toBeUndefined();
  expect(options.reasoningEffort).toBeUndefined();
  expect(options.restrictToolIds).toEqual(["Read", "Grep"]);
  expect(f.outputs.model_fallback_note).toContain("model `m`");
});

test("a tool id the CLI does not know fails the review with the CLI's message", async () => {
  const f = await fixture({ restrictToolIds: ["Read", "missing___tool"] });
  const message = "Unknown tool identifier(s): missing___tool";
  f.create.mockRejectedValue(
    new sdk.JsonRpcRequestError(
      message,
      { code: -32602, message, data: { toolIds: ["missing___tool"] } },
      "1",
    ),
  );
  await expect(f.run()).rejects.toThrow("exit 1");
  // The CLI checks the list, as it checks exec's tool flags.
  expect(f.create.mock.calls[0]![0]).toMatchObject({
    restrictToolIds: ["Read", "missing___tool"],
    refuseUnknownToolIds: true,
  });
  // Exec fails the same way on every attempt.
  expect(f.create).toHaveBeenCalledTimes(3);
  expect(f.session.stream).not.toHaveBeenCalled();
  expect(f.outputs.error_message).toBe(message);
  expect(f.outputs.error_code).toBeUndefined();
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
  ["tools", /tool list is missing/],
  ["executable", /executable not found/],
  ["start", /exited before it was ready/],
  ["coded start", /exited before it was ready/],
  ["create", /lost/],
  ["refusal", /refused/],
] as const)(
  "%s failure before the prompt is sent uses every attempt, then fails with its message",
  async (stage, message) => {
    const f = await fixture(stage === "tools" ? { restrictToolIds: [] } : {});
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
  const f = await fixture({ modelId: "m" });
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
    const f = await fixture({ modelId: model });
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
    const f = await fixture({ modelId: "m" });
    f.session.stream.mockImplementation(async function* () {
      const first = {
        type: "error",
        message: "initial",
        // A coded reason is reported even after a live timeout.
        errorType: code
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
    if (code === "usage_limit")
      expect(f.outputs.error_message).toStartWith(
        "Droid could not run because a usage limit was reached",
      );
    expect(f.session.stream).toHaveBeenCalledTimes(attempts);
    expect(f.outputs.model_fallback_note).toBeUndefined();
  },
);

test.each([
  ["model_policy_blocked", "m", undefined, "is not allowed"],
  ["model_invalid", "m", undefined, "is not a recognized model id"],
  // A tier alias keeps its tier under the older name.
  ["model_invalid", "openai-latest-balanced", "gpt-5.6-sol", undefined],
] as const)(
  "a turn that ends %s on model %s starts again without it or under its older name",
  async (completionReason, modelId, next, note) => {
    const f = await fixture({ modelId, reasoningEffort: "high" });
    f.session.stream.mockImplementationOnce(async function* () {
      yield {
        ...f.result,
        success: false,
        completionReason,
        error: { message: "refused" },
      };
    });
    await f.run();
    const used = f.create.mock.calls[1]![0].modelId;
    if (next) expect(used).toBe(next);
    else expect(used).toBeUndefined();
    if (note) expect(f.outputs.model_fallback_note).toContain(note);
    else expect(f.outputs.model_fallback_note).toBeUndefined();
  },
);

test("words a refused operation as exec does, and starts the review again", async () => {
  const f = await fixture();
  Object.assign(f.result, {
    success: false,
    interrupted: true,
    completionReason: "permission_rejected",
  });
  await expect(f.run()).rejects.toThrow("exit 1");
  expect(f.outputs.error_message).toBe(
    "Exec ended early: insufficient permission to proceed.",
  );
  expect(f.session.stream).toHaveBeenCalledTimes(3);
});

test("a message that reads like a usage limit is not one unless the turn ended as one", async () => {
  const f = await fixture();
  const message = "credit limit reached";
  const error = { type: "error", message, errorType: "Error" };
  f.session.stream.mockImplementation(async function* () {
    yield error;
    yield {
      ...f.result,
      success: false,
      completionReason: "model_request_rejected",
      error,
    };
  });
  await expect(f.run()).rejects.toThrow("exit 1");
  expect(f.outputs.error_code).toBeUndefined();
  expect(f.outputs.error_message).toBe(message);
  expect(f.session.stream).toHaveBeenCalledTimes(3);
});
