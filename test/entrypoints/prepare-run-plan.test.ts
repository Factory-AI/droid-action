import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as core from "@actions/core";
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
import { WORKFLOW_DIFFERS_WARNING_TITLE } from "../../src/prepare/autoapprove-run";
import type { GitHubContext } from "../../src/github/context";
import { createMockAutomationContext, createMockContext } from "../mockContext";

const ENV_KEYS = [
  "AUTOAPPROVE_STEPS_AVAILABLE",
  "RISK_STEPS_AVAILABLE",
  "AUTOMATIC_APPROVE",
  "AUTOMATIC_RISK_ASSESSMENT",
  "RISK_ASSESSMENT",
  "RUN_MODE",
  "AUTOAPPROVE_PR_NUMBER",
  "RISK_PR_NUMBER",
  "AUTOAPPROVE_DRY_RUN",
  "RISK_DRY_RUN",
  "ALL_INPUTS",
  "ACTIONS_ID_TOKEN_REQUEST_URL",
  "SCOPE_APP_TOKEN",
  "OVERRIDE_GITHUB_TOKEN",
] as const;

// Read before any spy replaces them, for the tests that need the real ones.
const realSetupGitHubToken = token.setupGitHubToken;
const realShouldTriggerTag = tag.shouldTriggerTag;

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
      spyOn(token, "setupGitHubToken").mockResolvedValue("synthetic-token"),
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

  const autoapproveFrozen = () =>
    frozen.some((kinds) => kinds === runtime.AUTOAPPROVE_RUNTIME_KINDS);

  it("leaves a review-only install exactly as it was", async () => {
    context = pullRequest("synchronize");
    await run();
    expect(outputs).toMatchObject({
      run_review: "auto",
      run_autoapprove: "false",
      autoapprove_manual: "false",
      contains_trigger: "true",
    });
    expect(autoapproveFrozen()).toBe(false);
    expect(events).toContain("tag");
  });

  it("exits before tag setup with contains_trigger=false when the plan turns the review off", async () => {
    process.env.AUTOMATIC_APPROVE = "true";
    process.env.RUN_MODE = "autoapprove";
    context = pullRequest("synchronize");
    await run();
    expect(outputs).toMatchObject({
      run_review: "off",
      run_autoapprove: "true",
      autoapprove_manual: "false",
      contains_trigger: "false",
    });
    expect(outputs.run_reason).toContain("run: autoapprove");
    expect(events).not.toContain("trigger");
    expect(events).not.toContain("tag");
    expect(autoapproveFrozen()).toBe(true);
  });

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
    expect(reactions).toHaveLength(0);
  });

  it("checks a comment's actor for write access before it plans a manual assessment", async () => {
    process.env.AUTOMATIC_APPROVE = "true";
    context = prComment("@droid autoapprove");
    await run();
    expect(outputs).toMatchObject({
      run_review: "off",
      run_autoapprove: "true",
      autoapprove_manual: "true",
      contains_trigger: "false",
    });
    expect(events.indexOf("write")).toBeGreaterThanOrEqual(0);
    expect(events.indexOf("write")).toBeLessThan(
      events.indexOf("output:run_autoapprove"),
    );
    expect(events.indexOf("actor")).toBeLessThan(
      events.indexOf("output:run_autoapprove"),
    );
    expect(reactions).toEqual([
      {
        owner: "test-owner",
        repo: "test-repo",
        comment_id: COMMENT_ID,
        content: "eyes",
      },
    ]);
    expect(events).not.toContain("trigger");
    expect(events).not.toContain("tag");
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
    expect(reactions).toHaveLength(0);
  });

  it("assesses nothing for a comment whose actor cannot write", async () => {
    hasWrite = false;
    process.env.AUTOMATIC_APPROVE = "true";
    context = prComment("@droid autoapprove");
    await run();
    expect(events).toContain("exit");
    expect(outputs.run_autoapprove).toBe("false");
    expect(outputs.autoapprove_manual).toBe("false");
    expect(reactions).toHaveLength(0);
  });

  it("assesses nothing, and answers nothing, for a deleted @droid autoapprove comment", async () => {
    process.env.AUTOMATIC_APPROVE = "true";
    context = prComment("@droid autoapprove", "deleted");
    await run();
    expect(outputs).toMatchObject({
      run_review: "off",
      run_autoapprove: "false",
      autoapprove_manual: "false",
      contains_trigger: "false",
    });
    expect(reactions).toHaveLength(0);
    expect(comments).toHaveLength(0);
    expect(events).not.toContain("tag");
  });

  it("assesses nothing for a comment from a bot that is not allowed", async () => {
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
  });

  it("reviews as a manual request with run: all, past the event allowlist", async () => {
    process.env.RUN_MODE = "all";
    reviewInputs = { review_auto_triggers: "opened,reopened,ready_for_review" };
    context = pullRequest("synchronize");
    await run();
    expect(outputs).toMatchObject({
      run_review: "manual",
      run_autoapprove: "true",
      run_capabilities: "review,autoapprove",
    });
    expect(autoapproveFrozen()).toBe(true);
    const prepared = preparedContext!;
    const skip = (manual: boolean) =>
      automaticReviewSkipReason({
        config: prepared.inputs.reviewConfig!,
        draft: false,
        eventAction: prepared.eventAction,
        manual,
      });
    expect(skip(false)).toBe(
      "automatic reviews of new pushes are turned off for this repository",
    );
    expect(skip(isManualReviewRequest(prepared))).toBeNull();
  });

  it("reviews a push with run: review,autoapprove where automatic_review and automatic_approve are off", async () => {
    process.env.RUN_MODE = "autoapprove, review";
    spies.push(
      spyOn(tag, "shouldTriggerTag").mockImplementation(realShouldTriggerTag),
    );
    context = pullRequest("synchronize");
    await run();
    expect(outputs).toMatchObject({
      run_review: "manual",
      run_autoapprove: "true",
      run_capabilities: "review,autoapprove",
      contains_trigger: "true",
    });
    expect(autoapproveFrozen()).toBe(true);
    expect(preparedContext?.inputs.automaticReview).toBe(true);
    expect(preparedContext?.inputs.automaticSecurityReview).toBe(false);
    expect(isManualReviewRequest(preparedContext!)).toBe(true);
  });

  it("implies autoapprove enablement and freezes autoapprove runtime for run: autoapprove without automatic_approve", async () => {
    process.env.RUN_MODE = "autoapprove";
    context = pullRequest("opened");
    await run();
    expect(outputs).toMatchObject({
      run_review: "off",
      run_autoapprove: "true",
      run_capabilities: "autoapprove",
      contains_trigger: "false",
    });
    expect(autoapproveFrozen()).toBe(true);
  });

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
      run_autoapprove: "true",
    });
    expect(isManualReviewRequest(preparedContext!)).toBe(false);
  });

  // Either signal would turn the job red.
  const jobFailed = () =>
    events.some(
      (event) =>
        event === "exit" ||
        event.startsWith("failed:") ||
        event.startsWith("error:"),
    );

  it("skips the assessment with a warning, and still reviews, when the job cannot mint an OIDC token", async () => {
    delete process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
    process.env.AUTOMATIC_APPROVE = "true";
    context = pullRequest("opened");
    await run();
    expect(outputs).toMatchObject({
      run_review: "auto",
      run_autoapprove: "false",
      autoapprove_manual: "false",
      contains_trigger: "true",
    });
    expect(
      events.some((event) =>
        event.startsWith("warning:Autoapprove skipped: needs id-token: write:"),
      ),
    ).toBe(true);
    expect(events).toContain("trigger");
    expect(events).toContain("tag");
    expect(jobFailed()).toBe(false);
    expect(comments).toHaveLength(0);
  });

  it("answers an @droid autoapprove comment that cannot start for lack of an OIDC token", async () => {
    delete process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
    process.env.AUTOMATIC_APPROVE = "true";
    context = prComment("@droid autoapprove");
    await run();
    expect(outputs).toMatchObject({
      run_autoapprove: "false",
      autoapprove_manual: "false",
      contains_trigger: "false",
    });
    expect(comments).toEqual([
      {
        owner: "test-owner",
        repo: "test-repo",
        issue_number: 7,
        body: "Autoapprove couldn't start: the workflow job needs `permissions: id-token: write`.",
      } as any,
    ]);
    expect(reactions).toHaveLength(0);
    expect(jobFailed()).toBe(false);
  });

  // The judge runs pull request code, so it only ever gets a minted
  // read-only token, which needs OIDC.
  it("skips a dry run too when the job cannot mint an OIDC token", async () => {
    delete process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
    process.env.AUTOMATIC_APPROVE = "true";
    process.env.AUTOAPPROVE_DRY_RUN = "true";
    context = pullRequest("opened");
    await run();
    expect(outputs.run_autoapprove).toBe("false");
    expect(events.some((event) => event.includes("id-token"))).toBe(true);
    expect(jobFailed()).toBe(false);
  });

  it.each([
    ["a comment", () => prComment("thanks")],
    ["a dispatch", () => createMockAutomationContext()],
  ])(
    "freezes no autoapprove script for %s that asks for no assessment, without automatic_approve",
    async (_name, build) => {
      context = build();
      await run();
      expect(autoapproveFrozen()).toBe(false);
      expect(frozen).toEqual([undefined, runtime.RUN_SUMMARY_RUNTIME_KINDS]);
    },
  );

  it("assesses a dispatch with autoapprove_pr_number as a manual request", async () => {
    process.env.AUTOAPPROVE_PR_NUMBER = "31";
    context = createMockAutomationContext();
    await run();
    expect(outputs).toMatchObject({
      run_review: "off",
      run_autoapprove: "true",
      autoapprove_manual: "true",
      contains_trigger: "false",
    });
    expect(autoapproveFrozen()).toBe(true);
    expect(events).not.toContain("write");
  });

  // The autoapprove steps mint the judge's token themselves.
  it("mints no review token for a dispatch's autoapprove request", async () => {
    process.env.AUTOAPPROVE_PR_NUMBER = "31";
    const setup = spyOn(token, "setupGitHubToken").mockRejectedValue(
      new Error("Could not fetch an OIDC token"),
    );
    spies.push(setup);
    context = createMockAutomationContext();
    await run();
    expect(setup).not.toHaveBeenCalled();
    expect(outputs).toMatchObject({
      run_review: "off",
      run_autoapprove: "true",
      autoapprove_manual: "true",
      contains_trigger: "false",
    });
    expect(outputs.github_token).toBeUndefined();
    expect(jobFailed()).toBe(false);
  });

  describe("deprecated risk aliases", () => {
    it("reads the deprecated risk_assessment as automatic_approve, with a warning", async () => {
      process.env.RISK_ASSESSMENT = "true";
      context = pullRequest("opened");
      await run();
      expect(outputs.run_autoapprove).toBe("true");
      expect(events).toContain(
        "warning:risk_assessment is deprecated; use automatic_approve",
      );
      expect(autoapproveFrozen()).toBe(true);
    });

    it("reads the deprecated automatic_risk_assessment as automatic_approve, with a warning", async () => {
      process.env.AUTOMATIC_RISK_ASSESSMENT = "true";
      context = pullRequest("opened");
      await run();
      expect(outputs.run_autoapprove).toBe("true");
      expect(events).toContain(
        "warning:automatic_risk_assessment is deprecated; use automatic_approve",
      );
      expect(autoapproveFrozen()).toBe(true);
    });

    it("lets explicit automatic_approve=false override deprecated automatic_risk_assessment and risk_assessment", async () => {
      process.env.AUTOMATIC_APPROVE = "false";
      process.env.AUTOMATIC_RISK_ASSESSMENT = "true";
      process.env.RISK_ASSESSMENT = "true";
      context = pullRequest("opened");
      await run();
      expect(outputs.run_autoapprove).toBe("false");
      expect(autoapproveFrozen()).toBe(false);
      expect(events).toContain(
        "warning:automatic_risk_assessment is deprecated; use automatic_approve",
      );
      expect(events).toContain(
        "warning:risk_assessment is deprecated; use automatic_approve",
      );
    });

    it("lets explicit automatic_risk_assessment=false override deprecated risk_assessment when automatic_approve is empty", async () => {
      process.env.AUTOMATIC_APPROVE = "";
      process.env.AUTOMATIC_RISK_ASSESSMENT = "false";
      process.env.RISK_ASSESSMENT = "true";
      context = pullRequest("opened");
      await run();
      expect(outputs.run_autoapprove).toBe("false");
      expect(autoapproveFrozen()).toBe(false);
    });

    it("reads the deprecated risk_pr_number as autoapprove_pr_number, with a warning", async () => {
      process.env.RISK_PR_NUMBER = "31";
      context = createMockAutomationContext();
      await run();
      expect(outputs).toMatchObject({
        run_review: "off",
        run_autoapprove: "true",
        autoapprove_manual: "true",
      });
      expect(events).toContain(
        "warning:risk_pr_number is deprecated; use autoapprove_pr_number",
      );
      expect(autoapproveFrozen()).toBe(true);
    });

    it("accepts deprecated run: risk as autoapprove, with a warning", async () => {
      process.env.RUN_MODE = "risk";
      context = pullRequest("opened");
      await run();
      expect(outputs).toMatchObject({
        run_review: "off",
        run_autoapprove: "true",
        run_capabilities: "autoapprove",
        contains_trigger: "false",
      });
      expect(events).toContain(
        "warning:run: risk is deprecated; use autoapprove",
      );
      expect(autoapproveFrozen()).toBe(true);
    });

    it("accepts deprecated @droid risk PR comment as manual autoapprove, with a warning", async () => {
      process.env.AUTOMATIC_APPROVE = "true";
      context = prComment("@droid risk");
      await run();
      expect(outputs).toMatchObject({
        run_review: "off",
        run_autoapprove: "true",
        autoapprove_manual: "true",
        contains_trigger: "false",
      });
      expect(events).toContain(
        "warning:@droid risk is deprecated; use @droid autoapprove",
      );
    });

    it("does not emit a deprecation warning when `risk` only appears inside inline code before autoapprove", async () => {
      process.env.AUTOMATIC_APPROVE = "true";
      context = prComment("@droid `risk` autoapprove");
      await run();
      expect(outputs).toMatchObject({
        run_review: "off",
        run_autoapprove: "true",
        autoapprove_manual: "true",
        contains_trigger: "false",
      });
      expect(events).not.toContain(
        "warning:@droid risk is deprecated; use @droid autoapprove",
      );
    });

    it("emits deprecation warnings for deprecated risk_* action inputs passed via ALL_INPUTS", async () => {
      process.env.AUTOMATIC_APPROVE = "true";
      process.env.ALL_INPUTS = JSON.stringify({
        risk_dry_run: "true",
        risk_api_base_url: "https://example.test",
      });
      context = pullRequest("opened");
      await run();
      expect(events).toContain(
        "warning:risk_dry_run is deprecated; use autoapprove_dry_run",
      );
      expect(events).toContain(
        "warning:risk_api_base_url is deprecated; use autoapprove_api_base_url",
      );
    });

    it("still enables autoapprove steps when only legacy RISK_STEPS_AVAILABLE is set", async () => {
      delete process.env.AUTOAPPROVE_STEPS_AVAILABLE;
      process.env.RISK_STEPS_AVAILABLE = "true";
      process.env.AUTOMATIC_APPROVE = "true";
      context = pullRequest("opened");
      await run();
      expect(outputs.run_autoapprove).toBe("true");
      expect(autoapproveFrozen()).toBe(true);
    });
  });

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

  it("drops autoapprove from run_capabilities when id-token: write is missing", async () => {
    delete process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
    process.env.RUN_MODE = "review,autoapprove";
    context = pullRequest("opened");
    await run();
    expect(outputs).toMatchObject({
      run_review: "manual",
      run_autoapprove: "false",
      run_capabilities: "review",
    });
  });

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

  it("isolates optional run_summary freeze failures so mandatory review and autoapprove setup still succeed", async () => {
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
    expect(frozen).toContain(undefined);
    expect(frozen).toContain(runtime.RUN_SUMMARY_RUNTIME_KINDS);
    expect(frozen).toContain(runtime.AUTOAPPROVE_RUNTIME_KINDS);
    expect(
      events.some((event) =>
        event.includes(
          "Could not freeze optional run_summary publisher (non-fatal): synthetic summary build failure",
        ),
      ),
    ).toBe(true);
    expect(outputs).toMatchObject({
      run_review: "auto",
      run_autoapprove: "true",
      run_capabilities: "review,autoapprove",
      contains_trigger: "true",
    });
    expect(events).toContain("tag");
  });

  describe("when the token exchange skips the action for a changed workflow file", () => {
    // The real setup exits the process after the callback; throwing here
    // stands in for that exit.
    const skipExchange = () =>
      spies.push(
        spyOn(token, "setupGitHubToken").mockImplementation(
          async (_permissions, options) => {
            options?.onWorkflowValidationSkip?.();
            throw new Error("process exited");
          },
        ),
      );
    const skipWarnings = () =>
      events.filter((event) =>
        event.startsWith(`warning:${WORKFLOW_DIFFERS_WARNING_TITLE}:`),
      );

    it("says the autoapprove assessment was skipped when one was planned", async () => {
      process.env.AUTOMATIC_APPROVE = "true";
      skipExchange();
      context = pullRequest("opened");
      await run();
      expect(skipWarnings()).toEqual([
        `warning:${WORKFLOW_DIFFERS_WARNING_TITLE}:Workflow differs from default branch`,
      ]);
    });

    it("adds nothing for a review-only install", async () => {
      skipExchange();
      context = pullRequest("opened");
      await run();
      expect(skipWarnings()).toHaveLength(0);
    });
  });

  describe("when the review's token cannot be minted", () => {
    // The real setup, which fails the step and exits unless asked to throw.
    // The process ends at the first exit, so only what precedes it happened.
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

    it("still asks Factory, as a failed run", async () => {
      process.env.AUTOMATIC_APPROVE = "true";
      failTokenSetup();
      context = pullRequest("synchronize");
      await run();
      expect(beforeExit()).toContain("output:run_autoapprove");
      expect(outputs).toMatchObject({
        run_autoapprove: "true",
        autoapprove_manual: "false",
      });
      expect(outputs.prepare_error).toContain("Failed to setup GitHub token");
    });

    it("fails a review-only install the way it always has", async () => {
      failTokenSetup();
      context = pullRequest("synchronize");
      await run();
      const failures = beforeExit().filter((event) =>
        event.startsWith("failed:"),
      );
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatch(/^failed:Failed to setup GitHub token: /);
      expect(beforeExit()).not.toContain("output:prepare_error");
    });
  });

  it("still asks Factory, as a failed run, when prepare fails before planning", async () => {
    process.env.AUTOMATIC_APPROVE = "true";
    configFailure = new Error("synthetic configuration failure");
    context = pullRequest("synchronize");
    await run();
    expect(events).toContain("exit");
    expect(outputs).toMatchObject({
      run_autoapprove: "true",
      autoapprove_manual: "false",
      prepare_error: "synthetic configuration failure",
    });
  });
});
