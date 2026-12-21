import { randomBytes } from "node:crypto";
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
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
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

const run: Runner = async (args, input, timeoutMs = 30000) => {
  const prefix = process.getuid?.() === 0 ? [] : ["/usr/bin/sudo", "-n", "--"];
  const child = Bun.spawn(
    [
      ...prefix,
      "/usr/bin/env",
      "-i",
      `PATH=${SYSTEM_PATH}`,
      "/usr/bin/timeout",
      "--verbose",
      "-k",
      "2",
      `${timeoutMs / 1000}s`,
      ...args,
    ],
    {
      cwd: "/",
      env: { PATH: SYSTEM_PATH },
      stdin: input ? Buffer.from(input) : "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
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
    `Autoapprove isolation unavailable (${stage}). Use Linux with root or passwordless sudo, useradd/userdel, procps, setpriv, Python 3 and bubblewrap with PID and mount namespaces.`,
  );
}

async function reap(user: string, runner: Runner) {
  for (let i = 0; i < 10; i++) {
    // Translate "no matches" inside sudo: sudo itself can exit 1 on failure.
    const killed = await runner([
      "/bin/sh",
      "-c",
      '"$@" || test "$?" = 1',
      "sh",
      "/usr/bin/pkill",
      "-KILL",
      "-u",
      user,
    ]);
    const left = await runner([
      "/bin/sh",
      "-c",
      '"$@" && exit 42; test "$?" = 1',
      "sh",
      "/usr/bin/pgrep",
      "-u",
      user,
    ]);
    if (killed.code !== 0 || ![0, 42].includes(left.code))
      throw unavailable("process verification");
    if (left.code === 0) return;
    await Bun.sleep(50);
  }
  throw unavailable("processes remain");
}

// Only after reaping, while the account is still reserved. Never traverse a
// link or open a device, and bound the entire tree, not just each script.
async function collectChecks(work: string, source: string) {
  let bytes = LIMIT;
  let entries = 1024;
  const copy = async (from: string, to: string, depth: number) => {
    if (depth > 16) throw unavailable("saved script depth");
    await mkdir(to, { recursive: true });
    for await (const entry of await opendir(from)) {
      if (--entries < 0) throw unavailable("too many saved scripts");
      const path = join(from, entry.name);
      const dest = join(to, entry.name);
      const stat = await lstat(path);
      if (stat.isDirectory()) await copy(path, dest, depth + 1);
      else if (stat.isFile() && stat.nlink === 1) {
        if (stat.size > bytes) throw unavailable("saved scripts exceed 16 MiB");
        bytes -= stat.size;
        const handle = await open(
          path,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        try {
          const data = Buffer.alloc(stat.size);
          if ((await handle.read(data)).bytesRead !== stat.size)
            throw unavailable("short script read");
          await writeFile(dest, data, { flag: "wx", mode: stat.mode & 0o755 });
        } finally {
          await handle.close();
        }
      } else throw unavailable("invalid saved script");
    }
  };
  const evidence = join(work, "evidence");
  const checks = join(evidence, "checks");
  if (
    !(await lstat(evidence)).isDirectory() ||
    !(await lstat(checks)).isDirectory()
  )
    throw unavailable("invalid checks directory");
  const dest = join(source, "evidence", "checks");
  await rm(dest, { recursive: true, force: true });
  await copy(checks, dest, 0);
}

// sudo can reset the environment, and env NAME=value exposes credentials
// through cmdline. Decode stdin only after dropping privileges.
const EXEC = `import json,os,sys
os.dup2(os.open("/dev/null",os.O_WRONLY),2)
request=json.load(sys.stdin)
args=request["command"]
if "script" in request:
    fd=os.memfd_create("check",0)
    os.write(fd,request["script"].encode())
    os.lseek(fd,0,os.SEEK_SET)
    args.append("/proc/self/fd/"+str(fd))
    os.dup2(2,1)
os.execve(args[0],args,request["env"])`;

type Invocation = {
  source: string;
  command: string[];
  script?: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  droid?: string;
  saveChecks?: boolean;
};

export async function runIsolated(
  options: Invocation,
  runner: Runner = run,
): Promise<Output> {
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
      await cp(options.source, work, {
        recursive: true,
        verbatimSymlinks: true,
      });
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
      await checked([
        "/usr/sbin/useradd",
        "-M",
        "-U",
        "-s",
        "/usr/sbin/nologin",
        "-d",
        "/nonexistent",
        "-p",
        "!",
        user,
      ]);
      created = true;
      let result: Output;
      try {
        const drop = [
          "/usr/bin/setpriv",
          `--reuid=${user}`,
          `--regid=${user}`,
          "--clear-groups",
          "--bounding-set=-all",
        ];
        await checked([
          ...drop,
          "/bin/sh",
          "-c",
          `test "$(id -u)" != 0 && test "$(id -G)" = "$(id -g)"`,
        ]);
        const sudo = Bun.which("sudo", { PATH: SYSTEM_PATH });
        if (sudo)
          await checked([
            ...drop,
            "/bin/sh",
            "-c",
            '"$@" ; test "$?" = 1',
            "sh",
            sudo,
            "-n",
            "/usr/bin/true",
          ]);
        await checked([
          "/bin/sh",
          "-c",
          'for tool do test -x "$tool" || exit 1; done',
          "sh",
          "/usr/bin/pkill",
          "/usr/bin/pgrep",
          "/usr/sbin/userdel",
        ]);
        await checked(["/usr/bin/chown", "-Rh", `${user}:${user}`, work]);
        // PID namespace teardown closes pipes even for setsid descendants.
        // The mount allow-list hides even world-readable checkout credentials.
        const sandbox = [
          "/usr/bin/bwrap",
          "--die-with-parent",
          "--new-session",
          "--unshare-pid",
          "--unshare-ipc",
          ...mounts,
          ...["/etc", "/etc/ssl", "/tools"].flatMap((dir) => [
            "--chmod",
            "0755",
            dir,
          ]),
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
          "--remount-ro",
          "/",
          "--chdir",
          WORK,
          ...drop,
          "--no-new-privs",
        ];
        await checked([
          ...sandbox,
          "/bin/sh",
          "-c",
          'cd /work && test -w . && test -x "$1" && test -x /usr/bin/python3 && test -x /tools/bun',
          "sh",
          options.command[0] ?? "",
        ]);
        result = await runner(
          [...sandbox, "/usr/bin/python3", "-I", "-S", "-c", EXEC],
          JSON.stringify({
            command: options.command,
            script: options.script,
            env: options.env,
          }),
          options.timeoutMs,
        );
      } finally {
        await reap(user, runner);
      }
      if (options.saveChecks && result.code === 0)
        await collectChecks(work, options.source);
      return result;
    } finally {
      try {
        await checked(["/usr/bin/rm", "-rf", "--", parent]);
      } finally {
        if (created) await checked(["/usr/sbin/userdel", user]);
      }
    }
  } catch (error) {
    if (error instanceof AutoapproveError) throw error;
    throw unavailable("runner setup or cleanup");
  }
}
