import { runIsolated, SANDBOX_PATH, WORK } from "./isolation";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, posix } from "node:path";
import { pickEnv } from "../../utils/env";
import { git } from "./evidence/git";
import { REMOVE_WORKSPACE_OPTIONS } from "./evidence/workspace";
import { describeFailure } from "./plan";
import {
  AutoapproveError,
  type AutoapproveCheckRun,
  type AutoapproveEvidenceWorkspace,
} from "./types";
import type { AutoapproveVerdict } from "./verdict";

const CHECK_TIMEOUT_MS = 300_000;
const ALL_CHECKS_TIMEOUT_MS = 600_000;

type RerunCitedChecksOptions = {
  /** The judge's head tree as the runner fetched it; its repository is copied. */
  repoDir: string;
  headSha: string;
  /** The judge's workspace, still on disk: its saved check scripts are copied. */
  evidence: AutoapproveEvidenceWorkspace;
  checks: NonNullable<AutoapproveVerdict["checks"]>;
  env?: NodeJS.ProcessEnv;
  checkTimeoutMs?: number;
};

// A variable expanded into a path, such as `$HOME/x` or `${TMPDIR}/x`: the
// directory it names is only known when the command runs.
const EXPANDED_PATH = /\$(?:\{[^}]*\}|[A-Za-z_][A-Za-z0-9_]*)\//u;

/**
 * Why a cited command is not run: it names a file outside the clean
 * workspace that the judge could have left behind, such as a scratch script
 * in the temp directory or the home directory. A script the judge wrote
 * counts only when it was saved under `evidence/checks/`, which is copied.
 * The scan reads the command as written, so it catches a path the judge
 * cited, not one a command goes out of its way to build.
 */
