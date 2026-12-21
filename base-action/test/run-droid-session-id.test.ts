import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as core from "@actions/core";
import { chmod, mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { runDroid } from "../src/run-droid";

describe("runDroid session_id output", () => {
  let dir: string;
  let promptPath: string;
  let outputs: Record<string, string>;
  let setOutputSpy: ReturnType<typeof spyOn>;
  let exitSpy: ReturnType<typeof spyOn> | undefined;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "droid-session-id-"));
    promptPath = join(dir, "prompt.txt");
    await writeFile(promptPath, "hello");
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
    await rm(dir, { recursive: true, force: true });
  });

  async function writeFakeDroid(script: string): Promise<string> {
    const fakeDroid = join(dir, "droid");
    await writeFile(fakeDroid, `#!/usr/bin/env bash\n${script}\n`);
    await chmod(fakeDroid, 0o755);
    return fakeDroid;
  }

  test("emits session_id output on success when stream-json carries one", async () => {
    const fakeDroid = await writeFakeDroid(`
echo '{"type":"system","subtype":"init","session_id":"  sess_validator_123456  "}'
echo '{"type":"result","is_error":false,"result":"done","session_id":"sess_validator_123456"}'
`);

    await runDroid(promptPath, {
      pathToDroidExecutable: fakeDroid,
      showFullOutput: "false",
    });

    expect(outputs.conclusion).toBe("success");
    expect(outputs.session_id).toBe("sess_validator_123456");
  });

  test("emits session_id output on failure when detected before the error", async () => {
    const fakeDroid = await writeFakeDroid(`
echo '{"type":"system","subtype":"init","session_id":"sess_failed_987654"}'
echo '{"type":"error","source":"agent_loop","message":"402 Usage limit reached"}'
exit 1
`);
    exitSpy = spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as never);

    await expect(
      runDroid(promptPath, {
        pathToDroidExecutable: fakeDroid,
        showFullOutput: "false",
      }),
    ).rejects.toThrow("process.exit(1)");

    expect(outputs.conclusion).toBe("failure");
    expect(outputs.session_id).toBe("sess_failed_987654");
  });

  test("does not emit session_id when stream-json carries none", async () => {
    const fakeDroid = await writeFakeDroid(`
echo '{"type":"result","is_error":false,"result":"done"}'
`);

    await runDroid(promptPath, {
      pathToDroidExecutable: fakeDroid,
      showFullOutput: "false",
    });

    expect(outputs.conclusion).toBe("success");
    expect(outputs.session_id).toBeUndefined();
  });
});
