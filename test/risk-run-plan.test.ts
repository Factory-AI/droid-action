import { describe, expect, it } from "bun:test";
import {
  isRiskEnabled,
  parseRunMode,
  resolveRunPlan,
  RUN_CAPABILITIES,
  runCapabilitiesFor,
  type RunPlan,
  type RunPlanInput,
  type RunSelector,
} from "../src/github/risk/run-plan";
import {
  parseDroidCommand,
  type ParsedCommand,
} from "../src/core/review/triggers/parse-command";

function command(text: string): ParsedCommand {
  const parsed = parseDroidCommand(text);
  if (!parsed) throw new Error(`${text} does not parse as a command`);
  return { ...parsed, location: "comment" };
}

const pr = (
  action: string,
  extra: Partial<RunPlanInput> = {},
): Omit<RunPlanInput, "automaticRisk" | "run"> => ({
  eventName: "pull_request",
  eventAction: action,
  isPR: true,
  isDraft: false,
  ...extra,
});
const prComment = (
  text: string,
  extra: Partial<RunPlanInput> = {},
): Omit<RunPlanInput, "automaticRisk" | "run"> => ({
  eventName: "issue_comment",
  eventAction: "created",
  isPR: true,
  isDraft: false,
  command: command(text),
  ...extra,
});
const dispatch = (
  riskPrNumber?: string,
): Omit<RunPlanInput, "automaticRisk" | "run"> => ({
  eventName: "workflow_dispatch",
  isPR: false,
  isDraft: false,
  riskPrNumber,
});
const other = (
  eventName: string,
): Omit<RunPlanInput, "automaticRisk" | "run"> => ({
  eventName,
  isPR: false,
  isDraft: false,
});

type Expected = Omit<RunPlan, "reason">;
const REVIEW_THEN_RISK: Expected = {
  review: "auto",
  risk: true,
  riskManual: false,
};
const REVIEW_ONLY: Expected = {
  review: "auto",
  risk: false,
  riskManual: false,
};
const MANUAL_RISK: Expected = {
  review: "off",
  risk: true,
  riskManual: true,
};
const MANUAL_REVIEW_THEN_RISK: Expected = {
  review: "manual",
  risk: true,
  riskManual: false,
};
const MANUAL_REVIEW_ONLY: Expected = {
  review: "manual",
  risk: false,
  riskManual: false,
};
const RISK_ONLY: Expected = {
  review: "off",
  risk: true,
  riskManual: false,
};
const NOTHING: Expected = {
  review: "off",
  risk: false,
  riskManual: false,
};

const SELECTORS = ["auto", "review", "risk", "review,risk", "all"] as const;

function plan(
  automaticRisk: boolean,
  run: string | RunSelector,
  event: Omit<RunPlanInput, "automaticRisk" | "run">,
): RunPlan {
  const selector = typeof run === "string" ? parseRunMode(run) : run;
  return resolveRunPlan({ automaticRisk, run: selector, ...event });
}

