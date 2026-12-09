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
const BUN_STUB = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "__DIR__/bun.args"
env > "__DIR__/bun.env"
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
  if (plan) fs.writeFileSync(path.join(runnerTemp, "pr-risk/plan.json"), "{}");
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
  GITHUB_REPOSITORY: "acme/widgets",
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

  it("judge leaves an empty repository that names the remote and holds no token", () => {
    const { run, runnerTemp } = setup();
    expect(run("prepare").status).toBe(0);
    expect(run("judge", JUDGE_ENV).status).toBe(0);
    const checkout = path.join(runnerTemp, "pr-risk-judge/checkout");
    const config = fs.readFileSync(path.join(checkout, ".git/config"), "utf8");
    expect(config).toContain("url = https://github.com/acme/widgets.git");
    expect(config).not.toContain("ghs_read_token");
    expect(config).not.toContain("extraheader");
  });

  it.each(["GITHUB_REPOSITORY", "GH_TOKEN", "FACTORY_API_KEY"])(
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
