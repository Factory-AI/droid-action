import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const SCRIPT = path.resolve(import.meta.dir, "../../github/run-risk.sh");
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

// Stands in for bun: records the command line and the environment it got.
// An inline program (-e) runs in the real bun and is not recorded.
const BUN_STUB = `#!/usr/bin/env bash
case " $* " in *" -e "*) exec "${process.execPath}" "$@" ;; esac
printf '%s\\n' "$*" >> "__DIR__/bun.args"
env > "__DIR__/bun.env"
case "$*" in *"risk-session.ts prepare")
  [ -e "__DIR__/writes-nothing" ] && exit 0
  printf 'the prompt' > "$RISK_SESSION_DIR/session-prompt.txt"
  printf '{}' > "$RISK_SESSION_DIR/session-frame.json" ;;
esac
`;

function setup(plan = true) {
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "run-risk-")),
  );
  dirs.push(dir);
  const bin = path.join(dir, "bin");
  const runnerTemp = path.join(dir, "runner-temp");
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(runnerTemp, "pr-risk"), { recursive: true });
  if (plan)
    fs.writeFileSync(
      path.join(runnerTemp, "pr-risk/plan.json"),
      '{"repo":"acme/widgets"}',
    );
  fs.writeFileSync(path.join(bin, "bun"), BUN_STUB.replaceAll("__DIR__", dir), {
    mode: 0o755,
  });
  const run = (part: string, env: Record<string, string> = {}) =>
    spawnSync("bash", [SCRIPT, part], {
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: dir,
        RUNNER_TEMP: runnerTemp,
        ...env,
      },
    });
  const read = (name: string) => fs.readFileSync(path.join(dir, name), "utf8");
  return { dir, runnerTemp, run, read };
}

const JUDGE_ENV = {
  GH_TOKEN: "ghs_read_token",
  FACTORY_API_KEY: "fk-run",
};

