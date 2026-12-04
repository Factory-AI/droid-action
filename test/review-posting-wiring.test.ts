import { describe, expect, it } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { parse } from "yaml";

const root = join(import.meta.dir, "..");
const loadAction = (relativePath: string): any =>
  parse(readFileSync(join(root, relativePath), "utf8"));

const stepById = (action: any, id: string): any =>
  action.runs.steps.find((step: any) => step.id === id);

describe("review safety wiring", () => {
  for (const relativePath of ["action.yml", "prepare/action.yml"]) {
    it(`forwards the security choice to preparation in ${relativePath}`, () => {
      const action = loadAction(relativePath);

      expect(stepById(action, "prepare").env.AUTOMATIC_SECURITY_REVIEW).toBe(
        "${{ inputs.automatic_security_review }}",
      );
    });
  }

  it("uses the actual security result when updating the final comment", () => {
    const action = loadAction("action.yml");
    const updateComment = action.runs.steps.find(
      (step: any) => step.name === "Update comment with job link",
    );

    expect(updateComment.env.AUTOMATIC_SECURITY_REVIEW).toBe(
      "${{ steps.prepare.outputs.run_security_review }}",
    );
  });

  it("wires candidate/validator caps and deterministic posting in the main action", () => {
    const action = loadAction("action.yml");

    expect(action.inputs.review_candidates_max_turns.default).toBe("100");
    expect(action.inputs.review_validator_max_turns.default).toBe("40");
    expect(stepById(action, "droid").env.INPUT_MAX_TURNS).toContain(
      "review_candidates_max_turns",
    );
    expect(stepById(action, "droid_validator").env.INPUT_MAX_TURNS).toContain(
      "review_validator_max_turns",
    );
    expect(stepById(action, "post_review").run).toContain(
      '"$REVIEW_PUBLISHER_PATH"',
    );
    expect(stepById(action, "post_review").env.REVIEW_PUBLISHER_PATH).toBe(
      "${{ steps.prepare.outputs.review_post_publisher_path }}",
    );
    expect(stepById(action, "post_review").env.REVIEW_VALIDATED_PATH).toContain(
      "review_validated_path",
    );
  });

  // The validator keeps `Execute` and reads the untrusted PR diff, so it must
  // never hold a GitHub credential; only the deterministic post step may.
  it("withholds GITHUB_TOKEN from the validator process in the main action", () => {
    const action = loadAction("action.yml");

    expect(stepById(action, "droid_validator").env).not.toHaveProperty(
      "GITHUB_TOKEN",
    );
    expect(stepById(action, "post_review").env.GITHUB_TOKEN).toBeDefined();
  });

  for (const relativePath of ["review/action.yml", "security/action.yml"]) {
    it(`wires both caps and posting in ${relativePath}`, () => {
      const action = loadAction(relativePath);

      expect(action.inputs.candidates_max_turns.default).toBe("100");
      expect(action.inputs.validator_max_turns.default).toBe("40");
      expect(stepById(action, "review").env.INPUT_MAX_TURNS).toContain(
        "candidates_max_turns",
      );
      expect(stepById(action, "validator").env.INPUT_MAX_TURNS).toContain(
        "validator_max_turns",
      );
      expect(stepById(action, "post_review").run).toContain(
        '"$REVIEW_PUBLISHER_PATH"',
      );
      expect(stepById(action, "post_review").env.REVIEW_PUBLISHER_PATH).toBe(
        "${{ steps.prompt.outputs.review_post_publisher_path }}",
      );
      expect(action.outputs.conclusion.value).toContain("post_review");
    });

    it(`withholds GITHUB_TOKEN from the validator process in ${relativePath}`, () => {
      const action = loadAction(relativePath);

      expect(stepById(action, "validator").env).not.toHaveProperty(
        "GITHUB_TOKEN",
      );
      expect(stepById(action, "post_review").env.GITHUB_TOKEN).toBeDefined();
    });
  }

  // The post step finishes the review summary, which shows the note.
  for (const relativePath of [
    "action.yml",
    "review/action.yml",
    "security/action.yml",
  ]) {
    it(`gives the post step the model-policy fallback note in ${relativePath}`, () => {
      const step = stepById(loadAction(relativePath), "post_review");

      expect(step.run).toContain(
        'MODEL_FALLBACK_NOTE="${MODEL_FALLBACK_NOTE:-}"',
      );
      expect(step.env.MODEL_FALLBACK_NOTE).toContain(
        "outputs.model_fallback_note",
      );
    });
  }

  it("exposes max_turns through the reusable base action", () => {
    const action = loadAction("base-action/action.yml");

    expect(action.inputs.max_turns).toBeDefined();
    expect(stepById(action, "run_droid").env.INPUT_MAX_TURNS).toContain(
      "max_turns",
    );
  });

  for (const relativePath of [
    "action.yml",
    "review/action.yml",
    "security/action.yml",
  ]) {
    it(`posts and finalizes cleanly when Pass 2 is short-circuited in ${relativePath}`, () => {
      const action = loadAction(relativePath);
      const postedLifecycle = action.runs.steps.find(
        (step: any) => step.name === "Review lifecycle posted",
      );
      const postReview = stepById(action, "post_review");
      const finalize = action.runs.steps.find(
        (step: any) => step.name === "Review lifecycle finalize",
      );

      expect(postedLifecycle.if).toContain(
        "steps.prepare_validator.outputs.validator_short_circuited == 'true'",
      );
      expect(postReview.if).toContain(
        "steps.prepare_validator.outputs.validator_short_circuited == 'true'",
      );
      expect(finalize.env.DROID_SUCCESS).toContain(
        "steps.prepare_validator.outputs.validator_short_circuited == 'true' && steps.post_review.outputs.conclusion == 'success'",
      );
    });
  }

  it("finalizes review lifecycle in action.yml even if prepare fails after opening it", () => {
    const action = loadAction("action.yml");
    const finalize = action.runs.steps.find(
      (step: any) => step.name === "Review lifecycle finalize",
    );

    expect(finalize.if).toContain("always()");
    expect(finalize.if).toContain(
      "steps.prepare.outputs.review_head_sha != ''",
    );
    expect(finalize.if).toContain(
      "steps.prepare.outputs.steward_skipped != 'true'",
    );
    expect(finalize.if).toContain(
      "steps.prepare.outputs.review_skipped != 'true'",
    );
  });

  it("grants checks: write in the repository's own droid-review workflow", () => {
    const workflow = loadAction(".github/workflows/droid-review.yml");
    expect(workflow.jobs["droid-review"].permissions.checks).toBe("write");
  });
});
