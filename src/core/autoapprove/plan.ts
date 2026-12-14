import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { redactCredentials } from "../../utils/redact-credentials";
import {
  AUTOAPPROVE_SETTLE_MAX_BODY_BYTES,
  AutoapproveError,
  AutoapprovePlanSchema,
  AutoapproveResultFileSchema,
  type AutoapprovePlan,
  type AutoapproveResultFile,
  type AutoapproveSettleRequest,
} from "./types";

const MAX_LOGGED_ERROR_CHARS = 2000;

export function requiredEnv(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const value = env[name]?.trim();
  if (!value) throw new AutoapproveError("env_missing", `${name} is not set`);
  return value;
}

/** An error's message with the job's credentials removed, for the log. */
export function describeFailure(error: unknown): string {
  return redactCredentials(
    error instanceof Error ? error.message : String(error),
  ).slice(0, MAX_LOGGED_ERROR_CHARS);
}

export function parseFlag(value: string | undefined): boolean {
  return value?.trim().toLowerCase() === "true";
}

export function parsePositiveInt(
  value: string | undefined,
): number | undefined {
  const trimmed = value?.trim();
  if (!trimmed || !/^[1-9][0-9]*$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/** Writes JSON only its owner can read: these files carry the served judge. */
export async function writePrivateJson(
  path: string,
  value: unknown,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, JSON.stringify(value), { mode: 0o600 });
  // writeFile applies its mode only when it creates the file.
  await chmod(path, 0o600);
}

// Parse failures are reported without Zod's message, which can quote values
// from a file that holds the served judge.
export async function readAutoapprovePlan(
  path: string,
): Promise<AutoapprovePlan> {
  try {
    return AutoapprovePlanSchema.parse(
      JSON.parse(await readFile(path, "utf8")),
    );
  } catch {
    throw new AutoapproveError(
      "plan_unreadable",
      "The autoapprove plan from the begin step could not be read",
    );
  }
}

/**
 * Reads what the assess step left. A missing file means that step never got
 * to write one, which is still worth settling: Factory then marks the head
 * as unavailable instead of leaving a stale answer on it.
 */
export async function readAutoapproveResult(
  path: string,
): Promise<AutoapproveResultFile> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    return { result: { status: "failed", reason: "runner_died" } };
  }
  try {
    return AutoapproveResultFileSchema.parse(JSON.parse(raw));
  } catch {
    return { result: { status: "failed", reason: "result_unreadable" } };
  }
}

/**
 * The settle request for a plan and what the assess step left. A result too
 * large for Factory to read is settled as a failure rather than dropped.
 */
export function buildSettleRequest(
  plan: AutoapprovePlan,
  file: AutoapproveResultFile,
  leaseToken?: string,
): AutoapproveSettleRequest {
  const request: AutoapproveSettleRequest = {
    repo: plan.repo,
    pr: plan.pr,
    headSha: plan.headSha,
    ...(leaseToken ? { leaseToken } : {}),
    run: {
      ...plan.run,
      ...(file.droidCliVersion
        ? { droidCliVersion: file.droidCliVersion }
        : {}),
    },
    result: file.result,
    ...(file.shadow ? { shadow: file.shadow } : {}),
  };
  const fits = (candidate: AutoapproveSettleRequest) =>
    Buffer.byteLength(JSON.stringify(candidate)) <=
    AUTOAPPROVE_SETTLE_MAX_BODY_BYTES;
  if (fits(request)) return request;
  // The shadow re-check is only measured, so it gives way to the verdict,
  // and its failure marker too when even that does not fit beside it.
  const { shadow: _shadow, ...primary } = request;
  if (file.shadow) {
    const marked: AutoapproveSettleRequest = {
      ...primary,
      shadow: { status: "failed", reason: "result_too_large" },
    };
    if (fits(marked)) return marked;
  }
  if (fits(primary)) return primary;
  return {
    ...primary,
    result: { status: "failed", reason: "result_too_large" },
  };
}
