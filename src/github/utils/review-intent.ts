import type { GitHubContext } from "../context";
import {
  asBodyCommand,
  descriptionOf,
  extractCommandFromContext,
  parseDroidMentions,
  type ParsedCommand,
} from "./command-parser";

/** The command the parser keyed on, without separators or later description prose. */
function commandKey(command: ParsedCommand): string {
  const named = command.raw.replace(/^@droid/i, "");
  const words =
    command.command === "unknown" && !named.trim()
      ? /^[^\s,:;.!?]*/.exec(command.text ?? "")![0]
      : named;
  return JSON.stringify([
    command.command,
    words
      .replace(/[\s,:;.!?]+/g, " ")
      .trim()
      .toLowerCase(),
    command.fullReview ?? false,
    command.focus ?? "",
  ]);
}

/**
 * A description keeps its @droid mentions across pushes and edits, so a body
 * command is new only when this event opened the entity or edited it in.
 */
export function isNewBodyCommand(
  context: GitHubContext,
  command: ParsedCommand,
): boolean {
  if (command.location !== "body" || context.eventAction === "opened")
    return true;
  if (context.eventAction !== "edited") return false;
  const changes = "changes" in context.payload ? context.payload.changes : null;
  if (!changes || typeof changes !== "object" || !("body" in changes))
    return false;
  const body = changes.body;
  if (
    !body ||
    typeof body !== "object" ||
    !("from" in body) ||
    (typeof body.from !== "string" && body.from !== null)
  )
    return false;
  const previous = new Set(
    parseDroidMentions(body.from ?? "").map((mention) =>
      commandKey(asBodyCommand(mention)),
    ),
  );
  // Every unrecognized mention gets the same help reply, so any new one counts.
  const current =
    command.command === "unknown"
      ? parseDroidMentions(descriptionOf(context) ?? "").map(asBodyCommand)
      : [command];
  return current.some((mention) => !previous.has(commandKey(mention)));
}

/** Whether this run reviews as a manual request, including when its run plan says so. */
export function isManualReviewRequest(
  context: GitHubContext,
  mode: "code" | "security" = "code",
): boolean {
  return (
    context.inputs.manualReview === true ||
    isRequestedManualReview(context, mode)
  );
}

/**
 * Whether the event itself asks for a review. A persistent description hint
 * is not a new request on every push.
 */
export function isRequestedManualReview(
  context: GitHubContext,
  mode: "code" | "security" = "code",
): boolean {
  if (context.eventName !== "pull_request") return true;
  if (
    mode === "security"
      ? context.inputs.automaticSecurityReview
      : context.inputs.automaticReview
  )
    return false;
  const command = extractCommandFromContext(context);
  if (
    command?.location !== "body" ||
    !(
      mode === "security"
        ? ["security", "security-full"]
        : ["default", "review"]
    ).includes(command.command)
  )
    return false;
  return isNewBodyCommand(context, command);
}
