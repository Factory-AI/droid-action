/**
 * Pure SemVer parsing and single-pass code review minimum CLI version gate.
 *
 * Subprocess execution lives in `src/utils/droid-cli.ts` (`readDroidCliVersion`)
 * so every entrypoint shares one canonical `droid --version` probe.
 *
 * Prerelease precedence follows SemVer 2.0.0 section 11:
 * - Build metadata (`+...`) is ignored.
 * - A prerelease has lower precedence than the normal release with the same
 *   major.minor.patch (e.g. `1.36.0-rc.1 < 1.36.0`), so prereleases of the
 *   minimum version fail the gate unless `minVersion` itself names a
 *   prerelease.
 * - Prereleases of a newer release satisfy the minimum (e.g.
 *   `1.36.1-rc.1 > 1.36.0`).
 */

export const MIN_SINGLE_PASS_CLI_VERSION = "1.36.0";

export const OUTDATED_GITLAB_TEMPLATE_ERROR =
  "Outdated GitLab CI template: standard code review requires the single-pass " +
  "GitLab CI template (DROID_SINGLE_PASS_TEMPLATE=true). Update your " +
  ".gitlab-ci.yml to the latest Factory Droid review template/component.";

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
 * the minimum version required for single-pass code review. Fails closed on
 * missing, unparseable, older, or prerelease-of-minimum versions.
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

/**
 * Formats an actionable fail-fast error message naming the detected CLI
 * version (or why detection failed), the minimum required version, and how to
 * remediate.
 */
export function formatUnsupportedCliVersionError(
  evaluation: SinglePassCliVersionResult,
  options: { platform?: "github" | "gitlab"; minVersion?: string } = {},
): string {
  const minVersion = options.minVersion ?? MIN_SINGLE_PASS_CLI_VERSION;
  const fix =
    options.platform === "gitlab"
      ? `Upgrade Droid CLI to >= ${minVersion}, or update or remove any pinned or cached Droid CLI binary.`
      : `Upgrade Droid CLI to >= ${minVersion}, or update or remove your \`path_to_droid_executable\` pin or cached Droid CLI binary.`;

  if (evaluation.version) {
    return `Unsupported Droid CLI version ${evaluation.version}: code review requires Droid CLI >= ${minVersion}. ${fix}`;
  }
  const detail = evaluation.reason?.trim() || "version detection failed";
  return `Could not verify Droid CLI version (${detail}): code review requires Droid CLI >= ${minVersion}. ${fix}`;
}
