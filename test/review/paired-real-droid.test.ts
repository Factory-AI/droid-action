import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import * as core from "@actions/core";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
  let spies: { mockRestore(): void }[];
  let dir: string;
  let outputs: Record<string, string>;

  beforeAll(async () => {
    standIn = startStandIn();
    dir = await mkdtemp(join(tmpdir(), "paired-droid-"));
    await writeFile(join(dir, "prompt.txt"), "Reply REVIEW_COMPLETE.");
    process.chdir(dir);
    delete process.env.FACTORY_RUNTIME_SETTINGS_PATH;
    const home = await privateStartupEnvironment(dir);
    Object.assign(process.env, home, standIn.env);
    spies = [
      spyOn(core, "setOutput").mockImplementation((name, value) => {
        outputs[name] = String(value);
      }),
      spyOn(process, "exit").mockImplementation((code) => {
        throw new Error(`exit ${code}`);
      }),
    ];
  });

  afterAll(async () => {
    for (const spy of spies) spy.mockRestore();
    standIn.server.stop(true);
    process.chdir(savedCwd);
    for (const key of Object.keys(process.env))
      if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    await rm(dir, { recursive: true, force: true });
  });

  /** One single-pass review per launcher, from the same choices. */
  async function reviews(toolIds: string[], refuseWith?: number) {
    standIn.state.refuseWith = refuseWith;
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
      outputs = {};
      standIn.requests.length = 0;
      const exit = await runDroid(join(dir, "prompt.txt"), {
        ...options,
        pathToDroidExecutable: realDroid!,
        singlePassOutput: join(dir, "review_validated.json"),
      }).then(
        () => 0,
        (error: Error) => error.message,
      );
      return {
        exit,
        conclusion: outputs.conclusion,
        errorCode: outputs.error_code,
        unknownTool: /Unknown tool identifier/.test(
          outputs.error_message ?? "",
        ),
        session: Boolean(outputs.session_id),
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

  it("refuses a tool id the droid does not know on both launchers", async () => {
    const { exec, sdk } = await reviews(["Read", "NoSuchTool"]);
    expect(exec).toEqual({
      exit: "exit 1",
      conclusion: "failure",
      errorCode: undefined,
      unknownTool: true,
      session: false,
      requests: [],
    });
    expect(sdk).toEqual(exec);
  }, 120_000);

  it("reports the same error code when the model endpoint refuses", async () => {
    const { exec, sdk } = await reviews(reviewTools, 402);
    expect(exec).toMatchObject({
      conclusion: "failure",
      errorCode: "usage_limit",
    });
    expect(sdk).toEqual(exec);
  }, 60_000);
});
