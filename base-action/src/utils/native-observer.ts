import { createHash, randomUUID } from "crypto";
import {
  accessSync,
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from "fs";
import { delimiter, isAbsolute, join, resolve } from "path";

const hash = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("hex");
const fileHash = (path: string) => {
  try {
    return hash(readFileSync(path));
  } catch {
    return null;
  }
};
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const identifier = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 256;

/** Private diagnostic only. This records facts, never repairs model output. */
export function configureNativeObserver() {
  const directory = process.env.TASK32_OBSERVER_DIR;
  if (!directory) return undefined;
  const info = lstatSync(directory);
  if (
    !isAbsolute(directory) ||
    realpathSync(directory) !== resolve(directory) ||
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    (info.mode & 0o777) !== 0o700 ||
    info.uid !== process.getuid?.()
  ) {
    throw new Error(
      "Native observer requires an owned private canonical directory",
    );
  }

  return (input: {
    executable: string;
    args: string[];
    prompt: string;
    env: Record<string, string>;
    cwd: string;
    attempt: number;
    retryAttempt: number;
    reason: string;
  }) => {
    const id = randomUUID();
    const flags =
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_WRONLY |
      constants.O_NOFOLLOW;
    const events = openSync(
      join(directory, `${id}.events.jsonl`),
      flags,
      0o600,
    );
    // Candidate content is not needed for the generation/copy question.
    const stdout =
      process.env.TASK32_OBSERVER_PHASE === "validator"
        ? openSync(join(directory, `${id}.stdout`), flags, 0o600)
        : undefined;
    let stdoutBytes = 0;
    const stdoutLimit = 16 * 1024 * 1024;
    let failed = false;
    let closed = false;
    const diffTarget = process.env.TASK32_OBSERVER_DIFF_PATH;
    const declaredDiff =
      diffTarget && isAbsolute(diffTarget) ? resolve(diffTarget) : undefined;
    const toolEvents: Record<string, unknown>[] = [];
    const toolIssues = new Set<string>();
    const taskCalls = new Set<string>();
    let readCalls = 0;
    const appendTool = (fields: Record<string, unknown>) => {
      if (toolEvents.length >= 256) {
        toolIssues.add("tool_witness_limit");
        return false;
      }
      toolEvents.push({ ...fields, observed_at: new Date().toISOString() });
      return true;
    };
    const oneField = (value: Record<string, unknown>, names: string[]) => {
      const supplied = names.filter((name) => value[name] !== undefined);
      if (!supplied.length) return undefined;
      const values = supplied.map((name) => value[name]);
      if (!values.every(identifier) || new Set(values).size !== 1) {
        toolIssues.add("ambiguous_tool_schema");
        return undefined;
      }
      return values[0];
    };
    const pending = join(directory, `${id}.incomplete`);
    // A recorder failure after spawn must not alter native retries or results.
    // The durable marker survives even when an optimistic close write succeeds
    // but its final flush or descriptor close fails.
    const safely = (operation: () => void) => {
      try {
        operation();
      } catch {
        failed = true;
      }
    };
    const event = (event: string, fields: Record<string, unknown> = {}) => {
      if (closed) return;
      safely(() => {
        const bytes = Buffer.from(
          JSON.stringify({
            schema_version: 1,
            start_id: id,
            event,
            at: new Date().toISOString(),
            ...fields,
          }) + "\n",
        );
        let offset = 0;
        while (offset < bytes.length)
          offset += writeSync(events, bytes, offset);
        fsyncSync(events);
      });
    };
    safely(() => {
      const marker = openSync(pending, flags, 0o600);
      try {
        fsyncSync(marker);
      } finally {
        closeSync(marker);
      }
    });
    let executable: string | null = null;
    for (const candidate of input.executable.includes("/")
      ? [resolve(input.cwd, input.executable)]
      : (input.env.PATH || "")
          .split(delimiter)
          .map((part) => resolve(input.cwd, part, input.executable))) {
      try {
        accessSync(candidate, constants.X_OK);
        executable = realpathSync(candidate);
        break;
      } catch {
        // A missing executable is still a recorded native start attempt.
      }
    }
    event("prepared", {
      durability_protocol: "pending-marker-v1",
      attempt: input.attempt,
      retry_attempt: input.retryAttempt,
      reason: input.reason,
      phase: process.env.TASK32_OBSERVER_PHASE || "unknown",
      executable,
      binary_sha256: executable ? fileHash(executable) : null,
      args_sha256: hash(JSON.stringify(input.args)),
      prompt_sha256: fileHash(input.prompt),
      cwd: input.cwd,
      home: input.env.HOME || null,
      settings: [
        join(input.cwd, ".factory", "settings.json"),
        ...(input.env.HOME
          ? [join(input.env.HOME, ".factory", "settings.json")]
          : []),
      ].map((path) => ({ path, sha256: fileHash(path) })),
    });
    safely(() => {
      const descriptor = openSync(
        directory,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      try {
        fsyncSync(descriptor);
      } finally {
        closeSync(descriptor);
      }
    });
    if (failed) {
      if (stdout !== undefined) safely(() => closeSync(stdout));
      safely(() => closeSync(events));
      throw new Error(
        "Native observer could not persist the pre-spawn receipt",
      );
    }
    return {
      event,
      observeParsedEvent: (value: unknown) =>
        safely(() => {
          if (closed || !record(value)) return;
          if (value.type !== "tool_call" && value.type !== "tool_result") {
            if (typeof value.type === "string" && value.type.startsWith("tool"))
              toolIssues.add("unsupported_tool_event_type");
            return;
          }
          // Legacy id and SDK toolUseId are IDs. Legacy toolId is a NAME.
          const name = oneField(value, ["toolName", "toolId"]);
          if (
            !name &&
            (value.toolName !== undefined || value.toolId !== undefined)
          )
            return;
          if (value.type === "tool_call" && !name) {
            toolIssues.add("unrecognized_tool_schema");
            return;
          }
          const call = oneField(value, ["id", "toolUseId"]);
          if (!call) {
            toolIssues.add("unrecognized_tool_schema");
            return;
          }
          const identityField =
            value.id !== undefined
              ? value.toolUseId !== undefined
                ? "both-equal"
                : "id"
              : "toolUseId";
          if (value.type === "tool_call" && name !== "Task" && name !== "Read")
            return;
          if (
            value.type === "tool_result" &&
            !taskCalls.has(call) &&
            name !== "Task"
          )
            return;
          const nullableIdentifier = (field: "session_id" | "messageId") => {
            if (value[field] === undefined) return null;
            if (identifier(value[field])) return value[field];
            toolIssues.add("unsupported_tool_fact");
            return null;
          };
          const joins = {
            stream_session_id: nullableIdentifier("session_id"),
            message_id: nullableIdentifier("messageId"),
          };
          if (value.type === "tool_result") {
            if (!taskCalls.has(call) && name !== "Task") return;
            if (name !== undefined && name !== "Task") {
              toolIssues.add("task_result_tool_mismatch");
              return;
            }
            if (!taskCalls.has(call)) toolIssues.add("unmatched_task_result");
            if (typeof value.isError !== "boolean")
              toolIssues.add("unsupported_tool_fact");
            appendTool({
              ...joins,
              kind: "task_result",
              call_id: call,
              identity_field: identityField,
              call_observed: taskCalls.has(call),
              is_error:
                typeof value.isError === "boolean" ? value.isError : null,
            });
            return;
          }
          if (name !== "Task" && name !== "Read") return;
          const parameters = record(value.parameters)
            ? value.parameters
            : undefined;
          if (name === "Task") {
            if (
              typeof parameters?.subagent_type !== "string" ||
              (parameters?.resume !== undefined &&
                typeof parameters.resume !== "string")
            )
              toolIssues.add("unsupported_tool_fact");
            if (
              appendTool({
                ...joins,
                kind: "task_call",
                call_id: call,
                identity_field: identityField,
                security_role_requested:
                  typeof parameters?.subagent_type === "string"
                    ? parameters.subagent_type === "security-reviewer"
                    : null,
                resume_requested:
                  parameters &&
                  (parameters.resume === undefined ||
                    typeof parameters.resume === "string")
                    ? Boolean(parameters.resume)
                    : null,
              })
            )
              taskCalls.add(call);
            return;
          }
          readCalls++;
          if (!declaredDiff) {
            toolIssues.add("diff_target_unconfigured");
            return;
          }
          if (typeof parameters?.file_path !== "string") {
            toolIssues.add("read_target_unknown");
            return;
          }
          if (resolve(input.cwd, parameters.file_path) !== declaredDiff) return;
          const range = (field: "offset" | "limit") => {
            const supplied = parameters[field] !== undefined;
            const value = parameters[field];
            const valid =
              typeof value === "number" &&
              Number.isSafeInteger(value) &&
              value >= (field === "offset" ? 0 : 1);
            if (supplied && !valid) toolIssues.add("invalid_read_range");
            return {
              [`${field}_present`]: supplied,
              [`${field}_argument`]: valid ? value : null,
            };
          };
          appendTool({
            ...joins,
            kind: "diff_read",
            call_id: call,
            identity_field: identityField,
            ...range("offset"),
            ...range("limit"),
          });
        }),
      stdout: (data: Buffer) =>
        safely(() => {
          if (stdout === undefined) return;
          if (stdoutBytes + data.length > stdoutLimit) {
            failed = true;
            return;
          }
          let offset = 0;
          while (offset < data.length)
            offset += writeSync(stdout, data, offset);
          stdoutBytes += data.length;
        }),
      close: (fields: Record<string, unknown>) => {
        if (closed) return;
        if (stdout !== undefined) safely(() => fsyncSync(stdout));
        event("close", {
          ...fields,
          capture_ok: !failed,
          tool_witness: {
            schema_version: 1,
            scope: "root-stream-only",
            diff_target_configured: declaredDiff !== undefined,
            read_calls_seen: readCalls,
            events: toolEvents,
            issues: [...toolIssues].sort(),
          },
        });
        closed = true;
        if (stdout !== undefined) safely(() => closeSync(stdout));
        safely(() => closeSync(events));
        // A crash before this unlink leaves a conservative incomplete marker.
        // Do not add a fallible post-unlink flush that could attest success first.
        if (!failed) safely(() => unlinkSync(pending));
      },
    };
  };
}
