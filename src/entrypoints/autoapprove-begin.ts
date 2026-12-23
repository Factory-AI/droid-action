#!/usr/bin/env bun

/**
 * First step of the autoapprove action: asks Factory what to do with this
 * run's pull request. When the answer is to judge it, the settle step is
 * frozen and what Factory served is written to an owner-only plan file for
 * the assess and settle steps. Nothing from that answer is printed; the lease
 * token, if any, leaves only as a masked step output for the settle step.
 */

import * as core from "@actions/core";
import { rm } from "node:fs/promises";
import { createOctokit } from "../github/api/client";
import { checkHumanActor } from "../github/validation/actor";
import { checkWritePermissions } from "../github/validation/permissions";
import {
  beginAutoapprove,
  getAutoapproveOidcToken,
} from "../github/autoapprove/client";
import {
  describeFailure,
  parseFlag,
  requiredEnv,
  writePrivateJson,
} from "../core/autoapprove/plan";
import {
  AUTOAPPROVE_CAPABILITIES,
  AUTOAPPROVE_DEFAULT_API_BASE_URL,
  AUTOAPPROVE_UNKNOWN_ACTION,
  AUTOAPPROVE_WORKFLOW_NOT_TRUSTED,
  type AutoapprovePlan,
} from "../core/autoapprove/types";
import {
  autoapprovePlanPath,
  autoapproveResultPath,
  buildAutoapproveRun,
  parseReviewConfig,
  parseReviewOutcome,
  readEvent,
  resolveTarget,
} from "../github/autoapprove/event";
import { isForkEvent } from "../github/autoapprove/pull-request";
import { freezeReviewRuntime } from "../prepare/review-runtime";

export const WORKFLOW_NOT_TRUSTED_WARNING_TITLE =
  "Autoapprove skipped: Factory did not trust this workflow run";

export const AUTOAPPROVE_FAILED_WARNING_TITLE =
  "Autoapprove failed: nothing was assessed";

async function canRequestFromComment(
  repository: string,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  const [owner, repo, ...extra] = repository.split("/");
  if (!owner || !repo || extra.length) return false;
  // Use the original actor even on a rerun. Review's bot and non-writer
  // exceptions must not grant permission to request an assessment.
  const actor = requiredEnv("GITHUB_ACTOR", env);
  const { rest } = createOctokit(requiredEnv("GITHUB_TOKEN", env));
  try {
    await checkHumanActor(rest, { actor, inputs: { allowedBots: "" } });
  } catch {
    return false;
  }
  return checkWritePermissions(rest, {
    actor,
    repository: { owner, repo, full_name: repository },
  });
}

