import { execFileSync } from "node:child_process";
import { parse as parseShellArgs } from "shell-quote";

/**
 * Decodes the `--tag` value from a `droid_args` output string the same way
 * base-action does before spawning the CLI: shell-split, then JSON-parse.
 */
export function parseSessionTagFromDroidArgs(droidArgs: string): unknown {
  const tokens = parseShellArgs(droidArgs).filter(
    (token): token is string => typeof token === "string",
  );
  const tagIndex = tokens.indexOf("--tag");
  if (tagIndex === -1 || tagIndex + 1 >= tokens.length) {
    throw new Error(`No --tag value found in droid_args: ${droidArgs}`);
  }
  return JSON.parse(tokens[tagIndex + 1]!);
}

/** Creates a real action worktree with a fixed commit independent of the PR fixture. */
export function seedActionCheckout(dir: string): string {
  const git = (args: string[], input?: string) =>
    execFileSync("git", args, { cwd: dir, input, encoding: "utf8" }).trim();
  git(["init", "-q", "--initial-branch=main"]);
  git(
    ["fast-import", "--quiet"],
    "commit refs/heads/main\ncommitter Fixture <fixture@example.com> 1700000000 +0000\ndata 6\naction\n\n",
  );
  return git(["rev-parse", "HEAD"]);
}

export function reviewPassTagsFromShim(shim: string): unknown[] {
  return ["CANDIDATES", "VALIDATOR"].map((pass) => {
    const value = shim.match(
      new RegExp(`^export DROID_SESSION_TAG_${pass}='(.*)'$`, "m"),
    )?.[1];
    if (!value) throw new Error(`Missing review tag for ${pass}`);
    return JSON.parse(value);
  });
}
