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

export function readPins(root: string): Map<string, string> {
  return new Map(
    PIN_SITES.map((site) => [
      site.file,
      readPin(site, readFileSync(path.join(root, site.file), "utf8")),
    ]),
  );
}

// Returns the one SHA every site agrees on, or throws naming the disagreement.
export function currentPin(root: string): string {
  const pins = readPins(root);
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

// Fails unless HEAD is the pinned commit plus nothing but the pin itself, so
// a release always ships templates that fetch the code being released.
export function checkRelease(root: string): string[] {
  let pin: string;
  try {
    pin = currentPin(root);
  } catch (e) {
    return [(e as Error).message];
  }
  if (!git(root, "cat-file", "-e", `${pin}^{commit}`).ok) {
    return [`pinned commit ${pin} is not in this repository's history`];
  }
  if (!git(root, "merge-base", "--is-ancestor", pin, "HEAD").ok) {
    return [`pinned commit ${pin} is not an ancestor of HEAD`];
  }
  const changed = git(root, "diff", "--name-only", "--no-renames", pin, "HEAD");
  if (!changed.ok) return [changed.err];
  const problems: string[] = [];
  for (const file of changed.out.split("\n").filter(Boolean)) {
    const site = PIN_SITES.find((s) => s.file === file);
    if (!site) {
      problems.push(`${file} changed after the pinned commit ${pin}`);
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
    if (!git(root, "cat-file", "-e", `${arg}^{commit}`).ok) {
      console.error(`${arg} is not a commit in this repository`);
      process.exit(1);
    }
    setPin(root, arg);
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
    console.log(`Release head matches the pinned commit ${currentPin(root)}`);
  } else {
    console.error("usage: pin-droid-action-ref.ts set <sha> | check");
    process.exit(2);
  }
}
