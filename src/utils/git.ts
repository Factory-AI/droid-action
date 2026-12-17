import { spawnSync } from "child_process";

/** A full SHA-1 or SHA-256 commit ID. */
export const FULL_COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

export type GitResult = {
  status: number;
  stdout: string;
  stderr: string;
  /** The signal that killed git, when it did not exit on its own. */
  signal?: NodeJS.Signals;
};
export type GitRunner = (
  args: string[],
  env?: Record<string, string>,
) => GitResult;

/**
 * Runs git in `cwd` with argument lists, never a shell string. `options.args`
 * go before every command's own (for example `-c` credential settings), and
 * `options.env` and a call's `env` are added to the process environment.
 */
export function createGitRunner(
  cwd: string,
  options: { args?: string[]; env?: Record<string, string> } = {},
): GitRunner {
  return (args, env) => {
    const result = spawnSync("git", [...(options.args ?? []), ...args], {
      cwd,
      encoding: "utf8",
      maxBuffer: 512 * 1024 * 1024,
      env: { ...process.env, ...options.env, ...env },
    });
    return {
      status: result.status ?? 1,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? (result.error ? String(result.error) : ""),
      ...(result.signal ? { signal: result.signal } : {}),
    };
  };
}
