import { spawnSync } from "child_process";

/** A full SHA-1 or SHA-256 commit ID. */
export const FULL_COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

export type GitResult = { status: number; stdout: string; stderr: string };
export type GitRunner = (
  args: string[],
  env?: Record<string, string>,
) => GitResult;

/**
 * Runs git in `cwd` with argument lists, never a shell string. `options.args`
 * go before every command's own (for example `-c` credential settings), and
 * `options.env` and a call's `env` are added to `options.baseEnv`, by
 * default the process environment.
 */
export function createGitRunner(
  cwd: string,
  options: {
    args?: string[];
    env?: Record<string, string>;
    baseEnv?: NodeJS.ProcessEnv;
  } = {},
): GitRunner {
  return (args, env) => {
    const result = spawnSync("git", [...(options.args ?? []), ...args], {
      cwd,
      encoding: "utf8",
      maxBuffer: 512 * 1024 * 1024,
      env: { ...(options.baseEnv ?? process.env), ...options.env, ...env },
    });
    return {
      status: result.status ?? 1,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? (result.error ? String(result.error) : ""),
    };
  };
}

/**
 * `entries` as GIT_CONFIG_* settings, appended to those the environment
 * already sets, so none lands on a command line or in a config file.
 */
export function gitConfigEnvironment(
  entries: ReadonlyArray<readonly [string, string]>,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const count = Number.parseInt(env.GIT_CONFIG_COUNT ?? "", 10);
  const index = Number.isInteger(count) && count > 0 ? count : 0;
  const result: Record<string, string> = {
    GIT_CONFIG_COUNT: String(index + entries.length),
  };
  entries.forEach(([key, value], i) => {
    result[`GIT_CONFIG_KEY_${index + i}`] = key;
    result[`GIT_CONFIG_VALUE_${index + i}`] = value;
  });
  return result;
}
