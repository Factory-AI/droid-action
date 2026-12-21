import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import path from "node:path";
import os from "node:os";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { prepareTagExecution } from "../../src/tag";
import { prepareReviewValidatorMode } from "../../src/tag/commands/review-validator";
import { shouldTriggerTag } from "../../src/tag";
import { prepare } from "../../src/prepare";
import { freezeReviewCli } from "../../src/entrypoints/freeze-review-cli";
import { createMockContext as sharedMockContext } from "../mockContext";
import * as createInitial from "../../src/github/operations/comments/create-initial";
import * as mcpInstaller from "../../src/mcp/install-mcp-server";
import * as actorValidation from "../../src/github/validation/actor";
import * as promptModule from "../../src/create-prompt";
import * as reviewArtifactsModule from "../../src/github/data/review-artifacts";
import * as core from "@actions/core";
import * as github from "@actions/github";
import * as childProcess from "node:child_process";
import { parseGitHubContext } from "../../src/github/context";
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
        "REASONING_EFFORT",
        "ALLOWED_TOOLS",
        "DISALLOWED_TOOLS",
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
    expect(
      Object.fromEntries(setOutputSpy.mock.calls).review_single_pass_ready,
    ).toBeUndefined();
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

  it("does not let another Droid App's security summary suppress this run's review", async () => {
    process.env.DROID_BOT_LOGIN = "factory-droid-dev[bot]";
    const context = createAutomaticReviewContext(false, "true");
    const octokit = createAutomaticReviewOctokit(true);

    const result = await prepareTagExecution({
      context,
      octokit,
      githubToken: "token",
    });

    expect(result.skipped).toBeFalsy();
    expect(setOutputSpy).toHaveBeenCalledWith("run_security_review", "true");
  });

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

  it("keeps full and candidates SDK inputs aligned with the prepared review", async () => {
    process.env.DROID_ARGS = "--output-format json --wrapper-option custom";
    process.env.REVIEW_MODEL = "custom:review-0";
    process.env.REASONING_EFFORT = "max";
    await prepare({
      context: createAutomaticReviewContext(true, "true"),
      octokit: createAutomaticReviewOctokit(false),
      githubToken: "token",
    });
    const prepared = Object.fromEntries(setOutputSpy.mock.calls);
    for (const pass of ["full", "candidates"]) {
      const single = pass === "full";
      const args = single ? prepared.droid_args_single : prepared.droid_args;
      const input = JSON.parse(
        (single ? prepared.review_pass_single : prepared.review_pass) || "null",
      );
      expect(input).toEqual({
        pass,
        model: "custom:review-0",
        reasoningEffort: "max",
        tools: args.match(/--enabled-tools "([^"]+)"/)[1].split(","),
        tag: parseSessionTagFromDroidArgs(args),
        extraArgs: single ? "--wrapper-option custom" : process.env.DROID_ARGS,
      });
    }
  });

  it.each([DroidRunType.Review, DroidRunType.SecurityReview])(
    "preserves the validator tool ceiling and selects the SDK only for code: %s",
    async (runType) => {
      process.env.DROID_ARGS =
        "--enabled-tools Task --append-system-prompt extra";
      await prepareReviewValidatorMode({
        context: createAutomaticReviewContext(true, "false"),
        octokit: createAutomaticReviewOctokit(false),
        githubToken: "token",
        trackingCommentId: 202,
        runType,
      });
      const prepared = Object.fromEntries(setOutputSpy.mock.calls);
      expect(prepared.droid_args).not.toContain("Task");
      if (runType === DroidRunType.SecurityReview) {
        expect(prepared.review_pass).toBeUndefined();
        return;
      }
      expect(JSON.parse(prepared.review_pass)).toMatchObject({
        pass: "validator",
        tag: parseSessionTagFromDroidArgs(prepared.droid_args),
        tools: [
          "Read",
          "Grep",
          "Glob",
          "LS",
          "Execute",
          "ApplyPatch",
          "Create",
          "Edit",
          "Skill",
        ],
        extraArgs: "--append-system-prompt extra",
      });
    },
  );

  it("gates review publication on the pass that writes validated output", () => {
    const action = parse(
      readFileSync(path.join(import.meta.dir, "../../action.yml"), "utf8"),
    );
    const post = action.runs.steps.find(
      (step: { id?: string }) => step.id === "post_review",
    );
    expect(post.if).toBe(
      "steps.prepare.outputs.command_mode == '' && steps.prepare.outputs.contains_trigger == 'true' && steps.prepare.outputs.steward_skipped != 'true' && steps.prepare.outputs.run_code_review == 'true' && ((steps.review_cli.outputs.review_single_pass == 'true' && steps.droid.outputs.conclusion == 'success') || (steps.review_cli.outputs.review_single_pass != 'true' && steps.prepare_validator.outputs.validator_should_run != 'false' && steps.droid_validator.outputs.conclusion == 'success'))",
    );
  });

  it.each([
    // A failed terminal event overrides exit zero only for single-pass.
    ["candidates", true, 0, 0],
    ["candidates", true, 1, 1],
    ["full", true, 0, 1],
    ["full", true, 1, 1],
    ["full", false, 0, 0],
  ] as const)(
    "runs prepared %s through the direct base action (terminal error %p, exit %i)",
    async (pass, failed, exit, expected) => {
      process.env.DROID_ARGS =
        '--wrapper-option "two words" --wrapper-option second';
      promptSpy.mockRestore();
      const logSpy = spyOn(console, "log").mockImplementation(() => {});
      try {
        const result = await prepare({
          context: createAutomaticReviewContext(true, "false"),
          octokit: createAutomaticReviewOctokit(false),
          githubToken: "token",
        });
        expect(result.skipped).toBeFalsy();
      } finally {
        logSpy.mockRestore();
      }
      const prepared = Object.fromEntries(setOutputSpy.mock.calls);
      const wrapper = path.join(tmpDir, "custom droid");
      const terminal = JSON.stringify({
        type: "result",
        session_id: "fixture-session",
        is_error: failed,
        ...(failed && { error_code: "usage_limit", result: "quota exhausted" }),
      });
      await writeFile(
        wrapper,
        `#!/bin/sh
${pass === "full" ? 'if [ "$1" = --version ]; then echo 1.36.0; exit 0; fi' : ""}
test "$1" = exec || exit 2
printf '%s\\n' "$@" >> "$0.args"
env | cut -d= -f1 > "$0.names"
test ! -f droid-prompts/review_validated.json || echo stale >> "$0.args"
printf '%s\\n' "$FACTORY_API_KEY" >&2
printf '%s\\n' '${terminal}'
exit ${exit}
`,
        { mode: 0o755 },
      );
      // An exec-only wrapper cannot advertise support for single-pass review.
      const frozen = await freezeReviewCli(wrapper, {
        singlePassReady: prepared.review_single_pass_ready === "true",
      });
      const single = frozen.review_single_pass === "true";
      expect(single).toBe(pass === "full");
      expect(frozen.review_cli_version).toBe(single ? "1.36.0" : "");
      const prompts = path.join(tmpDir, "droid-prompts");
      const prompt = path.join(
        prompts,
        single ? "droid-prompt-single.txt" : "droid-prompt.txt",
      );
      const output = path.join(prompts, "review_validated.json");
      const outputs = path.join(tmpDir, "outputs");
      await writeFile(outputs, "");
      if (single) await writeFile(output, "stale");
      const secret = "synthetic-factory-value";
      const child = Bun.spawnSync(
        [
          process.execPath,
          path.resolve(import.meta.dir, "../../base-action/src/index.ts"),
        ],
        {
          cwd: tmpDir,
          stderr: "pipe",
          env: {
            HOME: tmpDir,
            PATH: "/usr/bin:/bin",
            FACTORY_API_KEY: secret,
            INPUT_DROID_ARGS: single
              ? prepared.droid_args_single
              : prepared.droid_args,
            INPUT_PROMPT_FILE: prompt,
            INPUT_PATH_TO_DROID_EXECUTABLE: single
              ? frozen.review_cli_path
              : wrapper,
            INPUT_SINGLE_PASS_OUTPUT: single ? output : "",
            INPUT_MCP_TOOLS: '{"mcpServers":{}}',
            ACTIONS_ID_TOKEN_REQUEST_TOKEN: "synthetic",
            ACTIONS_RUNTIME_TOKEN: "synthetic",
            WORKFLOW_GITHUB_TOKEN: "synthetic",
            OVERRIDE_GITHUB_TOKEN: "synthetic",
            DEFAULT_WORKFLOW_TOKEN: "synthetic",
            COMMAND_TOKEN: "synthetic",
            GITHUB_OUTPUT: outputs,
          },
        },
      );
      const argv = (await readFile(wrapper + ".args", "utf8"))
        .trim()
        .split("\n");
      expect(argv[0]).toBe("exec");
      expect(argv.filter((arg) => arg === "exec")).toHaveLength(1);
      expect(argv).not.toContain("stale");
      expect(argv.slice(-6)).toEqual([
        "--wrapper-option",
        "two words",
        "--wrapper-option",
        "second",
        "-f",
        prompt,
      ]);
      expect(JSON.parse(argv[argv.indexOf("--tag") + 1]!).metadata.pass).toBe(
        pass,
      );
      expect(await readFile(wrapper + ".names", "utf8")).not.toMatch(
        /^(INPUT_|COMMAND_|ACTIONS_|GITHUB_OUTPUT|WORKFLOW_GITHUB_TOKEN|OVERRIDE_GITHUB_TOKEN|DEFAULT_WORKFLOW_TOKEN)/m,
      );
      expect(child.stderr.toString()).toContain("[REDACTED]");
      expect(child.stdout.toString()).toContain(
        "Detected Droid session: fixture-session",
      );
      const reported = await readFile(outputs, "utf8");
      expect(
        child.stdout.toString() + child.stderr.toString() + reported,
      ).not.toContain(secret);
      expect(child.exitCode).toBe(expected);
      expect(reported).toMatch(
        expected ? /conclusion<<.*\nfailure\n/ : /conclusion<<.*\nsuccess\n/,
      );
      if (expected) expect(reported).toMatch(/error_code<<.*\nusage_limit\n/);
      else expect(reported).not.toContain("error_code<<");
      if (single) expect(await Bun.file(output).exists()).toBe(false);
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
