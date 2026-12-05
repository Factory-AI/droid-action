#!/usr/bin/env bun

import * as core from "@actions/core";
import {
  isIssuesEvent,
  isIssueCommentEvent,
  isPullRequestEvent,
  isPullRequestReviewEvent,
  isPullRequestReviewCommentEvent,
} from "../context";
import type { ParsedGitHubContext } from "../context";
import { extractCommandFromContext } from "../utils/command-parser";
import { withoutMarkdownCode } from "../../core/review/triggers/parse-command";

export function checkContainsTrigger(context: ParsedGitHubContext): boolean {
  const {
    inputs: { triggerPhrase },
  } = context;

  // Check for specific /droid commands (fill, review)
  const command = extractCommandFromContext(context);
  if (command) {
    console.log(
      `Detected /droid ${command.command} command, triggering action`,
    );
    if (command.raw.startsWith("@")) {
      console.warn(
        "Deprecated: the '@' + 'droid' trigger notifies an unrelated GitHub user account. Use '/droid' instead.",
      );
    }
    return true;
  }

  // TODO: Assignee trigger - disabled until instruct mode is implemented.
  // Currently routes to review mode which throws on non-PR contexts.
  // if (isIssuesAssignedEvent(context)) {
  //   let triggerUser = assigneeTrigger.replace(/^@/, "");
  //   const assigneeUsername = context.payload.assignee?.login || "";
  //   if (triggerUser && assigneeUsername === triggerUser) {
  //     console.log(`Issue assigned to trigger user '${triggerUser}'`);
  //     return true;
  //   }
  // }

  // TODO: Label trigger - disabled until instruct mode is implemented.
  // Currently routes to review mode which throws on non-PR contexts.
  // if (isIssuesEvent(context) && context.eventAction === "labeled") {
  //   const labelName = (context.payload as any).label?.name || "";
  //   if (labelTrigger && labelName === labelTrigger) {
  //     console.log(`Issue labeled with trigger label '${labelTrigger}'`);
  //     return true;
  //   }
  // }

  // Check for issue body and title trigger on issue creation
  if (isIssuesEvent(context) && context.eventAction === "opened") {
    const issueBody = withoutMarkdownCode(context.payload.issue.body || "");
    const issueTitle = withoutMarkdownCode(context.payload.issue.title || "");
    // Check for exact match with word boundaries or punctuation
    const regex = new RegExp(
      `(^|\\s)${escapeRegExp(triggerPhrase)}([\\s.,!?;:]|$)`,
    );

    // Check in body
    if (regex.test(issueBody)) {
      console.log(
        `Issue body contains exact trigger phrase '${triggerPhrase}'`,
      );
      return true;
    }

    // Check in title
    if (regex.test(issueTitle)) {
      console.log(
        `Issue title contains exact trigger phrase '${triggerPhrase}'`,
      );
      return true;
    }
  }

  // Check for pull request body and title trigger
  if (isPullRequestEvent(context)) {
    const prBody = withoutMarkdownCode(context.payload.pull_request.body || "");
    const prTitle = withoutMarkdownCode(
      context.payload.pull_request.title || "",
    );
    // Check for exact match with word boundaries or punctuation
    const regex = new RegExp(
      `(^|\\s)${escapeRegExp(triggerPhrase)}([\\s.,!?;:]|$)`,
    );

    // Check in body
    if (regex.test(prBody)) {
      console.log(
        `Pull request body contains exact trigger phrase '${triggerPhrase}'`,
      );
      return true;
    }

    // Check in title
    if (regex.test(prTitle)) {
      console.log(
        `Pull request title contains exact trigger phrase '${triggerPhrase}'`,
      );
      return true;
    }
  }

  // Check for pull request review body trigger
  if (
    isPullRequestReviewEvent(context) &&
    (context.eventAction === "submitted" || context.eventAction === "edited")
  ) {
    const reviewBody = withoutMarkdownCode(context.payload.review.body || "");
    // Check for exact match with word boundaries or punctuation
    const regex = new RegExp(
      `(^|\\s)${escapeRegExp(triggerPhrase)}([\\s.,!?;:]|$)`,
    );
    if (regex.test(reviewBody)) {
      console.log(
        `Pull request review contains exact trigger phrase '${triggerPhrase}'`,
      );
      return true;
    }
  }

  // Check for comment trigger
  if (
    isIssueCommentEvent(context) ||
    isPullRequestReviewCommentEvent(context)
  ) {
    const commentBody = isIssueCommentEvent(context)
      ? context.payload.comment.body
      : context.payload.comment.body;
    // Check for exact match with word boundaries or punctuation
    const regex = new RegExp(
      `(^|\\s)${escapeRegExp(triggerPhrase)}([\\s.,!?;:]|$)`,
    );
    if (regex.test(withoutMarkdownCode(commentBody))) {
      console.log(`Comment contains exact trigger phrase '${triggerPhrase}'`);
      return true;
    }
  }

  console.log(`No trigger was met for ${triggerPhrase}`);

  return false;
}

export function escapeRegExp(string: string) {
  return string.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export async function checkTriggerAction(context: ParsedGitHubContext) {
  const containsTrigger = checkContainsTrigger(context);
  core.setOutput("contains_trigger", containsTrigger.toString());
  return containsTrigger;
}
