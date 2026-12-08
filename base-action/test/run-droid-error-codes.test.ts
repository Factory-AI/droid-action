import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as core from "@actions/core";
import { chmod, mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { runDroid } from "../src/run-droid";
import {
  DROID_ERROR_CODES,
  parseDroidErrorCode,
} from "../src/utils/error-codes";
import { validateEnvironmentVariables } from "../src/validate-env";

describe("parseDroidErrorCode", () => {
  test("accepts every documented wire code and trims whitespace", () => {
    for (const code of DROID_ERROR_CODES) {
      expect(parseDroidErrorCode(code)).toBe(code);
      expect(parseDroidErrorCode(`  ${code}\n`)).toBe(code);
    }
  });

  test("returns undefined for unknown future codes and non-strings", () => {
    expect(parseDroidErrorCode("future_error_code")).toBeUndefined();
    expect(parseDroidErrorCode("")).toBeUndefined();
    expect(parseDroidErrorCode("   ")).toBeUndefined();
    expect(parseDroidErrorCode(null)).toBeUndefined();
    expect(parseDroidErrorCode(undefined)).toBeUndefined();
    expect(parseDroidErrorCode(402)).toBeUndefined();
  });
});

describe("MissingApiKeyError", () => {
  test("tags missing FACTORY_API_KEY failures with auth_error", () => {
    const prevKey = process.env.FACTORY_API_KEY;
    const prevByok = process.env.DROID_BYOK_ACTIVE;
    delete process.env.FACTORY_API_KEY;
    delete process.env.DROID_BYOK_ACTIVE;
    try {
      let caught: unknown;
      try {
        validateEnvironmentVariables();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as { errorCode?: unknown }).errorCode).toBe("auth_error");
    } finally {
      if (prevKey !== undefined) process.env.FACTORY_API_KEY = prevKey;
      if (prevByok !== undefined) process.env.DROID_BYOK_ACTIVE = prevByok;
    }
  });
});

