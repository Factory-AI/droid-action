import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as core from "@actions/core";
import * as github from "@actions/github";
import * as contextModule from "../../src/github/context";
import * as runtime from "../../src/prepare/review-runtime";
import * as token from "../../src/github/token";
import * as client from "../../src/github/api/client";
import * as permissions from "../../src/github/validation/permissions";
import * as actor from "../../src/github/validation/actor";
import * as reviewConfig from "../../src/prepare/review-config";
import * as tag from "../../src/tag";
import * as preparation from "../../src/prepare";
import * as collect from "../../src/entrypoints/collect-inputs";
import * as retry from "../../src/utils/retry";
import { run } from "../../src/entrypoints/prepare";
import {
  automaticReviewSkipReason,
  resolveReviewUxConfig,
} from "../../src/core/review/config";
import { isManualReviewRequest } from "../../src/github/utils/review-intent";
import type { GitHubContext } from "../../src/github/context";
import { createMockAutomationContext, createMockContext } from "../mockContext";

const ENV_KEYS = [
  "AUTOAPPROVE_STEPS_AVAILABLE",
  "AUTOMATIC_APPROVE",
  "RUN_MODE",
  "AUTOAPPROVE_PR_NUMBER",
  "AUTOAPPROVE_DRY_RUN",
  "ACTIONS_ID_TOKEN_REQUEST_URL",
  "SCOPE_APP_TOKEN",
  "OVERRIDE_GITHUB_TOKEN",
] as const;

// Read before any spy replaces them, for the tests that need the real ones.
const realSetupGitHubToken = token.setupGitHubToken;
const realParseGitHubContext = contextModule.parseGitHubContext;
const realShouldTriggerTag = tag.shouldTriggerTag;

const OFF_WARNING =
  "warning:Autoapprove is off in GitHub Actions:Autoapprove in GitHub Actions is off until the judge runs as a separate user: nothing is assessed, approved or dismissed, and no judge token is minted. The review is not affected.";
const OFF_REFUSAL =
  "; autoapprove refused: it is off in GitHub Actions until the judge runs as a separate user";

const COMMENT_ID = 4242;
const pullRequest = (action: string, draft = false) =>
  createMockContext({
    eventName: "pull_request",
    eventAction: action,
    isPR: true,
    entityNumber: 7,
    // A copy: prepare writes to its context's inputs.
    inputs: {},
    payload: {
      action,
      pull_request: { number: 7, draft, body: "" },
    } as any,
  });
const prComment = (body: string, action = "created") =>
  createMockContext({
    eventName: "issue_comment",
    eventAction: action,
    isPR: true,
    entityNumber: 7,
    inputs: {},
    payload: {
      action,
      issue: { number: 7, pull_request: { url: "https://example.test" } },
      comment: { id: COMMENT_ID, body, created_at: "2026-01-01T00:00:00Z" },
    } as any,
  });

