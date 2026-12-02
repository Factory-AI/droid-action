import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { configureNativeObserver } from "../src/utils/native-observer";

const original = { ...process.env };
let root: string;
let directory: string;
let target: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "task32-phase-"));
  directory = join(root, "observer");
  mkdirSync(directory, { mode: 0o700 });
  target = join(root, "pr.diff");
  writeFileSync(join(root, "prompt"), "DO-NOT-EXPORT-PROMPT");
  process.env.TASK32_OBSERVER_DIR = directory;
  process.env.TASK32_OBSERVER_PHASE = "candidate";
  process.env.TASK32_OBSERVER_DIFF_PATH = target;
});

afterEach(() => {
  for (const key of Object.keys(process.env))
    if (!(key in original)) delete process.env[key];
  Object.assign(process.env, original);
  rmSync(root, { recursive: true, force: true });
});

function observation() {
  const observe = configureNativeObserver();
  if (!observe) throw new Error("observer not enabled");
  const value = observe({
    executable: "/usr/bin/true",
    args: [],
    prompt: join(root, "prompt"),
    env: { HOME: root, PATH: "/usr/bin:/bin" },
    cwd: root,
    attempt: 1,
    retryAttempt: 1,
    reason: "native",
  });
  value.event("spawn", { pid: 123 });
  value.event("session", { session_id: "synthetic-root" });
  return value;
}

