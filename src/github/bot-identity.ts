import * as core from "@actions/core";
import { retryWithBackoff } from "../utils/retry";
import type { Octokits } from "./api/client";

// Stable GitHub user ID and REST login of the Factory Droid App.
export const DROID_APP_BOT_ID = 138933559;
const DROID_APP_BOT_LOGIN = "factory-droid[bot]";

type BotCommentAuthor =
  | { id?: number; login?: string; type?: string }
  | null
  | undefined;

/**
 * The login of the account the token posts as, or undefined when GitHub does
 * not say. A failure is warned about once, since an unknown identity changes
 * which comments a run treats as its own.
 */
export async function viewerLogin(
  octokit: {
    graphql: <T>(query: string) => Promise<T>;
  },
  botLookup?: Octokits["rest"],
): Promise<string | undefined> {
  try {
    const result = await retryWithBackoff(
      () =>
        octokit.graphql<{
          viewer: { login: string; databaseId: number | null };
        }>("query DroidViewer { viewer { login databaseId } }"),
      { initialDelayMs: 250, maxDelayMs: 1000, quiet: true },
    );
    const { login, databaseId } = result.viewer;
    // A suffixless login can also belong to a different human account.
    if (botLookup && databaseId && !login.endsWith("[bot]")) {
      try {
        const { data } = await botLookup.request("GET /user/{account_id}", {
          account_id: databaseId,
        });
        if (
          data.id === databaseId &&
          data.type === "Bot" &&
          data.login.toLowerCase() === `${login.toLowerCase()}[bot]`
        )
          return data.login;
      } catch {
        // Keep the authenticated spelling when REST cannot verify the alias.
      }
    }
    return login;
  } catch (error) {
    core.warning(
      `Droid could not read the login of the account it posts as (${error instanceof Error ? error.message : String(error)}); it treats comments from the Factory Droid App as its own unless DROID_BOT_LOGIN is set.`,
    );
    return undefined;
  }
}

/**
 * Whether the author is the bot this run posts as: DROID_BOT_LOGIN, else the
 * token's viewer. Hosted and CI reviews can run on one pull request as
 * different GitHub Apps, so a run must not take another App's comments as its
 * own. The pinned App ID counts only for a run that posts as that App, or one
 * whose identity GitHub did not report.
 */
export function isOwnBotAuthor(
  author: BotCommentAuthor,
  viewer?: string,
): boolean {
  // GitHub logins are case-insensitive.
  const login = (process.env.DROID_BOT_LOGIN || viewer)?.toLowerCase();
  if (
    author?.id === DROID_APP_BOT_ID &&
    (!login || login === DROID_APP_BOT_LOGIN)
  )
    return true;
  const authorLogin = author?.login?.toLowerCase();
  return (
    !!login &&
    !!authorLogin &&
    (authorLogin === login ||
      // GitHub's GraphQL API names a bot without the "[bot]" its REST API adds.
      (author?.type === "Bot" && `${authorLogin}[bot]` === login))
  );
}