export async function run(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const repo = requiredEnv("GITHUB_REPOSITORY", env);
  const apiKey = requiredEnv("FACTORY_API_KEY", env);
  const dryRun = parseFlag(env.AUTOAPPROVE_DRY_RUN);
  const prepareFailed = parseFlag(env.AUTOAPPROVE_PREPARE_FAILED);
  const manualRaw = env.AUTOAPPROVE_MANUAL?.trim();
  const manual = manualRaw
    ? parseFlag(manualRaw)
    : env.GITHUB_EVENT_NAME?.trim() === "workflow_dispatch";

  // An earlier use of the action in this job must not be settled again as
  // this run's answer.
  await rm(autoapprovePlanPath(env), { force: true });
  await rm(autoapproveResultPath(env), { force: true });

  if (env.GITHUB_EVENT_NAME?.trim() === "pull_request_target") {
    // This job holds the base branch's secrets and a write token, and the
    // judge runs pull request code.
    core.warning(
      "Autoapprove skipped: it never runs on pull_request_target. Run it in a separate job triggered by pull_request or workflow_run.",
    );
    core.setOutput("action", "skip");
    return;
  }
  const reviewOutcomeRaw = env.AUTOAPPROVE_REVIEW_OUTCOME?.trim();
  const reviewOutcome = parseReviewOutcome(reviewOutcomeRaw);
  if (reviewOutcomeRaw && !reviewOutcome) {
    core.warning(
      "review_outcome is not one of success, failure, cancelled or skipped, so it was not reported.",
    );
  }

  const reviewConfig = parseReviewConfig(
    env.AUTOAPPROVE_REVIEW_BASE_SHA,
    env.AUTOAPPROVE_REVIEW_HAS_RULES,
  );
  const event = await readEvent(env.GITHUB_EVENT_PATH);
  const target = resolveTarget(env.AUTOAPPROVE_PR_NUMBER, event, {
    reviewOutcome,
    reviewConfig,
  });
  if (!target) {
    core.notice(
      "No pull request is associated with this event; nothing to assess.",
    );
    core.setOutput("action", "skip");
    return;
  }

  if (isForkEvent(event, target.pr, repo)) {
    core.warning(
      `Autoapprove skipped for #${target.pr}: refusing to judge a fork or deleted head.`,
    );
    core.setOutput("action", "skip");
    return;
  }

  if (
    env.GITHUB_EVENT_NAME === "issue_comment" &&
    !(await canRequestFromComment(repo, env))
  ) {
    core.warning(
      "Autoapprove skipped: a comment must come from a verified human with write access.",
    );
    core.setOutput("action", "skip");
    return;
  }

  const autoapproveRun = buildAutoapproveRun(dryRun, env);
  const response = await beginAutoapprove(
    {
      repo,
      ...target,
      manual: !prepareFailed && manual,
      capabilities: AUTOAPPROVE_CAPABILITIES,
      run: autoapproveRun,
    },
    {
      baseUrl:
        env.AUTOAPPROVE_API_BASE_URL?.trim() ||
        AUTOAPPROVE_DEFAULT_API_BASE_URL,
      apiKey,
      getOidcToken: () => getAutoapproveOidcToken(dryRun, env),
    },
  );

  if (prepareFailed && response.action === "judge") {
    core.warning(
      `Autoapprove skipped for #${target.pr}: prepare failed, so the judge cannot run.`,
    );
    core.setOutput("action", "skip");
    return;
  }
  core.setOutput("action", response.action);
  if (response.action === "skip") {
    if (response.reason === AUTOAPPROVE_UNKNOWN_ACTION) {
      core.warning(
        `Factory asked for something this version of the autoapprove action does not know, so nothing was assessed for #${target.pr}. Update the action.`,
      );
    } else if (response.reason === AUTOAPPROVE_WORKFLOW_NOT_TRUSTED) {
      // A notice is easy to miss on a green job, and this refusal leaves the
      // pull request with no assessment at all. Factory refuses only a
      // workflow that is missing from, or differs from, the default branch.
      core.warning("Workflow differs from default branch", {
        title: WORKFLOW_NOT_TRUSTED_WARNING_TITLE,
      });
    } else {
      core.notice(
        `PR autoapprove skipped for #${target.pr} (${response.reason}).`,
      );
    }
    return;
  }

  core.setOutput("head_sha", response.headSha);
  if (response.action === "hold") {
    core.notice(
      `PR autoapprove for #${target.pr} is on hold (${response.reason}).`,
    );
    return;
  }

  // Frozen before the plan exists: a run whose settle step could not be
  // pinned never starts a judge. The full action froze it before its review
  // and runs this script from such a copy, which has no source to freeze.
  if (!parseFlag(env.TRUSTED_TAIL_PREFROZEN)) {
    await freezeReviewRuntime(["settle"]);
  }

  core.setOutput("pr_number", String(target.pr));
  core.setOutput("base_sha", response.baseSha);
  const { action: _action, leaseToken, ...assignment } = response;
  const plan: AutoapprovePlan = {
    repo,
    pr: target.pr,
    run: autoapproveRun,
    ...assignment,
  };
  await writePrivateJson(autoapprovePlanPath(env), plan);
  if (leaseToken) {
    core.setSecret(leaseToken);
    core.setOutput("lease_token", leaseToken);
  }
  console.log(
    `Factory asked for a PR autoapprove assessment of #${target.pr} at ${response.headSha}.`,
  );
}

/**
 * The step itself: an autoapprove run that cannot start is a warning on a job
 * that still passes, so it never takes the review or the workflow with it.
 */
export async function main(
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  try {
    await run(env);
  } catch (error) {
    core.warning(describeFailure(error), {
      title: AUTOAPPROVE_FAILED_WARNING_TITLE,
    });
    // Cleared so the judge and settle steps do not run on half a begin.
    core.setOutput("action", "");
    core.setOutput("outcome", "failed");
  }
}

if (import.meta.main) void main();
