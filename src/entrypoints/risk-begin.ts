#!/usr/bin/env bun

/**
 * First step of the risk action: asks Factory what to do with this run's
 * pull request. When the answer is to judge it, the settle step is frozen
 * and what Factory served is written to an owner-only plan file for the
 * assess and settle steps. Nothing from that answer is printed; the lease
 * token, if any, leaves only as a masked step output for the settle step.
 */

import * as core from "@actions/core";
import { rm } from "node:fs/promises";
import { beginRisk, getRiskOidcToken } from "../github/risk/client";
import { assertDroidInstalled, droidRiskCall } from "../github/risk/droid-risk";
import {
  describeFailure,
  parseFlag,
  requiredEnv,
  writePrivateJson,
} from "../core/risk/plan";
import {
  RISK_CAPABILITIES,
  RISK_UNKNOWN_ACTION,
  RISK_WORKFLOW_NOT_TRUSTED,
  type RiskPlan,
} from "../core/risk/types";
import {
  buildRiskRun,
  parseReviewConfig,
  parseReviewOutcome,
  readEvent,
  resolveTarget,
  riskPlanPath,
  riskResultPath,
  riskSummaryMetaPath,
} from "../github/risk/event";
import { freezeReviewRuntime } from "../prepare/review-runtime";

export const WORKFLOW_NOT_TRUSTED_WARNING_TITLE =
  "Risk assessment skipped: Factory did not trust this workflow run";

export const RISK_FAILED_WARNING_TITLE =
  "Risk assessment failed: nothing was assessed";

export async function run(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const repo = requiredEnv("GITHUB_REPOSITORY", env);
  const apiKey = requiredEnv("FACTORY_API_KEY", env);
  assertDroidInstalled(env);
  const dryRun = parseFlag(env.RISK_DRY_RUN);
  const manual = parseFlag(env.RISK_MANUAL);
  if (env.RISK_API_BASE_URL?.trim()) {
    core.warning(
      "The risk API URL input is ignored: the Droid CLI sends the risk requests to the Factory host it uses for everything else. Remove it from the workflow.",
    );
  }

  // An earlier use of the action in this job must not be settled again as
  // this run's answer.
  await rm(riskPlanPath(env), { force: true });
  await rm(riskResultPath(env), { force: true });
  await rm(riskSummaryMetaPath(env), { force: true });

  const target = resolveTarget(
    env.RISK_PR_NUMBER,
    await readEvent(env.GITHUB_EVENT_PATH),
  );
  if (!target) {
    core.notice(
      "No pull request is associated with this event; nothing to assess.",
    );
    core.setOutput("action", "skip");
    return;
  }

  const reviewOutcome = parseReviewOutcome(env.RISK_REVIEW_OUTCOME);
  if (env.RISK_REVIEW_OUTCOME?.trim() && !reviewOutcome) {
    core.warning(
      "review_outcome is not one of success, failure, cancelled or skipped, so it was not reported.",
    );
  }

  const reviewConfig = parseReviewConfig(
    env.RISK_REVIEW_BASE_SHA,
    env.RISK_REVIEW_HAS_RULES,
  );
  const riskRun = buildRiskRun(dryRun, env);
  const response = await beginRisk(
    {
      repo,
      pr: target.pr,
      ...(target.eventHeadSha ? { eventHeadSha: target.eventHeadSha } : {}),
      ...(target.eventDraft ? { eventDraft: true } : {}),
      manual,
      ...(reviewOutcome ? { reviewOutcome } : {}),
      ...(reviewConfig ? { reviewConfig } : {}),
      capabilities: RISK_CAPABILITIES,
      run: riskRun,
    },
    {
      call: droidRiskCall({
        droidBinary: requiredEnv("RISK_DROID_BIN", env),
        apiKey,
        env,
      }),
      getOidcToken: () => getRiskOidcToken(dryRun, env),
    },
  );

  core.setOutput("action", response.action);
  if (response.action === "skip") {
    if (response.reason === RISK_UNKNOWN_ACTION) {
      core.warning(
        `Factory asked for something this version of the risk action does not know, so nothing was assessed for #${target.pr}. Update the action.`,
      );
    } else if (response.reason === RISK_WORKFLOW_NOT_TRUSTED) {
      // A notice is easy to miss on a green job, and this refusal leaves the
      // pull request with no assessment at all. Factory refuses only a
      // workflow that is missing from, or differs from, the default branch.
      core.warning("Workflow differs from default branch", {
        title: WORKFLOW_NOT_TRUSTED_WARNING_TITLE,
      });
    } else {
      core.notice(
        `PR risk assessment skipped for #${target.pr} (${response.reason}).`,
      );
    }
    return;
  }

  core.setOutput("head_sha", response.headSha);
  if (response.action === "hold") {
    core.notice(
      `PR risk assessment for #${target.pr} is on hold (${response.reason}).`,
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
  const plan: RiskPlan = { repo, pr: target.pr, run: riskRun, ...assignment };
  await writePrivateJson(riskPlanPath(env), plan);
  if (leaseToken) {
    core.setSecret(leaseToken);
    core.setOutput("lease_token", leaseToken);
  }
  console.log(
    `Factory asked for a PR risk assessment of #${target.pr} at ${response.headSha}.`,
  );
}

/**
 * The step itself: a risk assessment that cannot start is a warning on a job
 * that still passes, so it never takes the review or the workflow with it.
 */
export async function main(
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  try {
    await run(env);
  } catch (error) {
    core.warning(describeFailure(error), { title: RISK_FAILED_WARNING_TITLE });
    // Cleared so the judge and settle steps do not run on half a begin.
    core.setOutput("action", "");
    core.setOutput("outcome", "failed");
  }
}

if (import.meta.main) void main();
