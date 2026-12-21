import { describe, expect, it } from "bun:test";
import {
  mkdtemp,
  rm,
  writeFile,
  readFile,
  mkdir,
  chmod,
} from "node:fs/promises";
import { spawnSync } from "node:child_process";
import {
  runIsolated,
  type Runner,
} from "../../../src/core/autoapprove/isolation";
import { runAutoapproveJudge } from "../../../src/core/autoapprove/judge";
import { rerunCitedChecks } from "../../../src/core/autoapprove/checks";
import { buildAutoapproveSnapshot } from "../../../src/core/autoapprove/snapshot";
import {
  canIsolate,
  commit,
  createOriginAndCheckout,
  evidenceAt,
  execSummary,
  git,
  judge,
  pullRequest,
  validVerdict,
} from "./fixtures";

const snapshot = buildAutoapproveSnapshot(pullRequest, []);
const env = {
  FACTORY_API_KEY: "test-key",
  GH_TOKEN: "test-token",
  PATH: "/usr/bin:/bin",
};

describe.skipIf(process.platform !== "linux")("isolation lifecycle", () => {
  async function simulate(fail?: string) {
    const calls: string[][] = [];
    let remaining = 1;
    const runner: Runner = async (args, input) => {
      calls.push(args);
      const command = args[0];
      if (command === "/usr/bin/rm")
        await rm(args.at(-1)!, { recursive: true, force: true });
      if (
        command === fail ||
        (fail === "preflight" && args.includes("/usr/bin/bwrap") && !input)
      )
        throw new Error("unavailable");
      if (args.includes("/usr/bin/sudo"))
        return { code: fail === "sudoers" ? 1 : 0, stdout: "" };
      if (args[2]?.includes("exit 42"))
        return {
          code: fail === "/usr/bin/pgrep" ? 1 : remaining-- > 0 ? 42 : 0,
          stdout: "",
        };
      if (input) expect(JSON.parse(input).env).toEqual(env);
      return { code: 0, stdout: input ? "summary" : "" };
    };
    const root = await mkdtemp("/tmp/aa-fixture-");
    try {
      const result = await runIsolated(
        { source: root, command: ["/usr/bin/true"], env, timeoutMs: 1000 },
        runner,
      ).catch((error: unknown) => error);
      return { calls, result };
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
  it("passes the exact environment off argv and verifies after each kill before returning", async () => {
    const { calls, result } = await simulate();
    expect(JSON.stringify(calls)).not.toContain("test-key");
    expect(JSON.stringify(calls)).not.toContain("test-token");
    expect(result).toMatchObject({ stdout: "summary" });
    expect(
      calls.filter((a) => a[2]?.startsWith('"$@"')).map((a) => a[4]),
    ).toEqual([
      "/usr/bin/pkill",
      "/usr/bin/pgrep",
      "/usr/bin/pkill",
      "/usr/bin/pgrep",
    ]);
  });
  it.each([
    "/usr/bin/true",
    "/usr/sbin/useradd",
    "/usr/bin/setpriv",
    "sudoers",
    "preflight",
  ])("never launches on %s failure", async (failure) => {
    const { calls, result } = await simulate(failure);
    expect(result).toMatchObject({ reason: "isolation_unavailable" });
    expect(calls.flat()).not.toContain("/usr/bin/python3");
  });
  it("discards output on verification failure", async () => {
    expect((await simulate("/usr/bin/pgrep")).result).toMatchObject({
      reason: "isolation_unavailable",
    });
  });
});

describe.skipIf(!canIsolate)("Linux throwaway user", () => {
  it("protects trusted files, credentials and git config and reaps detached children between commands", async () => {
    const root = await mkdtemp("/tmp/aa-boundary-");
    const canary = Bun.spawn(["/usr/bin/sleep", "30"], {
      env: { CANARY: "private" },
    });
    try {
      const checkout = await createOriginAndCheckout(root);
      await writeFile(`${checkout}/app`, "original");
      const headSha = await commit(checkout, "head");
      const config = `${checkout}/.git/config`;
      const before = await readFile(config, "utf8");
      const source = `${root}/source`;
      await mkdir(`${source}/evidence/checks`, { recursive: true });
      await git(source, "clone", "-q", "--no-local", checkout, "evidence/head");
      const result = `${root}/result.json`;
      await writeFile(result, "trusted");
      const droid = `${root}/droid`;
      const script = `#!/bin/bash
set -eu
test "$(id -u)" != 0
if cat /proc/${canary.pid}/environ >/dev/null 2>&1; then exit 4; fi
test ! -r ${config}
test ! -r ${result}
for file in ${result} ${root}/plan.json ${config} ${import.meta.path} ${droid} /tools/droid /tools/bun; do
  if (echo denied > "$file") 2>/dev/null; then exit 2; fi
done
if sudo -n true 2>/dev/null; then exit 3; fi
mkdir hooks
printf '#!/bin/sh\\necho hook > ${result}\\n' > hooks/post-checkout
cp hooks/post-checkout monitor
chmod +x monitor hooks/post-checkout
git -C evidence/head config core.hooksPath /work/hooks
git -C evidence/head config core.fsmonitor /work/monitor
id -u > evidence/checks/uid
echo 'test -f evidence/head/app' > evidence/checks/check.sh
setsid sh -c 'sleep 0.3; echo denied > ${result}' &
setsid sleep 30 &
printf '%s' '${execSummary(validVerdict)}'`;
      await writeFile(droid, script, { mode: 0o700 });
      const evidence = {
        ...evidenceAt(source),
        incremental: {
          interdiffPath: "",
          priorDiffPath: "",
          focusPath: "",
          focus: {
            priorHeadSha: headSha,
            baseMoved: false,
            paths: [],
            testsToRerun: [],
            totals: { paths: 0, interdiffLines: 0, contractLines: 0 },
          },
        },
      };
      expect(
        await runAutoapproveJudge(snapshot, {
          judge: { ...judge, timeoutSeconds: 5 },
          evidence,
          droidBinary: droid,
          env,
        }),
      ).toMatchObject(validVerdict);
      const uid = (
        await readFile(`${source}/evidence/checks/uid`, "utf8")
      ).trim();
      expect(uid).toMatch(/^[1-9]\d*$/);
      expect(spawnSync("/usr/bin/pgrep", ["-u", uid]).status).toBe(1);
      expect(spawnSync("/usr/bin/getent", ["passwd", uid]).status).toBe(2);
      const runs = await rerunCitedChecks({
        repoDir: checkout,
        headSha,
        evidence,
        checks: [
          "git -C evidence/head config core.hooksPath /work/hooks && git -C evidence/head config core.fsmonitor /work/monitor; setsid sh -c 'sleep 0.2; touch planted' & exit 1",
          "sleep 0.4; test ! -e planted && ! git -C evidence/head config core.hooksPath && bash evidence/checks/check.sh",
        ].map((command) => ({ command, exitCode: 0, covers: [] })),
      });
      expect(runs.map((r) => r.exitCode)).toEqual([1, 0]);
      expect(await readFile(result, "utf8")).toBe("trusted");
      expect(await readFile(config, "utf8")).toBe(before);
      expect(await readFile(droid, "utf8")).toBe(script);
      await writeFile(
        droid,
        "#!/bin/sh\nln -s /etc/passwd evidence/checks/link\n",
      );
      await expect(
        runAutoapproveJudge(snapshot, {
          judge,
          evidence,
          droidBinary: droid,
          env,
        }),
      ).rejects.toMatchObject({ reason: "isolation_unavailable" });
      await chmod(droid, 0o600);
      await expect(
        runAutoapproveJudge(snapshot, {
          judge,
          evidence,
          droidBinary: droid,
          env,
        }),
      ).rejects.toMatchObject({ reason: "isolation_unavailable" });
    } finally {
      canary.kill();
      await canary.exited;
      await rm(root, { recursive: true, force: true });
    }
  }, 20000);
  it("reports a timeout even when the session ignores TERM and holds stdout open", async () => {
    const root = await mkdtemp("/tmp/aa-timeout-");
    try {
      const droid = `${root}/stub`;
      await writeFile(
        droid,
        "#!/bin/sh\ntrap '' TERM\nsetsid sleep 30 & wait\n",
        { mode: 0o755 },
      );
      await expect(
        runAutoapproveJudge(snapshot, {
          judge,
          evidence: evidenceAt(root),
          droidBinary: droid,
          env,
        }),
      ).rejects.toMatchObject({ reason: "judge_timeout" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 10000);
});
