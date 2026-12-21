import {
  AgentTurnCompletionReason as Reason,
  AutonomyLevel,
  DroidInteractionMode,
  type DroidResultMessage,
  type DroidSession,
  JsonRpcRequestError,
  ReasoningEffort,
  startDaemon,
} from "@factory/droid-sdk/node";
import { readFile } from "fs/promises";
import { type DroidErrorCode, parseDroidErrorCode } from "./utils/error-codes";

type ReviewAttempt = {
  pass: string;
  full: boolean;
  args: string[];
  originalArgs: string[];
  parseArgs: (args: string) => string[];
  executable: string;
  env: Record<string, string>;
  promptPath: string;
  signal: AbortSignal;
  onAssistant?: (id: string) => Error | undefined;
  onOutput?: (event: unknown) => void;
};

function sessionOptions(input: ReviewAttempt) {
  const invalid = new Error("Missing or inconsistent prepared review pass");
  let data;
  try {
    data = JSON.parse(input.pass);
  } catch {
    throw invalid;
  }
  const { pass, tools, tag, model, reasoningEffort, extraArgs } = data ?? {};
  if (
    !["full", "candidates", "validator"].includes(pass) ||
    (pass === "full") !== input.full ||
    tag?.name !== "code-review" ||
    tag.metadata?.pass !== pass ||
    tag.metadata.platform !== "github" ||
    tag.metadata.reviewType !== "code" ||
    !Object.values(tag.metadata).every((value) => typeof value === "string") ||
    !Array.isArray(tools) ||
    !tools.length ||
    !tools.every(
      (tool) => typeof tool === "string" && tool.trim() && !tool.includes(","),
    ) ||
    typeof extraArgs !== "string"
  )
    throw invalid;

  // Only the prepared list can opt into exec's tool selection.
  const expected = [
    "--enabled-tools",
    tools.join(","),
    "--tag",
    JSON.stringify(tag),
    ...(model ? ["--model", model] : []),
    ...(reasoningEffort ? ["--reasoning-effort", reasoningEffort] : []),
    ...input.parseArgs(extraArgs),
  ];
  if (
    expected.length !== input.originalArgs.length ||
    expected.some((arg, i) => arg !== input.originalArgs[i])
  )
    throw invalid;

  // Read only representable options after the runner's retry rewrites.
  let modelId: string | undefined;
  let effort: ReasoningEffort | undefined;
  let append: string | undefined;
  const args = input.args;
  for (let i = 4; i < args.length; i++) {
    const flag = args[i]!;
    const match =
      /^(--model|--reasoning-effort|--append-system-prompt)(?:=(.*))?$|^(-m|-r)(.*)$/s.exec(
        flag,
      );
    if (!match)
      throw new Error("Unsupported review argument for the Droid SDK");
    const name = match[1] ?? match[3];
    const value = match[2] ?? (match[4] || args[++i]);
    if (!value?.trim() || value.startsWith("-")) throw invalid;
    if (name === "--model" || name === "-m") modelId = value;
    else if (name === "--append-system-prompt")
      append = match[2] === undefined ? value : value.trim();
    else {
      effort = Object.values(ReasoningEffort).find((e) => e === value);
      if (!effort) throw new Error("Invalid review reasoning effort");
    }
  }
  return {
    modelId,
    reasoningEffort: effort,
    ...(append && {
      systemPrompt: { type: "preset", preset: "droid", append } as const,
    }),
    execEnabledToolIds: tools,
    // Candidate MCP servers are registered on disk, not passed to create.
    ...(pass === "candidates" && { blockOnStartupLoad: true }),
    tags: [{ name: "exec" }, tag],
  };
}

function refusalCode(error: JsonRpcRequestError, creating: boolean) {
  const { code, data } = error.error;
  if (data && typeof data === "object" && "reason" in data) {
    if (data.reason === "model_unavailable") return "invalid_model";
    if (data.reason === "policy_blocked") return "model_policy_blocked";
    // A refused selection sent no prompt and has no exec error code.
    if (
      creating &&
      code === -32602 &&
      data.reason === "exec_tool_selection_failed"
    )
      return undefined;
  }
  throw error;
}

