import * as core from "@actions/core";
import { exec, spawn } from "child_process";
import { promisify } from "util";
import { rm, stat } from "fs/promises";
import { parse as parseShellArgs } from "shell-quote";
import { retryWithBackoff } from "./utils/retry";
import {
  condenseInvalidModelError,
  describeModelFallback,
  getLegacyTierAliasModel,
  getModelArg,
  isInvalidModelError,
  isModelPolicyError,
  replaceModelArg,
  stripModelArgs,
} from "./utils/model-policy-error";
import { parseDroidErrorCode, type DroidErrorCode } from "./utils/error-codes";
import {
  describeUsageLimitError,
  isUsageLimitError,
} from "./utils/usage-limit-error";
import { redactCredentials } from "./utils/redact-credentials";

const execAsync = promisify(exec);

// Variables Droid has no use for. The OIDC pair mints identity tokens for this
// workflow, the runtime tokens reach the Actions cache and artifact services,
// the file-command paths set environment variables, PATH entries and outputs
// for later steps, and INPUT_* repeats this step's inputs, MCP server tokens
// included. Withholding them keeps them out of anything Droid or a tool prints.
// It is not a sandbox: Droid runs as the same user and can still read the
// environment of the processes that started it.
const WITHHELD_ENV_NAMES = new Set([
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_URL",
  "ACTIONS_RUNTIME_TOKEN",
  "ACTIONS_RUNTIME_URL",
  "ACTIONS_CACHE_URL",
  "ACTIONS_RESULTS_URL",
  "GITHUB_ENV",
  "GITHUB_PATH",
  "GITHUB_OUTPUT",
  "GITHUB_STATE",
  "GITHUB_STEP_SUMMARY",
  "OVERRIDE_GITHUB_TOKEN",
  "DEFAULT_WORKFLOW_TOKEN",
  "WORKFLOW_GITHUB_TOKEN",
]);

export function buildDroidEnv(
  base: NodeJS.ProcessEnv,
  extra: Record<string, string>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) {
    if (
      value === undefined ||
      WITHHELD_ENV_NAMES.has(name) ||
      name.startsWith("INPUT_") ||
      name.startsWith("COMMAND_")
    ) {
      continue;
    }
    env[name] = value;
  }
  return { ...env, ...extra };
}

/**
 * Removes MCP servers this run registered. `droid mcp add` stores each
 * server's env, GitHub token included, in its config directory's mcp.json,
 * where a later Droid run in the same job (the validator) would otherwise
 * start them again and could read the token.
 */
