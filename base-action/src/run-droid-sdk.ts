import {
  AgentTurnCompletionReason as Reason,
  AutonomyLevel,
  DroidErrorType,
  DroidInteractionMode,
  type DroidResultMessage,
  type DroidSession,
  JsonRpcRequestError,
  ReasoningEffort,
  startDaemon,
  ToolConfirmationOutcome,
} from "@factory/droid-sdk/node";
import { readFile } from "fs/promises";
import type { DroidErrorCode } from "./utils/error-codes";

type ReviewAttempt = {
  /** The review's `droid exec` flags, after the runner's retry rewrites. */
  args: string[];
  executable: string;
  env: Record<string, string>;
  promptPath: string;
  onAssistant?: (id: string) => Error | undefined;
  onOutput?: (event: unknown) => void;
};

type ReviewOutcome = {
  result?: DroidResultMessage;
  code?: DroidErrorCode;
  message?: string;
};

/**
 * Maps the `droid exec` flags a review carries to session options. A flag
 * with no mapping fails the review instead of being dropped.
 */
async function sessionOptions(args: string[]) {
  const tools: string[] = [];
  const tags: { name: string; metadata?: Record<string, string> }[] = [
    { name: "exec" },
  ];
  let modelId: string | undefined;
  let reasoningEffort: ReasoningEffort | undefined;
  let append: string | undefined;
  let appendFile: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const match = /^(--[a-z-]+)(?:=(.*))?$|^(-[mr])(.*)$/s.exec(args[i]!);
    const flag = match?.[1] ?? match?.[3];
    const value = () => {
      const text = match?.[2]?.trim() ?? (match?.[4] || args[++i]);
      if (!text?.trim() || text.startsWith("-"))
        throw new Error(`Missing value for review argument ${flag}`);
      return text;
    };
    switch (flag) {
      case "--enabled-tools":
        tools.push(
          ...value()
            .split(/[\s,]+/)
            .filter(Boolean),
        );
        break;
      case "--tag": {
        const spec = value().trim();
        tags.push(spec.startsWith("{") ? JSON.parse(spec) : { name: spec });
        break;
      }
      case "--model":
      case "-m":
        modelId = value();
        break;
      case "--reasoning-effort":
      case "-r": {
        const level = value();
        reasoningEffort = Object.values(ReasoningEffort).find(
          (effort) => effort === level,
        );
        if (!reasoningEffort)
          throw new Error("Invalid review reasoning effort");
        break;
      }
      case "--append-system-prompt":
        append = value();
        break;
      case "--append-system-prompt-file":
        appendFile = value();
        break;
      default:
        throw new Error(
          `Unsupported review argument for the Droid SDK: ${flag ?? "positional value"}`,
        );
    }
  }
  // A review never runs with the default tool set.
  if (!tools.length) throw new Error("Review tool list is missing");
  const appended = [
    appendFile && (await readFile(appendFile, "utf8")).trim(),
    append,
  ]
    .filter(Boolean)
    .join("\n\n");
  return {
    modelId,
    reasoningEffort,
    ...(appended && {
      systemPrompt: {
        type: "preset",
        preset: "droid",
        append: appended,
      } as const,
    }),
    // Exec keeps Task callable under --skip-permissions-unsafe, listed or not.
    restrictToolIds: [...new Set([...tools, "Task"])],
    // Exec waits for the MCP catalog whenever a tool flag is given.
    blockOnStartupLoad: true,
    tags,
  };
}

function refusalCode(error: JsonRpcRequestError): DroidErrorCode {
  const { data } = error.error;
  if (data && typeof data === "object" && "reason" in data) {
    if (data.reason === "model_unavailable") return "invalid_model";
    if (data.reason === "policy_blocked") return "model_policy_blocked";
  }
  throw error;
}

async function streamReview(
  session: DroidSession,
  prompt: string,
  input: ReviewAttempt,
): Promise<ReviewOutcome> {
  const cap = new AbortController();
  const abortSignal = cap.signal;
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
      // The SDK result only retains the first error.
      if (event.type === "error") {
        if (event.errorType === DroidErrorType.TIMEOUT_ERROR) code = "timeout";
        if (event.message.trim()) message = event.message;
      }
      if (event.type === "result") result = event;
      else input.onOutput?.(event);
    }
    abortSignal.throwIfAborted();
    if (!result) throw new Error("Review stream ended without a result");
    if (result.success) {
      try {
        await session.waitForBackgroundWork({ abortSignal });
      } finally {
        // The SDK interrupts an aborted stream, but not an aborted background wait.
        if (abortSignal.aborted) await session.interrupt();
      }
      return { result };
    }
    // Displayable 402s and interruptions can finish without a live error.
    if (result.completionReason === Reason.ModelUsageExhausted)
      code = "usage_limit";
    if (result.completionReason === Reason.ModelRateLimited)
      code = "rate_limit";
    if (result.completionReason === Reason.ModelAuthenticationFailed)
      code = "auth_error";
    if (result.completionReason === Reason.PermissionRejected) {
      code = "permission_denied";
      // Exec's wording; its autonomy guidance never reaches SDK clients.
      message ||= "Exec ended early: insufficient permission to proceed.";
    }
    if (result.completionReason === Reason.Cancelled) code = "aborted";
    return {
      result,
      code,
      message: message || result.error?.message || result.completionReason,
    };
  } finally {
    unsubscribe();
    // The turn cap outranks whatever the aborted stream reported.
    abortSignal.throwIfAborted();
  }
}

export async function runReviewSdkAttempt(
  input: ReviewAttempt,
): Promise<ReviewOutcome> {
  const { env } = input;
  const options = await sessionOptions(input.args);
  const execPath = Bun.which(input.executable, { PATH: env.PATH });
  if (!execPath) throw new Error("Selected Droid executable not found");
  const cwd = process.cwd();
  const prompt = await readFile(input.promptPath, "utf8");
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
        // A fresh login-shell probe can replace the runner's prepared PATH.
        FACTORY_SHELL_ENV_FROM_PARENT: "1",
      },
    },
    { cwd },
  );
  try {
    const session = await daemon.sessions.create({
      cwd,
      // Avoid an extra model request for automatic session naming.
      title: "Code Review",
      interactionMode: DroidInteractionMode.Auto,
      autonomyLevel: AutonomyLevel.Low,
      skipPermissionsUnsafe: true,
      // Exec ends the review at the first operation it may not run.
      permissionHandler: () => ToolConfirmationOutcome.Cancel,
      ...options,
    });
    try {
      console.log(`Detected Droid session: ${session.id}`);
      return await streamReview(session, prompt, input);
    } finally {
      await session.close();
    }
  } catch (error) {
    if (!(error instanceof JsonRpcRequestError)) throw error;
    return { code: refusalCode(error), message: String(error) };
  } finally {
    // The next attempt must not start while this droid still runs.
    daemon.disconnect();
    await daemon.exited;
  }
}
