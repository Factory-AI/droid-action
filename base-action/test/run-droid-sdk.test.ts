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
const pass = { pass: "full", tools: ["Read"], tag, extraArgs: "" };
const args = `--enabled-tools "Read" --tag '${JSON.stringify(tag)}'`;

test("only the root review uses the SDK and never falls back to exec", async () => {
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
    const launch = (overrides?: NodeJS.ProcessEnv) =>
      Bun.spawnSync(
        [
          process.execPath,
          join(import.meta.dir, "../src/index.ts"),
          ...(overrides ? ["root-action"] : []),
        ],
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
            INPUT_REVIEW_PASS: JSON.stringify(pass),
            INPUT_DROID_ARGS: args,
            FACTORY_API_KEY: "synthetic-only",
            ...overrides,
          },
        },
      );
    expect(launch().exitCode).toBe(0);
    for (const mode of ["fix", "question"])
      expect(
        launch({ DROID_COMMAND_MODE: mode, INPUT_REVIEW_PASS: "malformed" })
          .exitCode,
      ).toBe(0);
    const result = launch({});
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString() + result.stderr.toString()).toContain(
      "native droid executable",
    );
    const extraArgs = "--only-tools Execute";
    for (const input of [
      { INPUT_REVIEW_PASS: "" },
      { INPUT_REVIEW_PASS: "malformed" },
      { INPUT_REVIEW_PASS: JSON.stringify({ ...pass, tools: ["Execute"] }) },
      {
        INPUT_REVIEW_PASS: JSON.stringify({ ...pass, extraArgs }),
        INPUT_DROID_ARGS: `${args} ${extraArgs}`,
      },
      { INPUT_PATH_TO_DROID_EXECUTABLE: join(cwd, "missing") },
    ]) {
      const failure = launch(input);
      expect(failure.exitCode).toBe(1);
      const log = failure.stdout.toString() + failure.stderr.toString();
      expect(log).toMatch(
        /prepared review pass|Unsupported review argument|executable not found/,
      );
      expect(log).not.toMatch(/Attempt 2|--only-tools|synthetic-only/);
    }
    expect(await readFile(wrapper + ".calls", "utf8")).toBe("exec\n".repeat(3));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

