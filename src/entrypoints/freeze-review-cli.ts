import * as core from "@actions/core";
import { createHash } from "crypto";
import { readFile, realpath } from "fs/promises";
import { isAbsolute } from "path";
import { evaluateSinglePassCliVersion } from "../utils/cli-version";
import { readDroidCliVersion } from "../utils/droid-cli";

export type FreezeReviewCliOptions = {
  singlePassReady?: boolean;
  minVersion?: string;
};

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
