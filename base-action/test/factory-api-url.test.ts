import { afterEach, describe, expect, it } from "bun:test";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import {
  assertFactoryApiBaseUrl,
  assertFactoryApiHosts,
} from "../src/utils/factory-api-url";

const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(
    cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

describe("assertFactoryApiBaseUrl", () => {
  it.each([
    "https://factory.ai",
    "https://app.factory.ai",
    "https://api.factory.ai/",
    "https://test.api.eu.factory.ai",
  ])("accepts %s", (url) => {
    expect(assertFactoryApiBaseUrl(url, "FACTORY_API_BASE_URL")).toBe(url);
  });

  it.each([
    "https://evil.example",
    "https://factory.ai.evil.com",
    "https://evilfactory.ai",
    "https://app.factory.ai.",
    "https://app.factory.ai@evil.example",
    "http://app.factory.ai",
    "http://127.0.0.1:9",
    "not a url",
  ])("refuses %s", (url) => {
    expect(() => assertFactoryApiBaseUrl(url, "FACTORY_API_BASE_URL")).toThrow(
      "FACTORY_API_BASE_URL must be https on factory.ai or a subdomain of it",
    );
  });

  it("names the origin it refused, not the full value", () => {
    expect(() =>
      assertFactoryApiBaseUrl(
        "https://factory.ai.evil.com/path?k=secret",
        "FACTORY_API_BASE_URL",
      ),
    ).toThrow(
      /^Refusing to send the Factory API key to https:\/\/factory\.ai\.evil\.com: /,
    );
  });
});

describe("assertFactoryApiHosts", () => {
  it("allows unset and empty host variables", () => {
    expect(() => assertFactoryApiHosts({})).not.toThrow();
    expect(() =>
      assertFactoryApiHosts({
        FACTORY_API_BASE_URL: "",
        FACTORY_API_BASE_URL_EU: "",
      }),
    ).not.toThrow();
  });

  it("checks the EU host variable too", () => {
    expect(() =>
      assertFactoryApiHosts({
        FACTORY_API_BASE_URL: "https://app.factory.ai",
        FACTORY_API_BASE_URL_EU: "https://eu.factory.ai.evil.com",
      }),
    ).toThrow("FACTORY_API_BASE_URL_EU must be https on factory.ai");
  });
});

/**
 * Runs base-action the way the review step does (no command mode, so the
 * full job environment reaches `droid exec`) with a fake Droid that records
 * the host it was given.
 */
async function runReviewStep(hosts: Record<string, string>) {
  const dir = await mkdtemp(join(tmpdir(), "factory-api-host-"));
  cleanup.push(dir);
  const marker = join(dir, "droid-ran.txt");
  const fakeDroid = join(dir, "droid");
  const prompt = join(dir, "prompt.txt");
  await writeFile(
    fakeDroid,
    `#!/bin/sh
printf '%s' "\${FACTORY_API_BASE_URL-unset}" > ${JSON.stringify(marker)}
echo '{"type":"result","subtype":"success","is_error":false,"duration_ms":1}'
`,
  );
  await chmod(fakeDroid, 0o700);
  await writeFile(prompt, "Review this pull request.");
  const home = join(dir, "home");
  const child = Bun.spawn(
    [
      process.execPath,
      "run",
      "--config=/dev/null",
      "--env-file=/dev/null",
      join(import.meta.dir, "../src/index.ts"),
    ],
    {
      env: {
        PATH: process.env.PATH,
        HOME: home,
        USERPROFILE: home,
        TMPDIR: dir,
        RUNNER_TEMP: dir,
        FACTORY_API_KEY: "synthetic-factory-key",
        DROID_COMMAND_MODE: "",
        INPUT_PROMPT_FILE: prompt,
        INPUT_PATH_TO_DROID_EXECUTABLE: fakeDroid,
        INPUT_SHOW_FULL_OUTPUT: "false",
        ...hosts,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const ran = await stat(marker).then(
    () => true,
    () => false,
  );
  return {
    exit,
    output: stdout + stderr,
    droidHost: ran ? await readFile(marker, "utf8") : undefined,
  };
}

describe("review step Factory API host", () => {
  it("passes a Factory host through to Droid Exec", async () => {
    const run = await runReviewStep({
      FACTORY_API_BASE_URL: "https://test.api.factory.ai",
    });
    expect(run.exit).toBe(0);
    expect(run.droidHost).toBe("https://test.api.factory.ai");
  }, 20000);

  it("runs Droid Exec on its default host when the variable is unset", async () => {
    const run = await runReviewStep({});
    expect(run.exit).toBe(0);
    expect(run.droidHost).toBe("unset");
  }, 20000);

  it.each(["https://evil.example", "https://factory.ai.evil.com"])(
    "fails without starting Droid Exec when FACTORY_API_BASE_URL is %s",
    async (url) => {
      const run = await runReviewStep({ FACTORY_API_BASE_URL: url });
      expect(run.exit).toBe(1);
      expect(run.droidHost).toBeUndefined();
      expect(run.output).toContain(
        `Refusing to send the Factory API key to ${url}`,
      );
      expect(run.output).not.toContain("synthetic-factory-key");
    },
    20000,
  );
});
