import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as core from "@actions/core";
import { chmod, mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { runDroid } from "../src/run-droid";

/**
 * A runner's OOM killer, a crash or an external kill ends `droid exec` with a
 * signal, and Node then reports a null exit code. None of those runs finished.
 */
describe("runDroid when a signal ends the CLI", () => {
  let dir: string;
  let fakeDroid: string;
  let promptPath: string;
  let invocationsPath: string;
  let outputs: Record<string, string>;
  let setOutputSpy: ReturnType<typeof spyOn>;
  let exitSpy: ReturnType<typeof spyOn> | undefined;
  const originalInvocations = process.env.DROID_FAKE_INVOCATIONS;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "droid-signal-"));
    fakeDroid = join(dir, "droid");
    promptPath = join(dir, "prompt.txt");
    invocationsPath = join(dir, "invocations.log");
    await writeFile(promptPath, "fix the failing test");
    process.env.DROID_FAKE_INVOCATIONS = invocationsPath;
    outputs = {};
    setOutputSpy = spyOn(core, "setOutput").mockImplementation(
      (name: string, value: unknown) => {
        outputs[name] = String(value);
      },
    );
    exitSpy = undefined;
  });

  afterEach(async () => {
    setOutputSpy.mockRestore();
    exitSpy?.mockRestore();
    if (originalInvocations === undefined) {
      delete process.env.DROID_FAKE_INVOCATIONS;
    } else {
      process.env.DROID_FAKE_INVOCATIONS = originalInvocations;
    }
    await rm(dir, { recursive: true, force: true });
  });

  async function writeFakeDroid(script: string): Promise<void> {
    await writeFile(fakeDroid, script);
    await chmod(fakeDroid, 0o755);
  }

  async function invocations(): Promise<string[]> {
    return (await readFile(invocationsPath, "utf8")).trim().split("\n");
  }

  test("reports failure, not success, when every attempt is killed", async () => {
    // The completion event shows that output printed before the kill does
    // not make the run a success.
    await writeFakeDroid(`#!/usr/bin/env bash
echo run >> "$DROID_FAKE_INVOCATIONS"
echo '{"type":"system","subtype":"init","cwd":"/","session_id":"s","tools":[],"model":"m","reasoning_effort":"medium"}'
echo '{"type":"completion","finalText":"partial","numTurns":1,"durationMs":10,"session_id":"s"}'
kill -KILL $$
`);
    let exitCode: number | undefined;
    exitSpy = spyOn(process, "exit").mockImplementation(((code?: number) => {
      exitCode = code;
      throw new Error(`process.exit(${code})`);
    }) as never);

    await expect(
      runDroid(promptPath, {
        pathToDroidExecutable: fakeDroid,
        showFullOutput: "false",
      }),
    ).rejects.toThrow("process.exit(1)");

    expect(exitCode).toBe(1);
    expect(outputs.conclusion).toBe("failure");
    expect(outputs.error_message).toBe(
      "Droid Exec was terminated by SIGKILL before it finished",
    );
    expect(await invocations()).toHaveLength(3);
  }, 30000);

  test("retries a killed attempt and succeeds when the next one exits cleanly", async () => {
    await writeFakeDroid(`#!/usr/bin/env bash
echo run >> "$DROID_FAKE_INVOCATIONS"
if [[ $(wc -l < "$DROID_FAKE_INVOCATIONS") -eq 1 ]]; then
  kill -TERM $$
fi
echo '{"type":"completion","finalText":"done","numTurns":1,"durationMs":10,"session_id":"s"}'
exit 0
`);

    await runDroid(promptPath, {
      pathToDroidExecutable: fakeDroid,
      showFullOutput: "false",
    });

    expect(outputs.conclusion).toBe("success");
    expect(await invocations()).toHaveLength(2);
  }, 30000);

  test("keeps a real non-zero exit code in the failure message", async () => {
    await writeFakeDroid(`#!/usr/bin/env bash
echo run >> "$DROID_FAKE_INVOCATIONS"
echo "fatal: something broke" >&2
exit 3
`);
    exitSpy = spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as never);

    await expect(
      runDroid(promptPath, {
        pathToDroidExecutable: fakeDroid,
        showFullOutput: "false",
      }),
    ).rejects.toThrow("process.exit(3)");

    expect(outputs.conclusion).toBe("failure");
    expect(outputs.error_message).toBe(
      "Droid Exec exited with code 3:\nfatal: something broke",
    );
  }, 30000);
});