describe("github/run-risk.sh", () => {
  it("prepare refuses to run without a plan", () => {
    const { run, dir } = setup(false);
    const result = run("prepare");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("No plan");
    expect(fs.existsSync(path.join(dir, "bun.args"))).toBe(false);
  });

  it("prepare installs dependencies and makes the judge's directory", () => {
    const { run, read, runnerTemp } = setup();
    const result = run("prepare");
    expect(result.status).toBe(0);
    expect(read("bun.args")).toBe("install --frozen-lockfile\n");
    const mode = fs.statSync(path.join(runnerTemp, "pr-risk-judge")).mode;
    expect(mode & 0o777).toBe(0o700);
  });

  it("judge runs risk-assess.ts with only the variables it names", () => {
    const { run, read, runnerTemp } = setup();
    expect(run("prepare").status).toBe(0);
    const result = run("judge", {
      ...JUDGE_ENV,
      RISK_JUDGE_API_BASE_URL: "https://dev.example",
      GITHUB_TOKEN: "ghs_write_token",
      SOME_SECRET: "leak",
    });
    expect(result.status).toBe(0);
    expect(read("bun.args").trim().split("\n").at(-1)).toMatch(
      /^--config=\/dev\/null --env-file=\/dev\/null run .*\/src\/entrypoints\/risk-assess\.ts$/,
    );
    const judgeDir = path.join(runnerTemp, "pr-risk-judge");
    const env = Object.fromEntries(
      read("bun.env")
        .trim()
        .split("\n")
        .map((line) => [
          line.slice(0, line.indexOf("=")),
          line.slice(line.indexOf("=") + 1),
        ]),
    );
    // What bash itself sets in any environment.
    for (const name of ["PWD", "SHLVL", "_", "OLDPWD"]) delete env[name];
    expect(env).toEqual({
      PATH: expect.any(String),
      HOME: expect.any(String),
      TMPDIR: judgeDir,
      GH_TOKEN: "ghs_read_token",
      FACTORY_API_KEY: "fk-run",
      RISK_JUDGE_API_BASE_URL: "https://dev.example",
      GITHUB_WORKSPACE: path.join(judgeDir, "checkout"),
      RISK_PLAN_PATH: path.join(runnerTemp, "pr-risk/plan.json"),
      RISK_RESULT_PATH: path.join(judgeDir, "result.json"),
    });
  });

  it("judge leaves an empty repository that names the plan's remote and holds no token", () => {
    const { run, runnerTemp } = setup();
    expect(run("prepare").status).toBe(0);
    // The plan decides, whatever repository the caller's environment names.
    const result = run("judge", {
      ...JUDGE_ENV,
      GITHUB_REPOSITORY: "fork/widgets",
    });
    expect(result.status).toBe(0);
    const checkout = path.join(runnerTemp, "pr-risk-judge/checkout");
    const config = fs.readFileSync(path.join(checkout, ".git/config"), "utf8");
    expect(config).toContain("url = https://github.com/acme/widgets.git");
    expect(config).not.toContain("fork/widgets");
    expect(config).not.toContain("ghs_read_token");
    expect(config).not.toContain("extraheader");
  });

  it("judge's repository is a partial clone whose later fetches use the GH_TOKEN of whoever runs git", () => {
    const { run, runnerTemp, dir } = setup();
    expect(run("prepare").status).toBe(0);
    expect(run("judge", JUDGE_ENV).status).toBe(0);
    const checkout = path.join(runnerTemp, "pr-risk-judge/checkout");
    const git = (args: string[], env: Record<string, string> = {}) =>
      spawnSync("git", ["-C", checkout, ...args], {
        encoding: "utf8",
        input: "protocol=https\nhost=github.com\n\n",
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_TERMINAL_PROMPT: "0",
          ...env,
        },
      });
    expect(git(["config", "remote.origin.promisor"]).stdout.trim()).toBe(
      "true",
    );
    expect(
      git(["config", "remote.origin.partialclonefilter"]).stdout.trim(),
    ).toBe("blob:none");
    expect(
      git(["credential", "fill"], { GH_TOKEN: "ghs_judge_token" }).stdout,
    ).toContain("username=x-access-token\npassword=ghs_judge_token\n");
    // Without the token git is given nothing, and fails rather than fetch.
    const without = git(["credential", "fill"]);
    expect(without.status).not.toBe(0);
    expect(without.stdout).not.toContain("password=");
  });

  it("judge puts no credential on a command line", () => {
    const { run, read, dir } = setup();
    // Records every env(1) the script starts, then runs it.
    fs.writeFileSync(
      path.join(dir, "bin/env"),
      `#!/bin/bash\nprintf '%s\\n' "$*" >> "${dir}/env.args"\nexec /usr/bin/env "$@"\n`,
      { mode: 0o755 },
    );
    expect(run("prepare").status).toBe(0);
    expect(run("judge", JUDGE_ENV).status).toBe(0);
    const commandLines =
      read("bun.args") +
      (fs.existsSync(path.join(dir, "env.args")) ? read("env.args") : "");
    expect(commandLines).toContain("risk-assess.ts");
    expect(commandLines).not.toContain("ghs_read_token");
    expect(commandLines).not.toContain("fk-run");
  });

  it("judge sets up its own repository when the caller's git points elsewhere", () => {
    const { run, runnerTemp, dir } = setup();
    const other = path.join(dir, "other");
    spawnSync("git", ["init", "-q", other]);
    expect(run("prepare").status).toBe(0);
    const result = run("judge", {
      ...JUDGE_ENV,
      GIT_DIR: path.join(other, ".git"),
    });
    expect(result.status).toBe(0);
    expect(
      fs.readFileSync(path.join(other, ".git/config"), "utf8"),
    ).not.toContain("acme/widgets");
    expect(
      fs.readFileSync(
        path.join(runnerTemp, "pr-risk-judge/checkout/.git/config"),
        "utf8",
      ),
    ).toContain("url = https://github.com/acme/widgets.git");
  });

  it.each(['{"repo":"acme"}', '{"repo":"acme/widgets --upload-pack=x"}', "{}"])(
    "judge starts nothing for a plan that names no repository: %s",
    (plan) => {
      const { run, read, runnerTemp } = setup();
      fs.writeFileSync(path.join(runnerTemp, "pr-risk/plan.json"), plan);
      expect(run("prepare").status).toBe(0);
      const result = run("judge", JUDGE_ENV);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("names no repository");
      expect(read("bun.args")).toBe("install --frozen-lockfile\n");
    },
  );

  it.each(["GH_TOKEN", "FACTORY_API_KEY"])(
    "judge starts nothing without %s",
    (name) => {
      const { run, read } = setup();
      expect(run("prepare").status).toBe(0);
      const result = run("judge", { ...JUDGE_ENV, [name]: "" });
      expect(result.status).not.toBe(0);
      expect(read("bun.args")).toBe("install --frozen-lockfile\n");
    },
  );
});

