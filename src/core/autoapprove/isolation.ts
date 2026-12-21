import { randomBytes, randomInt } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  chmod,
  copyFile,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  open,
  opendir,
  readlink,
  rm,
} from "node:fs/promises";
import { dirname, join, normalize } from "node:path";
import { AutoapproveError } from "./types";

const SYSTEM_PATH = "/usr/sbin:/usr/bin:/sbin:/bin";
const LIMIT = 16 * 1024 * 1024;
export const WORK = "/work";
/** The action's runtime, then the system directories the job's judge had. */
export const SANDBOX_PATH =
  "/tools:/usr/sbin:/usr/bin:/sbin:/bin:/usr/local/bin";
type Output = { code: number; stdout: string; timedOut?: boolean };
export type Runner = (
  args: string[],
  input?: string,
  timeoutMs?: number,
) => Promise<Output>;

/** The argv that runs `args` as root with none of this environment. */
export function privileged(args: string[], timeoutMs?: number): string[] {
  return [
    ...(process.getuid?.() === 0 ? [] : ["/usr/bin/sudo", "-n", "--"]),
    "/usr/bin/env",
    "-i",
    `PATH=${SYSTEM_PATH}`,
    ...(timeoutMs === undefined
      ? []
      : ["/usr/bin/timeout", "--verbose", "-k", "2", `${timeoutMs / 1000}s`]),
    ...args,
  ];
}

const run: Runner = async (args, input, timeoutMs = 30000) => {
  const child = Bun.spawn(privileged(args, timeoutMs), {
    cwd: "/",
    env: { PATH: SYSTEM_PATH },
    stdin: input ? Buffer.from(input) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const chunks: Buffer[] = [];
  let bytes = 0;
  const read = async () => {
    for await (const chunk of child.stdout) {
      bytes += chunk.length;
      if (bytes <= LIMIT) chunks.push(Buffer.from(chunk));
    }
  };
  const [code, diagnostics] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
    read(),
  ]);
  if (bytes > LIMIT)
    throw new AutoapproveError(
      "judge_exec_failed",
      "Judge output exceeded 16 MiB",
    );
  return {
    code,
    stdout: Buffer.concat(chunks).toString(),
    timedOut: diagnostics.includes("timeout: sending signal"),
  };
};

function unavailable(stage: string) {
  return new AutoapproveError(
    "isolation_unavailable",
    `Autoapprove isolation unavailable (${stage}). Use Linux with root or passwordless sudo, useradd/userdel, setpriv, Python 3 and bubblewrap with PID and mount namespaces.`,
  );
}