const dirs: string[] = [];
afterEach(async () => {
  mock.restore();
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

async function fixture(extraArgs = "", kind = "full") {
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
  const disconnect = mock(() => {
    lifecycle.push("disconnect");
  });
  const exited = mock(async () => {
    lifecycle.push("exit");
  });
  const daemon = {
    sessions: { create },
    disconnect,
    get exited() {
      return exited();
    },
  };
  const start = spyOn(sdk, "startDaemon").mockResolvedValue(
    daemon as unknown as sdk.StartedDroid,
  );
  const sessionTag = { ...tag, metadata: { ...tag.metadata, pass: kind } };
  const run = (signal?: AbortSignal) =>
    runDroid(prompt, {
      pathToDroidExecutable: executable,
      singlePassOutput: kind === "full" ? output : undefined,
      reviewPass: JSON.stringify({
        ...pass,
        pass: kind,
        tag: sessionTag,
        extraArgs,
      }),
      droidArgs: `--enabled-tools "Read" --tag '${JSON.stringify(sessionTag)}' ${extraArgs}`,
      maxTurns: "1",
      signal,
    });
  return {
    run,
    start,
    create,
    disconnect,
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

test.each(["candidates", "full", "validator"])(
  "preserves exec selectors and waits explicitly only for candidates: %s",
  async (kind) => {
    const f = await fixture("", kind);
    await f.run();
    const [options] = f.create.mock.calls[0]!;
    expect(options.execEnabledToolIds).toEqual(pass.tools);
    expect(options).not.toHaveProperty("restrictToolIds");
    if (kind === "candidates") expect(options.blockOnStartupLoad).toBe(true);
    else expect(options).not.toHaveProperty("blockOnStartupLoad");
  },
);

test.each(["missing", "recover", "exit", "abort", "code", "reason", "stream"])(
  "only retries a settled create-time tool selection refusal: %s",
  async (stage) => {
    const timers: { setTimeout(fn: () => void): unknown } = globalThis;
    const schedule = setTimeout;
    spyOn(timers, "setTimeout").mockImplementation((fn) => schedule(fn, 0));
    const f = await fixture("", "candidates");
    const controller = new AbortController();
    const refusal = new sdk.JsonRpcRequestError(
      "RPC Error: missing tool",
      {
        code: stage === "code" ? -32000 : -32602,
        message: "missing tool",
        data: {
          reason: stage === "reason" ? "other" : "exec_tool_selection_failed",
        },
      },
      "1",
    );
    if (stage === "stream")
      f.session.stream.mockImplementation(async function* () {
        throw refusal;
      });
    else if (stage === "recover") f.create.mockRejectedValueOnce(refusal);
    else f.create.mockRejectedValue(refusal);
    if (stage === "exit") f.exited.mockRejectedValue(new Error("lost"));
    if (stage === "abort")
      f.disconnect.mockImplementation(() => controller.abort());
    if (stage === "recover") {
      await f.run();
      expect(f.lifecycle.slice(0, 3)).toEqual(["disconnect", "exit", "wait"]);
      expect(f.outputs).toEqual({ conclusion: "success" });
    } else {
      await expect(f.run(controller.signal)).rejects.toThrow("exit 1");
      if (stage === "abort") expect(f.outputs.error_code).toBe("aborted");
      else expect(f.outputs.error_code).toBeUndefined();
      if (stage === "missing")
        expect(f.outputs.error_message).toBe("missing tool");
    }
    const attempts = stage === "missing" ? 3 : stage === "recover" ? 2 : 1;
    expect(f.create).toHaveBeenCalledTimes(attempts);
    expect(f.exited).toHaveBeenCalledTimes(attempts);
    expect(f.session.stream).toHaveBeenCalledTimes(
      stage === "recover" || stage === "stream" ? 1 : 0,
    );
  },
);

test("preserves literal glob arguments in SDK prompt appends", async () => {
  const f = await fixture("--append-system-prompt *.ts");
  await f.run();
  expect(f.create).toHaveBeenCalledWith(
    expect.objectContaining({
      systemPrompt: { type: "preset", preset: "droid", append: "*.ts" },
    }),
  );
});

test("uses the selected executable, SDK permission ceiling and last scalar overrides", async () => {
  const f = await fixture(
    '--model a -mb -r high --reasoning-effort=max --append-system-prompt "two words"',
  );
  const before = process.env.INPUT_REVIEW_PASS;
  process.env.INPUT_REVIEW_PASS = "private";
  try {
    await f.run();
    const [launch] = f.start.mock.calls[0]!;
    expect(launch?.execPath).toBe(f.executable);
    expect(launch?.download).toBe(false);
    expect(
      { ...process.env, ...launch?.env }.INPUT_REVIEW_PASS,
    ).toBeUndefined();
    expect(f.start).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ unattended: true }),
    );
    expect(f.create).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: process.cwd(),
        interactionMode: "auto",
        autonomyLevel: "low",
        skipPermissionsUnsafe: true,
        autoRejectPermissionRequests: true,
        tags: [{ name: "exec" }, tag],
        modelId: "b",
        reasoningEffort: "max",
        systemPrompt: { type: "preset", preset: "droid", append: "two words" },
      }),
    );
    expect(f.session.stream.mock.calls[0]?.[0]).toBe("  review\n");
    expect(await Bun.file(f.output).exists()).toBe(false);
    expect(f.lifecycle).toEqual([
      "wait",
      "unsubscribe",
      "close",
      "disconnect",
      "exit",
    ]);
    expect(f.outputs.conclusion).toBe("success");
  } finally {
    if (before === undefined) delete process.env.INPUT_REVIEW_PASS;
    else process.env.INPUT_REVIEW_PASS = before;
  }
});

test("tier rejection retries after daemon exit with the equivalent model and no stale file", async () => {
  const f = await fixture(
    "--model openai-latest-balanced --reasoning-effort medium",
  );
  f.create.mockImplementationOnce(async () => {
    await writeFile(f.output, "partial");
    throw new sdk.JsonRpcRequestError(
      "refused",
      {
        code: -32602,
        message: "unknown",
        data: { reason: "model_unavailable" },
      },
      "1",
    );
  });
  await f.run();
  expect(f.start).toHaveBeenCalledTimes(2);
  expect(f.create).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({
      modelId: "gpt-5.6-sol",
      reasoningEffort: "medium",
    }),
  );
  expect(f.lifecycle.slice(0, 3)).toEqual(["disconnect", "exit", "wait"]);
  expect(await Bun.file(f.output).exists()).toBe(false);
  expect(f.outputs).toEqual({ conclusion: "success" });
});

