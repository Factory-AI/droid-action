#!/usr/bin/env bun
// Keeps the default droid_action_ref of every copy-ready template (and the
// doc copies of them) on one droid-action commit.
//
//   bun scripts/pin-droid-action-ref.ts set <sha>   rewrite every pin site
//   bun scripts/pin-droid-action-ref.ts check       release guard (CI, PRs into main)
//
// A commit cannot name itself, so the pin is the commit just before the one
// that writes it. Before each dev -> main release, run `set` with the current
// dev head and merge that pin-only change into dev; `check` then passes
// because nothing but the pin differs between the pinned commit and the
// release head.

import { readFileSync, writeFileSync } from "fs";
import * as path from "path";

export type PinSite = {
  file: string;
  // Three groups: text before the value, the value, text after it.
  pattern: RegExp;
};

const VALUE_IN_DEFAULT =
  /(DROID_ACTION_REF="\$\{DROID_ACTION_REF:-)([^}"\n]*)(\}")/g;
const AZURE_VARIABLE = /(- name: DROID_ACTION_REF\n\s+value: )(\S+)()/g;

export const PIN_SITES: PinSite[] = [
  {
    file: "templates/droid-review.yml",
    pattern:
      /(\n {4}droid_action_ref:\n(?: {6}.*\n)+? {6}default: ")([^"\n]*)(")/g,
  },
  { file: "azure-devops/droid-review.yml", pattern: AZURE_VARIABLE },
  { file: "docs/azure-devops-setup.md", pattern: AZURE_VARIABLE },
  {
    file: "bitbucket/pipelines/bitbucket-pipelines.yml",
    pattern: VALUE_IN_DEFAULT,
  },
  {
    file: "bitbucket/pipelines/shared-pipeline.yml",
    pattern: VALUE_IN_DEFAULT,
  },
  { file: "README.md", pattern: VALUE_IN_DEFAULT },
  { file: "docs/bitbucket-setup.md", pattern: VALUE_IN_DEFAULT },
  {
    file: "bitbucket/examples/Jenkinsfile",
    pattern: /(DROID_ACTION_REF = ')([^'\n]*)(')/g,
  },
  {
    file: "bitbucket/examples/bamboo-specs.yml",
    pattern: /(\n {2}DROID_ACTION_REF: )(\S+)()/g,
  },
];

export const FULL_SHA = /^[0-9a-f]{40}$/;

export function readPin(site: PinSite, content: string): string {
  const matches = [...content.matchAll(site.pattern)];
  if (matches.length !== 1) {
    throw new Error(
      `${site.file}: expected one droid_action_ref default, found ${matches.length}`,
    );
  }
  return matches[0]![2]!;
}

export function writePin(site: PinSite, content: string, sha: string): string {
  readPin(site, content);
  return content.replace(
    site.pattern,
    (_, before, _value, after) => before + sha + after,
  );
}

// Reads the pins from the working tree, or from commit `rev` when given.
export function readPins(root: string, rev?: string): Map<string, string> {
  return new Map(
    PIN_SITES.map((site) => {
      let content: string;
      if (rev === undefined) {
        content = readFileSync(path.join(root, site.file), "utf8");
      } else {
        const show = git(root, "show", `${rev}:${site.file}`);
        if (!show.ok) throw new Error(`${site.file}: ${show.err}`);
        content = show.out;
      }
      return [site.file, readPin(site, content)];
    }),
  );
}

// Returns the one SHA every site agrees on, or throws naming the disagreement.
export function currentPin(root: string, rev?: string): string {
  const pins = readPins(root, rev);
  const values = new Set(pins.values());
  const [pin] = values;
  if (values.size !== 1 || !FULL_SHA.test(pin!)) {
    const list = [...pins].map(([file, v]) => `  ${file}: ${v}`).join("\n");
    throw new Error(
      `droid_action_ref defaults must all be the same full commit SHA:\n${list}`,
    );
  }
  return pin!;
}