// Run as root for one account, by its user id, in one of three ways.
// "check" passes if nothing on this machine uses the id and a process given
// it can be seen and killed. "run" starts a command and, when it exits or
// this process is told to stop, kills everything the account still runs:
// processes the session detached would otherwise hold its output open.
// "kill" does only that, and passes once nothing is left.
//
// A process counts as gone once it is a zombie with no thread left: it holds
// no file or memory and cannot run again, and only its parent can clear it,
// which pid 1 of a container may never do. A zombie whose threads live on
// (its first thread exited alone) still counts.
const SUPERVISE = `import os,signal,sys,time
uid=int(sys.argv[1])
if uid<1000: sys.exit(64)
def live():
    found=[]
    for name in os.listdir("/proc"):
        if not name.isdigit(): continue
        try:
            with open("/proc/"+name+"/status") as f: lines=f.read().splitlines()
        except OSError: continue
        fields=dict(line.split(":",1) for line in lines if ":" in line)
        gone=fields.get("State","").split()[:1] in (["Z"],["X"]) and fields.get("Threads","").strip()=="1"
        if str(uid) in fields.get("Uid","").split() and not gone: found.append(int(name))
    return found
def become():
    os.setgroups([])
    os.setresgid(uid,uid,uid)
    os.setresuid(uid,uid,uid)
    if os.getresuid()!=(uid,uid,uid): os._exit(1)
def kill_all():
    for attempt in range(300):
        for pid in live():
            try: os.kill(pid,signal.SIGKILL)
            except OSError: pass
        helper=os.fork()
        if helper==0:
            try:
                become()
                os.kill(-1,signal.SIGKILL)
            finally: os._exit(0)
        os.waitpid(helper,0)
        try:
            while os.waitpid(-1,os.WNOHANG)[0]: pass
        except ChildProcessError: pass
        if not live(): return True
        time.sleep(0.01)
    return False
def check():
    import pwd
    try:
        pwd.getpwuid(uid)
        return 43
    except KeyError: pass
    if live(): return 43
    r,w=os.pipe()
    probe=os.fork()
    if probe==0:
        try:
            os.close(r)
            become()
            os.write(w,b"x")
            signal.pause()
        finally: os._exit(1)
    os.close(w)
    seen=os.read(r,1)==b"x" and probe in live()
    return 0 if kill_all() and seen else 42
def run(argv):
    import ctypes
    prctl=ctypes.CDLL(None,use_errno=True).prctl
    for option,value in ((36,1),(1,signal.SIGTERM)):
        prctl(ctypes.c_int(option),ctypes.c_ulong(value),ctypes.c_ulong(0),ctypes.c_ulong(0),ctypes.c_ulong(0))
    stops={signal.SIGTERM,signal.SIGINT,signal.SIGHUP}
    old=signal.pthread_sigmask(signal.SIG_BLOCK,stops|{signal.SIGCHLD})
    child=os.fork()
    if child==0:
        try:
            signal.pthread_sigmask(signal.SIG_SETMASK,old)
            os.execv(argv[0],argv)
        finally: os._exit(127)
    code=None
    while code is None:
        sig=signal.sigwait(stops|{signal.SIGCHLD})
        if sig!=signal.SIGCHLD:
            code=128+sig
            break
        while True:
            try: pid,status=os.waitpid(-1,os.WNOHANG)
            except ChildProcessError: break
            if pid==0: break
            if pid==child: code=os.WEXITSTATUS(status) if os.WIFEXITED(status) else 128+os.WTERMSIG(status)
    kill_all()
    return code
mode=sys.argv[2]
if mode=="check": sys.exit(check())
if mode=="run": sys.exit(run(sys.argv[3:]))
sys.exit(0 if kill_all() else 42)`;

const supervise = (uid: number, ...mode: string[]) => [
  "/usr/bin/python3",
  "-I",
  "-S",
  "-c",
  SUPERVISE,
  String(uid),
  ...mode,
];

// An id of the account's own. useradd would take the next free one, which a
// container job's image can share with the files of the job's checkout.
async function freeUid(runner: Runner) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const uid = randomInt(20000, 60000);
    const { code } = await runner(supervise(uid, "check"));
    if (code === 0) return uid;
    if (code !== 43) break;
  }
  throw unavailable("no free user id");
}

async function reap(uid: number, runner: Runner) {
  const { code } = await runner(supervise(uid, "kill"));
  if (code === 42) throw unavailable("processes remain");
  if (code !== 0) throw unavailable("process verification");
}

export type CopyLimits = {
  /** Names the files in a refusal, as in "too many saved scripts". */
  what: string;
  bytes: number;
  entries: number;
  /** Adds to files that exist instead of refusing them. */
  append?: boolean;
  /** Leaves out anything but a plain file instead of refusing the tree. */
  skipOthers?: boolean;
};

/**
 * Copies a tree a session wrote. Only once its account has no process left:
 * never traverse a link or open a device, and bound the entire tree, not
 * just each file.
 */
