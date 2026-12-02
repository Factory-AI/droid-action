import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as core from "@actions/core";
import * as fs from "fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { buildDroidEnv, runDroid } from "../src/run-droid";
import { configureNativeObserver } from "../src/utils/native-observer";

describe("opt-in native process observer (synthetic executables only)", () => {
  const originalEnv = { ...process.env };
  const spies: { mockRestore: () => void }[] = [];
  let directory: string;
  let destination: string;
  let executable: string;
  let prompt: string;
  let publicOutput: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "task32-observer-test-"));
    destination = join(directory, "private");
    await mkdir(destination, { mode: 0o700 });
    executable = join(directory, "fake-droid");
    prompt = join(directory, "prompt");
    await writeFile(prompt, "synthetic prompt");
    await writeFile(
      executable,
      `#!/bin/sh
test -z "$TASK32_OBSERVER_DIR" || exit 47
printf '{"type":"system","subtype":"init","session_id":"root-1","model":"synthetic"}\\n'
printf '{"type":"message","role":"assistant","text":"PRIVATE-COPY-STRATEGY"}\\n'
printf '{"type":"result","is_error":false}'
`,
    );
    await chmod(executable, 0o700);
    process.env.TASK32_OBSERVER_DIR = destination;
    process.env.TASK32_OBSERVER_PHASE = "validator";
    process.env.HOME = directory;
    publicOutput = "";
    spies.push(
      spyOn(core, "setOutput").mockImplementation(() => {}),
      spyOn(console, "log").mockImplementation(() => {}),
      spyOn(console, "error").mockImplementation(() => {}),
      spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
        publicOutput += String(chunk);
        return true;
      }),
      spyOn(process, "exit").mockImplementation((code) => {
        throw new Error(`synthetic exit ${code}`);
      }),
    );
  });

  afterEach(async () => {
    while (spies.length) spies.pop()!.mockRestore();
    for (const name of Object.keys(process.env)) {
      if (!(name in originalEnv)) delete process.env[name];
    }
    Object.assign(process.env, originalEnv);
    await rm(directory, { recursive: true, force: true });
  });

  const events = async (destination: string) => {
    const names = (await readdir(destination)).filter((name) =>
      name.endsWith(".events.jsonl"),
    );
    return Promise.all(
      names.map(async (name) =>
        (await readFile(join(destination, name), "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line)),
      ),
    );
  };
  const run = () =>
    runDroid(prompt, {
      pathToDroidExecutable: executable,
      showFullOutput: "false",
    });

  test("disabled observer creates nothing and observer environment is withheld", async () => {
    expect(
      buildDroidEnv(
        {
          TASK32_OBSERVER_DIR: destination,
          TASK32_EXTRA: "private",
          PATH: "/bin",
        },
        {},
      ),
    ).toEqual({ PATH: "/bin" });
    delete process.env.TASK32_OBSERVER_DIR;
    await run();
    expect(await readdir(destination)).toEqual([]);
  });

  test("records pre-spawn, spawn, session and close with private raw output, including final partial line", async () => {
    await run();
    const [observed] = await events(destination);
    expect(observed!.map((event) => event.event)).toEqual([
      "prepared",
      "spawn",
      "session",
      "close",
    ]);
    expect(observed![0].binary_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(observed![0].prompt_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(observed![0].attempt).toBe(1);
    expect(observed![1].pid).toBeGreaterThan(0);
    expect(observed![2].session_id).toBe("root-1");
    expect(observed![3]).toMatchObject({
      code: 0,
      signal: null,
      capture_ok: true,
    });
    expect(publicOutput).not.toContain("PRIVATE-COPY-STRATEGY");
    for (const name of await readdir(destination)) {
      expect((await stat(join(destination, name))).mode & 0o777).toBe(0o600);
    }
    const raw = (await readdir(destination)).find((name) =>
      name.endsWith(".stdout"),
    );
    expect(await readFile(join(destination, raw!), "utf8")).toContain(
      '{"type":"result","is_error":false}',
    );
  });

  test("captures all three failed native starts with no persisted session and does not invent a join", async () => {
    await writeFile(executable, "#!/bin/sh\nexit 3\n");
    await expect(run()).rejects.toThrow("synthetic exit 3");
    const observed = (await events(destination)).sort(
      (a, b) => a[0].attempt - b[0].attempt,
    );
    expect(observed).toHaveLength(3);
    expect(observed.map((entry) => entry[0].attempt)).toEqual([1, 2, 3]);
    expect(observed.every((entry) => entry.at(-1).code === 3)).toBe(true);
    expect(observed.flat().some((event) => event.event === "session")).toBe(
      false,
    );
  }, 25000);

  test("captures synchronous alias restart separately without changing original no-delay behavior", async () => {
    await writeFile(
      executable,
      `#!/bin/sh
case "$*" in *openai-latest-balanced*) echo "Invalid model: openai-latest-balanced" >&2; exit 1;; esac
printf '{"type":"result","session_id":"legacy-root","is_error":false}\\n'
`,
    );
    const started = Date.now();
    await runDroid(prompt, {
      pathToDroidExecutable: executable,
      droidArgs: "--model openai-latest-balanced",
      showFullOutput: "false",
    });
    const observed = (await events(destination)).sort(
      (a, b) => a[0].attempt - b[0].attempt,
    );
    expect(observed).toHaveLength(2);
    expect(observed.map((entry) => entry[0].retry_attempt)).toEqual([1, 1]);
    expect(observed[1]![0].reason).toBe("legacy_alias");
    expect(observed[0]![0].args_sha256).not.toBe(observed[1]![0].args_sha256);
    expect(Date.now() - started).toBeLessThan(4000);
  });

  test("records ENOENT attempts even without spawn or session events", async () => {
    await rm(executable);
    await expect(run()).rejects.toThrow("synthetic exit 1");
    const observed = await events(destination);
    expect(observed).toHaveLength(3);
    for (const entry of observed) {
      expect(entry[0].binary_sha256).toBeNull();
      expect(entry.some((event) => event.event === "spawn")).toBe(false);
      expect(entry.some((event) => event.event === "spawn_error")).toBe(true);
      expect(entry.at(-1).event).toBe("close");
    }
  }, 25000);

  test("unsafe opt-in destinations refuse before model start", async () => {
    const link = join(directory, "link");
    await symlink(destination, link);
    process.env.TASK32_OBSERVER_DIR = link;
    await expect(run()).rejects.toThrow();
    expect(await readdir(destination)).toEqual([]);
  }, 25000);

  test("candidate process stores receipts but no raw stdout", async () => {
    process.env.TASK32_OBSERVER_PHASE = "candidate";
    await run();
    expect(await readdir(destination)).toHaveLength(1);
    expect((await events(destination))[0]!.at(-1).capture_ok).toBe(true);
  });

  test("private stdout cap fails observation closed without invoking or changing native work", async () => {
    const observe = configureNativeObserver()!;
    const observation = observe({
      executable,
      args: [],
      prompt,
      env: { HOME: directory, PATH: "/usr/bin:/bin" },
      cwd: directory,
      attempt: 1,
      retryAttempt: 1,
      reason: "synthetic-cap",
    });
    observation.stdout(Buffer.alloc(17 * 1024 * 1024));
    observation.close({ code: 0, signal: null });
    expect((await events(destination))[0]!.at(-1).capture_ok).toBe(false);
    const name = (await readdir(destination)).find((item) =>
      item.endsWith(".stdout"),
    )!;
    expect((await stat(join(destination, name))).size).toBe(0);
  });

  test("observes root tool joins before sanitization without retaining candidate stdout", async () => {
    process.env.TASK32_OBSERVER_PHASE = "candidate";
    const diff = join(directory, "pr.diff");
    process.env.TASK32_OBSERVER_DIFF_PATH = diff;
    const rows = [
      { type: "system", subtype: "init", session_id: "root-1" },
      {
        type: "tool_call",
        id: "task-1",
        toolName: "Task",
        toolId: "Task",
        session_id: "root-1",
        messageId: "parent-1",
        parameters: {
          subagent_type: "security-reviewer",
          prompt: "DO-NOT-EXPORT",
        },
      },
      {
        type: "tool_result",
        id: "task-1",
        toolId: "Task",
        session_id: "root-1",
        isError: false,
        value: "DO-NOT-EXPORT",
      },
      {
        type: "tool_call",
        id: "read-1",
        toolId: "Read",
        session_id: "root-1",
        parameters: { file_path: diff, offset: 12, limit: 8 },
      },
      { type: "result", is_error: false },
    ];
    await writeFile(
      executable,
      "#!/bin/sh\nprintf '%s\\n' " +
        rows
          .map(
            (row) => "'" + JSON.stringify(row).replaceAll("'", "'\\''") + "'",
          )
          .join(" ") +
        "\n",
    );
    await run();
    const [observed] = await events(destination);
    expect(observed!.map((row) => row.event)).toEqual([
      "prepared",
      "spawn",
      "session",
      "close",
    ]);
    const witness = observed!.at(-1).tool_witness;
    expect(witness.events).toHaveLength(3);
    expect(witness.events[0]).toMatchObject({
      kind: "task_call",
      call_id: "task-1",
      stream_session_id: "root-1",
      security_role_requested: true,
    });
    expect(witness.events[1]).toMatchObject({
      kind: "task_result",
      call_id: "task-1",
      is_error: false,
    });
    expect(witness.events[2]).toMatchObject({
      kind: "diff_read",
      offset_argument: 12,
      limit_argument: 8,
    });
    expect(witness.issues).toEqual([]);
    expect(JSON.stringify(observed)).not.toContain("DO-NOT-EXPORT");
    expect(publicOutput).not.toContain("task-1");
    expect(
      (await readdir(destination)).some((name) => name.endsWith(".stdout")),
    ).toBe(false);
  });

  test("final event fsync failure keeps a pending marker without changing native success", async () => {
    process.env.TASK32_OBSERVER_PHASE = "candidate";
    const originalFsync = fs.fsyncSync;
    let injected = false;
    spies.push(
      spyOn(fs, "fsyncSync").mockImplementation((descriptor) => {
        const path = `/proc/self/fd/${descriptor}`;
        if (
          !injected &&
          fs.readlinkSync(path).endsWith(".events.jsonl") &&
          fs.readFileSync(path, "utf8").includes('"event":"close"')
        ) {
          injected = true;
          throw new Error("synthetic final fsync failure");
        }
        originalFsync(descriptor);
      }),
    );
    await run();
    expect(injected).toBe(true);
    const observed = await events(destination);
    expect(observed).toHaveLength(1);
    const identity = observed[0]![0].start_id;
    expect(await readdir(destination)).toContain(`${identity}.incomplete`);
    expect(observed[0]!.at(-1).code).toBe(0);
  });
});
