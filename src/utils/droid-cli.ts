import * as childProcess from "node:child_process";

const VERSION_PROBE_TIMEOUT_MS = 15_000;

/**
 * Best-effort restricted version probe for a Droid CLI binary.
 * Runs with only PATH and HOME so review and autoapprove compare one canonical probe.
 */
export async function readDroidCliVersion(
  droidBinary = "droid",
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  const restrictedEnv: NodeJS.ProcessEnv = {};
  if (env.PATH) restrictedEnv.PATH = env.PATH;
  if (env.HOME) restrictedEnv.HOME = env.HOME;
  if (!restrictedEnv.PATH) restrictedEnv.PATH = "/usr/bin:/bin";
  try {
    const stdout = await new Promise<string>((resolve, reject) => {
      childProcess.execFile(
        droidBinary,
        ["--version"],
        {
          timeout: VERSION_PROBE_TIMEOUT_MS,
          killSignal: "SIGKILL",
          env: restrictedEnv,
        },
        (error, out) => {
          if (error) {
            reject(error);
            return;
          }
          resolve(typeof out === "string" ? out : String(out));
        },
      );
    });
    return stdout.trim().split("\n")[0]?.trim() || undefined;
  } catch {
    return undefined;
  }
}