async function streamReview(
  session: DroidSession,
  prompt: string,
  input: ReviewAttempt,
  cleanup: (stage: string, fn: () => Promise<unknown>) => Promise<void>,
) {
  const cap = new AbortController();
  const abortSignal = AbortSignal.any([input.signal, cap.signal]);
  const unsubscribe = session.onNotification((event) => {
    if (
      !input.onAssistant ||
      abortSignal.aborted ||
      event.type !== "create_message"
    )
      return;
    const { message } = event;
    // Empty envelopes and partial chunks do not appear on exec's root stream.
    if (
      message.role !== "assistant" ||
      (!message.chatCompletionReasoningContent?.trim() &&
        !message.content.some(
          (block) =>
            block.type === "tool_use" ||
            (block.type === "text" && block.text.trim()) ||
            (block.type === "thinking" && block.thinking.trim()),
        ))
    )
      return;
    const error = input.onAssistant(message.id);
    if (error) cap.abort(error);
  });
  try {
    let result: DroidResultMessage | undefined;
    let code: DroidErrorCode | undefined;
    let message: string | undefined;
    for await (const event of session.stream(prompt, { abortSignal })) {
      // The SDK result only retains the first error. Exec uses the last recognized code.
      if (event.type === "error") {
        code = parseDroidErrorCode(event.error?.execErrorCode) ?? code;
        if (event.message.trim()) message = event.message;
      }
      if (event.type === "result") result = event;
      else input.onOutput?.(event);
    }
    abortSignal.throwIfAborted();
    if (!result) throw new Error("Review stream ended without a result");
    if (result.success) {
      await cleanup("wait", () =>
        session.waitForBackgroundWork({ abortSignal }),
      );
      // The SDK interrupts an aborted stream, but not an aborted background wait.
      if (abortSignal.aborted)
        await cleanup("interrupt", () => session.interrupt());
      return { result };
    }
    // Displayable 402s and interruptions can finish without a live error.
    if (!code) {
      if (result.completionReason === Reason.ModelUsageExhausted)
        code = "usage_limit";
      if (result.completionReason === Reason.PermissionRejected)
        code = "permission_denied";
      if (result.completionReason === Reason.Cancelled) code = "aborted";
    }
    return {
      result,
      code,
      message: message || result.error?.message || result.completionReason,
    };
  } finally {
    unsubscribe();
    abortSignal.throwIfAborted();
  }
}

export async function runReviewSdkAttempt(input: ReviewAttempt) {
  const { env, signal, executable } = input;
  const options = sessionOptions(input);
  const execPath = Bun.which(executable, { PATH: env.PATH });
  if (!execPath) throw new Error("Selected Droid executable not found");
  const cwd = process.cwd();
  const prompt = await readFile(input.promptPath, "utf8");
  if (!prompt.trim()) throw new Error("Review prompt file is empty");
  signal.throwIfAborted();
  const daemon = await startDaemon(
    {
      execPath,
      download: false,
      apiKey: env.FACTORY_API_KEY,
      // SDK launch env overlays the parent; explicitly remove withheld variables.
      env: {
        ...Object.fromEntries(
          Object.keys(process.env).map((k) => [k, undefined]),
        ),
        ...env,
      },
    },
    { cwd, abortSignal: signal, unattended: true },
  );

  const failures: string[] = [];
  async function cleanup(stage: string, fn: () => void | Promise<unknown>) {
    try {
      await fn();
    } catch {
      failures.push(stage);
    }
  }
  let result: DroidResultMessage | undefined;
  let message: string | undefined;
  let code: DroidErrorCode | undefined;
  let creating = true;
  try {
    const session = await daemon.sessions.create({
      cwd,
      abortSignal: signal,
      interactionMode: DroidInteractionMode.Auto,
      autonomyLevel: AutonomyLevel.Low,
      skipPermissionsUnsafe: true,
      autoRejectPermissionRequests: true,
      ...options,
    });
    creating = false;
    try {
      console.log(`Detected Droid session: ${session.id}`);
      ({ result, code, message } = await streamReview(
        session,
        prompt,
        input,
        cleanup,
      ));
    } finally {
      await cleanup("close", () => session.close());
    }
  } catch (error) {
    if (!(error instanceof JsonRpcRequestError)) throw error;
    code = refusalCode(error, creating);
    message = code ? String(error) : error.error.message;
  } finally {
    await cleanup("disconnect", () => daemon.disconnect());
    await cleanup("exit", () => daemon.exited);
    if (failures.length)
      console.error(`Droid SDK cleanup unconfirmed: ${failures.join(", ")}`);
  }
  signal.throwIfAborted();
  return { result, code, message, cleanupFailed: failures.length > 0 };
}
