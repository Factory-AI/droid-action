import {
  cp,
  mkdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import {
  SessionLaunchError,
  type SessionLauncher,
} from "../../../base-action/src/run-droid";
import {
  copySessionFiles,
  isolate,
  privileged,
  SANDBOX_PATH,
  TOOLS,
  WORK,
  type Mount,
  type SandboxRequest,
} from "../autoapprove/isolation";
import { AutoapproveError } from "../autoapprove/types";
import { MIN_SINGLE_PASS_CLI_VERSION } from "../../utils/cli-version";

const MIB = 1024 * 1024;
// What configures a session in ~/.factory. Not its logs, sessions, caches or
// the tools the CLI unpacks there, which it unpacks again.
const CONFIG = [
  "settings.json",
  "mcp.json",
  "droid",
  "droids",
  "skills",
  "commands",
  "hooks",
  "plugins",
  "AGENTS.md",
];
// Where this job's account keeps what the session would otherwise inherit.
const REPLACED = [
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_RUNTIME_DIR",
  "USERPROFILE",
  "USER",
  "LOGNAME",
  "TMP",
  "TEMP",
];

const within = (directory: string, path: string) => {
  const rest = relative(directory, path);
  return rest !== "" && !rest.startsWith("..") && !isAbsolute(rest);
};
const exists = (path: string) =>
  stat(path).then(
    (found) => found.isDirectory(),
    () => false,
  );
const missing = (error: unknown) =>
  (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";

/**
 * Runs a review session as an account made for it instead of this job's.
 *
 * The session runs the pull request's code and words with a shell. As this
 * job's user it could read the job's credentials out of other processes,
 * change the files later steps run, and leave a process behind to wait for
 * them: autoapprove's steps come after it in the same job. Here it can do
 * none of that. It reads the checkout, the action and the system, and writes
 * only its own home and a copy of the prompt directory, which is copied back
 * once every process of the account is gone.
 */
export const launchIsolatedSession: SessionLauncher = async (
  session,
  start,
) => {
  const home = process.env.HOME || homedir();
  const prompts = join(process.env.RUNNER_TEMP || "/tmp", "droid-prompts");
  const refuse = (reason: string) =>
    new SessionLaunchError(
      `Autoapprove is on for this workflow, so the review session must run isolated, and it cannot: ${reason}`,
    );

  // A two-pass review gives its first session the token the review is posted
  // with, which can also approve the pull request. An account of its own does
  // not keep a session from using what it was handed.
  if (session.env.GITHUB_TOKEN?.trim())
    throw new SessionLaunchError(
      `Autoapprove is on for this workflow, so the review session must not be given a GitHub token that could approve the pull request, and a two-pass review gives it one. A code review runs in a single pass on Droid CLI ${MIN_SINGLE_PASS_CLI_VERSION} or newer. A security-only review always runs in two passes.`,
    );

  const promptFile = session.args[session.args.indexOf("-f") + 1];
  for (const path of [promptFile, process.env.INPUT_SINGLE_PASS_OUTPUT])
    if (path?.trim() && !within(prompts, path.trim()))
      throw refuse(
        `${path} is outside ${prompts}, the only directory an isolated session shares with this job. Leave review_candidates_path and review_validated_path at their defaults.`,
      );

  const found = isAbsolute(session.executable)
    ? session.executable
    : Bun.which(session.executable, { PATH: session.env.PATH });
  if (!found) throw refuse(`${session.executable} is not on PATH.`);
  const workspace = await realpath(process.cwd());
  if (workspace === "/") throw refuse("the checkout is the root directory.");

  const mounts: Mount[] = [
    { from: workspace, to: workspace },
    { own: "prompts", to: prompts },
  ];
  // MCP servers run from the action's own checkout, which a runner keeps
  // with the job's files.
  const action = process.env.GITHUB_ACTION_PATH;
  if (action && isAbsolute(action) && (await exists(action)))
    mounts.push({ from: await realpath(action), to: action });

  const env: Record<string, string> = {
    ...session.env,
    HOME: `${WORK}/home`,
    TMPDIR: `${WORK}/tmp`,
    PATH: `${TOOLS}:${session.env.PATH || SANDBOX_PATH}`,
    // The checkout is read-only: git must not try to refresh its index.
    GIT_OPTIONAL_LOCKS: "0",
  };
  for (const name of REPLACED) delete env[name];
  const request: SandboxRequest = {
    command: [`${TOOLS}/droid`, ...session.args],
    env,
    stderr: true,
  };

  try {
    return await isolate<number>(
      {
        droid: await realpath(found),
        executable: `${TOOLS}/droid`,
        cwd: workspace,
        mounts,
        populate: async (work) => {
          const factory = join(work, "home", ".factory");
          await mkdir(factory, { recursive: true });
          for (const name of CONFIG)
            await cp(join(home, ".factory", name), join(factory, name), {
              recursive: true,
              verbatimSymlinks: true,
            }).catch((error) => {
              if (!missing(error)) throw error;
            });
          // The checkout is another account's, which git refuses unless its
          // own configuration says otherwise. Older git ignores `-c` for this.
          await writeFile(
            join(work, "home", ".gitconfig"),
            "[safe]\n\tdirectory = *\n",
          );
          await cp(prompts, join(work, "prompts"), {
            recursive: true,
            verbatimSymlinks: true,
          });
        },
        collect: async (work) => {
          // Whole, or not at all: later steps read these files.
          const fresh = `${prompts}.session`;
          await rm(fresh, { recursive: true, force: true });
          try {
            await copySessionFiles(join(work, "prompts"), fresh, {
              what: "review file",
              bytes: 256 * MIB,
              entries: 4096,
            });
            await rm(prompts, { recursive: true, force: true });
            await rename(fresh, prompts);
          } catch (error) {
            await rm(fresh, { recursive: true, force: true });
            throw error;
          }
          // For the debug artifact only, so never a reason to fail a review.
          for (const name of ["logs", "sessions"])
            await copySessionFiles(
              join(work, "home", ".factory", name),
              join(home, ".factory", name),
              {
                what: "session log",
                bytes: 256 * MIB,
                entries: 8192,
                append: true,
                skipOthers: true,
              },
            ).catch((error) => {
              if (!missing(error))
                console.warn(
                  `Could not keep the session's ${name}: ${error instanceof Error ? error.message : error}`,
                );
            });
        },
      },
      ({ command }) => start(privileged(command), JSON.stringify(request)),
    );
  } catch (error) {
    if (error instanceof AutoapproveError) throw refuse(error.message);
    throw error;
  }
};
