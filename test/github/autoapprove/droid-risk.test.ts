import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertDroidInstalled,
  droidRiskCall,
  runDroidRiskStep,
  trustedDroidBinary,
} from "../../../src/github/autoapprove/droid-risk";

let dir = "";

/** A stand-in for the Droid CLI that records how it was run and answers `answer`. */
async function fakeDroid(answer: string, exit = 0): Promise<string> {
  const path = join(dir, "droid");
  await writeFile(
    path,
    `#!/bin/sh
printf '%s\\n' "$@" > "${dir}/argv"
env > "${dir}/env"
pwd > "${dir}/cwd"
cat > "${dir}/stdin"
printf '%s\\n' '${answer}'
exit ${exit}
`,
  );
  await chmod(path, 0o755);
  return path;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "droid-risk-test-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("droidRiskCall", () => {
  it("runs `droid risk <step>` with the request on stdin and returns its answer", async () => {
    const droidBinary = await fakeDroid(
      '{"status":200,"body":{"action":"skip"}}',
    );
    const call = droidRiskCall({
      droidBinary,
      apiKey: "factory-key",
      env: {
        HOME: "/home/runner",
        GITHUB_TOKEN: "workflow-token",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-request",
        FACTORY_API_BASE_URL: "https://dev.api.factory.ai",
      },
    });

    const answer = await call("begin", {
      request: { repo: "acme/app" },
      oidcToken: "oidc-jwt",
    });

    expect(answer).toEqual({ status: 200, body: { action: "skip" } });
    expect((await readFile(join(dir, "argv"), "utf8")).split("\n")).toEqual([
      "risk",
      "begin",
      "",
    ]);
    expect(JSON.parse(await readFile(join(dir, "stdin"), "utf8"))).toEqual({
      request: { repo: "acme/app" },
      oidcToken: "oidc-jwt",
    });
    const env = await readFile(join(dir, "env"), "utf8");
    expect(env).toContain("FACTORY_API_KEY=factory-key");
    expect(env).toContain("HOME=/home/runner");
    expect(env).toContain("FACTORY_API_BASE_URL=https://dev.api.factory.ai");
    expect(env).not.toContain("workflow-token");
    expect(env).not.toContain("oidc-request");
    expect((await readFile(join(dir, "cwd"), "utf8")).trim()).not.toBe(
      process.cwd(),
    );
  });

  it("returns the CLI's error answer", async () => {
    const droidBinary = await fakeDroid(
      '{"error":"untrusted_api_url","message":"Refusing"}',
      1,
    );

    await expect(
      droidRiskCall({ droidBinary, apiKey: "k" })("settle", { request: {} }),
    ).resolves.toEqual({ error: "untrusted_api_url", message: "Refusing" });
  });

  it("names a CLI that does not know the command", async () => {
    const droidBinary = await fakeDroid("error: unknown command 'risk'", 1);

    await expect(
      droidRiskCall({ droidBinary, apiKey: "k" })("begin", { request: {} }),
    ).rejects.toMatchObject({ reason: "droid_risk_unavailable" });
  });

  it("names a CLI that is not there", async () => {
    await expect(
      droidRiskCall({ droidBinary: join(dir, "missing"), apiKey: "k" })(
        "begin",
        { request: {} },
      ),
    ).rejects.toMatchObject({ reason: "droid_unavailable" });
  });
  it("reads a CLI it stopped at the deadline as a request that got no answer, even when the CLI exits 143 itself", async () => {
    const path = join(dir, "droid");
    await writeFile(
      path,
      `#!/bin/sh
trap 'exit 143' TERM
cat > /dev/null
while :; do sleep 0.05; done
`,
    );
    await chmod(path, 0o755);

    await expect(
      runDroidRiskStep({
        droidBinary: path,
        env: {},
        step: "begin",
        input: { request: {} },
        timeoutMs: 200,
        killGraceMs: 5_000,
      }),
    ).resolves.toEqual({ error: "request_failed" });
  });

  it("kills a CLI that ignores the stop at the deadline, and reads it as a request that got no answer", async () => {
    const path = join(dir, "droid");
    await writeFile(
      path,
      `#!/bin/sh
trap '' TERM
cat > /dev/null
while :; do sleep 0.05; done
`,
    );
    await chmod(path, 0o755);
    const started = Date.now();

    await expect(
      runDroidRiskStep({
        droidBinary: path,
        env: {},
        step: "settle",
        input: { request: {} },
        timeoutMs: 200,
        killGraceMs: 200,
      }),
    ).resolves.toEqual({ error: "request_failed" });
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it("kills a CLI that ignores the stop past the output bound, and reports the bound", async () => {
    const path = join(dir, "droid");
    await writeFile(
      path,
      `#!/bin/sh
trap '' TERM
cat > /dev/null
head -c 17000000 /dev/zero
while :; do sleep 0.05; done
`,
    );
    await chmod(path, 0o755);

    await expect(
      runDroidRiskStep({
        droidBinary: path,
        env: {},
        step: "begin",
        input: { request: {} },
        timeoutMs: 30_000,
        killGraceMs: 200,
      }),
    ).rejects.toMatchObject({ reason: "droid_risk_output_too_large" });
  });

  it("reports the output bound, not a retryable timeout, when a CLI that ignores the stop passes it after the deadline", async () => {
    const path = join(dir, "droid");
    await writeFile(
      path,
      `#!/bin/sh
trap '' TERM
cat > /dev/null
sleep 0.3
head -c 17000000 /dev/zero
while :; do sleep 0.05; done
`,
    );
    await chmod(path, 0o755);

    await expect(
      runDroidRiskStep({
        droidBinary: path,
        env: {},
        step: "begin",
        input: { request: {} },
        timeoutMs: 100,
        killGraceMs: 1_500,
      }),
    ).rejects.toMatchObject({ reason: "droid_risk_output_too_large" });
  });

  it("returns a begin answer larger than 1 MiB whole", async () => {
    const instructions = "x".repeat(1536 * 1024);
    const answerPath = join(dir, "answer.json");
    await writeFile(
      answerPath,
      JSON.stringify({ status: 200, body: { action: "judge", instructions } }),
    );
    const path = join(dir, "droid");
    await writeFile(
      path,
      `#!/bin/sh
cat > /dev/null
cat "${answerPath}"
`,
    );
    await chmod(path, 0o755);

    const answer = await droidRiskCall({ droidBinary: path, apiKey: "k" })(
      "begin",
      { request: {} },
    );

    expect(answer).toEqual({
      status: 200,
      body: { action: "judge", instructions },
    });
  });

  it("reports an answer past the output bound instead of reading the CLI as outdated", async () => {
    const path = join(dir, "droid");
    await writeFile(
      path,
      `#!/bin/sh
cat > /dev/null
head -c 17000000 /dev/zero
`,
    );
    await chmod(path, 0o755);

    await expect(
      droidRiskCall({ droidBinary: path, apiKey: "k" })("begin", {
        request: {},
      }),
    ).rejects.toMatchObject({ reason: "droid_risk_output_too_large" });
  });
});

describe("assertDroidInstalled", () => {
  it.each(["failure", "skipped", "cancelled", ""])(
    "refuses to run droid risk when this run's install was %p",
    (outcome) => {
      expect(() =>
        assertDroidInstalled({ AUTOAPPROVE_DROID_INSTALL_OUTCOME: outcome }),
      ).toThrow(expect.objectContaining({ reason: "droid_cli_unavailable" }));
    },
  );

  it("lets droid risk run after a successful install, or where no install ran", () => {
    expect(() =>
      assertDroidInstalled({ AUTOAPPROVE_DROID_INSTALL_OUTCOME: "success" }),
    ).not.toThrow();
    expect(() => assertDroidInstalled({})).not.toThrow();
  });
});

describe("trustedDroidBinary", () => {
  async function installed() {
    const dir = await mkdtemp(join(tmpdir(), "droid-trust-"));
    const path = join(dir, "droid");
    await writeFile(path, "#!/bin/sh\necho 0.0.0\n");
    await chmod(path, 0o755);
    const sha = createHash("sha256")
      .update(await readFile(path))
      .digest("hex");
    return { dir, path, sha };
  }

  it("returns the path when the file still has the installed digest", async () => {
    const { dir, path, sha } = await installed();
    try {
      expect(
        await trustedDroidBinary({
          AUTOAPPROVE_DROID_BIN: path,
          AUTOAPPROVE_DROID_BIN_SHA256: sha,
          AUTOAPPROVE_DROID_INSTALL_OUTCOME: "success",
        }),
      ).toBe(path);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses a file replaced after the install hashed it", async () => {
    const { dir, path, sha } = await installed();
    try {
      await writeFile(path, "#!/bin/sh\necho replaced\n");
      await expect(
        trustedDroidBinary({
          AUTOAPPROVE_DROID_BIN: path,
          AUTOAPPROVE_DROID_BIN_SHA256: sha,
          AUTOAPPROVE_DROID_INSTALL_OUTCOME: "success",
        }),
      ).rejects.toMatchObject({ reason: "droid_cli_unavailable" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses a symlink, even to a file with the installed digest", async () => {
    const { dir, path, sha } = await installed();
    try {
      const link = join(dir, "link");
      await symlink(path, link);
      await expect(
        trustedDroidBinary({
          AUTOAPPROVE_DROID_BIN: link,
          AUTOAPPROVE_DROID_BIN_SHA256: sha,
          AUTOAPPROVE_DROID_INSTALL_OUTCOME: "success",
        }),
      ).rejects.toMatchObject({ reason: "droid_cli_unavailable" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses an install that left no digest, or a relative path", async () => {
    const { dir, path } = await installed();
    try {
      await expect(
        trustedDroidBinary({
          AUTOAPPROVE_DROID_BIN: path,
          AUTOAPPROVE_DROID_INSTALL_OUTCOME: "success",
        }),
      ).rejects.toMatchObject({ reason: "droid_cli_unavailable" });
      await expect(
        trustedDroidBinary({ AUTOAPPROVE_DROID_BIN: "droid" }),
      ).rejects.toMatchObject({ reason: "droid_cli_unavailable" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