describe("resolveRunPlan with automatic_risk_assessment and run: auto", () => {
  it.each<[string, Omit<RunPlanInput, "automaticRisk" | "run">, Expected]>([
    ["opened", pr("opened"), REVIEW_THEN_RISK],
    ["reopened", pr("reopened"), REVIEW_THEN_RISK],
    ["ready_for_review", pr("ready_for_review"), REVIEW_THEN_RISK],
    ["synchronize", pr("synchronize"), REVIEW_THEN_RISK],
    [
      "pull_request_target synchronize",
      pr("synchronize", { eventName: "pull_request_target" }),
      REVIEW_THEN_RISK,
    ],
    // The review's draft gate still skips the review; begin withdraws stale approvals.
    ["draft opened", pr("opened", { isDraft: true }), REVIEW_THEN_RISK],
    [
      "draft synchronize",
      pr("synchronize", { isDraft: true }),
      REVIEW_THEN_RISK,
    ],
    ["closed", pr("closed"), REVIEW_ONLY],
    ["edited", pr("edited"), REVIEW_ONLY],
    ["draft edited", pr("edited", { isDraft: true }), REVIEW_ONLY],
    ["@droid risk on a PR", prComment("@droid risk"), MANUAL_RISK],
    [
      "@droid review on a PR",
      prComment("@droid review"),
      MANUAL_REVIEW_THEN_RISK,
    ],
    [
      "@droid review --full on a PR",
      prComment("@droid review --full"),
      MANUAL_REVIEW_THEN_RISK,
    ],
    ["bare @droid on a PR", prComment("@droid"), MANUAL_REVIEW_THEN_RISK],
    ["@droid fix on a PR", prComment("@droid fix"), REVIEW_ONLY],
    ["@droid fill on a PR", prComment("@droid fill"), REVIEW_ONLY],
    ["@droid pause on a PR", prComment("@droid pause"), REVIEW_ONLY],
    ["@droid help on a PR", prComment("@droid help"), REVIEW_ONLY],
    ["@droid security on a PR", prComment("@droid security"), REVIEW_ONLY],
    ["a question on a PR", prComment("@droid why is this here"), REVIEW_ONLY],
    [
      "@droid risk on an issue",
      prComment("@droid risk", { isPR: false }),
      REVIEW_ONLY,
    ],
    [
      "@droid review on an issue",
      prComment("@droid review", { isPR: false }),
      REVIEW_ONLY,
    ],
    [
      "@droid risk in a review thread",
      prComment("@droid risk", { eventName: "pull_request_review_comment" }),
      REVIEW_ONLY,
    ],
    // A deleted comment asks for no assessment; the review's rules still read it.
    [
      "a deleted @droid risk on a PR",
      prComment("@droid risk", { eventAction: "deleted" }),
      NOTHING,
    ],
    [
      "a deleted @droid review on a PR",
      prComment("@droid review", { eventAction: "deleted" }),
      REVIEW_ONLY,
    ],
    ["workflow_dispatch with a PR number", dispatch("42"), MANUAL_RISK],
    ["workflow_dispatch without a PR number", dispatch(""), REVIEW_ONLY],
    ["workflow_dispatch with a blank PR number", dispatch("  "), REVIEW_ONLY],
    ["workflow_run", other("workflow_run"), REVIEW_ONLY],
    ["schedule", other("schedule"), REVIEW_ONLY],
  ])("%s", (_name, event, expected) => {
    expect(plan(true, "auto", event)).toMatchObject(expected);
  });
});

describe("resolveRunPlan with explicit capability selectors", () => {
  it.each<
    [
      string,
      boolean,
      string,
      Omit<RunPlanInput, "automaticRisk" | "run">,
      Expected,
    ]
  >([
    ["review", true, "opened", pr("opened"), REVIEW_ONLY],
    ["review", false, "opened", pr("opened"), REVIEW_ONLY],
    ["review", true, "synchronize", pr("synchronize"), REVIEW_ONLY],
    ["review", true, "@droid review", prComment("@droid review"), REVIEW_ONLY],
    ["risk", true, "opened", pr("opened"), RISK_ONLY],
    ["risk", false, "opened (implies risk)", pr("opened"), RISK_ONLY],
    [
      "risk",
      false,
      "draft synchronize (implies risk)",
      pr("synchronize", { isDraft: true }),
      RISK_ONLY,
    ],
    ["risk", false, "closed", pr("closed"), NOTHING],
    ["risk", false, "@droid review", prComment("@droid review"), NOTHING],
    ["all", true, "opened", pr("opened"), MANUAL_REVIEW_THEN_RISK],
    [
      "all",
      false,
      "opened (implies risk)",
      pr("opened"),
      MANUAL_REVIEW_THEN_RISK,
    ],
    ["review,risk", false, "opened", pr("opened"), MANUAL_REVIEW_THEN_RISK],
    ["risk,review", false, "reopened", pr("reopened"), MANUAL_REVIEW_THEN_RISK],
    [
      "review,risk",
      false,
      "ready_for_review",
      pr("ready_for_review"),
      MANUAL_REVIEW_THEN_RISK,
    ],
    ["all", false, "synchronize", pr("synchronize"), MANUAL_REVIEW_THEN_RISK],
    [
      "all",
      false,
      "draft synchronize",
      pr("synchronize", { isDraft: true }),
      MANUAL_REVIEW_THEN_RISK,
    ],
    [
      "review,risk",
      false,
      "@droid review",
      prComment("@droid review"),
      MANUAL_REVIEW_THEN_RISK,
    ],
    ["all", false, "bare @droid", prComment("@droid"), MANUAL_REVIEW_THEN_RISK],
    // A conversation doesn't change the code.
    ["all", false, "closed", pr("closed"), MANUAL_REVIEW_ONLY],
    ["review,risk", false, "edited", pr("edited"), MANUAL_REVIEW_ONLY],
    ["all", false, "@droid fix", prComment("@droid fix"), MANUAL_REVIEW_ONLY],
    [
      "all",
      false,
      "a question",
      prComment("@droid why is this here"),
      MANUAL_REVIEW_ONLY,
    ],
    ["all", false, "@droid fill", prComment("@droid fill"), MANUAL_REVIEW_ONLY],
    [
      "all",
      false,
      "@droid pause",
      prComment("@droid pause"),
      MANUAL_REVIEW_ONLY,
    ],
    [
      "all",
      false,
      "@droid resume",
      prComment("@droid resume"),
      MANUAL_REVIEW_ONLY,
    ],
    [
      "all",
      false,
      "a deleted @droid review",
      prComment("@droid review", { eventAction: "deleted" }),
      MANUAL_REVIEW_ONLY,
    ],
    [
      "all",
      false,
      "@droid review in a review thread",
      prComment("@droid review", { eventName: "pull_request_review_comment" }),
      MANUAL_REVIEW_ONLY,
    ],
    ["all", false, "schedule", other("schedule"), MANUAL_REVIEW_ONLY],
  ])(
    "run: %s (automaticRisk=%p) on %s",
    (run, automaticRisk, _name, event, expected) => {
      expect(plan(automaticRisk, run, event)).toMatchObject(expected);
    },
  );
});

