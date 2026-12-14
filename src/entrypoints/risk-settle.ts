#!/usr/bin/env bun

/**
 * Last step of the risk action: reports the judged head and what came of it
 * to Factory, which decides the outcome and publishes it on the pull request.
 * A run that left no result, or was cancelled, is reported too, so the head
 * is marked unavailable rather than left with a stale answer.
 */

import * as core from "@actions/core";
import { getRiskOidcToken, settleRisk } from "../github/risk/client";
import { assertDroidInstalled, droidRiskCall } from "../github/risk/droid-risk";
import {
  buildSettleRequest,
  describeFailure,
  readRiskPlan,
  readRiskResult,
  requiredEnv,
} from "../core/risk/plan";
import { riskPlanPath, riskResultPath } from "../github/risk/event";

export const RISK_UNAVAILABLE_WARNING_TITLE = "Risk assessment unavailable";
export const RISK_UNREPORTED_WARNING_TITLE =
  "Risk assessment failed: the result could not be reported";

export async function run(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  assertDroidInstalled(env);
  const plan = await readRiskPlan(riskPlanPath(env));
  // A cancelled run never reports a verdict, even one the judge finished
  // before the cancellation: the run was told to stop, so it cannot approve.
  const cancelled = env.RISK_JOB_STATUS?.trim().toLowerCase() === "cancelled";
  const request = buildSettleRequest(
    plan,
    cancelled
      ? { result: { status: "failed", reason: "cancelled" } }
      : await readRiskResult(riskResultPath(env)),
    env.RISK_LEASE_TOKEN?.trim() || undefined,
  );
  const response = await settleRisk(request, {
    call: droidRiskCall({
      droidBinary: requiredEnv("RISK_DROID_BIN", env),
      apiKey: requiredEnv("FACTORY_API_KEY", env),
      env,
    }),
    getOidcToken: () => getRiskOidcToken(plan.run.dryRun, env),
  });

  if (response.status === "stale_head") {
    core.notice(
      `The pull request moved past ${plan.headSha} while it was being assessed, so nothing was published; the run for the newer head owns the result.`,
    );
    core.setOutput("outcome", "stale_head");
    return;
  }

  if (response.status === "skipped") {
    core.notice(
      `Factory published nothing for ${plan.headSha} (${response.reason}).`,
    );
    core.setOutput("outcome", "skipped");
    return;
  }

  if (response.status === "unknown") {
    core.warning(
      `Factory answered in a way this version of the risk action does not know, so this run cannot say what came of ${plan.headSha}. Update the action.`,
    );
    core.setOutput("outcome", "unknown");
    return;
  }

  core.setOutput("outcome", response.outcome);
  const reason =
    request.result.status === "failed"
      ? request.result.reason
      : response.reason;
  if (
    request.result.status === "failed" ||
    response.outcome === "unavailable"
  ) {
    core.warning(
      `PR risk assessment is unavailable for ${plan.headSha}${reason ? ` (${reason})` : ""}.`,
      { title: RISK_UNAVAILABLE_WARNING_TITLE },
    );
    return;
  }
  const { comment, approval } = response.publication ?? {};
  console.log(
    [
      `PR risk outcome for ${plan.headSha}: ${response.outcome}.`,
      ...(comment ? [`Comment ${comment.action}.`] : []),
      ...(approval ? [`Approval: ${approval.action}.`] : []),
    ].join(" "),
  );
}

/**
 * The step itself: a result that could not be reported is a warning on a job
 * that still passes.
 */
export async function main(
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  try {
    await run(env);
  } catch (error) {
    core.warning(describeFailure(error), {
      title: RISK_UNREPORTED_WARNING_TITLE,
    });
    core.setOutput("outcome", "failed");
  }
}

if (import.meta.main) void main();
