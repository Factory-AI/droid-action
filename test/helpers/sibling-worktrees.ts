import { expect, it } from "bun:test";
import * as fs from "fs";
import * as path from "path";

export function testSiblingWorktrees(
  machine: () => {
    checkout: string;
    root: string;
    run(phase: "before"): { status: number | null; stderr: string };
  },
  git: (cwd: string, ...args: string[]) => string,
) {
  it.each([
    ["dormant", "http.extraHeader", "Authorization: fixture-only"],
    ["proxy", "http.proxy", "user:fixture-only@localhost:3128"],
    [
      "url proxy",
      "http.https://example.org/.proxy",
      "user:fixture-only@localhost:3128",
    ],
    [
      "remote proxy",
      "remote.fixture.proxy",
      "user:fixture-only@localhost:3128",
    ],
    ["scheme proxy", "http.proxy", "https://user:fixture-only@localhost:3128"],
    ["include", "include.path", "fixture-only"],
    ["conditional", "includeIf.onbranch:inactive.path", "fixture-only"],
    ["url", "remote.fixture.url", "https://fixture-only@example.org/repo"],
    [
      "pushurl",
      "remote.fixture.pushurl",
      "https://fixture-only@example.org/repo",
    ],
    ["key", "url.https://fixture-only@example.org/.insteadOf", "alias:"],
    ["common", "url.https://fixture-only@example.org/.insteadOf", "alias:"],
  ])("refuses unsafe handed-over config: %s", (scenario, key, value) => {
    const m = machine();
    git(m.checkout, "config", "extensions.worktreeConfig", "true");
    git(
      m.checkout,
      "config",
      scenario === "common" ? "--local" : "--worktree",
      key,
      value,
    );
    if (scenario === "dormant")
      git(
        m.checkout,
        "config",
        "--local",
        "extensions.worktreeConfig",
        "false",
      );
    const run = m.run("before");
    expect(run.status, run.stderr).toBe(1);
    expect(run.stderr).not.toContain("fixture-only");
  });

  it("refuses an active configuration symlink without editing its target", () => {
    const m = machine();
    git(m.checkout, "config", "extensions.worktreeConfig", "true");
    const target = path.join(m.root, "fixture");
    const content = "[http]\nextraHeader = fixture-only\n";
    fs.writeFileSync(target, content);
    fs.symlinkSync(target, path.join(m.checkout, ".git/config.worktree"));
    expect(m.run("before").status).toBe(1);
    expect(fs.readFileSync(target, "utf8")).toBe(content);
  });

  it("accepts a scheme-less proxy without userinfo", () => {
    const m = machine();
    git(m.checkout, "config", "http.proxy", "localhost:3128");
    const run = m.run("before");
    expect(run.status, run.stderr).toBe(0);
  });

  const cases = [
    "none",
    "clean",
    "header",
    "disabled",
    "malformed",
    "linked-clean",
    "linked-header",
    "linked-main-header",
    "include",
    "includeIf",
  ];
  // Root can read mode 000 files.
  if (process.getuid?.() !== 0) cases.push("unreadable", "unlistable");
  it.each(cases)("checks sibling metadata before handoff: %s", (scenario) => {
    const m = machine();
    git(m.checkout, "config", "extensions.worktreeConfig", "true");
    if (scenario === "none") {
      const run = m.run("before");
      expect(run.status, run.stderr).toBe(0);
      return;
    }
    let main = m.checkout;
    if (scenario.startsWith("linked-")) {
      main = path.join(m.root, "main");
      fs.renameSync(m.checkout, main);
    }
    const first = main === m.checkout ? path.join(m.root, "first") : m.checkout;
    const second = path.join(m.root, "second");
    for (const sibling of [first, second]) {
      git(main, "worktree", "add", "--detach", sibling);
      git(sibling, "config", "--worktree", "fixture.keep", "yes");
    }
    const worktrees = path.join(main, ".git/worktrees");
    if (scenario === "linked-clean")
      git(first, "config", "--worktree", "http.extraheader", "active-fixture");
    const checkMain = scenario === "linked-main-header";
    const config = checkMain
      ? path.join(main, ".git/config.worktree")
      : path.join(worktrees, "second/config.worktree");
    if (scenario === "include" || scenario === "includeIf") {
      const included = path.join(worktrees, "second", "fixture");
      git(
        second,
        "config",
        "--file",
        included,
        "http.extraheader",
        "Authorization: sibling-fixture",
      );
      git(
        second,
        "config",
        "--worktree",
        scenario === "include"
          ? "include.path"
          : "includeIf.onbranch:inactive.path",
        included,
      );
    }
    if (
      scenario === "header" ||
      scenario === "disabled" ||
      scenario === "linked-header" ||
      checkMain
    )
      git(
        checkMain ? main : second,
        "config",
        "--worktree",
        "http.https://example.org/.extraheader",
        "Authorization: sibling-fixture",
      );
    if (scenario === "disabled")
      git(
        m.checkout,
        "config",
        "--local",
        "extensions.worktreeConfig",
        "false",
      );
    if (scenario === "malformed") fs.appendFileSync(config, "[broken\n");
    const before = fs.readFileSync(config);
    if (scenario === "unreadable") fs.chmodSync(config, 0);
    if (scenario === "unlistable") {
      fs.chmodSync(worktrees, 0o100);
      expect(() => fs.readdirSync(worktrees)).toThrow(/EACCES/);
    }
    const run = m.run("before");
    if (scenario === "unlistable") fs.chmodSync(worktrees, 0o700);
    if (scenario === "unreadable") fs.chmodSync(config, 0o600);
    expect(run.status, run.stderr).toBe(
      scenario === "clean" || scenario === "linked-clean" ? 0 : 1,
    );
    expect(run.stderr).not.toContain("sibling-fixture");
    if (scenario === "linked-clean")
      expect(git(first, "config", "--worktree", "--list")).not.toContain(
        "active-fixture",
      );
    expect(fs.readFileSync(config)).toEqual(before);
  });
}
