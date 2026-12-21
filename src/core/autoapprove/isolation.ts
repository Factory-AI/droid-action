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
  rm,
} from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { join, normalize } from "node:path";
import { AutoapproveError } from "./types";

const SYSTEM_PATH = "/usr/sbin:/usr/bin:/sbin:/bin";
const LIMIT = 16 * 1024 * 1024;
/** The session's own directory, as the session sees it. */
export const WORK = "/tmp/work";
/** Where the session finds the action's runtime and the Droid CLI. */
export const TOOLS = "/tmp/tools";
/** The action's runtime, then the system directories the job's judge had. */
export const SANDBOX_PATH = `${TOOLS}:/usr/sbin:/usr/bin:/sbin:/bin:/usr/local/bin`;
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
    `Autoapprove isolation unavailable (${stage}). Use a Linux runner, kernel 5.12 or later, with root or passwordless sudo, useradd/userdel, setpriv and Python 3, where root may mount: not a container job.`,
  );
}

// Run as root for one account, by its user id, in one of three ways.
// "check" passes if nothing on this machine uses the id and a process given
// it can be seen and killed. "run" starts a command in a view of the file
// system made for it and, when it exits or this process is told to stop,
// kills everything the account still runs: processes the session detached
// would otherwise hold its output open. "kill" does only that, and passes
// once nothing is left.
//
// The view is a mount table of the command's own, so nothing done to it
// reaches the job's. Every file system in it is read-only but the ones named
// writable: the account cannot leave a file where a later step would run it,
// such as a directory of the job's PATH that any account may write. Each
// "fresh" directory is replaced by an empty one, which hides what it held,
// and each bind shows one file or directory at a path, made first when it
// lies in a fresh directory. A directory on the way to a bind that other
// accounts may not enter is replaced by an empty one as well: the account
// could see nothing in it, and could not reach the bind through it. Nothing
// starts if a step fails, as the first does in a container that may not
// mount.
//
// A process counts as gone once it is a zombie with no thread left: it holds
// no file or memory and cannot run again, and only its parent can clear it,
// which pid 1 of a container may never do. A zombie whose threads live on
// (its first thread exited alone) still counts.
const SUPERVISE = `import json,os,signal,sys,time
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
def view(spec):
    import ctypes,stat
    libc=ctypes.CDLL(None,use_errno=True)
    libc.syscall.restype=ctypes.c_long
    class Attr(ctypes.Structure): _fields_=[(name,ctypes.c_uint64) for name in ("set","clr","propagation","userns")]
    def need(what,result):
        if result!=0: raise OSError(what+": "+os.strerror(ctypes.get_errno()))
    def mount(source,target,kind,flags,data=None):
        need("mount "+target,libc.mount(source,os.fsencode(target),kind,ctypes.c_ulong(flags),data))
    def flag(path,how,on,off):
        attr=Attr(on,off,0,0)
        need("mount_setattr "+path,libc.syscall(ctypes.c_long(442),ctypes.c_int(-100),os.fsencode(path),ctypes.c_uint(how),ctypes.byref(attr),ctypes.c_size_t(ctypes.sizeof(attr))))
    os.umask(0o022)
    need("unshare",libc.unshare(ctypes.c_int(0x20000|0x8000000)))
    mount(None,"/",None,0x4000|0x40000)
    sources=[]
    for bind in spec["binds"]:
        try: sources.append(os.open(bind["from"],os.O_PATH))
        except FileNotFoundError:
            if not bind.get("optional"): raise
            sources.append(None)
    fresh=set()
    writable=[]
    def empty(path,mode):
        mount(b"tmpfs",path,b"tmpfs",2|4,("mode="+mode).encode())
        fresh.add(os.stat(path).st_dev)
    for path,mode,write in spec["fresh"]:
        if os.path.islink(path) or not os.path.isdir(path): continue
        empty(path,mode)
        if write: writable.append(path)
    for bind,source in zip(spec["binds"],sources):
        if source is None: continue
        to=bind["to"]
        at=""
        for part in to.split("/")[1:-1]:
            at+="/"+part
            if not os.path.isdir(at): break
            if not os.stat(at).st_mode&1:
                empty(at,"0755")
                break
        if not os.path.lexists(to):
            above=os.path.dirname(to)
            while not os.path.lexists(above): above=os.path.dirname(above)
            if os.stat(above).st_dev not in fresh: raise OSError("nowhere to mount "+to)
            os.makedirs(os.path.dirname(to),exist_ok=True)
            if stat.S_ISDIR(os.fstat(source).st_mode): os.mkdir(to)
            else: os.close(os.open(to,os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o444))
        mount(("/proc/self/fd/%d"%source).encode(),to,None,0x1000|0x4000)
        os.close(source)
        if bind.get("write"): writable.append(to)
    flag("/",0x8000,1,0)
    for path in writable: flag(path,0,2|4,1)
    if not os.statvfs("/").f_flag&1 or any(os.statvfs(path).f_flag&1 for path in writable): raise OSError("the view did not take")
    os.chdir(spec["cwd"])
def run(spec,argv):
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
            os.setsid()
            try: view(json.loads(spec))
            except Exception as error:
                print("view:",error,file=sys.stderr,flush=True)
                os._exit(70)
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
if mode=="run": sys.exit(run(sys.argv[3],sys.argv[4:]))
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
  /** Copied, and run in the sandbox as `${TOOLS}/droid`. */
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

type Bind = { from: string; to: string; write?: boolean; optional?: boolean };

// What a session needs as the machine has it, and its own two directories.
const RESERVED = [
  WORK,
  TOOLS,
  "/tmp",
  "/dev",
  "/proc",
  "/sys",
  "/run",
  "/var",
  "/usr",
  "/etc",
  "/bin",
  "/sbin",
  "/lib",
  "/lib32",
  "/lib64",
];
const covers = (directory: string, path: string) =>
  path === directory || path.startsWith(`${directory}/`);

// A mount may sit inside any of those, such as a checkout under /tmp, but
// must not replace one, nor reach into the session's own directories.
function validMount(to: string) {
  return (
    to.startsWith("/") &&
    to !== "/" &&
    to === normalize(to) &&
    !covers(WORK, to) &&
    !covers(TOOLS, to) &&
    !RESERVED.some((reserved) => covers(to, reserved))
  );
}

// Where a runner keeps a job's checkout, credentials and temporary files,
// such as the ones its steps pass values to each other in. The session finds
// an empty directory at each, and in it only the mounts it was given,
// whatever the modes of the files there let other accounts read.
function jobDirectories(): string[] {
  const found = new Set([homedir()]);
  try {
    found.add(userInfo().homedir);
  } catch {
    // An account with no entry has no other home.
  }
  if (process.env.RUNNER_TEMP) found.add(process.env.RUNNER_TEMP);
  return [...found].filter((path) => validMount(path));
}

/**
 * Runs `session` as an account made for it and removed after it: no sudo, no
 * capabilities, and a view of this machine's files in which it can write
 * only its own directory and temporary files. It reads what any account may,
 * except the job's home directory and /tmp, where it finds only the mounts
 * named here. Throws what `session` throws; anything else is
 * isolation_unavailable.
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
      const binds: Bind[] = [
        { from: work, to: WORK, write: true },
        { from: process.execPath, to: `${TOOLS}/bun` },
      ];
      if (options.droid) {
        await access(options.droid, constants.X_OK);
        const binary = join(parent, "droid");
        await copyFile(options.droid, binary);
        await chmod(binary, 0o555);
        binds.push({ from: binary, to: `${TOOLS}/droid` });
      }
      // Outermost first, so that no mount covers one made before it.
      const added = [...(options.mounts ?? [])].sort(
        (a, b) => a.to.length - b.to.length,
      );
      if (!added.every((mount) => validMount(mount.to)))
        throw unavailable("mount over the session's files");
      for (const mount of added)
        binds.push(
          "own" in mount
            ? { from: join(work, mount.own), to: mount.to, write: true }
            : { from: mount.from, to: mount.to, optional: mount.optional },
        );
      // A /tmp and /dev/shm of the session's own: builds write there, and
      // the machine's hold files of other accounts.
      const view = JSON.stringify({
        cwd: options.cwd ?? WORK,
        fresh: [
          ["/tmp", "1777", true],
          ["/dev/shm", "1777", true],
          ...jobDirectories().map((path) => [path, "0755", false]),
        ],
        binds,
      });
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
        // In its view, as the account, and never more than that again: a
        // set-user-ID file gives the session nothing.
        const enter = [
          ...supervise(uid, "run", view),
          ...drop,
          "--no-new-privs",
          "--pdeathsig",
          "KILL",
        ];
        const { code } = await runner([
          ...enter,
          "/bin/sh",
          "-c",
          // By its path, as the session's programs will name it: a
          // directory entered as root may be one the account cannot reach.
          'test -r "$1" && test -w "$2" && ! test -w /usr/local/bin && test -x "$3" && test -x /usr/bin/python3 && test -x "$4"',
          "sh",
          options.cwd ?? WORK,
          WORK,
          options.executable ?? "/bin/sh",
          `${TOOLS}/bun`,
        ]);
        // 70 is the supervisor's own, for a view it could not make.
        if (code !== 0)
          throw unavailable(
            code === 70
              ? "a view of the file system cannot be mounted"
              : "the view lacks what the session needs",
          );
        try {
          result = await session({
            work,
            command: [...enter, "/usr/bin/python3", "-I", "-S", "-c", EXEC],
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
