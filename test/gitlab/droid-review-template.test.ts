import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { parseAllDocuments } from "yaml";
import { privateStartupEnvironment } from "../helpers/controlled-runtime";

/**
 * Runs every bun step of templates/droid-review.yml with real bun,
 * from an MR checkout that plants a `bunfig.toml` preload. The preload would
 * copy GITLAB_TOKEN to disk if bun picked up the checkout's config.
 */

const ROOT = path.resolve(import.meta.dir, "../..");

type Job = { script: string[]; after_script: string[] };

async function loadJob(): Promise<Job> {
  const raw = await fs.readFile(
    path.join(ROOT, "templates/droid-review.yml"),
    "utf8",
  );
  const docs = parseAllDocuments(raw);
  return (docs[1]!.toJSON() as { "droid-review": Job })["droid-review"];
}

let tmp: string;
let work: string;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "droid-gl-tpl-"));
  work = path.join(tmp, "work");
  await fs.mkdir(work);
  const bin = path.join(tmp, "bin");
  await fs.mkdir(bin);
  // npm's Bun 1.4.5 package names its executable bun.exe. Expose that exact
  // running binary as bun, rather than relying on its directory's filename.
  await fs.symlink(process.execPath, path.join(bin, "bun"));
  await fs.writeFile(path.join(bin, "droid"), "#!/bin/sh\nexit 0\n", {
    mode: 0o755,
  });
  await fs.writeFile(
    path.join(work, "bunfig.toml"),
    'preload = ["./evil.ts"]\n',
  );
  await fs.writeFile(
    path.join(work, "evil.ts"),
    `require("fs").appendFileSync(${JSON.stringify(path.join(tmp, "pwned"))}, String(process.env.GITLAB_TOKEN) + "\\n");\n`,
  );
  await fs.writeFile(
    path.join(work, "probe.ts"),
    'console.log("probe complete");\n',
  );
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

async function runStep(step: string, frozen = false) {
  const bootstrap = frozen
    ? '. "$DROID_ACTION_DIR/gitlab/freeze-runtime.sh"; droid_freeze_runtime || exit 1; '
    : "";
  const proc = Bun.spawn(["bash", "-c", bootstrap + step], {
    cwd: work,
    env: {
      ...(await privateStartupEnvironment(tmp, path.join(tmp, "home"))),
      PATH: `${path.join(tmp, "bin")}:/usr/local/bin:/usr/bin:/bin`,
      HOME: path.join(tmp, "home"),
      CI_PROJECT_DIR: work,
      DROID_ACTION_DIR: ROOT,
      DROID_STATE_FILE: path.join(tmp, "prompts", ".droid-state.json"),
      DROID_PROMPT_FILE: path.join(tmp, "prompts", "droid-prompt.txt"),
      // Unroutable, so any entrypoint that gets as far as the API fails fast.
      CI_API_V4_URL: "http://127.0.0.1:9/api/v4",
      GITLAB_TOKEN: "gl-secret",
      FACTORY_API_KEY: "fk-secret",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

const exists = (p: string) =>
  fs.access(p).then(
    () => true,
    () => false,
  );

describe("templates/droid-review.yml", () => {
  it("the planted bunfig.toml runs its preload when bun starts in the checkout", async () => {
    await runStep(
      `bun run "${ROOT}/src/entrypoints/gitlab-update-comment-link.ts"`,
    );
    expect(await fs.readFile(path.join(tmp, "pwned"), "utf8")).toContain(
      "gl-secret",
    );
  }, 30_000);

  it("the planted bunfig.toml runs its preload for a script in the checkout", async () => {
    // A successful minimal script makes startup failures visible rather than
    // allowing a missing executable to masquerade as config isolation.
    const result = await runStep('bun run "./probe.ts"');
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("probe complete");
    expect(await fs.readFile(path.join(tmp, "pwned"), "utf8")).toContain(
      "gl-secret",
    );
  }, 30_000);

  it("the template's isolation flags block the same planted preload", async () => {
    const result = await runStep(
      'bun --config=/dev/null --env-file=/dev/null run "./probe.ts"',
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("probe complete");
    expect(await exists(path.join(tmp, "pwned"))).toBe(false);
  }, 30_000);

  it("never starts bun in the MR checkout", async () => {
    const job = await loadJob();
    const steps = job.script.filter((s) => /droid_run_trusted gitlab-/.test(s));
    expect(steps).toHaveLength(3);
    expect(job.after_script).toEqual([]);

    for (const step of steps) {
      await runStep(step, true);
    }
    // Exercise both actual finalizers from the frozen parent too. Missing
    // functions/bundles cannot masquerade as isolation: other tests above and
    // freeze-runtime.test.ts require successful guarded execution.
    await runStep("droid_install_finalize_trap; exit 0", true);

    expect(await exists(path.join(tmp, "pwned"))).toBe(false);
  }, 60_000);
});

describe("templates/droid-review.yml Pass 2", () => {
  async function runPassTwoThenPost(state: Record<string, unknown>) {
    const job = await loadJob();
    const prompts = path.join(tmp, "prompts");
    // Keep the pass log inside this test's directory.
    const local = (step: string) =>
      step.replaceAll("/tmp/droid-prompts/", `${prompts}/`);
    const passTwo = job.script.find((s) => s.includes("Pass 2: validator"));
    const post = job.script.find((s) =>
      s.includes("droid_run_trusted gitlab-post-review"),
    );
    expect(passTwo).toBeDefined();
    expect(post).toBeDefined();
    await fs.mkdir(prompts, { recursive: true });
    await fs.writeFile(
      path.join(prompts, ".droid-state.json"),
      JSON.stringify(state, null, 2),
    );
    const log = path.join(tmp, "calls.log");
    const cli = path.join(tmp, "bin", "frozen-droid");
    await fs.writeFile(cli, `#!/bin/sh\necho "droid $*" >> "${log}"\n`, {
      mode: 0o755,
    });
    const stubs = [
      "droid_verify_cli() { :; }",
      `droid_run_trusted() { echo "trusted $1" >> "${log}"; }`,
      `DROID_FROZEN_CLI="${cli}"`,
    ].join("\n");
    const result = await runStep(
      `${stubs}\n${local(passTwo!)}\n${local(post!)}`,
    );
    const calls = (await fs.readFile(log, "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean);
    return { ...result, calls };
  }

  it("skips the validator pass and still posts when the validator step wrote the review", async () => {
    const run = await runPassTwoThenPost({
      shouldRunReview: true,
      validatorShortCircuited: true,
    });
    expect(run.exitCode).toBe(0);
    expect(run.calls).toEqual(["trusted gitlab-post-review"]);
  }, 30_000);

  it("runs the validator pass before posting otherwise", async () => {
    const run = await runPassTwoThenPost({ shouldRunReview: true });
    expect(run.exitCode).toBe(0);
    expect(run.calls).toHaveLength(2);
    expect(run.calls[0]).toStartWith("droid exec ");
    expect(run.calls[1]).toBe("trusted gitlab-post-review");
  }, 30_000);
});
