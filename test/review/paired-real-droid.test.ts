import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDroid, type DroidOptions } from "../../base-action/src/run-droid";
import { privateStartupEnvironment } from "../helpers/controlled-runtime";
import { realDroid, startStandIn } from "../helpers/real-droid";

// The tools a single-pass review enables (src/tag/commands/review.ts).
const reviewTools =
  "Read,Grep,Glob,LS,Execute,Edit,Create,ApplyPatch,Task,FetchUrl,Skill".split(
    ",",
  );
const model = "openai-latest-balanced";
const reasoningEffort = "high";

describe.skipIf(!realDroid)("paired real-droid review", () => {
  const savedEnv = { ...process.env };
  const savedCwd = process.cwd();
  let standIn: ReturnType<typeof startStandIn>;
  let exitSpy: { mockRestore(): void };
  let dir: string;

  beforeAll(async () => {
    standIn = startStandIn();
    dir = await mkdtemp(join(tmpdir(), "paired-droid-"));
    await writeFile(join(dir, "prompt.txt"), "Reply REVIEW_COMPLETE.");
    process.chdir(dir);
    delete process.env.FACTORY_RUNTIME_SETTINGS_PATH;
    const home = await privateStartupEnvironment(dir);
    // The action writes its outputs here, whichever copy of @actions/core
    // base-action loads.
    const outputFile = { GITHUB_OUTPUT: join(dir, "outputs") };
    Object.assign(process.env, home, standIn.env, outputFile);
    exitSpy = spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
  });

  afterAll(async () => {
    exitSpy.mockRestore();
    standIn.server.stop(true);
    process.chdir(savedCwd);
    for (const key of Object.keys(process.env))
      if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    await rm(dir, { recursive: true, force: true });
  });

  /** One single-pass review per launcher, from the same choices. */
  async function reviews(
    toolIds: string[],
    { refuseWith, command }: typeof standIn.state = {},
  ) {
    Object.assign(standIn.state, { refuseWith, command });
    const launchers: Record<"exec" | "sdk", DroidOptions> = {
      exec: {
        launch: { kind: "exec" },
        droidArgs: `--enabled-tools "${toolIds.join(",")}" --model "${model}" --reasoning-effort "${reasoningEffort}"`,
      },
      sdk: {
        launch: {
          kind: "sdk",
          session: {
            restrictToolIds: toolIds,
            tags: [],
            modelId: model,
            reasoningEffort,
          },
        },
      },
    };
    const run = async (options: DroidOptions) => {
      await writeFile(process.env.GITHUB_OUTPUT!, "");
      await rm(join(dir, "tool-ran"), { force: true });
      standIn.requests.length = 0;
      const exit = await runDroid(join(dir, "prompt.txt"), {
        ...options,
        pathToDroidExecutable: realDroid!,
        singlePassOutput: join(dir, "review_validated.json"),
      }).then(
        () => 0,
        (error: Error) => error.message,
      );
      const written = await readFile(process.env.GITHUB_OUTPUT!, "utf8");
      const outputs = Object.fromEntries(
        Array.from(
          written.matchAll(/^(\w+)<<(\S+)\n([\s\S]*?)\n\2$/gm),
          (m) => [m[1], m[3]],
        ),
      );
      return {
        exit,
        conclusion: outputs.conclusion,
        errorCode: outputs.error_code,
        unknownTool: /Unknown tool identifier/.test(
          outputs.error_message ?? "",
        ),
        session: Boolean(outputs.session_id),
        toolRan: await Bun.file(join(dir, "tool-ran")).exists(),
        requests: [...standIn.requests],
      };
    };
    return { exec: await run(launchers.exec), sdk: await run(launchers.sdk) };
  }

  it("sends the same model, tools and reasoning from both launchers", async () => {
    const { exec, sdk } = await reviews(reviewTools);
    expect(exec).toMatchObject({
      exit: 0,
      conclusion: "success",
      session: true,
    });
    expect(exec.requests).toHaveLength(1);
    const { tools, reasoning } = exec.requests[0]!;
    expect(tools).toEqual(expect.arrayContaining(["Read", "Grep", "Task"]));
    expect(reasoning?.effort).toBe(reasoningEffort);
    // Without the SDK launcher's settings file its request asks for a
    // reasoning summary, which exec's does not.
    expect(sdk).toEqual(exec);
  }, 60_000);

  it("runs a shell command the model asks for on both launchers", async () => {
    const command = "touch tool-ran";
    const { exec, sdk } = await reviews(reviewTools, { command });
    expect(exec).toMatchObject({ exit: 0, toolRan: true });
    expect(exec.requests).toHaveLength(2);
    expect(sdk).toEqual(exec);
  }, 60_000);

  it("refuses a tool id the droid does not know on both launchers", async () => {
    const { exec, sdk } = await reviews(["Read", "NoSuchTool"]);
    expect(exec).toEqual({
      exit: "exit 1",
      conclusion: "failure",
      errorCode: undefined,
      unknownTool: true,
      session: false,
      toolRan: false,
      requests: [],
    });
    expect(sdk).toEqual(exec);
  }, 120_000);

  it("reports the same error code when the model endpoint refuses", async () => {
    const { exec, sdk } = await reviews(reviewTools, { refuseWith: 402 });
    expect(exec).toMatchObject({
      conclusion: "failure",
      errorCode: "usage_limit",
    });
    expect(sdk).toEqual(exec);
  }, 60_000);
});
