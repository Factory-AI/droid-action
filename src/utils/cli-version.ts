/**
 * Pure SemVer parsing and single-pass code review version gate.
 *
 * Subprocess execution lives in `src/utils/droid-cli.ts` (`readDroidCliVersion`)
 * so every entrypoint shares one canonical `droid --version` probe. This module
 * keeps all single-pass version gating in one place so the two-pass fallback
 * can be removed cleanly once older Droid CLIs are no longer in use.
 *
 * Prerelease precedence follows SemVer 2.0.0 section 11:
 * - Build metadata (`+...`) is ignored.
 * - A prerelease has lower precedence than the normal release with the same
 *   major.minor.patch (e.g. `1.36.0-rc.1 < 1.36.0`), so prereleases of the
 *   minimum version fall back to two-pass unless `minVersion` itself names a
 *   prerelease.
 * - Prereleases of a newer release satisfy the minimum (e.g.
 *   `1.36.1-rc.1 > 1.36.0`).
 */

// TODO: Confirm against the exact Droid CLI release version that ships the
// single-pass `review` skill and `code-review` (`pass: "full"`) tag routing
// (1.35.0 does not support `pass: "full"` and must remain on two-pass).
export const MIN_SINGLE_PASS_CLI_VERSION = "1.36.0";

// A placeholder no released Droid CLI meets, so every review keeps the exec
// launcher. Set it to the first release whose SDK sessions behave as exec does.
export const MIN_SDK_LAUNCHER_CLI_VERSION = "9999.0.0";

export type ParsedSemver = {
  major: number;
  minor: number;
  patch: number;
  prerelease: readonly string[] | null;
  raw: string;
};

export type SinglePassCliVersionResult = {
  supported: boolean;
  version: string | null;
  reason?: string;
};

const SEMVER_PATTERN =
  /^(?:(?:droid(?:-cli|\s+cli)?)\s+)?v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\s|$)/i;

const NUMERIC_IDENT = /^\d+$/;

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
 * Evaluates a probed CLI version string (from `readDroidCliVersion`) against
 * the minimum version required for single-pass code review. Fails closed to
 * two-pass on missing, unparseable, older, or prerelease-of-minimum versions.
 */
export function evaluateSinglePassCliVersion(
  rawVersion: string | undefined,
  minVersion = MIN_SINGLE_PASS_CLI_VERSION,
): SinglePassCliVersionResult {
  const minimum = parseCliVersion(minVersion);
  if (!minimum) {
    return {
      supported: false,
      version: null,
      reason: `Invalid minimum CLI version: ${minVersion}`,
    };
  }

  const trimmed = rawVersion?.trim();
  if (!trimmed) {
    return {
      supported: false,
      version: null,
      reason: "Droid CLI version could not be determined",
    };
  }

  const parsed = parseCliVersion(trimmed);
  if (!parsed) {
    return {
      supported: false,
      version: null,
      reason: `Unparseable Droid CLI version output: ${trimmed.slice(0, 120)}`,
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
}
