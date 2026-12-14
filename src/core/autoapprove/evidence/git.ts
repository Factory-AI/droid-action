import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { GITHUB_SERVER_URL } from "../../../github/api/config";
import { pickEnv } from "../../../utils/env";
import { AutoapproveError } from "../types";

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 120_000;
// For the commands that download: a large repository's history, or every file
// of a head when the repository is a partial clone.
export const GIT_DOWNLOAD_TIMEOUT_MS = 600_000;
const MAX_GIT_OUTPUT_BYTES = 16 * 1024 * 1024;

export type GitRepo = { cwd: string; githubToken?: string };

/**
 * The environment every evidence git command runs in: an allow-list, so no
 * credential of the job reaches git, plus the token as a request header for
 * this one command.
 */
export function gitEnvironment(
  githubToken?: string,
  source: NodeJS.ProcessEnv = process.env,
  serverUrl: string = GITHUB_SERVER_URL,
): NodeJS.ProcessEnv {
  const header = `http.${serverUrl}/.extraheader`;
  return {
    ...pickEnv(source, ["PATH", "HOME", "TMPDIR"]),
    ...(githubToken
      ? {
          // actions/checkout leaves its own Authorization header in the
          // clone's config, and GitHub rejects a request carrying two. The
          // empty value clears every header set before it.
          GIT_CONFIG_COUNT: "2",
          GIT_CONFIG_KEY_0: header,
          GIT_CONFIG_VALUE_0: "",
          GIT_CONFIG_KEY_1: header,
          GIT_CONFIG_VALUE_1: `AUTHORIZATION: basic ${Buffer.from(
            `x-access-token:${githubToken}`,
          ).toString("base64")}`,
        }
      : {}),
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
  };
}

/**
 * Runs one git command against the repository and returns its trimmed stdout,
 * or all of it with `raw`: a NUL-delimited listing must keep a space that
 * begins or ends its first or last path. Only the repository's own
 * configuration applies: host-level config, attributes, and hooks cannot
 * change what a head checks out as, so the same commit yields the same
 * evidence on every machine.
 */
export async function git(
  args: readonly string[],
  repo: GitRepo,
  options: { raw?: boolean; timeoutMs?: number } = {},
): Promise<string> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-c", "core.hooksPath=/dev/null", ...args],
      {
        cwd: repo.cwd,
        env: gitEnvironment(repo.githubToken),
        maxBuffer: MAX_GIT_OUTPUT_BYTES,
        timeout: options.timeoutMs ?? GIT_TIMEOUT_MS,
      },
    );
    return options.raw ? stdout : stdout.trim();
  } catch (error) {
    // The token travels in the environment, so neither the command line nor
    // git's own message in this error carries it.
    throw new AutoapproveError(
      "evidence_git_failed",
      error instanceof Error ? error.message : "git failed",
      { cause: error },
    );
  }
}
