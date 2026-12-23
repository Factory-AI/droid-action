import { describe, it, expect } from "bun:test";
import {
  collectExecTelemetry,
  extractPassTelemetry,
  parseTelemetryFile,
  passReportedError,
} from "../../src/gitlab/data/exec-telemetry";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

describe("extractPassTelemetry", () => {
  it("returns null when there are no JSON lines", () => {
    expect(extractPassTelemetry([])).toBeNull();
    expect(extractPassTelemetry(["not json", "still not"])).toBeNull();
  });

  it("picks the last completion event and extracts usage fields", () => {
    const lines = [
      '{"type":"system","subtype":"init","session_id":"abc"}',
      '{"type":"message","role":"user"}',
      '{"type":"completion","finalText":"hi","numTurns":12,"durationMs":42000,"session_id":"final-session","usage":{"input_tokens":1000,"output_tokens":250,"cache_read_input_tokens":50000}}',
    ];
    const out = extractPassTelemetry(lines);
    expect(out).not.toBeNull();
    expect(out!.sessionId).toBe("final-session");
    expect(out!.numTurns).toBe(12);
    expect(out!.durationMs).toBe(42000);
    expect(out!.inputTokens).toBe(1000);
    expect(out!.outputTokens).toBe(250);
    expect(out!.cacheReadInputTokens).toBe(50000);
    expect(out!.costUsd).toBeNull();
  });

  it("also recognizes legacy result events with cost_usd", () => {
    const lines = [
      '{"type":"result","cost_usd":0.42,"duration_ms":15000,"num_turns":8,"session_id":"sess"}',
    ];
    const out = extractPassTelemetry(lines);
    expect(out).not.toBeNull();
    expect(out!.costUsd).toBe(0.42);
    expect(out!.durationMs).toBe(15000);
    expect(out!.numTurns).toBe(8);
  });

  it("ignores malformed JSON lines and keeps scanning", () => {
    const lines = [
      "not json at all",
      "{broken",
      '{"type":"completion","numTurns":3,"session_id":"x"}',
    ];
    const out = extractPassTelemetry(lines);
    expect(out!.numTurns).toBe(3);
    expect(out!.sessionId).toBe("x");
  });
});

describe("passReportedError", () => {
  const result = (isError: boolean) =>
    `{"type":"result","is_error":${isError}}`;
  const loopError = '{"type":"error","source":"agent_loop","message":"402"}';
  const cliError = '{"type":"error","source":"cli","message":"bad flag"}';
  const toolError = '{"type":"error","source":"tool","message":"exit 1"}';
  const completion = '{"type":"completion"}';
  it.each([
    ["an error result", [result(true)], true],
    ["a successful last result", [result(true), result(false)], false],
    ["an error after a successful result", [result(false), loopError], false],
    ["an agent-loop error and no result", [loopError], true],
    ["a CLI error and no result", [cliError], true],
    ["a non-terminal error", [toolError], false],
    ["an error before the last completion", [loopError, completion], false],
    ["an error after the last completion", [completion, cliError], true],
    ["no events", ["not json"], false],
  ])("%s", (_name, lines, failed) => {
    expect(passReportedError(lines)).toBe(failed);
  });
});

describe("parseTelemetryFile", () => {
  it("returns null when file doesn't exist", async () => {
    const out = await parseTelemetryFile("/does/not/exist.jsonl");
    expect(out).toBeNull();
  });

  it("parses a real-looking pass log", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "droid-tele-"));
    const file = path.join(tmp, "pass.jsonl");
    await fs.writeFile(
      file,
      [
        '{"type":"system","subtype":"init","session_id":"s1"}',
        '{"type":"completion","numTurns":15,"durationMs":311617,"session_id":"s1","usage":{"input_tokens":35300,"output_tokens":10341}}',
      ].join("\n"),
    );
    const out = await parseTelemetryFile(file);
    expect(out!.sessionId).toBe("s1");
    expect(out!.numTurns).toBe(15);
    expect(out!.durationMs).toBe(311617);
    await fs.rm(tmp, { recursive: true, force: true });
  });
});

describe("collectExecTelemetry", () => {
  it("returns null passes and null totals when both files missing", async () => {
    const out = await collectExecTelemetry({
      pass1LogPath: "/missing/pass1.jsonl",
      pass2LogPath: "/missing/pass2.jsonl",
    });
    expect(out.pass1).toBeNull();
    expect(out.pass2).toBeNull();
    expect(out.totalCostUsd).toBeNull();
    expect(out.totalDurationMs).toBeNull();
    expect(out.totalNumTurns).toBeNull();
  });

  it("sums numTurns and durations across both passes", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "droid-tele-"));
    const p1 = path.join(tmp, "p1.jsonl");
    const p2 = path.join(tmp, "p2.jsonl");
    await fs.writeFile(
      p1,
      '{"type":"completion","numTurns":15,"durationMs":300000,"session_id":"s1"}',
    );
    await fs.writeFile(
      p2,
      '{"type":"completion","numTurns":29,"durationMs":400000,"session_id":"s2"}',
    );
    const out = await collectExecTelemetry({
      pass1LogPath: p1,
      pass2LogPath: p2,
    });
    expect(out.pass1!.sessionId).toBe("s1");
    expect(out.pass2!.sessionId).toBe("s2");
    expect(out.totalNumTurns).toBe(44);
    expect(out.totalDurationMs).toBe(700000);
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it("extracts structured error_code from error and result events without letting transient errors override completion", async () => {
    expect(
      extractPassTelemetry([
        '{"type":"system","subtype":"init","session_id":"s1"}',
        '{"type":"error","source":"agent_loop","error_code":"usage_limit","message":"Quota reached"}',
        '{"type":"error","source":"cli","message":"Exec failed"}',
      ]),
    ).toMatchObject({
      sessionId: "s1",
      errorCode: "usage_limit",
    });

    expect(
      extractPassTelemetry([
        '{"type":"result","is_error":true,"error_code":"context_too_large","duration_ms":500,"num_turns":2}',
      ]),
    ).toMatchObject({
      durationMs: 500,
      numTurns: 2,
      errorCode: "context_too_large",
    });

    // A successful completion clears any earlier transient error_code.
    expect(
      extractPassTelemetry([
        '{"type":"error","source":"agent_loop","error_code":"rate_limit","message":"429"}',
        '{"type":"completion","numTurns":4,"durationMs":1200,"session_id":"s2"}',
      ]),
    ).toMatchObject({
      sessionId: "s2",
      numTurns: 4,
      errorCode: null,
    });

    // Unknown future error_code values degrade to null instead of throwing.
    expect(
      extractPassTelemetry([
        '{"type":"error","source":"cli","error_code":"future_unknown_code","message":"oops"}',
      ]),
    ).toBeNull();

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "droid-tele-err-"));
    const p1 = path.join(tmp, "p1.jsonl");
    const p2 = path.join(tmp, "p2.jsonl");
    await fs.writeFile(
      p1,
      '{"type":"error","source":"agent_loop","error_code":"usage_limit","message":"Quota reached"}',
    );
    await fs.writeFile(p2, "");
    const collected = await collectExecTelemetry({
      pass1LogPath: p1,
      pass2LogPath: p2,
    });
    expect(collected.errorCode).toBe("usage_limit");
    await fs.rm(tmp, { recursive: true, force: true });
  });
});
