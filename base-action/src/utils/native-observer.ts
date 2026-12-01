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
        event("close", { ...fields, capture_ok: !failed });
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
