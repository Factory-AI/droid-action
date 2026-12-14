import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const SCRIPT = path.resolve(import.meta.dir, "../../github/run-autoapprove.sh");
const DEPRECATED_SCRIPT = path.resolve(
  import.meta.dir,
  "../../github/run-risk.sh",
);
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
`;

function setup(plan = true) {
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "run-autoapprove-")),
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
  const run = (
    part: string,
    env: Record<string, string> = {},
    script = SCRIPT,
  ) =>
    spawnSync("bash", [script, part], {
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

describe("github/run-autoapprove.sh", () => {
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

  it("judge runs autoapprove-assess.ts with only the variables it names", () => {
    const { run, read, runnerTemp } = setup();
    expect(run("prepare").status).toBe(0);
    const result = run("judge", {
      ...JUDGE_ENV,
      AUTOAPPROVE_JUDGE_API_BASE_URL: "https://dev.example",
      GITHUB_TOKEN: "ghs_write_token",
      SOME_SECRET: "leak",
    });
    expect(result.status).toBe(0);
    expect(read("bun.args").trim().split("\n").at(-1)).toMatch(
      /^--config=\/dev\/null --env-file=\/dev\/null run .*\/src\/entrypoints\/autoapprove-assess\.ts$/,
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
      AUTOAPPROVE_JUDGE_API_BASE_URL: "https://dev.example",
      GITHUB_WORKSPACE: path.join(judgeDir, "checkout"),
      AUTOAPPROVE_PLAN_PATH: path.join(runnerTemp, "pr-risk/plan.json"),
      AUTOAPPROVE_RESULT_PATH: path.join(judgeDir, "result.json"),
    });
  });

  it("judge also forwards deprecated RISK_JUDGE_API_BASE_URL", () => {
    const { run, read } = setup();
    expect(run("prepare").status).toBe(0);
    const result = run("judge", {
      ...JUDGE_ENV,
      RISK_JUDGE_API_BASE_URL: "https://legacy.example",
    });
    expect(result.status).toBe(0);
    expect(read("bun.env")).toContain(
      "RISK_JUDGE_API_BASE_URL=https://legacy.example",
    );
  });

  it("deprecated github/run-risk.sh warns on stderr and delegates to run-autoapprove.sh", () => {
    const { run, read } = setup();
    const prep = run("prepare", {}, DEPRECATED_SCRIPT);
    expect(prep.status).toBe(0);
    expect(prep.stderr).toContain(
      "github/run-risk.sh is deprecated; use github/run-autoapprove.sh",
    );
    const judged = run("judge", JUDGE_ENV, DEPRECATED_SCRIPT);
    expect(judged.status).toBe(0);
    expect(judged.stderr).toContain(
      "github/run-risk.sh is deprecated; use github/run-autoapprove.sh",
    );
    expect(read("bun.args").trim().split("\n").at(-1)).toContain(
      "autoapprove-assess.ts",
    );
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
    expect(commandLines).toContain("autoapprove-assess.ts");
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
