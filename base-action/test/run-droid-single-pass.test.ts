import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as core from "@actions/core";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareRunConfig, runDroid } from "../src/run-droid";

describe("single-pass runDroid hardening", () => {
  let dir: string;
  let promptPath: string;
  let outputPath: string;
  let outputs: Record<string, string>;
  let setOutputSpy: ReturnType<typeof spyOn>;
  let exitSpy: ReturnType<typeof spyOn> | undefined;
  const savedEnv = { ...process.env };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "base-single-pass-"));
    promptPath = join(dir, "prompt.txt");
    outputPath = join(dir, "review_validated.json");
    await writeFile(promptPath, "review this PR");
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
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) delete process.env[key];
    }
    Object.assign(process.env, savedEnv);
    await rm(dir, { recursive: true, force: true });
  });

  function mockProcessExit(): { getCode: () => number | undefined } {
    let exitCode: number | undefined;
    exitSpy = spyOn(process, "exit").mockImplementation(((code?: number) => {
      exitCode = code;
      throw new Error(`process.exit(${code})`);
    }) as never);
    return { getCode: () => exitCode };
  }

  async function makeFakeDroid(body: string): Promise<string> {
    const p = join(dir, "fake-droid");
    await writeFile(p, `#!/bin/sh\n${body}\n`);
    await chmod(p, 0o755);
    return p;
  }

  it("strips output-format overrides from droidArgs only in single-pass mode", () => {
    const single = prepareRunConfig(promptPath, {
      droidArgs:
        "-o json --output-format text --output-format=markdown -otext --model gpt-5.4",
      singlePassOutput: outputPath,
    });
    expect(single.droidArgs).toContain("--output-format");
    expect(single.droidArgs).toContain("stream-json");
    expect(
      single.droidArgs.filter((a) => a === "--output-format"),
    ).toHaveLength(1);
    expect(single.droidArgs).not.toContain("json");
    expect(single.droidArgs).not.toContain("text");
    expect(single.droidArgs).not.toContain("-o");
    expect(single.droidArgs).toContain("--model");
    expect(single.droidArgs).toContain("gpt-5.4");
  });

  it("preserves literal wildcard options in equals-form and separate-value forms during argv parsing", () => {
    const quoted = prepareRunConfig(promptPath, {
      droidArgs:
        '--model="gpt-*-sol" --append-system-prompt "*.ts" -o json --output-format=text',
      singlePassOutput: outputPath,
    });
    expect(quoted.droidArgs).toEqual([
      "exec",
      "--output-format",
      "stream-json",
      "--skip-permissions-unsafe",
      "--model=gpt-*-sol",
      "--append-system-prompt",
      "*.ts",
      "-f",
      promptPath,
    ]);

    const singleQuoted = prepareRunConfig(promptPath, {
      droidArgs: `'--model=gpt-*-sol' --append-system-prompt '*.ts'`,
      singlePassOutput: outputPath,
    });
    expect(singleQuoted.droidArgs).toEqual([
      "exec",
      "--output-format",
      "stream-json",
      "--skip-permissions-unsafe",
      "--model=gpt-*-sol",
      "--append-system-prompt",
      "*.ts",
      "-f",
      promptPath,
    ]);

    const escapedAndBare = prepareRunConfig(promptPath, {
      droidArgs: `--model=gpt-\\*-sol --append-system-prompt *.ts ; | &&`,
      singlePassOutput: outputPath,
    });
    expect(escapedAndBare.droidArgs).toEqual([
      "exec",
      "--output-format",
      "stream-json",
      "--skip-permissions-unsafe",
      "--model=gpt-*-sol",
      "--append-system-prompt",
      "*.ts",
      "-f",
      promptPath,
    ]);
  });

  it("deletes stale single-pass output before each attempt", async () => {
    await writeFile(outputPath, '{"stale":true}');
    const existedLog = join(dir, "existed.log");
    const cli = await makeFakeDroid(`
if [ -f ${JSON.stringify(outputPath)} ]; then
  echo "PRESENT" >> ${JSON.stringify(existedLog)}
else
  echo "CLEAN" >> ${JSON.stringify(existedLog)}
fi
printf '{"version":1}\\n' > ${JSON.stringify(outputPath)}
printf '{"type":"result","is_error":false}\\n'
exit 0
`);

    await runDroid(promptPath, {
      pathToDroidExecutable: cli,
      singlePassOutput: outputPath,
    });

    expect((await readFile(existedLog, "utf8")).trim()).toBe("CLEAN");
    expect(JSON.parse(await readFile(outputPath, "utf8"))).toEqual({
      version: 1,
    });
    expect(outputs.conclusion).toBe("success");
  });

  it("fails closed when single-pass exits 0 with a stream-json is_error result", async () => {
    const exit = mockProcessExit();
    // Use usage_limit error_code so retryWithBackoff fails immediately without 5s/10s backoff waits.
    const cli = await makeFakeDroid(`
printf '{"type":"result","is_error":true,"error_code":"usage_limit","result":"limit hit"}\\n'
exit 0
`);
    await expect(
      runDroid(promptPath, {
        pathToDroidExecutable: cli,
        singlePassOutput: outputPath,
      }),
    ).rejects.toThrow("process.exit(1)");

    expect(exit.getCode()).toBe(1);
    expect(outputs.conclusion).toBe("failure");
    expect(outputs.error_message).toMatch(/usage limit|limit hit/i);
  });

  it("fails closed when single-pass exits 0 after an agent_loop error without a successful result", async () => {
    const exit = mockProcessExit();
    const cli = await makeFakeDroid(`
printf '{"type":"error","source":"agent_loop","error_code":"usage_limit","message":"quota exceeded"}\\n'
exit 0
`);
    await expect(
      runDroid(promptPath, {
        pathToDroidExecutable: cli,
        singlePassOutput: outputPath,
      }),
    ).rejects.toThrow("process.exit(1)");

    expect(exit.getCode()).toBe(1);
    expect(outputs.conclusion).toBe("failure");
    expect(outputs.error_message).toMatch(/quota exceeded|usage limit/i);
  });

  it("fails closed when single-pass process is killed by a signal (null exit code)", async () => {
    const exit = mockProcessExit();
    const cli = await makeFakeDroid(`
kill -TERM $$
`);
    await expect(
      runDroid(promptPath, {
        pathToDroidExecutable: cli,
        singlePassOutput: outputPath,
      }),
    ).rejects.toThrow("process.exit(1)");

    expect(exit.getCode()).toBe(1);
    expect(outputs.conclusion).toBe("failure");
    expect(outputs.error_message).toContain(
      "Droid Exec was terminated by SIGTERM before it finished",
    );
  }, 25000);
});
