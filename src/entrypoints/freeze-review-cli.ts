import * as core from "@actions/core";
import { execFile } from "child_process";
import { createHash } from "crypto";
import { readFile, realpath } from "fs/promises";
import { isAbsolute } from "path";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

/** Best-effort version probe for the frozen review CLI; never fails the freeze. */
async function readReviewCliVersion(executable: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync(executable, ["--version"], {
      timeout: 15_000,
      env: {
        PATH: process.env.PATH || "/usr/bin:/bin",
        HOME: process.env.HOME || "",
      },
    });
    return stdout.trim().split("\n")[0]?.trim() || "";
  } catch {
    return "";
  }
}

/** Runs after CLI installation and before the first model starts. */
export async function freezeReviewCli(
  input = process.env.INPUT_PATH_TO_DROID_EXECUTABLE,
) {
  const customInput = input?.trim() ?? "";
  const candidate = customInput || Bun.which("droid");
  if (!candidate)
    throw new Error("Could not locate the trusted Droid executable");
  const executable = await realpath(candidate);
  if (!isAbsolute(executable))
    throw new Error("Droid executable must resolve to an absolute path");
  const [bytes, reviewCliVersion] = await Promise.all([
    readFile(executable),
    readReviewCliVersion(executable),
  ]);
  const outputs = {
    review_cli_path: executable,
    review_cli_sha256: createHash("sha256").update(bytes).digest("hex"),
    review_cli_version: reviewCliVersion,
    review_cli_custom: customInput ? "true" : "false",
    review_path: process.env.PATH || "/usr/bin:/bin",
    review_home: process.env.HOME || "",
  };
  for (const [key, value] of Object.entries(outputs))
    core.setOutput(key, value);
  return outputs;
}
if (import.meta.main)
  freezeReviewCli().catch((error) => {
    core.setFailed(
      error instanceof Error
        ? error.message
        : "Could not freeze Droid executable",
    );
    process.exitCode = 1;
  });
