import { describe, expect, it } from "bun:test";
import {
  MIN_SINGLE_PASS_CLI_VERSION,
  OUTDATED_GITLAB_TEMPLATE_ERROR,
  compareSemver,
  evaluateSinglePassCliVersion,
  formatUnsupportedCliVersionError,
  isCliVersionAtLeast,
  parseCliVersion,
} from "../../src/utils/cli-version";

describe("cli-version semver helpers", () => {
  it("pins a valid placeholder minimum version above 1.35.0", () => {
    expect(parseCliVersion(MIN_SINGLE_PASS_CLI_VERSION)).not.toBeNull();
    expect(MIN_SINGLE_PASS_CLI_VERSION).toBe("1.36.0");
  });

  it("parses standard, prefixed, prerelease, and build-metadata version strings", () => {
    expect(parseCliVersion("1.35.0")).toEqual({
      major: 1,
      minor: 35,
      patch: 0,
      prerelease: null,
      raw: "1.35.0",
    });
    expect(parseCliVersion("v1.35.2\n")).toMatchObject({
      major: 1,
      minor: 35,
      patch: 2,
      prerelease: null,
      raw: "1.35.2",
    });
    expect(parseCliVersion("droid 1.35.0 (commit abc1234)")).toMatchObject({
      major: 1,
      minor: 35,
      patch: 0,
      raw: "1.35.0",
    });
    expect(parseCliVersion("droid-cli v2.0.0-rc.1+build.7")).toEqual({
      major: 2,
      minor: 0,
      patch: 0,
      prerelease: ["rc", "1"],
      raw: "2.0.0-rc.1+build.7",
    });
    expect(
      parseCliVersion("\n\n  droid cli 1.40.3  \nextra line"),
    ).toMatchObject({
      major: 1,
      minor: 40,
      patch: 3,
      raw: "1.40.3",
    });
  });

  it("rejects empty, partial, malformed, or leading-zero versions", () => {
    for (const invalid of [
      "",
      "   \n",
      "dev",
      "1.35",
      "01.35.0",
      "1.035.0",
      "droid version unknown",
      "foo 1.35.0",
    ]) {
      expect(parseCliVersion(invalid)).toBeNull();
    }
  });

  it("compares SemVer 2.0.0 versions including multi-digit and prerelease rules", () => {
    expect(isCliVersionAtLeast("1.35.0", "1.35.0")).toBe(true);
    expect(isCliVersionAtLeast("1.35.1", "1.35.0")).toBe(true);
    expect(isCliVersionAtLeast("1.100.0", "1.35.0")).toBe(true);
    expect(isCliVersionAtLeast("2.0.0", "1.35.0")).toBe(true);
    expect(isCliVersionAtLeast("1.35.0+abc", "1.35.0")).toBe(true);
    expect(isCliVersionAtLeast("1.35.1-rc.1", "1.35.0")).toBe(true);

    expect(isCliVersionAtLeast("1.34.99", "1.35.0")).toBe(false);
    expect(isCliVersionAtLeast("1.9.0", "1.35.0")).toBe(false);
    expect(isCliVersionAtLeast("0.99.0", "1.35.0")).toBe(false);
    // Prerelease of the minimum version has lower precedence than the release.
    expect(isCliVersionAtLeast("1.35.0-rc.1", "1.35.0")).toBe(false);
    expect(isCliVersionAtLeast("1.35.0-rc.10", "1.35.0-rc.2")).toBe(true);
    expect(isCliVersionAtLeast("1.35.0-rc.2", "1.35.0-rc.10")).toBe(false);
    expect(isCliVersionAtLeast("not-a-version", "1.35.0")).toBe(false);
    expect(isCliVersionAtLeast("1.35.0", "bad")).toBe(false);

    const a = parseCliVersion("1.35.0-1")!;
    const b = parseCliVersion("1.35.0-alpha")!;
    expect(compareSemver(a, b)).toBe(-1);
  });
});