describe("runDroid structured error_code handling", () => {
  let dir: string;
  let fakeDroid: string;
  let promptPath: string;
  let invocationsPath: string;
  let outputs: Record<string, string>;
  let setOutputSpy: ReturnType<typeof spyOn>;
  let exitSpy: ReturnType<typeof spyOn>;
  const originalInvocations = process.env.DROID_FAKE_INVOCATIONS;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "droid-error-codes-"));
    fakeDroid = join(dir, "droid");
    promptPath = join(dir, "prompt.txt");
    invocationsPath = join(dir, "invocations.log");
    await writeFile(promptPath, "review this PR");
    process.env.DROID_FAKE_INVOCATIONS = invocationsPath;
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
    if (originalInvocations === undefined) {
      delete process.env.DROID_FAKE_INVOCATIONS;
    } else {
      process.env.DROID_FAKE_INVOCATIONS = originalInvocations;
    }
    await rm(dir, { recursive: true, force: true });
  });

  test("short-circuits retries and emits error_code=usage_limit even when prose does not match legacy regexes", async () => {
    const script = `#!/usr/bin/env bash
echo run >> "$DROID_FAKE_INVOCATIONS"
echo '{"type":"system","subtype":"init","cwd":"/","session_id":"s","tools":[],"model":"m","reasoning_effort":"medium"}'
echo '{"type":"error","source":"agent_loop","error_code":"usage_limit","message":"Account plan cap reached.","timestamp":2,"session_id":"s"}'
echo '{"type":"error","source":"cli","message":"Exec failed","timestamp":3,"session_id":"s"}'
exit 1
`;
    await writeFile(fakeDroid, script);
    await chmod(fakeDroid, 0o755);

    exitSpy = spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as never);

    const started = Date.now();
    await expect(
      runDroid(promptPath, {
        pathToDroidExecutable: fakeDroid,
        showFullOutput: "false",
      }),
    ).rejects.toThrow("process.exit(1)");

    expect(outputs.conclusion).toBe("failure");
    expect(outputs.error_code).toBe("usage_limit");
    expect(outputs.error_message).toContain("Account plan cap reached.");
    const invocations = await readFile(invocationsPath, "utf8");
    expect(invocations.trim().split("\n")).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(4000);
  }, 15000);

  test("retries with org default model when error_code=model_policy_blocked even with non-matching prose", async () => {
    const script = `#!/usr/bin/env bash
echo "$*" >> "$DROID_FAKE_INVOCATIONS"
if [[ "$*" == *"--model"* ]]; then
  echo '{"type":"error","source":"cli","error_code":"model_policy_blocked","message":"Blocked by workspace rule","timestamp":1}'
  exit 1
fi
echo '{"type":"completion","finalText":"Review complete","numTurns":1,"durationMs":10,"session_id":"s"}'
exit 0
`;
    await writeFile(fakeDroid, script);
    await chmod(fakeDroid, 0o755);

    await runDroid(promptPath, {
      pathToDroidExecutable: fakeDroid,
      droidArgs: "--model gpt-5.2",
      showFullOutput: "false",
    });

    expect(outputs.conclusion).toBe("success");
    expect(outputs.model_fallback_note).toContain("`gpt-5.2`");
    expect(outputs.model_fallback_note).toContain(
      "organization's model policy",
    );
    const lines = (await readFile(invocationsPath, "utf8")).trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("--model gpt-5.2");
    expect(lines[1]).not.toContain("--model");
  }, 15000);

  test("extracts detail from a json result event when error_code=usage_limit", async () => {
    const script = `#!/usr/bin/env bash
echo '{"type":"result","subtype":"failure","is_error":true,"error_code":"usage_limit","result":"Billing period token cap hit."}'
exit 1
`;
    await writeFile(fakeDroid, script);
    await chmod(fakeDroid, 0o755);

    exitSpy = spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as never);

    await expect(
      runDroid(promptPath, {
        pathToDroidExecutable: fakeDroid,
        showFullOutput: "false",
      }),
    ).rejects.toThrow("process.exit(1)");

    expect(outputs.error_code).toBe("usage_limit");
    expect(outputs.error_message).toContain("Billing period token cap hit.");
  }, 15000);

  test("emits error_code=max_turns_exceeded when max_turns stops the run", async () => {
    const script = `#!/usr/bin/env bash
echo '{"type":"system","subtype":"init","cwd":"/","session_id":"s","tools":[],"model":"m","reasoning_effort":"medium"}'
echo '{"type":"message","role":"assistant","id":"a1","text":"turn 1","timestamp":1,"session_id":"s"}'
echo '{"type":"message","role":"assistant","id":"a2","text":"turn 2","timestamp":2,"session_id":"s"}'
exec sleep 30
`;
    await writeFile(fakeDroid, script);
    await chmod(fakeDroid, 0o755);

    exitSpy = spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as never);

    await expect(
      runDroid(promptPath, {
        pathToDroidExecutable: fakeDroid,
        maxTurns: "1",
        showFullOutput: "false",
      }),
    ).rejects.toThrow("process.exit(1)");

    expect(outputs.conclusion).toBe("failure");
    expect(outputs.error_code).toBe("max_turns_exceeded");
  }, 15000);

  test("clears an earlier transient error_code after a non-error result", async () => {
    const script = `#!/usr/bin/env bash
echo '{"type":"error","source":"agent_loop","message":"Temporary limit","error_code":"rate_limit"}'
echo '{"type":"result","is_error":false,"result":"recovered"}'
exit 1
`;
    await writeFile(fakeDroid, script);
    await chmod(fakeDroid, 0o755);

    exitSpy = spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as never);

    await expect(
      runDroid(promptPath, {
        pathToDroidExecutable: fakeDroid,
        showFullOutput: "false",
      }),
    ).rejects.toThrow("process.exit(1)");

    expect(outputs.error_code).toBeUndefined();
  }, 25000);

  test("keeps model-policy fallback and usage-limit short-circuit active when tagged with a different error_code", async () => {
    const policyScript = `#!/usr/bin/env bash
echo "$*" >> "$DROID_FAKE_INVOCATIONS"
if [[ "$*" == *"--model"* ]]; then
  cat <<'JSON'
{"type":"error","source":"agent_loop","error_code":"permission_denied","message":"403 This model is not available due to your organization's security settings.","timestamp":1}
JSON
  exit 1
fi
echo '{"type":"completion","finalText":"Review complete","numTurns":1,"durationMs":10,"session_id":"s"}'
exit 0
`;
    await writeFile(fakeDroid, policyScript);
    await chmod(fakeDroid, 0o755);

    await runDroid(promptPath, {
      pathToDroidExecutable: fakeDroid,
      droidArgs: "--model gpt-5.2",
      showFullOutput: "false",
    });

    expect(outputs.conclusion).toBe("success");
    const lines = (await readFile(invocationsPath, "utf8")).trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[1]).not.toContain("--model");

    // Usage limit prose tagged as rate_limit still short-circuits retries immediately.
    await writeFile(invocationsPath, "");
    outputs = {};
    const limitScript = `#!/usr/bin/env bash
echo run >> "$DROID_FAKE_INVOCATIONS"
echo '{"type":"error","source":"agent_loop","error_code":"rate_limit","message":"Token usage limit reached for this billing period.","timestamp":1}'
exit 1
`;
    await writeFile(fakeDroid, limitScript);
    await chmod(fakeDroid, 0o755);

    exitSpy = spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as never);

    const started = Date.now();
    await expect(
      runDroid(promptPath, {
        pathToDroidExecutable: fakeDroid,
        showFullOutput: "false",
      }),
    ).rejects.toThrow("process.exit(1)");

    expect(outputs.error_code).toBe("usage_limit");
    const limitRuns = (await readFile(invocationsPath, "utf8"))
      .trim()
      .split("\n");
    expect(limitRuns).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(4000);
  }, 15000);
});