test.each([
  "wait",
  "close",
  "cap",
  "cancel",
  "quota",
  "stream",
  "disconnect",
  "exit",
] as const)(
  "%s cannot trigger a second session or publish success",
  async (stage) => {
    const f = await fixture();
    const controller = new AbortController();
    const fail = async () => {
      throw new Error("unconfirmed");
    };
    if (stage === "quota") {
      Object.assign(f.result, {
        success: false,
        completionReason: "model_usage_exhausted",
        error: { message: "password=synthetic-private" },
      });
    }
    if (stage === "stream")
      f.session.stream.mockImplementation(async function* () {
        throw new sdk.ConnectionError("lost");
      });
    if (stage === "disconnect")
      f.disconnect.mockImplementation(() => {
        throw new Error("lost");
      });
    if (stage === "exit") {
      f.session.stream.mockImplementation(async function* () {
        yield {
          type: "error",
          message: "recovered",
          error: { execErrorCode: "usage_limit" },
        };
        yield f.result;
      });
      f.exited.mockImplementation(fail);
    }
    if (stage === "close") f.session.close.mockImplementation(fail);
    if (stage === "wait")
      f.session.waitForBackgroundWork.mockImplementation(fail);
    if (stage === "cap" || stage === "cancel")
      f.session.waitForBackgroundWork.mockImplementation(async () => {
        if (stage === "cap") f.assistant("wake");
        else controller.abort();
      });
    await expect(f.run(controller.signal)).rejects.toThrow("exit 1");
    expect(f.outputs.conclusion).toBe("failure");
    expect(f.start).toHaveBeenCalledTimes(1);
    expect(f.disconnect).toHaveBeenCalledTimes(1);
    expect(f.exited).toHaveBeenCalledTimes(1);
    if (stage === "exit") expect(f.outputs.error_code).toBeUndefined();
    if (stage === "cap" || stage === "cancel") {
      expect(f.lifecycle).toContain("interrupt");
      expect(f.outputs.error_code).toBe(
        stage === "cap" ? "max_turns_exceeded" : "aborted",
      );
    }
    if (stage === "quota") {
      expect(f.outputs.error_code).toBe("usage_limit");
      expect(f.outputs.error_message).not.toContain("synthetic-private");
    }
  },
);

function retryFixture() {
  const timers: { setTimeout(fn: () => void): unknown } = globalThis;
  const schedule = setTimeout;
  spyOn(timers, "setTimeout").mockImplementation((fn) => schedule(fn, 0));
  return fixture("--model m");
}

test.each([
  ["reasoning_effort_policy_blocked", "model_authentication_failed"],
  ["model_policy_blocked", "model_authentication_failed"],
  ["auth_error", "model_authentication_failed"],
  ["usage_limit", "model_rate_limited"],
  ["rate_limit", "model_rate_limited"],
  ["context_too_large", "model_request_rejected"],
  ["timeout", "model_provider_unreachable"],
  ["unknown", "model_authentication_failed"],
] as const)(
  "uses the last recognized live error code: %s",
  async (value, completionReason) => {
    const code = value === "unknown" ? undefined : value;
    const f = await retryFixture();
    f.session.stream.mockImplementation(async function* () {
      const error = (execErrorCode: unknown, message: string) => ({
        type: "error",
        message,
        error: { execErrorCode },
      });
      const first = error(code && "network_error", "initial");
      yield first;
      yield error(code, "final");
      yield error("future_code", "final");
      yield error(123, "final");
      yield {
        type: "hook",
        status: "error",
        stderr: "Model blocked by organization policy",
      };
      yield { ...f.result, success: false, completionReason, error: first };
    });
    await expect(f.run()).rejects.toThrow("exit 1");
    if (code) expect(f.outputs.error_code).toBe(code);
    else expect(f.outputs.error_code).toBeUndefined();
    expect(f.outputs.error_message).toContain("final");
    expect(f.session.stream).toHaveBeenCalledTimes(
      code === "usage_limit" ? 1 : 3,
    );
    expect(!!f.outputs.model_fallback_note).toBe(
      code === "model_policy_blocked",
    );
  },
);

test.each([
  ["permission_rejected", "permission_denied"],
  ["cancelled", "aborted"],
] as const)(
  "keeps the exact interrupted outcome: %s",
  async (completionReason, code) => {
    const f = await fixture("--model m");
    Object.assign(f.result, {
      success: false,
      interrupted: true,
      completionReason,
      error: null,
    });
    await expect(f.run()).rejects.toThrow("exit 1");
    expect(f.outputs.error_code).toBe(code);
    expect(f.session.stream).toHaveBeenCalledTimes(1);
  },
);

test.each([
  "credit limit reached",
  '402 {"displayToUser":true,"detail":"hook aborted"}',
  "Model blocked by organization policy",
])("keeps a prompt veto as a CLI diagnostic: %s", async (message) => {
  const f = await retryFixture();
  const error = {
    type: "error",
    message,
    errorType: "Error",
    error: { name: "HookStopError", message },
  };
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
  expect(!!f.outputs.model_fallback_note).toBe(
    message === "Model blocked by organization policy",
  );
});
