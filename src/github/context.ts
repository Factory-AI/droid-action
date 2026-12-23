import * as github from "@actions/github";
import {
  reviewConfigFromEnvironment,
  type ReviewUxConfig,
} from "../core/review/config";
import type {
  IssuesEvent,
  IssuesAssignedEvent,
  IssueCommentEvent,
  PullRequestEvent,
  PullRequestReviewEvent,
  PullRequestReviewCommentEvent,
  WorkflowRunEvent,
} from "@octokit/webhooks-types";

// Custom types for GitHub Actions events that aren't webhooks
export type WorkflowDispatchEvent = {
  action?: never;
  inputs?: Record<string, any>;
  ref?: string;
  repository: {
    name: string;
    owner: {
      login: string;
    };
  };
  sender: {
    login: string;
  };
  workflow: string;
};

export type RepositoryDispatchEvent = {
  action: string;
  client_payload?: Record<string, any>;
  repository: {
    name: string;
    owner: {
      login: string;
    };
  };
  sender: {
    login: string;
  };
};

export type ScheduleEvent = {
  action?: never;
  schedule?: string;
  repository: {
    name: string;
    owner: {
      login: string;
    };
  };
};

// Event name constants for better maintainability
const ENTITY_EVENT_NAMES = [
  "issues",
  "issue_comment",
  "pull_request",
  "pull_request_review",
  "pull_request_review_comment",
] as const;

const AUTOMATION_EVENT_NAMES = [
  "workflow_dispatch",
  "repository_dispatch",
  "schedule",
  "workflow_run",
] as const;

// Derive types from constants for better maintainability
type EntityEventName = (typeof ENTITY_EVENT_NAMES)[number];
type AutomationEventName = (typeof AUTOMATION_EVENT_NAMES)[number];

// Common fields shared by all context types
type BaseContext = {
  runId: string;
  eventAction?: string;
  repository: {
    owner: string;
    repo: string;
    full_name: string;
  };
  actor: string;
  inputs: {
    triggerPhrase: string;
    assigneeTrigger: string;
    labelTrigger: string;
    useStickyComment: boolean;
    allowedBots: string;
    allowedNonWriteUsers: string;
    trackProgress: boolean;
    automaticReview: boolean;
    automaticSecurityReview: boolean;
    /** Set by github/run-review.sh, whose session holds no write token. */
    factoryAutomation?: boolean;
    securityModel: string;
    securitySeverityThreshold: string;
    securityBlockOnCritical: boolean;
    securityBlockOnHigh: boolean;
    securityNotifyTeam: string;
    securityScanSchedule: boolean;
    securityScanDays: number;
    ciSteward?: boolean;
    autoFix?: boolean;
    retryMode?: "off" | "always" | "smart";
    maxRetries?: number;
    maxFixAttempts?: number;
    maxRunsPerPr?: number;
    stewardModel?: string;
    instructions?: string;
    configPath?: string;
    reviewConfig?: ReviewUxConfig;
    /** Set by prepare when the run plan reviews despite the event allowlist and draft gate. */
    manualReview?: boolean;
    /** Set by prepare when the workflow asks for autoapprove, which is off in GitHub Actions. */
    autoapproveOff?: boolean;
  };
};

// Context for entity-based events (issues, PRs, comments)
export type ParsedGitHubContext = BaseContext & {
  eventName: EntityEventName;
  payload:
    | IssuesEvent
    | IssueCommentEvent
    | PullRequestEvent
    | PullRequestReviewEvent
    | PullRequestReviewCommentEvent;
  entityNumber: number;
  isPR: boolean;
};

// Context for automation events (workflow_dispatch, repository_dispatch, schedule, workflow_run)
export type AutomationContext = BaseContext & {
  eventName: AutomationEventName;
  payload:
    | WorkflowDispatchEvent
    | RepositoryDispatchEvent
    | ScheduleEvent
    | WorkflowRunEvent;
};

// Union type for all contexts
export type GitHubContext = ParsedGitHubContext | AutomationContext;

