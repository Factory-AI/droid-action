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
import { homedir } from "os";
import { resolve } from "path";
import type { AttemptOutcome } from "./run-droid";
import { parseDroidErrorCode, type DroidErrorCode } from "./utils/error-codes";

type ReviewAttempt = {
  /** The review's `droid exec` flags, after the runner's retry rewrites. */
  args: string[];
  executable: string;
  env: Record<string, string>;
  promptPath: string;
  onAssistant?: (id: string) => Error | undefined;
  onOutput?: (event: unknown) => void;
};

type ReviewOutcome = AttemptOutcome & {
  /** Absent when the attempt ended without a turn result. */
  result?: DroidResultMessage;
};

/**
 * Maps the `droid exec` flags a review carries to session options. A flag
 * with no mapping fails the review instead of being dropped.
 */
async function sessionOptions(args: string[]) {
  const tools: string[] = [];
  const added: string[] = [];
  const ceiling: string[] = [];
  const tags: { name: string; metadata?: Record<string, string> }[] = [
    { name: "exec" },
  ];
  const env: Record<string, string> = {};
  let settings:
    | { telemetry?: { enabled: false }; cloudSessionSync?: false }
    | undefined;
  let cwd = process.cwd();
  let modelId: string | undefined;
  let reasoningEffort: ReasoningEffort | undefined;
  let specModeReasoningEffort: ReasoningEffort | undefined;
  let disableBuiltinSkills: true | undefined;
  let runtimeSettingsPath: string | undefined;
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
    const list = () =>
      value()
        .split(/[\s,]+/)
        .filter(Boolean);
    const effort = () => {
      const level = value();
      const found = Object.values(ReasoningEffort).find((e) => e === level);
      if (!found) throw new Error("Invalid review reasoning effort");
      return found;
    };
    // Exec reads a path from the launch directory, with a leading ~ as home.
    const path = () =>
      resolve(
        value()
          .trim()
          .replace(/^~(?=\/|$)/, homedir()),
      );
    switch (flag) {
      case "--enabled-tools":
        tools.push(...list());
        break;
      case "--additional-tools":
        added.push(...list());
        break;
      case "--restrict-tools":
        ceiling.push(...list());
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
      case "-r":
        reasoningEffort = effort();
        break;
      case "--spec-reasoning-effort":
        specModeReasoningEffort = effort();
        break;
      case "--append-system-prompt":
        append = value();
        break;
      case "--append-system-prompt-file":
        appendFile = value();
        break;
      case "--disable-builtin-skills":
        disableBuiltinSkills = true;
        break;
      case "--settings":
        runtimeSettingsPath = path();
        break;
      case "--cwd":
        cwd = path();
        break;
      // Exec sets the same variables for these two flags.
      case "--require-folder-trust":
        env.FACTORY_REQUIRE_FOLDER_TRUST = "1";
        break;
      case "--trust-folder":
        env.FACTORY_TRUST_FOLDER = "1";
        break;
      case "--no-telemetry":
        settings = { ...settings, telemetry: { enabled: false } };
        break;
      case "--no-cloud-sync":
        settings = { ...settings, cloudSessionSync: false };
        break;
      default:
        throw new Error(
          `Unsupported review argument for the Droid SDK: ${flag ?? "positional value"}`,
        );
    }
  }
  // A review never runs with the default tool set.
  if (!tools.length) throw new Error("Review tool list is missing");
  if (ceiling.length && tools.some((tool) => !ceiling.includes(tool)))
    throw new Error(
      "Invalid flags: every legacy --enabled-tools entry must also appear in --restrict-tools.",
    );
  // Exec keeps Task callable under --skip-permissions-unsafe, listed or not,
  // then drops whatever --restrict-tools leaves out.
  const restrictToolIds = [...new Set([...tools, ...added, "Task"])].filter(
    (tool) => !ceiling.length || ceiling.includes(tool),
  );
  const appended = [
    appendFile && (await readFile(appendFile, "utf8")).trim(),
    append,
  ]
    .filter(Boolean)
    .join("\n\n");
  return {
    cwd,
    env,
    settings,
    modelId,
    reasoningEffort,
    specModeReasoningEffort,
    disableBuiltinSkills,
    runtimeSettingsPath,
    ...(appended && {
      systemPrompt: {
        type: "preset",
        preset: "droid",
        append: appended,
      } as const,
    }),
    restrictToolIds,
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
): Promise<Omit<ReviewOutcome, "sessionId">> {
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
      return {
        exitCode: 0,
        errorCode: undefined,
        message: undefined,
        retryable: true,
        result,
      };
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
      exitCode: 1,
      errorCode: code,
      message: message || result.error?.message || result.completionReason,
      // Exec starts the review again after a refused operation.
      retryable: !(
        (result.interrupted && code !== "permission_denied") ||
        result.completionReason === Reason.ProcessExit
      ),
      result,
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
  let sessionId: string | undefined;
  // Nothing has run until the prompt is dispatched.
  let dispatched = false;
  // A droid that may still be running rules out another attempt, but does not
  // change what the review itself reported.
  let stopped = true;
  const shutDown = async (step: () => Promise<unknown>) => {
    try {
      await step();
    } catch (error) {
      stopped = false;
      console.warn(`Droid did not shut down cleanly: ${error}`);
    }
  };
  const settle = async (): Promise<ReviewOutcome> => {
    const { env } = input;
    const {
      cwd,
      env: flagEnv,
      settings,
      ...options
    } = await sessionOptions(input.args);
    const execPath = Bun.which(input.executable, { PATH: env.PATH });
    if (!execPath) throw new Error("Selected Droid executable not found");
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
          ...flagEnv,
          // A fresh login-shell probe can replace the runner's prepared PATH.
          FACTORY_SHELL_ENV_FROM_PARENT: "1",
        },
        // Exec's --no-telemetry and --no-cloud-sync.
        ...(settings && { settings }),
      },
      { cwd },
    ).catch((error) => {
      // The SDK ends a droid that failed to start on its own time; only one
      // it reports as exited is known to be gone.
      stopped = /exited before it was ready/.test(String(error));
      throw error;
    });
    try {
      let session: DroidSession;
      try {
        session = await daemon.sessions.create({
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
      } catch (error) {
        if (!(error instanceof JsonRpcRequestError)) throw error;
        return {
          exitCode: 1,
          errorCode: refusalCode(error),
          message: String(error),
          sessionId,
          retryable: true,
        };
      }
      sessionId = session.id;
      try {
        console.log(`Detected Droid session: ${sessionId}`);
        dispatched = true;
        return { ...(await streamReview(session, prompt, input)), sessionId };
      } finally {
        await shutDown(() => session.close());
      }
    } finally {
      // The next attempt must not start while this droid still runs.
      daemon.disconnect();
      await shutDown(async () => {
        if (!("exited" in daemon))
          throw new Error("this Droid SDK does not report when droid exits");
        await daemon.exited;
      });
    }
  };
  const outcome = await settle().catch(
    (error): ReviewOutcome => ({
      exitCode: 1,
      errorCode:
        error && typeof error === "object" && "errorCode" in error
          ? parseDroidErrorCode(error.errorCode)
          : undefined,
      message: error instanceof Error ? error.message : String(error),
      sessionId,
      retryable: !dispatched,
    }),
  );
  return stopped ? outcome : { ...outcome, retryable: false };
}
