#!/usr/bin/env bun

import * as core from "@actions/core";
import { preparePrompt } from "./prepare-prompt";
import { IsolatedDroidError, ReviewTermination, runDroid } from "./run-droid";
import { setupDroidSettings } from "./setup-droid-settings";
import { validateEnvironmentVariables } from "./validate-env";
import { createCommandProfile, type CommandProfile } from "./command-profile";
import { parseDroidErrorCode } from "./utils/error-codes";
import { redactCredentials } from "./utils/redact-credentials";
import { resolve } from "path";

async function run() {
  let profile: CommandProfile | undefined;
  const cancellation = new AbortController();
  const stop = (signal: NodeJS.Signals) => {
    if (cancellation.signal.aborted) return;
    // Give the SDK and MCP a bounded chance to shut down before propagating
    // the original OS signal. Never turn job cancellation into step output.
    setTimeout(() => process.kill(process.pid, signal), 5000).unref();
    cancellation.abort(new ReviewTermination(signal));
  };
  try {
    validateEnvironmentVariables();

    const commandMode = process.env.DROID_COMMAND_MODE;
    profile =
      commandMode === "fix" || commandMode === "question"
        ? await createCommandProfile(commandMode)
        : undefined;
    if (!profile) {
      await setupDroidSettings(
        process.env.INPUT_SETTINGS,
        // github/run-review.sh's validate names the directory of the droid
        // it runs.
        process.env.SESSION_FACTORY_DIR,
      );
    }

    const promptConfig = await preparePrompt({
      prompt: process.env.INPUT_PROMPT || "",
      promptFile: process.env.INPUT_PROMPT_FILE || "",
    });

    const review = !profile && process.argv[2] === "root-action";
    if (review) {
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    }
    await runDroid(resolve(promptConfig.path), {
      reviewPass: review ? (process.env.INPUT_REVIEW_PASS ?? "") : undefined,
      signal: review ? cancellation.signal : undefined,
      droidArgs: profile?.args ?? process.env.INPUT_DROID_ARGS,
      reasoningEffort: profile ? undefined : process.env.INPUT_REASONING_EFFORT,
      allowedTools: profile ? undefined : process.env.INPUT_ALLOWED_TOOLS,
      disallowedTools: profile ? undefined : process.env.INPUT_DISALLOWED_TOOLS,
      maxTurns: process.env.INPUT_MAX_TURNS,
      mcpTools: profile ? undefined : process.env.INPUT_MCP_TOOLS,
      systemPrompt: profile ? undefined : process.env.INPUT_SYSTEM_PROMPT,
      appendSystemPrompt: profile
        ? undefined
        : process.env.INPUT_APPEND_SYSTEM_PROMPT,
      pathToDroidExecutable: process.env.INPUT_PATH_TO_DROID_EXECUTABLE,
      showFullOutput: process.env.INPUT_SHOW_FULL_OUTPUT,
      singlePassOutput: profile
        ? undefined
        : process.env.INPUT_SINGLE_PASS_OUTPUT?.trim() || undefined,
      isolatedProfile: profile,
    });
  } catch (error) {
    if (cancellation.signal.aborted) return;
    const errorCode =
      error && typeof error === "object" && "errorCode" in error
        ? parseDroidErrorCode((error as { errorCode?: unknown }).errorCode)
        : undefined;
    if (errorCode) {
      core.setOutput("error_code", errorCode);
    }
    core.setFailed(redactCredentials(`Action failed with error: ${error}`));
    core.setOutput("conclusion", "failure");
    if (profile) {
      process.exitCode =
        error instanceof IsolatedDroidError ? error.exitCode : 1;
    } else {
      process.exit(1);
    }
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    if (cancellation.signal.aborted)
      process.kill(process.pid, cancellation.signal.reason.signal);
    await profile?.cleanup();
  }
}

if (import.meta.main) {
  run();
}
