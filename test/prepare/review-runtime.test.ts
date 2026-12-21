import { describe, expect, it } from "bun:test";
import { createHash } from "crypto";
import { mkdtemp, readFile, rm } from "fs/promises";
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
        // The frozen runner is the entrypoint that can isolate a session: it
        // refuses a setting it does not know before any session starts.
        const runner = Bun.spawnSync(
          [
            outputs.review_runtime_path!,
            "--config=/dev/null",
            "--env-file=/dev/null",
            "run",
            outputs.review_runner_publisher_path!,
          ],
          {
            env: {
              PATH: "/usr/bin:/bin",
              DROID_SESSION_ISOLATION: "sometimes",
            },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        expect(runner.exitCode).toBe(1);
        expect(runner.stderr.toString()).toContain(
          'DROID_SESSION_ISOLATION must be "required" or empty',
        );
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
      } finally {
        await rm(directory, { recursive: true, force: true });
        await rm(summaryDirectory, { recursive: true, force: true });
      }
    } finally {
      await rm(fixture, { recursive: true, force: true });
    }
  });
});
