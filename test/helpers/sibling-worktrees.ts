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
  const cases = ["none", "clean", "header", "disabled", "malformed"];
  // Root can read mode 000 files.
  if (process.getuid?.() !== 0) cases.push("unreadable");
  it.each(cases)("checks sibling metadata before handoff: %s", (scenario) => {
    const m = machine();
    git(m.checkout, "config", "extensions.worktreeConfig", "true");
    if (scenario === "none") {
      const run = m.run("before");
      expect(run.status, run.stderr).toBe(0);
      return;
    }
    for (const name of ["first", "second"]) {
      const sibling = path.join(m.root, name);
      git(m.checkout, "worktree", "add", "--detach", sibling);
      git(sibling, "config", "--worktree", "fixture.keep", "yes");
    }
    const config = path.join(
      m.checkout,
      ".git/worktrees/second/config.worktree",
    );
    if (scenario === "header" || scenario === "disabled")
      git(
        path.join(m.root, "second"),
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
    const run = m.run("before");
    if (scenario === "unreadable") fs.chmodSync(config, 0o600);
    expect(run.status, run.stderr).toBe(scenario === "clean" ? 0 : 1);
    expect(run.stderr).not.toContain("sibling-fixture");
    expect(fs.readFileSync(config)).toEqual(before);
  });
}
