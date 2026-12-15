/**
 * Isolated Droid CLI version probe for single-pass code review rollout.
 *
 * Keeps all CLI version checking and 2-pass fallback gating in one place so
 * the fallback can be removed cleanly once older Droid CLIs are no longer in
 * use.
 *
 * Prerelease precedence follows SemVer 2.0.0 section 11:
 * - Build metadata (`+...`) is ignored.
 * - A prerelease has lower precedence than the normal release with the same
 *   major.minor.patch (e.g. `1.35.0-rc.1 < 1.35.0`), so prereleases of the
 *   minimum version fall back to two-pass unless `minVersion` itself names a
 *   prerelease.
 * - Prereleases of a newer release satisfy the minimum (e.g.
 *   `1.35.1-rc.1 > 1.35.0`).
 */

import { spawnSync } from "node:child_process";

// TODO: Update to the exact Droid CLI release version that ships the
// single-pass `review` skill and `code-review` (`pass: "full"`) tag routing.
export const MIN_SINGLE_PASS_CLI_VERSION = "1.35.0";

export type ParsedSemver = {
  major: number;
  minor: number;
  patch: number;
  prerelease: readonly string[] | null;
  raw: string;
};

export type CliVersionProbeOptions = {
  executable?: string;
  minVersion?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
};

export type CliVersionProbeResult = {
  supported: boolean;
  version: string | null;
  reason?: string;
};

const SEMVER_PATTERN =
  /^(?:(?:droid(?:-cli|\s+cli)?)\s+)?v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\s|$)/i;

const NUMERIC_IDENT = /^\d+$/;

const PROBE_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "SystemRoot",
  "USERPROFILE",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
] as const;

export function parseCliVersion(raw: string): ParsedSemver | null {
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return null;

  const match = SEMVER_PATTERN.exec(firstLine);
  if (!match) return null;

  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const prereleaseRaw = match[4];
  const buildRaw = match[5];

  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null;
  }

  const normalized = `${major}.${minor}.${patch}${prereleaseRaw ? `-${prereleaseRaw}` : ""}${buildRaw ? `+${buildRaw}` : ""}`;
  return {
    major,
    minor,
    patch,
    prerelease: prereleaseRaw ? prereleaseRaw.split(".") : null,
    raw: normalized,
  };
}

export function compareSemver(a: ParsedSemver, b: ParsedSemver): -1 | 0 | 1 {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;

  // Normal release > prerelease of the same major.minor.patch.
  if (a.prerelease === null && b.prerelease === null) return 0;
  if (a.prerelease === null) return 1;
  if (b.prerelease === null) return -1;

  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i++) {
    const left = a.prerelease[i];
    const right = b.prerelease[i];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    if (left === right) continue;

    const leftNumeric = NUMERIC_IDENT.test(left);
    const rightNumeric = NUMERIC_IDENT.test(right);
    if (leftNumeric && rightNumeric) {
      const diff = BigInt(left) - BigInt(right);
      if (diff !== 0n) return diff < 0n ? -1 : 1;
      continue;
    }
    if (leftNumeric !== rightNumeric) {
      return leftNumeric ? -1 : 1;
    }
    return left < right ? -1 : 1;
  }

  return 0;
}

export function isCliVersionAtLeast(
  version: string,
  minVersion = MIN_SINGLE_PASS_CLI_VERSION,
): boolean {
  const parsed = parseCliVersion(version);
  const minimum = parseCliVersion(minVersion);
  if (!parsed || !minimum) return false;
  return compareSemver(parsed, minimum) >= 0;
}

/**
 * Minimal non-secret environment for probing `<droid> --version`.
 * Mirrors `actionCheckoutSha`'s env hygiene so tokens, Actions runtime vars,
 * and preload hooks never leak into the version probe subprocess.
 */
export function cleanCliProbeEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {
    FACTORY_DROID_AUTO_UPDATE_ENABLED: "false",
  };
  for (const key of PROBE_ENV_ALLOWLIST) {
    const value = env[key];
    if (value !== undefined) {
      clean[key] = value;
    }
  }
  return clean;
}

export function probeCliVersion(
  options: CliVersionProbeOptions = {},
): CliVersionProbeResult {
  const minVersion = options.minVersion ?? MIN_SINGLE_PASS_CLI_VERSION;
  const minimum = parseCliVersion(minVersion);
  if (!minimum) {
    return {
      supported: false,
      version: null,
      reason: `Invalid minimum CLI version: ${minVersion}`,
    };
  }

  const candidate =
    options.executable?.trim() ||
    (typeof Bun !== "undefined" ? Bun.which("droid") : null);
  if (!candidate) {
    return {
      supported: false,
      version: null,
      reason: "Droid executable not found",
    };
  }

  try {
    const result = spawnSync(candidate, ["--version"], {
      shell: false,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: options.timeoutMs ?? 5000,
      env: cleanCliProbeEnv(options.env),
    });

    if (result.error) {
      return {
        supported: false,
        version: null,
        reason: `Failed to run ${candidate} --version: ${result.error.message}`,
      };
    }

    if (result.signal) {
      return {
        supported: false,
        version: null,
        reason: `${candidate} --version terminated by signal ${result.signal}`,
      };
    }

    if (result.status !== 0) {
      return {
        supported: false,
        version: null,
        reason: `${candidate} --version exited with status ${result.status}`,
      };
    }

    const output = (result.stdout || "").trim() || (result.stderr || "").trim();
    const parsed = parseCliVersion(output);
    if (!parsed) {
      return {
        supported: false,
        version: null,
        reason: output
          ? `Unparseable Droid CLI version output: ${output.slice(0, 120)}`
          : "Empty Droid CLI version output",
      };
    }

    const supported = compareSemver(parsed, minimum) >= 0;
    return supported
      ? { supported: true, version: parsed.raw }
      : {
          supported: false,
          version: parsed.raw,
          reason: `Droid CLI ${parsed.raw} is below minimum ${minimum.raw} for single-pass review`,
        };
  } catch (error) {
    return {
      supported: false,
      version: null,
      reason: `Error probing Droid CLI version: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
