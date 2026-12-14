import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as core from "@actions/core";
import {
  isAutoapproveEnabled,
  parseRunMode,
  resolveRunPlan,
  RUN_CAPABILITIES,
  runCapabilitiesFor,
  type RunPlan,
  type RunPlanInput,
  type RunSelector,
} from "../src/github/autoapprove/run-plan";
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
): Omit<RunPlanInput, "automaticAutoapprove" | "run"> => ({
  eventName: "pull_request",
  eventAction: action,
  isPR: true,
  isDraft: false,
  ...extra,
});
const prComment = (
  text: string,
  extra: Partial<RunPlanInput> = {},
): Omit<RunPlanInput, "automaticAutoapprove" | "run"> => ({
  eventName: "issue_comment",
  eventAction: "created",
  isPR: true,
  isDraft: false,
  command: command(text),
  ...extra,
});
const dispatch = (
  autoapprovePrNumber?: string,
): Omit<RunPlanInput, "automaticAutoapprove" | "run"> => ({
  eventName: "workflow_dispatch",
  isPR: false,
  isDraft: false,
  autoapprovePrNumber,
});
const other = (
  eventName: string,
): Omit<RunPlanInput, "automaticAutoapprove" | "run"> => ({
  eventName,
  isPR: false,
  isDraft: false,
});

type Expected = Omit<RunPlan, "reason">;
const REVIEW_THEN_AUTOAPPROVE: Expected = {
  review: "auto",
  autoapprove: true,
  autoapproveManual: false,
};
const REVIEW_ONLY: Expected = {
  review: "auto",
  autoapprove: false,
  autoapproveManual: false,
};
const MANUAL_AUTOAPPROVE: Expected = {
  review: "off",
  autoapprove: true,
  autoapproveManual: true,
};
const MANUAL_REVIEW_THEN_AUTOAPPROVE: Expected = {
  review: "manual",
  autoapprove: true,
  autoapproveManual: false,
};
const MANUAL_REVIEW_ONLY: Expected = {
  review: "manual",
  autoapprove: false,
  autoapproveManual: false,
};
const AUTOAPPROVE_ONLY: Expected = {
  review: "off",
  autoapprove: true,
  autoapproveManual: false,
};
const NOTHING: Expected = {
  review: "off",
  autoapprove: false,
  autoapproveManual: false,
};

const SELECTORS = [
  "auto",
  "review",
  "autoapprove",
  "review,autoapprove",
  "all",
] as const;

function plan(
  automaticAutoapprove: boolean,
  run: string | RunSelector,
  event: Omit<RunPlanInput, "automaticAutoapprove" | "run">,
): RunPlan {
  const selector = typeof run === "string" ? parseRunMode(run) : run;
  return resolveRunPlan({ automaticAutoapprove, run: selector, ...event });
}

let warningSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  warningSpy = spyOn(core, "warning").mockImplementation(() => {});
});

afterEach(() => {
  warningSpy.mockRestore();
});

