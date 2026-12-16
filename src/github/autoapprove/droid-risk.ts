import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { AutoapproveError } from "../../core/autoapprove/types";

export type RiskStep = "begin" | "settle";

export type RiskCallInput = { request: unknown; oidcToken?: string };

const RiskCallOutputSchema = z.union([
  z.object({ status: z.number().int(), body: z.unknown() }),
  z.object({ error: z.string(), message: z.string() }),
]);
/**
 * What the CLI printed, or a request this side gave up on (the CLI was
 * stopped), which the caller retries like one that got no answer.
 */
export type RiskCallOutput =
  | z.infer<typeof RiskCallOutputSchema>
  | { error: "request_failed" };

/** One risk step, sent by the Droid CLI. */
export type RiskCall = (
  step: RiskStep,
  input: RiskCallInput,
) => Promise<RiskCallOutput>;

/** The CLI's own request deadlines (60 s and 90 s) plus room to start. */
const STEP_TIMEOUT_MS: Record<RiskStep, number> = {
  begin: 75_000,
  settle: 105_000,
};
/** Bounds what is held in memory; a larger answer is reported, not parsed. */
const MAX_STDOUT_BYTES = 16 * 1024 * 1024;

/**
 * Hosts the CLI may be pointed at for testing. The CLI refuses any of them
 * that is not https on factory.ai, so passing them on cannot move the key.
 */
const PASSED_HOST_VARIABLES = [
  "FACTORY_API_BASE_URL",
  "FACTORY_API_BASE_URL_EU",
] as const;

/**
 * How this run's install of the Droid CLI ended, or undefined where the
 * caller runs no install.
 */
export function droidInstallOutcome(
  env: NodeJS.ProcessEnv,
): string | undefined {
  return (
    env.AUTOAPPROVE_DROID_INSTALL_OUTCOME ?? env.RISK_DROID_INSTALL_OUTCOME
  );
}

/**
 * Throws unless this run's own install of the Droid CLI succeeded. Without
 * it, the `droid` on PATH may be one an earlier session of the job could
 * have replaced. Callers that do not run the install leave the outcome unset.
 */
export function assertDroidInstalled(env: NodeJS.ProcessEnv): void {
  const install = droidInstallOutcome(env);
  if (install !== undefined && install !== "success") {
    throw new AutoapproveError(
      "droid_cli_unavailable",
      "The Droid CLI could not be installed",
    );
  }
}

/**
 * The path of this run's Droid CLI, after checking it is still the file the
 * install step hashed. The judge runs pull request code between begin and
 * settle and could replace the executable that settle hands the API key and
 * OIDC credentials to. Callers that do not run the install leave the outcome
 * unset and pass no digest.
 */
export async function trustedDroidBinary(
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const path = env.AUTOAPPROVE_DROID_BIN?.trim();
  if (!path || !isAbsolute(path)) {
    throw new AutoapproveError(
      "droid_cli_unavailable",
      "The installed Droid CLI path is missing or not absolute",
    );
  }
  const expected = env.AUTOAPPROVE_DROID_BIN_SHA256?.trim();
  if (droidInstallOutcome(env) === undefined && !expected) return path;
  if (!expected || !/^[a-f0-9]{64}$/.test(expected)) {
    throw new AutoapproveError(
      "droid_cli_unavailable",
      "The installed Droid CLI has no digest",
    );
  }
  let contents: Buffer;
  try {
    const stats = await lstat(path);
    if (!stats.isFile()) throw new Error("not a regular file");
    contents = await readFile(path);
  } catch {
    throw new AutoapproveError(
      "droid_cli_unavailable",
      "The installed Droid CLI is missing or a symlink",
    );
  }
  if (createHash("sha256").update(contents).digest("hex") !== expected) {
    throw new AutoapproveError(
      "droid_cli_unavailable",
      "The installed Droid CLI changed after it was installed",
    );
  }
  return path;
}
/** How long a CLI that was told to stop has before it is killed. */
const KILL_GRACE_MS = 5_000;

/** Where `droid risk` runs and how long each run may take. */
export type RiskStepRun = {
  droidBinary: string;
  env: NodeJS.ProcessEnv;
  step: RiskStep;
  input: RiskCallInput;
  timeoutMs: number;
  killGraceMs: number;
};