export function setPin(root: string, sha: string): void {
  if (!FULL_SHA.test(sha)) {
    throw new Error(`not a full lowercase 40-character commit SHA: ${sha}`);
  }
  if (!isCommit(root, sha)) {
    throw new Error(`${sha} is not a commit in this repository`);
  }
  for (const site of PIN_SITES) {
    const file = path.join(root, site.file);
    writeFileSync(file, writePin(site, readFileSync(file, "utf8"), sha));
  }
}

function git(root: string, ...args: string[]) {
  const run = Bun.spawnSync(["git", "-C", root, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    ok: run.exitCode === 0,
    out: run.stdout.toString(),
    err: run.stderr.toString().trim(),
  };
}

// The checkout guards compare the fetched commit's SHA with the pin, so an
// annotated tag's object SHA, which git peels to a commit, can never match.
function isCommit(root: string, sha: string): boolean {
  const type = git(root, "cat-file", "-t", sha);
  return type.ok && type.out.trim() === "commit";
}

// Fails unless HEAD is the pinned commit plus nothing but the pin itself, so
// a release always ships templates that fetch the code being released. The
// pin is read from HEAD, not the working tree, since HEAD is what ships.
export function checkRelease(root: string): string[] {
  let pin: string;
  try {
    pin = currentPin(root, "HEAD");
  } catch (e) {
    return [(e as Error).message];
  }
  if (!isCommit(root, pin)) {
    return [`pinned ${pin} is not a commit in this repository`];
  }
  if (!git(root, "merge-base", "--is-ancestor", pin, "HEAD").ok) {
    return [`pinned commit ${pin} is not an ancestor of HEAD`];
  }
  const changed = git(root, "diff", "--raw", "-z", "--no-renames", pin, "HEAD");
  if (!changed.ok) return [changed.err];
  // -z --raw output is ":<old mode> <new mode> <old> <new> <status>\0<path>\0".
  const fields = changed.out.split("\0");
  const problems: string[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [oldMode, newMode] = fields[i]!.slice(1).split(" ");
    const file = fields[i + 1]!;
    const site = PIN_SITES.find((s) => s.file === file);
    if (!site) {
      problems.push(`${file} changed after the pinned commit ${pin}`);
      continue;
    }
    if (oldMode !== newMode) {
      problems.push(`${file} changed mode after the pinned commit ${pin}`);
      continue;
    }
    const before = git(root, "show", `${pin}:${file}`);
    const after = git(root, "show", `HEAD:${file}`);
    let expected: string | undefined;
    try {
      expected = before.ok ? writePin(site, before.out, pin) : undefined;
    } catch {
      expected = undefined;
    }
    if (expected !== after.out) {
      problems.push(
        `${file} changed after the pinned commit ${pin} beyond the pin`,
      );
    }
  }
  return problems;
}

if (import.meta.main) {
  const root = path.resolve(import.meta.dir, "..");
  const [command, arg] = process.argv.slice(2);
  if (command === "set" && arg) {
    try {
      setPin(root, arg);
    } catch (e) {
      console.error((e as Error).message);
      process.exit(1);
    }
    console.log(`Pinned ${PIN_SITES.length} sites to ${arg}`);
  } else if (command === "check" && !arg) {
    const problems = checkRelease(root);
    if (problems.length) {
      for (const p of problems) console.error(p);
      console.error(
        "\nA release must pin the commit it ships. On dev, run\n" +
          '  bun scripts/pin-droid-action-ref.ts set "$(git rev-parse origin/dev)"\n' +
          "merge that change into dev, and update this pull request.",
      );
      process.exit(1);
    }
    console.log(
      `Release head matches the pinned commit ${currentPin(root, "HEAD")}`,
    );
  } else {
    console.error("usage: pin-droid-action-ref.ts set <sha> | check");
    process.exit(2);
  }
}
