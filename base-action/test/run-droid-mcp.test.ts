#!/usr/bin/env bun

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import * as childProcess from "child_process";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DroidOptions } from "../src/run-droid";

// mock.module below rewrites the live `child_process` bindings for the rest
// of the bun process, including this namespace import, so copy the real
// implementation out first and hand it back once this file is done.
const realChildProcess = { ...childProcess };

const originalRunnerTemp = process.env.RUNNER_TEMP;

if (!process.env.RUNNER_TEMP) {
  process.env.RUNNER_TEMP = tmpdir();
}

const mockExecAsync = mock(async (cmd: string) => {
  if (cmd.includes("droid mcp remove")) {
    throw new Error("Server not found");
  }

  if (cmd.includes("nonexistent")) {
    throw new Error("Command not found");
  }

  if (cmd.includes("droid mcp add")) {
    return {
      stdout: `Registered command: ${cmd}`,
      stderr: "",
    };
  }

  if (cmd.startsWith("jq ")) {
    return {
      stdout: "[]",
      stderr: "",
    };
  }

  return {
    stdout: "",
    stderr: "",
  };
});

let versionOutput = "1.31.0";
let launchedPrompt: string | undefined;
const mockExecFile = mock(
  (
    _executable: string,
    _args: string[],
    _options: Record<string, unknown>,
    callback: (error: Error | null, stdout: string) => void,
  ) => {
    callback(null, versionOutput);
  },
);

const mockSpawn = mock(
  (_command: string, args: string[], _options: Record<string, unknown>) => {
    if (args.at(-2) === "-f") {
      launchedPrompt = readFileSync(args.at(-1)!, "utf8");
    }
    const proc = new EventEmitter() as any;
    const stdout = new EventEmitter();
    const stderr = new EventEmitter();

    proc.stdout = stdout;
    proc.stderr = stderr;

    setImmediate(() => {
      stdout.emit(
        "data",
        '{"type":"result","subtype":"test","is_error":false,"duration_ms":10}\n',
      );
      proc.emit("close", 0);
    });

    return proc;
  },
);

mock.module("child_process", () => ({
  exec: (
    command: string,
    options?:
      | Record<string, unknown>
      | ((err: Error | null, result?: any) => void),
    maybeCallback?: (err: Error | null, result?: any) => void,
  ) => {
    const callback =
      typeof options === "function"
        ? options
        : (maybeCallback ?? (() => undefined));

    setImmediate(async () => {
      try {
        const result = await mockExecAsync(command);
        callback(null, { stdout: result.stdout, stderr: result.stderr });
      } catch (error: any) {
        callback(error, undefined);
      }
    });
  },
  spawn: mockSpawn,
  execFile: mockExecFile,
  execSync: (_cmd: string) => "",
}));

type RunDroidModule = typeof import("../src/run-droid");
let prepareRunConfig: RunDroidModule["prepareRunConfig"];
let runDroid: RunDroidModule["runDroid"];

beforeAll(async () => {
  const module = (await import(
    `../src/run-droid?mcp-test=${Math.random().toString(36).slice(2)}`
  )) as RunDroidModule;
  prepareRunConfig = module.prepareRunConfig;
  runDroid = module.runDroid;
});

afterAll(() => {
  mock.module("child_process", () => realChildProcess);
});

async function createPromptFile(): Promise<string> {
  const tmpDir = await mkdtemp(path.join(tmpdir(), "run-droid-test-"));
  const promptPath = path.join(tmpDir, "prompt.txt");
  await writeFile(promptPath, "Test prompt");
  process.env.RUNNER_TEMP = tmpDir;
  return promptPath;
}

