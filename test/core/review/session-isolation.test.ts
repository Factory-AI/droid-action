import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as core from "@actions/core";
import { spawnSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import {
  runDroid,
  SessionLaunchError,
} from "../../../base-action/src/run-droid";
import { launchIsolatedSession } from "../../../src/core/review/session-isolation";
import { canIsolate, commit, git } from "../autoapprove/fixtures";

const ENVIRONMENT = [
  "RUNNER_TEMP",
  "HOME",
  "GITHUB_ACTION_PATH",
  "INPUT_SINGLE_PASS_OUTPUT",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  "GITHUB_TOKEN",
] as const;

describe("isolated review session", () => {
  let root: string;
  let prompts: string;
  let workspace: string;
  let action: string;
  let home: string;
  let outputs: Record<string, string>;
  let setOutputSpy: ReturnType<typeof spyOn>;
  let exitSpy: ReturnType<typeof spyOn> | undefined;
  const saved = new Map<string, string | undefined>();
  const cwd = process.cwd();

  beforeEach(async () => {
    root = await mkdtemp("/tmp/session-isolation-");
    prompts = join(root, "temp", "droid-prompts");
    workspace = join(root, "workspace");
    action = join(root, "action");
    home = join(root, "home");
    for (const dir of [prompts, workspace, action, join(home, ".factory")])
      await mkdir(dir, { recursive: true });
    await writeFile(join(prompts, "droid-prompt.txt"), "review this");
    for (const name of ENVIRONMENT) saved.set(name, process.env[name]);
    process.env.RUNNER_TEMP = join(root, "temp");
    process.env.HOME = home;
    process.env.GITHUB_ACTION_PATH = action;
    delete process.env.INPUT_SINGLE_PASS_OUTPUT;
    delete process.env.GITHUB_TOKEN;
    process.chdir(workspace);
    outputs = {};
    setOutputSpy = spyOn(core, "setOutput").mockImplementation(
      (name: string, value: unknown) => {
        outputs[name] = String(value);
      },
    );
  });

  afterEach(async () => {
    setOutputSpy.mockRestore();
    exitSpy?.mockRestore();
    exitSpy = undefined;
    process.chdir(cwd);
    for (const [name, value] of saved)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    await rm(root, { recursive: true, force: true });
  });

  const session = () => ({
    executable: "/bin/sh",
    args: ["exec", "-f", join(prompts, "droid-prompt.txt")],
    env: { PATH: "/usr/bin:/bin" },
  });
  async function refusal(launch: Promise<number>) {
    const error = await launch.catch((error: unknown) => error);
    expect(error).toBeInstanceOf(SessionLaunchError);
    return (error as SessionLaunchError).message;
  }

  describe("refuses before anything starts", () => {
    let started: boolean;
    const start = async () => {
      started = true;
      return 0;
    };
    beforeEach(() => {
      started = false;
    });
    afterEach(() => {
      expect(started).toBe(false);
    });

    it("a prompt outside the directory the session shares with the job", async () => {
      const prompt = join(workspace, "prompt.txt");
      expect(
        await refusal(
          launchIsolatedSession(
            { ...session(), args: ["exec", "-f", prompt] },
            start,
          ),
        ),
      ).toContain(`${prompt} is outside ${prompts}`);
    });

    it("a review that would be written outside that directory", async () => {
      process.env.INPUT_SINGLE_PASS_OUTPUT = join(workspace, "review.json");
      expect(await refusal(launchIsolatedSession(session(), start))).toContain(
        "review_validated_path",
      );
    });

    it("a two-pass review, whose session would be given a GitHub token", async () => {
      const message = await refusal(
        launchIsolatedSession(
          {
            ...session(),
            env: { PATH: "/usr/bin:/bin", GITHUB_TOKEN: "ghs_review_token" },
          },
          start,
        ),
      );
      expect(message).toContain("must not be given a GitHub token");
      expect(message).toContain("Droid CLI 1.36.0 or newer");
      expect(message).not.toContain("ghs_review_token");
    });

    it("and reports that as the review's failure, without retrying", async () => {
      exitSpy = spyOn(process, "exit").mockImplementation(((code?: number) => {
        throw new Error(`process.exit(${code})`);
      }) as never);
      process.env.GITHUB_TOKEN = "ghs_review_token";
      const droid = join(root, "droid");
      await writeFile(droid, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

      await expect(
        runDroid(join(prompts, "droid-prompt.txt"), {
          pathToDroidExecutable: droid,
          showFullOutput: "false",
          launch: launchIsolatedSession,
        }),
      ).rejects.toThrow("process.exit(1)");

      expect(outputs.conclusion).toBe("failure");
      expect(outputs.error_message).toContain(
        "must not be given a GitHub token",
      );
      expect(outputs.error_message).not.toContain("ghs_review_token");
    });

    it("a Droid executable that is not installed", async () => {
      expect(
        await refusal(
          launchIsolatedSession(
            {
              ...session(),
              executable: "droid-not-installed",
              env: { PATH: "/nonexistent" },
            },
            start,
          ),
        ),
      ).toContain("droid-not-installed is not on PATH");
    });
  });

  describe.skipIf(!canIsolate)("as an account of its own", () => {
    beforeEach(() => {
      exitSpy = spyOn(process, "exit").mockImplementation(((code?: number) => {
        throw new Error(`process.exit(${code})`);
      }) as never);
    });

    async function fakeDroid(body: string) {
      const path = join(root, "droid");
      await writeFile(
        path,
        `#!/bin/bash
set -u
out="$RUNNER_TEMP/droid-prompts"
fail() { echo "{\\"type\\":\\"error\\",\\"source\\":\\"cli\\",\\"message\\":\\"$1\\"}"; exit 1; }
echo '{"type":"system","subtype":"init","session_id":"sess_isolated_1"}'
${body}
echo '{"type":"result","is_error":false,"result":"done","session_id":"sess_isolated_1"}'
`,
        { mode: 0o755 },
      );
      return path;
    }

    it("reads the checkout and the action, writes only its own files, and hands back the review", async () => {
      await writeFile(join(workspace, "app.txt"), "original");
      await git(workspace, "init", "-q");
      await commit(workspace, "head");
      // Anyone may write here, so only the mount keeps the session out.
      await mkdir(join(workspace, "open"));
      await chmod(join(workspace, "open"), 0o777);
      await writeFile(join(action, "server.ts"), "export {};\n");
      await writeFile(join(home, ".factory", "settings.json"), "{}");
      await mkdir(join(home, ".factory", "sessions"));
      await writeFile(join(home, ".factory", "sessions", "old.jsonl"), "{}");
      process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = "oidc-request-secret";
      const canary = Bun.spawn(["/usr/bin/sleep", "30"], {
        env: { ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-request-secret" },
      });
      try {
        const droid = await fakeDroid(`
[ "$(id -u)" != ${process.getuid?.()} ] || fail "runs as the job's user"
[ "$HOME" = /tmp/work/home ] || fail "home is $HOME"
[ -z "\${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-}" ] || fail "was given the token request"
if cat /proc/${canary.pid}/environ >/dev/null 2>&1; then fail "read a process of the job"; fi
if grep -aqs oidc-request-secret /proc/*/environ; then fail "found the token request"; fi
[ "$(cat app.txt)" = original ] || fail "cannot read the checkout"
if (echo planted > planted.txt) 2>/dev/null; then fail "wrote the checkout"; fi
if (echo planted > open/planted.txt) 2>/dev/null; then fail "wrote a directory open to all"; fi
if (echo planted > .git/hooks/post-checkout) 2>/dev/null; then fail "wrote a git hook"; fi
if (echo planted > /var/tmp/session-planted) 2>/dev/null; then fail "wrote a directory of the machine open to all"; fi
if (echo planted > /usr/local/bin/git) 2>/dev/null; then fail "wrote a directory of the job's PATH"; fi
[ -r "${action}/server.ts" ] || fail "cannot read the action"
if (echo planted >> "${action}/server.ts") 2>/dev/null; then fail "wrote the action"; fi
[ ! -e "${home}" ] || fail "sees the job's home"
[ -r "$HOME/.factory/settings.json" ] || fail "has no settings"
[ ! -e "$HOME/.factory/sessions" ] || fail "was given the job's sessions"
if sudo -n true 2>/dev/null; then fail "has sudo"; fi
[ "$(stat -c %a /tmp)" = 1777 ] || fail "cannot use /tmp"
git log -1 --format=%s > "$out/subject" 2>/dev/null || fail "git cannot read the checkout"
git status --porcelain > "$out/status" 2>&1 || fail "git status failed"
[ "$(cat "$out/droid-prompt.txt")" = "review this" ] || fail "cannot read the prompt"
id -u > "$out/uid"
echo '{"comments":[]}' > "$out/review_validated.json"
mkdir -p "$HOME/.factory/logs" && echo line > "$HOME/.factory/logs/droid-log-single.log"
setsid sleep 30 &
`);

        await runDroid(join(prompts, "droid-prompt.txt"), {
          pathToDroidExecutable: droid,
          showFullOutput: "false",
          singlePassOutput: join(prompts, "review_validated.json"),
          launch: launchIsolatedSession,
        });

        expect(outputs).toMatchObject({
          conclusion: "success",
          session_id: "sess_isolated_1",
        });
        const review = join(prompts, "review_validated.json");
        expect(await readFile(review, "utf8")).toBe('{"comments":[]}\n');
        expect((await stat(review)).uid).toBe(process.getuid?.() ?? -1);
        expect(await readFile(join(prompts, "subject"), "utf8")).toBe("head\n");
        expect(await readFile(join(prompts, "status"), "utf8")).toBe("");
        const uid = (await readFile(join(prompts, "uid"), "utf8")).trim();
        expect(uid).toMatch(/^[1-9]\d*$/);
        expect(spawnSync("/usr/bin/pgrep", ["-u", uid]).status).toBe(1);
        expect(spawnSync("/usr/bin/getent", ["passwd", uid]).status).toBe(2);
        expect((await readdir(workspace)).sort()).toEqual([
          ".git",
          "app.txt",
          "open",
        ]);
        expect(await readdir(join(workspace, "open"))).toEqual([]);
        expect(await readFile(join(action, "server.ts"), "utf8")).toBe(
          "export {};\n",
        );
        expect(
          await readFile(
            join(home, ".factory", "logs", "droid-log-single.log"),
            "utf8",
          ),
        ).toBe("line\n");
        expect(await readdir(join(root, "temp"))).toEqual(["droid-prompts"]);
      } finally {
        canary.kill();
        await canary.exited;
      }
    }, 30000);

    it("fails the session and keeps the job's files when it leaves anything but files", async () => {
      const droid = await fakeDroid(`
ln -s /etc/passwd "$out/link"
echo '{"comments":[]}' > "$out/review_validated.json"
`);

      await expect(
        runDroid(join(prompts, "droid-prompt.txt"), {
          pathToDroidExecutable: droid,
          showFullOutput: "false",
          launch: launchIsolatedSession,
        }),
      ).rejects.toThrow("process.exit(1)");

      expect(outputs.conclusion).toBe("failure");
      expect(outputs.error_message).toContain("must run isolated");
      expect(outputs.error_message).toContain("invalid review file");
      expect(await readdir(prompts)).toEqual(["droid-prompt.txt"]);
      expect(await readdir(join(root, "temp"))).toEqual(["droid-prompts"]);
    }, 30000);
  });
});