function closed() {
  const names = readdirSync(directory).filter((name) =>
    name.endsWith(".events.jsonl"),
  );
  expect(names).toHaveLength(1);
  const rows = readFileSync(join(directory, names[0]!), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(rows.map((row) => row.event)).toEqual([
    "prepared",
    "spawn",
    "session",
    "close",
  ]);
  const close = rows.at(-1);
  expect(close.capture_ok).toBe(true);
  expect(
    readdirSync(directory).some((name) => name.endsWith(".incomplete")),
  ).toBe(false);
  return close;
}

test("present malformed or capped Task facts are explicit unknown without failing native capture", () => {
  const value = observation();
  value.observeParsedEvent({
    type: "tool_call",
    id: "malformed-task",
    toolName: "Task",
    session_id: "PRIVATE-SESSION-".repeat(30),
    messageId: false,
    parameters: { subagent_type: false, resume: 7 },
  });
  value.observeParsedEvent({
    type: "tool_result",
    id: "malformed-task",
    toolId: "Task",
    isError: "false",
  });
  value.close({ code: 0, signal: null });
  const result = closed().tool_witness;
  expect(result.events).toHaveLength(2);
  expect(result.issues).toContain("unsupported_tool_fact");
  expect(result.events[0]).toMatchObject({
    stream_session_id: null,
    message_id: null,
    security_role_requested: null,
    resume_requested: null,
  });
  expect(result.events[1].is_error).toBeNull();
  expect(JSON.stringify(result)).not.toContain("PRIVATE-");
});

for (const malformed of [
  {
    name: "overlong session",
    call: { session_id: "PRIVATE-SESSION-".repeat(30) },
    result: {},
  },
  { name: "boolean session", call: { session_id: false }, result: {} },
  { name: "null session", call: { session_id: null }, result: {} },
  { name: "boolean message", call: { messageId: false }, result: {} },
  {
    name: "overlong message",
    call: { messageId: "PRIVATE-MESSAGE-".repeat(30) },
    result: {},
  },
  {
    name: "boolean role",
    call: { parameters: { subagent_type: false } },
    result: {},
  },
  { name: "array parameters", call: { parameters: [] }, result: {} },
  {
    name: "numeric resume",
    call: { parameters: { subagent_type: "security-reviewer", resume: 7 } },
    result: {},
  },
  { name: "string error", call: {}, result: { isError: "false" } },
  { name: "numeric error", call: {}, result: { isError: 0 } },
]) {
  test(`isolated ${malformed.name} cannot hide behind otherwise valid Task facts`, () => {
    const value = observation();
    value.observeParsedEvent({
      type: "tool_call",
      id: "task",
      toolName: "Task",
      parameters: { subagent_type: "security-reviewer" },
      ...malformed.call,
    });
    value.observeParsedEvent({
      type: "tool_result",
      id: "task",
      toolName: "Task",
      isError: false,
      ...malformed.result,
    });
    value.close({ code: 0, signal: null });
    const result = closed().tool_witness;
    expect(result.events).toHaveLength(2);
    expect(result.issues).toEqual(["unsupported_tool_fact"]);
    expect(JSON.stringify(result)).not.toContain("PRIVATE-");
  });
}

test("valid nonsecurity role is false, not malformed, and optional absent SDK joins stay nullable", () => {
  const value = observation();
  value.observeParsedEvent({
    type: "tool_call",
    toolUseId: "worker-task",
    toolName: "Task",
    parameters: { subagent_type: "worker" },
  });
  value.observeParsedEvent({
    type: "tool_result",
    toolUseId: "worker-task",
    toolName: "Task",
    isError: false,
  });
  value.close({ code: 0, signal: null });
  const result = closed().tool_witness;
  expect(result.events).toHaveLength(2);
  expect(result.events[0]).toMatchObject({
    stream_session_id: null,
    message_id: null,
    security_role_requested: false,
  });
  expect(result.issues).toEqual([]);
});

test("Task resume follows valid-string raw truthiness, never trimming or exporting the child ID", () => {
  const value = observation();
  for (const [index, resume] of [
    undefined,
    "",
    " ",
    "DO-NOT-EXPORT-RESUMED-CHILD",
    7,
  ].entries()) {
    value.observeParsedEvent({
      type: "tool_call",
      id: `resume-${index}`,
      toolName: "Task",
      parameters: { subagent_type: "security-reviewer", resume },
    });
  }
  value.close({ code: 0, signal: null });
  const result = closed().tool_witness;
  expect(result.events).toHaveLength(5);
  expect(
    result.events.map(
      (event: { resume_requested: boolean | null }) => event.resume_requested,
    ),
  ).toEqual([false, false, true, true, null]);
  expect(JSON.stringify(result)).not.toContain("DO-NOT-EXPORT");
});

test("conflicting result tool names cannot become a successful Task pair", () => {
  const value = observation();
  value.observeParsedEvent({
    type: "tool_call",
    id: "task-1",
    toolName: "Task",
    parameters: { subagent_type: "security-reviewer" },
  });
  value.observeParsedEvent({
    type: "tool_result",
    id: "task-1",
    toolName: "Task",
    toolId: "Read",
    isError: false,
  });
  value.close({ code: 0, signal: null });
  const result = closed().tool_witness;
  expect(result.events).toHaveLength(1);
  expect(result.issues).toContain("ambiguous_tool_schema");
});

test("retains finite source session/message joins rather than unbound role strings", () => {
  const value = observation();
  value.observeParsedEvent({
    type: "tool_call",
    id: "task-1",
    session_id: "synthetic-root",
    messageId: "parent-message",
    toolId: "Task",
    parameters: { subagent_type: "security-reviewer", prompt: "DO-NOT-EXPORT" },
  });
  value.close({ code: 0, signal: null });
  expect(closed().tool_witness.events[0]).toMatchObject({
    stream_session_id: "synthetic-root",
    message_id: "parent-message",
  });
});

test("legacy id joins Task call/result; toolId stays a tool NAME", () => {
  const value = observation();
  value.observeParsedEvent({
    type: "tool_call",
    id: "legacy-use-1",
    toolName: "Task",
    toolId: "Task",
    messageId: "legacy-message",
    parameters: {
      subagent_type: "security-reviewer",
      prompt: "DO-NOT-EXPORT-PROMPT",
    },
  });
  value.observeParsedEvent({
    type: "tool_result",
    id: "legacy-use-1",
    toolId: "Task",
    isError: false,
    value: "DO-NOT-EXPORT-RESULT",
  });
  value.close({ code: 0, signal: null });
  const result = closed().tool_witness;
  expect(result.scope).toBe("root-stream-only");
  expect(result.events).toHaveLength(2);
  expect(result.events[0]).toMatchObject({
    kind: "task_call",
    call_id: "legacy-use-1",
    security_role_requested: true,
  });
  expect(result.events[1]).toMatchObject({
    kind: "task_result",
    call_id: "legacy-use-1",
    is_error: false,
  });
  expect(
    result.events.every(
      (event: { call_id: string }) => event.call_id !== "Task",
    ),
  ).toBe(true);
  expect(JSON.stringify(result)).not.toContain("DO-NOT-EXPORT");
});

test("SDK toolUseId is a distinct supported contract", () => {
  const value = observation();
  value.observeParsedEvent({
    type: "tool_call",
    toolUseId: "sdk-use-1",
    toolName: "Task",
    parameters: {
      subagent_type: "security-reviewer",
      description: "DO-NOT-EXPORT-DESCRIPTION",
    },
  });
  value.observeParsedEvent({
    type: "tool_result",
    toolUseId: "sdk-use-1",
    toolName: "Task",
    isError: true,
    error: "DO-NOT-EXPORT-ERROR",
  });
  value.close({ code: 0, signal: null });
  const result = closed().tool_witness;
  expect(result.events).toHaveLength(2);
  expect(result.events[0].call_id).toBe("sdk-use-1");
  expect(result.events[1].is_error).toBe(true);
  expect(result.issues).toEqual([]);
  expect(JSON.stringify(result)).not.toContain("DO-NOT-EXPORT");
});

test("only declared diff Read argument ranges survive; root reads are not child coverage", () => {
  const value = observation();
  value.observeParsedEvent({
    type: "tool_call",
    id: "read-1",
    toolId: "Read",
    parameters: {
      file_path: target,
      offset: 12,
      limit: 8,
      content: "DO-NOT-EXPORT-CONTENT",
    },
  });
  value.observeParsedEvent({
    type: "tool_call",
    id: "read-2",
    toolName: "Read",
    parameters: {
      file_path: join(root, "DO-NOT-EXPORT-OTHER-FILE"),
      offset: 1,
    },
  });
  value.close({ code: 0, signal: null });
  const result = closed().tool_witness;
  expect(result.read_calls_seen).toBe(2);
  expect(result.diff_target_configured).toBe(true);
  expect(result.events).toHaveLength(1);
  expect(result.events[0]).toMatchObject({
    kind: "diff_read",
    call_id: "read-1",
    offset_present: true,
    offset_argument: 12,
    limit_present: true,
    limit_argument: 8,
  });
  expect(JSON.stringify(result)).not.toContain(target);
  expect(JSON.stringify(result)).not.toContain("DO-NOT-EXPORT");
});

test("conflicting IDs and names remain unknown, never guessed into a join", () => {
  const value = observation();
  value.observeParsedEvent({
    type: "tool_call",
    id: "a",
    toolUseId: "b",
    toolName: "Task",
    parameters: { subagent_type: "security-reviewer" },
  });
  value.observeParsedEvent({
    type: "tool_call",
    id: "c",
    toolName: "Task",
    toolId: "Read",
    parameters: {},
  });
  value.close({ code: 0, signal: null });
  const result = closed().tool_witness;
  expect(result.events).toEqual([]);
  expect(result.issues).toContain("ambiguous_tool_schema");
});

test("missing target and unsupported names cannot become an empty-work claim", () => {
  delete process.env.TASK32_OBSERVER_DIFF_PATH;
  const value = observation();
  value.observeParsedEvent({
    type: "tool_call",
    id: "read-1",
    toolName: "Read",
    parameters: { file_path: target },
  });
  value.observeParsedEvent({
    type: "tool_call",
    id: "other-1",
    tool_name: "Task",
    parameters: {},
  });
  value.close({ code: 0, signal: null });
  const result = closed().tool_witness;
  expect(result.diff_target_configured).toBe(false);
  expect(result.events).toEqual([]);
  expect(result.issues).toContain("diff_target_unconfigured");
  expect(result.issues).toContain("unrecognized_tool_schema");
});

test("metadata cap stays bounded and explicit while native capture remains complete", () => {
  const value = observation();
  for (let index = 0; index < 512; index++)
    value.observeParsedEvent({
      type: "tool_call",
      id: "x".repeat(240) + index,
      toolName: "Task",
      messageId: "m".repeat(256),
      parameters: {
        subagent_type: "security-reviewer",
        prompt: "P".repeat(10000),
      },
    });
  value.close({ code: 0, signal: null });
  const result = closed().tool_witness;
  expect(result.events).toHaveLength(256);
  expect(result.issues).toContain("tool_witness_limit");
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(512 * 1024);
});

test("worst escaped identifiers remain below the existing four-MiB record limit", () => {
  const value = observation();
  for (let index = 0; index < 256; index++)
    value.observeParsedEvent({
      type: "tool_call",
      id: "\u0000".repeat(252) + String(index).padStart(4, "0"),
      toolName: "Task",
      session_id: "\u0000".repeat(256),
      messageId: "\u0000".repeat(256),
      parameters: {
        subagent_type: "security-reviewer",
        prompt: "DO-NOT-EXPORT".repeat(10000),
      },
    });
  value.close({ code: 0, signal: null });
  const result = closed().tool_witness;
  expect(result.events).toHaveLength(256);
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(
    2 * 1024 * 1024,
  );
  expect(result.issues).toEqual([]);
});

test("invalid numeric range arguments are not coerced or called complete", () => {
  const value = observation();
  value.observeParsedEvent({
    type: "tool_call",
    id: "read-1",
    toolName: "Read",
    parameters: { file_path: target, offset: "12", limit: -1 },
  });
  value.close({ code: 0, signal: null });
  const result = closed().tool_witness;
  expect(result.events).toHaveLength(1);
  expect(result.events[0].offset_argument).toBeNull();
  expect(result.events[0].limit_argument).toBeNull();
  expect(result.issues).toContain("invalid_read_range");
});
