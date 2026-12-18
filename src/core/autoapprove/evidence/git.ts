import { execFile } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { GITHUB_SERVER_URL } from "../../../github/api/config";
import { pickEnv } from "../../../utils/env";
import { AutoapproveError } from "../types";

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 120_000;
const MAX_GIT_OUTPUT_BYTES = 16 * 1024 * 1024;

// Credential-bearing git calls must never resolve executables from a mutable
// job PATH (such as $HOME/.local/bin populated by an earlier review step).
const TRUSTED_GIT_DIRS =
  process.platform === "darwin"
    ? [
        "/usr/sbin",
        "/usr/bin",
        "/sbin",
        "/bin",
        "/opt/homebrew/bin",
        "/usr/local/bin",
      ]
    : ["/usr/sbin", "/usr/bin", "/sbin", "/bin", "/usr/local/bin"];

export const TRUSTED_GIT_PATH = TRUSTED_GIT_DIRS.join(":");

export function resolveTrustedGitBinary(
  dirs: readonly string[] = TRUSTED_GIT_DIRS,
): string {
  for (const dir of dirs) {
    const candidate = join(dir, "git");
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Try the next trusted system directory.
    }
  }
  throw new AutoapproveError(
    "evidence_git_failed",
    "Could not locate git in trusted system directories",
  );
}

export type GitRepo = {
  cwd: string;
  githubToken?: string;
  allowSshCommand?: boolean;
};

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
    ...pickEnv(source, ["HOME", "TMPDIR"]),
    PATH: TRUSTED_GIT_PATH,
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
    GIT_NO_REPLACE_OBJECTS: "1",
  };
}

// Git has no wildcard switch for filter drivers. Discover their names (not
// values) again before each checkout: a previous check can change the config.
async function disableFilters(cwd: string): Promise<string[]> {
  const keys = await git(
    ["config", "--null", "--name-only", "--list"],
    { cwd },
    { raw: true },
  );
  const overrides = new Set<string>();
  for (const key of keys.split("\0")) {
    if (!/^filter\..+\.(clean|smudge|process|required)$/s.test(key)) continue;
    if (key.includes("=")) {
      throw new AutoapproveError(
        "evidence_git_failed",
        "Cannot safely override a Git filter name",
      );
    }
    overrides.add(`${key}=${key.endsWith(".required") ? "false" : ""}`);
  }
  return [...overrides].flatMap((setting) => ["-c", setting]);
}

/**
 * Runs one git command against the repository and returns its trimmed stdout,
 * or all of it with `raw`: a NUL-delimited listing must keep a space that
 * begins or ends its first or last path.
 */
export async function git(
  args: readonly string[],
  repo: GitRepo,
  options: { raw?: boolean } = {},
): Promise<string> {
  try {
    const remote = args[0] === "fetch" || args[0] === "ls-remote";
    const { stdout } = await execFileAsync(
      resolveTrustedGitBinary(),
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.attributesFile=/dev/null",
        "-c",
        "diff.external=",
        "-c",
        "submodule.recurse=false",
        ...(remote
          ? [
              ...(repo.allowSshCommand ? [] : ["-c", "core.sshCommand="]),
              "-c",
              "credential.helper=",
              "-c",
              "protocol.ext.allow=never",
              "-c",
              "fetch.recurseSubmodules=false",
            ]
          : []),
        ...(args[0] === "reset" ? await disableFilters(repo.cwd) : []),
        ...args,
      ],
      {
        cwd: repo.cwd,
        env: gitEnvironment(remote ? repo.githubToken : undefined),
        maxBuffer: MAX_GIT_OUTPUT_BYTES,
        timeout: GIT_TIMEOUT_MS,
      },
    );
    return options.raw ? stdout : stdout.trim();
  } catch (error) {
    if (error instanceof AutoapproveError) throw error;
    // git grep exits 1 for an empty match set.
    if (
      args[0] === "grep" &&
      error instanceof Error &&
      "code" in error &&
      error.code === 1
    )
      return "";
    // The token travels in the environment, so neither the command line nor
    // git's own message in this error carries it.
    throw new AutoapproveError(
      "evidence_git_failed",
      error instanceof Error ? error.message : "git failed",
      { cause: error },
    );
  }
}

export async function addHeadWorktree(
  repoDir: string,
  headTreeDir: string,
  headSha: string,
): Promise<void> {
  // includeIf.gitdir can select different filters in the linked worktree.
  // Discover them there, before the first file is populated.
  await git(
    ["worktree", "add", "--detach", "--no-checkout", headTreeDir, headSha],
    { cwd: repoDir },
  );
  try {
    const tree = { cwd: headTreeDir };
    await git(["reset", "--quiet", "--hard", headSha], tree);
    // Disabled filters leave LFS pointers even when objects are cached locally.
    const pointers = await git(
      [
        "grep",
        "--cached",
        "--no-textconv",
        "-l",
        "-E",
        "^version https://(git-lfs|hawser)\\.github\\.com/spec/v1",
        "--",
        ":(attr:filter=lfs)",
      ],
      tree,
    );
    if (pointers) {
      throw new AutoapproveError(
        "evidence_lfs_unsupported",
        "Cannot judge a checkout containing unmaterialized Git LFS pointers",
      );
    }
  } catch (error) {
    await git(["worktree", "remove", "--force", headTreeDir], {
      cwd: repoDir,
    }).catch(() => undefined);
    throw error;
  }
}
