import { expect, test } from "bun:test";
import { createHash } from "crypto";
import { readFileSync } from "fs";
import { parse } from "yaml";
import { buildDroidEnv } from "../base-action/src/run-droid";

const source =
  process.env.TASK32_ACTION_TEST_SOURCE ??
  new URL("../action.yml", import.meta.url);
const action = readFileSync(source, "utf8");
const assignment =
  '          TASK32_OBSERVER_DIFF_PATH="${TASK32_OBSERVER_DIFF_PATH:-}" ' +
  String.fromCharCode(92);
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

test("validator allows exactly one added metadata key and no other action/profile change", () => {
  const lines = action.split("\n");
  expect(
    lines.filter((line) => line.includes("TASK32_OBSERVER_DIFF_PATH=")),
  ).toEqual([assignment]);
  const original = lines.filter((line) => line !== assignment).join("\n");
  expect(createHash("sha256").update(original).digest("hex")).toBe(
    "73a2998cf3ab7cb366f0462b66a169655194d0e70600a5d1f102b22936d1e828",
  );
  const yaml: unknown = parse(action);
  if (!record(yaml) || !record(yaml.runs) || !Array.isArray(yaml.runs.steps))
    throw new Error("invalid action structure");
  const validator: unknown = yaml.runs.steps.find(
    (step: unknown) =>
      record(step) &&
      record(step.env) &&
      step.env.TASK32_OBSERVER_PHASE === "validator",
  );
  if (!record(validator) || typeof validator.run !== "string")
    throw new Error("validator missing");
  expect(validator.run).toContain(assignment.trim());
  expect(validator.run).not.toContain("FACTORY_HOME_OVERRIDE");
});

test("native child still withholds capture/file-command secrets and preserves normal candidate home/auth", () => {
  const native = buildDroidEnv(
    {
      HOME: "/synthetic/home",
      FACTORY_HOME_OVERRIDE: " ",
      FACTORY_API_KEY: "synthetic-required-native-auth",
      TASK32_OBSERVER_DIFF_PATH: "/synthetic/runner/droid-prompts/pr.diff",
      TASK32_OBSERVER_DIR: "/synthetic/private",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "synthetic-withheld",
      GITHUB_OUTPUT: "/synthetic/file-command",
      WORKFLOW_GITHUB_TOKEN: "synthetic-withheld",
      INPUT_SETTINGS: "synthetic-withheld",
    },
    {},
  );
  expect(native.HOME).toBe("/synthetic/home");
  expect(native.FACTORY_HOME_OVERRIDE).toBe(" ");
  expect(native.FACTORY_API_KEY).toBe("synthetic-required-native-auth");
  for (const key of [
    "TASK32_OBSERVER_DIFF_PATH",
    "TASK32_OBSERVER_DIR",
    "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
    "GITHUB_OUTPUT",
    "WORKFLOW_GITHUB_TOKEN",
    "INPUT_SETTINGS",
  ])
    expect(native[key]).toBeUndefined();
});
