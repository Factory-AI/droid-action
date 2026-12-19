#!/usr/bin/env bun

/**
 * Gets GitHub token via OIDC or uses provided token
 */

import * as core from "@actions/core";
import { writeFileSync } from "fs";
import { setupGitHubToken } from "../github/token";
import { parseAppTokenPermissions } from "../github/token-permissions";
import { freezeReviewRuntime } from "../prepare/review-runtime";

async function run() {
  try {
    // Bind cleanup before minting: later prompt preparation can fail or skip.
    // The full action's autoapprove steps run this from a copy frozen before its
    // review, along with the cleanup.
    if (process.env.TRUSTED_TAIL_PREFROZEN !== "true") {
      await freezeReviewRuntime(["revoke"]);
    }
    const overrideToken = process.env.OVERRIDE_GITHUB_TOKEN?.trim();

    let token: string;
    if (overrideToken) {
      console.log("Using provided GitHub token");
      core.setSecret(overrideToken);
      token = overrideToken;
    } else {
      const permissions = parseAppTokenPermissions(
        process.env.APP_TOKEN_PERMISSIONS,
      );
      console.log("Requesting OIDC token...");
      token = await setupGitHubToken(permissions);
      console.log("GitHub token obtained via OIDC");
    }

    // A caller that must not leave the token in a step output (which later
    // steps can read) asks for an owner-only file it deletes after use.
    const tokenFile = process.env.GITHUB_TOKEN_FILE?.trim();
    if (tokenFile) {
      writeFileSync(tokenFile, token, { mode: 0o600 });
      return;
    }

    // Set output for next steps
    core.setOutput("github_token", token);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    core.setFailed(`Failed to get GitHub token: ${errorMessage}`);
    process.exit(1);
  }
}

if (import.meta.main) {
  run();
}