describe("prepare's run plan", () => {
  let events: string[];
  let outputs: Record<string, string>;
  let frozen: Array<readonly string[] | undefined>;
  let reactions: unknown[];
  let comments: Array<{ issue_number: number; body: string }>;
  let context: GitHubContext;
  let reviewInputs: Record<string, string>;
  let hasWrite: boolean;
  let configFailure: Error | undefined;
  let preparedContext: GitHubContext | undefined;
  let saved: Record<string, string | undefined>;
  const spies: Array<{ mockRestore(): void }> = [];

  beforeEach(() => {
    events = [];
    outputs = {};
    frozen = [];
    reactions = [];
    comments = [];
    reviewInputs = {};
    hasWrite = true;
    configFailure = undefined;
    preparedContext = undefined;
    saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    for (const key of ENV_KEYS) delete process.env[key];
    process.env.AUTOAPPROVE_STEPS_AVAILABLE = "true";
    process.env.ACTIONS_ID_TOKEN_REQUEST_URL = "https://token.example.test";

    const octokit = {
      rest: {
        reactions: {
          createForIssueComment: async (request: unknown) => {
            events.push("reaction");
            reactions.push(request);
            return { status: 201, data: { id: 1 } };
          },
        },
        issues: {
          createComment: async (request: {
            issue_number: number;
            body: string;
          }) => {
            events.push("comment");
            comments.push(request);
            return { data: {} };
          },
        },
      },
    };
    spies.push(
      spyOn(collect, "collectActionInputsPresence").mockImplementation(
        () => {},
      ),
      spyOn(contextModule, "parseGitHubContext").mockImplementation(
        () => context,
      ),
      spyOn(runtime, "freezeReviewRuntime").mockImplementation(
        async (kinds?: readonly string[]) => {
          frozen.push(kinds);
          return {};
        },
      ),
      spyOn(token, "setupGitHubToken").mockImplementation(async () => {
        events.push("token");
        return "synthetic-token";
      }),
      spyOn(client, "createOctokit").mockImplementation(
        () => octokit as unknown as ReturnType<typeof client.createOctokit>,
      ),
      spyOn(permissions, "checkWritePermissions").mockImplementation(
        async () => {
          events.push("write");
          return hasWrite;
        },
      ),
      spyOn(actor, "checkHumanActor").mockImplementation(async () => {
        events.push("actor");
      }),
      spyOn(reviewConfig, "initializeReviewConfig").mockImplementation(
        async (target) => {
          events.push("config");
          if (configFailure) throw configFailure;
          target.inputs.reviewConfig = resolveReviewUxConfig({
            inputs: reviewInputs,
          });
          target.inputs.automaticReview =
            target.inputs.reviewConfig.automatic_review;
        },
      ),
      spyOn(tag, "shouldTriggerTag").mockImplementation(() => {
        events.push("trigger");
        return true;
      }),
      spyOn(preparation, "prepare").mockImplementation(async (options) => {
        events.push("tag");
        preparedContext = options.context;
        return { branchInfo: { baseBranch: "", currentBranch: "" } } as any;
      }),
      spyOn(core, "setOutput").mockImplementation((name, value) => {
        events.push(`output:${name}`);
        outputs[name] = String(value);
      }),
      spyOn(core, "error").mockImplementation((message, properties) => {
        events.push(`error:${properties?.title ?? ""}:${String(message)}`);
      }),
      spyOn(core, "warning").mockImplementation((message, properties) => {
        events.push(
          `warning:${properties?.title ? `${properties.title}:` : ""}${String(message)}`,
        );
      }),
      spyOn(core, "setFailed").mockImplementation((message) => {
        events.push(`failed:${String(message)}`);
      }),
      spyOn(core, "exportVariable").mockImplementation(() => {}),
      spyOn(process, "exit").mockImplementation((() => {
        events.push("exit");
      }) as never),
      spyOn(console, "log").mockImplementation(() => {}),
    );
  });

  afterEach(() => {
    while (spies.length) spies.pop()!.mockRestore();
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  const autoapproveKinds: readonly string[] = runtime.AUTOAPPROVE_RUNTIME_KINDS;
  const autoapproveFrozen = () =>
    frozen.some((kinds) =>
      (kinds ?? []).some((kind) => autoapproveKinds.includes(kind)),
    );
  const offWarnings = () =>
    events.filter((event) =>
      event.startsWith("warning:Autoapprove is off in GitHub Actions:"),
    );
  // Either signal would turn the job red.
  const jobFailed = () =>
    events.some(
      (event) =>
        event === "exit" ||
        event.startsWith("failed:") ||
        event.startsWith("error:"),
    );

  it("leaves a review-only install exactly as it was", async () => {
    context = pullRequest("synchronize");
    await run();
    expect(outputs).toMatchObject({
      run_review: "auto",
      run_autoapprove: "false",
      autoapprove_manual: "false",
      contains_trigger: "true",
    });
    expect(outputs.run_reason).not.toContain("refused");
    expect(autoapproveFrozen()).toBe(false);
    expect(offWarnings()).toHaveLength(0);
    expect(events).toContain("tag");
    expect(preparedContext?.inputs.autoapproveOff).toBeUndefined();
  });

  // The judge runs pull request code, and in GitHub Actions it would run in
  // the job that holds the credentials that report its verdict.
  it("assesses nothing for automatic_approve, says autoapprove is off in GitHub Actions, and still reviews", async () => {
    process.env.AUTOMATIC_APPROVE = "true";
    context = pullRequest("opened");
    await run();
    expect(outputs).toMatchObject({
      run_review: "auto",
      run_autoapprove: "false",
      autoapprove_manual: "false",
      run_capabilities: "review",
      contains_trigger: "true",
    });
    expect(outputs.run_reason).toBe(
      `auto, pull_request opened: review per config, then autoapprove${OFF_REFUSAL}`,
    );
    expect(offWarnings()).toEqual([OFF_WARNING]);
    expect(autoapproveFrozen()).toBe(false);
    expect(events).toContain("tag");
    expect(preparedContext?.inputs.autoapproveOff).toBe(true);
    expect(jobFailed()).toBe(false);
  });

  // The run plan takes only a pull request comment as a request, so tag mode
  // answers one in a review thread, and must know autoapprove is off.
  it("tells tag mode autoapprove is off for an @droid autoapprove in a review thread", async () => {
    process.env.AUTOMATIC_APPROVE = "true";
    context = createMockContext({
      eventName: "pull_request_review_comment",
      eventAction: "created",
      isPR: true,
      entityNumber: 7,
      inputs: {},
      payload: {
        action: "created",
        pull_request: { number: 7, body: "" },
        comment: { id: COMMENT_ID, body: "@droid autoapprove" },
      } as any,
    });
    await run();
    expect(outputs).toMatchObject({
      run_review: "auto",
      run_autoapprove: "false",
      contains_trigger: "true",
    });
    expect(offWarnings()).toEqual([OFF_WARNING]);
    expect(events).toContain("tag");
    expect(preparedContext?.inputs.autoapproveOff).toBe(true);
    expect(comments).toHaveLength(0);
  });

  it.each([
    ["run: autoapprove", { RUN_MODE: "autoapprove" }],
    [
      "automatic_approve with run: autoapprove",
      { AUTOMATIC_APPROVE: "true", RUN_MODE: "autoapprove" },
    ],
  ])(
    "runs nothing, and mints no token, for %s",
    async (_name, env: Record<string, string>) => {
      Object.assign(process.env, env);
      context = pullRequest("synchronize");
      await run();
      expect(outputs).toMatchObject({
        run_review: "off",
        run_autoapprove: "false",
        autoapprove_manual: "false",
        run_capabilities: "",
        contains_trigger: "false",
      });
      expect(outputs.run_reason).toBe(
        `run: autoapprove, pull_request synchronize: autoapprove only${OFF_REFUSAL}`,
      );
      expect(offWarnings()).toEqual([OFF_WARNING]);
      expect(events).not.toContain("token");
      expect(outputs.github_token).toBeUndefined();
      expect(events).not.toContain("trigger");
      expect(events).not.toContain("tag");
      expect(autoapproveFrozen()).toBe(false);
      expect(jobFailed()).toBe(false);
    },
  );

  it("leaves an @droid autoapprove comment to tag mode, and freezes nothing, where autoapprove is not opted in", async () => {
    context = prComment("@droid autoapprove");
    await run();
    expect(outputs).toMatchObject({
      run_review: "auto",
      run_autoapprove: "false",
      autoapprove_manual: "false",
      contains_trigger: "true",
    });
    expect(events).toContain("tag");
    expect(autoapproveFrozen()).toBe(false);
    expect(offWarnings()).toHaveLength(0);
    expect(reactions).toHaveLength(0);
    expect(comments).toHaveLength(0);
  });

  it("answers an @droid autoapprove comment, after the write and actor checks, that autoapprove in GitHub Actions is off", async () => {
    process.env.AUTOMATIC_APPROVE = "true";
    context = prComment("@droid autoapprove");
    await run();
    expect(outputs).toMatchObject({
      run_review: "off",
      run_autoapprove: "false",
      autoapprove_manual: "false",
      run_capabilities: "",
      contains_trigger: "false",
    });
    expect(outputs.run_reason).toBe(
      `@droid autoapprove comment: autoapprove only, as a manual request${OFF_REFUSAL}`,
    );
    expect(comments).toEqual([
      {
        owner: "test-owner",
        repo: "test-repo",
        issue_number: 7,
        body: "Autoapprove in GitHub Actions is off until the judge runs as a separate user, so nothing was assessed.",
      } as any,
    ]);
    expect(events.indexOf("write")).toBeGreaterThanOrEqual(0);
    expect(events.indexOf("write")).toBeLessThan(events.indexOf("comment"));
    expect(events.indexOf("actor")).toBeGreaterThanOrEqual(0);
    expect(events.indexOf("actor")).toBeLessThan(events.indexOf("comment"));
    expect(reactions).toHaveLength(0);
    expect(offWarnings()).toEqual([OFF_WARNING]);
    expect(autoapproveFrozen()).toBe(false);
    expect(events).not.toContain("trigger");
    expect(events).not.toContain("tag");
    expect(jobFailed()).toBe(false);
  });

  // The prepare sub-action hands off to the caller's steps and has no
  // autoapprove steps, so an autoapprove request there stays a tag-mode command.
  it("plans no assessment where the action has no autoapprove steps", async () => {
    delete process.env.AUTOAPPROVE_STEPS_AVAILABLE;
    process.env.AUTOMATIC_APPROVE = "true";
    process.env.AUTOAPPROVE_PR_NUMBER = "31";
    context = prComment("@droid autoapprove");
    await run();
    expect(outputs).toMatchObject({
      run_review: "auto",
      run_autoapprove: "false",
      contains_trigger: "true",
    });
    expect(events).toContain("tag");
    expect(autoapproveFrozen()).toBe(false);
    expect(offWarnings()).toHaveLength(0);
    expect(reactions).toHaveLength(0);
    expect(comments).toHaveLength(0);
  });

  it("answers nothing for a comment whose actor cannot write", async () => {
    hasWrite = false;
    process.env.AUTOMATIC_APPROVE = "true";
    context = prComment("@droid autoapprove");
    await run();
    expect(events).toContain("exit");
    expect(outputs.run_autoapprove).toBe("false");
    expect(outputs.autoapprove_manual).toBe("false");
    expect(reactions).toHaveLength(0);
    expect(comments).toHaveLength(0);
  });

  it("assesses nothing, answers nothing, and mints no token for a deleted @droid autoapprove comment", async () => {
    process.env.AUTOMATIC_APPROVE = "true";
    context = prComment("@droid autoapprove", "deleted");
    await run();
    expect(outputs).toMatchObject({
      run_review: "off",
      run_autoapprove: "false",
      autoapprove_manual: "false",
      contains_trigger: "false",
    });
    expect(events).not.toContain("token");
    expect(reactions).toHaveLength(0);
    expect(comments).toHaveLength(0);
    expect(events).not.toContain("tag");
  });

  it("answers nothing for a comment from a bot that is not allowed", async () => {
    spies.push(
      spyOn(actor, "checkHumanActor").mockImplementation(async () => {
        throw new Error("Workflow initiated by non-human actor");
      }),
    );
    process.env.AUTOMATIC_APPROVE = "true";
    context = prComment("@droid autoapprove");
    await run();
    expect(events).toContain("exit");
    expect(outputs.run_autoapprove).toBe("false");
    expect(reactions).toHaveLength(0);
    expect(comments).toHaveLength(0);
  });

  it("keeps run: all subject to the event allowlist and draft gate", async () => {
    process.env.RUN_MODE = "all";
    reviewInputs = { review_auto_triggers: "opened,reopened,ready_for_review" };
    context = pullRequest("synchronize");
    await run();
    expect(outputs).toMatchObject({
      run_review: "auto",
      run_autoapprove: "false",
      run_capabilities: "review",
    });
    expect(autoapproveFrozen()).toBe(false);
    const prepared = preparedContext!;
    const skip = (draft: boolean) =>
      automaticReviewSkipReason({
        config: prepared.inputs.reviewConfig!,
        draft,
        eventAction: prepared.eventAction,
        manual: isManualReviewRequest(prepared),
      });
    expect(skip(false)).toBe(
      "automatic reviews of new pushes are turned off for this repository",
    );
    expect(skip(true)).toContain("draft PR");
  });

  it.each([
    ["pull_request", "autoapprove, review"],
    ["pull_request_target", "all"],
    ["pull_request", "review"],
  ])(
    "enables automatic review on %s for run: %s without automatic_review",
    async (eventName, selector) => {
      process.env.RUN_MODE = selector;
      spies.push(
        spyOn(tag, "shouldTriggerTag").mockImplementation(realShouldTriggerTag),
      );
      const { eventName: original, payload } = github.context;
      try {
        github.context.eventName = eventName;
        github.context.payload = {
          repository: { name: "app", owner: { login: "acme" } },
          action: "synchronize",
          pull_request: { number: 7, body: "" },
        };
        context = realParseGitHubContext();
        await run();
      } finally {
        Object.assign(github.context, { eventName: original, payload });
      }
      const selected = selector !== "review";
      expect(outputs).toMatchObject({
        run_review: "auto",
        run_autoapprove: "false",
        run_capabilities: "review",
        contains_trigger: "true",
      });
      // The judge never runs with pull_request_target's secrets, whether or
      // not autoapprove is on.
      if (eventName === "pull_request_target")
        expect(outputs.run_reason).toContain(
          "autoapprove refused: it never runs on pull_request_target",
        );
      else if (selected) expect(outputs.run_reason).toContain(OFF_REFUSAL);
      expect(offWarnings()).toHaveLength(selected ? 1 : 0);
      expect(autoapproveFrozen()).toBe(false);
      expect(preparedContext?.inputs.automaticReview).toBe(true);
      expect(preparedContext?.inputs.automaticSecurityReview).toBe(false);
      expect(isManualReviewRequest(preparedContext!)).toBe(false);
    },
  );

  it.each(["@droid", "@droid review"])(
    "keeps %s comments manual with run: all",
    async (body) => {
      process.env.RUN_MODE = "all";
      context = prComment(body);
      await run();
      expect(outputs.run_review).toBe("manual");
      expect(outputs.run_autoapprove).toBe("false");
      expect(preparedContext?.inputs.automaticReview).toBe(false);
      expect(isManualReviewRequest(preparedContext!)).toBe(true);
    },
  );

  it("leaves automatic_review off for run: auto", async () => {
    process.env.AUTOMATIC_APPROVE = "true";
    spies.push(
      spyOn(tag, "shouldTriggerTag").mockImplementation(realShouldTriggerTag),
    );
    context = pullRequest("synchronize");
    await run();
    expect(outputs).toMatchObject({
      run_review: "auto",
      contains_trigger: "false",
    });
  });

  it("keeps run: auto's review subject to the allowlist", async () => {
    process.env.AUTOMATIC_APPROVE = "true";
    context = pullRequest("synchronize");
    await run();
    expect(outputs).toMatchObject({
      run_review: "auto",
      run_autoapprove: "false",
    });
    expect(isManualReviewRequest(preparedContext!)).toBe(false);
  });

  it("assesses nothing for a dispatch with autoapprove_pr_number, and mints no token", async () => {
    process.env.AUTOAPPROVE_PR_NUMBER = "31";
    context = createMockAutomationContext();
    await run();
    expect(outputs).toMatchObject({
      run_review: "off",
      run_autoapprove: "false",
      autoapprove_manual: "false",
      run_capabilities: "",
      contains_trigger: "false",
    });
    expect(outputs.run_reason).toBe(
      `workflow_dispatch with autoapprove_pr_number: autoapprove only, as a manual request${OFF_REFUSAL}`,
    );
    expect(offWarnings()).toEqual([OFF_WARNING]);
    expect(events).not.toContain("token");
    expect(events).not.toContain("write");
    expect(outputs.github_token).toBeUndefined();
    expect(autoapproveFrozen()).toBe(false);
    expect(jobFailed()).toBe(false);
  });

  it.each([
    ["a comment that asks for nothing", () => prComment("thanks"), {}],
    ["a dispatch", () => createMockAutomationContext(), {}],
    [
      "automatic_approve on a push",
      () => pullRequest("synchronize"),
      { AUTOMATIC_APPROVE: "true" },
    ],
    [
      "run: all on a push",
      () => pullRequest("synchronize"),
      { RUN_MODE: "all" },
    ],
    [
      "an @droid autoapprove comment",
      () => prComment("@droid autoapprove"),
      { AUTOMATIC_APPROVE: "true" },
    ],
    [
      "a dispatch with autoapprove_pr_number",
      () => createMockAutomationContext(),
      { AUTOAPPROVE_PR_NUMBER: "31" },
    ],
  ])(
    "freezes no autoapprove script for %s",
    async (_name, build: () => GitHubContext, env: Record<string, string>) => {
      Object.assign(process.env, env);
      context = build();
      await run();
      expect(frozen).toEqual([undefined, runtime.RUN_SUMMARY_RUNTIME_KINDS]);
    },
  );

  it.each(["both", "sometimes", "security", "auto,autoapprove"])(
    "fails prepare on an invalid run value %p even without automatic_approve",
    async (badRun) => {
      process.env.RUN_MODE = badRun;
      context = pullRequest("opened");
      await run();
      expect(events).toContain("exit");
      expect(outputs.prepare_error).toContain(
        "The run input must be auto, all, or a comma-separated list of review, autoapprove",
      );
      expect(outputs.run_autoapprove).toBeUndefined();
    },
  );

  it("ignores RUN_MODE and does not freeze run_summary when autoapprove steps are not available (prepare sub-action)", async () => {
    delete process.env.AUTOAPPROVE_STEPS_AVAILABLE;
    process.env.RUN_MODE = "both";
    context = pullRequest("opened");
    await run();
    expect(jobFailed()).toBe(false);
    expect(frozen).not.toContain(runtime.RUN_SUMMARY_RUNTIME_KINDS);
    expect(outputs).toMatchObject({
      run_review: "auto",
      run_autoapprove: "false",
      run_capabilities: "review",
      contains_trigger: "true",
    });
  });

  it("isolates optional run_summary freeze failures so mandatory review setup still succeeds", async () => {
    process.env.AUTOMATIC_APPROVE = "true";
    spies.push(
      spyOn(runtime, "freezeReviewRuntime").mockImplementation(
        async (kinds?: readonly string[]) => {
          frozen.push(kinds);
          if (kinds === runtime.RUN_SUMMARY_RUNTIME_KINDS) {
            throw new Error("synthetic summary build failure");
          }
          return {};
        },
      ),
    );
    context = pullRequest("opened");
    await run();
    expect(jobFailed()).toBe(false);
    expect(frozen).toEqual([undefined, runtime.RUN_SUMMARY_RUNTIME_KINDS]);
    expect(
      events.some((event) =>
        event.includes(
          "Could not freeze optional run_summary publisher (non-fatal): synthetic summary build failure",
        ),
      ),
    ).toBe(true);
    expect(outputs).toMatchObject({
      run_review: "auto",
      run_autoapprove: "false",
      run_capabilities: "review",
      contains_trigger: "true",
    });
    expect(events).toContain("tag");
  });

  describe("when the review's token cannot be minted", () => {
    // The real setup, which fails the step and exits. The process ends at
    // the first exit, so only what precedes it happened.
    const failTokenSetup = () =>
      spies.push(
        spyOn(token, "setupGitHubToken").mockImplementation(
          realSetupGitHubToken,
        ),
        spyOn(core, "getIDToken").mockRejectedValue(new Error("no OIDC")),
        spyOn(retry, "retryWithBackoff").mockImplementation(
          <T>(operation: () => Promise<T>) => operation(),
        ),
        spyOn(console, "error").mockImplementation(() => {}),
      );
    const beforeExit = () => events.slice(0, events.indexOf("exit"));

    it.each([
      ["a review-only install", {}],
      ["a workflow that asks for autoapprove", { AUTOMATIC_APPROVE: "true" }],
    ])(
      "fails %s the way it always has",
      async (_name, env: Record<string, string>) => {
        Object.assign(process.env, env);
        failTokenSetup();
        context = pullRequest("synchronize");
        await run();
        const failures = beforeExit().filter((event) =>
          event.startsWith("failed:"),
        );
        expect(failures).toHaveLength(1);
        expect(failures[0]).toMatch(/^failed:Failed to setup GitHub token: /);
        expect(beforeExit()).not.toContain("output:prepare_error");
        expect(beforeExit()).not.toContain("output:run_autoapprove");
      },
    );
  });

  it("publishes a plan that assesses nothing when prepare fails", async () => {
    process.env.AUTOMATIC_APPROVE = "true";
    configFailure = new Error("synthetic configuration failure");
    context = pullRequest("synchronize");
    await run();
    expect(events).toContain("exit");
    expect(outputs).toMatchObject({
      run_review: "auto",
      run_autoapprove: "false",
      autoapprove_manual: "false",
      prepare_error: "synthetic configuration failure",
    });
  });

  it("publishes a plan that assesses nothing after a failed write check", async () => {
    hasWrite = false;
    process.env.RUN_MODE = "all";
    context = pullRequest("synchronize");
    await run();
    expect(outputs).toMatchObject({
      run_autoapprove: "false",
      run_capabilities: "review",
      prepare_error_code: "permission_denied",
    });
    expect(events).not.toContain("tag");
  });
});
