import { spawn } from "node:child_process";
import { existsSync, readlinkSync, realpathSync } from "node:fs";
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
import { parse as parseShell } from "shell-quote";
import { pickEnv } from "../../utils/env";
import { git } from "./evidence/git";
import { REMOVE_WORKSPACE_OPTIONS } from "./evidence/workspace";
import { describeFailure } from "./plan";
import type {
  AutoapproveCheckRun,
  AutoapproveEvidenceWorkspace,
} from "./types";
import type { AutoapproveVerdict } from "./verdict";

const CHECK_TIMEOUT_MS = 300_000;
const ALL_CHECKS_TIMEOUT_MS = 600_000;
const KILL_GRACE_MS = 5_000;

type RerunCitedChecksOptions = {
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

const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/u;
const REDIR_OPS = new Set([
  "<",
  ">",
  ">>",
  "<>",
  ">|",
  "&>",
  "&>>",
  "<&",
  ">&",
]);

function splitUnquotedLines(command: string): string[] {
  const lines: string[] = [];
  let start = 0;
  let quote: "'" | '"' | undefined;
  let escaped = false;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = undefined;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "\n") {
      lines.push(command.slice(start, i));
      start = i + 1;
    }
  }
  lines.push(command.slice(start));
  return lines;
}

function resolvePhysicalPath(base: string, raw: string): string {
  let current = raw.startsWith("/") ? "/" : base;
  for (const segment of raw.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      current = posix.dirname(current);
      continue;
    }
    current = posix.join(current, segment);
    try {
      current = realpathSync(current);
    } catch {
      try {
        const target = readlinkSync(current);
        current = target.startsWith("/")
          ? posix.normalize(target)
          : posix.resolve(posix.dirname(current), target);
      } catch {
        // Missing path segment; keep lexical resolution from the last real ancestor.
      }
    }
  }
  return current;
}