describe("manual requests", () => {
  const comments: Array<[string, Omit<RunPlanInput, "automaticRisk" | "run">]> =
    [
      ["@droid risk on a PR", prComment("@droid risk")],
      ["@DROID RISK. on a PR", prComment("@DROID RISK.")],
    ];
  const modes = (
    requests: typeof comments,
    selectors: readonly string[],
    automatic: boolean[],
  ): Array<readonly [string, string, boolean, (typeof comments)[0][1]]> =>
    requests.flatMap(([name, event]) =>
      selectors.flatMap((run) =>
        automatic.map(
          (automaticRisk) => [name, run, automaticRisk, event] as const,
        ),
      ),
    );

  it.each([
    ...modes(comments, SELECTORS, [true]),
    // Explicit run selectors naming risk also opt into @droid risk comments.
    ...modes(comments, ["risk", "review,risk", "all"], [false]),
    ...modes(
      [["workflow_dispatch with a PR number", dispatch("17")]],
      SELECTORS,
      [true, false],
    ),
  ])(
    "%s with run: %s and automatic_risk_assessment %p is a manual risk-only run",
    (_name, run, automaticRisk, event) => {
      expect(plan(automaticRisk, run, event)).toMatchObject(MANUAL_RISK);
    },
  );

  it.each([...SELECTORS])(
    "a deleted @droid risk comment with run: %s is no request, and nothing reviews or answers it",
    (run) => {
      expect(
        plan(true, run, prComment("@droid risk", { eventAction: "deleted" })),
      ).toMatchObject(NOTHING);
    },
  );

  // A workflow that never opted in to risk assessment must not start one
  // because someone commented.
  it.each(modes(comments, ["auto", "review"], [false]))(
    "%s with run: %s is not a request where automatic_risk_assessment is off",
    (_name, run, automaticRisk, event) => {
      expect(plan(automaticRisk, run, event)).toMatchObject(REVIEW_ONLY);
    },
  );
});

describe("without automatic_risk_assessment", () => {
  it.each(["auto", "review"])(
    "run: %s reviews by today's rules and assesses nothing",
    (run) => {
      for (const event of [
        pr("opened"),
        pr("synchronize", { isDraft: true }),
        prComment("@droid review"),
        dispatch(""),
      ])
        expect(plan(false, run, event)).toMatchObject(REVIEW_ONLY);
    },
  );
});

// Every combination of the inputs the plan reads.
const EVENTS: Array<Omit<RunPlanInput, "automaticRisk" | "run">> = [];
for (const eventName of [
  "pull_request",
  "pull_request_target",
  "issue_comment",
  "pull_request_review_comment",
  "pull_request_review",
  "issues",
  "workflow_dispatch",
  "workflow_run",
  "schedule",
  "repository_dispatch",
])
  for (const eventAction of [
    undefined,
    "opened",
    "reopened",
    "ready_for_review",
    "synchronize",
    "closed",
    "edited",
    "created",
    "deleted",
  ])
    for (const isPR of [true, false])
      for (const isDraft of [true, false])
        for (const text of [
          undefined,
          "@droid risk",
          "@droid review",
          "@droid",
          "@droid fix",
          "@droid riskx",
        ])
          for (const riskPrNumber of [undefined, "", "5"])
            EVENTS.push({
              eventName,
              eventAction,
              isPR,
              isDraft,
              command: text ? command(text) : undefined,
              riskPrNumber,
            });

