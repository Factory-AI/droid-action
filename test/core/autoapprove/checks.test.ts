import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  rejectCheckCommand,
  rerunCitedChecks,
} from "../../../src/core/autoapprove/checks";
import { commit, createOriginAndCheckout, evidenceAt, git } from "./fixtures";

describe("rejectCheckCommand", () => {
  it.each([
    ["npx vitest run src/a.test.ts"],
    ["cd evidence/head && bun test test/a.test.ts"],
    ["node evidence/checks/probe.mjs"],
    ["/usr/bin/env node --version"],
  ])("runs %s", (command) => {
    expect(rejectCheckCommand(command, "/home/runner", "/tmp")).toBeUndefined();
  });

  it.each([
    ["node /tmp/probe.mjs", "outside_path"],
    ["bash -c 'node /var/tmp/x.js'", "outside_path"],
    ["node /home/runner/scratch.js", "outside_path"],
    ["node ~/scratch.js", "home_path"],
    ["FILE=/tmp/x node a.js", "outside_path"],
    ['node "$HOME/probe.js"', "expanded_path"],
    ["node ${TMPDIR}/probe.js", "expanded_path"],
  ])("refuses %s", (command, reason) => {
    expect(rejectCheckCommand(command, "/home/runner", "/tmp")).toBe(reason);
  });

  it("reads a path through its .. segments before deciding it is inside the workspace", () => {
    const check = (command: string) =>
      rejectCheckCommand(command, "/home/runner", "/tmp", "/tmp/ws");
    expect(check("node /tmp/ws/evidence/checks/probe.js")).toBeUndefined();
    expect(check("node /tmp/ws/../probe.js")).toBe("outside_path");
    expect(check("node ../probe.js")).toBe("outside_path");
    expect(check("bash evidence/checks/../../../probe.sh")).toBe(
      "outside_path",
    );
    expect(check("node evidence/head/../checks/probe.sh")).toBeUndefined();
    expect(
      check("cd evidence/head && bash ../checks/probe.sh"),
    ).toBeUndefined();
    expect(check("cd evidence/head && bash ../../../probe.sh")).toBe(
      "outside_path",
    );
    expect(check("cd evidence/head && cd ../.. && bash ../probe.sh")).toBe(
      "outside_path",
    );
    expect(check("cd nonexistent/a/b; bash ../../probe.sh")).toBe(
      "outside_path",
    );
    expect(
      check("printf '%s\\n' '&& cd evidence/head &&' && bash ../probe.sh"),
    ).toBe("outside_path");
    expect(check("cd evidence/head || bash ../probe.sh")).toBe("outside_path");
    expect(rejectCheckCommand("node ../probe.js", "/home/runner", "/tmp")).toBe(
      "outside_path",
    );
  });
});