function hasGlobMeta(segment: string): boolean {
  return /[*?[]/u.test(segment);
}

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
  let physicalWorkspace: string | undefined;
  if (workspace !== undefined) {
    try {
      physicalWorkspace = realpathSync(workspace).replace(/\/+$/u, "");
    } catch {
      // Lexical-only checks still work when workspaceDir does not exist on disk.
    }
  }
  const isUnder = (path: string, root: string) =>
    path === root || path.startsWith(`${root}/`);
  if (EXPANDED_PATH.test(command)) return "expanded_path";

  const baseWorkspace = physicalWorkspace ?? workspace;
  const resolveRelative = (base: string, raw: string) =>
    physicalWorkspace
      ? resolvePhysicalPath(base, raw)
      : workspace
        ? posix.resolve(base, raw)
        : posix.normalize(posix.join(base, raw));
  const escapesWorkspace = (resolved: string) =>
    baseWorkspace
      ? !isUnder(resolved, baseWorkspace)
      : resolved === ".." || resolved.startsWith("../");

  const checkWord = (
    word: string,
    cwd: string,
    commandPosition = false,
  ): string | undefined => {
    if (commandPosition && !word.includes("/") && !word.startsWith("~")) {
      return undefined;
    }
    for (const raw of word.split(/[\s"'`=()<>]+/u)) {
      if (!raw) continue;
      if (raw.startsWith("~")) return "home_path";
      if (raw.startsWith("/")) {
        // `/tmp/ws/../x` is `/tmp/x`.
        const token = posix.normalize(raw);
        if (workspace && isUnder(token, workspace)) {
          if (physicalWorkspace) {
            const physical = resolvePhysicalPath("/", raw);
            if (!isUnder(physical, physicalWorkspace)) return "outside_path";
          }
          continue;
        }
        if (physicalWorkspace && isUnder(token, physicalWorkspace)) {
          const physical = resolvePhysicalPath("/", raw);
          if (!isUnder(physical, physicalWorkspace)) return "outside_path";
          continue;
        }
        if (roots.some((root) => isUnder(token, root))) {
          return "outside_path";
        }
        continue;
      }
      const normalized = posix.normalize(raw);
      if (normalized === ".." || normalized.startsWith("../")) {
        const resolved = resolveRelative(cwd, raw);
        if (escapesWorkspace(resolved)) return "outside_path";
      } else if (physicalWorkspace) {
        const resolved = resolvePhysicalPath(cwd, raw);
        if (!isUnder(resolved, physicalWorkspace)) return "outside_path";
      }
    }
    return undefined;
  };

  type GlobOptionState = {
    dotglob: boolean;
    nocaseglob: boolean;
    extglob: boolean;
    globIgnore: boolean;
    unknown: boolean;
  };
  const globState: GlobOptionState = {
    dotglob: false,
    nocaseglob: false,
    extglob: false,
    globIgnore: false,
    unknown: false,
  };
  const persistedGlobState: GlobOptionState = { ...globState };
  const enableGlobOpt = (key: keyof GlobOptionState) => {
    globState[key] = true;
    persistedGlobState[key] = true;
  };
  const disableGlobOpt = (key: keyof GlobOptionState, persist: boolean) => {
    globState[key] = false;
    if (persist) persistedGlobState[key] = false;
  };
  const mergePersistedGlobState = () => {
    globState.dotglob ||= persistedGlobState.dotglob;
    globState.nocaseglob ||= persistedGlobState.nocaseglob;
    globState.extglob ||= persistedGlobState.extglob;
    globState.globIgnore ||= persistedGlobState.globIgnore;
    globState.unknown ||= persistedGlobState.unknown;
  };
  const updateGlobOptions = (
    cmdWords: string[],
    assignments: string[],
    persistUnset: boolean,
  ) => {
    if (cmdWords.length === 0) {
      for (const assignment of assignments) {
        const match = /^GLOBIGNORE=(.*)$/u.exec(assignment);
        if (!match) continue;
        if (match[1]!.length > 0) enableGlobOpt("globIgnore");
        else disableGlobOpt("globIgnore", persistUnset);
      }
      return;
    }
    const effective = cmdWords[0] === "builtin" ? cmdWords.slice(1) : cmdWords;
    const cmd = effective[0];
    if (!cmd) return;
    const args = effective.slice(1);
    if (cmd === "source" || cmd === "." || cmd === "eval") {
      enableGlobOpt("unknown");
      return;
    }
    if (cmd === "unset") {
      if (args.includes("GLOBIGNORE")) {
        disableGlobOpt("globIgnore", persistUnset);
      }
      return;
    }
    if (
      cmd === "export" ||
      cmd === "declare" ||
      cmd === "typeset" ||
      cmd === "local"
    ) {
      for (const arg of args) {
        const match = /^GLOBIGNORE=(.*)$/u.exec(arg);
        if (!match) continue;
        if (match[1]!.length > 0) enableGlobOpt("globIgnore");
        else disableGlobOpt("globIgnore", persistUnset);
      }
      return;
    }
    if (cmd === "shopt") {
      let mode: "set" | "unset" | undefined;
      let shellSetOption = false;
      let idx = 0;
      while (idx < args.length) {
        const arg = args[idx]!;
        if (arg === "--") {
          idx += 1;
          break;
        }
        if (!arg.startsWith("-") || arg === "-") break;
        if (arg.includes("o")) shellSetOption = true;
        if (arg.includes("s")) mode = "set";
        if (arg.includes("u")) mode = "unset";
        idx += 1;
      }
      if (shellSetOption || !mode) return;
      for (const opt of args.slice(idx)) {
        if (opt === "dotglob" || opt === "nocaseglob" || opt === "extglob") {
          if (mode === "set") enableGlobOpt(opt);
          else disableGlobOpt(opt, persistUnset);
        }
      }
    }
  };

  const checkGlobPattern = (
    pattern: string,
    cwd: string,
  ): string | undefined => {
    const lexicalRejected = checkWord(pattern, cwd);
    if (lexicalRejected) return lexicalRejected;
    if (!physicalWorkspace) return undefined;

    const isAbsolute = pattern.startsWith("/");
    const segments = pattern.split("/").filter((s) => s.length > 0);
    let firstGlob = segments.findIndex(hasGlobMeta);
    if (firstGlob === -1) return undefined;
    const prefix = segments.slice(0, firstGlob).join("/");
    const globSegments = segments.slice(firstGlob);
    if (globSegments.includes("..")) return "outside_path";
    const scanDir = isAbsolute
      ? resolvePhysicalPath("/", `/${prefix}`)
      : prefix
        ? resolvePhysicalPath(cwd, prefix)
        : cwd;
    if (!isUnder(scanDir, physicalWorkspace)) {
      return isAbsolute && !roots.some((root) => isUnder(scanDir, root))
        ? undefined
        : "outside_path";
    }
    if (!existsSync(scanDir)) return undefined;

    if (globState.nocaseglob || globState.extglob || globState.unknown) {
      return "unsupported_syntax";
    }
    const matchDotfiles = globState.dotglob || globState.globIgnore;

    // Validate each glob prefix level so directory symlinks matched by an
    // intermediate wildcard (e.g. `evidence/head/*/probe.sh`) are caught
    // without following symlinks into cycles.
    try {
      for (let i = 0; i < globSegments.length; i += 1) {
        const levelPattern = globSegments.slice(0, i + 1).join("/");
        const glob = new Bun.Glob(levelPattern);
        for (const match of glob.scanSync({
          cwd: scanDir,
          dot: matchDotfiles,
          onlyFiles: false,
          followSymlinks: false,
        })) {
          if (
            !isUnder(resolvePhysicalPath(scanDir, match), physicalWorkspace)
          ) {
            return "outside_path";
          }
        }
      }
    } catch {
      return "outside_path";
    }
    return undefined;
  };

  const parseCdTarget = (
    words: string[],
  ): { physical: boolean; target: string | undefined } | undefined => {
    if (words[0] !== "cd") return undefined;
    let physical = false;
    let idx = 1;
    while (idx < words.length) {
      const arg = words[idx]!;
      if (arg === "--") {
        idx += 1;
        break;
      }
      if (arg === "-P") {
        physical = true;
        idx += 1;
        continue;
      }
      if (arg === "-L") {
        physical = false;
        idx += 1;
        continue;
      }
      break;
    }
    if (idx === words.length) return { physical, target: undefined };
    if (idx === words.length - 1) return { physical, target: words[idx] };
    return undefined;
  };

  for (const line of splitUnquotedLines(command)) {
    let tokens: ReturnType<typeof parseShell>;
    try {
      tokens = parseShell(line, {});
    } catch {
      return "unsupported_syntax";
    }
    mergePersistedGlobState();
    let unconditional = true;
    let logicalCwd = baseWorkspace ?? ".";
    let physicalCwd = baseWorkspace ?? ".";
    let segment: Array<string | { op: string; pattern?: string }> = [];

    const resetCwd = () => {
      logicalCwd = baseWorkspace ?? ".";
      physicalCwd = baseWorkspace ?? ".";
    };

    const flushSegment = (
      nextOp: "&&" | "||" | ";" | undefined,
    ): string | undefined => {
      const followedByAnd = nextOp === "&&";
      const words = segment.every(
        (token): token is string => typeof token === "string",
      )
        ? segment
        : undefined;
      const cdSpec = words ? parseCdTarget(words) : undefined;
      if (cdSpec) {
        const rawTarget = cdSpec.target;
        if (!rawTarget) return "home_path";
        if (rawTarget.startsWith("~")) return "home_path";
        if (rawTarget === "-") {
          resetCwd();
        } else if (cdSpec.physical) {
          const nextPhysical = rawTarget.startsWith("/")
            ? physicalWorkspace
              ? resolvePhysicalPath("/", rawTarget)
              : posix.normalize(rawTarget)
            : resolveRelative(physicalCwd, rawTarget);
          if (escapesWorkspace(nextPhysical)) return "outside_path";
          if (followedByAnd) {
            logicalCwd = nextPhysical;
            physicalCwd = nextPhysical;
          } else {
            resetCwd();
          }
        } else {
          // Bash's default logical `cd` normalizes `..` against logical `$PWD`
          // before resolving symlinks on the target directory.
          const nextLogical = rawTarget.startsWith("/")
            ? posix.normalize(rawTarget)
            : baseWorkspace
              ? posix.resolve(logicalCwd, rawTarget)
              : posix.normalize(posix.join(logicalCwd, rawTarget));
          if (escapesWorkspace(nextLogical)) return "outside_path";
          const nextPhysical = physicalWorkspace
            ? resolvePhysicalPath("/", nextLogical)
            : nextLogical;
          if (escapesWorkspace(nextPhysical)) return "outside_path";
          if (followedByAnd) {
            logicalCwd = nextLogical;
            physicalCwd = nextPhysical;
          } else {
            resetCwd();
          }
        }
        segment = [];
        return undefined;
      }

      let expectCommand = true;
      let redirOp: string | undefined;
      let cmdWords: string[] = [];
      let cmdAssignments: string[] = [];
      const flushSimpleCmd = () => {
        if (cmdWords.length > 0 || cmdAssignments.length > 0) {
          updateGlobOptions(cmdWords, cmdAssignments, unconditional);
          cmdWords = [];
          cmdAssignments = [];
        }
      };
      for (let i = 0; i < segment.length; i += 1) {
        const token = segment[i]!;
        if (typeof token !== "string") {
          if (token.op === "glob" && typeof token.pattern === "string") {
            const rejected = checkGlobPattern(token.pattern, physicalCwd);
            if (rejected) return rejected;
            if (redirOp) {
              redirOp = undefined;
            } else {
              expectCommand = false;
            }
          } else if (REDIR_OPS.has(token.op)) {
            redirOp = token.op;
          } else if (
            token.op === "|" ||
            token.op === "(" ||
            token.op === ")" ||
            token.op === "&"
          ) {
            flushSimpleCmd();
            redirOp = undefined;
            expectCommand = true;
          } else {
            redirOp = undefined;
          }
          continue;
        }
        if (redirOp) {
          const isFdDup =
            (redirOp === ">&" || redirOp === "<&") &&
            /^(?:\d+|-)$/u.test(token);
          redirOp = undefined;
          if (!isFdDup) {
            const rejected = checkWord(token, physicalCwd, false);
            if (rejected) return rejected;
          }
          continue;
        }
        const nextToken = segment[i + 1];
        if (
          expectCommand &&
          /^\d+$/u.test(token) &&
          typeof nextToken === "object" &&
          nextToken !== null &&
          REDIR_OPS.has(nextToken.op)
        ) {
          continue;
        }
        const isEnvAssignment = expectCommand && ENV_ASSIGNMENT.test(token);
        const rejected = checkWord(
          token,
          physicalCwd,
          expectCommand && !isEnvAssignment,
        );
        if (rejected) return rejected;
        if (isEnvAssignment) {
          cmdAssignments.push(token);
        } else {
          cmdWords.push(token);
          expectCommand = false;
        }
      }
      flushSimpleCmd();

      if (!followedByAnd) resetCwd();
      if (nextOp === ";") {
        unconditional = true;
        mergePersistedGlobState();
      } else if (nextOp === "||") {
        unconditional = false;
        mergePersistedGlobState();
      } else if (nextOp === "&&") {
        unconditional = false;
      }
      segment = [];
      return undefined;
    };

    for (const token of tokens) {
      if (typeof token === "string") {
        segment.push(token);
        continue;
      }
      if (!("op" in token)) {
        break;
      }
      if (token.op === "glob") {
        segment.push(token);
        continue;
      }
      if (token.op === "&&" || token.op === "||" || token.op === ";") {
        const rejected = flushSegment(token.op);
        if (rejected) return rejected;
        continue;
      }
      segment.push(token);
    }
    const rejected = flushSegment(undefined);
    if (rejected) return rejected;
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
    ...pickEnv(source, ["PATH", "HOME", "LANG"]),
    TMPDIR: tempDir,
    CI: "true",
  };
}

function runOne(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<{ exitCode: number | null; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn("bash", ["--noprofile", "--norc", "-c", command], {
      cwd,
      env,
      detached: true,
      stdio: "ignore",
    });
    let timedOut = false;
    const killGroup = (signal: NodeJS.Signals) => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, signal);
      } catch {
        // The group is already gone.
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup("SIGTERM");
      setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS).unref();
    }, timeoutMs);
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ exitCode: null, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      // A check that leaves a server or watcher behind must not outlive it.
      killGroup("SIGKILL");
      resolve({ exitCode: timedOut ? null : code, timedOut });
    });
  });
}

