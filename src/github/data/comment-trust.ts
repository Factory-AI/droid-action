import { GITHUB_API_URL } from "../api/config";
import { DROID_APP_BOT_ID } from "../bot-identity";
import { retryWithBackoff } from "../../utils/retry";
import type { ParsedCommand } from "../utils/command-parser";
import {
  isIssueCommentEvent,
  isPullRequestReviewCommentEvent,
  isPullRequestReviewEvent,
  type ParsedGitHubContext,
} from "../context";

export type CommentAuthor = { id?: unknown; login?: unknown } | null;

export type CommentPermissionClient = {
  repos?: {
    getCollaboratorPermissionLevel(options: {
      owner: string;
      repo: string;
      username: string;
    }): Promise<{ data: { user?: CommentAuthor; permission?: unknown } }>;
  };
};

export function triggerCommentAuthor(context: ParsedGitHubContext) {
  if (isIssueCommentEvent(context) || isPullRequestReviewCommentEvent(context))
    return context.payload.comment.user;
  if (isPullRequestReviewEvent(context)) return context.payload.review.user;
  return undefined;
}

const commentReadRetry = {
  initialDelayMs: 250,
  shouldRetry: (error: Error) =>
    "status" in error &&
    typeof error.status === "number" &&
    (error.status === 429 || (error.status >= 500 && error.status < 600)),
};

export async function trustedReviewFocus(
  context: ParsedGitHubContext,
  command: ParsedCommand | null,
  trust: ReturnType<typeof createCommentTrust>,
): Promise<string | undefined> {
  const focus = command?.focus;
  if (
    focus &&
    command?.location === "comment" &&
    !(await trust(triggerCommentAuthor(context)))
  ) {
    console.warn(
      "Omitting review focus: the comment author's repository write access could not be verified.",
    );
    return undefined;
  }
  return focus;
}

/** One instance per target repository and ingestion, never shared across runs. */
export function createCommentTrust(
  rest: CommentPermissionClient,
  owner: string,
  repo: string,
) {
  const decisions = new Map<string, Promise<boolean>>();
  async function check(id: number, login: string): Promise<boolean> {
    try {
      const repos = rest.repos;
      if (!repos?.getCollaboratorPermissionLevel) return false;
      const result = await retryWithBackoff(
        () =>
          repos.getCollaboratorPermissionLevel({
            owner,
            repo,
            username: login,
          }),
        { ...commentReadRetry, quiet: true },
      );
      const data = result?.data;
      return (
        data?.user?.id === id &&
        typeof data.user.login === "string" &&
        data.user.login.toLowerCase() === login &&
        typeof data.permission === "string" &&
        ["write", "maintain", "admin"].includes(data.permission)
      );
    } catch (error) {
      const status =
        error instanceof Error && "status" in error ? error.status : undefined;
      if (status !== 403 && status !== 404) {
        console.warn(
          "Could not verify a comment author's repository access; omitting their comments.",
        );
      }
      return false;
    }
  }
  return (author: CommentAuthor | undefined): Promise<boolean> => {
    if (
      typeof author?.id !== "number" ||
      !Number.isSafeInteger(author.id) ||
      author.id <= 0 ||
      typeof author.login !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9_-]*(?:\[bot\])?$/.test(author.login)
    ) {
      return Promise.resolve(false);
    }
    // The pinned Factory account ID is authoritative only on GitHub.com.
    if (
      author.id === DROID_APP_BOT_ID &&
      GITHUB_API_URL.replace(/\/$/, "") === "https://api.github.com"
    ) {
      return Promise.resolve(true);
    }
    const login = author.login.toLowerCase();
    const key = `${author.id}:${login}`;
    const existing = decisions.get(key);
    if (existing) return existing;
    const pending = check(author.id, login);
    decisions.set(key, pending);
    return pending;
  };
}

export async function trustedComments<T>(
  comments: readonly T[],
  author: (comment: T) => CommentAuthor | undefined,
  trusted: ReturnType<typeof createCommentTrust>,
): Promise<T[]> {
  const result: T[] = [];
  // Bound concurrent permission requests while preserving API order.
  for (let start = 0; start < comments.length; start += 10) {
    const slice = comments.slice(start, start + 10);
    const decisions = await Promise.all(
      slice.map((comment) => trusted(author(comment))),
    );
    result.push(...slice.filter((_, index) => decisions[index]));
  }
  return result;
}

export async function collectCommentPages<T>(
  list: (page: number) => Promise<{ data: T[] }>,
  perPage: number,
): Promise<T[]> {
  const result: T[] = [];
  for await (const page of iterateCommentPages(list, perPage)) {
    result.push(...page);
  }
  return result;
}

export async function* iterateCommentPages<T>(
  list: (page: number) => Promise<{ data: T[] }>,
  perPage: number,
): AsyncGenerator<T[]> {
  if (!Number.isInteger(perPage) || perPage < 1 || perPage > 100)
    throw new Error("Invalid GitHub comment page size");
  for (let page = 1; ; page++) {
    // Retry the same read without restarting pagination or duplicating prior results.
    const { data } = await retryWithBackoff(() => list(page), commentReadRetry);
    yield data;
    if (data.length < perPage) return;
  }
}
