/**
 * Command parser for detecting specific @droid commands in GitHub
 * comments and PR bodies. The pure string-parsing portion is platform-
 * agnostic and lives in `src/core/review/triggers/parse-command.ts`;
 * this file owns the GitHub-payload-aware context extraction.
 */

import * as core from "@actions/core";
import type { GitHubContext } from "../context";
import {
  parseDroidCommand,
  parseDroidMentions,
  type DroidCommand,
  type ParsedCommand,
} from "../../core/review/triggers/parse-command";

export type { DroidCommand, ParsedCommand };
export { parseDroidCommand, parseDroidMentions };

/** Emits a deprecation warning when a command was invoked via a deprecated alias. */
export function warnDeprecatedCommand(
  command: ParsedCommand | null | undefined,
): void {
  if (
    command?.command === "autoapprove" &&
    command.deprecatedAlias === "risk"
  ) {
    core.warning("@droid risk is deprecated; use @droid autoapprove");
  }
}

/** The PR or issue description the event carries. */
export function descriptionOf(context: GitHubContext): string | null {
  if (!context.payload) return null;
  if (context.eventName === "pull_request" && "pull_request" in context.payload)
    return context.payload.pull_request.body ?? null;
  if (context.eventName === "issues" && "issue" in context.payload)
    return context.payload.issue.body ?? null;
  return null;
}

/**
 * PR prose is reviewed data, not authorization to mutate branches or state,
 * or to request a manual autoapprove run.
 */
export function asBodyCommand(command: ParsedCommand): ParsedCommand {
  return ["fix", "resolve", "pause", "resume", "autoapprove"].includes(
    command.command,
  )
    ? { ...command, command: "unknown", location: "body" }
    : { ...command, location: "body" };
}

/**
 * Extracts a droid command from the GitHub context
 * @param context The GitHub context from the event
 * @returns ParsedCommand with location info, or null if no command found
 */
export function extractCommandFromContext(
  context: GitHubContext,
): ParsedCommand | null {
  if (!context.payload) {
    return null;
  }

  const description = descriptionOf(context);
  // A description cannot request an autoapprove run, so its
  // `@droid autoapprove` (or deprecated `@droid risk`) must not hide a
  // command the description does carry.
  const bodyCommand = description
    ? parseDroidCommand(description, { prose: ["autoapprove"] })
    : null;
  if (bodyCommand) return asBodyCommand(bodyCommand);

  if (context.eventName === "issue_comment" && "comment" in context.payload) {
    const comment = context.payload.comment;
    if (comment.body) {
      const command = parseDroidCommand(comment.body);
      if (command) {
        return {
          ...command,
          location: "comment",
          timestamp: comment.created_at,
        };
      }
    }
  }

  if (
    context.eventName === "pull_request_review_comment" &&
    "comment" in context.payload
  ) {
    const comment = context.payload.comment;
    if (comment.body) {
      const command = parseDroidCommand(comment.body);
      if (command) {
        return {
          ...command,
          ...(command.command === "unknown" &&
          /(?:\?|^(?:why|what|when|where|who|how|is|are|can|could|would|does|do|explain|tell|please explain)\b)/i.test(
            command.text ?? "",
          )
            ? { command: "question" as const }
            : {}),
          location: "comment",
          timestamp: comment.created_at,
        };
      }
    }
  }

  if (
    context.eventName === "pull_request_review" &&
    "review" in context.payload
  ) {
    const review = context.payload.review;
    if (review.body) {
      const command = parseDroidCommand(review.body);
      if (command) {
        return {
          ...command,
          location: "comment",
          timestamp: review.submitted_at,
        };
      }
    }
  }

  return null;
}
