import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import path from "node:path";
import os from "node:os";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { parse as parseArgs } from "shell-quote";
import { run as publishReview } from "../../src/entrypoints/github-post-review";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { prepareTagExecution } from "../../src/tag";
import { shouldTriggerTag } from "../../src/tag";
import { prepare } from "../../src/prepare";
import { createMockContext as sharedMockContext } from "../mockContext";
import * as createInitial from "../../src/github/operations/comments/create-initial";
import * as mcpInstaller from "../../src/mcp/install-mcp-server";
import * as actorValidation from "../../src/github/validation/actor";
import * as promptModule from "../../src/create-prompt";
import * as reviewArtifactsModule from "../../src/github/data/review-artifacts";
import * as core from "@actions/core";
import * as github from "@actions/github";
import * as childProcess from "node:child_process";
import { isEntityContext, parseGitHubContext } from "../../src/github/context";
import { DroidRunType } from "../../src/run-type";
import { parseSessionTagFromDroidArgs } from "../utils/session-tag-helpers";
import * as lifecycle from "../../src/github/operations/review-lifecycle";
import {
  encodeReviewState,
  SUMMARY_MARKER,
} from "../../src/core/review/markers";

const realPrepareLifecycle = lifecycle.prepareReviewLifecycle;
const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const createMockContext = (...args: Parameters<typeof sharedMockContext>) =>
  structuredClone(sharedMockContext(...args));
const securityReceipt = (head = HEAD) =>
  `${SUMMARY_MARKER}\n${encodeReviewState({ head, findings: [], securityReviewedHead: head })}`;