describe("evaluateSinglePassCliVersion", () => {
  it("keeps CLI 1.35.0 on two-pass under the default minimum version", () => {
    const res135 = evaluateSinglePassCliVersion("1.35.0");
    expect(res135.supported).toBe(false);
    expect(res135.version).toBe("1.35.0");
    expect(res135.reason).toContain("below minimum 1.36.0");

    expect(evaluateSinglePassCliVersion("1.35.9")).toMatchObject({
      supported: false,
      version: "1.35.9",
    });
    expect(evaluateSinglePassCliVersion("1.36.0-rc.1")).toMatchObject({
      supported: false,
      version: "1.36.0-rc.1",
    });
    expect(evaluateSinglePassCliVersion("1.36.0")).toEqual({
      supported: true,
      version: "1.36.0",
    });
  });

  it("reports supported when the version meets or exceeds the minimum", () => {
    expect(evaluateSinglePassCliVersion("1.36.0", "1.36.0")).toEqual({
      supported: true,
      version: "1.36.0",
    });
    expect(evaluateSinglePassCliVersion("droid v1.37.0", "1.36.0")).toEqual({
      supported: true,
      version: "1.37.0",
    });
    expect(evaluateSinglePassCliVersion("1.36.1-rc.1", "1.36.0")).toEqual({
      supported: true,
      version: "1.36.1-rc.1",
    });
  });

  it("falls back when the version is below minimum or a prerelease of minimum", () => {
    const older = evaluateSinglePassCliVersion("1.35.0", "1.36.0");
    expect(older.supported).toBe(false);
    expect(older.version).toBe("1.35.0");
    expect(older.reason).toContain("below minimum 1.36.0");

    const rc = evaluateSinglePassCliVersion("1.36.0-rc.1", "1.36.0");
    expect(rc.supported).toBe(false);
    expect(rc.version).toBe("1.36.0-rc.1");
  });

  it("falls back on undefined, blank, unparseable output, or invalid minimum", () => {
    const missing = evaluateSinglePassCliVersion(undefined);
    expect(missing.supported).toBe(false);
    expect(missing.version).toBeNull();
    expect(missing.reason).toContain("could not be determined");

    const blank = evaluateSinglePassCliVersion("   ");
    expect(blank.supported).toBe(false);
    expect(blank.version).toBeNull();

    const garbage = evaluateSinglePassCliVersion("hello world");
    expect(garbage.supported).toBe(false);
    expect(garbage.version).toBeNull();
    expect(garbage.reason).toContain("Unparseable");

    const badMin = evaluateSinglePassCliVersion("1.35.0", "not-semver");
    expect(badMin.supported).toBe(false);
    expect(badMin.version).toBeNull();
    expect(badMin.reason).toContain("Invalid minimum CLI version");
  });
});

describe("formatUnsupportedCliVersionError", () => {
  it("names the detected version, minimum version, and GitHub remediation", () => {
    const msg = formatUnsupportedCliVersionError(
      evaluateSinglePassCliVersion("1.35.0"),
      { platform: "github" },
    );
    expect(msg).toContain("Unsupported Droid CLI version 1.35.0");
    expect(msg).toContain(">= 1.36.0");
    expect(msg).toContain("path_to_droid_executable");
    expect(msg).toContain("cached Droid CLI binary");
  });

  it("names the detection failure reason when CLI version could not be read", () => {
    const msg = formatUnsupportedCliVersionError(
      evaluateSinglePassCliVersion(undefined),
      { platform: "github" },
    );
    expect(msg).toContain("Could not verify Droid CLI version");
    expect(msg).toContain("could not be determined");
    expect(msg).toContain(">= 1.36.0");
    expect(msg).toContain("path_to_droid_executable");
  });

  it("uses GitLab remediation wording when platform is gitlab", () => {
    const msg = formatUnsupportedCliVersionError(
      evaluateSinglePassCliVersion("0.251.0"),
      { platform: "gitlab" },
    );
    expect(msg).toContain("Unsupported Droid CLI version 0.251.0");
    expect(msg).toContain(">= 1.36.0");
    expect(msg).toContain("pinned or cached Droid CLI binary");
    expect(msg).not.toContain("path_to_droid_executable");
  });

  it("exports an actionable outdated GitLab template message", () => {
    expect(OUTDATED_GITLAB_TEMPLATE_ERROR).toContain(
      "DROID_SINGLE_PASS_TEMPLATE=true",
    );
    expect(OUTDATED_GITLAB_TEMPLATE_ERROR).toContain(".gitlab-ci.yml");
  });
});