/**
 * Runs the checks a re-check cited again, in a clean workspace laid out like
 * the judge's: a fresh worktree of the head at `evidence/head`, and the
 * scripts the judge saved at `evidence/checks`. Factory decides from these
 * exit codes only, never from the ones the judge reported. Checks run in the
 * order cited, and stop at the first that passes and covers a changed path.
 * Output is discarded: it is pull request code's, and only the exit code is
 * evidence. Never throws: a workspace that cannot be built leaves every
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
  let headTreeDir: string | undefined;
  try {
    rootDir = await realpath(
      await mkdtemp(join(tmpdir(), "autoapprove-checks-")),
    );
    const workspace = rootDir;
    const tempDir = join(workspace, "tmp");
    await mkdir(join(workspace, "evidence"), { recursive: true });
    // Longest first, so a root that contains the other is replaced whole.
    const judgeRoots = [
      ...new Set([
        options.evidence.rootDir,
        await realpath(options.evidence.rootDir),
      ]),
    ].sort((left, right) => right.length - left.length);
    // Everything but the head checkout: a saved script may read the diff,
    // the interdiff, or the focus list beside it. The scripts are the
    // judge's own, so a file it edited there gives it nothing it lacked.
    const evidenceDir = join(options.evidence.rootDir, "evidence");
    const copied = (await readdir(evidenceDir)).filter(
      (entry) => entry !== "head",
    );
    // Lays out everything but the head tree afresh, dropping whatever an
    // earlier check left beside it.
    const stageEvidence = async () => {
      for (const entry of await readdir(workspace)) {
        if (entry === "evidence") continue;
        await rm(join(workspace, entry), REMOVE_WORKSPACE_OPTIONS);
      }
      for (const entry of await readdir(join(workspace, "evidence"))) {
        if (entry === "head") continue;
        await rm(join(workspace, "evidence", entry), REMOVE_WORKSPACE_OPTIONS);
      }
      await mkdir(tempDir);
      for (const entry of copied) {
        const target = join(workspace, "evidence", entry);
        await cp(join(evidenceDir, entry), target, {
          recursive: true,
          verbatimSymlinks: true,
        });
        await retargetCopied(target, judgeRoots, workspace);
      }
    };
    await stageEvidence();
    headTreeDir = join(workspace, "evidence", "head");
    const headTree = { cwd: headTreeDir };
    await git(["worktree", "add", "--detach", headTreeDir, options.headSha], {
      cwd: options.repoDir,
    });
    const childEnv = checkEnvironment(env, tempDir);
    let dirty = false;
    for (const [index, check] of options.checks.entries()) {
      // The judge ran from its own workspace root; the same paths name the
      // same files here.
      const command = judgeRoots.reduce(
        (value, root) => value.split(root).join(workspace),
        check.command,
      );
      if (deadline - Date.now() <= 0) {
        runs.push({ index, outcome: "skipped", reason: "time_budget" });
        continue;
      }
      if (dirty) {
        // A check that failed after changing the head tree, a saved script,
        // or a temp file must not make a later one pass. Ignored files, such
        // as dependencies a check installed, are kept for the next.
        await git(["reset", "--quiet", "--hard", options.headSha], headTree);
        await git(["clean", "--quiet", "--force", "-d"], headTree);
        await stageEvidence();
        dirty = false;
      }
      const rejected = rejectCheckCommand(
        command,
        env.HOME,
        tmpdir(),
        workspace,
      );
      if (rejected) {
        runs.push({ index, outcome: "rejected", reason: rejected });
        continue;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        runs.push({ index, outcome: "skipped", reason: "time_budget" });
        continue;
      }
      dirty = true;
      const startedAt = Date.now();
      const { exitCode, timedOut } = await runOne(
        command,
        workspace,
        childEnv,
        Math.min(checkTimeoutMs, remaining),
      );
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
    if (headTreeDir) {
      await git(["worktree", "remove", "--force", headTreeDir], {
        cwd: options.repoDir,
      }).catch(() => undefined);
    }
    if (rootDir) {
      await rm(rootDir, REMOVE_WORKSPACE_OPTIONS).catch(() => undefined);
    }
  }
  return runs;
}
