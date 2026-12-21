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
  isolate,
  runIsolated,
  type Runner,
  type Sandbox,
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
  // What the supervisor is asked to do for the account: check, run or kill.
  const asked = (args: string[]) =>
    args[0] === "/usr/bin/python3" ? args[6] : undefined;

  async function simulate(fail?: string) {
    const calls: string[][] = [];
    let taken = fail === "first id in use" ? 1 : fail === "ids in use" ? 99 : 0;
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
      if (asked(args) === "check")
        return {
          code: fail === "id check" ? 42 : taken-- > 0 ? 43 : 0,
          stdout: "",
        };
      if (asked(args) === "kill")
        return {
          code: fail === "process left" ? 42 : fail === "no answer" ? 1 : 0,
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
  it("passes the exact environment off argv and confirms nothing of the account runs before returning", async () => {
    const { calls, result } = await simulate();
    expect(JSON.stringify(calls)).not.toContain("test-key");
    expect(JSON.stringify(calls)).not.toContain("test-token");
    expect(result).toMatchObject({ stdout: "summary" });
    expect(calls.map(asked).filter(Boolean)).toEqual(["check", "run", "kill"]);
  });
  it("runs the session, and kills what it leaves, as the id it checked and created", async () => {
    const { calls, result } = await simulate("first id in use");
    expect(result).toMatchObject({ stdout: "summary" });
    expect(calls.map(asked).filter(Boolean)).toEqual([
      "check",
      "check",
      "run",
      "kill",
    ]);
    const [, id = "", ...later] = calls
      .filter(asked)
      .map((args) => args[5] ?? "");
    expect(id).toMatch(/^[2-5]\d{4}$/);
    expect(later).toEqual([id, id]);
    const useradd = calls.find((args) => args[0] === "/usr/sbin/useradd")!;
    expect(useradd[useradd.indexOf("-u") + 1]).toBe(id);
    const session = calls.find((args) => asked(args) === "run")!;
    expect(session).toContain(`--reuid=${id}`);
    expect(session).toContain(`--regid=${id}`);
  });
  it.each([
    "/usr/bin/true",
    "id check",
    "ids in use",
    "/usr/sbin/useradd",
    "/usr/bin/setpriv",
    "sudoers",
    "preflight",
  ])("never launches on %s failure", async (failure) => {
    const { calls, result } = await simulate(failure);
    expect(result).toMatchObject({ reason: "isolation_unavailable" });
    expect(calls.map(asked)).not.toContain("run");
  });
  it("takes sudo failing with any status as the account having no sudo", async () => {
    const { calls } = await simulate();
    const check = calls.find((args) => args.includes("/usr/bin/sudo"))!;
    const shell = check.slice(
      check.indexOf("/bin/sh"),
      check.indexOf("/usr/bin/sudo"),
    );
    const passes = (sudo: string) =>
      spawnSync(shell[0]!, [...shell.slice(1), "/bin/sh", "-c", sudo])
        .status === 0;
    // sudo exits 1 on a refusal; sudo-rs panics with 101.
    expect([passes("exit 1"), passes("exit 101")]).toEqual([true, true]);
    expect(passes("exit 0")).toBe(false);
  });
  it.each(["process left", "no answer"])(
    "discards output on %s from the last kill",
    async (failure) => {
      expect((await simulate(failure)).result).toMatchObject({
        reason: "isolation_unavailable",
      });
    },
  );
  describe("a session with files to hand back", () => {
    // Every privileged command succeeds, and no process is ever left.
    function recorded() {
      const order: string[] = [];
      const runner: Runner = async (args) => {
        if (args[0] === "/usr/bin/rm")
          await rm(args.at(-1)!, { recursive: true, force: true });
        if (args.at(-1) === "kill") order.push("no process left");
        if (args[0] === "/usr/bin/chown")
          order.push(args[2]!.startsWith("aa-") ? "given" : "taken back");
        if (args[0] === "/usr/sbin/userdel") order.push("account removed");
        return { code: 0, stdout: "" };
      };
      return { order, runner };
    }
    const takenBack = process.getuid?.() === 0 ? [] : ["taken back"];

    it("offers them only once the account has no process left", async () => {
      const { order, runner } = recorded();
      expect(
        await isolate<number>(
          {
            collect: async (_work, result) => {
              order.push(`collected ${result}`);
            },
          },
          async () => {
            order.push("session");
            return 7;
          },
          runner,
        ),
      ).toBe(7);
      expect(order).toEqual([
        "given",
        "session",
        "no process left",
        ...takenBack,
        "collected 7",
        "account removed",
      ]);
    });

    it("offers them without a result, then fails as the session did", async () => {
      const { order, runner } = recorded();
      const failure = new Error("session failed");
      expect(
        await isolate<number>(
          {
            collect: async (_work, result) => {
              order.push(`collected ${result}`);
            },
          },
          async () => {
            throw failure;
          },
          runner,
        ).catch((error: unknown) => error),
      ).toBe(failure);
      expect(order).toEqual([
        "given",
        "no process left",
        ...takenBack,
        "collected undefined",
        "account removed",
      ]);
    });

    it("mounts what it asks for after its own directory, outermost first, and opens the way in", async () => {
      const { runner } = recorded();
      const sandbox = await isolate<Sandbox>(
        {
          cwd: "/srv/checkout",
          mounts: [
            { own: "prompts", to: "/srv/temp/droid-prompts" },
            { from: "/data/checkout", to: "/srv/checkout" },
            { from: "/opt", to: "/opt", optional: true },
          ],
        },
        async (sandbox) => sandbox,
        runner,
      );
      const command = sandbox.command.join(" ");
      expect(command).toContain(
        `--bind ${sandbox.work} /work --ro-bind-try /opt /opt --ro-bind /data/checkout /srv/checkout --bind ${sandbox.work}/prompts /srv/temp/droid-prompts --chmod 0755 /etc --chmod 0755 /etc/ssl --chmod 0755 /tools --chmod 0755 /srv --chmod 0755 /srv/temp --remount-ro / --chdir /srv/checkout`,
      );
    });

    it.each(["/", "/tmp", "/usr", "/work/home", "/etc", "relative", "/a/../b"])(
      "never starts with a mount at %s",
      async (to) => {
        const { order, runner } = recorded();
        expect(
          await isolate(
            { mounts: [{ from: "/data", to }] },
            async () => {
              order.push("session");
            },
            runner,
          ).catch((error: unknown) => error),
        ).toMatchObject({ reason: "isolation_unavailable" });
        expect(order).toEqual([]);
      },
    );

    it("keeps the mode of /tmp when a mount is below it", async () => {
      const { runner } = recorded();
      const sandbox = await isolate<Sandbox>(
        { mounts: [{ from: "/data/checkout", to: "/tmp/job/checkout" }] },
        async (sandbox) => sandbox,
        runner,
      );
      const command = sandbox.command.join(" ");
      expect(command).toContain("--chmod 0755 /tmp/job ");
      expect(command).not.toContain("--chmod 0755 /tmp ");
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