describe("rerunCitedChecks", () => {
  let repoDir = "";
  let checkoutDir = "";
  let headSha = "";
  let judgeRoot = "";

  beforeAll(async () => {
    repoDir = await mkdtemp(join(tmpdir(), "autoapprove-rerun-repo-"));
    checkoutDir = await createOriginAndCheckout(repoDir);
    await writeFile(join(checkoutDir, "app.ts"), "export const next = 1;\n");
    headSha = await commit(checkoutDir, "head");
    // The judge's workspace: its head tree carries an edit the judge made,
    // and it saved one script for a check, which reads the diff beside it.
    judgeRoot = await mkdtemp(join(tmpdir(), "autoapprove-judge-root-"));
    await mkdir(join(judgeRoot, "evidence", "head"), { recursive: true });
    await writeFile(join(judgeRoot, "evidence", "head", "planted.txt"), "x");
    await writeFile(join(judgeRoot, "evidence", "pr.diff"), "+next\n");
    await mkdir(join(judgeRoot, "evidence", "checks"));
    await writeFile(
      join(judgeRoot, "evidence", "checks", "probe.sh"),
      'grep -q "next" evidence/head/app.ts && grep -q next evidence/pr.diff\n',
    );
    // Scripts that reach the judge's head tree by its absolute path.
    await writeFile(
      join(judgeRoot, "evidence", "checks", "absolute.sh"),
      `test -f ${judgeRoot}/evidence/head/planted.txt\n`,
    );
    await symlink(
      join(judgeRoot, "evidence", "head"),
      join(judgeRoot, "evidence", "checks", "head-link"),
    );
  });

  afterAll(async () => {
    await rm(repoDir, { recursive: true, force: true });
    await rm(judgeRoot, { recursive: true, force: true });
  });

  const incrementalEvidence = (changedPaths: readonly string[]) => {
    const base = evidenceAt(judgeRoot);
    const evidenceDir = join(judgeRoot, "evidence");
    return {
      ...base,
      incremental: {
        interdiffPath: join(evidenceDir, "inter.diff"),
        priorDiffPath: join(evidenceDir, "prior.diff"),
        focusPath: join(evidenceDir, "focus.json"),
        focus: {
          priorHeadSha: "0".repeat(40),
          baseMoved: false,
          paths: changedPaths.map((path) => ({
            path,
            change: "changed" as const,
            upstreamTouched: false,
            symbols: [],
            contractLines: 0,
            importers: [],
            namedInPrior: false,
          })),
          testsToRerun: [],
          totals: {
            paths: changedPaths.length,
            interdiffLines: 1,
            contractLines: 0,
          },
        },
      },
    };
  };

  const run = (
    checks: { command: string; exitCode: number; covers: string[] }[],
    overrides: {
      checkTimeoutMs?: number;
      env?: NodeJS.ProcessEnv;
    } = {},
  ) =>
    rerunCitedChecks({
      repoDir: checkoutDir,
      headSha,
      evidence: incrementalEvidence(["app.ts"]),
      checks,
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
      ...overrides,
    });

  it("runs each check in a fresh head tree with the saved scripts, and reports its own exit codes", async () => {
    const runs = await run([
      // The judge's edit is not in the clean tree, whatever it reported.
      {
        command: "test -f evidence/head/planted.txt",
        exitCode: 0,
        covers: ["app.ts"],
      },
      { command: "bash evidence/checks/probe.sh", exitCode: 1, covers: [] },
      {
        command: `test -f ${judgeRoot}/evidence/head/app.ts`,
        exitCode: 0,
        covers: ["app.ts"],
      },
      { command: "true", exitCode: 0, covers: ["app.ts"] },
    ]);

    expect(runs).toEqual([
      { index: 0, outcome: "ran", exitCode: 1, durationMs: expect.any(Number) },
      { index: 1, outcome: "ran", exitCode: 0, durationMs: expect.any(Number) },
      { index: 2, outcome: "ran", exitCode: 0, durationMs: expect.any(Number) },
    ]);
    expect(
      (await git(checkoutDir, "worktree", "list", "--porcelain")).match(
        /^worktree /gmu,
      ),
    ).toHaveLength(1);
  });

  it("points a saved script that names the judge's head tree at the clean one", async () => {
    const runs = await run([
      { command: "bash evidence/checks/absolute.sh", exitCode: 0, covers: [] },
      {
        command: "test -f evidence/checks/head-link/planted.txt",
        exitCode: 0,
        covers: [],
      },
      {
        command: "test -f evidence/checks/head-link/app.ts",
        exitCode: 0,
        covers: [],
      },
    ]);
    expect(runs.map((entry) => entry.exitCode)).toEqual([1, 1, 0]);
  });

  it("starts each check from the clean workspace, whatever a failed one changed", async () => {
    const runs = await run([
      {
        command: [
          "echo planted > evidence/head/app.ts",
          "echo x > evidence/head/new.txt",
          "echo 'exit 0' > evidence/checks/probe.sh",
          "echo x > evidence/planted.txt",
          "echo x > tmp/x",
          "exit 1",
        ].join("; "),
        exitCode: 0,
        covers: ["app.ts"],
      },
      ...[
        "grep -q planted evidence/head/app.ts",
        "test -e evidence/head/new.txt",
        "grep -q 'exit 0' evidence/checks/probe.sh",
        "test -e evidence/planted.txt",
        "test -e tmp/x",
      ].map((command) => ({ command, exitCode: 0, covers: ["app.ts"] })),
      { command: "bash evidence/checks/probe.sh", exitCode: 0, covers: [] },
    ]);
    expect(runs.map((entry) => entry.exitCode)).toEqual([1, 1, 1, 1, 1, 1, 0]);
  });

  it("keeps the job's credentials out of a check", async () => {
    const [first] = await run(
      [
        {
          command: 'test -z "$FACTORY_API_KEY$GH_TOKEN"',
          exitCode: 0,
          covers: ["app.ts"],
        },
      ],
      {
        env: {
          PATH: process.env.PATH,
          FACTORY_API_KEY: "factory-key",
          GH_TOKEN: "gh-token",
        },
      },
    );
    expect(first).toMatchObject({ outcome: "ran", exitCode: 0 });
  });

  it("refuses a script left outside the workspace and stops a check at its time limit", async () => {
    const runs = await run(
      [
        { command: "node /tmp/probe.mjs", exitCode: 0, covers: ["app.ts"] },
        { command: "sleep 30", exitCode: 0, covers: ["app.ts"] },
      ],
      { checkTimeoutMs: 300 },
    );
    expect(runs).toEqual([
      { index: 0, outcome: "rejected", reason: "outside_path" },
      { index: 1, outcome: "timed_out", durationMs: expect.any(Number) },
    ]);
    expect(runs[1]?.durationMs).toBeLessThan(10_000);
  });

  it("skips a later check when restaging exhausts the remaining total budget", async () => {
    const start = 1_000_000;
    const realNow = Date.now;
    let calls = 0;
    // Call 1 sets deadline (+10m). Calls 2-5 run check 0 (pre-stage, post-stage,
    // start, end). Call 6 passes check 1's pre-restaging guard; call 7 fires
    // after restaging and finds the budget exhausted.
    const nowSpy = spyOn(Date, "now").mockImplementation(() => {
      calls += 1;
      return calls >= 7 ? start + 10 * 60 * 1000 + 1 : start;
    });
    try {
      const runs = await run(
        [
          { command: "exit 1", exitCode: 0, covers: ["app.ts"] },
          { command: "true", exitCode: 0, covers: ["app.ts"] },
        ],
        { checkTimeoutMs: 500 },
      );
      expect(runs).toEqual([
        { index: 0, outcome: "ran", exitCode: 1, durationMs: 0 },
        { index: 1, outcome: "skipped", reason: "time_budget" },
      ]);
    } finally {
      nowSpy.mockRestore();
      Date.now = realNow;
    }
  });

  it("rejects tracked directory symlinks that redirect cited checks outside the workspace", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "autoapprove-symlink-"));
    const symlinkRepoDir = await mkdtemp(
      join(tmpdir(), "autoapprove-symlink-repo-"),
    );
    try {
      await mkdir(join(scratch, "deep"), { recursive: true });
      await writeFile(join(scratch, "probe.sh"), "#!/bin/sh\nexit 0\n");
      const symlinkCheckout = await createOriginAndCheckout(symlinkRepoDir);
      await writeFile(join(symlinkCheckout, "app.ts"), "export const x = 1;\n");
      await symlink(join(scratch, "deep"), join(symlinkCheckout, "link"));
      const symlinkHead = await commit(symlinkCheckout, "add symlink");

      const runs = await rerunCitedChecks({
        repoDir: symlinkCheckout,
        headSha: symlinkHead,
        evidence: incrementalEvidence(["app.ts"]),
        checks: [
          {
            command: "cd evidence/head/link && bash ../../probe.sh",
            exitCode: 0,
            covers: ["app.ts"],
          },
          {
            command: "bash evidence/head/link/../../probe.sh",
            exitCode: 0,
            covers: ["app.ts"],
          },
          {
            command: "cd evidence/head && test -f ../checks/probe.sh",
            exitCode: 0,
            covers: ["app.ts"],
          },
        ],
        env: { PATH: process.env.PATH, HOME: process.env.HOME },
      });
      expect(runs).toEqual([
        { index: 0, outcome: "rejected", reason: "outside_path" },
        { index: 1, outcome: "rejected", reason: "outside_path" },
        {
          index: 2,
          outcome: "ran",
          exitCode: 0,
          durationMs: expect.any(Number),
        },
      ]);
    } finally {
      await rm(symlinkRepoDir, { recursive: true, force: true });
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it("rejects glob-matched outside symlinks, isolates unsupported shell syntax, restages before physical checks, and respects logical cd and builtins", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "autoapprove-checks-edge-"));
    const edgeRepoDir = await mkdtemp(join(tmpdir(), "autoapprove-edge-repo-"));
    try {
      await writeFile(join(scratch, "probe.sh"), "#!/bin/sh\nexit 0\n");
      const edgeCheckout = await createOriginAndCheckout(edgeRepoDir);
      await writeFile(join(edgeCheckout, "app.ts"), "export const x = 1;\n");
      await writeFile(join(edgeCheckout, "visible.sh"), "#!/bin/sh\nexit 0\n");
      await writeFile(join(edgeCheckout, "setup.sh"), "shopt -s dotglob\n");
      await symlink(join(scratch, "probe.sh"), join(edgeCheckout, "probe.sh"));
      await symlink(join(scratch, "probe.sh"), join(edgeCheckout, "2"));
      await symlink(join(scratch, "probe.sh"), join(edgeCheckout, "sample;2"));
      await symlink(join(scratch, "probe.sh"), join(edgeCheckout, "ok;"));
      await writeFile(join(edgeCheckout, "ok;2"), "#!/bin/sh\nexit 0\n");
      await writeFile(
        join(edgeCheckout, "RUN=tool"),
        '#!/bin/sh\nexec bash "$1"\n',
        { mode: 0o755 },
      );
      await symlink(
        join(scratch, "probe.sh"),
        join(edgeCheckout, ".visible.sh"),
      );
      await symlink("/usr/bin/test", join(edgeCheckout, "test"));
      await mkdir(join(edgeCheckout, "nested"), { recursive: true });
      await symlink("..", join(edgeCheckout, "nested", "link"));
      const edgeHead = await commit(edgeCheckout, "add edge fixtures");

      const runs = await rerunCitedChecks({
        repoDir: edgeCheckout,
        headSha: edgeHead,
        evidence: incrementalEvidence(["app.ts"]),
        checks: [
          // Glob matching a tracked symlink to an outside script must be rejected.
          {
            command: "bash evidence/head/probe*.sh",
            exitCode: 0,
            covers: ["app.ts"],
          },
          // Unsupported shell-quote syntax rejects only this check, not later ones.
          {
            command: ": ${MISSING:-a b}",
            exitCode: 0,
            covers: ["app.ts"],
          },
          // Explicit ./test invokes the checkout symlink pointing outside -> rejected.
          {
            command: "cd evidence/head && ./test -f app.ts",
            exitCode: 0,
            covers: ["app.ts"],
          },
          // Failed check turns a tracked file into an outside symlink, then fails.
          {
            command:
              "rm evidence/head/app.ts && ln -s /usr/bin/env evidence/head/app.ts && false",
            exitCode: 0,
            covers: ["app.ts"],
          },
          // Next check must validate against the restored head tree, not the dirty symlink,
          // and must still allow the Bash `test` builtin despite the checkout's `test` symlink.
          {
            command: "cd evidence/head && test -f app.ts && false",
            exitCode: 0,
            covers: ["app.ts"],
          },
          // Logical Bash cd through an in-workspace symlink stays inside workspace.
          {
            command:
              "cd evidence/head/nested/link && cd ../../.. && test -d head",
            exitCode: 0,
            covers: ["app.ts"],
          },
        ],
        env: { PATH: process.env.PATH, HOME: process.env.HOME },
      });
      expect(runs).toEqual([
        { index: 0, outcome: "rejected", reason: "outside_path" },
        { index: 1, outcome: "rejected", reason: "unsupported_syntax" },
        { index: 2, outcome: "rejected", reason: "outside_path" },
        {
          index: 3,
          outcome: "ran",
          exitCode: 1,
          durationMs: expect.any(Number),
        },
        {
          index: 4,
          outcome: "ran",
          exitCode: 1,
          durationMs: expect.any(Number),
        },
        {
          index: 5,
          outcome: "ran",
          exitCode: 0,
          durationMs: expect.any(Number),
        },
      ]);

      const redirAndDotRuns = await rerunCitedChecks({
        repoDir: edgeCheckout,
        headSha: edgeHead,
        evidence: incrementalEvidence(["app.ts", "visible.sh"]),
        checks: [
          // Leading input and output redirections to outside symlinks are rejected.
          {
            command: "cd evidence/head && < probe.sh true",
            exitCode: 0,
            covers: ["app.ts"],
          },
          {
            command: "cd evidence/head && > probe.sh true",
            exitCode: 0,
            covers: ["app.ts"],
          },
          // Explicit leading-dot glob and dotglob option still reject hidden outside symlink.
          {
            command: "cd evidence/head && bash .*visible.sh",
            exitCode: 0,
            covers: ["visible.sh"],
          },
          {
            command: "cd evidence/head && shopt -s dotglob && bash *visible.sh",
            exitCode: 0,
            covers: ["visible.sh"],
          },
          // Leading in-workspace redirection preserves command-position builtin handling.
          {
            command: "cd evidence/head && < app.ts test -f app.ts && exit 4",
            exitCode: 0,
            covers: ["app.ts"],
          },
          // Numeric argument before a redirection and escaped-separator filenames
          // are validated as paths rather than stripped as fd prefixes.
          {
            command: "cd evidence/head && bash 2 >local.log",
            exitCode: 0,
            covers: ["app.ts"],
          },
          {
            command: "cd evidence/head && bash sample\\;2>local.log",
            exitCode: 0,
            covers: ["app.ts"],
          },
          // Quote-concatenated dotglob activation and sourced setup scripts are caught.
          {
            command:
              'cd evidence/head && sh"opt" -s dot"glob" && bash *visible.sh',
            exitCode: 0,
            covers: ["visible.sh"],
          },
          {
            command: "cd evidence/head && source setup.sh && bash *visible.sh",
            exitCode: 0,
            covers: ["visible.sh"],
          },
          // Subshell/pipeline disables, short-circuited disables, and clearing
          // GLOBIGNORE cannot bypass dotglob containment once enabled.
          {
            command:
              "shopt -s dotglob; (shopt -u dotglob); bash evidence/head/*visible.sh",
            exitCode: 0,
            covers: ["visible.sh"],
          },
          {
            command:
              "shopt -s dotglob; true || shopt -u dotglob && bash evidence/head/*visible.sh",
            exitCode: 0,
            covers: ["visible.sh"],
          },
          {
            command:
              "GLOBIGNORE=x; GLOBIGNORE=; bash evidence/head/*visible.sh",
            exitCode: 0,
            covers: ["visible.sh"],
          },
          // Wildcard prefix assignments do not mask shopt, and nullglob fails closed.
          {
            command:
              "FLAG=* shopt -s dotglob && bash evidence/head/*visible.sh",
            exitCode: 0,
            covers: ["visible.sh"],
          },
          {
            command:
              "shopt -s nullglob && /nonexistent-* shopt -s dotglob && bash evidence/head/*visible.sh",
            exitCode: 0,
            covers: ["visible.sh"],
          },
          // Quoted or escaped assignment prefixes are executables, so their operands
          // must still undergo physical path validation.
          {
            command: 'cd evidence/head && PATH=.:$PATH "RUN"=* probe.sh',
            exitCode: 0,
            covers: ["app.ts"],
          },
          {
            command: "cd evidence/head && PATH=.:$PATH R\\UN=* probe.sh",
            exitCode: 0,
            covers: ["app.ts"],
          },
          // Active variable suffixes, expanded file-test operands, and ANSI-C
          // quote markers inside comments fail closed.
          {
            command: "bash evidence/head/probe.sh$UNSET_SUFFIX",
            exitCode: 0,
            covers: ["app.ts"],
          },
          {
            command: 'test -d "${HOME}"',
            exitCode: 0,
            covers: ["app.ts"],
          },
          {
            command: "echo ok # $'keep\\'\nbash evidence/head/probe.sh",
            exitCode: 0,
            covers: ["app.ts"],
          },
          {
            command: "bash <<< 'test -d /tmp'",
            exitCode: 0,
            covers: ["app.ts"],
          },
          {
            command: "bash <<< 'test -d \"$HOME\"'",
            exitCode: 0,
            covers: ["app.ts"],
          },
          {
            command: "printf 'test -d %s\\n' \"$HOME\" | bash",
            exitCode: 0,
            covers: ["app.ts"],
          },
          {
            command: 'echo "test -d $HOME" |& bash',
            exitCode: 0,
            covers: ["app.ts"],
          },
          // Leading and trailing adjacent fd prefixes work even with a symlink named "2",
          // while shopt -u dotglob and option names in comments do not over-reject.
          {
            command:
              "cd evidence/head && 2> local.log test -f app.ts 2>&1 && exit 3",
            exitCode: 0,
            covers: ["app.ts"],
          },
          // Escaped semicolon filename ending in 2 runs even when the shorter
          // prefix points outside, and a shopt redirection wildcard does not
          // taint later globs.
          {
            command: "cd evidence/head && bash ok\\;2>local.log && exit 5",
            exitCode: 0,
            covers: ["app.ts"],
          },
          // Wildcard executables preserve command position and reset per-stage glob state;
          // genuine wildcard-valued prefix assignments are not pathname-expanded under nullglob.
          {
            command:
              "cd evidence/head && /usr/bin/pr?ntf shopt >/dev/null && test -f app.t? && exit 6",
            exitCode: 0,
            covers: ["app.ts"],
          },
          {
            command:
              "cd evidence/head && shopt -s nullglob && PATTERN=*.test.ts printenv PATTERN >/dev/null && exit 7",
            exitCode: 0,
            covers: ["app.ts"],
          },
          // Standalone [ builtin, scalar/negated test comparisons, printf output,
          // data-only here-strings, nonbreaking space before #, ANSI-C quoting,
          // and line continuations before comments remain supported.
          {
            command:
              'cd evidence/head && shopt -s nullglob && [ -f app.ts ] && test $? -eq 0 && mode=ci && test "${mode}" = ci && test "x$CI" = xtrue && ! test "$CI" = false && printf \'%s\\n\' "$CI" | grep -qx true && cat <<< "CI=$CI" | grep -qx "CI=true" && printf \'%s\' \u00a0# \'a\nb\' >/dev/null && exit 8',
            exitCode: 0,
            covers: ["app.ts"],
          },
          {
            command:
              "cd $'evidence\\057head\\057nested' && cd ../../.. && test -d evidence && printf '%s' foo\\\n#bar >/dev/null \\\n# $(echo ignored)\nexit 9",
            exitCode: 0,
            covers: ["app.ts"],
          },
          {
            command:
              "cd evidence/head && /usr/bin/tru? app.t? | shopt -u dotglob < app.t? && bash *visible.sh # extglob dotglob",
            exitCode: 0,
            covers: ["visible.sh"],
          },
        ],
        env: { PATH: process.env.PATH, HOME: process.env.HOME, CI: "true" },
      });
      expect(redirAndDotRuns).toEqual([
        { index: 0, outcome: "rejected", reason: "outside_path" },
        { index: 1, outcome: "rejected", reason: "outside_path" },
        { index: 2, outcome: "rejected", reason: "outside_path" },
        { index: 3, outcome: "rejected", reason: "outside_path" },
        {
          index: 4,
          outcome: "ran",
          exitCode: 4,
          durationMs: expect.any(Number),
        },
        { index: 5, outcome: "rejected", reason: "outside_path" },
        { index: 6, outcome: "rejected", reason: "outside_path" },
        { index: 7, outcome: "rejected", reason: "outside_path" },
        { index: 8, outcome: "rejected", reason: "unsupported_syntax" },
        { index: 9, outcome: "rejected", reason: "outside_path" },
        { index: 10, outcome: "rejected", reason: "outside_path" },
        { index: 11, outcome: "rejected", reason: "outside_path" },
        { index: 12, outcome: "rejected", reason: "outside_path" },
        { index: 13, outcome: "rejected", reason: "unsupported_syntax" },
        { index: 14, outcome: "rejected", reason: "outside_path" },
        { index: 15, outcome: "rejected", reason: "outside_path" },
        { index: 16, outcome: "rejected", reason: "expanded_path" },
        { index: 17, outcome: "rejected", reason: "expanded_path" },
        { index: 18, outcome: "rejected", reason: "outside_path" },
        { index: 19, outcome: "rejected", reason: "outside_path" },
        { index: 20, outcome: "rejected", reason: "unsupported_syntax" },
        { index: 21, outcome: "rejected", reason: "expanded_path" },
        { index: 22, outcome: "rejected", reason: "expanded_path" },
        {
          index: 23,
          outcome: "ran",
          exitCode: 3,
          durationMs: expect.any(Number),
        },
        {
          index: 24,
          outcome: "ran",
          exitCode: 5,
          durationMs: expect.any(Number),
        },
        {
          index: 25,
          outcome: "ran",
          exitCode: 6,
          durationMs: expect.any(Number),
        },
        {
          index: 26,
          outcome: "ran",
          exitCode: 7,
          durationMs: expect.any(Number),
        },
        {
          index: 27,
          outcome: "ran",
          exitCode: 8,
          durationMs: expect.any(Number),
        },
        {
          index: 28,
          outcome: "ran",
          exitCode: 9,
          durationMs: expect.any(Number),
        },
        {
          index: 29,
          outcome: "ran",
          exitCode: 0,
          durationMs: expect.any(Number),
        },
      ]);
    } finally {
      await rm(edgeRepoDir, { recursive: true, force: true });
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it("leaves every check unrun when the head cannot be checked out", async () => {
    const runs = await rerunCitedChecks({
      repoDir: checkoutDir,
      headSha: "d".repeat(40),
      evidence: incrementalEvidence(["app.ts"]),
      checks: [{ command: "true", exitCode: 0, covers: ["app.ts"] }],
      env: { PATH: process.env.PATH },
    });
    expect(runs).toEqual([
      { index: 0, outcome: "skipped", reason: "workspace_failed" },
    ]);
  });
});
