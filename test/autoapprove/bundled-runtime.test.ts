import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
  access,
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";
import {
  canIsolate,
  validVerdict,
  commit,
  createOriginAndCheckout,
  execSummary,
  git as fixtureGit,
  judge,
  planFor,
} from "../core/autoapprove/fixtures";

type Step = {
  id?: string;
  name?: string;
  shell: string;
  run: string;
  env: Record<string, string>;
};
type Bindings = {
  TRUSTED_TAIL_PATH: string;
  TRUSTED_TAIL_SHA256: string;
  TRUSTED_RUNTIME_PATH: string;
  TRUSTED_RUNTIME_SHA256: string;
};

const root = join(import.meta.dir, "../..");
const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

// In the full action the autoapprove steps start after the review's model
// session has run with the pull request checked out. These run the steps' own
// shell scripts from action.yml against bundles frozen the way the prepare
// step freezes them, with a PATH that would betray any lookup through it.
describe("full action autoapprove steps before the judge", () => {
  let dir = "";
  let poisonedPath = "";
  let sentinel = "";
  let steps: Step[] = [];
  let frozen: Record<string, string | undefined> = {};
  const received: { path: string; body: string }[] = [];
  let server: ReturnType<typeof Bun.serve> | undefined;
  let answer: () => Response = () => new Response(null, { status: 204 });

  function step(id: string): Step {
    const found = steps.find((candidate) => candidate.id === id);
    if (!found) throw new Error(`action.yml has no step with id ${id}`);
    return found;
  }
  function stepNamed(name: string): Step {
    const found = steps.find((candidate) => candidate.name === name);
    if (!found) throw new Error(`action.yml has no step named ${name}`);
    return found;
  }
  const bindingsFor = (kind: string): Bindings => ({
    TRUSTED_TAIL_PATH: frozen[`review_${kind}_publisher_path`] ?? "",
    TRUSTED_TAIL_SHA256: frozen[`review_${kind}_publisher_sha256`] ?? "",
    TRUSTED_RUNTIME_PATH: frozen.review_runtime_path ?? "",
    TRUSTED_RUNTIME_SHA256: frozen.review_runtime_sha256 ?? "",
  });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "autoapprove-bundled-test-"));
    steps = parse(await readFile(join(root, "action.yml"), "utf8")).runs.steps;

    sentinel = join(dir, "untrusted-code-ran");
    poisonedPath = join(dir, "poisoned-bin");
    await mkdir(poisonedPath);
    for (const name of [
      "bun",
      "env",
      "sha256sum",
      "shasum",
      "tr",
      "printf",
      "curl",
      "sh",
      "mktemp",
      "id",
      "sudo",
      "apt-get",
      "git",
      "gh",
      "rg",
      "droid",
    ]) {
      const path = join(poisonedPath, name);
      await writeFile(
        path,
        `#!/bin/sh\necho ${name} > '${sentinel}'\nexit 98\n`,
      );
      await chmod(path, 0o700);
    }

    const helper = pathToFileURL(
      join(root, "src", "prepare", "review-runtime.ts"),
    ).href;
    const freeze = Bun.spawn(
      [
        process.execPath,
        "--config=/dev/null",
        "--env-file=/dev/null",
        "--eval",
        `const { freezeReviewRuntime, AUTOAPPROVE_RUNTIME_KINDS } = await import(${JSON.stringify(helper)}); console.log("__FROZEN__" + JSON.stringify(await freezeReviewRuntime(AUTOAPPROVE_RUNTIME_KINDS)));`,
      ],
      { cwd: dir, env: { PATH: "/usr/bin:/bin" }, stdout: "pipe" },
    );
    const frozenLine = (await new Response(freeze.stdout).text())
      .split("\n")
      .find((line) => line.startsWith("__FROZEN__"));
    if (!frozenLine)
      throw new Error("The autoapprove scripts could not be frozen");
    frozen = JSON.parse(frozenLine.slice("__FROZEN__".length));

    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        received.push({
          path: new URL(request.url).pathname,
          body: await request.text(),
        });
        return answer();
      },
    });
  });

  afterEach(async () => {
    received.length = 0;
    await rm(sentinel, { force: true });
  });

  afterAll(async () => {
    await server?.stop(true);
    const frozenDir = frozen.review_settle_publisher_path;
    for (const path of [dir, frozenDir ? dirname(frozenDir) : ""]) {
      if (path) await rm(path, { recursive: true, force: true });
    }
  });

  /** Runs one step's script the way the runner would, with only `env`. */
  async function runStep(target: Step, env: Record<string, string>) {
    const script = join(await mkdtemp(join(dir, "step-")), "step.sh");
    await writeFile(script, target.run);
    const cleared = Object.fromEntries(
      Object.entries(target.env).filter(([, value]) => value === ""),
    );
    const child = Bun.spawn([...target.shell.split(" ").slice(0, -1), script], {
      cwd: dir,
      env: { ...cleared, PATH: poisonedPath, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { stdout, stderr, exit };
  }

  async function beginEnv(bindings: Bindings) {
    const work = await mkdtemp(join(dir, "work-"));
    const outputPath = join(work, "output");
    await writeFile(outputPath, "");
    return {
      outputPath,
      planPath: join(work, "pr-risk", "plan.json"),
      env: {
        ...bindings,
        FACTORY_API_KEY: "factory-key",
        AUTOAPPROVE_API_BASE_URL: `http://127.0.0.1:${server?.port}`,
        AUTOAPPROVE_PR_NUMBER: "123",
        AUTOAPPROVE_REVIEW_OUTCOME: "failure",
        AUTOAPPROVE_DRY_RUN: "true",
        AUTOAPPROVE_MANUAL: "false",
        AUTOAPPROVE_REVIEW_BASE_SHA: "b".repeat(40),
        AUTOAPPROVE_REVIEW_HAS_RULES: "true",
        AUTOAPPROVE_PLAN_PATH: join(work, "pr-risk", "plan.json"),
        AUTOAPPROVE_RESULT_PATH: join(work, "pr-risk", "result.json"),
        RUNNER_TEMP: work,
        GITHUB_REPOSITORY: "acme/app",
        GITHUB_OUTPUT: outputPath,
        // Present in the job, and no business of the begin script.
        GITHUB_TOKEN: "workflow-token",
      },
    };
  }

  it("freezes a bundle for every script the autoapprove steps run", () => {
    for (const kind of [
      "autoapprove_begin",
      "autoapprove_token",
      "autoapprove_assess",
      "settle",
    ]) {
      expect(frozen[`review_${kind}_publisher_path`]).toMatch(/^\//);
      expect(frozen[`review_${kind}_publisher_sha256`]).toMatch(
        /^[a-f0-9]{64}$/,
      );
    }
  });

  it("asks Factory through the frozen bundle and runtime, looking nothing up on PATH", async () => {
    const { repo: _repo, pr: _pr, run: _run, ...assignment } = planFor();
    answer = () => Response.json({ action: "judge", ...assignment });
    const { env, outputPath, planPath } = await beginEnv(
      bindingsFor("autoapprove_begin"),
    );

    const result = await runStep(step("autoapprove_begin"), env);

    expect({ exit: result.exit, stderr: result.stderr }).toEqual({
      exit: 0,
      stderr: "",
    });
    expect(received).toHaveLength(1);
    expect(received[0]?.path).toBe("/api/internal/pr-risk/begin");
    expect(JSON.parse(received[0]?.body ?? "")).toMatchObject({
      repo: "acme/app",
      pr: 123,
      reviewOutcome: "failure",
      reviewConfig: { baseSha: "b".repeat(40), hasRules: true },
    });
    const output = await readFile(outputPath, "utf8");
    expect(output).toMatch(/^action<<(\S+)\njudge\n\1\n/);
    // The settle script was frozen before the review; a frozen copy of the
    // begin script has no source to freeze it from again.
    expect(output).not.toContain("review_settle_publisher_path");
    expect(await exists(planPath)).toBe(true);
    expect(await exists(sentinel)).toBe(false);
  });

  for (const id of [
    "autoapprove_begin",
    "autoapprove_token",
    "autoapprove_assess",
  ]) {
    it(`refuses to run ${id} from a script that changed after it was frozen`, async () => {
      const changed = join(await mkdtemp(join(dir, "copy-")), "tail.mjs");
      await writeFile(
        changed,
        await readFile(bindingsFor(id).TRUSTED_TAIL_PATH),
      );
      await appendFile(changed, "\n// edited while the review ran\n");
      const { env } = await beginEnv({
        ...bindingsFor(id),
        TRUSTED_TAIL_PATH: changed,
      });

      const result = await runStep(step(id), {
        ...env,
        AUTOAPPROVE_DRY_RUN: "false",
      });

      expect(result.exit).toBe(1);
      expect(result.stdout).toContain("refusing to execute");
      expect(received).toEqual([]);
      expect(await exists(sentinel)).toBe(false);
    });

    it(`refuses to run ${id} when the prepare step froze nothing`, async () => {
      const { env } = await beginEnv({
        TRUSTED_TAIL_PATH: "",
        TRUSTED_TAIL_SHA256: "",
        TRUSTED_RUNTIME_PATH: "",
        TRUSTED_RUNTIME_SHA256: "",
      });

      const result = await runStep(step(id), {
        ...env,
        AUTOAPPROVE_DRY_RUN: "false",
      });

      expect(result.exit).toBe(1);
      expect(result.stdout).toContain("no mutable fallback will run");
      expect(received).toEqual([]);
      expect(await exists(sentinel)).toBe(false);
    });
  }

  it("gives a dry run without OIDC no token of the job's, running nothing", async () => {
    const work = await mkdtemp(join(dir, "work-"));
    const outputPath = join(work, "output");
    await writeFile(outputPath, "");

    const result = await runStep(step("autoapprove_token"), {
      AUTOAPPROVE_DRY_RUN: "True",
      GITHUB_OUTPUT: outputPath,
    });

    expect(result.exit).toBe(1);
    expect(await readFile(outputPath, "utf8")).toBe("");
    expect(await exists(sentinel)).toBe(false);
  });

  it("warns, and passes the step, when the frozen token script runs but mints nothing", async () => {
    const { env } = await beginEnv(bindingsFor("autoapprove_token"));

    const result = await runStep(step("autoapprove_token"), {
      ...env,
      AUTOAPPROVE_DRY_RUN: "false",
    });

    expect(result.exit).toBe(0);
    expect(result.stdout).toContain(
      "::warning title=Autoapprove: no read token::",
    );
    // The token script retries before it gives up.
  }, 60_000);

  it("assesses through the frozen bundle, and leaves a result even when there is no plan", async () => {
    const { env } = await beginEnv(bindingsFor("autoapprove_assess"));

    const result = await runStep(step("autoapprove_assess"), {
      ...env,
      GITHUB_WORKSPACE: dir,
      AUTOAPPROVE_DROID_INSTALL_OUTCOME: "success",
      DROID_BIN: "/bin/bash",
      DROID_BIN_SHA256: createHash("sha256")
        .update(await readFile("/bin/bash"))
        .digest("hex"),
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.invalid",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-request-token",
    });

    expect(result.exit).toBe(0);
    expect(
      JSON.parse(await readFile(env.AUTOAPPROVE_RESULT_PATH, "utf8")),
    ).toEqual({
      result: { status: "failed", reason: "plan_unreadable" },
    });
    expect(received).toEqual([]);
    expect(await exists(sentinel)).toBe(false);
  });

  it("does not pass job credentials or user configuration to the frozen assess process", async () => {
    const { env } = await beginEnv(bindingsFor("autoapprove_assess"));
    const probe = join(dir, "inspect-assess-env.mjs");
    const source = "console.log(JSON.stringify(Object.keys(process.env)))";
    await writeFile(probe, source);
    const result = await runStep(step("autoapprove_assess"), {
      ...env,
      TRUSTED_TAIL_PATH: probe,
      TRUSTED_TAIL_SHA256: createHash("sha256").update(source).digest("hex"),
      GH_TOKEN: "synthetic-read-token",
      JOB_SECRET: "job-secret",
      HOME: dir,
      XDG_CONFIG_HOME: dir,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-request-token",
      GITHUB_ENV: "job-env",
      GITHUB_PATH: "job-path",
    });
    expect(result.exit).toBe(0);
    const keys = JSON.parse(result.stdout);
    expect(keys).toContain("GH_TOKEN");
    expect(keys).toContain("FACTORY_API_KEY");
    for (const key of [
      "JOB_SECRET",
      "GITHUB_TOKEN",
      "HOME",
      "XDG_CONFIG_HOME",
      "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
      "GITHUB_ENV",
      "GITHUB_PATH",
    ]) {
      expect(keys).not.toContain(key);
    }
  });

  it("honors explicit manual false and defaults to manual on workflow dispatch", async () => {
    answer = () => Response.json({ action: "skip", reason: "draft" });
    const { env } = await beginEnv(bindingsFor("autoapprove_begin"));

    const explicit = await runStep(step("autoapprove_begin"), {
      ...env,
      AUTOAPPROVE_DRY_RUN: " true ",
      AUTOAPPROVE_MANUAL: "false",
      GITHUB_EVENT_NAME: "workflow_dispatch",
    });
    expect({ exit: explicit.exit, stderr: explicit.stderr }).toEqual({
      exit: 0,
      stderr: "",
    });
    expect(JSON.parse(received[0]?.body ?? "")).toMatchObject({
      manual: false,
      run: { dryRun: true },
    });

    received.length = 0;
    const dispatchDefault = await runStep(step("autoapprove_begin"), {
      ...env,
      AUTOAPPROVE_DRY_RUN: "true",
      AUTOAPPROVE_MANUAL: "",
      GITHUB_EVENT_NAME: "workflow_dispatch",
    });
    expect({
      exit: dispatchDefault.exit,
      stderr: dispatchDefault.stderr,
    }).toEqual({
      exit: 0,
      stderr: "",
    });
    expect(JSON.parse(received[0]?.body ?? "")).toMatchObject({
      manual: true,
    });
  });

  it("installs Droid CLI into an isolated temp directory without touching poisoned PATH or exposing OIDC credentials, and verifies it in assess", async () => {
    const work = await mkdtemp(join(dir, "install-work-"));
    const outputPath = join(work, "github-output");
    const githubEnvPath = join(work, "github-env");
    const githubPathFile = join(work, "github-path");
    const bashEnvTrap = join(work, "bash-env-trap.sh");
    const installerEnvPath = join(work, "installer-env.txt");
    const versionEnvPath = join(work, "version-env.txt");
    await writeFile(outputPath, "");
    await writeFile(githubEnvPath, "");
    await writeFile(githubPathFile, "");
    await writeFile(bashEnvTrap, `echo bash_env > '${sentinel}'\n`);

    const fakeInstaller = [
      "#!/bin/sh",
      "set -eu",
      `/usr/bin/env > '${installerEnvPath}'`,
      'mkdir -p "$HOME/.local/bin"',
      `cat > "$HOME/.local/bin/droid" <<'DROID'`,
      "#!/bin/sh",
      `/usr/bin/env > '${versionEnvPath}'`,
      'echo "9.9.9"',
      "DROID",
      'chmod 700 "$HOME/.local/bin/droid"',
    ].join("\n");
    answer = () => new Response(fakeInstaller, { status: 200 });

    const installTemplate = step("autoapprove_droid");
    const localInstallStep: Step = {
      ...installTemplate,
      run: installTemplate.run.replace(
        "https://app.factory.ai/cli",
        `http://127.0.0.1:${server?.port}/cli`,
      ),
    };
    const installResult = await runStep(localInstallStep, {
      RUNNER_TEMP: work,
      GITHUB_OUTPUT: outputPath,
      GITHUB_ENV: githubEnvPath,
      GITHUB_PATH: githubPathFile,
      GITHUB_TOKEN: "workflow-secret-token",
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.invalid/token",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-bearer-secret",
      ACTIONS_RUNTIME_TOKEN: "runtime-secret",
      BASH_ENV: bashEnvTrap,
      ENV: bashEnvTrap,
    });

    expect({ exit: installResult.exit, stderr: installResult.stderr }).toEqual({
      exit: 0,
      stderr: "",
    });
    expect(await exists(sentinel)).toBe(false);
    expect(await readFile(githubPathFile, "utf8")).toBe("");
    expect(await readFile(githubEnvPath, "utf8")).toBe("");

    for (const capturedPath of [installerEnvPath, versionEnvPath]) {
      const captured = await readFile(capturedPath, "utf8");
      expect(captured).toContain("PATH=/usr/sbin:/usr/bin:/sbin:/bin");
      expect(captured).toContain(`HOME=${work}/autoapprove-droid-`);
      for (const secret of [
        "ACTIONS_ID_TOKEN_REQUEST_URL",
        "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
        "ACTIONS_RUNTIME_TOKEN",
        "GITHUB_ENV",
        "GITHUB_PATH",
        "GITHUB_TOKEN",
        "oidc-bearer-secret",
        "runtime-secret",
        "workflow-secret-token",
      ]) {
        expect(captured).not.toContain(secret);
      }
    }

    const outputs = Object.fromEntries(
      (await readFile(outputPath, "utf8"))
        .trim()
        .split("\n")
        .map((line) => {
          const idx = line.indexOf("=");
          return [line.slice(0, idx), line.slice(idx + 1)];
        }),
    );
    expect(outputs.droid_path).toBeDefined();
    expect(isAbsolute(outputs.droid_path!)).toBe(true);
    expect(outputs.droid_path!.startsWith(`${work}/autoapprove-droid-`)).toBe(
      true,
    );
    expect((await stat(outputs.droid_path!)).isFile()).toBe(true);
    const actualSha = createHash("sha256")
      .update(await readFile(outputs.droid_path!))
      .digest("hex");
    expect(outputs.droid_sha256).toBe(actualSha);

    // Assess refuses to execute tampered, symlinked, relative, missing, or
    // undigested DROID_BIN, and reports droid_cli_unavailable nonfatally so
    // settlement receives a structured failure instead of runner_died.
    const { env: assessBaseEnv, planPath } = await beginEnv(
      bindingsFor("autoapprove_assess"),
    );
    const resultPath = assessBaseEnv.AUTOAPPROVE_RESULT_PATH!;
    await mkdir(dirname(planPath), { recursive: true });
    await writeFile(planPath, JSON.stringify(planFor()));

    const linkPath = join(work, "droid-link");
    await symlink(outputs.droid_path!, linkPath);
    const tamperedPath = join(work, "droid-tampered");
    await writeFile(tamperedPath, await readFile(outputs.droid_path!));
    await appendFile(tamperedPath, `\necho tampered > '${sentinel}'\n`);
    await chmod(tamperedPath, 0o700);

    for (const bad of [
      { DROID_BIN: tamperedPath, DROID_BIN_SHA256: actualSha },
      { DROID_BIN: linkPath, DROID_BIN_SHA256: actualSha },
      { DROID_BIN: join(work, "missing-droid"), DROID_BIN_SHA256: actualSha },
      { DROID_BIN: "droid", DROID_BIN_SHA256: actualSha },
      { DROID_BIN: outputs.droid_path!, DROID_BIN_SHA256: "" },
    ]) {
      await rm(resultPath, { force: true });
      const refused = await runStep(step("autoapprove_assess"), {
        ...assessBaseEnv,
        GITHUB_WORKSPACE: dir,
        AUTOAPPROVE_DROID_INSTALL_OUTCOME: "success",
        ...bad,
      });
      expect(refused.exit).toBe(0);
      expect(refused.stdout).toContain("::warning::Assess:");
      expect(refused.stdout).toContain("refusing to execute");
      expect(JSON.parse(await readFile(resultPath, "utf8"))).toEqual({
        result: { status: "failed", reason: "droid_cli_unavailable" },
      });
      expect(await exists(sentinel)).toBe(false);
    }

    // Tampered frozen assessment scripts still fail fatally.
    const fatalRefused = await runStep(step("autoapprove_assess"), {
      ...assessBaseEnv,
      TRUSTED_TAIL_SHA256: "0".repeat(64),
      GITHUB_WORKSPACE: dir,
      AUTOAPPROVE_DROID_INSTALL_OUTCOME: "success",
      DROID_BIN: outputs.droid_path!,
      DROID_BIN_SHA256: actualSha,
    });
    expect(fatalRefused.exit).toBe(1);
    expect(fatalRefused.stdout).toContain("refusing to execute");
    expect(await exists(sentinel)).toBe(false);
  });

  async function createPullRequest(work: string) {
    const repoDir = join(work, "repo");
    await mkdir(repoDir, { recursive: true });
    const checkoutDir = await createOriginAndCheckout(repoDir);
    await writeFile(join(checkoutDir, "app.ts"), "export const v = 1;\n");
    const baseSha = await commit(checkoutDir, "base");
    await writeFile(join(checkoutDir, "app.ts"), "export const v = 2;\n");
    const headSha = await commit(checkoutDir, "head");
    await fixtureGit(
      checkoutDir,
      "push",
      "-q",
      "origin",
      `${baseSha}:refs/heads/dev`,
      `${headSha}:refs/pull/123/head`,
    );
    await mkdir(join(work, "acme"));
    await symlink(join(repoDir, "origin.git"), join(work, "acme", "app.git"));
    return { baseSha, headSha, checkoutDir };
  }

  it.skipIf(!canIsolate)(
    "passes a direct risk level from the frozen judge step to settle without a boolean or scores",
    async () => {
      const { env } = await beginEnv(bindingsFor("autoapprove_begin"));
      const { baseSha, headSha, checkoutDir } = await createPullRequest(
        env.RUNNER_TEMP,
      );
      const assignment = planFor({
        baseSha,
        headSha,
        judge: { ...judge, verdictField: "omitted", scores: {} },
      });
      answer = () => Response.json({ action: "judge", ...assignment });
      expect((await runStep(step("autoapprove_begin"), env)).exit).toBe(0);

      const verdict = {
        level: "high",
        brief: "- Changes behavior.",
        details: "Review needed.",
      };
      const droid = join(env.RUNNER_TEMP, "fake-droid");
      const source = `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 9.9.9; exit 0; fi\nprintf '%s' '${execSummary({ ...verdict, verdict: true })}'\n`;
      await writeFile(droid, source, { mode: 0o700 });
      answer = () =>
        Response.json({
          title: "Example",
          additions: 1,
          deletions: 1,
          changed_files: 1,
          head: { sha: headSha, repo: { id: 1 } },
          base: { sha: baseSha, repo: { id: 1 } },
        });
      const assessed = await runStep(step("autoapprove_assess"), {
        ...env,
        GITHUB_API_URL: `http://127.0.0.1:${server?.port}`,
        GITHUB_SERVER_URL: pathToFileURL(env.RUNNER_TEMP).href,
        ...bindingsFor("autoapprove_assess"),
        GITHUB_WORKSPACE: checkoutDir,
        GH_TOKEN: "synthetic-read-token",
        DROID_BIN: droid,
        DROID_BIN_SHA256: createHash("sha256").update(source).digest("hex"),
        AUTOAPPROVE_DROID_INSTALL_OUTCOME: "success",
      });
      expect(assessed.exit).toBe(0);

      answer = () =>
        Response.json({ status: "published", outcome: "doNotApprove" });
      const settled = await runStep(step("autoapprove_settle"), {
        ...env,
        ...bindingsFor("settle"),
      });
      expect(settled.exit).toBe(0);
      expect(received.map(({ path }) => path)).toEqual([
        "/api/internal/pr-risk/begin",
        "/repos/acme/app/pulls/123",
        "/api/internal/pr-risk/settle",
      ]);
      const { result } = JSON.parse(received[2]!.body);
      expect(result.status).toBe("judged");
      expect(result.verdict).toStrictEqual(verdict);
    },
  );

  describe.skipIf(!canIsolate)("isolated environment", () => {
    it.each([
      ["", "UNSET"],
      ["https://judge.example", "https://judge.example"],
    ])(
      "isolates judge PATH and API host with autoapprove host %p",
      async (host, expected) => {
        const { env, planPath } = await beginEnv(
          bindingsFor("autoapprove_assess"),
        );
        const work = dirname(dirname(planPath));
        const { baseSha, headSha, checkoutDir } = await createPullRequest(work);

        const fakeDroid = join(work, "fake-droid");
        const fakeDroidSource = [
          "#!/bin/sh",
          'if [ "${1:-}" = "--version" ]; then echo "9.9.9"; exit 0; fi',
          'case " $* " in *" exec "*) ;; *) exit 2 ;; esac',
          'test "$PATH" = "/tmp/tools:/usr/sbin:/usr/bin:/sbin:/bin:/usr/local/bin" || exit 3',
          `test "\${FACTORY_API_BASE_URL-UNSET}" = '${expected}' || exit 4`,
          `printf '%s' '${execSummary(validVerdict)}'`,
        ].join("\n");
        await writeFile(fakeDroid, fakeDroidSource);
        await chmod(fakeDroid, 0o700);
        await mkdir(dirname(planPath), { recursive: true });
        await writeFile(
          planPath,
          JSON.stringify(planFor({ baseSha, headSha })),
        );
        answer = () =>
          Response.json({
            title: "Example",
            additions: 1,
            deletions: 1,
            changed_files: 1,
            head: { sha: headSha, repo: { id: 1 } },
            base: { sha: baseSha, repo: { id: 1 } },
          });

        const result = await runStep(step("autoapprove_assess"), {
          ...env,
          GITHUB_API_URL: `http://127.0.0.1:${server?.port}`,
          GITHUB_WORKSPACE: checkoutDir,
          GITHUB_SERVER_URL: pathToFileURL(work).href,
          GH_TOKEN: "synthetic-read-token",
          AUTOAPPROVE_JUDGE_API_BASE_URL: host,
          FACTORY_API_BASE_URL: "https://evil.invalid",
          DROID_BIN: fakeDroid,
          DROID_BIN_SHA256: createHash("sha256")
            .update(fakeDroidSource)
            .digest("hex"),
          AUTOAPPROVE_DROID_INSTALL_OUTCOME: "success",
        });

        expect(result.exit).toBe(0);
        expect(received[0]?.path).toBe("/repos/acme/app/pulls/123");
        expect(await exists(sentinel)).toBe(false);
        expect(
          JSON.parse(await readFile(env.AUTOAPPROVE_RESULT_PATH, "utf8"))
            .result,
        ).toMatchObject({ status: "judged", verdict: validVerdict });
      },
    );
  });
  it("runs Install judge tools without touching poisoned PATH binaries or keeping OIDC credentials", async () => {
    const work = await mkdtemp(join(dir, "tools-work-"));
    const bashEnvTrap = join(work, "bash-env-trap.sh");
    await writeFile(bashEnvTrap, `echo bash_env > '${sentinel}'\n`);

    const result = await runStep(stepNamed("Install judge tools"), {
      RUNNER_OS: "NonLinux",
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.invalid/token",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-bearer-secret",
      ACTIONS_RUNTIME_TOKEN: "runtime-secret",
      BASH_ENV: bashEnvTrap,
      ENV: bashEnvTrap,
    });

    expect({ exit: result.exit, stderr: result.stderr }).toEqual({
      exit: 0,
      stderr: "",
    });
    expect(await exists(sentinel)).toBe(false);
  });
});