describe("properties over every input combination", () => {
  it("covers the combinations", () => {
    expect(EVENTS.length).toBeGreaterThan(1000);
  });

  it("makes risk manual only for a dispatch with a PR number or, where risk is opted in, an @droid risk comment on a PR", () => {
    for (const event of EVENTS)
      for (const run of SELECTORS)
        for (const automaticRisk of [true, false]) {
          const selector = parseRunMode(run);
          const riskOptedIn =
            automaticRisk ||
            (selector.kind === "explicit" &&
              selector.capabilities.includes("risk"));
          const requested =
            (event.eventName === "workflow_dispatch" && !!event.riskPrNumber) ||
            (riskOptedIn &&
              event.eventName === "issue_comment" &&
              event.eventAction !== "deleted" &&
              event.isPR &&
              event.command?.command === "risk");
          const result = plan(automaticRisk, selector, event);
          expect({
            event,
            run,
            automaticRisk,
            manual: result.riskManual,
          }).toEqual({ event, run, automaticRisk, manual: requested });
          if (result.riskManual) expect(result.risk).toBe(true);
        }
  });

  it("keeps today's review-only behavior for auto and review without the flag or a manual request", () => {
    for (const event of EVENTS) {
      const requested =
        event.eventName === "workflow_dispatch" && !!event.riskPrNumber;
      if (requested) continue;
      for (const run of ["auto", "review"])
        expect({ event, run, plan: plan(false, run, event) }).toMatchObject({
          event,
          run,
          plan: REVIEW_ONLY,
        });
    }
  });

  it("never reviews on a manual risk request", () => {
    for (const event of EVENTS)
      for (const run of SELECTORS)
        for (const automaticRisk of [true, false]) {
          const result = plan(automaticRisk, run, event);
          if (result.riskManual) expect(result.review).toBe("off");
        }
  });

  it("derives canonical capabilities directly from review and risk decisions", () => {
    for (const event of EVENTS.slice(0, 300))
      for (const run of SELECTORS)
        for (const automaticRisk of [true, false]) {
          const selector = parseRunMode(run);
          const result = plan(automaticRisk, selector, event);
          const expected: ("review" | "risk")[] = [];
          if (result.review !== "off") expected.push("review");
          if (result.risk) expected.push("risk");
          expect(runCapabilitiesFor(result)).toEqual(expected);
          expect(isRiskEnabled(automaticRisk, selector)).toBe(
            automaticRisk ||
              (selector.kind === "explicit" &&
                selector.capabilities.includes("risk")),
          );
        }
  });

  it("gives a reason for the log", () => {
    for (const event of EVENTS.slice(0, 200))
      expect(plan(true, "auto", event).reason).not.toBe("");
  });
});

describe("parseRunMode", () => {
  it.each<[string | undefined, RunSelector]>([
    [undefined, { kind: "auto" }],
    ["", { kind: "auto" }],
    ["  ", { kind: "auto" }],
    ["auto", { kind: "auto" }],
    [" AUTO ", { kind: "auto" }],
    [
      "all",
      { kind: "explicit", capabilities: [...RUN_CAPABILITIES], all: true },
    ],
    [
      " ALL ",
      { kind: "explicit", capabilities: [...RUN_CAPABILITIES], all: true },
    ],
    ["review", { kind: "explicit", capabilities: ["review"], all: false }],
    ["Risk", { kind: "explicit", capabilities: ["risk"], all: false }],
    [
      "review,risk",
      { kind: "explicit", capabilities: ["review", "risk"], all: false },
    ],
    [
      " risk , REVIEW ",
      { kind: "explicit", capabilities: ["review", "risk"], all: false },
    ],
    [
      "review,review,risk",
      { kind: "explicit", capabilities: ["review", "risk"], all: false },
    ],
  ])("reads %p as %o", (value, expected) => {
    expect(parseRunMode(value)).toEqual(expected);
  });

  it.each([
    "both",
    " BOTH ",
    "security",
    "risks",
    "true",
    ",",
    "review,",
    ",risk",
    "review,,risk",
    "auto,risk",
    "all,review",
    "review,both",
  ])("refuses %p", (value) => {
    expect(() => parseRunMode(value)).toThrow(
      "The run input must be auto, all, or a comma-separated list of review, risk",
    );
  });
});
