import * as core from "@actions/core";
import { createHash } from "crypto";
import { readFile, realpath } from "fs/promises";
import { isAbsolute } from "path";
import {
  evaluateSinglePassCliVersion,
  isCliVersionAtLeast,
  MIN_SDK_LAUNCHER_CLI_VERSION,
} from "../utils/cli-version";
import { readDroidCliVersion } from "../utils/droid-cli";
import { sanitizeSinglePassDroidArgs } from "../utils/parse-tools";

export type FreezeReviewCliOptions = {
  singlePassReady?: boolean;
  minVersion?: string;
  codeReview?: boolean;
  sdkMinVersion?: string;
  /** The workflow's own `droid_args` input. */
  callerArgs?: string;
};

/** A launcher script is not a droid an SDK session can be started on. */
function isNativeExecutable(bytes: Buffer): boolean {
  const magic = bytes.toString("hex", 0, 4);
  if (process.platform === "win32") return magic.startsWith("4d5a");
  if (process.platform === "darwin")
    return ["cffaedfe", "cafebabe", "cafebabf"].includes(magic);
  return magic === "7f454c46";
}

/** Runs after CLI installation and before the first model starts. */
export async function freezeReviewCli(
  input = process.env.INPUT_PATH_TO_DROID_EXECUTABLE,
  options: FreezeReviewCliOptions = {},
) {
  const candidate = input?.trim() || Bun.which("droid");
  if (!candidate)
    throw new Error("Could not locate the trusted Droid executable");
  const executable = await realpath(candidate);
  if (!isAbsolute(executable))
    throw new Error("Droid executable must resolve to an absolute path");
  const [bytes, probedVersion] = await Promise.all([
    readFile(executable),
    readDroidCliVersion(executable, process.env),
  ]);
  const reviewCliVersion = probedVersion ?? "";

  const singlePassReady =
    options.singlePassReady ?? process.env.REVIEW_SINGLE_PASS_READY === "true";
  const evaluation = singlePassReady
    ? evaluateSinglePassCliVersion(probedVersion, options.minVersion)
    : {
        supported: false,
        version: null,
        reason: "Single-pass code review is not enabled for this run",
      };
  const useSinglePass = singlePassReady && evaluation.supported;

  // Below the floor exec is the only launcher, so nothing is logged.
  const sdkCandidate =
    (options.codeReview ?? process.env.REVIEW_CODE_REVIEW === "true") &&
    isCliVersionAtLeast(
      reviewCliVersion,
      options.sdkMinVersion ?? MIN_SDK_LAUNCHER_CLI_VERSION,
    );
  // The caller's flags are checked as the single-pass review passes them on.
  // An SDK launch names its own runtime settings file, replacing the workflow's.
  const execReason = !useSinglePass
    ? "the review runs in two passes"
    : !isNativeExecutable(bytes)
      ? "the Droid executable is not a native binary"
      : sanitizeSinglePassDroidArgs(
            options.callerArgs ?? process.env.DROID_ARGS ?? "",
          )
        ? "the caller's droid_args are passed to droid exec"
        : process.env.FACTORY_RUNTIME_SETTINGS_PATH
          ? "the workflow sets FACTORY_RUNTIME_SETTINGS_PATH"
          : null;
  const launcher = sdkCandidate && !execReason ? "sdk" : "exec";
  if (sdkCandidate)
    console.log(
      execReason
        ? `Review launcher: exec (${execReason}).`
        : "Review launcher: sdk.",
    );

  if (singlePassReady) {
    if (useSinglePass) {
      console.log(
        `Droid CLI ${evaluation.version} supports single-pass code review.`,
      );
    } else {
      console.log(
        `${evaluation.reason ?? "Droid CLI does not support single-pass code review"}; falling back to two-pass review.`,
      );
    }
  }

  const outputs = {
    review_cli_path: executable,
    review_cli_sha256: createHash("sha256").update(bytes).digest("hex"),
    review_cli_version: reviewCliVersion,
    review_path: process.env.PATH || "/usr/bin:/bin",
    review_home: process.env.HOME || "",
    review_single_pass_supported: evaluation.supported ? "true" : "false",
    review_single_pass: useSinglePass ? "true" : "false",
    launcher,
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
