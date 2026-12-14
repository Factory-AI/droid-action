import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { parse } from "yaml";
import { parseAppTokenPermissions } from "../src/github/token-permissions";

type Step = {
  id?: string;
  name?: string;
  if?: string;
  uses?: string;
  shell?: string;
  run?: string;
  env?: Record<string, string>;
  "continue-on-error"?: boolean;
};

function load(relativePath: string): Step[] {
  const action: { runs: { steps: Step[] } } = parse(
    readFileSync(join(import.meta.dir, "..", relativePath), "utf8"),
  );
  return action.runs.steps;
}

const rootSteps = load("action.yml");
// The risk steps start with the Droid CLI install that begin runs through.
const rootRiskStart = rootSteps.findIndex(
  (candidate) => candidate.id === "risk_droid",
);
const rootRiskEnd =
  rootSteps.findIndex((candidate) => candidate.id === "risk_settle") + 1;

// The same steps ship twice: as the standalone sub-action and as the tail of
// the full action. `p` is the prefix the full action gives their ids.
const variants = [
  {
    file: "risk/action.yml",
    p: "",
    report: "Report to Factory",
    steps: load("risk/action.yml"),
  },
  {
    file: "action.yml",
    p: "risk_",
    report: "Report risk result to Factory",
    steps: rootSteps.slice(rootRiskStart, rootRiskEnd),
  },
];

const OIDC_AND_RUNTIME_CREDENTIALS = [
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_URL",
  "ACTIONS_RUNTIME_TOKEN",
];
const HARDENED_SHELL = "/bin/bash --noprofile --norc -p -eo pipefail {0}";

