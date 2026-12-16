import * as core from "@actions/core";
import { createHash } from "crypto";
import { readFile, realpath } from "fs/promises";
import { isAbsolute } from "path";
import {
  evaluateSinglePassCliVersion,
  formatUnsupportedCliVersionError,
  MIN_SINGLE_PASS_CLI_VERSION,
} from "../utils/cli-version";
import { readDroidCliVersion } from "../utils/droid-cli";

export type FreezeReviewCliOptions = {
  /**
   * When true (standard code review), require Droid CLI >= minVersion and fail
   * fast before `droid exec` if missing, unparseable, or older.
   */
  requireSinglePassCli?: boolean;
  minVersion?: string;
};

function failUnsupportedCli(message: string, reviewCliVersion = ""): never {
  core.setOutput("review_cli_version", reviewCliVersion);
  core.setOutput("conclusion", "failure");
  core.setOutput("error_code", "cli_version_unsupported");
  core.setOutput("error_message", message);
  throw Object.assign(new Error(message), {
    errorCode: "cli_version_unsupported" as const,
  });
}

/** Runs after CLI installation and before the first model starts. */
export async function freezeReviewCli(
  input = process.env.INPUT_PATH_TO_DROID_EXECUTABLE,
  options: FreezeReviewCliOptions = {},
) {
  const requireSinglePassCli =
    options.requireSinglePassCli ??
    process.env.REQUIRE_SINGLE_PASS_CLI === "true";
  const minVersion = options.minVersion ?? MIN_SINGLE_PASS_CLI_VERSION;

  const candidate = input?.trim() || Bun.which("droid");
  if (!candidate) {
    if (requireSinglePassCli) {
      failUnsupportedCli(
        formatUnsupportedCliVersionError(
          {
            supported: false,
            version: null,
            reason: "Could not locate the Droid CLI executable",
          },
          { platform: "github", minVersion },
        ),
      );
    }
    throw new Error("Could not locate the trusted Droid executable");
  }

  let executable: string;
  let bytes: Buffer;
  let probedVersion: string | undefined;
  try {
    executable = await realpath(candidate);
    if (!isAbsolute(executable))
      throw new Error("Droid executable must resolve to an absolute path");
    [bytes, probedVersion] = await Promise.all([
      readFile(executable),
      readDroidCliVersion(executable, process.env),
    ]);
  } catch (error) {
    if (requireSinglePassCli) {
      const detail = error instanceof Error ? error.message : String(error);
      failUnsupportedCli(
        formatUnsupportedCliVersionError(
          {
            supported: false,
            version: null,
            reason: detail,
          },
          { platform: "github", minVersion },
        ),
      );
    }
    throw error;
  }

  const reviewCliVersion = probedVersion ?? "";

  if (requireSinglePassCli) {
    const evaluation = evaluateSinglePassCliVersion(probedVersion, minVersion);
    if (!evaluation.supported) {
      failUnsupportedCli(
        formatUnsupportedCliVersionError(evaluation, {
          platform: "github",
          minVersion,
        }),
        reviewCliVersion,
      );
    }
    console.log(
      `Droid CLI ${evaluation.version} meets minimum version >= ${minVersion}.`,
    );
  }

  const outputs = {
    review_cli_path: executable,
    review_cli_sha256: createHash("sha256").update(bytes).digest("hex"),
    review_cli_version: reviewCliVersion,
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
