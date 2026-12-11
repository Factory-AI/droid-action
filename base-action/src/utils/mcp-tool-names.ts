import { execFile, type ExecFileOptions } from "child_process";
import { mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

const TOOL_LIST_FLAGS = new Set([
  "--enabled-tools",
  "--disabled-tools",
  "--restrict-tools",
  "--additional-tools",
  "--only-tools",
  "--add-tools",
  "--remove-tools",
]);

export function usesDoubleUnderscoreMcpNames(
  versionOutput: string,
): boolean | undefined {
  const version = versionOutput.trim();
  if (!/^v?\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(version)) return undefined;
  try {
    return Bun.semver.order(version.replace(/^v/, ""), "1.32.0") >= 0;
  } catch {
    return undefined;
  }
}

function rewriteToolList(value: string): string {
  return value
    .split(/([,\s]+)/)
    .map((tool) =>
      tool.replace(
        /^([a-z0-9-]+(?:_[a-z0-9-]+)*)___([a-z0-9-][\w-]*)$/i,
        "$1__$2",
      ),
    )
    .join("");
}

export function rewriteMcpToolArgs(args: string[]): string[] {
  const rewritten = [...args];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--") break;
    const equals = arg.indexOf("=");
    const flag = equals === -1 ? arg : arg.slice(0, equals);
    if (!TOOL_LIST_FLAGS.has(flag)) continue;
    if (equals !== -1) {
      rewritten[index] = `${flag}=${rewriteToolList(arg.slice(equals + 1))}`;
    } else {
      const value = args[index + 1];
      if (value !== undefined && !value.startsWith("--")) {
        rewritten[++index] = rewriteToolList(value);
      }
    }
  }
  return rewritten.some((arg, index) => arg !== args[index]) ? rewritten : args;
}

export function rewriteMcpToolPrompt(prompt: string): string {
  return prompt.replace(
    /(?<![\w-])(github_comment|github_ci|github_pr|github_inline_comment|github)___([a-z0-9-][\w-]*)/g,
    "$1__$2",
  );
}

type LaunchOptions = Pick<ExecFileOptions, "cwd" | "env">;

function readDroidVersion(
  executable: string,
  launch: LaunchOptions,
): Promise<string | undefined> {
  return new Promise<string | undefined>((resolve) => {
    execFile(
      executable,
      ["--version"],
      {
        ...launch,
        encoding: "utf8",
        timeout: 5000,
        killSignal: "SIGKILL",
        maxBuffer: 4096,
      },
      (error, stdout) => resolve(error ? undefined : stdout),
    );
  }).catch(() => undefined);
}

export async function prepareMcpToolNames(
  executable: string,
  args: string[],
  promptPath: string,
  launch: LaunchOptions,
): Promise<{
  args: string[];
  promptPath: string;
  cleanup?: () => Promise<void>;
}> {
  const unchanged = { args, promptPath };
  const rewrittenArgs = rewriteMcpToolArgs(args);
  const prompt = await readFile(promptPath, "utf8").catch(() => undefined);
  const rewrittenPrompt =
    prompt === undefined ? undefined : rewriteMcpToolPrompt(prompt);
  // Built-in-only runs do not depend on the MCP naming scheme.
  if (rewrittenArgs === args && rewrittenPrompt === prompt) return unchanged;

  const version = await readDroidVersion(executable, launch);
  const useDoubleUnderscores = usesDoubleUnderscoreMcpNames(version ?? "");
  if (useDoubleUnderscores === undefined) {
    console.warn(
      "Could not determine the Droid CLI version; keeping legacy MCP tool names.",
    );
  }
  if (!useDoubleUnderscores) return unchanged;
  if (rewrittenPrompt === undefined || rewrittenPrompt === prompt)
    return { args: rewrittenArgs, promptPath };

  const directory = await mkdtemp(join(tmpdir(), "droid-mcp-prompt-"));
  const copy = join(directory, "prompt.txt");
  const cleanup = async () => {
    await rm(directory, { recursive: true, force: true }).catch(() =>
      console.warn("Could not remove the temporary Droid prompt."),
    );
  };
  try {
    await writeFile(copy, rewrittenPrompt, { mode: 0o600 });
    return { args: rewrittenArgs, promptPath: copy, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