// The judge session runs pull request code, so what reaches it is the whole
// security boundary of this action.
describe.each(variants)(
  "risk wiring of $file",
  ({ file, p, report, steps }) => {
    it("installs the CLI with system tools only, whatever is ahead on PATH", async () => {
      const install = steps.find((candidate) => candidate.id === `${p}droid`);
      if (!install?.run || !install.shell) throw new Error("no install step");
      const dir = await mkdtemp(join(tmpdir(), "risk-install-"));
      try {
        const hostile = join(dir, "hostile");
        const home = join(dir, "home");
        await mkdir(hostile);
        await mkdir(home);
        for (const tool of ["curl", "sh"]) {
          await writeFile(
            join(hostile, tool),
            `#!/bin/sh\ntouch "${dir}/hijacked-${tool}"\n`,
          );
          await chmod(join(hostile, tool), 0o755);
        }
        const installer = join(dir, "installer.sh");
        await writeFile(
          installer,
          `mkdir -p "$HOME/.local/bin"\nprintf '#!/bin/sh\\necho 0.0.0\\n' > "$HOME/.local/bin/droid"\nchmod +x "$HOME/.local/bin/droid"\n`,
        );
        const script = join(dir, "step.sh");
        await writeFile(
          script,
          install.run.replace(
            "https://app.factory.ai/cli",
            `file://${installer}`,
          ),
        );
        const output = join(dir, "output");
        const child = Bun.spawn(
          [...install.shell.split(" ").slice(0, -1), script],
          {
            env: {
              PATH: `${hostile}:/usr/bin:/bin`,
              HOME: home,
              GITHUB_OUTPUT: output,
              GITHUB_PATH: join(dir, "path"),
            },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        expect(await child.exited).toBe(0);
        expect(existsSync(join(dir, "hijacked-curl"))).toBe(false);
        expect(existsSync(join(dir, "hijacked-sh"))).toBe(false);
        expect(readFileSync(output, "utf8")).toBe(
          `path=${home}/.local/bin/droid\n`,
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("runs the judge with the CLI installed for begin and settle", () => {
      const assess = steps.find((candidate) => candidate.id === `${p}assess`);
      expect(assess?.env?.DROID_BIN).toBe(
        `\${{ steps.${p}droid.outputs.path }}`,
      );
    });
    function step(id: string): Step {
      const found = steps.find((candidate) => candidate.id === p + id);
      if (!found) throw new Error(`${file} has no step with id ${p}${id}`);
      return found;
    }

    // The full action freezes every risk script in its prepare step, before
    // the review; the standalone action freezes each one where it is needed.
    const frozenBy = (owner: string) => (p ? "prepare" : owner);

    function named(name: string): Step {
      const found = steps.find((candidate) => candidate.name === name);
      if (!found) throw new Error(`${file} has no step named ${name}`);
      return found;
    }

    it("mints a GitHub token that can only read", () => {
      const token = step("token");
      if (!p) expect(token.run).toContain("src/entrypoints/get-token.ts");
      const permissions = parseAppTokenPermissions(
        token.env?.APP_TOKEN_PERMISSIONS,
      );
      expect(permissions).toEqual({
        contents: "read",
        pull_requests: "read",
        issues: "read",
        checks: "read",
        statuses: "read",
      });
    });

    // A token the job's environment provides is the caller's. Taken as the
    // judge's, it would reach pull request code and then be revoked.
    it("mints the judge's token itself, whatever token the job's environment provides", () => {
      const token = step("token");
      if (p) {
        // The full action starts its script from an empty environment.
        expect(token.run).toContain("/usr/bin/env -i \\\n");
        expect(token.run).not.toContain("OVERRIDE_GITHUB_TOKEN");
      } else {
        expect(token.env?.OVERRIDE_GITHUB_TOKEN).toBe("");
        expect(token.env?.GITHUB_TOKEN_FILE).toBe("");
      }
    });

    it("drops the credentials that could mint a broader token before the judge starts", () => {
      const assess = step("assess");
      if (!p) expect(assess.run).toContain("src/entrypoints/risk-assess.ts");
      // The one command that starts a script is an `exec` through env, so no
      // shell is left holding the credentials.
      const launches = assess.run
        ?.split("\n")
        .filter((line) => /^\s*exec\s/.test(line));
      expect(launches).toHaveLength(1);
      expect(launches?.[0]?.trimStart().startsWith("exec /usr/bin/env ")).toBe(
        true,
      );
      for (const name of OIDC_AND_RUNTIME_CREDENTIALS) {
        expect(assess.run).toContain(`-u ${name} `);
      }
    });

    it("gives the judge step the minted read token and never a token of the caller's", () => {
      const env = step("assess").env ?? {};
      expect(env.GH_TOKEN).toBe(`\${{ steps.${p}token.outputs.github_token }}`);
      expect(env.GITHUB_TOKEN).toBeUndefined();
      for (const value of Object.values(env)) {
        expect(value).not.toContain("secrets.");
      }
    });

    it("judges nothing in a cancelled run, and still reports it to Factory as cancelled", () => {
      expect(step("assess").if).toBe(
        `\${{ !cancelled() && steps.${p}begin.outputs.action == 'judge' }}`,
      );
      const settle = step("settle");
      expect(settle.if).toBe(
        `\${{ always() && steps.${p}begin.outputs.action == 'judge' }}`,
      );
      expect(settle.env?.RISK_JOB_STATUS).toBe("${{ job.status }}");
      expect(settle.run).toContain('RISK_JOB_STATUS="${RISK_JOB_STATUS:-}"');
    });

    it("revokes the minted token whatever happened, and only that token", () => {
      const revoke = named("Revoke judge read token");
      expect(revoke.if).toBe(
        `always() && steps.${p}token.outputs.github_token != ''`,
      );
      expect(revoke.env?.GITHUB_TOKEN).toBe(
        `\${{ steps.${p}token.outputs.github_token }}`,
      );
      expect(steps.indexOf(revoke)).toBeGreaterThan(
        steps.indexOf(step("assess")),
      );
    });

    it("runs nothing from the action's checkout or PATH once the judge has run", () => {
      const afterJudge = steps.slice(steps.indexOf(step("assess")) + 1);
      expect(afterJudge.map((candidate) => candidate.name)).toEqual([
        "Revoke judge read token",
        report,
      ]);
      for (const candidate of afterJudge) {
        expect(candidate.run).not.toContain("github.action_path");
        expect(candidate.run).not.toMatch(/(^|\s)bun\s/);
        expect(candidate.run).toContain("/usr/bin/env -i");
        expect(candidate.run).toContain(
          '"$TRUSTED_RUNTIME_PATH" --config=/dev/null --env-file=/dev/null run "$TRUSTED_TAIL_PATH"',
        );
      }
    });

    it("binds each step after the judge to a script frozen before the judge", () => {
      expect(named("Revoke judge read token").env).toMatchObject({
        TRUSTED_TAIL_PATH: `\${{ steps.${frozenBy("token")}.outputs.review_revoke_publisher_path }}`,
        TRUSTED_TAIL_SHA256: `\${{ steps.${frozenBy("token")}.outputs.review_revoke_publisher_sha256 }}`,
        TRUSTED_RUNTIME_PATH: `\${{ steps.${frozenBy("token")}.outputs.review_runtime_path }}`,
        TRUSTED_RUNTIME_SHA256: `\${{ steps.${frozenBy("token")}.outputs.review_runtime_sha256 }}`,
      });
      expect(step("settle").env).toMatchObject({
        TRUSTED_TAIL_PATH: `\${{ steps.${frozenBy("begin")}.outputs.review_settle_publisher_path }}`,
        TRUSTED_TAIL_SHA256: `\${{ steps.${frozenBy("begin")}.outputs.review_settle_publisher_sha256 }}`,
        TRUSTED_RUNTIME_PATH: `\${{ steps.${frozenBy("begin")}.outputs.review_runtime_path }}`,
        TRUSTED_RUNTIME_SHA256: `\${{ steps.${frozenBy("begin")}.outputs.review_runtime_sha256 }}`,
      });
    });

    it("hands the settle step the lease token begin was given", () => {
      const settle = step("settle");
      expect(settle.env?.RISK_LEASE_TOKEN).toBe(
        `\${{ steps.${p}begin.outputs.lease_token }}`,
      );
      expect(settle.run).toContain('RISK_LEASE_TOKEN="${RISK_LEASE_TOKEN:-}"');
    });

    it("runs every script without the caller's Bun configuration, in a shell that loads no profile", () => {
      const scripted = steps.filter((candidate) =>
        candidate.run?.includes("--config=/dev/null"),
      );
      expect(
        scripted.map((candidate) => candidate.id ?? candidate.name),
      ).toEqual([
        `${p}begin`,
        `${p}token`,
        `${p}assess`,
        "Revoke judge read token",
        `${p}settle`,
      ]);
      for (const candidate of scripted) {
        expect(candidate.shell).toBe(HARDENED_SHELL);
        expect(candidate.run).toContain(
          "--config=/dev/null --env-file=/dev/null run",
        );
        for (const name of [
          "BASH_ENV",
          "NODE_OPTIONS",
          "BUN_OPTIONS",
          "LD_PRELOAD",
        ]) {
          expect(candidate.env?.[name]).toBe("");
        }
      }
    });

    it("lets no setup step of the judge fail the job: the assess and settle steps report it", () => {
      const install = steps.find((candidate) =>
        candidate.name?.startsWith("Install Droid CLI"),
      );
      expect(install?.["continue-on-error"]).toBe(true);
      // The full action's token step also checks its frozen script, which
      // must stay fatal, so only the mint itself is softened there.
      if (p) {
        expect(step("token")["continue-on-error"]).toBeUndefined();
        expect(step("token").run).toMatch(
          /run "\$TRUSTED_TAIL_PATH" \\\n\s*\|\| echo "::warning /,
        );
      } else {
        expect(step("token")["continue-on-error"]).toBe(true);
      }
    });

    it("tells the assess step whether this run's own Droid CLI was installed", () => {
      const install = steps.find((candidate) =>
        candidate.name?.startsWith("Install Droid CLI"),
      );
      expect(install?.id).toBe(`${p}droid`);
      expect(step("assess").env?.RISK_DROID_INSTALL_OUTCOME).toBe(
        `\${{ steps.${p}droid.outcome }}`,
      );
    });

    it("installs and runs nothing of the judge unless Factory asked for one", () => {
      const afterBegin = steps.slice(steps.indexOf(step("begin")) + 1);
      expect(afterBegin.length).toBeGreaterThan(0);
      for (const candidate of afterBegin) {
        expect(candidate.if).toMatch(
          new RegExp(
            `steps\\.${p}begin\\.outputs\\.action == 'judge'|steps\\.${p}token\\.outputs\\.github_token != ''`,
          ),
        );
      }
    });
  },
);

describe("risk assessment inside the full action", () => {
  const before = rootSteps.slice(0, rootRiskStart);
  const risk = rootSteps.slice(rootRiskStart, rootRiskEnd);
  const begin = risk.find((candidate) => candidate.id === "risk_begin")!;
  const prepareStep = before.find((candidate) => candidate.id === "prepare")!;
  // What prepare reads to decide whether this run reviews, assesses, or both.
  const PLAN_INPUTS = {
    RISK_STEPS_AVAILABLE: "true",
    AUTOMATIC_RISK_ASSESSMENT: "${{ inputs.automatic_risk_assessment }}",
    RISK_ASSESSMENT: "${{ inputs.risk_assessment }}",
    RUN_MODE: "${{ inputs.run }}",
    RISK_PR_NUMBER: "${{ inputs.risk_pr_number }}",
  };

  it("runs only when prepare's run plan asks for an assessment", () => {
    expect(rootRiskStart).toBeGreaterThan(0);
    expect(begin.if).toBe(
      "${{ !cancelled() && steps.prepare.outputs.run_risk == 'true' }}",
    );
    expect(JSON.stringify(risk)).not.toContain("inputs.risk_assessment");
    expect(JSON.stringify(risk)).not.toContain(
      "inputs.automatic_risk_assessment",
    );
  });

  it("tells prepare what decides the plan, and no review step anything else of the risk inputs", () => {
    expect(prepareStep.env).toMatchObject(PLAN_INPUTS);
    for (const candidate of before) {
      let text = JSON.stringify(candidate);
      if (candidate === prepareStep)
        for (const expression of Object.values(PLAN_INPUTS))
          text = text.replace(expression, "");
      expect(text).not.toContain("inputs.risk_");
      expect(text).not.toContain("inputs.automatic_risk_assessment");
      expect(text).not.toContain("inputs.run ");
    }
  });

  // run_review: off exits prepare with contains_trigger=false, which every
  // review step already skips on, so no review step reads the plan.
  it("is the only prepare step that has risk steps to plan for", () => {
    const subAction = load("prepare/action.yml").find((candidate) =>
      candidate.run?.includes("src/entrypoints/prepare.ts"),
    );
    expect(subAction).toBeDefined();
    expect(subAction?.env?.RISK_STEPS_AVAILABLE).toBeUndefined();
  });

  it("leaves every review step gated on prepare's existing outputs only", () => {
    const gated = before.filter((candidate) => candidate.if);
    expect(gated.length).toBeGreaterThan(0);
    for (const candidate of gated) {
      for (const output of [
        "run_review",
        "run_risk",
        "risk_manual",
        "run_reason",
      ])
        expect(candidate.if).not.toContain(`steps.prepare.outputs.${output}`);
    }
  });

  it("asks for a manual assessment when the plan or the caller says so", () => {
    expect(begin.env?.RISK_MANUAL).toBe(
      "${{ steps.prepare.outputs.risk_manual == 'true' || inputs.risk_manual == 'true' }}",
    );
  });

  // A missing id-token: write skips the assessment in prepare; it must not
  // turn the review's job red. The local run_summary tail step runs last and
  // is strictly non-fatal.
  it("ends with the non-fatal run_summary step right after risk_settle, and has no risk_setup_error step", () => {
    expect(rootSteps.at(-2)?.id).toBe("risk_settle");
    expect(rootSteps.at(-1)?.id).toBe("run_summary");
    expect(rootSteps.length).toBe(rootRiskEnd + 1);
    const summary = rootSteps.at(-1)!;
    expect(summary["continue-on-error"]).toBe(true);
    expect(summary.if).toBe(
      "always() && !cancelled() && steps.prepare.outputs.review_run_summary_publisher_path != ''",
    );
    expect(summary.shell).toBe(HARDENED_SHELL);
    expect(summary.run).toContain("/usr/bin/env -i");
    expect(summary.run).toContain(
      '"$TRUSTED_RUNTIME_PATH" --config=/dev/null --env-file=/dev/null run "$TRUSTED_TAIL_PATH"',
    );
    expect(summary.run).toContain("exit 0");
    // run_summary is strictly local-only and holds zero credentials or OIDC tokens.
    const summarySerialized = JSON.stringify(summary);
    for (const secret of [
      "FACTORY_API_KEY",
      "GITHUB_TOKEN",
      "GH_TOKEN",
      "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
      "ACTIONS_ID_TOKEN_REQUEST_URL",
      "ACTIONS_RUNTIME_TOKEN",
      "RISK_LEASE_TOKEN",
    ]) {
      expect(summarySerialized).not.toContain(secret);
    }
    for (const candidate of rootSteps)
      expect(JSON.stringify(candidate)).not.toContain("risk_setup_error");
  });

  it("wires Pass 2 --fork eligibility, CLI version-skew inputs, and summary-meta path into risk_assess", () => {
    const assess = risk.find((candidate) => candidate.id === "risk_assess");
    expect(assess?.env?.RISK_SESSION_MODE).toBe(
      "${{ inputs.risk_session_mode }}",
    );
    expect(assess?.env?.REVIEW_CLI_VERSION).toBe(
      "${{ steps.review_cli.outputs.review_cli_version }}",
    );
    expect(assess?.env?.REVIEW_CLI_CUSTOM).toBe(
      "${{ steps.review_cli.outputs.review_cli_custom }}",
    );
    expect(assess?.env?.RISK_SUMMARY_META_PATH).toBe(
      "${{ runner.temp }}/pr-risk/summary-meta.json",
    );
    expect(assess?.env?.REVIEW_PR_NUMBER).toBe(
      "${{ steps.prepare.outputs.pr_number }}",
    );
    expect(assess?.env?.REVIEW_HEAD_SHA).toBe(
      "${{ steps.prepare.outputs.review_head_sha }}",
    );
    expect(assess?.env?.REVIEW_BASE_SHA).toBe(
      "${{ steps.prepare.outputs.review_base_sha }}",
    );
    const resumeExpr = assess?.env?.RISK_RESUME_SESSION_ID ?? "";
    for (const fragment of [
      "steps.prepare.outputs.run_code_review == 'true'",
      "steps.prepare.outputs.review_security_only != 'true'",
      "steps.prepare.outputs.review_skipped != 'true'",
      "steps.prepare.outputs.review_incremental_base_sha == ''",
      "steps.post_review.outputs.review_posted == 'true'",
      "steps.droid_validator.outputs.conclusion == 'success'",
      "steps.prepare.outputs.pr_number != ''",
      "steps.prepare.outputs.pr_number == steps.risk_begin.outputs.pr_number",
      "steps.prepare.outputs.review_head_sha == steps.risk_begin.outputs.head_sha",
      "steps.prepare.outputs.review_base_sha != ''",
      "steps.prepare.outputs.review_base_sha == steps.risk_begin.outputs.base_sha",
      "inputs.risk_factory_api_key == ''",
      "inputs.risk_judge_api_base_url == ''",
      "steps.droid_validator.outputs.session_id",
    ]) {
      expect(resumeExpr).toContain(fragment);
    }
    const summary = rootSteps.at(-1)!;
    expect(summary.env?.SUMMARY_REVIEW_HEAD_SHA).toBe(
      "${{ steps.prepare.outputs.review_head_sha }}",
    );
    expect(summary.env?.SUMMARY_REVIEW_BASE_SHA).toBe(
      "${{ steps.prepare.outputs.review_base_sha }}",
    );
    expect(summary.env?.SUMMARY_RISK_BASE_SHA).toBe(
      "${{ steps.risk_begin.outputs.base_sha }}",
    );
  });

  it("starts only after the review's App token is revoked, and never reads it", () => {
    expect(before.at(-1)?.name).toBe("Revoke GitHub App token");
    for (const candidate of risk) {
      expect(JSON.stringify(candidate)).not.toContain(
        "steps.prepare.outputs.github_token",
      );
      expect(JSON.stringify(candidate)).not.toContain("inputs.github_token");
    }
  });

  it("tells Factory how the review ended, or that there was none", () => {
    expect(begin.env?.RISK_REVIEW_OUTCOME).toBe(
      "${{ (steps.prepare.outputs.run_review == 'off' || steps.prepare.outputs.contains_trigger != 'true' || steps.prepare.outputs.steward_skipped == 'true') && github.action_status == 'success' && 'skipped' || github.action_status }}",
    );
  });

  it("runs every script from a copy frozen before the review, never from the checkout or PATH", () => {
    for (const [id, kind] of [
      ["risk_begin", "risk_begin"],
      ["risk_token", "risk_token"],
      ["risk_assess", "risk_assess"],
      ["risk_settle", "settle"],
    ] as const) {
      const candidate = risk.find((found) => found.id === id);
      expect(candidate?.env).toMatchObject({
        TRUSTED_TAIL_PATH: `\${{ steps.prepare.outputs.review_${kind}_publisher_path }}`,
        TRUSTED_TAIL_SHA256: `\${{ steps.prepare.outputs.review_${kind}_publisher_sha256 }}`,
        TRUSTED_RUNTIME_PATH:
          "${{ steps.prepare.outputs.review_runtime_path }}",
        TRUSTED_RUNTIME_SHA256:
          "${{ steps.prepare.outputs.review_runtime_sha256 }}",
      });
      expect(candidate?.run).toContain(
        '"$TRUSTED_RUNTIME_PATH" --config=/dev/null --env-file=/dev/null run "$TRUSTED_TAIL_PATH"',
      );
    }
    for (const candidate of risk) {
      expect(candidate.run).not.toContain("GITHUB_ACTION_PATH");
      expect(candidate.run).not.toContain("github.action_path");
      expect(candidate.run).not.toMatch(/(^|\s)bun\s/);
    }
  });

  it("assesses the pull request a comment was left on", () => {
    expect(begin.env?.RISK_PR_NUMBER).toBe(
      "${{ inputs.risk_pr_number || (github.event.issue.pull_request && github.event.issue.number) || '' }}",
    );
  });

  it("gives every risk step the risk key, falling back to the review's", () => {
    const keyed = risk.filter((candidate) => candidate.env?.FACTORY_API_KEY);
    expect(keyed.map((candidate) => candidate.name)).toEqual([
      "Ask Factory whether to assess risk",
      "Assess PR risk",
      "Report risk result to Factory",
    ]);
    for (const candidate of keyed)
      expect(candidate.env?.FACTORY_API_KEY).toBe(
        "${{ inputs.risk_factory_api_key || inputs.factory_api_key }}",
      );
  });

  it("installs its own Droid CLI, before begin, instead of reusing the review's", () => {
    const install = risk[0];
    expect(install?.id).toBe("risk_droid");
    expect(install?.run).toContain("https://app.factory.ai/cli");
    expect(install?.run).toContain(
      'echo "path=$HOME/.local/bin/droid" >> "$GITHUB_OUTPUT"',
    );
    expect(JSON.stringify(risk)).not.toContain("path_to_droid_executable");
    for (const id of ["risk_begin", "risk_settle"]) {
      expect(risk.find((found) => found.id === id)?.env?.RISK_DROID_BIN).toBe(
        "${{ steps.risk_droid.outputs.path }}",
      );
      expect(
        risk.find((found) => found.id === id)?.env?.RISK_DROID_INSTALL_OUTCOME,
      ).toBe("${{ steps.risk_droid.outcome }}");
    }
  });

  // test/risk-tail-runtime.test.ts runs the standalone action's tail scripts
  // against real files; identical scripts here inherit that coverage.
  it("runs the same scripts after the judge as the standalone risk action", () => {
    const standalone = load("risk/action.yml");
    const pairs: Array<[string, string]> = [
      ["Revoke judge read token", "Revoke judge read token"],
      ["Report risk result to Factory", "Report to Factory"],
    ];
    for (const [rootName, standaloneName] of pairs) {
      const mine = risk.find((candidate) => candidate.name === rootName);
      const theirs = standalone.find(
        (candidate) => candidate.name === standaloneName,
      );
      if (!mine?.run || !theirs?.run) {
        throw new Error(`${rootName} is missing from one of the actions`);
      }
      expect(mine.run).toBe(theirs.run);
    }
  });
});

// A workflow that runs the review and the assessment as two steps hands
// what the review read from one to the other.
describe("what the review read, passed between two steps", () => {
  type Declared = {
    inputs?: Record<string, { required?: boolean; default?: string }>;
    outputs?: Record<string, { value?: string }>;
  };
  const declared = (relativePath: string): Declared =>
    parse(readFileSync(join(import.meta.dir, "..", relativePath), "utf8"));
  const root = declared("action.yml");
  const standalone = declared("risk/action.yml");

  it.each([
    ["review_base_sha", "RISK_REVIEW_BASE_SHA"],
    ["review_has_rules", "RISK_REVIEW_HAS_RULES"],
  ])(
    "leaves the full action as %s and reaches the standalone begin step as %s",
    (name, variable) => {
      const fromPrepare = `\${{ steps.prepare.outputs.${name} }}`;
      expect(root.outputs?.[name]?.value).toBe(fromPrepare);
      // The bundled assessment is told the same thing the output says.
      expect(
        rootSteps.find((candidate) => candidate.id === "risk_begin")?.env?.[
          variable
        ],
      ).toBe(fromPrepare);

      expect(standalone.inputs?.[name]).toMatchObject({
        required: false,
        default: "",
      });
      const begin = load("risk/action.yml").find(
        (candidate) => candidate.id === "begin",
      );
      expect(begin?.env?.[variable]).toBe(`\${{ inputs.${name} }}`);
    },
  );
});

// Factory does not read risk settings from the workflow, so an input for
// one would look like it configures the assessment while nothing reads it.
describe("risk settings", () => {
  const declared = (
    relativePath: string,
  ): { inputs?: Record<string, unknown> } =>
    parse(readFileSync(join(import.meta.dir, "..", relativePath), "utf8"));

  it.each([
    { file: "risk/action.yml", prefix: "" },
    { file: "action.yml", prefix: "risk_" },
  ])("$file declares no input for one", ({ file, prefix }) => {
    const names = Object.keys(declared(file).inputs ?? {});
    expect(names.length).toBeGreaterThan(0);
    for (const setting of [
      "enabled",
      "approve_pr",
      "approve_risk_level",
      "disabled_paths",
      "shadow_paths",
      "max_changed_lines",
      "max_changed_files",
      "over_size",
      "skip_when_human_approved",
      "rules",
    ])
      expect(names).not.toContain(prefix + setting);
  });
});

describe("inputs that choose what runs", () => {
  const inputs: Record<
    string,
    { description?: string; required?: boolean; default?: string }
  > = parse(
    readFileSync(join(import.meta.dir, "..", "action.yml"), "utf8"),
  ).inputs;

  it("declares automatic_risk_assessment and run with review-only defaults", () => {
    expect(inputs.automatic_risk_assessment).toMatchObject({
      required: false,
      default: "false",
    });
    expect(inputs.run).toMatchObject({ required: false, default: "auto" });
  });

  // An empty default is how prepare tells an unset alias from an explicit one.
  it("declares risk_factory_api_key as optional, so the review's key is the default", () => {
    expect(inputs.risk_factory_api_key).toMatchObject({
      required: false,
      default: "",
    });
  });

  it("keeps risk_assessment as a deprecated alias that defaults to unset", () => {
    expect(inputs.risk_assessment).toMatchObject({
      required: false,
      default: "",
    });
    expect(inputs.risk_assessment?.description).toMatch(/^Deprecated/);
    expect(inputs.risk_assessment?.description).toContain(
      "automatic_risk_assessment",
    );
  });

  it("declares risk_session_mode with auto default and exposes run_capabilities, risk_session_mode, and run_output_path outputs", () => {
    const rootManifest: {
      inputs: Record<string, { required?: boolean; default?: string }>;
      outputs: Record<string, { value?: string }>;
    } = parse(readFileSync(join(import.meta.dir, "..", "action.yml"), "utf8"));
    expect(rootManifest.inputs.risk_session_mode).toMatchObject({
      required: false,
      default: "auto",
    });
    expect(rootManifest.outputs.run_capabilities?.value).toBe(
      "${{ steps.prepare.outputs.run_capabilities }}",
    );
    expect(rootManifest.outputs.risk_session_mode?.value).toBe(
      "${{ steps.risk_assess.outputs.risk_session_mode }}",
    );
    expect(rootManifest.outputs.run_output_path?.value).toBe(
      "${{ steps.run_summary.outputs.run_output_path }}",
    );
  });
});
