import { describe, expect, it } from "bun:test";
import { createHash } from "crypto";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { pathToFileURL } from "url";
import { privateStartupEnvironment } from "../helpers/controlled-runtime";

describe("trusted review publisher artifacts", () => {
  it("bundles all eight mandatory review entrypoints by default and freezes run_summary only when requested", async () => {
    const fixture = await mkdtemp(join(tmpdir(), "review-runtime-test-"));
    try {
      // The real action runs outside Bun's test-module/mock resolver.
      const helper = pathToFileURL(
        join(import.meta.dir, "../../src/prepare/review-runtime.ts"),
      ).href;
      const child = Bun.spawn(
        [
          process.execPath,
          "--config=/dev/null",
          "--env-file=/dev/null",
          "--eval",
          `const {freezeReviewRuntime,RUN_SUMMARY_RUNTIME_KINDS}=await import(${JSON.stringify(helper)});console.log("__OUTPUTS__"+JSON.stringify(await freezeReviewRuntime()));console.log("__SUMMARY__"+JSON.stringify(await freezeReviewRuntime(RUN_SUMMARY_RUNTIME_KINDS)));`,
        ],
        {
          stdout: "pipe",
          stderr: "pipe",
          env: {
            ...(await privateStartupEnvironment(fixture)),
            PATH: process.env.PATH,
          },
        },
      );
      const [stdout, stderr, exit] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect({ exit, stderr }).toEqual({ exit: 0, stderr: "" });
      const line = stdout
        .split("\n")
        .find((line) => line.startsWith("__OUTPUTS__"));
      const summaryLine = stdout
        .split("\n")
        .find((line) => line.startsWith("__SUMMARY__"));
      expect(line).toBeDefined();
      expect(summaryLine).toBeDefined();
      const outputs: Record<string, string> = JSON.parse(
        line!.slice("__OUTPUTS__".length),
      );
      const summaryOutputs: Record<string, string> = JSON.parse(
        summaryLine!.slice("__SUMMARY__".length),
      );
      // Autoapprove scripts and optional run_summary are frozen only when asked for by name.
      for (const kind of [
        "settle",
        "autoapprove_begin",
        "autoapprove_token",
        "autoapprove_assess",
        "run_summary",
      ])
        expect(outputs[`review_${kind}_publisher_path`]).toBeUndefined();
      const directory = dirname(outputs.review_lifecycle_publisher_path!);
      const summaryDirectory = dirname(
        summaryOutputs.review_run_summary_publisher_path!,
      );
      try {
        for (const kind of [
          "lifecycle",
          "post",
          "tracking",
          "validator",
          "runner",
          "debug",
          "revoke",
          "steward",
        ]) {
          const file = outputs[`review_${kind}_publisher_path`]!;
          const bytes = await readFile(file);
          expect(createHash("sha256").update(bytes).digest("hex")).toBe(
            outputs[`review_${kind}_publisher_sha256`]!,
          );
          // Importing the frozen artifact must not execute its CLI entrypoint.
          const module = await import(pathToFileURL(file).href);
          if (["lifecycle", "post", "tracking"].includes(kind))
            expect(typeof module.run).toBe("function");
        }
        const summaryFile = summaryOutputs.review_run_summary_publisher_path!;
        const summaryBytes = await readFile(summaryFile);
        expect(createHash("sha256").update(summaryBytes).digest("hex")).toBe(
          summaryOutputs.review_run_summary_publisher_sha256!,
        );
        const summaryModule = await import(pathToFileURL(summaryFile).href);
        expect(typeof summaryModule.run).toBe("function");
        expect(
          createHash("sha256")
            .update(await readFile(outputs.review_runtime_path!))
            .digest("hex"),
        ).toBe(outputs.review_runtime_sha256!);

        // A fresh directory, empty cache and --no-install force the frozen
        // runner to reach SDK preflight without a neighboring SDK package.
        const isolated = join(fixture, "runner.mjs");
        await copyFile(outputs.review_runner_publisher_path!, isolated);
        const wrapper = join(fixture, "droid");
        await writeFile(wrapper, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        const prompt = join(fixture, "prompt");
        await writeFile(prompt, "validate");
        const tag = {
          name: "code-review",
          metadata: {
            platform: "github",
            reviewType: "code",
            pass: "validator",
          },
        };
        const run = Bun.spawnSync(
          [
            outputs.review_runtime_path!,
            "--no-install",
            "--config=/dev/null",
            "--env-file=/dev/null",
            isolated,
            "root-action",
          ],
          {
            cwd: fixture,
            stderr: "pipe",
            env: {
              ...(await privateStartupEnvironment(fixture)),
              PATH: "/usr/bin:/bin",
              FACTORY_API_KEY: "synthetic-only",
              INPUT_PATH_TO_DROID_EXECUTABLE: wrapper,
              INPUT_PROMPT_FILE: prompt,
              INPUT_DROID_ARGS: `--enabled-tools Read --tag '${JSON.stringify(tag)}'`,
              INPUT_REVIEW_PASS: JSON.stringify({
                pass: "validator",
                tag,
                tools: ["Read"],
                extraArgs: "",
              }),
            },
          },
        );
        expect(run.exitCode).toBe(1);
        expect(run.stderr.toString()).toContain("native droid executable");
      } finally {
        await rm(directory, { recursive: true, force: true });
        await rm(summaryDirectory, { recursive: true, force: true });
      }
    } finally {
      await rm(fixture, { recursive: true, force: true });
    }
  });
});