async function unregisterMcpServers(names: readonly string[]): Promise<void> {
  for (const name of names) {
    try {
      await execAsync(`droid mcp remove ${name}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(
        `Could not remove MCP server ${name}: ${redactEnvSecrets(message)}`,
      );
    }
  }
}

/** Redact inline `--env KEY=value` secrets before logging a command string. */
function redactEnvSecrets(text: string): string {
  return text.replace(/--env\s+(\S+?)=\S+/g, "--env $1=***");
}

const BASE_ARGS = [
  "exec",
  "--output-format",
  "stream-json",
  "--skip-permissions-unsafe",
];

/**
 * Sanitizes JSON output to remove sensitive information when full output is disabled
 * Returns a safe summary message or null if the message should be completely suppressed
 */
function sanitizeJsonOutput(
  jsonObj: any,
  showFullOutput: boolean,
): string | null {
  if (showFullOutput) {
    // Full output is the raw transcript, tool output included, and the job
    // log is public on public repositories.
    return redactCredentials(JSON.stringify(jsonObj, null, 2));
  }

  // In non-full-output mode, provide minimal safe output
  const type = jsonObj.type;
  const subtype = jsonObj.subtype;

  // System initialization - safe to show
  if (type === "system" && subtype === "init") {
    return JSON.stringify(
      {
        type: "system",
        subtype: "init",
        message: "Droid Exec initialized",
        model: jsonObj.model || "unknown",
      },
      null,
      2,
    );
  }

  // Result messages - Always show the final result
  if (type === "result") {
    // These messages contain the final result and should always be visible
    return JSON.stringify(
      {
        type: "result",
        subtype: jsonObj.subtype,
        is_error: jsonObj.is_error,
        ...(jsonObj.error_code ? { error_code: jsonObj.error_code } : {}),
        duration_ms: jsonObj.duration_ms,
        num_turns: jsonObj.num_turns,
        total_cost_usd: jsonObj.total_cost_usd,
        permission_denials: jsonObj.permission_denials,
      },
      null,
      2,
    );
  }

  // For any other message types, suppress completely in non-full-output mode
  return null;
}

/** What a review's producer chooses for its session, under the SDK's own option names. */
export type ReviewSessionOptions = {
  restrictToolIds: string[];
  tags: { name: string; metadata?: Record<string, string> }[];
  modelId?: string;
  reasoningEffort?: string;
};

/** How Droid is started. One run uses one launcher for every attempt. */
export type DroidLaunch =
  | { kind: "exec" }
  /** `droid exec` in a fix or question command's own CLI profile. */
  | { kind: "profile"; cwd: string; env: Record<string, string> }
  /** The review through the Droid SDK instead of spawning `droid exec`. */
  | { kind: "sdk"; session: ReviewSessionOptions };

export type DroidOptions = {
  /** Defaults to exec. */
  launch?: DroidLaunch;
  droidArgs?: string;
  reasoningEffort?: string;
  pathToDroidExecutable?: string;
  allowedTools?: string;
  disallowedTools?: string;
  /**
   * Upper bound on assistant turns before the run is aborted. Enforced here
   * by watching the stream-json output, since `droid exec` has no turn limit
   * of its own. Empty disables the cap.
   */
  maxTurns?: string;
  mcpTools?: string;
  systemPrompt?: string;
  appendSystemPrompt?: string;
  showFullOutput?: string;
  singlePassOutput?: string;
};

export class IsolatedDroidError extends Error {
  constructor(
    message: string,
    readonly exitCode: number,
    readonly errorCode?: DroidErrorCode,
  ) {
    super(message);
    this.name = "IsolatedDroidError";
  }
}

/** What one launch of Droid reports, whichever launcher ran it. */
export type AttemptOutcome = {
  exitCode: number;
  errorCode: DroidErrorCode | undefined;
  message: string | undefined;
  sessionId: string | undefined;
  /** False when another attempt could repeat work that already ran. */
  retryable: boolean;
};

type PreparedConfig = {
  droidArgs: string[];
  promptPath: string;
  env: Record<string, string>;
};

export function parseMaxTurns(value: string | undefined): number | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(
      `max_turns must be a positive integer, got ${JSON.stringify(value)}`,
    );
  }
  return parsed;
}

/**
 * Counts assistant turns in `droid exec --output-format stream-json` output.
 *
 * One assistant turn fans out into several events (`reasoning`, `message`,
 * `tool_call`) that share the assistant message id (`messageId` on
 * tool_call, `id` on the others), so turns are counted as distinct ids.
 * Subagents run as separate processes and never appear on this stream, so
 * the count covers the root session only.
 */
export function createTurnCounter() {
  const seen = new Set<string>();
  return {
    get count() {
      return seen.size;
    },
    /** Returns the turn count after observing `event`. */
    observe(event: unknown): number {
      if (typeof event !== "object" || event === null) return seen.size;
      const e = event as Record<string, unknown>;
      let id: unknown;
      if (e.type === "tool_call") {
        id = e.messageId;
      } else if (
        (e.type === "message" && e.role === "assistant") ||
        e.type === "reasoning"
      ) {
        id = e.id;
      }
      if (typeof id === "string" && id) {
        seen.add(id);
      }
      return seen.size;
    },
  };
}

export class MaxTurnsExceededError extends Error {
  readonly errorCode: DroidErrorCode = "max_turns_exceeded";

  constructor(
    public readonly maxTurns: number,
    name = "Droid Exec",
  ) {
    super(
      `${name} exceeded the maximum of ${maxTurns} turns and was stopped. ` +
        "This usually means the agent got stuck in a loop.",
    );
    this.name = "MaxTurnsExceededError";
  }
}

/**
 * The organization's usage limit (or a BYOK provider's balance) is exhausted.
 * Limits reset on a 5-hour/weekly/monthly schedule, so re-running within
 * seconds cannot succeed; each retry only opens another failed session.
 */
export class UsageLimitError extends Error {
  readonly errorCode: DroidErrorCode = "usage_limit";

  constructor(detail: string) {
    super(
      `Droid could not run because a usage limit was reached: ${redactCredentials(detail)}`,
    );
    this.name = "UsageLimitError";
  }
}

export function prepareRunConfig(
  promptPath: string,
  options: DroidOptions,
): PreparedConfig {
  const droidArgs = [...BASE_ARGS];

  // Add reasoning effort only when explicitly requested
  if (options.reasoningEffort?.trim()) {
    droidArgs.push("--reasoning-effort", options.reasoningEffort.trim());
  }

  // Parse and add user's custom Droid arguments
  if (options.droidArgs?.trim()) {
    const parsed = parseShellArgs(options.droidArgs);
    let customArgs: string[] = [];
    for (const entry of parsed) {
      if (typeof entry === "string") {
        customArgs.push(entry);
      } else if (
        entry &&
        typeof entry === "object" &&
        "op" in entry &&
        entry.op === "glob" &&
        typeof entry.pattern === "string"
      ) {
        customArgs.push(entry.pattern);
      }
    }
    if (options.singlePassOutput) {
      // Single-pass relies on stream-json result events to surface exit-0
      // errors, so strip caller output-format overrides here as defense in
      // depth alongside argument preparation.
      const filtered: string[] = [];
      for (let i = 0; i < customArgs.length; i++) {
        const token = customArgs[i]!;
        if (token === "-o" || token === "--output-format") {
          if (
            i + 1 < customArgs.length &&
            !customArgs[i + 1]!.startsWith("-")
          ) {
            i += 1;
          }
          continue;
        }
        if (
          token.startsWith("--output-format=") ||
          (token.startsWith("-o") &&
            token.length > 2 &&
            !token.startsWith("--"))
        ) {
          continue;
        }
        filtered.push(token);
      }
      customArgs = filtered;
    }
    droidArgs.push(...customArgs);
  }

  droidArgs.push("-f", promptPath);

  const customEnv: Record<string, string> = {};

  if (process.env.INPUT_ACTION_INPUTS_PRESENT) {
    customEnv.GITHUB_ACTION_INPUTS = process.env.INPUT_ACTION_INPUTS_PRESENT;
  }

  return {
    droidArgs,
    promptPath,
    env: customEnv,
  };
}

export async function runDroid(promptPath: string, options: DroidOptions) {
  const launch: DroidLaunch = options.launch ?? { kind: "exec" };
  // What logs and error messages call the running droid.
  const name = launch.kind === "sdk" ? "Droid" : "Droid Exec";
  const registeredMcpServers: string[] = [];
  // If MCP tools config is provided, register servers via `droid mcp add` before running exec
  if (options.mcpTools && options.mcpTools.trim()) {
    try {
      const cfg = JSON.parse(options.mcpTools);
      const servers = cfg?.mcpServers || {};
      const serverNames = Object.keys(servers);

      if (serverNames.length > 0) {
        console.log(
          `Registering ${serverNames.length} MCP servers: ${serverNames.join(", ")}`,
        );

        for (const [name, def] of Object.entries<any>(servers)) {
          const cmd = [def.command, ...(def.args || [])]
            .filter(Boolean)
            .join(" ");

          // Build env flags
          const envFlags = Object.entries(def.env || {})
            .map(([k, v]) => `--env ${k}=${String(v)}`)
            .join(" ");

          const addCmd = `droid mcp add ${name} "${cmd}" ${envFlags}`.trim();

          try {
            await retryWithBackoff(
              async () => {
                // Remove existing server if present (ignore errors) before each attempt
                try {
                  await execAsync(`droid mcp remove ${name}`);
                } catch (_) {
                  // Ignore - server might not exist
                }
                try {
                  await execAsync(addCmd, { env: { ...process.env } });
                } catch (err) {
                  // Redact inline --env secrets before they reach any log or rethrow.
                  const message =
                    err instanceof Error ? err.message : String(err);
                  throw new Error(redactEnvSecrets(message));
                }
              },
              { maxAttempts: 3, initialDelayMs: 2000, maxDelayMs: 10000 },
            );
            registeredMcpServers.push(name);
            console.log(`  ✓ Registered MCP server: ${name}`);
          } catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            console.error(
              `  ✗ Failed to register MCP server ${name}:`,
              message,
            );
            throw new Error(message);
          }
        }
      }
    } catch (e) {
      console.error("Failed to register MCP servers:", e);
      await unregisterMcpServers(registeredMcpServers);
      // Don't continue without MCP if we were expecting it
      throw new Error(`MCP server registration failed: ${e}`);
    }
  }

  const config = prepareRunConfig(promptPath, options);

  // Log prompt file size
  let promptSize = "unknown";
  try {
    const stats = await stat(config.promptPath);
    promptSize = stats.size.toString();
  } catch (e) {
    // Ignore error
  }

  console.log(`Prompt file size: ${promptSize} bytes`);

  // Log custom environment variables if any
  const customEnvKeys = Object.keys(config.env).filter(
    (key) => key !== "DROID_ACTION_INPUTS_PRESENT",
  );
  if (customEnvKeys.length > 0) {
    console.log(`Custom environment variables: ${customEnvKeys.join(", ")}`);
  }

  // Log custom arguments if any
  if (options.droidArgs && options.droidArgs.trim() !== "") {
    console.log(`Custom Droid arguments: ${options.droidArgs}`);

    // Check for deprecated MCP tool naming
    const enabledToolsMatch = options.droidArgs.match(
      /--enabled-tools\s+["\']?([^"\']+)["\']?/,
    );
    if (enabledToolsMatch && enabledToolsMatch[1]) {
      const tools = enabledToolsMatch[1].split(",").map((t) => t.trim());
      const oldStyleTools = tools.filter((t) => t.startsWith("mcp__"));

      if (oldStyleTools.length > 0) {
        console.warn(
          `Warning: Found ${oldStyleTools.length} tools with deprecated mcp__ prefix. Update to new pattern (e.g., github_comment___update_droid_comment)`,
        );
      }
    }
  }

  // Output to console
  console.log(`Running ${name} with prompt from file: ${config.promptPath}`);
  if (launch.kind !== "sdk")
    console.log(`Full command: droid ${config.droidArgs.join(" ")}`);

  // Use custom executable path if provided, otherwise default to "droid"
  const droidExecutable = options.pathToDroidExecutable || "droid";

  // Determine if full output should be shown
  // Show full output if explicitly set to "true" OR if GitHub Actions debug mode is enabled
  const isDebugMode = process.env.ACTIONS_STEP_DEBUG === "true";
  let showFullOutput = options.showFullOutput === "true" || isDebugMode;

  if (isDebugMode && options.showFullOutput !== "false") {
    console.log("Debug mode detected - showing full output");
    showFullOutput = true;
  } else if (!showFullOutput) {
    console.log(`Running ${name} (full output hidden for security)...`);
    console.log(
      "Rerun in debug mode or enable `show_full_output: true` in your workflow file for full output.",
    );
  }

  const maxTurns = parseMaxTurns(options.maxTurns);
  if (maxTurns !== null) {
    console.log(`Turn limit: ${maxTurns}`);
  }

  // Run Droid Exec with retry for transient failures. Uses the shared
  // retryWithBackoff so backoff timing lives in one place (3 total attempts,
  // 5s then 10s delays).
  let lastExitCode = 1;
  let stopReview = false;
  let currentDroidArgs = config.droidArgs;
  // An SDK session has no argv; the retries below rewrite its options instead.
  let session = launch.kind === "sdk" ? launch.session : undefined;
  const requestedModel = session
    ? session.modelId
    : getModelArg(config.droidArgs);
  let modelArgsStripped = false;
  type ResultEvent = {
    is_error?: boolean;
    result?: string;
  };
  let lastResultEvent: ResultEvent | null = null;
  // Fast client-side failures (e.g. an invalid --model value) print to
  // stderr and exit before any stream-json result event is emitted, so keep
  // a bounded tail of stderr as an error-message fallback.
  const STDERR_TAIL_LIMIT = 1500;
  let stderrTail = "";
  // The CLI names a rejected --model on the first line of stderr, before a
  // list of available models that can outgrow the tail.
  let invalidModelSeen = false;
  // In stream-json mode a fatal agent-loop error (402 usage limit, 403 model
  // policy, provider outage) is reported as
  // `{type:"error",source:"agent_loop",message,error_code?}` before the
  // process exits non-zero; there is no result event carrying it.
  let lastAgentLoopError: string | null = null;
  let lastSessionId: string | undefined;
  let lastCliError: string | null = null;
  let lastErrorCode: DroidErrorCode | undefined;
  let lastMessage: string | undefined;
  // Indirection defeats TS control-flow narrowing: the variables are only
  // assigned inside stream handler closures, so direct reads after the
  // retry loop would otherwise be narrowed to their initial values.
  const getLastResultEvent = (): ResultEvent | null => lastResultEvent;
  const getStderrTail = (): string => stderrTail;
  const getInvalidModelSeen = (): boolean => invalidModelSeen;
  const getLastAgentLoopError = (): string | null => lastAgentLoopError;
  const getLastSessionId = (): string | undefined => lastSessionId;
  const getLastCliError = (): string | null => lastCliError;
  const getLastErrorCode = (): DroidErrorCode | undefined => lastErrorCode;
  const getLastMessage = (): string | undefined => lastMessage;

  const runDroidOnce = async (): Promise<AttemptOutcome> => {
    if (options.singlePassOutput) {
      await rm(options.singlePassOutput, { force: true });
    }
    lastResultEvent = null;
    stderrTail = "";
    invalidModelSeen = false;
    lastAgentLoopError = null;
    lastSessionId = undefined;
    lastCliError = null;
    lastErrorCode = undefined;
    lastMessage = undefined;
    const turns = createTurnCounter();
    if (session) {
      const { runReviewSdkAttempt } = await import("./run-droid-sdk");
      const { result, ...outcome } = await runReviewSdkAttempt({
        session,
        executable: droidExecutable,
        promptPath,
        env: buildDroidEnv(process.env, config.env),
        onAssistant:
          maxTurns === null
            ? undefined
            : (id) =>
                turns.observe({ type: "message", role: "assistant", id }) >
                maxTurns
                  ? new MaxTurnsExceededError(maxTurns, name)
                  : undefined,
        onOutput: showFullOutput
          ? (event) => console.log(sanitizeJsonOutput(event, true))
          : undefined,
      });
      if (result) {
        const { message } = outcome;
        // Exec reports a prompt veto as a CLI diagnostic, not an agent-loop usage error.
        lastAgentLoopError =
          result.completionReason === "prompt_rejected"
            ? null
            : (message ?? null);
        lastResultEvent = { is_error: !result.success, result: message };
        console.log(
          sanitizeJsonOutput(
            {
              ...lastResultEvent,
              type: "result",
              subtype: result.subtype,
              duration_ms: result.durationMs,
              num_turns: result.turnCount,
              error_code: outcome.errorCode,
              ...(showFullOutput && { result: message ?? result.text }),
            },
            showFullOutput,
          ),
        );
      }
      return outcome;
    }
    let turnLimitHit = false;
    const droidProcess = spawn(droidExecutable, currentDroidArgs, {
      stdio: ["ignore", "pipe", "pipe"],
      env:
        launch.kind === "profile"
          ? launch.env
          : buildDroidEnv(process.env, config.env),
      ...(launch.kind === "profile" ? { cwd: launch.cwd } : {}),
    });

    const stopForTurnLimit = () => {
      if (turnLimitHit) return;
      turnLimitHit = true;
      console.error(
        `Droid Exec reached the turn limit (${maxTurns}); stopping the process`,
      );
      droidProcess.kill("SIGTERM");
      // Give the CLI a moment to flush and exit cleanly before forcing it.
      const forceKill = setTimeout(() => {
        if (droidProcess.exitCode === null) {
          droidProcess.kill("SIGKILL");
        }
      }, 5000);
      forceKill.unref();
    };

    const writeStderr = (chunk: string): void => {
      const text = redactCredentials(chunk);
      process.stderr.write(text);
      stderrTail = (stderrTail + text).slice(-STDERR_TAIL_LIMIT);
      invalidModelSeen ||= isInvalidModelError(text);
    };
    // Redact whole lines so a credential split across two chunks still matches.
    let stderrBuffer = "";
    droidProcess.stderr.on("data", (data) => {
      stderrBuffer += data.toString();
      const end = stderrBuffer.lastIndexOf("\n");
      if (end === -1) return;
      writeStderr(stderrBuffer.slice(0, end + 1));
      stderrBuffer = stderrBuffer.slice(end + 1);
    });

    droidProcess.stderr.on("end", () => {
      if (stderrBuffer) {
        writeStderr(stderrBuffer);
        stderrBuffer = "";
      }
    });

    droidProcess.stderr.on("error", (error) => {
      console.error("Error reading Droid stderr:", error);
    });

    // Handle Droid process errors
    droidProcess.on("error", (error) => {
      console.error("Error spawning Droid process:", error);
    });

    // Capture output for parsing execution metrics
    let sessionId: string | undefined;
    let stdoutBuffer = "";
    const handleStdoutLine = (line: string): void => {
      if (line.trim() === "") return;

      try {
        const parsed = JSON.parse(line);
        if (!sessionId && typeof parsed === "object" && parsed !== null) {
          const detectedSessionId = parsed.session_id;
          if (
            typeof detectedSessionId === "string" &&
            detectedSessionId.trim()
          ) {
            sessionId = detectedSessionId.trim();
            lastSessionId = sessionId;
            console.log(`Detected Droid session: ${sessionId}`);
          }
        }
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          parsed.type === "result"
        ) {
          const parsedCode = parseDroidErrorCode(parsed.error_code);
          lastResultEvent = {
            is_error: parsed.is_error === true,
            result:
              typeof parsed.result === "string" ? parsed.result : undefined,
          };
          if (parsed.is_error === true) {
            if (parsedCode) {
              lastErrorCode = parsedCode;
            }
          } else {
            lastErrorCode = undefined;
            lastAgentLoopError = null;
            lastCliError = null;
          }
        }
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          parsed.type === "completion"
        ) {
          lastErrorCode = undefined;
          lastAgentLoopError = null;
          lastCliError = null;
        }
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          parsed.type === "error"
        ) {
          const parsedCode = parseDroidErrorCode(parsed.error_code);
          if (parsedCode) {
            lastErrorCode = parsedCode;
          }
          if (
            parsed.source === "agent_loop" &&
            typeof parsed.message === "string" &&
            parsed.message.trim()
          ) {
            lastAgentLoopError = parsed.message;
          } else if (
            parsed.source === "cli" &&
            typeof parsed.message === "string" &&
            parsed.message.trim()
          ) {
            lastCliError = parsed.message;
          }
        }
        if (
          maxTurns !== null &&
          !turnLimitHit &&
          turns.observe(parsed) > maxTurns
        ) {
          stopForTurnLimit();
        }
        const sanitizedOutput = sanitizeJsonOutput(parsed, showFullOutput);

        if (sanitizedOutput) {
          process.stdout.write(`${sanitizedOutput}\n`);
        }
      } catch {
        // Not a JSON object
        if (showFullOutput) {
          process.stdout.write(`${redactCredentials(line)}\n`);
        }
        // In non-full-output mode, suppress non-JSON output
      }
    };

    droidProcess.stdout.on("data", (data) => {
      stdoutBuffer += data.toString();
      const lines = stdoutBuffer.split("\n");
      stdoutBuffer = lines.pop() ?? "";
      for (const line of lines) {
        handleStdoutLine(line);
      }
    });

    droidProcess.stdout.on("end", () => {
      if (stdoutBuffer) {
        handleStdoutLine(stdoutBuffer);
        stdoutBuffer = "";
      }
    });

    // Handle stdout errors
    droidProcess.stdout.on("error", (error) => {
      console.error("Error reading Droid stdout:", error);
    });

    // Wait for Droid Exec to finish
    const exitCode = await new Promise<number>((resolve, reject) => {
      droidProcess.on("close", (code) => {
        if (turnLimitHit) {
          reject(new MaxTurnsExceededError(maxTurns!));
          return;
        }
        if (
          options.singlePassOutput &&
          (code === null ||
            getLastResultEvent()?.is_error ||
            (!getLastResultEvent() &&
              (getLastAgentLoopError() !== null || getLastCliError() !== null)))
        ) {
          resolve(code || 1);
          return;
        }
        resolve(code || 0);
      });

      droidProcess.on("error", (error) => {
        console.error("Droid process error:", error);
        resolve(1);
      });
    });
    const resultEvent = getLastResultEvent();
    return {
      exitCode,
      errorCode: getLastErrorCode(),
      message:
        (resultEvent?.is_error && resultEvent.result?.trim()) ||
        getLastAgentLoopError()?.trim() ||
        getLastCliError()?.trim() ||
        undefined,
      sessionId,
      retryable: true,
    };
  };
  const attempt = async (): Promise<void> => {
    const outcome = await runDroidOnce();
    lastExitCode = outcome.exitCode;
    lastErrorCode = outcome.errorCode;
    lastMessage = outcome.message?.trim() || undefined;
    lastSessionId = outcome.sessionId;
    stopReview = !outcome.retryable;
  };

  let turnCapError: MaxTurnsExceededError | null = null;
  const getTurnCapError = (): MaxTurnsExceededError | null => turnCapError;
  let usageLimitError: UsageLimitError | null = null;
  const getUsageLimitError = (): UsageLimitError | null => usageLimitError;

  try {
    await retryWithBackoff(
      async () => {
        try {
          await attempt();
          // A CLI that predates tier aliases rejects them before doing any
          // work; rerun right away with the equivalent concrete model so the
          // review keeps its tier and the user sees no fallback note.
          const currentModel = session
            ? session.modelId
            : getModelArg(currentDroidArgs);
          const legacyModel = getLegacyTierAliasModel(currentModel);
          const tierErrorCode = getLastErrorCode();
          const tierInvalidModel =
            tierErrorCode === "invalid_model" || getInvalidModelSeen();
          if (
            lastExitCode !== 0 &&
            !stopReview &&
            legacyModel &&
            tierInvalidModel
          ) {
            console.log(
              `The installed Droid CLI does not recognize the tier alias ${currentModel}; using ${legacyModel}`,
            );
            if (session) session = { ...session, modelId: legacyModel };
            else
              currentDroidArgs = replaceModelArg(currentDroidArgs, legacyModel);
            await attempt();
          }
        } catch (error) {
          if (launch.kind === "sdk") {
            // The launcher settles every error it throws once it has started.
            lastExitCode = 1;
            lastMessage = redactCredentials(
              error instanceof Error ? error.message : String(error),
            ).slice(0, 1500);
          }
          if (error instanceof MaxTurnsExceededError) {
            turnCapError = error;
            lastExitCode = 1;
          }
          throw error;
        }
        if (lastExitCode !== 0) {
          console.log(`${name} exited with code ${lastExitCode}`);
          const errorCode = getLastErrorCode();
          const agentLoopError = getLastAgentLoopError();
          const resultEvent = getLastResultEvent();
          const usageLimited =
            errorCode === "usage_limit" || isUsageLimitError(agentLoopError);
          if (usageLimited) {
            const detailSource =
              agentLoopError ||
              (resultEvent?.is_error ? resultEvent.result : undefined) ||
              getLastCliError() ||
              getStderrTail();
            usageLimitError = new UsageLimitError(
              describeUsageLimitError(detailSource),
            );
            throw usageLimitError;
          }
          // If the failure was caused by the requested model being rejected
          // (blocked by the org's model policy, or not a recognized model
          // id), retry without --model so droid exec falls back to the
          // organization's default model.
          const policyBlocked =
            errorCode === "model_policy_blocked" ||
            (resultEvent?.is_error === true &&
              isModelPolicyError(resultEvent.result)) ||
            isModelPolicyError(agentLoopError) ||
            isModelPolicyError(getStderrTail());
          const invalidModel =
            errorCode === "invalid_model" || getInvalidModelSeen();
          if (
            !modelArgsStripped &&
            !stopReview &&
            (policyBlocked || invalidModel) &&
            (session
              ? session.modelId
              : currentDroidArgs.some(
                  (arg) => arg === "--model" || arg.startsWith("--model="),
                ))
          ) {
            modelArgsStripped = true;
            if (session)
              session = {
                ...session,
                modelId: undefined,
                reasoningEffort: undefined,
              };
            else currentDroidArgs = stripModelArgs(currentDroidArgs);
            const reason = policyBlocked
              ? "is not allowed by your organization's model policy"
              : "is not a recognized model id";
            console.warn(
              `The requested model${requestedModel ? ` ${requestedModel}` : ""} ${reason}; retrying with the organization's default model`,
            );
            core.setOutput(
              "model_fallback_note",
              // Name what the workflow asked for, not a tier-alias stand-in.
              describeModelFallback({ policyBlocked, model: requestedModel }),
            );
          }
          throw new Error(`${name} exited with code ${lastExitCode}`);
        }
      },
      {
        maxAttempts: 3,
        initialDelayMs: 5000,
        maxDelayMs: 20000,
        // A runaway agent is not a transient failure; re-running it would
        // only repeat the loop. A usage limit will not reset within the
        // backoff window either.
        shouldRetry: (error) =>
          !(
            stopReview ||
            error instanceof MaxTurnsExceededError ||
            error instanceof UsageLimitError
          ),
      },
    );
    await unregisterMcpServers(registeredMcpServers);
    const finalSessionId = getLastSessionId();
    if (finalSessionId) {
      core.setOutput("session_id", finalSessionId);
    }
    core.setOutput("conclusion", "success");
    return;
  } catch (_) {
    await unregisterMcpServers(registeredMcpServers);
    const capError = getTurnCapError();
    const limitError = getUsageLimitError();
    if (!stopReview && !capError && !limitError) {
      // All retry attempts exhausted
      console.error(
        `${name} failed after 3 total attempts (exit code: ${lastExitCode})`,
      );
    }
    const finalMessage = getLastMessage();
    let finalStderrTail = getStderrTail().trim();
    if (isInvalidModelError(finalStderrTail)) {
      finalStderrTail = condenseInvalidModelError(finalStderrTail);
    }
    const rawErrorMessage = capError
      ? capError.message
      : limitError
        ? limitError.message
        : finalMessage
          ? finalMessage
          : finalStderrTail
            ? `${name} exited with code ${lastExitCode}:\n${finalStderrTail}`
            : `${name} exited with code ${lastExitCode}`;
    // The error message is posted to the pull request.
    const redactedErrorMessage = redactCredentials(rawErrorMessage);
    const errorMessage =
      redactedErrorMessage.length > 2000
        ? `${redactedErrorMessage.slice(0, 2000)}…`
        : redactedErrorMessage;
    const finalErrorCode: DroidErrorCode | undefined =
      capError?.errorCode ?? limitError?.errorCode ?? getLastErrorCode();
    console.error(`${name} failed: ${errorMessage}`);
    const finalSessionId = getLastSessionId();
    if (finalSessionId) {
      core.setOutput("session_id", finalSessionId);
    }
    if (finalErrorCode) {
      core.setOutput("error_code", finalErrorCode);
    }
    core.setOutput("error_message", errorMessage);
    core.setOutput("conclusion", "failure");
    if (launch.kind === "profile")
      throw new IsolatedDroidError(errorMessage, lastExitCode, finalErrorCode);
    process.exit(lastExitCode);
  }
}
