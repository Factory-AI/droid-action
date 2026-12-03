import { describe, expect, it } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { parse, parseAllDocuments } from "yaml";
import { GITHUB_CREDENTIAL_ENV_NAMES } from "../src/utils/redact-credentials";
import { parseAppTokenPermissions } from "../src/github/token-permissions";

const root = join(import.meta.dir, "..");
const loadAction = (relativePath: string): any =>
  parse(readFileSync(join(root, relativePath), "utf8"));
const stepById = (action: any, id: string): any =>
  action.runs.steps.find((step: any) => step.id === id);

const ACTIONS = [
  "action.yml",
  "prepare/action.yml",
  "review/action.yml",
  "security/action.yml",
  "base-action/action.yml",
  "review-guidelines/action.yml",
  "review-guidelines/publish/action.yml",
];

// Workflow artifacts are downloadable by anyone who can read the repository's
// Actions runs. ~/.factory/mcp.json holds the GitHub App token, so no artifact
// may include it, and the token must not outlive the run.
describe("credential exposure wiring", () => {
  it("uploads the GitHub debug artifact only on request, from the redacted staging directory", () => {
    const action = loadAction("action.yml");
    expect(action.inputs.upload_debug_artifacts.default).toBe("false");

    const collect = stepById(action, "collect_debug");
    expect(collect.if).toContain("inputs.upload_debug_artifacts == 'true'");
    expect(collect.run).not.toContain("collect-debug-artifacts.ts");
    expect(collect.env.TRUSTED_TAIL_PATH).toBe(
      "${{ steps.prepare.outputs.review_debug_publisher_path }}",
    );
    expect(collect.run).toContain("/usr/bin/env -i");
    expect(collect.run).toContain('"$TRUSTED_TAIL_PATH"');
    expect(collect.env.DEBUG_ARTIFACTS_DIR).toBe(
      "${{ runner.temp }}/droid-debug-artifacts",
    );

    const upload = action.runs.steps.find((step: any) =>
      String(step.uses ?? "").startsWith("actions/upload-artifact@"),
    );
    expect(upload.if).toContain("steps.collect_debug.outcome == 'success'");
    expect(upload.with.path).toBe("${{ runner.temp }}/droid-debug-artifacts/");
  });

  it("hands the collector every credential the job holds", () => {
    const collect = stepById(loadAction("action.yml"), "collect_debug");
    // The runner sets these itself, and the action never sets GH_TOKEN.
    const notSetByAction = new Set([
      "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
      "ACTIONS_RUNTIME_TOKEN",
      "GH_TOKEN",
    ]);
    // This collector never holds the App private key. Do not grant it access
    // merely because the canonical redactor also protects processes that do.
    expect(collect.env.APP_PRIVATE_KEY).toBeUndefined();
    expect(collect.run).not.toContain("APP_PRIVATE_KEY=");
    for (const name of GITHUB_CREDENTIAL_ENV_NAMES) {
      if (name === "APP_PRIVATE_KEY") continue;
      if (!notSetByAction.has(name)) expect(collect.env[name]).toBeDefined();
      expect(collect.run).toContain(`${name}="\${${name}:-}"`);
    }
  });

  for (const relativePath of ACTIONS) {
    it(`never copies or uploads ~/.factory wholesale in ${relativePath}`, () => {
      const action = loadAction(relativePath);
      for (const step of action.runs.steps) {
        expect(String(step.run ?? "")).not.toMatch(
          /cp\s+-r\s+"?(\$HOME|~)\/\.factory"?(\s|$)/,
        );
        if (String(step.uses ?? "").startsWith("actions/upload-artifact@")) {
          expect(String(step.with.path)).not.toContain(".factory");
        }
      }
    });
  }

  for (const relativePath of [
    "action.yml",
    "review/action.yml",
    "security/action.yml",
  ]) {
    it(`revokes the minted App token as the last step of ${relativePath}`, () => {
      const action = loadAction(relativePath);
      const last = action.runs.steps.at(-1);
      expect(last.name).toBe("Revoke GitHub App token");
      expect(last.if).toContain("always()");
      expect(last.if).toContain("inputs.github_token == ''");
      expect(last.run).not.toContain("revoke-github-token.ts");
      expect(last.run).toContain("/usr/bin/env -i");
      expect(last.run).toContain('"$TRUSTED_TAIL_PATH"');
      const preparationStep =
        relativePath === "action.yml" ? "prepare" : "token";
      expect(last.env.TRUSTED_TAIL_PATH).toBe(
        `\${{ steps.${preparationStep}.outputs.review_revoke_publisher_path }}`,
      );
      expect(last.env.GITHUB_TOKEN).toMatch(
        /steps\.(prepare|token)\.outputs\.github_token/,
      );
      expect(last.env.OVERRIDE_GITHUB_TOKEN).toBe("${{ inputs.github_token }}");
    });
  }

  it("narrows the App token the full action mints to the flow it runs", () => {
    const prepare = stepById(loadAction("action.yml"), "prepare");
    expect(prepare.run).toContain("src/entrypoints/prepare.ts");
    expect(prepare.env.SCOPE_APP_TOKEN).toBe("true");
  });

  for (const relativePath of ["review/action.yml", "security/action.yml"]) {
    it(`narrows the App token ${relativePath} mints to reviewing`, () => {
      const token = stepById(loadAction(relativePath), "token");
      expect(token.run).toContain("src/entrypoints/get-token.ts");
      expect(parseAppTokenPermissions(token.env.APP_TOKEN_PERMISSIONS)).toEqual(
        { contents: "read", pull_requests: "write" },
      );
    });
  }

  // The exchange checks the job's own token as a second proof of the run.
  for (const [relativePath, id] of [
    ["action.yml", "prepare"],
    ["prepare/action.yml", "prepare"],
    ["review/action.yml", "token"],
    ["security/action.yml", "token"],
    ["review-guidelines/action.yml", "mine"],
    ["review-guidelines/publish/action.yml", "publish"],
  ] as const) {
    it(`hands the job's GITHUB_TOKEN to the exchange in ${relativePath}`, () => {
      const step = stepById(loadAction(relativePath), id);
      expect(step.env.WORKFLOW_GITHUB_TOKEN).toBe("${{ github.token }}");
    });
  }

  // Its token is an output the caller's later steps use, for example to push
  // or merge, so narrowing it here would break those workflows.
  it("leaves the prepare sub-action's App token unnarrowed", () => {
    const prepare = stepById(loadAction("prepare/action.yml"), "prepare");
    expect(prepare.env.SCOPE_APP_TOKEN).toBeUndefined();
  });

  it("stages the GitLab debug artifact through the redacting collector", () => {
    const [, jobs] = parseAllDocuments(
      readFileSync(join(root, "templates/droid-review.yml"), "utf8"),
    ).map((doc) => doc.toJS());
    const job = jobs["droid-review"];
    const parentScript = [...job.before_script, ...job.script].join("\n");
    const frozenRuntime = readFileSync(
      join(root, "gitlab/freeze-runtime.sh"),
      "utf8",
    );
    expect(parentScript).toContain(
      '. "$DROID_ACTION_DIR/gitlab/freeze-runtime.sh"',
    );
    expect(parentScript).toContain("droid_install_finalize_trap");
    expect(job.after_script).toEqual([]);
    expect(frozenRuntime).toContain(
      "droid_run_trusted gitlab-collect-debug-artifacts",
    );
    expect(parentScript + frozenRuntime).not.toContain(
      "cp -r /tmp/droid-prompts",
    );
    expect(jobs["droid-review"].artifacts.paths).toEqual([".droid-debug/"]);
  });
});
