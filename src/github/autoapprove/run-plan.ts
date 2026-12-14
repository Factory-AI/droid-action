import * as core from "@actions/core";
import type { ParsedCommand } from "../../core/review/triggers/parse-command";

export const RUN_CAPABILITIES = ["review", "autoapprove"] as const;
export type RunCapability = (typeof RUN_CAPABILITIES)[number];

const DEPRECATED_CAPABILITY_ALIASES: Record<string, RunCapability> = {
  risk: "autoapprove",
};

/** Maps a normalized capability token (or deprecated alias) to its canonical capability. */
export function resolveRunCapability(
  token: string,
): { capability: RunCapability; deprecatedAlias?: string } | undefined {
  const direct = RUN_CAPABILITIES.find((candidate) => candidate === token);
  if (direct) return { capability: direct };
  if (Object.hasOwn(DEPRECATED_CAPABILITY_ALIASES, token)) {
    return {
      capability: DEPRECATED_CAPABILITY_ALIASES[token]!,
      deprecatedAlias: token,
    };
  }
  return undefined;
}

export type RunSelector =
  | { kind: "auto" }
  | { kind: "explicit"; capabilities: readonly RunCapability[]; all: boolean };

const SUPPORTED_CAPABILITY_LIST = RUN_CAPABILITIES.join(", ");

/**
 * Empty or `auto` keeps event-driven defaults; `all` selects every supported
 * capability; otherwise a comma-separated list of capabilities (case- and
 * order-insensitive, deduped, sorted canonically). The deprecated `risk`
 * alias is normalized to `autoapprove` with a warning. Anything else fails the run.
 */
export function parseRunMode(value: string | undefined): RunSelector {
  const normalized = (value ?? "").trim().toLowerCase();
  if (!normalized || normalized === "auto") return { kind: "auto" };
  if (normalized === "all") {
    return { kind: "explicit", capabilities: [...RUN_CAPABILITIES], all: true };
  }

  const parts = normalized.split(",").map((segment) => segment.trim());
  const seen = new Set<RunCapability>();
  const warnedAliases = new Set<string>();
  for (const part of parts) {
    const resolved = resolveRunCapability(part);
    if (!resolved) {
      throw new Error(
        `The run input must be auto, all, or a comma-separated list of ${SUPPORTED_CAPABILITY_LIST}, not ${JSON.stringify(value)}.`,
      );
    }
    if (
      resolved.deprecatedAlias &&
      !warnedAliases.has(resolved.deprecatedAlias)
    ) {
      warnedAliases.add(resolved.deprecatedAlias);
      core.warning(
        `run: ${resolved.deprecatedAlias} is deprecated; use ${resolved.capability}`,
      );
    }
    seen.add(resolved.capability);
  }

  const capabilities = RUN_CAPABILITIES.filter((candidate) =>
    seen.has(candidate),
  );
  return { kind: "explicit", capabilities, all: false };
}

/**
 * Whether autoapprove is enabled by configuration or explicit `run:`
 * selection (`autoapprove`, `review,autoapprove`, `all`).
 */
export function isAutoapproveEnabled(
  automaticAutoapprove: boolean,
  run: RunSelector,
): boolean {
  return (
    automaticAutoapprove ||
    (run.kind === "explicit" && run.capabilities.includes("autoapprove"))
  );
}

export function formatRunSelector(selector: RunSelector): string {
  if (selector.kind === "auto") return "auto";
  if (selector.all) return "all";
  return selector.capabilities.join(",");
}

export type RunPlanInput = {
  /** Configured automatic_autoapprove, or deprecated aliases automatic_risk_assessment / risk_assessment. */
  automaticAutoapprove: boolean;
  run: RunSelector;
  eventName: string;
  eventAction?: string;
  isPR: boolean;
  isDraft: boolean;
  /** The parsed command of a comment event. */
  command?: ParsedCommand;
  /** autoapprove_pr_number (or deprecated risk_pr_number), which makes a workflow_dispatch an autoapprove request. */
  autoapprovePrNumber?: string;
};

export type RunPlan = {
  /** `auto` keeps today's trigger rules; `manual` skips the event allowlist and draft gate. */
  review: "auto" | "manual" | "off";
  autoapprove: boolean;
  autoapproveManual: boolean;
  /** One line for the log. */
  reason: string;
};