describe("github/run-risk.sh for a session that judges", () => {
  const sessionEnv = (runnerTemp: string, dir: string) => ({
    GH_TOKEN: "ghs_read_token",
    SESSION_FACTORY_DIR: path.join(dir, "factory"),
    RISK_PROMPT_PATH: path.join(runnerTemp, "pr-risk/prompt.txt"),
    RISK_WORKSPACE: path.join(runnerTemp, "pr-risk-judge/checkout"),
    SOME_SECRET: "leak",
  });
  const envOf = (text: string) =>
    Object.fromEntries(
      text
        .trim()
        .split("\n")
        .map((line) => [
          line.slice(0, line.indexOf("=")),
          line.slice(line.indexOf("=") + 1),
        ]),
    );

  it("prepare builds the session's files in the judge's directory and keeps them beside the plan", () => {
    const { run, read, runnerTemp, dir } = setup();
    const result = run("prepare", sessionEnv(runnerTemp, dir));
    expect(result.status).toBe(0);
    expect(read("bun.args").trim().split("\n").at(-1)).toMatch(
      /^--config=\/dev\/null --env-file=\/dev\/null run .*\/src\/entrypoints\/risk-session\.ts prepare$/,
    );
    const judgeDir = path.join(runnerTemp, "pr-risk-judge");
    const env = envOf(read("bun.env"));
    for (const name of ["PWD", "SHLVL", "_", "OLDPWD"]) delete env[name];
    expect(env).toEqual({
      PATH: expect.any(String),
      HOME: expect.any(String),
      TMPDIR: judgeDir,
      GH_TOKEN: "ghs_read_token",
      SESSION_FACTORY_DIR: path.join(dir, "factory"),
      GITHUB_WORKSPACE: path.join(judgeDir, "checkout"),
      RISK_PLAN_PATH: path.join(runnerTemp, "pr-risk/plan.json"),
      RISK_RESULT_PATH: path.join(judgeDir, "result.json"),
      RISK_SESSION_DIR: judgeDir,
      RISK_VERDICT_PATH: path.join(judgeDir, "verdict.json"),
      RISK_FINISH_COMMAND: `RUNNER_TEMP=${runnerTemp} bash ${path.resolve(import.meta.dir, "../..")}/github/run-risk.sh finish`,
    });
    expect(
      fs.readFileSync(path.join(runnerTemp, "pr-risk/prompt.txt"), "utf8"),
    ).toBe("the prompt");
    expect(
      fs.readFileSync(
        path.join(runnerTemp, "pr-risk/session-frame.json"),
        "utf8",
      ),
    ).toBe("{}");
    expect(fs.readdirSync(judgeDir).sort()).toEqual(["checkout"]);
    const config = fs.readFileSync(
      path.join(judgeDir, "checkout/.git/config"),
      "utf8",
    );
    expect(config).toContain("url = https://github.com/acme/widgets.git");
    expect(config).not.toContain("ghs_read_token");
  });

  it("prepare puts the token on no command line", () => {
    const { run, read, runnerTemp, dir } = setup();
    for (const name of ["env", "bash"]) {
      fs.writeFileSync(
        path.join(dir, "bin", name),
        `#!/bin/bash\nprintf '%s\\n' "$*" >> "${dir}/commands.args"\nexec /usr/bin/${name} "$@"\n`,
        { mode: 0o755 },
      );
    }
    expect(run("prepare", sessionEnv(runnerTemp, dir)).status).toBe(0);
    const commandLines = read("bun.args") + read("commands.args");
    expect(commandLines).toContain("prepare-session");
    expect(commandLines).not.toContain("ghs_read_token");
  });

  it.each([
    ["RISK_PROMPT_PATH", "/tmp/elsewhere.txt"],
    ["RISK_WORKSPACE", "/tmp/elsewhere"],
    ["GH_TOKEN", ""],
    ["SESSION_FACTORY_DIR", ""],
  ])("prepare builds nothing for a session with %s=%s", (name, value) => {
    const { run, read, runnerTemp, dir } = setup();
    const result = run("prepare", {
      ...sessionEnv(runnerTemp, dir),
      [name]: value,
    });
    expect(result.status).not.toBe(0);
    expect(read("bun.args")).toBe("install --frozen-lockfile\n");
    expect(fs.existsSync(path.join(runnerTemp, "pr-risk/prompt.txt"))).toBe(
      false,
    );
  });

  it("prepare fails when the session's files were not built", () => {
    const { run, runnerTemp, dir } = setup();
    fs.writeFileSync(path.join(dir, "writes-nothing"), "");
    const result = run("prepare", sessionEnv(runnerTemp, dir));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Could not keep session-prompt.txt");
  });

  it("finish runs risk-session.ts with the run's paths and nothing else", () => {
    const { run, read, runnerTemp, dir } = setup();
    expect(run("prepare", sessionEnv(runnerTemp, dir)).status).toBe(0);
    const result = run("finish", { GH_TOKEN: "ghs_other", SOME_SECRET: "x" });
    expect(result.status).toBe(0);
    expect(read("bun.args").trim().split("\n").at(-1)).toMatch(
      /\/src\/entrypoints\/risk-session\.ts finish$/,
    );
    const judgeDir = path.join(runnerTemp, "pr-risk-judge");
    const env = envOf(read("bun.env"));
    for (const name of ["PWD", "SHLVL", "_", "OLDPWD"]) delete env[name];
    expect(env).toEqual({
      PATH: expect.any(String),
      HOME: expect.any(String),
      RISK_FRAME_PATH: path.join(runnerTemp, "pr-risk/session-frame.json"),
      RISK_VERDICT_PATH: path.join(judgeDir, "verdict.json"),
      RISK_ATTEMPTS_PATH: path.join(judgeDir, "attempts.json"),
      RISK_RESULT_PATH: path.join(judgeDir, "result.json"),
    });
  });
});