export function rejectCheckCommand(
  command: string,
  homeDir: string = homedir(),
  tempDir: string = tmpdir(),
  workspaceDir?: string,
): string | undefined {
  const roots = [...new Set([tempDir, "/tmp", "/var/tmp", "/dev/shm", homeDir])]
    .filter((root) => root.length > 1)
    .map((root) => posix.normalize(root).replace(/\/+$/u, ""));
  const workspace =
    workspaceDir === undefined
      ? undefined
      : posix.normalize(workspaceDir).replace(/\/+$/u, "");
  if (EXPANDED_PATH.test(command)) return "expanded_path";
  for (const raw of command.split(/[\s"'`=;&|()<>]+/u)) {
    if (raw.startsWith("~")) return "home_path";
    // `/tmp/ws/../x` is `/tmp/x`.
    const token = raw.startsWith("/") ? posix.normalize(raw) : raw;
    const under = (root: string) =>
      token === root || token.startsWith(`${root}/`);
    if (workspace && under(workspace)) continue;
    if (roots.some(under)) {
      return "outside_path";
    }
  }
  return undefined;
}

/**
 * Rewrites every mention of the judge's workspace root in a copied file or
 * symlink, or in each under a copied directory, to the clean one, as for the
 * commands: a saved script naming the judge's head tree by its absolute path
 * would otherwise read that tree, with whatever the judge changed in it.
 */
async function retargetCopied(
  path: string,
  from: readonly string[],
  to: string,
): Promise<void> {
  const retarget = (text: string, roots: readonly string[], next: string) =>
    roots.reduce((value, root) => value.split(root).join(next), text);
  // File contents are rewritten byte for byte, whatever their encoding.
  const asBytes = (text: string) => Buffer.from(text).toString("latin1");
  const stat = await lstat(path);
  if (stat.isSymbolicLink()) {
    const target = await readlink(path);
    const next = retarget(target, from, to);
    if (next !== target) {
      await rm(path);
      await symlink(next, path);
    }
  } else if (stat.isDirectory()) {
    for (const entry of await readdir(path)) {
      await retargetCopied(join(path, entry), from, to);
    }
  } else if (stat.isFile()) {
    const content = await readFile(path);
    if (from.some((root) => content.includes(root))) {
      // Written in place, so the file keeps its mode.
      await writeFile(
        path,
        retarget(content.toString("latin1"), from.map(asBytes), asBytes(to)),
        "latin1",
      );
    }
  }
}

/**
 * The environment a re-run check gets: enough to find tools and caches, and
 * none of the job's credentials, so a check cannot reach more than the
 * judge's session could.
 */
function checkEnvironment(
  source: NodeJS.ProcessEnv,
  tempDir: string,
): NodeJS.ProcessEnv {
  return {
    ...pickEnv(source, ["LANG"]),
    PATH: SANDBOX_PATH,
    HOME: tempDir,
    TMPDIR: tempDir,
    GIT_NO_REPLACE_OBJECTS: "1",
    CI: "true",
  };
}

/**
 * Runs the checks a re-check cited again, in a clean workspace laid out like
 * the judge's: a fresh checkout of the head at `evidence/head`, and the
 * scripts the judge saved at `evidence/checks`. Factory decides from these
 * exit codes only, never from the ones the judge reported. Checks run in the
 * order cited, and stop at the first that passes and covers a changed path.
 * Output is discarded: it is pull request code's, and only the exit code is
 * evidence. Isolation failures propagate; an unavailable checkout leaves every
 * check unrun.
 */
export async function rerunCitedChecks(
  options: RerunCitedChecksOptions,
): Promise<AutoapproveCheckRun[]> {
  const env = options.env ?? process.env;
  const checkTimeoutMs = options.checkTimeoutMs ?? CHECK_TIMEOUT_MS;
  const deadline = Date.now() + ALL_CHECKS_TIMEOUT_MS;
  const changed = new Set(
    options.evidence.incremental?.focus.paths.map(({ path }) => path) ?? [],
  );
  const runs: AutoapproveCheckRun[] = [];
  let rootDir: string | undefined;
  try {
    rootDir = await realpath(
      await mkdtemp(join(tmpdir(), "autoapprove-checks-")),
    );
    const workspace = rootDir;
    const evidenceDir = join(workspace, "evidence");
    const headTreeDir = join(evidenceDir, "head");
    await mkdir(headTreeDir, { recursive: true });
    const headTree = { cwd: headTreeDir };
    // A copy, not a fetch: a blobless clone cannot serve its own history, and
    // already holds every file of the head. The judge ran in a copy of its
    // workspace, so this repository is as the runner fetched it.
    await cp(join(options.repoDir, ".git"), join(headTreeDir, ".git"), {
      recursive: true,
    });
    await git(
      ["checkout", "--quiet", "--force", "--detach", options.headSha],
      headTree,
    );
    const judgeRoots = [
      ...new Set([
        options.evidence.rootDir,
        await realpath(options.evidence.rootDir),
      ]),
    ].sort((a, b) => b.length - a.length);
    const original = join(options.evidence.rootDir, "evidence");
    for (const entry of await readdir(original)) {
      if (entry === "head") continue;
      const target = join(evidenceDir, entry);
      await cp(join(original, entry), target, {
        recursive: true,
        verbatimSymlinks: true,
      });
      await retargetCopied(target, judgeRoots, WORK);
    }
    const childEnv = checkEnvironment(env, join(WORK, "tmp"));
    for (const [index, check] of options.checks.entries()) {
      // The judge ran from its own workspace root; the same paths name the
      // same files here.
      const command = judgeRoots.reduce(
        (value, root) => value.split(root).join(WORK),
        check.command,
      );
      const rejected = rejectCheckCommand(command, env.HOME, tmpdir(), WORK);
      if (rejected) {
        runs.push({ index, outcome: "rejected", reason: rejected });
        continue;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        runs.push({ index, outcome: "skipped", reason: "time_budget" });
        continue;
      }
      const startedAt = Date.now();
      const { code: exitCode, timedOut } = await runIsolated({
        source: workspace,
        command: ["/bin/bash", "--noprofile", "--norc"],
        script: command,
        env: childEnv,
        timeoutMs: Math.min(checkTimeoutMs, remaining),
      });
      const durationMs = Date.now() - startedAt;
      runs.push(
        timedOut
          ? { index, outcome: "timed_out", durationMs }
          : exitCode === null
            ? { index, outcome: "failed_to_start", durationMs }
            : { index, outcome: "ran", exitCode, durationMs },
      );
      console.log(
        `Autoapprove check ${index + 1} of ${options.checks.length}: ${
          timedOut ? "timed out" : `exit ${exitCode ?? "none"}`
        } in ${(durationMs / 1000).toFixed(1)}s`,
      );
      if (
        exitCode === 0 &&
        !timedOut &&
        check.covers.some((path) => changed.has(path.replace(/^\.\//u, "")))
      ) {
        break;
      }
    }
  } catch (error) {
    if (
      error instanceof AutoapproveError &&
      error.reason === "isolation_unavailable"
    )
      throw error;
    console.warn(
      `Autoapprove cited checks could not be re-run: ${describeFailure(error)}`,
    );
    const ran = new Set(runs.map(({ index }) => index));
    for (const index of options.checks.keys()) {
      if (!ran.has(index)) {
        runs.push({ index, outcome: "skipped", reason: "workspace_failed" });
      }
    }
  } finally {
    if (rootDir) {
      await rm(rootDir, REMOVE_WORKSPACE_OPTIONS).catch(() => undefined);
    }
  }
  return runs;
}
