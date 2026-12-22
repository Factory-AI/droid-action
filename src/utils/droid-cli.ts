import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Best-effort restricted version probe for a Droid CLI binary.
 * Runs with only PATH and HOME so review and autoapprove compare one canonical probe.
 */
export async function readDroidCliVersion(
  droidBinary = "droid",
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 15_000,
): Promise<string | undefined> {
  const restrictedEnv: NodeJS.ProcessEnv = {};
  if (env.PATH) restrictedEnv.PATH = env.PATH;
  if (env.HOME) restrictedEnv.HOME = env.HOME;
  if (!restrictedEnv.PATH) restrictedEnv.PATH = "/usr/bin:/bin";
  try {
    const { stdout } = await execFileAsync(droidBinary, ["--version"], {
      timeout: timeoutMs,
      // A wrapper that ignores SIGTERM would otherwise hold the step open.
      killSignal: "SIGKILL",
      env: restrictedEnv,
    });
    return stdout.trim().split("\n")[0]?.trim() || undefined;
  } catch {
    return undefined;
  }
}
