#!/usr/bin/env bun

import { run } from "../../base-action/src/index";
import { launchIsolatedSession } from "../core/review/session-isolation";

/**
 * The base action's run, for the steps that may have to isolate the session:
 * DROID_SESSION_ISOLATION=required runs it as an account of its own, and
 * fails the step when that cannot be done.
 */
if (import.meta.main) {
  const isolation = process.env.DROID_SESSION_ISOLATION?.trim() ?? "";
  if (isolation !== "" && isolation !== "required") {
    console.error(
      `DROID_SESSION_ISOLATION must be "required" or empty, not ${JSON.stringify(isolation)}`,
    );
    process.exit(1);
  }
  run(isolation === "required" ? launchIsolatedSession : undefined);
}