async function cleanupTempDir(dir: string) {
  await rm(dir, { recursive: true, force: true });
}
describe("MCP Server Registration", () => {
  beforeEach(() => {
    mockExecAsync.mockClear();
    mockSpawn.mockClear();
    mockExecFile.mockClear();
    versionOutput = "1.31.0";
    launchedPrompt = undefined;
  });

  afterEach(() => {
    if (originalRunnerTemp) {
      process.env.RUNNER_TEMP = originalRunnerTemp;
    } else {
      delete process.env.RUNNER_TEMP;
    }
  });

  describe("MCP Config Parsing", () => {
    test("should parse and register MCP servers from config", async () => {
      const mcpTools = JSON.stringify({
        mcpServers: {
          github_comment: {
            command: "bun",
            args: ["run", "/path/to/github-comment-server.ts"],
            env: {
              GITHUB_TOKEN: "test-token",
              REPO_OWNER: "owner",
              REPO_NAME: "repo",
            },
          },
          github_ci: {
            command: "bun",
            args: ["run", "/path/to/github-actions-server.ts"],
            env: {
              GITHUB_TOKEN: "test-token",
              PR_NUMBER: "123",
            },
          },
        },
      });

      const options: DroidOptions = {
        mcpTools,
        pathToDroidExecutable: "droid",
      };
      const promptPath = await createPromptFile();
      const tempDir = process.env.RUNNER_TEMP!;

      try {
        await runDroid(promptPath, options);

        expect(mockExecFile.mock.calls).toHaveLength(0);
        const addCommands = mockExecAsync.mock.calls
          .map((call) => call[0])
          .filter((cmd) => cmd.includes("droid mcp add"));

        expect(addCommands.length).toBe(2);
        expect(addCommands[0]).toContain("github_comment");
        expect(addCommands[1]).toContain("github_ci");

        // The servers carry the GitHub token in ~/.factory/mcp.json, so they
        // must be gone before a later Droid run in the same job starts.
        const commands = mockExecAsync.mock.calls.map((call) => call[0]);
        expect(commands.slice(-2)).toEqual([
          "droid mcp remove github_comment",
          "droid mcp remove github_ci",
        ]);
      } finally {
        await cleanupTempDir(tempDir);
      }
    });

    test("should handle empty MCP config gracefully", () => {
      const options: DroidOptions = {
        mcpTools: "",
      };
      const prepared = prepareRunConfig("/tmp/test-prompt.txt", options);

      expect(prepared.droidArgs).not.toContain("--mcp-config");
    });

    test("should handle invalid JSON in MCP config", () => {
      const options: DroidOptions = {
        mcpTools: "{ invalid json }",
        pathToDroidExecutable: "droid",
      };

      // prepareRunConfig doesn't parse MCP config, so it won't throw
      // The actual parsing happens in runDroid which needs async testing
      // For now, just verify the config is passed through
      const prepared = prepareRunConfig("/tmp/test-prompt.txt", options);
      expect(prepared.droidArgs).not.toContain("--mcp-config");
    });
  });

  describe("Tool Name Detection", () => {
    const versionCases: [string, string, boolean][] = [
      ["1.31.0", "___", false],
      ["1.32.0", "__", false],
      ["1.32.1", "__", false],
      ["unknown", "___", true],
    ];
    test.each(versionCases)(
      "uses the pinned CLI for %s",
      async (version, separator, warns) => {
        versionOutput = version;
        const executable = "/test/cli pin/droid";
        const promptPath = await createPromptFile();
        const originalPrompt = "Call github_pr___submit_review.";
        const warn = console.warn;
        const warning = mock(() => {});
        console.warn = warning;
        try {
          await writeFile(promptPath, originalPrompt);
          await runDroid(promptPath, {
            pathToDroidExecutable: executable,
            droidArgs: "--enabled-tools github_pr___submit_review",
          });
          expect(mockExecFile.mock.calls).toHaveLength(1);
          expect(mockExecFile.mock.calls[0]?.slice(0, 2)).toEqual([
            executable,
            ["--version"],
          ]);
          expect(mockSpawn.mock.calls).toHaveLength(1);
          const [command, args] = mockSpawn.mock.calls[0]!;
          const tool = `github_pr${separator}submit_review`;
          expect(command).toBe(executable);
          expect(args).toContain(tool);
          expect(launchedPrompt).toBe(`Call ${tool}.`);
          expect(await readFile(promptPath, "utf8")).toBe(originalPrompt);
          if (separator === "__") {
            expect(args.at(-1)).not.toBe(promptPath);
            expect(await Bun.file(args.at(-1)!).exists()).toBe(false);
          } else {
            expect(args.at(-1)).toBe(promptPath);
          }
          expect(warning.mock.calls).toHaveLength(warns ? 1 : 0);
        } finally {
          console.warn = warn;
          await cleanupTempDir(path.dirname(promptPath));
        }
      },
    );

    test("should detect deprecated mcp__ prefix in enabled tools", async () => {
      const originalWarn = console.warn;
      const warnSpy = mock<typeof console.warn>((..._args) => {});
      console.warn = warnSpy as unknown as typeof console.warn;

      const options: DroidOptions = {
        droidArgs:
          '--enabled-tools "mcp__github_comment__update_droid_comment,Execute"',
      };

      const promptPath = await createPromptFile();
      const tempDir = process.env.RUNNER_TEMP!;

      try {
        await runDroid(promptPath, options);

        const warningMessages = warnSpy.mock.calls.map((args) => args[0]);
        expect(
          warningMessages.some(
            (msg) =>
              typeof msg === "string" &&
              msg.includes("deprecated mcp__ prefix"),
          ),
        ).toBe(true);
      } finally {
        console.warn = originalWarn;
        await cleanupTempDir(tempDir);
      }
    });

    test("should not warn when using new tool naming pattern", async () => {
      const originalWarn = console.warn;
      const warnSpy = mock<typeof console.warn>((..._args) => {});
      console.warn = warnSpy as unknown as typeof console.warn;

      const options: DroidOptions = {
        droidArgs:
          '--enabled-tools "github_comment___update_droid_comment,Execute"',
      };

      const promptPath = await createPromptFile();
      const tempDir = process.env.RUNNER_TEMP!;

      try {
        await runDroid(promptPath, options);
        expect(warnSpy.mock.calls.length).toBe(0);
      } finally {
        console.warn = originalWarn;
        await cleanupTempDir(tempDir);
      }
    });

    test("should detect MCP tools with triple underscore pattern", () => {
      const options: DroidOptions = {
        droidArgs:
          '--enabled-tools "github_ci___get_ci_status,github_comment___update_droid_comment"',
      };

      const prepared = prepareRunConfig("/tmp/test-prompt.txt", options);

      // The args should be passed through correctly
      expect(prepared.droidArgs).toContain("--enabled-tools");
      expect(prepared.droidArgs).toContain(
        "github_ci___get_ci_status,github_comment___update_droid_comment",
      );
    });
  });

  describe("Error Handling", () => {
    test("should fail when MCP server registration fails after retries", async () => {
      const mcpTools = JSON.stringify({
        mcpServers: {
          failing_server: {
            command: "nonexistent",
            args: ["command"],
            env: {},
          },
        },
      });

      const options: DroidOptions = {
        mcpTools,
        pathToDroidExecutable: "droid",
      };
      const promptPath = await createPromptFile();
      const tempDir = process.env.RUNNER_TEMP!;

      try {
        await expect(runDroid(promptPath, options)).rejects.toThrow(
          "MCP server registration failed",
        );
      } finally {
        await cleanupTempDir(tempDir);
      }
    }, 30000); // Allow time for retry backoff (3 attempts x 2s+4s delays)

    test("should not attempt MCP registration when config is not provided", () => {
      const options: DroidOptions = {};
      const prepared = prepareRunConfig("/tmp/test-prompt.txt", options);

      expect(prepared.env).toEqual({});
    });
  });

  describe("Environment Variables", () => {
    test("should include GITHUB_ACTION_INPUTS when present", () => {
      process.env.INPUT_ACTION_INPUTS_PRESENT = "true";

      const options: DroidOptions = {};
      const prepared = prepareRunConfig("/tmp/test-prompt.txt", options);

      expect(prepared.env.GITHUB_ACTION_INPUTS).toBe("true");

      delete process.env.INPUT_ACTION_INPUTS_PRESENT;
    });

    test("should not include GITHUB_ACTION_INPUTS when not present", () => {
      delete process.env.INPUT_ACTION_INPUTS_PRESENT;

      const options: DroidOptions = {};
      const prepared = prepareRunConfig("/tmp/test-prompt.txt", options);

      expect(prepared.env.GITHUB_ACTION_INPUTS).toBeUndefined();
    });
  });
});