describe("review command integration", () => {
  const managedKey = (key: string) =>
    /^(REVIEW_|SECURITY_|FAIL_ON_|WORKFLOW_GITHUB_TOKEN$)/.test(key);
  let savedEnvironment: Map<string, string | undefined>;
  let originalGitHubContext: Pick<
    typeof github.context,
    "eventName" | "payload" | "actor"
  >;
  let tmpDir: string;
  let graphqlSpy: ReturnType<typeof spyOn>;
  let createCommentSpy: ReturnType<typeof spyOn>;
  let mcpSpy: ReturnType<typeof spyOn>;
  let actorSpy: ReturnType<typeof spyOn>;
  let setOutputSpy: ReturnType<typeof spyOn>;
  let exportVarSpy: ReturnType<typeof spyOn>;
  let promptSpy: ReturnType<typeof spyOn>;
  let computeArtifactsSpy: ReturnType<typeof spyOn>;
  let execSpy: ReturnType<typeof spyOn>;
  let fetchSpy: ReturnType<typeof spyOn>;
  let lifecycleSpy: ReturnType<typeof spyOn>;
  let stickyBodies: string[];

  function createAutomaticReviewContext(
    automaticReview: boolean,
    automaticSecurityReview: string | undefined,
  ) {
    process.env.AUTOMATIC_REVIEW = String(automaticReview);
    if (automaticSecurityReview === undefined) {
      delete process.env.AUTOMATIC_SECURITY_REVIEW;
    } else {
      process.env.AUTOMATIC_SECURITY_REVIEW = automaticSecurityReview;
    }
    github.context.eventName = "pull_request";
    github.context.actor = "human-reviewer";
    github.context.payload = {
      repository: {
        name: "test-repo",
        owner: { login: "test-owner" },
      },
      pull_request: { number: 7, body: "" },
    };
    return structuredClone(parseGitHubContext());
  }

  function createAutomaticReviewOctokit(
    hasExistingSecurityReview: boolean,
    botId = 138933559,
    receiptBody = securityReceipt(),
    receiptPage = 1,
  ) {
    const branchData = {
      viewer: { login: "factory-droid[bot]" },
      repository: {
        pullRequest: {
          baseRefName: "main",
          headRefName: "feature/review",
          headRefOid: HEAD,
        },
      },
    };
    const octokit = {
      rest: {
        pulls: { listReviews: async () => ({ data: [] }) },
        issues: {
          listComments: ({ page = 1 }: { page?: number }) =>
            Promise.resolve({
              data:
                page < receiptPage
                  ? Array.from({ length: 100 }, (_, index) => ({
                      id: 1000 + index,
                      body: "Review discussion",
                    }))
                  : hasExistingSecurityReview && page === receiptPage
                    ? [
                        // Prior code-review memory must not become a same-head
                        // incremental skip in this security-input wiring fixture.
                        {
                          id: 202,
                          user: {
                            id: 138933559,
                            login: "factory-droid[bot]",
                            type: "Bot",
                          },
                          body: `${SUMMARY_MARKER}\n${encodeReviewState({ head: OLD, findings: [] })}`,
                        },
                        {
                          id: 101,
                          user: {
                            id: botId,
                            login:
                              botId === 138933559
                                ? "factory-droid[bot]"
                                : "claude[bot]",
                            type: "Bot",
                          },
                          body: receiptBody,
                        },
                      ]
                    : [],
            }),
        },
      },
      graphql: async () => structuredClone(branchData),
    } as any;

    graphqlSpy = spyOn(octokit, "graphql").mockImplementation(async () =>
      structuredClone(branchData),
    );
    return octokit;
  }

  beforeEach(async () => {
    savedEnvironment = new Map(
      [
        ...Object.keys(process.env).filter(managedKey),
        "RUNNER_TEMP",
        "DROID_ARGS",
        "DROID_EXEC_RUN_TYPE",
        "DROID_BOT_LOGIN",
        "FACTORY_API_KEY",
        "GITHUB_ENV",
        "GITHUB_STEP_SUMMARY",
        "GITHUB_REPOSITORY",
        "GITHUB_RUN_ID",
        "GITHUB_RUN_ATTEMPT",
        "AUTOMATIC_REVIEW",
        "AUTOMATIC_SECURITY_REVIEW",
      ].map((key) => [key, process.env[key]]),
    );
    for (const key of savedEnvironment.keys()) delete process.env[key];
    originalGitHubContext = {
      eventName: github.context.eventName,
      payload: github.context.payload,
      actor: github.context.actor,
    };
    stickyBodies = [];
    lifecycleSpy = spyOn(
      lifecycle,
      "prepareReviewLifecycle",
    ).mockImplementation(async (options) => {
      // Keep the real lifecycle and renderer. Mock GitHub at its boundary.
      const rest = options.octokit.rest as any;
      rest.issues ??= {};
      let liveBody = "";
      rest.issues.listComments ??= async () => ({ data: [] });
      rest.issues.createComment = async (params: { body: string }) => {
        stickyBodies.push(params.body);
        liveBody = params.body;
        return { data: { id: 202, body: params.body } };
      };
      rest.issues.updateComment = async (params: { body: string }) => {
        stickyBodies.push(params.body);
        liveBody = params.body;
        return { data: { id: 202, body: params.body } };
      };
      rest.issues.getComment = async () => ({
        data: {
          id: 202,
          body: liveBody,
          user: { id: 138933559, login: "factory-droid[bot]", type: "Bot" },
          issue_url: `https://api.github.com/repos/${options.context.repository.full_name}/issues/${options.context.entityNumber}`,
        },
      });
      rest.pulls ??= {};
      rest.pulls.get ??= async () => ({
        data: {
          title: "Review fixture",
          body: "",
          head: { sha: options.headSha },
          base: { sha: OLD },
        },
      });
      rest.checks = {
        create: async (input: unknown) => {
          expect(input).toEqual(
            expect.objectContaining({
              owner: options.context.repository.owner,
              repo: options.context.repository.repo,
              head_sha: options.headSha,
              external_id: `${options.context.runId}:2`,
            }),
          );
          return { data: { id: 303 } };
        },
        update: async () => ({ data: { id: 303 } }),
      };
      rest.reactions = {
        createForIssue: async () => ({ data: { id: 404 } }),
        createForIssueComment: async () => ({ data: { id: 404 } }),
        deleteForIssue: async () => ({}),
        deleteForIssueComment: async () => ({}),
      };
      return realPrepareLifecycle(options);
    });
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "review-int-"));
    process.env.RUNNER_TEMP = tmpDir;
    process.env.DROID_ARGS = "";
    process.env.GITHUB_REPOSITORY = "test-owner/test-repo";
    process.env.FACTORY_API_KEY = "test-factory-api-key";
    process.env.GITHUB_RUN_ID = "1234567890";
    process.env.GITHUB_RUN_ATTEMPT = "2";
    delete process.env.SECURITY_REVIEW_ENABLED;
    delete process.env.DROID_EXEC_RUN_TYPE;
    delete process.env.GITHUB_ENV;

    // Keep the real policy parsing without sending this integration test to
    // the network or depending on the runner's Factory credentials.
    const policyFetch = Object.assign(
      async (input: Parameters<typeof fetch>[0]) => {
        expect(String(input)).toEndWith("/api/organization/managed-settings");
        return Response.json({ success: true, settings: {} });
      },
      { preconnect: fetch.preconnect },
    );
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation(policyFetch);

    createCommentSpy = spyOn(
      createInitial,
      "createInitialComment",
    ).mockResolvedValue({ id: 202 } as any);

    mcpSpy = spyOn(mcpInstaller, "prepareMcpTools").mockResolvedValue("{}");
    actorSpy = spyOn(actorValidation, "checkHumanActor").mockResolvedValue();
    promptSpy = spyOn(promptModule, "createPrompt").mockResolvedValue();
    computeArtifactsSpy = spyOn(
      reviewArtifactsModule,
      "computeReviewArtifacts",
    ).mockResolvedValue({
      diffPath: `${tmpDir}/droid-prompts/pr.diff`,
      commentsPath: `${tmpDir}/droid-prompts/existing_comments.json`,
      descriptionPath: `${tmpDir}/droid-prompts/pr_description.txt`,
    });
    setOutputSpy = spyOn(core, "setOutput").mockImplementation(() => {});
    exportVarSpy = spyOn(core, "exportVariable").mockImplementation(
      (name, value) => {
        if (name === "SECURITY_REVIEW_ENABLED")
          process.env[name] = String(value);
      },
    );

    execSpy = spyOn(childProcess, "execFileSync").mockImplementation(((
      file: string,
      args: readonly string[] = [],
    ) => {
      const cmd = [file, ...args].join(" ");
      if (cmd.includes("merge-base")) return "abc123def456\n";
      if (cmd.includes("git --no-pager diff")) {
        return "diff --git a/file.ts b/file.ts\n+added line\n";
      }
      return "";
    }) as typeof childProcess.execFileSync);
  });

  afterEach(async () => {
    lifecycleSpy.mockRestore();
    graphqlSpy?.mockRestore();
    createCommentSpy.mockRestore();
    mcpSpy.mockRestore();
    actorSpy.mockRestore();
    promptSpy.mockRestore();
    computeArtifactsSpy.mockRestore();
    setOutputSpy.mockRestore();
    exportVarSpy.mockRestore();
    execSpy.mockRestore();
    fetchSpy.mockRestore();

    await rm(tmpDir, { recursive: true, force: true });
    Object.assign(github.context, originalGitHubContext);
    for (const key of Object.keys(process.env))
      if (managedKey(key) && !savedEnvironment.has(key))
        delete process.env[key];
    for (const [key, value] of savedEnvironment) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  function candidatesSessionTag(): unknown {
    const droidArgs = setOutputSpy.mock.calls.find(
      (call: unknown[]) => call[0] === "droid_args",
    )?.[1] as string | undefined;
    return parseSessionTagFromDroidArgs(droidArgs ?? "");
  }
  function expectStickyLifecycle(
    context: Parameters<typeof prepareTagExecution>[0]["context"],
    securityOnly = false,
  ): void {
    expect(lifecycleSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        context,
        ...(securityOnly ? { securityOnly: true } : {}),
      }),
    );
    expect(
      stickyBodies.some(
        (body) =>
          body.includes(SUMMARY_MARKER) &&
          body.includes("[!NOTE]") &&
          body.includes("Droid is reviewing"),
      ),
    ).toBe(true);
    expect(createCommentSpy).not.toHaveBeenCalled();
  }

  const pilotSkill = `---
name: review
version: 2.6.0
---
Run the parallel workers.

## Output

Interactive instructions

## Language

Use the author's language.`;

  function pilotSetup(manual = false, skill: string | null = pilotSkill) {
    const context = manual
      ? createMockContext({
          eventName: "issue_comment",
          isPR: true,
          entityNumber: 7,
          payload: {
            comment: {
              id: 8,
              body: "@droid review",
              user: { login: "human-reviewer" },
              created_at: "2024-02-02T00:00:00Z",
            },
            issue: { number: 7, pull_request: {} },
          } as any,
        })
      : createAutomaticReviewContext(true, "true");
    process.env.GITHUB_REPOSITORY = "Factory-AI/factory-mono";
    context.repository = {
      owner: "Factory-AI",
      repo: "factory-mono",
      full_name: process.env.GITHUB_REPOSITORY,
    };
    process.env.REVIEW_SINGLE_PASS_REVISION = "c".repeat(40);
    process.env.REVIEW_VALIDATED_PATH = path.join(tmpDir, "review final.json");
    const octokit = createAutomaticReviewOctokit(false);
    const refs: string[] = [];
    octokit.rest.repos = {
      getContent: async ({ path, ref }: { path: string; ref: string }) => {
        if (path.endsWith("SKILL.recall.md")) refs.push(ref);
        const body = path.endsWith("SKILL.recall.md")
          ? skill
          : "Review guide for every worker";
        if (!body) throw Object.assign(new Error("not found"), { status: 404 });
        return {
          data: {
            type: "file",
            encoding: "base64",
            content: Buffer.from(body).toString("base64"),
          },
        };
      },
    };
    return { context, octokit, refs };
  }

  it.each([false, true])(
    "prepares the pinned, file-only review (manual: %s)",
    async (manual) => {
      const { context, octokit, refs } = pilotSetup(manual);
      process.env.DROID_ARGS =
        '--enabled-tools="github_pr___submit_review" --disabled-tools Task';
      promptSpy.mockRestore();
      const result = await prepare({ context, octokit, githubToken: "token" });
      expect(result.skipped).toBeFalsy();
      expect(refs).toEqual(["c".repeat(40)]);
      expect(setOutputSpy).toHaveBeenCalledWith("review_single_pass", "true");
      expect(mcpSpy).not.toHaveBeenCalled();
      expect(candidatesSessionTag()).toMatchObject({
        metadata: { pass: "single", securityReview: String(!manual) },
      });
      const droidArgs = setOutputSpy.mock.calls.find(
        (call: unknown[]) => call[0] === "droid_args",
      )?.[1];
      const args = parseArgs(droidArgs);
      expect(args.join(" ")).not.toContain("github_");
      expect(args).not.toContain("--disabled-tools");
      expect(args).toContain("--settings");
      const settingsPath = String(args[args.indexOf("--settings") + 1]);
      const pinned = JSON.parse(await readFile(settingsPath, "utf8")).skills
        .review;
      expect(pinned).toStartWith(pilotSkill.split("## Output")[0]!);
      expect(pinned).toEndWith("Use the author's language.");
      expect(pinned).not.toContain("Interactive instructions");
      const promptFile = path.join(tmpDir, "droid-prompts/droid-prompt.txt");
      const prompt = await readFile(promptFile, "utf8");
      for (const term of [
        "review final.json",
        "reviewSummary",
        "findingResolutions",
        "below threshold",
        "eligibleFixedIds",
        "Review guide for every worker",
        "each subagent",
        HEAD,
      ]) {
        expect(prompt).toContain(term);
      }
      expect(prompt).not.toMatch(
        /Pass [12]|Phase 2|review_candidates|Interactive instructions/,
      );
      expect(prompt.includes("security-reviewer")).toBe(!manual);
      if (manual) return;

      const executable = path.join(tmpDir, "record-review");
      const artifact = {
        version: 1,
        meta: { headSha: HEAD },
        reviewSummary: { body: "Review complete." },
        results: [
          {
            status: "approved",
            comment: {
              id: "f-change",
              title: "Change loses updates",
              body: "Concurrent updates overwrite each other.",
              severity: "P1",
              verification: "Traced both writes.",
              path: "a.ts",
              line: 1,
              side: "RIGHT",
              commit_id: HEAD,
            },
          },
          {
            status: "rejected",
            candidate: { path: "a.ts", severity: "P3" },
            reason: "below threshold",
          },
        ],
      };
      await writeFile(
        executable,
        `#!/bin/bash
set -eu
echo "$*" >> "$HOME/calls"
test "$1" = exec && test ! -e "$HOME/review final.json" || exit 1
echo '${JSON.stringify(artifact)}' > "$HOME/review final.json"
echo '{"type":"result","is_error":false,"session_id":"single-review","result":"ok"}'
`,
        { mode: 0o700 },
      );
      await writeFile(process.env.REVIEW_VALIDATED_PATH!, "stale");
      const child = Bun.spawn(
        [
          process.execPath,
          path.join(import.meta.dir, "../../base-action/src/index.ts"),
        ],
        {
          env: {
            HOME: tmpDir,
            PATH: process.env.PATH,
            FACTORY_API_KEY: "test",
            INPUT_PROMPT_FILE: promptFile,
            INPUT_PATH_TO_DROID_EXECUTABLE: executable,
            INPUT_DROID_ARGS: droidArgs,
            INPUT_SINGLE_PASS_OUTPUT: process.env.REVIEW_VALIDATED_PATH,
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [exit, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect({ exit, stderr }).toEqual({ exit: 0, stderr: "" });
      expect(stdout).toContain("single-review");
      expect(
        (await readFile(path.join(tmpDir, "calls"), "utf8")).trim().split("\n"),
      ).toHaveLength(1);
      expect(
        await Bun.file(
          path.join(tmpDir, "droid-prompts/review_candidates.json"),
        ).exists(),
      ).toBe(false);
      await writeFile(
        path.join(tmpDir, "droid-prompts/pr.diff"),
        "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -0,0 +1 @@\n+change\n",
      );
      process.env.REVIEW_SINGLE_PASS = "true";
      process.env.REVIEW_HEAD_SHA = HEAD;
      const reviews: unknown[] = [];
      if (!isEntityContext(context)) throw new Error("Expected PR context");
      const posted = await publishReview({
        context,
        client: {
          rest: {
            pulls: {
              createReview: async (review) => {
                reviews.push(review);
                return { data: { id: 42 } };
              },
            },
          },
        },
      });
      expect(posted).toMatchObject({ posted: 1, approved: 1, rejected: 1 });
      expect(reviews).toHaveLength(1);
      expect(reviews[0]).toMatchObject({
        commit_id: HEAD,
        comments: [
          {
            path: "a.ts",
            line: 1,
            body: expect.stringContaining("droid-finding:v1"),
          },
        ],
      });
    },
  );

  it.each([
    ["existing override", '--settings "/tmp/other.json"', pilotSkill, false],
    ["inline override", "--settings=other.json", pilotSkill, false],
    ["missing pin", "", null, true],
    ["unrecognized sections", "", "not a skill", true],
  ] as const)(
    "falls back before starting a review: %s",
    async (_name, args, skill, fetched) => {
      const { context, octokit, refs } = pilotSetup(false, skill);
      process.env.DROID_ARGS = args;
      await prepare({ context, octokit, githubToken: "token" });
      expect(refs).toHaveLength(fetched ? 1 : 0);
      expect(setOutputSpy).not.toHaveBeenCalledWith(
        "review_single_pass",
        "true",
      );
      expect(candidatesSessionTag()).toMatchObject({
        metadata: { pass: "candidates" },
      });
      expect(mcpSpy).toHaveBeenCalled();
    },
  );

  it("does not use the pilot on another repository, even with a revision present", async () => {
    const { context, octokit, refs } = pilotSetup();
    context.repository = {
      owner: "other",
      repo: "factory-mono",
      full_name: "other/factory-mono",
    };
    process.env.GITHUB_REPOSITORY = context.repository.full_name;
    await prepare({ context, octokit, githubToken: "token" });
    expect(refs).toEqual([]);
    expect(candidatesSessionTag()).toMatchObject({
      metadata: { pass: "candidates" },
    });
  });

  it("prepares review flow end-to-end", async () => {
    const context = createMockContext({
      eventName: "issue_comment",
      isPR: true,
      actor: "human-reviewer",
      entityNumber: 7,
      repository: {
        owner: "test-owner",
        repo: "test-repo",
        full_name: "test-owner/test-repo",
      },
      payload: {
        comment: {
          id: 888,
          body: "@droid review",
          user: { login: "human-reviewer" },
          created_at: "2024-02-02T00:00:00Z",
        },
        issue: {
          number: 7,
          pull_request: {},
        },
      } as any,
    });

    const octokit = {
      rest: {
        issues: {
          listComments: () => Promise.resolve({ data: [] }),
        },
        pulls: {
          listReviewComments: () => Promise.resolve({ data: [] }),
        },
      },
      graphql: () =>
        Promise.resolve({
          repository: {
            pullRequest: {
              baseRefName: "main",
              headRefName: "feature/review",
              headRefOid: "def456",
            },
          },
        }),
    } as any;

    graphqlSpy = spyOn(octokit, "graphql").mockResolvedValue({
      repository: {
        pullRequest: {
          baseRefName: "main",
          headRefName: "feature/review",
          headRefOid: "def456",
        },
      },
    });

    const result = await prepareTagExecution({
      context,
      octokit,
      githubToken: "token",
    });

    expect(result.skipped).toBeFalsy();
    expect(result.branchInfo.baseBranch).toBe("main");
    expect(result.branchInfo.currentBranch).toBe("feature/review");
    expect(promptSpy).toHaveBeenCalled();
    expect(process.env.DROID_EXEC_RUN_TYPE).toBe(DroidRunType.Review);
    expect(exportVarSpy).not.toHaveBeenCalledWith(
      "DROID_EXEC_RUN_TYPE",
      DroidRunType.Review,
    );
    expectStickyLifecycle(context);

    // Verify output flags were set correctly for code review only
    const runCodeReviewCall = setOutputSpy.mock.calls.find(
      (call: unknown[]) => call[0] === "run_code_review",
    ) as [string, string] | undefined;
    const runSecurityReviewCall = setOutputSpy.mock.calls.find(
      (call: unknown[]) => call[0] === "run_security_review",
    ) as [string, string] | undefined;

    expect(runCodeReviewCall?.[1]).toBe("true");
    expect(runSecurityReviewCall?.[1]).toBe("false");
  });

  it("uses the default run type for a bare @droid command", async () => {
    const context = createMockContext({
      eventName: "issue_comment",
      isPR: true,
      payload: {
        comment: {
          id: 888,
          body: "@droid",
          user: { login: "human-reviewer" },
          created_at: "2024-02-02T00:00:00Z",
        },
        issue: {
          number: 7,
          pull_request: {},
        },
      } as any,
    });
    const octokit = createAutomaticReviewOctokit(false);

    const result = await prepareTagExecution({
      context,
      octokit,
      githubToken: "token",
    });

    expect(result.skipped).toBeFalsy();
    expect(process.env.DROID_EXEC_RUN_TYPE).toBe(DroidRunType.Default);
    expect(exportVarSpy).not.toHaveBeenCalledWith(
      "DROID_EXEC_RUN_TYPE",
      DroidRunType.Default,
    );
    expectStickyLifecycle(context);
    expect(mcpSpy).toHaveBeenCalledWith(
      expect.objectContaining({ runType: DroidRunType.Default }),
    );
  });

  it("keeps the run type null when no command is parsed", async () => {
    const context = createMockContext({
      eventName: "issue_comment",
      isPR: true,
      inputs: {
        triggerPhrase: "/droid",
      },
      payload: {
        comment: {
          id: 888,
          body: "/droid",
          user: { login: "human-reviewer" },
          created_at: "2024-02-02T00:00:00Z",
        },
        issue: {
          number: 7,
          pull_request: {},
        },
      } as any,
    });
    const octokit = createAutomaticReviewOctokit(false);

    const result = await prepareTagExecution({
      context,
      octokit,
      githubToken: "token",
    });

    expect(result.skipped).toBeFalsy();
    expect(exportVarSpy).not.toHaveBeenCalledWith(
      "DROID_EXEC_RUN_TYPE",
      expect.anything(),
    );
    expectStickyLifecycle(context);
    expect(mcpSpy).toHaveBeenCalledWith(
      expect.objectContaining({ runType: null }),
    );
  });

  it("sets security flag only for @droid security", async () => {
    const context = createMockContext({
      eventName: "issue_comment",
      isPR: true,
      actor: "human-reviewer",
      entityNumber: 7,
      repository: {
        owner: "test-owner",
        repo: "test-repo",
        full_name: "test-owner/test-repo",
      },
      payload: {
        comment: {
          id: 888,
          body: "@droid security",
          user: { login: "human-reviewer" },
          created_at: "2024-02-02T00:00:00Z",
        },
        issue: {
          number: 7,
          pull_request: {},
        },
      } as any,
    });

    const octokit = {
      rest: {},
      graphql: () =>
        Promise.resolve({
          repository: {
            pullRequest: {
              baseRefName: "main",
              headRefName: "feature/security",
              headRefOid: "abc123",
            },
          },
        }),
    } as any;

    graphqlSpy = spyOn(octokit, "graphql").mockResolvedValue({
      repository: {
        pullRequest: {
          baseRefName: "main",
          headRefName: "feature/security",
          headRefOid: "abc123",
        },
      },
    });

    const result = await prepareTagExecution({
      context,
      octokit,
      githubToken: "token",
    });

    expect(result.skipped).toBeFalsy();
    expect(result.branchInfo.baseBranch).toBe("main");
    expect(result.branchInfo.currentBranch).toBe("feature/security");
    expect(promptSpy).toHaveBeenCalled();
    expect(process.env.DROID_EXEC_RUN_TYPE).toBe(DroidRunType.SecurityReview);
    expect(exportVarSpy).not.toHaveBeenCalledWith(
      "DROID_EXEC_RUN_TYPE",
      DroidRunType.SecurityReview,
    );
    expectStickyLifecycle(context, true);

    const runCodeReviewCall = setOutputSpy.mock.calls.find(
      (call: unknown[]) => call[0] === "run_code_review",
    ) as [string, string] | undefined;
    const runSecurityReviewCall = setOutputSpy.mock.calls.find(
      (call: unknown[]) => call[0] === "run_security_review",
    ) as [string, string] | undefined;

    // Standalone security now uses two-pass pipeline (candidates + validator)
    expect(runCodeReviewCall?.[1]).toBe("true");
    expect(runSecurityReviewCall?.[1]).toBe("true");
  });

  for (const { name, input } of [
    { name: "explicitly false", input: "false" },
  ]) {
    it(`keeps automatic security off when its input is ${name}`, async () => {
      const context = createAutomaticReviewContext(true, input);
      const octokit = createAutomaticReviewOctokit(false);

      const result = await prepareTagExecution({
        context,
        octokit,
        githubToken: "token",
      });

      expect(result.skipped).toBeFalsy();
      expectStickyLifecycle(context);
      expect(setOutputSpy).toHaveBeenCalledWith("run_code_review", "true");
      expect(setOutputSpy).toHaveBeenCalledWith("run_security_review", "false");
      expect(setOutputSpy).not.toHaveBeenCalledWith(
        "install_security_skills",
        "true",
      );
      expect(exportVarSpy).not.toHaveBeenCalledWith(
        "SECURITY_REVIEW_ENABLED",
        "true",
      );
      expect(candidatesSessionTag()).toEqual({
        name: "code-review",
        metadata: expect.objectContaining({
          pass: "candidates",
          reviewType: "code",
          securityReview: "false",
        }),
      });
    });
  }

  it.each([1, 2])(
    "renders the skipped lifecycle when the security review receipt is on page %i",
    async (page) => {
      const context = createAutomaticReviewContext(false, "true");
      const octokit = createAutomaticReviewOctokit(
        true,
        undefined,
        undefined,
        page,
      );

      const result = await prepareTagExecution({
        context,
        octokit,
        githubToken: "token",
      });

      expect(result.skipped).toBe(true);
      expect(result.reason).toBe("Security review already exists on this PR.");
      expect(
        stickyBodies.some(
          (body) =>
            body.includes(SUMMARY_MARKER) && body.includes("[!IMPORTANT]"),
        ),
      ).toBe(true);
      expect(promptSpy).not.toHaveBeenCalled();
      expect(createCommentSpy).not.toHaveBeenCalled();
      expect(setOutputSpy).toHaveBeenCalledWith("run_code_review", "false");
      expect(setOutputSpy).toHaveBeenCalledWith("run_security_review", "false");
    },
  );

  it("does not let Claude's security summary suppress Droid's review", async () => {
    const context = createAutomaticReviewContext(false, "true");
    const octokit = createAutomaticReviewOctokit(true, 209825114);

    const result = await prepareTagExecution({
      context,
      octokit,
      githubToken: "token",
    });

    expect(result.skipped).toBeFalsy();
    expectStickyLifecycle(context, true);
    expect(setOutputSpy).toHaveBeenCalledWith("run_security_review", "true");
  });

  it.each([
    ["display-only", "## Security Review Summary"],
    ["stale", securityReceipt(OLD)],
    ["quoted", `\`\`\`md\n${securityReceipt()}\n\`\`\``],
    [
      "missing completion",
      `${SUMMARY_MARKER}\n${encodeReviewState({ head: HEAD, findings: [] })}`,
    ],
  ])("does not deduplicate a %s security receipt", async (_name, body) => {
    const context = createAutomaticReviewContext(false, "true");
    const octokit = createAutomaticReviewOctokit(true, 138933559, body);
    const result = await prepareTagExecution({
      context,
      octokit,
      githubToken: "token",
    });
    expect(result.skipped).toBeFalsy();
    expectStickyLifecycle(context, true);
    expect(setOutputSpy).toHaveBeenCalledWith("run_security_review", "true");
  });

  it.each([
    ["explicit true", "true"],
    ["omitted", undefined],
    ["empty", ""],
  ] as const)(
    "creates a review-only comment when security (%s) is deduplicated",
    async (_name, input) => {
      const context = createAutomaticReviewContext(true, input);
      const octokit = createAutomaticReviewOctokit(true);

      const result = await prepareTagExecution({
        context,
        octokit,
        githubToken: "token",
      });

      expect(result.skipped).toBeFalsy();
      expectStickyLifecycle(context);
      expect(setOutputSpy).toHaveBeenCalledWith("run_code_review", "true");
      expect(setOutputSpy).toHaveBeenCalledWith("run_security_review", "false");
      expect(exportVarSpy).not.toHaveBeenCalledWith(
        "SECURITY_REVIEW_ENABLED",
        "true",
      );
      expect(candidatesSessionTag()).toEqual({
        name: "code-review",
        metadata: expect.objectContaining({
          pass: "candidates",
          reviewType: "code",
          securityReview: "false",
        }),
      });
    },
  );

  it.each([
    ["explicit true", "true"],
    ["omitted", undefined],
    ["empty", ""],
  ] as const)(
    "creates a combined comment for automatic security (%s)",
    async (_name, input) => {
      const context = createAutomaticReviewContext(true, input);
      const octokit = createAutomaticReviewOctokit(false);

      const result = await prepareTagExecution({
        context,
        octokit,
        githubToken: "token",
      });

      expect(result.skipped).toBeFalsy();
      expectStickyLifecycle(context);
      expect(setOutputSpy).toHaveBeenCalledWith("run_code_review", "true");
      expect(setOutputSpy).toHaveBeenCalledWith("run_security_review", "true");
      expect(setOutputSpy).not.toHaveBeenCalledWith(
        "install_security_skills",
        "true",
      );
      expect(exportVarSpy).toHaveBeenCalledWith(
        "SECURITY_REVIEW_ENABLED",
        "true",
      );
      expect(candidatesSessionTag()).toEqual({
        name: "code-review",
        metadata: expect.objectContaining({
          pass: "candidates",
          reviewType: "code",
          securityReview: "true",
        }),
      });
    },
  );

  for (const manifest of ["action.yml", "prepare/action.yml"]) {
    it.each([
      ["inherited", undefined, false, true],
      ["empty", "", false, true],
      ["opted out", "false", false, false],
      ["explicitly enabled", "true", false, true],
      ["deduplicated", undefined, true, false],
    ] as const)(
      `runs ${manifest} inputs through preparation to the written prompt: %s`,
      async (_name, securityInput, hasSummary, expectedSecurity) => {
        const action = parse(
          readFileSync(path.join(import.meta.dir, "../..", manifest), "utf8"),
        );
        const context = createAutomaticReviewContext(
          true,
          securityInput ??
            action.inputs.automatic_security_review.default ??
            "",
        );
        const octokit = createAutomaticReviewOctokit(hasSummary);
        // Exercise the real prompt builder and filesystem. Only remote APIs,
        // checkout and MCP installation remain mocked by this suite.
        promptSpy.mockRestore();
        const logSpy = spyOn(console, "log").mockImplementation(() => {});
        try {
          expect(shouldTriggerTag(context)).toBe(true);
          const result = await prepare({
            context,
            octokit,
            githubToken: "token",
          });
          expect(result.skipped).toBeFalsy();
          expect(setOutputSpy).toHaveBeenCalledWith("run_code_review", "true");
          expect(setOutputSpy).toHaveBeenCalledWith(
            "run_security_review",
            String(expectedSecurity),
          );
          const prompt = await readFile(
            path.join(tmpDir, "droid-prompts/droid-prompt.txt"),
            "utf8",
          );
          expect(prompt).toContain("test-owner/test-repo");
          expect(prompt.includes("## Security Review (run concurrently)")).toBe(
            expectedSecurity,
          );
          expect(candidatesSessionTag()).toEqual({
            name: "code-review",
            metadata: expect.objectContaining({
              securityReview: String(expectedSecurity),
            }),
          });
        } finally {
          logSpy.mockRestore();
        }
      },
    );
  }

  it.each([
    ["@droid", DroidRunType.Default, "default", "run_code_review"],
    ["@droid review", DroidRunType.Review, "default", "run_code_review"],
    ["@droid fill", DroidRunType.Fill, "default", "droid_args"],
    [
      "@droid security",
      DroidRunType.SecurityReview,
      "security",
      "run_security_review",
    ],
  ] as const)(
    "does not hijack %s when both automatic inputs are omitted",
    async (body, runType, commentType, expectedOutput) => {
      createAutomaticReviewContext(false, undefined);
      delete process.env.AUTOMATIC_REVIEW;
      github.context.eventName = "issue_comment";
      github.context.payload = {
        repository: { name: "test-repo", owner: { login: "test-owner" } },
        issue: { number: 7, pull_request: {} },
        comment: { id: 888, body, user: { login: "human-reviewer" } },
      };
      const context = structuredClone(parseGitHubContext());
      // A prior security summary must not suppress a manual command.
      const octokit = createAutomaticReviewOctokit(true);
      promptSpy.mockRestore();
      const logSpy = spyOn(console, "log").mockImplementation(() => {});
      try {
        expect(shouldTriggerTag(context)).toBe(true);
        const result = await prepare({
          context,
          octokit,
          githubToken: "token",
        });
        expect(result.skipped).toBeFalsy();
        if (runType === DroidRunType.Fill) {
          expect(createCommentSpy).toHaveBeenCalledWith(
            octokit.rest,
            context,
            commentType,
            runType,
          );
        } else {
          expectStickyLifecycle(
            context,
            runType === DroidRunType.SecurityReview,
          );
        }
        expect(setOutputSpy).toHaveBeenCalledWith(
          expectedOutput,
          expect.any(String),
        );
        const prompt = await readFile(
          path.join(tmpDir, "droid-prompts/droid-prompt.txt"),
          "utf8",
        );
        expect(prompt).toContain("test-owner/test-repo");
        expect(prompt).not.toContain("## Security Review (run concurrently)");
        expect(prompt.includes("senior security engineer")).toBe(
          runType === DroidRunType.SecurityReview,
        );
      } finally {
        logSpy.mockRestore();
      }
    },
  );
});