describe("resolveRunPlan with automatic_autoapprove and run: auto", () => {
  it.each<
    [string, Omit<RunPlanInput, "automaticAutoapprove" | "run">, Expected]
  >([
    ["opened", pr("opened"), REVIEW_THEN_AUTOAPPROVE],
    ["reopened", pr("reopened"), REVIEW_THEN_AUTOAPPROVE],
    ["ready_for_review", pr("ready_for_review"), REVIEW_THEN_AUTOAPPROVE],
    ["synchronize", pr("synchronize"), REVIEW_THEN_AUTOAPPROVE],
    [
      "pull_request_target synchronize",
      pr("synchronize", { eventName: "pull_request_target" }),
      REVIEW_THEN_AUTOAPPROVE,
    ],
    // The review's draft gate still skips the review; begin withdraws stale approvals.
    ["draft opened", pr("opened", { isDraft: true }), REVIEW_THEN_AUTOAPPROVE],
    [
      "draft synchronize",
      pr("synchronize", { isDraft: true }),
      REVIEW_THEN_AUTOAPPROVE,
    ],
    ["closed", pr("closed"), REVIEW_ONLY],
    ["edited", pr("edited"), REVIEW_ONLY],
    ["draft edited", pr("edited", { isDraft: true }), REVIEW_ONLY],
    [
      "@droid autoapprove on a PR",
      prComment("@droid autoapprove"),
      MANUAL_AUTOAPPROVE,
    ],
    [
      "deprecated @droid risk on a PR",
      prComment("@droid risk"),
      MANUAL_AUTOAPPROVE,
    ],
    [
      "@droid review on a PR",
      prComment("@droid review"),
      MANUAL_REVIEW_THEN_AUTOAPPROVE,
    ],
    [
      "@droid review --full on a PR",
      prComment("@droid review --full"),
      MANUAL_REVIEW_THEN_AUTOAPPROVE,
    ],
    [
      "bare @droid on a PR",
      prComment("@droid"),
      MANUAL_REVIEW_THEN_AUTOAPPROVE,
    ],
    ["@droid fix on a PR", prComment("@droid fix"), REVIEW_ONLY],
    ["@droid fill on a PR", prComment("@droid fill"), REVIEW_ONLY],
    ["@droid pause on a PR", prComment("@droid pause"), REVIEW_ONLY],
    ["@droid help on a PR", prComment("@droid help"), REVIEW_ONLY],
    ["@droid security on a PR", prComment("@droid security"), REVIEW_ONLY],
    ["a question on a PR", prComment("@droid why is this here"), REVIEW_ONLY],
    [
      "@droid autoapprove on an issue",
      prComment("@droid autoapprove", { isPR: false }),
      REVIEW_ONLY,
    ],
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
      "@droid autoapprove in a review thread",
      prComment("@droid autoapprove", {
        eventName: "pull_request_review_comment",
      }),
      REVIEW_ONLY,
    ],
    [
      "@droid risk in a review thread",
      prComment("@droid risk", { eventName: "pull_request_review_comment" }),
      REVIEW_ONLY,
    ],
    // A deleted comment asks for no assessment; the review's rules still read it.
    [
      "a deleted @droid autoapprove on a PR",
      prComment("@droid autoapprove", { eventAction: "deleted" }),
      NOTHING,
    ],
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
    ["workflow_dispatch with a PR number", dispatch("42"), MANUAL_AUTOAPPROVE],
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
      Omit<RunPlanInput, "automaticAutoapprove" | "run">,
      Expected,
    ]
  >([
    ["review", true, "opened", pr("opened"), REVIEW_ONLY],
    ["review", false, "opened", pr("opened"), REVIEW_ONLY],
    ["review", true, "synchronize", pr("synchronize"), REVIEW_ONLY],
    ["review", true, "@droid review", prComment("@droid review"), REVIEW_ONLY],
    ["autoapprove", true, "opened", pr("opened"), AUTOAPPROVE_ONLY],
    [
      "autoapprove",
      false,
      "opened (implies autoapprove)",
      pr("opened"),
      AUTOAPPROVE_ONLY,
    ],
    [
      "risk",
      false,
      "opened (deprecated alias implies autoapprove)",
      pr("opened"),
      AUTOAPPROVE_ONLY,
    ],
    [
      "autoapprove",
      false,
      "draft synchronize (implies autoapprove)",
      pr("synchronize", { isDraft: true }),
      AUTOAPPROVE_ONLY,
    ],
    ["autoapprove", false, "closed", pr("closed"), NOTHING],
    [
      "autoapprove",
      false,
      "@droid review",
      prComment("@droid review"),
      NOTHING,
    ],
    ["all", true, "opened", pr("opened"), MANUAL_REVIEW_THEN_AUTOAPPROVE],
    [
      "all",
      false,
      "opened (implies autoapprove)",
      pr("opened"),
      MANUAL_REVIEW_THEN_AUTOAPPROVE,
    ],
    [
      "review,autoapprove",
      false,
      "opened",
      pr("opened"),
      MANUAL_REVIEW_THEN_AUTOAPPROVE,
    ],
    [
      "autoapprove,review",
      false,
      "reopened",
      pr("reopened"),
      MANUAL_REVIEW_THEN_AUTOAPPROVE,
    ],
    [
      "review,risk",
      false,
      "opened (deprecated alias)",
      pr("opened"),
      MANUAL_REVIEW_THEN_AUTOAPPROVE,
    ],
    [
      "review,autoapprove",
      false,
      "ready_for_review",
      pr("ready_for_review"),
      MANUAL_REVIEW_THEN_AUTOAPPROVE,
    ],
    [
      "all",
      false,
      "synchronize",
      pr("synchronize"),
      MANUAL_REVIEW_THEN_AUTOAPPROVE,
    ],
    [
      "all",
      false,
      "draft synchronize",
      pr("synchronize", { isDraft: true }),
      MANUAL_REVIEW_THEN_AUTOAPPROVE,
    ],
    [
      "review,autoapprove",
      false,
      "@droid review",
      prComment("@droid review"),
      MANUAL_REVIEW_THEN_AUTOAPPROVE,
    ],
    [
      "all",
      false,
      "bare @droid",
      prComment("@droid"),
      MANUAL_REVIEW_THEN_AUTOAPPROVE,
    ],
    // A conversation doesn't change the code.
    ["all", false, "closed", pr("closed"), MANUAL_REVIEW_ONLY],
    ["review,autoapprove", false, "edited", pr("edited"), MANUAL_REVIEW_ONLY],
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
    "run: %s (automaticAutoapprove=%p) on %s",
    (run, automaticAutoapprove, _name, event, expected) => {
      expect(plan(automaticAutoapprove, run, event)).toMatchObject(expected);
    },
  );
});

describe("manual requests", () => {
  const comments: Array<
    [string, Omit<RunPlanInput, "automaticAutoapprove" | "run">]
  > = [
    ["@droid autoapprove on a PR", prComment("@droid autoapprove")],
    ["@DROID AUTOAPPROVE. on a PR", prComment("@DROID AUTOAPPROVE.")],
    ["deprecated @droid risk on a PR", prComment("@droid risk")],
    ["deprecated @DROID RISK. on a PR", prComment("@DROID RISK.")],
  ];
  const modes = (
    requests: typeof comments,
    selectors: readonly string[],
    automatic: boolean[],
  ): Array<readonly [string, string, boolean, (typeof comments)[0][1]]> =>
    requests.flatMap(([name, event]) =>
      selectors.flatMap((run) =>
        automatic.map(
          (automaticAutoapprove) =>
            [name, run, automaticAutoapprove, event] as const,
        ),
      ),
    );

  it.each([
    ...modes(comments, SELECTORS, [true]),
    // Explicit run selectors naming autoapprove (or deprecated risk) also opt into comments.
    ...modes(
      comments,
      ["autoapprove", "review,autoapprove", "risk", "review,risk", "all"],
      [false],
    ),
    ...modes(
      [["workflow_dispatch with a PR number", dispatch("17")]],
      SELECTORS,
      [true, false],
    ),
  ])(
    "%s with run: %s and automatic_autoapprove %p is a manual autoapprove-only run",
    (_name, run, automaticAutoapprove, event) => {
      expect(plan(automaticAutoapprove, run, event)).toMatchObject(
        MANUAL_AUTOAPPROVE,
      );
    },
  );

  it.each([...SELECTORS])(
    "a deleted @droid autoapprove comment with run: %s is no request, and nothing reviews or answers it",
    (run) => {
      expect(
        plan(
          true,
          run,
          prComment("@droid autoapprove", { eventAction: "deleted" }),
        ),
      ).toMatchObject(NOTHING);
    },
  );

  // A workflow that never opted in to autoapprove must not start one
  // because someone commented.
  it.each(modes(comments, ["auto", "review"], [false]))(
    "%s with run: %s is not a request where automatic_autoapprove is off",
    (_name, run, automaticAutoapprove, event) => {
      expect(plan(automaticAutoapprove, run, event)).toMatchObject(REVIEW_ONLY);
    },
  );
});

describe("without automatic_autoapprove", () => {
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
const EVENTS: Array<Omit<RunPlanInput, "automaticAutoapprove" | "run">> = [];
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
          "@droid autoapprove",
          "@droid risk",
          "@droid review",
          "@droid",
          "@droid fix",
          "@droid riskx",
        ])
          for (const autoapprovePrNumber of [undefined, "", "5"])
            EVENTS.push({
              eventName,
              eventAction,
              isPR,
              isDraft,
              command: text ? command(text) : undefined,
              autoapprovePrNumber,
            });

describe("properties over every input combination", () => {
  it("covers the combinations", () => {
    expect(EVENTS.length).toBeGreaterThan(1000);
  });

  it("makes autoapprove manual only for a dispatch with a PR number or, where autoapprove is opted in, an @droid autoapprove (or @droid risk) comment on a PR", () => {
    for (const event of EVENTS)
      for (const run of SELECTORS)
        for (const automaticAutoapprove of [true, false]) {
          const selector = parseRunMode(run);
          const autoapproveOptedIn =
            automaticAutoapprove ||
            (selector.kind === "explicit" &&
              selector.capabilities.includes("autoapprove"));
          const requested =
            (event.eventName === "workflow_dispatch" &&
              !!event.autoapprovePrNumber) ||
            (autoapproveOptedIn &&
              event.eventName === "issue_comment" &&
              event.eventAction !== "deleted" &&
              event.isPR &&
              event.command?.command === "autoapprove");
          const result = plan(automaticAutoapprove, selector, event);
          expect({
            event,
            run,
            automaticAutoapprove,
            manual: result.autoapproveManual,
          }).toEqual({ event, run, automaticAutoapprove, manual: requested });
          if (result.autoapproveManual) expect(result.autoapprove).toBe(true);
        }
  });

  it("keeps today's review-only behavior for auto and review without the flag or a manual request", () => {
    for (const event of EVENTS) {
      const requested =
        event.eventName === "workflow_dispatch" && !!event.autoapprovePrNumber;
      if (requested) continue;
      for (const run of ["auto", "review"])
        expect({ event, run, plan: plan(false, run, event) }).toMatchObject({
          event,
          run,
          plan: REVIEW_ONLY,
        });
    }
  });

  it("never reviews on a manual autoapprove request", () => {
    for (const event of EVENTS)
      for (const run of SELECTORS)
        for (const automaticAutoapprove of [true, false]) {
          const result = plan(automaticAutoapprove, run, event);
          if (result.autoapproveManual) expect(result.review).toBe("off");
        }
  });

  it("derives canonical capabilities directly from review and autoapprove decisions", () => {
    for (const event of EVENTS.slice(0, 300))
      for (const run of SELECTORS)
        for (const automaticAutoapprove of [true, false]) {
          const selector = parseRunMode(run);
          const result = plan(automaticAutoapprove, selector, event);
          const expected: ("review" | "autoapprove")[] = [];
          if (result.review !== "off") expected.push("review");
          if (result.autoapprove) expected.push("autoapprove");
          expect(runCapabilitiesFor(result)).toEqual(expected);
          expect(isAutoapproveEnabled(automaticAutoapprove, selector)).toBe(
            automaticAutoapprove ||
              (selector.kind === "explicit" &&
                selector.capabilities.includes("autoapprove")),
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
    [
      "Autoapprove",
      { kind: "explicit", capabilities: ["autoapprove"], all: false },
    ],
    [
      "review,autoapprove",
      {
        kind: "explicit",
        capabilities: ["review", "autoapprove"],
        all: false,
      },
    ],
    [
      " autoapprove , REVIEW ",
      {
        kind: "explicit",
        capabilities: ["review", "autoapprove"],
        all: false,
      },
    ],
    [
      "review,review,autoapprove",
      {
        kind: "explicit",
        capabilities: ["review", "autoapprove"],
        all: false,
      },
    ],
    ["Risk", { kind: "explicit", capabilities: ["autoapprove"], all: false }],
    [
      "review,risk",
      {
        kind: "explicit",
        capabilities: ["review", "autoapprove"],
        all: false,
      },
    ],
    [
      " risk , REVIEW ",
      {
        kind: "explicit",
        capabilities: ["review", "autoapprove"],
        all: false,
      },
    ],
    [
      "review,risk,autoapprove",
      {
        kind: "explicit",
        capabilities: ["review", "autoapprove"],
        all: false,
      },
    ],
  ])("reads %p as %o", (value, expected) => {
    expect(parseRunMode(value)).toEqual(expected);
  });

  it("warns once per deprecated capability alias when risk is passed", () => {
    const selector = parseRunMode("risk, review, RISK");
    expect(selector).toEqual({
      kind: "explicit",
      capabilities: ["review", "autoapprove"],
      all: false,
    });
    expect(warningSpy.mock.calls).toEqual([
      ["run: risk is deprecated; use autoapprove"],
    ]);

    warningSpy.mockClear();
    parseRunMode("review,autoapprove");
    expect(warningSpy).not.toHaveBeenCalled();
  });

  it.each([
    "both",
    " BOTH ",
    "security",
    "risks",
    "autoapproves",
    "true",
    "constructor",
    "__proto__",
    "toString",
    "valueOf",
    "review,constructor",
    "review,__proto__",
    ",",
    "review,",
    ",autoapprove",
    ",risk",
    "review,,autoapprove",
    "auto,autoapprove",
    "all,review",
    "review,both",
  ])("refuses %p", (value) => {
    expect(() => parseRunMode(value)).toThrow(
      "The run input must be auto, all, or a comma-separated list of review, autoapprove",
    );
  });
});
