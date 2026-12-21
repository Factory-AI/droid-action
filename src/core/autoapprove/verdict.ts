import { z } from "zod";
import {
  AutoapproveRiskLevelSchema,
  MAX_CITED_CHECKS,
  type AutoapproveVerdictField,
  type RiskScoreRanges,
} from "./types";

// A model cannot count characters, so an overrun of prose is cut with a
// marker rather than rejected, and the verdict it carries still lands.
const BRIEF_MAX_CHARS = 800;
const DETAILS_MAX_CHARS = 6_000;
const EVIDENCE_MAX_CHARS = 600;
// A command is run again, so it is never cut: a cut one is another command.
const COMMAND_MAX_CHARS = 500;
const MAX_LISTED = 20;
const MAX_COVERS = 50;
const TRUNCATION_MARK = "…";

function truncatedMarkdown(max: number) {
  return z
    .string()
    .min(1)
    .transform((value) =>
      value.length > max
        ? `${value.slice(0, max - TRUNCATION_MARK.length)}${TRUNCATION_MARK}`
        : value,
    );
}

/**
 * A validated judge answer. `brief` is the short text shown under the
 * headline and `details` the longer body beneath it. `scores` is present only
 * when the judge declares any. Without scores or a boolean verdict the
 * judge returns `level` directly. An incremental re-check adds the `checks` it
 * ran and, after a decline, `resolvedConcerns`: for a served concern id, the
 * code at this head that resolves it. Factory decides from both. `verdict`
 * is absent only for a judge served with `verdictField: "omitted"`.
 */
export type AutoapproveVerdict = {
  verdict?: boolean;
  level?: z.infer<typeof AutoapproveRiskLevelSchema>;
  brief: string;
  details: string;
  scores?: Record<string, number>;
  resolvedConcerns?: { concern: string; evidence: string }[];
  checks?: { command: string; exitCode: number; covers: string[] }[];
};

function expectsDirectLevel(
  verdictField: AutoapproveVerdictField,
  scoreCount: number,
): boolean {
  return verdictField === "omitted" && scoreCount === 0;
}

const RECHECK_KEYS = {
  resolvedConcerns: z
    .array(
      z.object({
        concern: z.string().regex(/^c[1-9][0-9]?$/u),
        evidence: truncatedMarkdown(EVIDENCE_MAX_CHARS),
      }),
    )
    .max(MAX_LISTED)
    .optional(),
  checks: z
    .array(
      z.object({
        command: z.string().min(1).max(COMMAND_MAX_CHARS),
        exitCode: z.number().int(),
        covers: z.array(z.string().min(1)).max(MAX_COVERS),
      }),
    )
    .max(MAX_CITED_CHECKS)
    .optional(),
};

/**
 * The JSON contract a judge must answer: `brief`, `details`, the configured
 * verdict or risk level, every declared score, and, for an incremental re-check
 * only, optionally `resolvedConcerns` and `checks`; nothing else. Strict so
 * a drifting answer is a retry, never a silently narrowed verdict; only the
 * length of prose is forgiven, by truncation, and an extra key inside one
 * listed concern or check, which is dropped. A full judgment keeps the
 * narrower contract because a Factory that serves no re-check rejects a
 * verdict with either key. For a judge that omits the verdict, one the
 * model gives anyway, of any value, is accepted and dropped, as Factory
 * drops it.
 */
export function compileAutoapproveVerdictSchema(
  scores: RiskScoreRanges,
  {
    incremental = false,
    verdictField = "required",
  }: { incremental?: boolean; verdictField?: AutoapproveVerdictField } = {},
): z.ZodType<AutoapproveVerdict, z.ZodTypeDef, unknown> {
  const entries = Object.entries(scores);
  const base = z.object({
    verdict:
      verdictField === "omitted"
        ? z.unknown().transform(() => undefined)
        : z.boolean(),
    brief: truncatedMarkdown(BRIEF_MAX_CHARS),
    details: truncatedMarkdown(DETAILS_MAX_CHARS),
  });
  const full = expectsDirectLevel(verdictField, entries.length)
    ? base.extend({ level: AutoapproveRiskLevelSchema })
    : base;
  const core = incremental ? full.extend(RECHECK_KEYS) : full;
  const answer =
    entries.length === 0
      ? core.strict()
      : core
          .extend({
            scores: z
              .object(
                Object.fromEntries(
                  entries.map(([name, [min, max]]) => [
                    name,
                    z.number().int().min(min).max(max),
                  ]),
                ),
              )
              .strict(),
          })
          .strict();
  if (verdictField !== "omitted") return answer;
  return answer.transform(({ verdict: _dropped, ...rest }) => rest);
}

/** The exact keys a retry must return, stated from the compiled contract. */
export function describeAutoapproveContract(
  scores: RiskScoreRanges,
  {
    incremental = false,
    verdictField = "required",
  }: { incremental?: boolean; verdictField?: AutoapproveVerdictField } = {},
): string {
  const names = Object.entries(scores);
  return [
    ...(verdictField === "omitted" ? [] : ["verdict (boolean)"]),
    ...(expectsDirectLevel(verdictField, names.length)
      ? [
          `level (string; one of ${AutoapproveRiskLevelSchema.options.join(", ")})`,
        ]
      : []),
    `brief (string; one to three Markdown bullets shown under the headline, cut at ${BRIEF_MAX_CHARS} characters)`,
    `details (string; the Markdown body of the "Why this decision" drawer, cut at ${DETAILS_MAX_CHARS} characters)`,
    ...(names.length > 0
      ? [
          `scores (object with exactly these integer keys: ${names
            .map(([name, [min, max]]) => `${name} ${min}-${max}`)
            .join(", ")})`,
        ]
      : []),
    ...(incremental
      ? [
          `resolvedConcerns (optional; at most ${MAX_LISTED} objects with exactly concern, a served concern id such as "c1", and evidence, a string)`,
          `checks (optional; at most ${MAX_CITED_CHECKS} objects with exactly command (string of at most ${COMMAND_MAX_CHARS} characters), exitCode (integer) and covers (array of changed paths))`,
        ]
      : []),
  ]
    .map((line) => `- ${line}`)
    .join("\n");
}

/**
 * Scan whole containers, including arrays, so an example inside an invalid
 * answer is never a separate candidate. Only JSON.parse validates the syntax.
 */
function balancedContainerAt(text: string, openIndex: number): string | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = openIndex; index < text.length; index++) {
    const char = text[index];
    if (escaped) {
      escaped = false;
    } else if (inString) {
      if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
    } else if (char === "{" || char === "[") {
      depth++;
    } else if (char === "}" || char === "]") {
      depth--;
      if (depth === 0) {
        return text.slice(openIndex, index + 1);
      }
    }
  }
  return null;
}

/** Prefer the last requested JSON fence over stray objects in surrounding prose. */
export function extractJsonAnswer(output: string): string | undefined {
  const opener = /(```json[ \t]*\r?\n[ \t\r\n]*)?[[{]/g;
  let fenced: string | undefined;
  let last: string | undefined;
  let match;
  while ((match = opener.exec(output))) {
    const start = opener.lastIndex - 1;
    const container = balancedContainerAt(output, start);
    if (!container) return undefined;
    opener.lastIndex = start + container.length;
    if (match[1]) fenced = container;
    last = container;
  }
  return fenced ?? last;
}
