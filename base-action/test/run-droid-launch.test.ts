import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as core from "@actions/core";
import { chmod, mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import {
  runDroid,
  SessionLaunchError,
  type SessionLauncher,
} from "../src/run-droid";

describe("runDroid session launcher", () => {
  let dir: string;
  let promptPath: string;
  let fakeDroid: string;
  let outputs: Record<string, string>;
  let setOutputSpy: ReturnType<typeof spyOn>;
  let exitSpy: ReturnType<typeof spyOn> | undefined;
  const originalKey = process.env.FACTORY_API_KEY;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "droid-launch-"));
    promptPath = join(dir, "prompt.txt");
    fakeDroid = join(dir, "droid");
    await writeFile(promptPath, "hello");
    // Never run: a launcher decides what runs.
    await writeFile(fakeDroid, `#!/bin/sh\necho ran > "${dir}/direct"\n`);
    await chmod(fakeDroid, 0o755);
    process.env.FACTORY_API_KEY = "fk-launch-secret";
    outputs = {};
    setOutputSpy = spyOn(core, "setOutput").mockImplementation(
      (name: string, value: unknown) => {
        outputs[name] = String(value);
      },
    );
  });

  afterEach(async () => {
    setOutputSpy.mockRestore();
    exitSpy?.mockRestore();
    exitSpy = undefined;
    if (originalKey === undefined) delete process.env.FACTORY_API_KEY;
    else process.env.FACTORY_API_KEY = originalKey;
    await rm(dir, { recursive: true, force: true });
  });

  test("runs the launcher's command with the session on stdin and none of this environment", async () => {
    const seen: { executable?: string; args?: string[]; key?: string } = {};
    const launch: SessionLauncher = (session, start) => {
      seen.executable = session.executable;
      seen.args = session.args;
      seen.key = session.env.FACTORY_API_KEY;
      return start(
        [
          "/bin/sh",
          "-c",
          `cat > "$0"; env > "$1"; echo '{"type":"system","subtype":"init","session_id":"sess_launched_1"}'; echo '{"type":"result","is_error":false,"result":"done","session_id":"sess_launched_1"}'`,
          join(dir, "stdin"),
          join(dir, "env"),
        ],
        JSON.stringify({ args: session.args }),
      );
    };

    await runDroid(promptPath, {
      pathToDroidExecutable: fakeDroid,
      showFullOutput: "false",
      launch,
    });

    expect(outputs.conclusion).toBe("success");
    expect(outputs.session_id).toBe("sess_launched_1");
    expect(seen.executable).toBe(fakeDroid);
    expect(seen.args).toContain(promptPath);
    // The launcher gets the session's environment to hand on itself.
    expect(seen.key).toBe("fk-launch-secret");
    expect(JSON.parse(await readFile(join(dir, "stdin"), "utf8"))).toEqual({
      args: seen.args,
    });
    const launcherEnv = await readFile(join(dir, "env"), "utf8");
    expect(launcherEnv).toContain("PATH=/usr/sbin:/usr/bin:/sbin:/bin");
    expect(launcherEnv).not.toContain("fk-launch-secret");
    expect(await Bun.file(join(dir, "direct")).exists()).toBe(false);
  });

  test("fails once with the launcher's reason instead of retrying or running unisolated", async () => {
    exitSpy = spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as never);
    let launches = 0;
    const launch: SessionLauncher = async () => {
      launches++;
      throw new SessionLaunchError("the session cannot run isolated here");
    };

    const started = Date.now();
    await expect(
      runDroid(promptPath, {
        pathToDroidExecutable: fakeDroid,
        showFullOutput: "false",
        launch,
      }),
    ).rejects.toThrow("process.exit(1)");

    expect(launches).toBe(1);
    expect(outputs.conclusion).toBe("failure");
    expect(outputs.error_message).toBe("the session cannot run isolated here");
    expect(outputs.error_code).toBeUndefined();
    expect(await Bun.file(join(dir, "direct")).exists()).toBe(false);
    // A retry would have waited for the backoff first.
    expect(Date.now() - started).toBeLessThan(4000);
  }, 15000);

  test("a command profile runs in its own directory, not through the launcher", async () => {
    await writeFile(
      fakeDroid,
      `#!/bin/sh\npwd > "${dir}/direct"\necho '{"type":"result","is_error":false,"result":"done"}'\n`,
    );
    let launches = 0;
    const launch: SessionLauncher = async () => {
      launches++;
      return 0;
    };

    await runDroid(promptPath, {
      pathToDroidExecutable: fakeDroid,
      showFullOutput: "false",
      isolatedProfile: { cwd: dir, env: { PATH: "/usr/bin:/bin" } },
      launch,
    });

    expect(launches).toBe(0);
    expect((await readFile(join(dir, "direct"), "utf8")).trim()).toBe(dir);
  });
});
