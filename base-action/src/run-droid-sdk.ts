import {
  AgentTurnCompletionReason as Reason,
  AutonomyLevel,
  DroidErrorType,
  DroidInteractionMode,
  type DroidResultMessage,
  type DroidSession,
  JsonRpcRequestError,
  type ReasoningEffort,
  startDaemon,
  ToolConfirmationOutcome,
} from "@factory/droid-sdk/node";
import { mkdir, readFile, writeFile } from "fs/promises";
import { homedir } from "os";
import { join } from "path";
import type { AttemptOutcome, ReviewSessionOptions } from "./run-droid";
import { parseDroidErrorCode, type DroidErrorCode } from "./utils/error-codes";

// Keyed by wire value: the last two are newer than some SDK typings.
const REASON_CODES = new Map<string, DroidErrorCode>([
  ["model_usage_exhausted", "usage_limit"],
  ["model_rate_limited", "rate_limit"],
  ["model_authentication_failed", "auth_error"],
  ["permission_rejected", "permission_denied"],
  ["cancelled", "aborted"],
  ["model_policy_blocked", "model_policy_blocked"],
  ["model_invalid", "invalid_model"],
]);

type ReviewAttempt = {
  /** What the producer chose, after the runner's retry rewrites. */
  session: ReviewSessionOptions;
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

// Exec asks for no reasoning summaries. Subagents read the user settings
// file, not a runtime one, so the key is merged there.
async function omitReasoningSummary(home: string) {
  const dir = join(home, ".factory");
  const path = join(dir, "settings.json");
  try {
    const text = await readFile(path, "utf8").catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return "";
    });
    const settings: unknown = JSON.parse(text.trim() || "{}");
    if (!settings || typeof settings !== "object" || Array.isArray(settings))
      throw new Error("not an object");
    if (
      "omitReasoningSummary" in settings &&
      settings.omitReasoningSummary === true
    )
      return;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(
      path,
      JSON.stringify({ ...settings, omitReasoningSummary: true }, null, 2),
      { mode: 0o600 },
    );
  } catch {
    // The CLI also accepts comments; a file this cannot parse is left alone.
    // No error text: it can quote the file, which can hold credentials.
    console.warn(`Reasoning summaries stay on: could not update ${path}`);
  }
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
    // The turn's reason outranks a live timeout.
    code = REASON_CODES.get(result.completionReason) ?? code;
    // Exec's wording; its autonomy guidance never reaches SDK clients.
    if (result.completionReason === Reason.PermissionRejected)
      message ||= "Exec ended early: insufficient permission to proceed.";
    return {
      exitCode: 1,
      errorCode: code,
      message: message || result.error?.message || result.completionReason,
      // Exec starts the review again after a refused operation.
      retryable: !(
        (result.interrupted &&
          result.completionReason !== Reason.PermissionRejected) ||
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
    const { env, session: chosen } = input;
    // A review never runs with the default tool set.
    if (!chosen.restrictToolIds?.length)
      throw new Error("Review tool list is missing");
    const cwd = process.cwd();
    const execPath = Bun.which(input.executable, { PATH: env.PATH });
    if (!execPath) throw new Error("Selected Droid executable not found");
    const prompt = await readFile(input.promptPath, "utf8");
    await omitReasoningSummary(env.HOME || homedir());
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
          restrictToolIds: chosen.restrictToolIds,
          // The CLI refuses a tool it does not know, as it does for exec's flags.
          refuseUnknownToolIds: true,
          modelId: chosen.modelId,
          // The CLI decides which efforts exist, as it does for exec's flag.
          reasoningEffort: chosen.reasoningEffort as
            | ReasoningEffort
            | undefined,
          // Exec waits for the MCP catalog whenever a tool flag is given.
          blockOnStartupLoad: true,
          tags: [{ name: "exec" }, ...chosen.tags],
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
