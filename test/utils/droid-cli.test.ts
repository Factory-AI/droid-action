import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as childProcess from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readDroidCliVersion } from "../../src/utils/droid-cli";

describe("readDroidCliVersion", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "droid-cli-version-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function writeFakeCli(name: string, body: string): Promise<string> {
    const scriptPath = join(dir, name);
    await writeFile(scriptPath, `#!/bin/sh\n${body}\n`);
    await chmod(scriptPath, 0o755);
    return scriptPath;
  }

  it("returns the trimmed first line of --version output", async () => {
    const cli = await writeFakeCli(
      "droid-ok",
      'if [ "$1" != "--version" ]; then exit 9; fi\nprintf "  1.35.0  \\nextra details\\n"',
    );
    expect(await readDroidCliVersion(cli)).toBe("1.35.0");
  });

  it("runs with only PATH and HOME, stripping credentials, preload hooks, and proxies", async () => {
    const envDump = join(dir, "env.txt");
    const cli = await writeFakeCli(
      "droid-env",
      `env > ${JSON.stringify(envDump)}\necho "droid 1.35.0"`,
    );

    const version = await readDroidCliVersion(cli, {
      PATH: "/usr/bin:/bin",
      HOME: "/tmp/test-home",
      GITHUB_TOKEN: "ghs_secret_leak",
      FACTORY_API_KEY: "fk_secret_leak",
      NODE_OPTIONS: "--require /evil.js",
      BUN_OPTIONS: "--preload /evil.js",
      LD_PRELOAD: "/evil.so",
      HTTPS_PROXY: "http://proxy.invalid",
    });

    expect(version).toBe("droid 1.35.0");
    const dumped = await readFile(envDump, "utf8");
    expect(dumped).toContain("PATH=/usr/bin:/bin");
    expect(dumped).toContain("HOME=/tmp/test-home");
    expect(dumped).not.toContain("ghs_secret_leak");
    expect(dumped).not.toContain("fk_secret_leak");
    expect(dumped).not.toContain("NODE_OPTIONS");
    expect(dumped).not.toContain("BUN_OPTIONS");
    expect(dumped).not.toContain("LD_PRELOAD");
    expect(dumped).not.toContain("HTTPS_PROXY");
  });

  it("defaults PATH to /usr/bin:/bin when the caller env omits PATH", async () => {
    const envDump = join(dir, "default-path.txt");
    const cli = await writeFakeCli(
      "droid-default-path",
      `echo "$PATH" > ${JSON.stringify(envDump)}\necho "1.35.0"`,
    );

    expect(await readDroidCliVersion(cli, {})).toBe("1.35.0");
    expect((await readFile(envDump, "utf8")).trim()).toBe("/usr/bin:/bin");
  });

  it("returns undefined on empty output, non-zero exit, signal kill, or missing binary", async () => {
    const empty = await writeFakeCli("droid-empty", "exit 0");
    expect(await readDroidCliVersion(empty)).toBeUndefined();

    const fail = await writeFakeCli("droid-fail", "exit 2");
    expect(await readDroidCliVersion(fail)).toBeUndefined();

    const killed = await writeFakeCli("droid-killed", "kill -TERM $$");
    expect(await readDroidCliVersion(killed)).toBeUndefined();

    expect(
      await readDroidCliVersion(join(dir, "does-not-exist")),
    ).toBeUndefined();
  });

  it("terminates hung binaries that ignore SIGTERM via SIGKILL on timeout", async () => {
    const hung = await writeFakeCli(
      "droid-hung",
      'trap "" TERM\nwhile true; do sleep 1; done',
    );
    const realExecFile = childProcess.execFile;
    let observedTimeout: number | undefined;
    let observedKillSignal: string | number | undefined;
    const spy = spyOn(childProcess, "execFile").mockImplementation(((
      file: string,
      args: readonly string[],
      options: childProcess.ExecFileOptions,
      callback: (
        error: childProcess.ExecFileException | null,
        stdout: string,
        stderr: string,
      ) => void,
    ) => {
      observedTimeout = options?.timeout;
      observedKillSignal = options?.killSignal;
      return realExecFile(
        file,
        args,
        { ...options, timeout: 150 },
        callback as any,
      );
    }) as any);
    try {
      const start = Date.now();
      expect(await readDroidCliVersion(hung, process.env)).toBeUndefined();
      expect(Date.now() - start).toBeLessThan(3_000);
      expect(observedTimeout).toBe(15_000);
      expect(observedKillSignal).toBe("SIGKILL");
    } finally {
      spy.mockRestore();
    }
  });
});