export async function copySessionFiles(
  from: string,
  to: string,
  limits: CopyLimits,
) {
  let { bytes, entries } = limits;
  const { what } = limits;
  const copy = async (from: string, to: string, depth: number) => {
    if (depth > 16) throw unavailable(`${what} depth`);
    await mkdir(to, { recursive: true });
    for await (const entry of await opendir(from)) {
      if (--entries < 0) throw unavailable(`too many ${what}s`);
      const path = join(from, entry.name);
      const dest = join(to, entry.name);
      const stat = await lstat(path);
      if (stat.isDirectory()) await copy(path, dest, depth + 1);
      else if (stat.isFile() && stat.nlink === 1) {
        if (stat.size > bytes)
          throw unavailable(`${what}s exceed ${limits.bytes} bytes`);
        bytes -= stat.size;
        const source = await open(
          path,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        try {
          const target = await open(
            dest,
            constants.O_WRONLY |
              constants.O_CREAT |
              constants.O_NOFOLLOW |
              (limits.append ? constants.O_APPEND : constants.O_EXCL),
            stat.mode & 0o755,
          );
          try {
            const chunk = Buffer.alloc(Math.min(stat.size, 1 << 20));
            for (let left = stat.size; left > 0; ) {
              const { bytesRead } = await source.read(
                chunk,
                0,
                Math.min(chunk.length, left),
              );
              if (!bytesRead) throw unavailable(`short ${what} read`);
              await target.write(chunk, 0, bytesRead);
              left -= bytesRead;
            }
          } finally {
            await target.close();
          }
        } finally {
          await source.close();
        }
      } else if (!limits.skipOthers) throw unavailable(`invalid ${what}`);
    }
  };
  await copy(from, to, 0);
}

async function collectChecks(work: string, source: string) {
  const evidence = join(work, "evidence");
  const checks = join(evidence, "checks");
  if (
    !(await lstat(evidence)).isDirectory() ||
    !(await lstat(checks)).isDirectory()
  )
    throw unavailable("invalid checks directory");
  const dest = join(source, "evidence", "checks");
  await rm(dest, { recursive: true, force: true });
  await copySessionFiles(checks, dest, {
    what: "saved script",
    bytes: LIMIT,
    entries: 1024,
  });
}

// sudo can reset the environment, and env NAME=value exposes credentials
// through cmdline. Decode stdin only after dropping privileges. Unless the
// request keeps it, stderr is dropped: the session could otherwise write the
// line that reports a timeout.
const EXEC = `import json,os,sys
err=os.dup(2)
os.dup2(os.open("/dev/null",os.O_WRONLY),2)
request=json.load(sys.stdin)
args=request["command"]
if "script" in request:
    fd=os.memfd_create("check",0)
    os.write(fd,request["script"].encode())
    os.lseek(fd,0,os.SEEK_SET)
    args.append("/proc/self/fd/"+str(fd))
    os.dup2(2,1)
if request.get("stderr"):
    os.dup2(err,2)
os.close(err)
os.execve(args[0],args,request["env"])`;

/** What a session reads from stdin, as JSON, before it starts. */
export type SandboxRequest = {
  command: string[];
  env: NodeJS.ProcessEnv;
  /** Appended to the command as a file only it can read. */
  script?: string;
  /** Keeps the command's stderr. */
  stderr?: boolean;
};

export type Mount =
  /** A path of this machine, read-only in the sandbox. */
  | { from: string; to: string; optional?: boolean }
  /** A directory of the account's own, by its path under `work`. */
  | { own: string; to: string };

export type Sandbox = {
  /** The account's directory on this machine, WORK in the sandbox. */
  work: string;
  /** Run as root, reads a SandboxRequest and runs it as the account. */
  command: string[];
};

type Isolation<T> = {
  /** Fills the account's directory before the account owns it. */
  populate?: (work: string) => Promise<void>;
  /** Copied, and run in the sandbox as /tools/droid. */
  droid?: string;
  mounts?: Mount[];
  /** Where the session starts. WORK when unset. */
  cwd?: string;
  /** Nothing starts unless the sandbox can execute this. */
  executable?: string;
  /**
   * Reads what the session left in `work`, which is this user's again by
   * then. Runs once the account has no process left, with no result when the
   * session threw.
   */
  collect?: (work: string, result: T | undefined) => Promise<void>;
};

class SessionFailure {
  constructor(readonly cause: unknown) {}
}

// What the sandbox has before any mount a session asks for.
const RESERVED = [
  WORK,
  "/usr",
  "/etc",
  "/tools",
  "/proc",
  "/dev",
  "/tmp",
  "/bin",
  "/sbin",
  "/lib",
  "/lib32",
  "/lib64",
];
const covers = (directory: string, path: string) =>
  path === directory || path.startsWith(`${directory}/`);

// A mount may sit inside what the sandbox has, such as a checkout under /tmp,
// but must not replace any of it, nor reach into the account's own directory.
function validMount(to: string) {
  return (
    to.startsWith("/") &&
    to !== "/" &&
    to === normalize(to) &&
    !covers(WORK, to) &&
    !RESERVED.some((reserved) => covers(to, reserved))
  );
}

// Directories bwrap makes on the way to a mount point are root's alone. Ones
// the sandbox or another mount already has keep their mode.
function ancestors(mounts: Mount[]): string[] {
  const targets = mounts.map((mount) => mount.to);
  const existing = [...targets, ...RESERVED.filter((dir) => dir !== "/tmp")];
  const found = new Set<string>();
  for (const to of targets)
    for (let dir = dirname(to); dir !== "/"; dir = dirname(dir))
      if (dir !== "/tmp" && !existing.some((has) => covers(has, dir)))
        found.add(dir);
  return [...found].sort();
}

/**
 * Runs `session` against a sandbox whose only user is an account made for it
 * and removed after it: no sudo, no capabilities, its own process tree, and
 * of this machine's files only the system's and the mounts named here.
 * Throws what `session` throws; anything else is isolation_unavailable.
 */
export async function isolate<T>(
  options: Isolation<T>,
  session: (sandbox: Sandbox) => Promise<T>,
  runner: Runner = run,
): Promise<T> {
  if (process.platform !== "linux") throw unavailable("not Linux");
  const user = `aa-${randomBytes(10).toString("hex")}`;
  const checked = async (args: string[]) => {
    if ((await runner(args)).code !== 0) throw unavailable(args[0] ?? "setup");
  };
  try {
    await checked(["/usr/bin/true"]);
    const temp = await lstat("/tmp");
    if (!temp.isDirectory() || temp.uid !== 0 || !(temp.mode & 0o1000))
      throw unavailable("unsafe /tmp");
    const parent = await mkdtemp("/tmp/autoapprove-user-");
    const work = join(parent, "work");
    let created = false;
    try {
      await mkdir(work);
      await options.populate?.(work);
      await mkdir(join(work, "home", ".config"), { recursive: true });
      await mkdir(join(work, "tmp"), { recursive: true });
      await chmod(work, 0o755);
      const mounts: string[] = [];
      const bind = (path: string, target = path) =>
        mounts.push("--ro-bind", path, target);
      // The system as installed: a toolchain is spread over /usr (headers,
      // libexec, /usr/local), and Debian reaches awk, cc and which through
      // /etc/alternatives. Of /etc, only files that configure those tools:
      // the rest can hold a machine's registry or git credentials.
      for (const path of [
        "/usr",
        "/etc/passwd",
        "/etc/group",
        "/etc/resolv.conf",
        "/etc/hosts",
        "/etc/ssl/certs",
      ])
        bind(path);
      for (const path of [
        "/etc/alternatives",
        "/etc/ssl/openssl.cnf",
        "/etc/pki",
        "/etc/ld.so.cache",
        "/etc/nsswitch.conf",
        "/etc/localtime",
        "/etc/os-release",
        "/etc/mime.types",
        "/etc/protocols",
        "/etc/services",
      ])
        mounts.push("--ro-bind-try", path, path);
      // /bin and the like are links into /usr on a merged system, and
      // directories of their own elsewhere.
      for (const path of ["/bin", "/sbin", "/lib", "/lib32", "/lib64"]) {
        const stat = await lstat(path).catch(() => undefined);
        if (stat?.isSymbolicLink())
          mounts.push("--symlink", await readlink(path), path);
        else if (stat?.isDirectory()) bind(path);
      }
      bind(process.execPath, "/tools/bun");
      if (options.droid) {
        await access(options.droid, constants.X_OK);
        const binary = join(parent, "droid");
        await copyFile(options.droid, binary);
        await chmod(binary, 0o555);
        bind(binary, "/tools/droid");
      }
      // After /tmp and WORK, and outermost first, so nothing covers them.
      const added = [...(options.mounts ?? [])].sort(
        (a, b) => a.to.length - b.to.length,
      );
      if (!added.every((mount) => validMount(mount.to)))
        throw unavailable("mount over the sandbox");
      const extra = added.flatMap((mount) =>
        "own" in mount
          ? ["--bind", join(work, mount.own), mount.to]
          : [
              mount.optional ? "--ro-bind-try" : "--ro-bind",
              mount.from,
              mount.to,
            ],
      );
      const uid = await freeUid(runner);
      await checked([
        "/usr/sbin/useradd",
        "-M",
        "-U",
        "-u",
        String(uid),
        "-s",
        "/usr/sbin/nologin",
        "-d",
        "/nonexistent",
        "-p",
        "!",
        user,
      ]);
      created = true;
      let result: T | undefined;
      let failure: SessionFailure | undefined;
      try {
        // Its group must have the same id: a group that already had it would
        // otherwise lend the session its files.
        await checked([
          "/bin/sh",
          "-c",
          'test "$(id -u "$1")" = "$2" && test "$(id -g "$1")" = "$2" && test "$(id -G "$1")" = "$2"',
          "sh",
          user,
          String(uid),
        ]);
        const drop = [
          "/usr/bin/setpriv",
          `--reuid=${uid}`,
          `--regid=${uid}`,
          "--clear-groups",
          "--bounding-set=-all",
        ];
        await checked([
          ...drop,
          "/bin/sh",
          "-c",
          'test "$(id -u)" = "$1" && test "$(id -G)" = "$1"',
          "sh",
          String(uid),
        ]);
        const sudo = Bun.which("sudo", { PATH: SYSTEM_PATH });
        // Any failure is a refusal: sudo exits 1 here, and sudo-rs panics
        // with 101 where it cannot change user.
        if (sudo)
          await checked([
            ...drop,
            "/bin/sh",
            "-c",
            '! "$@"',
            "sh",
            sudo,
            "-n",
            "/usr/bin/true",
          ]);
        await checked(["/usr/bin/test", "-x", "/usr/sbin/userdel"]);
        await checked(["/usr/bin/chown", "-Rh", `${user}:${user}`, work]);
        const cwd = options.cwd ?? WORK;
        // PID namespace teardown closes pipes even for setsid descendants.
        // The mount allow-list hides even world-readable checkout credentials.
        const sandbox = [
          "/usr/bin/bwrap",
          "--die-with-parent",
          "--new-session",
          "--unshare-pid",
          "--unshare-ipc",
          ...mounts,
          "--proc",
          "/proc",
          "--dev",
          "/dev",
          "--tmpfs",
          "/tmp",
          "--chmod",
          "1777",
          "/tmp",
          "--bind",
          work,
          WORK,
          ...extra,
          ...[
            ...new Set(["/etc", "/etc/ssl", "/tools", ...ancestors(added)]),
          ].flatMap((dir) => ["--chmod", "0755", dir]),
          "--remount-ro",
          "/",
          "--chdir",
          cwd,
          ...drop,
          "--no-new-privs",
        ];
        await checked([
          ...sandbox,
          "/bin/sh",
          "-c",
          'test -r . && test -w /work && test -x "$1" && test -x /usr/bin/python3 && test -x /tools/bun',
          "sh",
          options.executable ?? "",
        ]);
        try {
          result = await session({
            work,
            command: [
              ...supervise(uid, "run"),
              ...sandbox,
              "/usr/bin/python3",
              "-I",
              "-S",
              "-c",
              EXEC,
            ],
          });
        } catch (error) {
          failure = new SessionFailure(error);
        }
      } finally {
        await reap(uid, runner);
      }
      if (options.collect) {
        if (process.getuid?.() !== 0)
          await checked([
            "/usr/bin/chown",
            "-Rh",
            `${process.getuid?.()}:${process.getgid?.()}`,
            work,
          ]);
        await options.collect(work, failure ? undefined : result);
      }
      if (failure) throw failure;
      return result as T;
    } finally {
      try {
        await checked(["/usr/bin/rm", "-rf", "--", parent]);
      } finally {
        if (created) await checked(["/usr/sbin/userdel", user]);
      }
    }
  } catch (error) {
    if (error instanceof SessionFailure) throw error.cause;
    if (error instanceof AutoapproveError) throw error;
    throw unavailable("runner setup or cleanup");
  }
}

type Invocation = {
  source: string;
  command: string[];
  script?: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  droid?: string;
  saveChecks?: boolean;
};

/** Runs one command on a copy of `source`, and returns what it printed. */
export async function runIsolated(
  options: Invocation,
  runner: Runner = run,
): Promise<Output> {
  const request: SandboxRequest = {
    command: options.command,
    script: options.script,
    env: options.env,
  };
  try {
    return await isolate<Output>(
      {
        populate: (work) =>
          cp(options.source, work, { recursive: true, verbatimSymlinks: true }),
        droid: options.droid,
        executable: options.command[0],
        collect: options.saveChecks
          ? async (work, result) => {
              if (result?.code === 0) await collectChecks(work, options.source);
            }
          : undefined,
      },
      ({ command }) =>
        runner(command, JSON.stringify(request), options.timeoutMs),
      runner,
    );
  } catch (error) {
    if (error instanceof AutoapproveError) throw error;
    throw unavailable("runner setup or cleanup");
  }
}
