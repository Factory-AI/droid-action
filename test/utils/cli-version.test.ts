import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MIN_SINGLE_PASS_CLI_VERSION,
  cleanCliProbeEnv,
  compareSemver,
  isCliVersionAtLeast,
  parseCliVersion,
  probeCliVersion,
} from "../../src/utils/cli-version";

describe("cli-version semver helpers", () => {
  it("pins a valid placeholder minimum version", () => {
    expect(parseCliVersion(MIN_SINGLE_PASS_CLI_VERSION)).not.toBeNull();
    expect(MIN_SINGLE_PASS_CLI_VERSION).toBe("1.35.0");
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

  it("strips credentials and preload/proxy variables from the probe environment", () => {
    const clean = cleanCliProbeEnv({
      PATH: "/usr/bin:/bin",
      HOME: "/tmp/home",
      GITHUB_TOKEN: "ghs_secret",
      FACTORY_API_KEY: "fk-secret",
      NODE_OPTIONS: "--require /evil.js",
      BUN_OPTIONS: "--preload /evil.js",
      LD_PRELOAD: "/evil.so",
      HTTPS_PROXY: "http://proxy.invalid",
    });

    expect(clean).toEqual({
      FACTORY_DROID_AUTO_UPDATE_ENABLED: "false",
      PATH: "/usr/bin:/bin",
      HOME: "/tmp/home",
    });
  });
});

describe("probeCliVersion", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "cli-version-probe-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function writeFakeCli(name: string, body: string): Promise<string> {
    const scriptPath = join(dir, name);
    await writeFile(scriptPath, `#!/bin/sh\n${body}\n`);
    await chmod(scriptPath, 0o755);
    return scriptPath;
  }

  it("reports supported when the CLI meets or exceeds the minimum version", async () => {
    const cli = await writeFakeCli("droid-ok", 'echo "1.35.0"');
    const result = probeCliVersion({ executable: cli, minVersion: "1.35.0" });
    expect(result).toEqual({ supported: true, version: "1.35.0" });
  });

  it("falls back when the CLI is below the minimum version", async () => {
    const cli = await writeFakeCli("droid-old", 'echo "1.34.0"');
    const result = probeCliVersion({ executable: cli, minVersion: "1.35.0" });
    expect(result.supported).toBe(false);
    expect(result.version).toBe("1.34.0");
    expect(result.reason).toContain("below minimum 1.35.0");
  });

  it("falls back on prerelease of the minimum version", async () => {
    const cli = await writeFakeCli("droid-rc", 'echo "1.35.0-rc.1"');
    const result = probeCliVersion({ executable: cli, minVersion: "1.35.0" });
    expect(result.supported).toBe(false);
    expect(result.version).toBe("1.35.0-rc.1");
  });

  it("falls back on unparseable or empty version output", async () => {
    const garbage = await writeFakeCli("droid-garbage", 'echo "hello world"');
    const garbageRes = probeCliVersion({ executable: garbage });
    expect(garbageRes.supported).toBe(false);
    expect(garbageRes.version).toBeNull();
    expect(garbageRes.reason).toContain("Unparseable");

    const empty = await writeFakeCli("droid-empty", "exit 0");
    const emptyRes = probeCliVersion({ executable: empty });
    expect(emptyRes.supported).toBe(false);
    expect(emptyRes.version).toBeNull();
    expect(emptyRes.reason).toContain("Empty");
  });

  it("falls back when the probe exits non-zero, fails to spawn, or times out", async () => {
    const failCli = await writeFakeCli("droid-fail", "exit 2");
    const failRes = probeCliVersion({ executable: failCli });
    expect(failRes.supported).toBe(false);
    expect(failRes.reason).toContain("exited with status 2");

    const missingRes = probeCliVersion({
      executable: join(dir, "does-not-exist"),
    });
    expect(missingRes.supported).toBe(false);
    expect(missingRes.reason).toContain("Failed to run");

    const slowCli = await writeFakeCli("droid-slow", "sleep 2\necho 1.35.0");
    const slowRes = probeCliVersion({ executable: slowCli, timeoutMs: 100 });
    expect(slowRes.supported).toBe(false);
    expect(slowRes.version).toBeNull();
  });

  it("runs --version with a clean env free of credentials and preload hooks", async () => {
    const envDump = join(dir, "env.txt");
    const cli = await writeFakeCli(
      "droid-env",
      `env > ${JSON.stringify(envDump)}\necho "1.35.0"`,
    );
    const result = probeCliVersion({
      executable: cli,
      env: {
        PATH: "/usr/bin:/bin",
        GITHUB_TOKEN: "ghs_leak_check",
        FACTORY_API_KEY: "fk_leak_check",
        NODE_OPTIONS: "--require /evil.js",
      },
    });
    expect(result.supported).toBe(true);
    const dumped = await readFile(envDump, "utf8");
    expect(dumped).not.toContain("ghs_leak_check");
    expect(dumped).not.toContain("fk_leak_check");
    expect(dumped).not.toContain("NODE_OPTIONS");
    expect(dumped).toContain("FACTORY_DROID_AUTO_UPDATE_ENABLED=false");
  });
});
