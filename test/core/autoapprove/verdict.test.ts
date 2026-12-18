import { describe, expect, it } from "bun:test";
import { AutoapprovePlanSchema } from "../../../src/core/autoapprove/types";
import { compileAutoapproveVerdictSchema } from "../../../src/core/autoapprove/verdict";
import { judge, planFor, validVerdict } from "./fixtures";

const base = { verdict: true, brief: "- Fine.", details: "Fixed." };

describe("compileAutoapproveVerdictSchema", () => {
  const schema = compileAutoapproveVerdictSchema({}, { incremental: true });

  it.each([null, "yes", { value: true }])(
    "drops a stray verdict of any value (%p) from a judge served without one",
    (verdict) => {
      const { verdict: _omitted, ...answer } = validVerdict;
      const omitted = compileAutoapproveVerdictSchema(judge.scores, {
        verdictField: "omitted",
      });

      expect(omitted.parse({ ...answer, verdict })).toStrictEqual(answer);
      expect(
        compileAutoapproveVerdictSchema(judge.scores).safeParse({
          ...answer,
          verdict,
        }).success,
      ).toBe(false);
      expect(omitted.safeParse({ ...answer, verdict, extra: 1 }).success).toBe(
        false,
      );
    },
  );

  describe("a judge that omits the verdict and declares no scores", () => {
    const direct = compileAutoapproveVerdictSchema(
      {},
      { verdictField: "omitted" },
    );
    const prose = { brief: "- Fine.", details: "Fixed." };

    it.each(["minimal", "low", "medium", "high", "critical"] as const)(
      "accepts %s and drops a stray verdict",
      (level) => {
        const answer = { level, ...prose };
        expect(direct.parse(answer)).toStrictEqual(answer);
        expect(direct.parse({ ...answer, verdict: false })).toStrictEqual(
          answer,
        );
        expect(direct.parse({ ...answer, verdict: "yes" })).toStrictEqual(
          answer,
        );
      },
    );

    it.each([
      {},
      { level: "unknown" },
      { level: 0 },
      { level: "low", scores: {} },
      { level: "low", confidence: 5 },
      { level: "low", checks: [] },
      { level: "low", resolvedConcerns: [] },
      { level: "low", brief: "" },
      { level: "low", details: "" },
    ])("rejects %j", (fields) => {
      expect(direct.safeParse({ ...prose, ...fields }).success).toBe(false);
    });

    it("keeps the level when truncating both Markdown fields", () => {
      expect(
        direct.parse({
          level: "high",
          brief: "b".repeat(801),
          details: "d".repeat(6001),
        }),
      ).toStrictEqual({
        level: "high",
        brief: `${"b".repeat(799)}…`,
        details: `${"d".repeat(5999)}…`,
      });
    });
  });

  it.each(["required", "omitted"] as const)(
    "does not accept a level alongside or instead of declared scores (%s)",
    (verdictField) => {
      const scored = compileAutoapproveVerdictSchema(judge.scores, {
        verdictField,
      });
      expect(scored.safeParse({ ...validVerdict, level: "low" }).success).toBe(
        false,
      );
      expect(scored.safeParse({ ...base, level: "low" }).success).toBe(false);
      expect(scored.safeParse(base).success).toBe(false);
    },
  );

  it("keeps a full judgment to verdict, brief, details and scores", () => {
    const full = compileAutoapproveVerdictSchema({});
    expect(full.safeParse(base).success).toBe(true);
    for (const extra of [
      { resolvedConcerns: [] },
      { checks: [{ command: "bun test", exitCode: 0, covers: [] }] },
    ]) {
      expect(full.safeParse({ ...base, ...extra }).success).toBe(false);
    }
  });

  it("accepts the concerns a re-check resolved and the checks it ran", () => {
    const answer = {
      ...base,
      resolvedConcerns: [{ concern: "c1", evidence: "`src/a.ts:12` retries." }],
      checks: [
        {
          command: "bun test test/a.test.ts",
          exitCode: 0,
          covers: ["src/a.ts"],
          // A key the contract does not name, inside one listed check.
          note: "passed",
        },
      ],
    };

    expect(schema.parse(answer)).toEqual({
      ...base,
      resolvedConcerns: answer.resolvedConcerns,
      checks: [
        {
          command: "bun test test/a.test.ts",
          exitCode: 0,
          covers: ["src/a.ts"],
        },
      ],
    });
  });

  it.each([
    [
      "a concern id Factory never serves",
      { resolvedConcerns: [{ concern: "first", evidence: "x" }] },
    ],
    [
      "a check without its exit code",
      { checks: [{ command: "bun test", covers: [] }] },
    ],
    ["a key outside the contract", { resolved: true }],
    [
      // Cut to length, it would run as `true`, without the failing tail.
      "a check command too long to run as written",
      {
        checks: [
          {
            command: `true #${"x".repeat(500)}\nfalse`,
            exitCode: 0,
            covers: [],
          },
        ],
      },
    ],
  ])("rejects %s", (_name, extra) => {
    expect(schema.safeParse({ ...base, ...extra }).success).toBe(false);
  });
});

describe("AutoapprovePlanSchema", () => {
  it("retains a prior risk level without requiring or inventing a boolean verdict", () => {
    const prose = { brief: "- Prior.", details: "Prior details." };
    const plan = (prior: unknown) =>
      AutoapprovePlanSchema.safeParse({
        ...planFor({
          judge: { ...judge, scores: {}, verdictField: "omitted" },
        }),
        incremental: {
          mode: "enforce",
          reason: "eligible",
          priorHeadSha: "e".repeat(40),
          priorBaseSha: "f".repeat(40),
          prior,
        },
      });
    const prior = { level: "high", ...prose } as const;
    expect(plan(prior).data?.incremental?.prior).toStrictEqual(prior);
    const both = { ...prior, verdict: false };
    expect(
      plan({ ...both, futureKey: 1 }).data?.incremental?.prior,
    ).toStrictEqual(both);
    expect(plan({ ...both, level: "hgh" }).success).toBe(false);
    expect(plan({ ...both, verdict: "false" }).success).toBe(false);
    expect(plan(prose).success).toBe(false);
    expect(plan({ ...prose, level: "unknown" }).success).toBe(false);
  });

  it("keeps a declined prior's outcome and concerns for the judge", () => {
    const prior = {
      verdict: false,
      outcome: "doNotApprove",
      brief: "- `src/a.ts:12` drops the retry.",
      details: "See above.",
      concerns: [{ id: "c1", text: "`src/a.ts:12` drops the retry." }],
    };

    expect(
      AutoapprovePlanSchema.parse({
        ...planFor(),
        incremental: {
          mode: "shadow",
          reason: "prior_concern_targeted",
          priorHeadSha: "e".repeat(40),
          priorBaseSha: "f".repeat(40),
          prior,
        },
      }).incremental?.prior,
    ).toEqual(prior);
  });
});