/** Derives canonical ordered capabilities from a plan's review and autoapprove decisions. */
export function runCapabilitiesFor(
  plan: Pick<RunPlan, "review" | "autoapprove">,
): RunCapability[] {
  const capabilities: RunCapability[] = [];
  if (plan.review !== "off") capabilities.push("review");
  if (plan.autoapprove) capabilities.push("autoapprove");
  return capabilities;
}

function makePlan(
  review: RunPlan["review"],
  autoapprove: boolean,
  autoapproveManual: boolean,
  reason: string,
): RunPlan {
  return { review, autoapprove, autoapproveManual, reason };
}

// The events after which the head Factory scored may no longer be the head.
const SCORED_PR_ACTIONS = [
  "opened",
  "reopened",
  "ready_for_review",
  "synchronize",
];

/**
 * Decides once, from the event, which capabilities run (review, autoapprove, or both).
 * Only the review steps' existing trigger rules and the backend's begin
 * decision narrow it further.
 */
export function resolveRunPlan(input: RunPlanInput): RunPlan {
  const prComment = input.eventName === "issue_comment" && input.isPR;
  const written = prComment ? input.command?.command : undefined;
  // A deleted comment still carries its body, which no longer asks for an
  // assessment. The review's own trigger rules are left to read it.
  const deleted = input.eventAction === "deleted";
  const command = deleted ? undefined : written;

  const autoapproveEnabled = isAutoapproveEnabled(
    input.automaticAutoapprove,
    input.run,
  );

  // Explicit requests. Both already passed a write-access check: dispatch
  // needs write access to start, and a comment's actor is checked before the
  // plan is made. A comment is honoured only where the workflow opted in to
  // autoapprove; elsewhere tag mode answers that it is unavailable. A
  // dispatch names autoapprove_pr_number in the workflow file, which is its opt-in.
  if (command === "autoapprove" && autoapproveEnabled)
    return makePlan(
      "off",
      true,
      true,
      "@droid autoapprove comment: autoapprove only, as a manual request",
    );
  if (written === "autoapprove" && autoapproveEnabled)
    // Neither assessed nor answered as unavailable, which it is not.
    return makePlan(
      "off",
      false,
      false,
      "deleted @droid autoapprove comment: nothing to do",
    );
  if (
    input.eventName === "workflow_dispatch" &&
    input.autoapprovePrNumber?.trim()
  )
    return makePlan(
      "off",
      true,
      true,
      "workflow_dispatch with autoapprove_pr_number: autoapprove only, as a manual request",
    );

  const prEvent =
    input.eventName === "pull_request" ||
    input.eventName === "pull_request_target";
  const scored = prEvent && SCORED_PR_ACTIONS.includes(input.eventAction ?? "");
  const event = `${input.eventName}${input.eventAction ? ` ${input.eventAction}` : ""}${input.isDraft ? " (draft)" : ""}`;

  if (input.run.kind === "explicit") {
    const wantsReview = input.run.capabilities.includes("review");
    const wantsAutoapprove = input.run.capabilities.includes("autoapprove");
    const selectorLabel = formatRunSelector(input.run);

    if (wantsReview && !wantsAutoapprove) {
      return makePlan(
        "auto",
        false,
        false,
        `run: ${selectorLabel}, ${event}: review per config, no automatic autoapprove`,
      );
    }
    if (!wantsReview && wantsAutoapprove) {
      return makePlan(
        "off",
        scored,
        false,
        `run: ${selectorLabel}, ${event}: ${scored ? "autoapprove only" : "nothing to do"}`,
      );
    }
    if (wantsReview && wantsAutoapprove) {
      // A conversation doesn't change the code, so only a push-like event or
      // an @droid review comment is assessed.
      const assessed = scored || command === "review" || command === "default";
      return makePlan(
        "manual",
        assessed,
        false,
        `run: ${selectorLabel}, ${event}: ${assessed ? "review, then autoapprove" : "review, no autoapprove"}`,
      );
    }
  }

  if (!autoapproveEnabled)
    return makePlan(
      "auto",
      false,
      false,
      "automatic_autoapprove is off: review per config, no autoapprove",
    );

  if (command === "review" || command === "default")
    return makePlan(
      "manual",
      true,
      false,
      "auto, @droid review comment: review, then autoapprove",
    );
  if (prEvent)
    return makePlan(
      "auto",
      // Drafts are assessed too: begin withdraws approvals of older commits.
      scored,
      false,
      `auto, ${event}: ${scored ? "review per config, then autoapprove" : "review per config, no autoapprove"}`,
    );
  return makePlan(
    "auto",
    false,
    false,
    `auto, ${event}: review per config, no autoapprove`,
  );
}