export function parseGitHubContext(): GitHubContext {
  const context = github.context;
  const reviewConfig = reviewConfigFromEnvironment();

  const commonFields = {
    runId: process.env.GITHUB_RUN_ID!,
    eventAction: context.payload.action,
    repository: {
      owner: context.repo.owner,
      repo: context.repo.repo,
      full_name: `${context.repo.owner}/${context.repo.repo}`,
    },
    actor: context.actor,
    inputs: {
      triggerPhrase: process.env.TRIGGER_PHRASE ?? "@droid",
      assigneeTrigger: process.env.ASSIGNEE_TRIGGER ?? "",
      labelTrigger: process.env.LABEL_TRIGGER ?? "",
      useStickyComment: process.env.USE_STICKY_COMMENT === "true",
      allowedBots: process.env.ALLOWED_BOTS ?? "",
      allowedNonWriteUsers: process.env.ALLOWED_NON_WRITE_USERS ?? "",
      trackProgress: process.env.TRACK_PROGRESS === "true",
      automaticReview: reviewConfig.automatic_review,
      automaticSecurityReview: reviewConfig.automatic_security_review,
      factoryAutomation: process.env.FACTORY_AUTOMATION === "true",
      securityModel: process.env.SECURITY_MODEL ?? "",
      securitySeverityThreshold: reviewConfig.security_severity_threshold,
      securityBlockOnCritical: reviewConfig.security_block_on_critical,
      securityBlockOnHigh: reviewConfig.security_block_on_high,
      securityNotifyTeam: process.env.SECURITY_NOTIFY_TEAM ?? "",
      securityScanSchedule: process.env.SECURITY_SCAN_SCHEDULE === "true",
      securityScanDays: Math.max(
        1,
        parseInt(process.env.SECURITY_SCAN_DAYS ?? "7", 10) || 7,
      ),
      ciSteward: process.env.CI_STEWARD === "true",
      autoFix: process.env.AUTO_FIX === "true",
      retryMode: parseRetryMode(process.env.RETRY_MODE),
      maxRetries: parseCount(process.env.MAX_RETRIES, 1, 0),
      maxFixAttempts: parseCount(process.env.MAX_FIX_ATTEMPTS, 2, 0),
      maxRunsPerPr: parseCount(process.env.MAX_RUNS_PER_PR, 10, 1),
      stewardModel: process.env.STEWARD_MODEL ?? "",
      instructions: process.env.INSTRUCTIONS ?? "",
      configPath: process.env.CONFIG_PATH ?? ".github/droid-ci.yml",
      reviewConfig,
    },
  };

  switch (context.eventName) {
    case "issues": {
      const payload = context.payload as IssuesEvent;
      return {
        ...commonFields,
        eventName: "issues",
        payload,
        entityNumber: payload.issue.number,
        isPR: false,
      };
    }
    case "issue_comment": {
      const payload = context.payload as IssueCommentEvent;
      return {
        ...commonFields,
        eventName: "issue_comment",
        payload,
        entityNumber: payload.issue.number,
        isPR: Boolean(payload.issue.pull_request),
      };
    }
    case "pull_request":
    case "pull_request_target": {
      const payload = context.payload as PullRequestEvent;
      return {
        ...commonFields,
        eventName: "pull_request",
        payload,
        entityNumber: payload.pull_request.number,
        isPR: true,
      };
    }
    case "pull_request_review": {
      const payload = context.payload as PullRequestReviewEvent;
      return {
        ...commonFields,
        eventName: "pull_request_review",
        payload,
        entityNumber: payload.pull_request.number,
        isPR: true,
      };
    }
    case "pull_request_review_comment": {
      const payload = context.payload as PullRequestReviewCommentEvent;
      return {
        ...commonFields,
        eventName: "pull_request_review_comment",
        payload,
        entityNumber: payload.pull_request.number,
        isPR: true,
      };
    }
    case "workflow_dispatch": {
      return {
        ...commonFields,
        eventName: "workflow_dispatch",
        payload: context.payload as unknown as WorkflowDispatchEvent,
      };
    }
    case "repository_dispatch": {
      return {
        ...commonFields,
        eventName: "repository_dispatch",
        payload: context.payload as unknown as RepositoryDispatchEvent,
      };
    }
    case "schedule": {
      return {
        ...commonFields,
        eventName: "schedule",
        payload: context.payload as unknown as ScheduleEvent,
      };
    }
    case "workflow_run": {
      return {
        ...commonFields,
        eventName: "workflow_run",
        payload: context.payload as unknown as WorkflowRunEvent,
      };
    }
    default:
      throw new Error(`Unsupported event type: ${context.eventName}`);
  }
}

function parseRetryMode(value: string | undefined): "off" | "always" | "smart" {
  return value === "off" || value === "always" ? value : "smart";
}

// `parseInt(...) || fallback` discarded an explicit 0, so max_retries: "0"
// silently became one retry. Only genuinely unparseable input falls back.
function parseCount(
  value: string | undefined,
  fallback: number,
  minimum: number,
): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) ? Math.max(minimum, parsed) : fallback;
}

export function isIssuesEvent(
  context: GitHubContext,
): context is ParsedGitHubContext & { payload: IssuesEvent } {
  return context.eventName === "issues";
}

export function isIssueCommentEvent(
  context: GitHubContext,
): context is ParsedGitHubContext & { payload: IssueCommentEvent } {
  return context.eventName === "issue_comment";
}

export function isPullRequestEvent(
  context: GitHubContext,
): context is ParsedGitHubContext & { payload: PullRequestEvent } {
  return context.eventName === "pull_request";
}

export function isPullRequestReviewEvent(
  context: GitHubContext,
): context is ParsedGitHubContext & { payload: PullRequestReviewEvent } {
  return context.eventName === "pull_request_review";
}

export function isPullRequestReviewCommentEvent(
  context: GitHubContext,
): context is ParsedGitHubContext & { payload: PullRequestReviewCommentEvent } {
  return context.eventName === "pull_request_review_comment";
}

export function isIssuesAssignedEvent(
  context: GitHubContext,
): context is ParsedGitHubContext & { payload: IssuesAssignedEvent } {
  return isIssuesEvent(context) && context.eventAction === "assigned";
}

// Type guard to check if context is an entity context (has entityNumber and isPR)
export function isEntityContext(
  context: GitHubContext,
): context is ParsedGitHubContext {
  return ENTITY_EVENT_NAMES.includes(context.eventName as EntityEventName);
}

// Type guard to check if context is an automation context
export function isAutomationContext(
  context: GitHubContext,
): context is AutomationContext {
  return AUTOMATION_EVENT_NAMES.includes(
    context.eventName as AutomationEventName,
  );
}