/**
 * Runs one `droid risk <step>` and reads its answer. A CLI past its deadline
 * or output bound is told to stop and, if it has not exited within the
 * grace period, killed; the call settles then whether or not the child has
 * closed, so a CLI that ignores SIGTERM cannot hold the step until the job
 * times out.
 */
export function runDroidRiskStep(run: RiskStepRun): Promise<RiskCallOutput> {
  const { step } = run;
  return new Promise((resolve, reject) => {
    const child = spawn(run.droidBinary, ["risk", step], {
      cwd: tmpdir(),
      env: run.env,
      stdio: ["pipe", "pipe", "ignore"],
    });
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearTimeout(killTimer);
      settle();
    };
    const tooLarge = () =>
      reject(
        new AutoapproveError(
          "droid_risk_output_too_large",
          `The answer to \`droid risk ${step}\` was larger than ${MAX_STDOUT_BYTES} bytes`,
        ),
      );
    const noAnswer = () => resolve({ error: "request_failed" });
    // Decided when the kill fires: output past the bound after the deadline
    // is still reported as too large, as it is when the CLI exits in time.
    const stop = () => {
      child.kill("SIGTERM");
      killTimer ??= setTimeout(() => {
        child.kill("SIGKILL");
        child.stdout.destroy();
        finish(overflowed ? tooLarge : noAnswer);
      }, run.killGraceMs);
    };
    // Tracked here rather than read from the exit signal: the CLI handles
    // SIGTERM itself and can exit 143 with no signal reported.
    let timedOut = false;
    const deadline = setTimeout(() => {
      timedOut = true;
      stop();
    }, run.timeoutMs);
    const chunks: Buffer[] = [];
    let bytes = 0;
    let overflowed = false;
    child.stdout.on("data", (chunk: Buffer) => {
      if (overflowed) return;
      bytes += chunk.byteLength;
      if (bytes > MAX_STDOUT_BYTES) {
        overflowed = true;
        stop();
        return;
      }
      chunks.push(chunk);
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      finish(() =>
        reject(
          new AutoapproveError(
            "droid_unavailable",
            `The Droid CLI could not be started (${error.code ?? error.name})`,
          ),
        ),
      );
    });
    child.on("close", (_code, signal) => {
      if (overflowed) return finish(tooLarge);
      if (timedOut || signal) return finish(noAnswer);
      const line = Buffer.concat(chunks)
        .toString("utf8")
        .trim()
        .split("\n")
        .at(-1);
      let parsed: z.SafeParseReturnType<unknown, RiskCallOutput> | undefined;
      try {
        parsed = RiskCallOutputSchema.safeParse(JSON.parse(line ?? ""));
      } catch {
        // Not JSON: the CLI does not know the command.
      }
      const answer = parsed?.success ? parsed.data : undefined;
      finish(() =>
        answer
          ? resolve(answer)
          : reject(
              new AutoapproveError(
                "droid_risk_unavailable",
                `The Droid CLI gave no answer to \`droid risk ${step}\`; it may predate the command. Update the Droid CLI.`,
              ),
            ),
      );
    });
    child.stdin.on("error", () => {
      // The child exited before reading; its exit reports the failure.
    });
    child.stdin.end(JSON.stringify(run.input));
  });
}

/**
 * Runs `droid risk <step>`, which sends the request with the API key to the
 * Factory host the CLI resolves and only there. The child gets the key, a
 * home for its configuration and nothing else of the job, and runs outside
 * the checkout so no `.env` there reaches it.
 */
export function droidRiskCall(options: {
  droidBinary: string;
  apiKey: string;
  env?: NodeJS.ProcessEnv;
}): RiskCall {
  const source = options.env ?? process.env;
  const env: NodeJS.ProcessEnv = {
    PATH: "/usr/bin:/bin",
    ...(source.HOME ? { HOME: source.HOME } : {}),
    FACTORY_API_KEY: options.apiKey,
  };
  for (const name of PASSED_HOST_VARIABLES) {
    if (source[name]) env[name] = source[name];
  }

  return (step, input) =>
    runDroidRiskStep({
      droidBinary: options.droidBinary,
      env,
      step,
      input,
      timeoutMs: STEP_TIMEOUT_MS[step],
      killGraceMs: KILL_GRACE_MS,
    });
}
