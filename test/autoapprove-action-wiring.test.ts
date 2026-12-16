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
// The autoapprove steps start with the Droid CLI install that begin runs
// through.
const rootAutoapproveStart = rootSteps.findIndex(
  (candidate) => candidate.id === "autoapprove_droid",
);
const rootAutoapproveEnd =
  rootSteps.findIndex((candidate) => candidate.id === "autoapprove_settle") + 1;

// The same steps ship in the standalone sub-action, its deprecated risk/ shim,
// and as the tail of the full action. `p` is the prefix the full action gives
// their ids.
const variants = [
  {
    file: "autoapprove/action.yml",
    p: "",
    report: "Report to Factory",
    steps: load("autoapprove/action.yml"),
  },
  {
    file: "risk/action.yml",
    p: "",
    report: "Report to Factory",
    steps: load("risk/action.yml"),
  },
  {
    file: "action.yml",
    p: "autoapprove_",
    report: "Report autoapprove result to Factory",
    steps: rootSteps.slice(rootAutoapproveStart, rootAutoapproveEnd),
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
  "autoapprove wiring of $file",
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
              RUNNER_TEMP: dir,
            },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        expect(await child.exited).toBe(0);
        expect(existsSync(join(dir, "hijacked-curl"))).toBe(false);
        expect(existsSync(join(dir, "hijacked-sh"))).toBe(false);
        expect(readFileSync(output, "utf8")).toMatch(
          new RegExp(
            `^droid_path=${dir}/autoapprove-droid-\\w+/\\.local/bin/droid\ndroid_sha256=[a-f0-9]{64}\n$`,
          ),
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("runs the judge with the CLI installed for begin and settle", () => {
      const assess = steps.find((candidate) => candidate.id === `${p}assess`);
      expect(assess?.env?.DROID_BIN).toBe(
        `\${{ steps.${p}droid.outputs.droid_path }}`,
      );
      for (const id of ["begin", "settle"]) {
        const found = steps.find((candidate) => candidate.id === p + id);
        expect(found?.env?.AUTOAPPROVE_DROID_BIN).toBe(
          `\${{ steps.${p}droid.outputs.droid_path }}`,
        );
        expect(found?.env?.AUTOAPPROVE_DROID_BIN_SHA256).toBe(
          `\${{ steps.${p}droid.outputs.droid_sha256 }}`,
        );
      }
    });
    function step(id: string): Step {
      const found = steps.find((candidate) => candidate.id === p + id);
      if (!found) throw new Error(`${file} has no step with id ${p}${id}`);
      return found;
    }

    // The full action freezes every autoapprove script in its prepare step,
    // before the review; the standalone action freezes each one where it is
    // needed.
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
      if (!p)
        expect(assess.run).toContain("src/entrypoints/autoapprove-assess.ts");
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

    it("masks inherited legacy RISK_* env vars in assess (and standalone begin)", () => {
      const assess = step("assess");
      for (const name of [
        "RISK_JUDGE_API_BASE_URL",
        "RISK_PLAN_PATH",
        "RISK_RESULT_PATH",
      ]) {
        expect(assess.env?.[name]).toBe("");
        expect(assess.run).toContain(`-u ${name}`);
      }
      expect(assess.run).toContain("-u RISK_DROID_INSTALL_OUTCOME");
      if (!p) {
        const beginStep = step("begin");
        for (const name of [
          "RISK_API_BASE_URL",
          "RISK_PR_NUMBER",
          "RISK_REVIEW_OUTCOME",
          "RISK_REVIEW_BASE_SHA",
          "RISK_REVIEW_HAS_RULES",
          "RISK_DRY_RUN",
          "RISK_MANUAL",
          "RISK_PLAN_PATH",
          "RISK_RESULT_PATH",
        ]) {
          expect(beginStep.env?.[name]).toBe("");
        }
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
      expect(settle.env?.AUTOAPPROVE_JOB_STATUS).toBe("${{ job.status }}");
      expect(settle.run).toContain(
        'AUTOAPPROVE_JOB_STATUS="${AUTOAPPROVE_JOB_STATUS:-}"',
      );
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
      expect(settle.env?.AUTOAPPROVE_LEASE_TOKEN).toBe(
        `\${{ steps.${p}begin.outputs.lease_token }}`,
      );
      expect(settle.run).toContain(
        'AUTOAPPROVE_LEASE_TOKEN="${AUTOAPPROVE_LEASE_TOKEN:-}"',
      );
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

    it("tells the assess step whether this run's own Droid CLI was installed and verifies its isolated binary", () => {
      const install = steps.find((candidate) =>
        candidate.name?.startsWith("Install Droid CLI"),
      );
      expect(install?.id).toBe(`${p}droid`);
      const assess = step("assess");
      expect(assess.env?.AUTOAPPROVE_DROID_INSTALL_OUTCOME).toBe(
        `\${{ steps.${p}droid.outcome }}`,
      );
      expect(assess.env?.DROID_BIN).toBe(
        `\${{ steps.${p}droid.outputs.droid_path }}`,
      );
      expect(assess.env?.DROID_BIN_SHA256).toBe(
        `\${{ steps.${p}droid.outputs.droid_sha256 }}`,
      );
      expect(assess.run).toContain('"$DROID_BIN_SHA256"');
      expect(assess.run).toContain("-u DROID_BIN_SHA256");
      expect(assess.run).toContain('PATH="$trusted_path"');
      expect(assess.run).toContain("droid_unavailable");
      expect(assess.env?.RUNNER_OS).toBe("${{ runner.os }}");
    });

    it("hardens the Droid CLI and judge tools install steps against poisoned PATH and OIDC credentials", () => {
      const install = steps.find((candidate) =>
        candidate.name?.startsWith("Install Droid CLI"),
      );
      const tools = named("Install judge tools");
      const clearedEnvVars = [
        "LD_AUDIT",
        "LD_LIBRARY_PATH",
        "LD_PRELOAD",
        "NODE_PATH",
        "BUN_OPTIONS",
        "NODE_OPTIONS",
        "ENV",
        "BASH_ENV",
      ];
      for (const candidate of [install, tools]) {
        expect(candidate?.shell).toBe(HARDENED_SHELL);
        expect(candidate?.run).toContain(
          "export PATH=/usr/sbin:/usr/bin:/sbin:/bin",
        );
        for (const credential of [
          ...OIDC_AND_RUNTIME_CREDENTIALS,
          "GITHUB_ENV",
          "GITHUB_PATH",
        ]) {
          expect(candidate?.run).toContain(credential);
        }
        expect(candidate?.run).toMatch(/^(\s*)unset\b/m);
        for (const name of clearedEnvVars) {
          expect(candidate?.env?.[name]).toBe("");
        }
      }
      expect(install?.env?.RUNNER_TEMP).toBe("${{ runner.temp }}");
      expect(install?.run).toContain("/usr/bin/env -i");
      expect(install?.run).toContain("/usr/bin/curl");
      expect(install?.run).toContain("/bin/sh");
      expect(install?.run).toContain("droid_path=");
      expect(install?.run).toContain("droid_sha256=");
      expect(install?.run).not.toContain('>> "$GITHUB_PATH"');

      expect(tools.env?.RUNNER_OS).toBe("${{ runner.os }}");
      expect(tools.run).toContain("/usr/bin/id -u");
      expect(tools.run).toContain("/usr/bin/sudo");
      expect(tools.run).toContain("/usr/bin/apt-get");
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

describe("deprecated risk/action.yml shim", () => {
  it("emits a deprecation warning first and mirrors autoapprove/action.yml inputs, outputs, and steps", () => {
    const canonical: {
      inputs: Record<string, unknown>;
      outputs: Record<string, unknown>;
      runs: { steps: Step[] };
    } = parse(
      readFileSync(
        join(import.meta.dir, "..", "autoapprove/action.yml"),
        "utf8",
      ),
    );
    const shim: {
      description: string;
      inputs: Record<string, unknown>;
      outputs: Record<string, unknown>;
      runs: { steps: Step[] };
    } = parse(
      readFileSync(join(import.meta.dir, "..", "risk/action.yml"), "utf8"),
    );

    expect(shim.description).toMatch(/^Deprecated:/);
    expect(Object.keys(shim.inputs)).toEqual(Object.keys(canonical.inputs));
    expect(shim.outputs).toEqual(canonical.outputs);
    expect(shim.runs.steps[0]?.run).toContain(
      "::warning title=Deprecated action::",
    );
    expect(shim.runs.steps[0]?.run).toContain(
      "Factory-AI/droid-action/autoapprove",
    );
    expect(shim.runs.steps.slice(1)).toEqual(canonical.runs.steps);
  });
});

describe("autoapprove inside the full action", () => {
  const before = rootSteps.slice(0, rootAutoapproveStart);
  const autoapprove = rootSteps.slice(rootAutoapproveStart, rootAutoapproveEnd);
  const begin = autoapprove.find(
    (candidate) => candidate.id === "autoapprove_begin",
  )!;
  const prepareStep = before.find((candidate) => candidate.id === "prepare")!;
  // What prepare reads to decide whether this run reviews, assesses, or both.
  const PLAN_INPUTS = {
    AUTOAPPROVE_STEPS_AVAILABLE: "true",
    AUTOMATIC_APPROVE: "${{ inputs.automatic_approve }}",
    AUTOMATIC_RISK_ASSESSMENT: "${{ inputs.automatic_risk_assessment }}",
    RISK_ASSESSMENT: "${{ inputs.risk_assessment }}",
    RUN_MODE: "${{ inputs.run }}",
    AUTOAPPROVE_PR_NUMBER: "${{ inputs.autoapprove_pr_number }}",
    RISK_PR_NUMBER: "${{ inputs.risk_pr_number }}",
  };

  it("runs only when prepare's run plan asks for an assessment", () => {
    expect(rootAutoapproveStart).toBeGreaterThan(0);
    expect(begin.if).toBe(
      "${{ !cancelled() && steps.prepare.outputs.run_autoapprove == 'true' }}",
    );
    expect(JSON.stringify(autoapprove)).not.toContain(
      "inputs.automatic_approve",
    );
    expect(JSON.stringify(autoapprove)).not.toContain("inputs.risk_assessment");
    expect(JSON.stringify(autoapprove)).not.toContain(
      "inputs.automatic_risk_assessment",
    );
  });

  it("tells prepare what decides the plan, and no review step anything else of the autoapprove inputs", () => {
    expect(prepareStep.env).toMatchObject(PLAN_INPUTS);
    for (const candidate of before) {
      let text = JSON.stringify(candidate);
      if (candidate === prepareStep)
        for (const expression of Object.values(PLAN_INPUTS))
          text = text.replace(expression, "");
      expect(text).not.toContain("inputs.autoapprove_");
      expect(text).not.toContain("inputs.automatic_approve");
      expect(text).not.toContain("inputs.risk_");
      expect(text).not.toContain("inputs.automatic_risk_assessment");
      expect(text).not.toContain("inputs.run ");
    }
  });

  // run_review: off exits prepare with contains_trigger=false, which every
  // review step already skips on, so no review step reads the plan.
  it("is the only prepare step that has autoapprove steps to plan for", () => {
    const subAction = load("prepare/action.yml").find((candidate) =>
      candidate.run?.includes("src/entrypoints/prepare.ts"),
    );
    expect(subAction).toBeDefined();
    expect(subAction?.env?.AUTOAPPROVE_STEPS_AVAILABLE).toBeUndefined();
    expect(subAction?.env?.RISK_STEPS_AVAILABLE).toBeUndefined();
  });

  it("leaves every review step gated on prepare's existing outputs only", () => {
    const gated = before.filter((candidate) => candidate.if);
    expect(gated.length).toBeGreaterThan(0);
    for (const candidate of gated) {
      for (const output of [
        "run_review",
        "run_autoapprove",
        "autoapprove_manual",
        "run_risk",
        "risk_manual",
        "run_reason",
      ])
        expect(candidate.if).not.toContain(`steps.prepare.outputs.${output}`);
    }
  });

  it("forwards raw canonical and deprecated dry-run, manual, and API host inputs to begin, settle, and run_summary", () => {
    const settle = autoapprove.find(
      (candidate) => candidate.id === "autoapprove_settle",
    )!;
    const summary = rootSteps.at(-1)!;

    expect(begin.env?.AUTOAPPROVE_DRY_RUN).toBe(
      "${{ inputs.autoapprove_dry_run }}",
    );
    expect(begin.env?.RISK_DRY_RUN).toBe("${{ inputs.risk_dry_run }}");
    expect(begin.run).toContain(
      'AUTOAPPROVE_DRY_RUN="${AUTOAPPROVE_DRY_RUN:-}"',
    );
    expect(begin.run).toContain('RISK_DRY_RUN="${RISK_DRY_RUN:-}"');

    expect(begin.env?.AUTOAPPROVE_MANUAL).toBe(
      "${{ steps.prepare.outputs.autoapprove_manual == 'true' && 'true' || inputs.autoapprove_manual }}",
    );
    expect(begin.env?.RISK_MANUAL).toBe("${{ inputs.risk_manual }}");
    expect(begin.run).toContain('RISK_MANUAL="${RISK_MANUAL:-}"');

    // Begin reads the deprecated API host inputs only to warn that they are
    // ignored; settle is not given them at all.
    expect(begin.env?.AUTOAPPROVE_API_BASE_URL).toBe(
      "${{ inputs.autoapprove_api_base_url || inputs.risk_api_base_url }}",
    );
    expect(begin.run).toContain(
      'AUTOAPPROVE_API_BASE_URL="${AUTOAPPROVE_API_BASE_URL:-}"',
    );
    expect(begin.run).not.toContain("RISK_API_BASE_URL");
    expect(settle.env).not.toHaveProperty("AUTOAPPROVE_API_BASE_URL");
    expect(settle.run).not.toContain('API_BASE_URL="${AUTOAPPROVE');
    expect(settle.run).not.toContain("RISK_API_BASE_URL");

    expect(summary.env?.SUMMARY_AUTOAPPROVE_DRY_RUN).toBe(
      "${{ inputs.autoapprove_dry_run }}",
    );
    expect(summary.env?.SUMMARY_RISK_DRY_RUN).toBe(
      "${{ inputs.risk_dry_run }}",
    );
    expect(summary.env?.SUMMARY_AUTOMATIC_APPROVE).toBe(
      "${{ inputs.automatic_approve }}",
    );
    expect(summary.env?.SUMMARY_AUTOMATIC_RISK).toBe(
      "${{ inputs.automatic_risk_assessment }}",
    );
    expect(summary.env?.SUMMARY_RISK_ASSESSMENT).toBe(
      "${{ inputs.risk_assessment }}",
    );
    expect(summary.env?.SUMMARY_AUTOAPPROVE_MANUAL).toBe(
      "${{ steps.prepare.outputs.autoapprove_manual == 'true' && 'true' || inputs.autoapprove_manual }}",
    );
    expect(summary.env?.SUMMARY_RISK_MANUAL).toBe("${{ inputs.risk_manual }}");
    for (const name of [
      "SUMMARY_AUTOMATIC_APPROVE",
      "SUMMARY_AUTOMATIC_RISK",
      "SUMMARY_RISK_ASSESSMENT",
      "SUMMARY_RISK_MANUAL",
      "SUMMARY_RISK_DRY_RUN",
    ]) {
      expect(summary.run).toContain(`${name}="\${${name}:-}"`);
    }
  });

  // A missing id-token: write skips the assessment in prepare; it must not
  // turn the review's job red. The local run_summary tail step runs last and
  // is strictly non-fatal.
  it("ends with the non-fatal run_summary step right after autoapprove_settle, and has no setup error step", () => {
    expect(rootSteps.at(-2)?.id).toBe("autoapprove_settle");
    expect(rootSteps.at(-1)?.id).toBe("run_summary");
    expect(rootSteps.length).toBe(rootAutoapproveEnd + 1);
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
      "AUTOAPPROVE_LEASE_TOKEN",
      "RISK_LEASE_TOKEN",
    ]) {
      expect(summarySerialized).not.toContain(secret);
    }
    for (const candidate of rootSteps)
      expect(JSON.stringify(candidate)).not.toContain("risk_setup_error");
  });

  it("runs autoapprove_assess standalone without review session handoff and wires review/autoapprove SHAs into run_summary", () => {
    const assess = autoapprove.find(
      (candidate) => candidate.id === "autoapprove_assess",
    );
    for (const removed of [
      "AUTOAPPROVE_SESSION_MODE",
      "AUTOAPPROVE_RESUME_SESSION_ID",
      "AUTOAPPROVE_SUMMARY_META_PATH",
      "REVIEW_CLI_VERSION",
      "REVIEW_CLI_CUSTOM",
      "REVIEW_PR_NUMBER",
      "REVIEW_HEAD_SHA",
      "REVIEW_BASE_SHA",
    ]) {
      expect(assess?.env?.[removed]).toBeUndefined();
    }
    const summary = rootSteps.at(-1)!;
    expect(summary.env?.SUMMARY_REVIEW_HEAD_SHA).toBe(
      "${{ steps.prepare.outputs.review_head_sha }}",
    );
    expect(summary.env?.SUMMARY_REVIEW_BASE_SHA).toBe(
      "${{ steps.prepare.outputs.review_base_sha }}",
    );
    expect(summary.env?.SUMMARY_REVIEW_CLI_VERSION).toBe(
      "${{ steps.review_cli.outputs.review_cli_version }}",
    );
    expect(summary.env?.SUMMARY_AUTOAPPROVE_BASE_SHA).toBe(
      "${{ steps.autoapprove_begin.outputs.base_sha }}",
    );
    expect(summary.env?.SUMMARY_AUTOAPPROVE_SESSION_MODE).toBeUndefined();
    expect(summary.env?.AUTOAPPROVE_SUMMARY_META_PATH).toBeUndefined();
  });

  it("starts only after the review's App token is revoked, and never reads it", () => {
    expect(before.at(-1)?.name).toBe("Revoke GitHub App token");
    for (const candidate of autoapprove) {
      expect(JSON.stringify(candidate)).not.toContain(
        "steps.prepare.outputs.github_token",
      );
      expect(JSON.stringify(candidate)).not.toContain("inputs.github_token");
    }
  });

  it("tells Factory how the review ended, or that there was none", () => {
    expect(begin.env?.AUTOAPPROVE_REVIEW_OUTCOME).toBe(
      "${{ (steps.prepare.outputs.run_review == 'off' || steps.prepare.outputs.contains_trigger != 'true' || steps.prepare.outputs.steward_skipped == 'true') && github.action_status == 'success' && 'skipped' || github.action_status }}",
    );
  });

  it("runs every script from a copy frozen before the review, never from the checkout or PATH", () => {
    for (const [id, kind] of [
      ["autoapprove_begin", "autoapprove_begin"],
      ["autoapprove_token", "autoapprove_token"],
      ["autoapprove_assess", "autoapprove_assess"],
      ["autoapprove_settle", "settle"],
    ] as const) {
      const candidate = autoapprove.find((found) => found.id === id);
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
    for (const candidate of autoapprove) {
      expect(candidate.run).not.toContain("GITHUB_ACTION_PATH");
      expect(candidate.run).not.toContain("github.action_path");
      expect(candidate.run).not.toMatch(/(^|\s)bun\s/);
    }
  });

  it("assesses the pull request a comment was left on", () => {
    expect(begin.env?.AUTOAPPROVE_PR_NUMBER).toBe(
      "${{ inputs.autoapprove_pr_number || inputs.risk_pr_number || (github.event.issue.pull_request && github.event.issue.number) || '' }}",
    );
  });

  it("gives every autoapprove step the autoapprove key, falling back to deprecated risk key and the review's", () => {
    const keyed = autoapprove.filter(
      (candidate) => candidate.env?.FACTORY_API_KEY,
    );
    expect(keyed.map((candidate) => candidate.name)).toEqual([
      "Ask Factory whether to autoapprove",
      "Assess PR for autoapprove",
      "Report autoapprove result to Factory",
    ]);
    for (const candidate of keyed)
      expect(candidate.env?.FACTORY_API_KEY).toBe(
        "${{ inputs.autoapprove_factory_api_key || inputs.risk_factory_api_key || inputs.factory_api_key }}",
      );
  });

  it("installs its own Droid CLI, before begin, instead of reusing the review's", () => {
    const install = autoapprove[0];
    expect(install?.id).toBe("autoapprove_droid");
    expect(install?.run).toContain("https://app.factory.ai/cli");
    expect(install?.run).toContain("printf 'droid_path=%s\\n'");
    expect(JSON.stringify(autoapprove)).not.toContain(
      "path_to_droid_executable",
    );
    for (const id of ["autoapprove_begin", "autoapprove_settle"]) {
      const found = autoapprove.find((candidate) => candidate.id === id);
      expect(found?.env?.AUTOAPPROVE_DROID_BIN).toBe(
        "${{ steps.autoapprove_droid.outputs.droid_path }}",
      );
      expect(found?.env?.AUTOAPPROVE_DROID_INSTALL_OUTCOME).toBe(
        "${{ steps.autoapprove_droid.outcome }}",
      );
    }
  });

  // test/autoapprove-tail-runtime.test.ts runs the standalone action's tail
  // scripts against real files; identical scripts here inherit that coverage.
  it("runs the same scripts after the judge as the standalone autoapprove action", () => {
    const standalone = load("autoapprove/action.yml");
    const pairs: Array<[string, string]> = [
      ["Install Droid CLI for autoapprove", "Install Droid CLI"],
      ["Install judge tools", "Install judge tools"],
      ["Revoke judge read token", "Revoke judge read token"],
      ["Report autoapprove result to Factory", "Report to Factory"],
    ];
    for (const [rootName, standaloneName] of pairs) {
      const mine = autoapprove.find((candidate) => candidate.name === rootName);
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
  const standalone = declared("autoapprove/action.yml");

  it.each([
    ["review_base_sha", "AUTOAPPROVE_REVIEW_BASE_SHA"],
    ["review_has_rules", "AUTOAPPROVE_REVIEW_HAS_RULES"],
  ])(
    "leaves the full action as %s and reaches the standalone begin step as %s",
    (name, variable) => {
      const fromPrepare = `\${{ steps.prepare.outputs.${name} }}`;
      expect(root.outputs?.[name]?.value).toBe(fromPrepare);
      // The bundled assessment is told the same thing the output says.
      expect(
        rootSteps.find((candidate) => candidate.id === "autoapprove_begin")
          ?.env?.[variable],
      ).toBe(fromPrepare);

      expect(standalone.inputs?.[name]).toMatchObject({
        required: false,
        default: "",
      });
      const begin = load("autoapprove/action.yml").find(
        (candidate) => candidate.id === "begin",
      );
      expect(begin?.env?.[variable]).toBe(`\${{ inputs.${name} }}`);
    },
  );
});

// Factory does not read autoapprove settings from the workflow, so an input
// for one would look like it configures the assessment while nothing reads it.
describe("autoapprove settings", () => {
  const declared = (
    relativePath: string,
  ): { inputs?: Record<string, unknown> } =>
    parse(readFileSync(join(import.meta.dir, "..", relativePath), "utf8"));

  it.each([
    { file: "autoapprove/action.yml", prefix: "" },
    { file: "risk/action.yml", prefix: "" },
    { file: "action.yml", prefix: "autoapprove_" },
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

describe("inputs and outputs that choose what runs", () => {
  const rootManifest: {
    inputs: Record<
      string,
      { description?: string; required?: boolean; default?: string }
    >;
    outputs: Record<string, { description?: string; value?: string }>;
  } = parse(readFileSync(join(import.meta.dir, "..", "action.yml"), "utf8"));
  const { inputs, outputs } = rootManifest;

  it("declares automatic_approve, autoapprove_dry_run, autoapprove_manual, and run with defaults that let canonical inputs override deprecated aliases", () => {
    expect(inputs.automatic_approve).toMatchObject({
      required: false,
      default: "",
    });
    expect(inputs.autoapprove_dry_run).toMatchObject({
      required: false,
      default: "",
    });
    expect(inputs.autoapprove_manual).toMatchObject({
      required: false,
      default: "",
    });
    expect(inputs.automatic_autoapprove).toBeUndefined();
    expect(inputs.run).toMatchObject({ required: false, default: "auto" });
  });

  // Empty defaults let canonical inputs override deprecated aliases even when set to the production default.
  it("declares autoapprove_factory_api_key and autoapprove_api_base_url with empty defaults", () => {
    expect(inputs.autoapprove_factory_api_key).toMatchObject({
      required: false,
      default: "",
    });
    expect(inputs.autoapprove_api_base_url).toMatchObject({
      required: false,
      default: "",
    });
  });

  it.each([
    ["automatic_risk_assessment", "automatic_approve"],
    ["risk_assessment", "automatic_approve"],
    ["risk_pr_number", "autoapprove_pr_number"],
    ["risk_factory_api_key", "autoapprove_factory_api_key"],
    ["risk_api_base_url", "autoapprove_api_base_url"],
    ["risk_judge_api_base_url", "autoapprove_judge_api_base_url"],
    ["risk_dry_run", "autoapprove_dry_run"],
    ["risk_manual", "autoapprove_manual"],
  ])(
    "keeps %s as a deprecated alias of %s that defaults to unset",
    (deprecated, canonical) => {
      expect(inputs[deprecated]).toMatchObject({
        required: false,
        default: "",
      });
      expect(inputs[deprecated]?.description).toMatch(/^Deprecated/);
      expect(inputs[deprecated]?.description).toContain(canonical);
    },
  );

  it("exposes canonical and deprecated autoapprove outputs and omits removed session_mode inputs/outputs", () => {
    expect(inputs.autoapprove_session_mode).toBeUndefined();
    expect(inputs.risk_session_mode).toBeUndefined();
    expect(outputs.autoapprove_session_mode).toBeUndefined();
    expect(outputs.risk_session_mode).toBeUndefined();
    expect(outputs.run_capabilities?.value).toBe(
      "${{ steps.prepare.outputs.run_capabilities }}",
    );
    expect(outputs.autoapprove_action?.value).toBe(
      "${{ steps.autoapprove_begin.outputs.action }}",
    );
    expect(outputs.autoapprove_outcome?.value).toBe(
      "${{ steps.autoapprove_settle.outputs.outcome || steps.autoapprove_begin.outputs.outcome }}",
    );
    expect(outputs.autoapprove_head_sha?.value).toBe(
      "${{ steps.autoapprove_begin.outputs.head_sha }}",
    );
    expect(outputs.run_output_path?.value).toBe(
      "${{ steps.run_summary.outputs.run_output_path }}",
    );
    for (const [deprecated, canonical] of [
      ["risk_action", "autoapprove_action"],
      ["risk_outcome", "autoapprove_outcome"],
      ["risk_head_sha", "autoapprove_head_sha"],
    ] as const) {
      const canonicalValue = outputs[canonical]?.value;
      expect(canonicalValue).toBeDefined();
      expect(outputs[deprecated]?.value).toBe(canonicalValue!);
      expect(outputs[deprecated]?.description).toMatch(/^Deprecated/);
      expect(outputs[deprecated]?.description).toContain(canonical);
    }
  });
});
