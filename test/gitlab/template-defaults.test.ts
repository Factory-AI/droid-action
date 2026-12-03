import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseAllDocuments } from "yaml";

const TEMPLATE_PATH = path.join(
  import.meta.dir,
  "../../templates/droid-review.yml",
);

function specInputs(): Record<string, { default?: unknown }> {
  const [spec] = parseAllDocuments(readFileSync(TEMPLATE_PATH, "utf8"));
  return spec!.toJS().spec.inputs;
}

describe("droid-review GitLab template defaults", () => {
  it("leaves automatic security unset so base config can override its effective true default", () => {
    expect(specInputs().automatic_security_review?.default).toBe("");
  });

  it("leaves automatic code review unset so base config can override its effective true default", () => {
    expect(specInputs().automatic_review?.default).toBe("");
  });

  it("passes review_defaults to the job unexpanded, empty unless set", () => {
    const [, job] = parseAllDocuments(readFileSync(TEMPLATE_PATH, "utf8"));
    expect(specInputs().review_defaults?.default).toBe("");
    expect(job!.toJS()["droid-review"].variables.REVIEW_DEFAULTS).toEqual({
      value: "$[[ inputs.review_defaults ]]",
      expand: false,
    });
  });
});
