import { spyOn } from "bun:test";
import * as childProcess from "child_process";
import { spawnSync } from "child_process";

export function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout.trim();
}

const realSpawnSync = childProcess.spawnSync;

/**
 * Answers `git rev-parse --is-shallow-repository` with `shallow`, so a test
 * that mocks the diff step's other git commands does not depend on how the
 * test machine's checkout was cloned. Every other spawnSync call runs for
 * real. Restore the returned spy after the test.
 */
export function mockShallowCheck(shallow: boolean) {
  return spyOn(childProcess, "spawnSync").mockImplementation(((
    file: string,
    args: string[] = [],
    options: childProcess.SpawnSyncOptions = {},
  ) =>
    args.includes("--is-shallow-repository")
      ? { status: 0, stdout: `${shallow}\n`, stderr: "" }
      : realSpawnSync(file, args, options)) as typeof childProcess.spawnSync);
}
