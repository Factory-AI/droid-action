import { GITHUB_SERVER_URL } from "../api/config";
import type { ReviewPostOutcome } from "../../core/review/tracking/types";
import {
  details,
  fenced,
  friendlyReviewError,
  type ReviewErrorCode,
} from "../../core/review/render";
import { redactCredentials } from "../../utils/redact-credentials";
import {
  prepareDroidTrackingCommentBody,
  readPrCommentRunType,
  type PrCommentKind,
  type PrCommentRunType,
} from "./comments/common";

export type ExecutionDetails = {
  cost_usd?: number;
  duration_ms?: number;
  duration_api_ms?: number;
};

export type CommentUpdateInput = {
  currentBody: string;
  actionFailed: boolean;
  executionDetails: ExecutionDetails | null;
  jobUrl: string;
  branchLink?: string;
  prLink?: string;
  branchName?: string;
  triggerUsername?: string;
  errorDetails?: string;
  errorCode?: ReviewErrorCode;
  notice?: string;
  securityReviewRan?: boolean;
  review?: ReviewPostOutcome | null;
  prCommentRunType?: PrCommentRunType;
  prCommentKind?: PrCommentKind;
};

const MODEL_POLICY_ERROR_PATTERN =
  /not available due to your organization['’]s security settings|requires explicit organization opt-in/i;

const INVALID_MODEL_ERROR_PATTERN = /Invalid model:/i;

const MODEL_OVERRIDES_DOCS_URL =
  "https://github.com/Factory-AI/droid-action#advanced-model-overrides";

const MODEL_POLICY_FIX =
  "Remove the `review_model` input (or `security_model` / `fill_model`) to " +
  "use the recommended default, or set it to a " +
  `[model tier alias](${MODEL_OVERRIDES_DOCS_URL}) approved by your ` +
  "organization.";

const MODEL_POLICY_HINT =
  "> [!TIP]\n" +
  "> The selected model is not allowed by your organization's model policy. " +
  MODEL_POLICY_FIX;

const INVALID_MODEL_FIX =
  "Remove the `review_model` input (or `security_model` / `fill_model`) to " +
  "use the recommended default, or set it to a " +
  `[model tier alias](${MODEL_OVERRIDES_DOCS_URL}).`;

const INVALID_MODEL_HINT =
  "> [!TIP]\n" +
  "> The selected model is not a recognized model id. " +
  INVALID_MODEL_FIX;

export const SECURITY_REVIEW_BADGE =
  "![Security Review](https://img.shields.io/badge/security%20review-ran-blue)";

export function ensureProperlyEncodedUrl(url: string): string | null {
  try {
    // First, try to parse the URL to see if it's already properly encoded
    new URL(url);
    if (url.includes(" ")) {
      const [baseUrl, queryString] = url.split("?");
      if (queryString) {
        // Parse query parameters and re-encode them properly
        const params = new URLSearchParams();
        const pairs = queryString.split("&");
        for (const pair of pairs) {
          const [key, value = ""] = pair.split("=");
          if (key) {
            // Decode first in case it's partially encoded, then encode properly
            params.set(key, decodeURIComponent(value));
          }
        }
        return `${baseUrl}?${params.toString()}`;
      }
      // If no query string, just encode spaces
      return url.replace(/ /g, "%20");
    }
    return url;
  } catch (e) {
    // If URL parsing fails, try basic fixes
    try {
      // Replace spaces with %20
      let fixedUrl = url.replace(/ /g, "%20");

      // Ensure colons in parameter values are encoded (but not in http:// or after domain)
      const urlParts = fixedUrl.split("?");
      if (urlParts.length > 1 && urlParts[1]) {
        const [baseUrl, queryString] = urlParts;
        // Encode colons in the query string that aren't already encoded
        const fixedQuery = queryString.replace(/([^%]|^):(?!%2F%2F)/g, "$1%3A");
        fixedUrl = `${baseUrl}?${fixedQuery}`;
      }

      // Try to validate the fixed URL
      new URL(fixedUrl);
      return fixedUrl;
    } catch {
      // If we still can't create a valid URL, return null
      return null;
    }
  }
}

export function updateCommentBody(input: CommentUpdateInput): string {
  const originalBody = input.currentBody;
  const {
    executionDetails,
    jobUrl,
    branchLink,
    prLink,
    actionFailed,
    branchName,
    errorDetails,
    errorCode,
    notice,
    securityReviewRan,
    review,
  } = input;

  // Extract content from the original comment body
  // First, remove the in-progress message (and support legacy wording),
  // including the automatic review/security variants, so a failed run does
  // not keep saying "Droid is reviewing code…" under the error header.
  const workingPattern =
    /Droid is (?:working|reviewing code and running a security check|reviewing code|running a security check)[…\.]{1,3}(?:\s*<img[^>]*>)?/i;
  let bodyContent = originalBody.replace(workingPattern, "").trim();

  // Remove initial placeholder follow-up text when present
  bodyContent = bodyContent.replace(
    /^(?:I['’]ll|I will) analyze this and get back to you\.?(?:\s*\n)?/im,
    "",
  );

  // Strip any previous completion headers (success or error) to avoid duplication
  bodyContent = bodyContent.replace(
    /^\*\*(?:Droid finished[^\n]*|Droid reviewed this PR[^\n]*|Droid encountered an error[^\n]*)\*\*.*$/gim,
    "",
  );
  bodyContent = bodyContent.trim();

  // Check if there's a PR link in the content
  let prLinkFromContent = "";

  // Match the entire markdown link structure
  const prLinkPattern = /\[Create .* PR\]\((.*)\)$/m;
  const prLinkMatch = bodyContent.match(prLinkPattern);

  if (prLinkMatch && prLinkMatch[1]) {
    const encodedUrl = ensureProperlyEncodedUrl(prLinkMatch[1]);
    if (encodedUrl) {
      prLinkFromContent = encodedUrl;
      // Remove the PR link from the content
      bodyContent = bodyContent.replace(prLinkMatch[0], "").trim();
    }
  }

  // Calculate duration string if available
  let durationStr = "";
  if (executionDetails?.duration_ms !== undefined) {
    const totalSeconds = Math.round(executionDetails.duration_ms / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    durationStr = minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
  }

  // Build the header
  let header = "";

  if (actionFailed) {
    header = "**Droid encountered an error";
    if (durationStr) {
      header += ` after ${durationStr}`;
    }
    header += "**";
  } else {
    header =
      review ||
      input.prCommentRunType ||
      readPrCommentRunType(originalBody, input.prCommentKind ?? "issue-comment")
        ? "**Droid reviewed this PR"
        : "**Droid finished";
    if (durationStr) {
      header += ` in ${durationStr}`;
    }
    header += "**";
  }

  // Add links section
  let links = ` · [View job](${jobUrl})`;

  // Add branch name with link
  if (branchName || branchLink) {
    let finalBranchName = branchName;
    let branchUrl = "";

    if (branchLink) {
      // Extract the branch URL from the link
      const urlMatch = branchLink.match(/\((https:\/\/.*)\)/);
      if (urlMatch && urlMatch[1]) {
        branchUrl = urlMatch[1];
      }

      // Extract branch name from link if not provided
      if (!finalBranchName) {
        const branchNameMatch = branchLink.match(/tree\/([^"'\)]+)/);
        if (branchNameMatch) {
          finalBranchName = branchNameMatch[1];
        }
      }
    }

    // If we don't have a URL yet but have a branch name, construct it
    if (!branchUrl && finalBranchName) {
      // Extract owner/repo from jobUrl
      const repoMatch = jobUrl.match(/github\.com\/([^\/]+)\/([^\/]+)\//);
      if (repoMatch) {
        branchUrl = `${GITHUB_SERVER_URL}/${repoMatch[1]}/${repoMatch[2]}/tree/${finalBranchName}`;
      }
    }

    if (finalBranchName && branchUrl) {
      links += ` · [\`${finalBranchName}\`](${branchUrl})`;
    } else if (finalBranchName) {
      links += ` · \`${finalBranchName}\``;
    }
  }

  // Add PR link (either from content or provided)
  const prUrl =
    prLinkFromContent || (prLink ? prLink.match(/\(([^)]+)\)/)?.[1] : "");
  if (prUrl) {
    links += ` · [Create PR ➔](${prUrl})`;
  }

  // Build the new body with blank line between header and separator
  let newBody = `${header}${links}`;

  // Add error details if available
  if (actionFailed && (errorDetails || errorCode)) {
    const friendly = friendlyReviewError(
      errorDetails ?? "",
      "github",
      errorCode,
    );
    newBody += `\n\n> [!WARNING]\n> ${friendly.message}\n>\n> ${friendly.retry}`;
    if (errorDetails) {
      newBody += `\n\n${details("Error details", fenced(redactCredentials(errorDetails)))}`;
    }
    if (errorCode === "model_policy_blocked") {
      newBody += `\n\n> [!TIP]\n> ${MODEL_POLICY_FIX}`;
    } else if (
      !errorCode &&
      errorDetails &&
      MODEL_POLICY_ERROR_PATTERN.test(errorDetails)
    ) {
      newBody += `\n\n${MODEL_POLICY_HINT}`;
    } else if (errorCode === "invalid_model") {
      newBody += `\n\n> [!TIP]\n> ${INVALID_MODEL_FIX}`;
    } else if (
      !errorCode &&
      errorDetails &&
      INVALID_MODEL_ERROR_PATTERN.test(errorDetails)
    ) {
      newBody += `\n\n${INVALID_MODEL_HINT}`;
    }
  }

  // Surface model fallback notices (e.g. review model blocked by org policy)
  if (notice) {
    newBody += `\n\n> [!NOTE]\n> ${notice}`;
  }

  newBody += `\n\n---\n`;

  // Clean up the body content
  // Remove any existing View job run, branch links from the bottom
  bodyContent = bodyContent.replace(/\n?\[View job(?: run)?\]\([^\)]+\)/g, "");
  bodyContent = bodyContent.replace(/\n?\[View branch\]\([^\)]+\)/g, "");

  // Remove stale model-policy notices from previous runs
  bodyContent = bodyContent
    .replace(/^> \[!(?:NOTE|TIP)\]\r?\n(?:^>.*(?:\r?\n)?)+/gim, (block) =>
      /model policy/i.test(block) ? "" : block,
    )
    .trim();

  // Remove any existing duration info at the bottom
  bodyContent = bodyContent.replace(/\n*---\n*Duration: [0-9]+m? [0-9]+s/g, "");

  const securityRan =
    securityReviewRan ||
    input.prCommentRunType === "droid-security-review" ||
    input.prCommentRunType === "droid-review-and-security";
  bodyContent = bodyContent.replace(
    /!\[Security Review\]\(https:\/\/img\.shields\.io\/badge\/security%20review-ran-blue\)\s*/g,
    "",
  );
  if (securityRan) {
    bodyContent =
      `🔒 Security review: ${actionFailed ? "could not finish" : "no findings"}.\n\n${bodyContent}`.trim();
  }

  if (review) {
    const reviewContent: string[] = [];
    const summary = review.summaryBody?.trim();
    if (summary) reviewContent.push(summary);

    const counts: string[] = [];
    if (typeof review.posted === "number") {
      counts.push(
        `${review.posted} inline ${review.posted === 1 ? "comment" : "comments"} posted`,
      );
    }
    if (
      typeof review.fallbackPosted === "number" &&
      review.fallbackPosted > 0
    ) {
      counts.push(
        `${review.fallbackPosted} ${
          review.fallbackPosted === 1 ? "finding" : "findings"
        } posted in the review body`,
      );
    }
    if (typeof review.failed === "number" && review.failed > 0) {
      counts.push(
        `${review.failed} ${review.failed === 1 ? "finding" : "findings"} could not be posted`,
      );
    }
    if (typeof review.skipped === "number" && review.skipped > 0) {
      counts.push(`${review.skipped} skipped`);
    }
    if (counts.length > 0) reviewContent.push(counts.join(" · "));

    if (reviewContent.length > 0) {
      bodyContent = reviewContent.join("\n\n");
      if (securityRan) {
        bodyContent = `🔒 Security review: ${actionFailed ? "could not finish" : (review.posted ?? 0) + (review.fallbackPosted ?? 0) > 0 ? `${(review.posted ?? 0) + (review.fallbackPosted ?? 0)} finding${(review.posted ?? 0) + (review.fallbackPosted ?? 0) === 1 ? "" : "s"}` : "no findings"}.\n\n${bodyContent}`;
      }
    }
  }

  // Add the cleaned body content
  newBody += bodyContent;

  if (
    !input.prCommentRunType &&
    !readPrCommentRunType(originalBody, input.prCommentKind ?? "issue-comment")
  ) {
    return redactCredentials(newBody.trim());
  }
  return prepareDroidTrackingCommentBody(
    redactCredentials(newBody.trim()),
    originalBody,
    input.prCommentRunType,
    input.prCommentKind,
  );
}
