import { spawnSync } from "child_process";
import * as os from "os";

// Hosted probes must not discover the clone's project MCP configuration.
export function probeModel(
  model: string,
  env: NodeJS.ProcessEnv,
  clone?: string,
  directory = os.tmpdir(),
): string {
  const cwd = clone ? directory : undefined;
  if (clone) {
    const inClone = (part: string) =>
      part === clone || part.startsWith(`${clone}/`);
    for (const [name, value] of Object.entries(env)) {
      if (value?.split(":").some(inClone)) delete env[name];
    }
    env.PWD = cwd;
  }
  const result = spawnSync(
    "droid",
    ["exec", "--model", model, "--list-tools"],
    { encoding: "utf8", timeout: 60_000, cwd, env },
  );
  return `${result.stdout ?? ""}${result.stderr ?? ""}`;
}
