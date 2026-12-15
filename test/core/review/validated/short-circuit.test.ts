import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { parseValidatedReview } from "../../../../src/core/review/validated/parse";
import {
  buildShortCircuitedValidatedReview,
  isShortCircuitedValidatedReview,
  writeShortCircuitedValidatedReview,
} from "../../../../src/core/review/validated/short-circuit";

const TRUSTED = "a".repeat(40);
const MODEL = "b".repeat(40);

describe("short-circuited validated review", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
  });

  it("parses as a clean review that keeps the Pass 1 summary", () => {
    const payload = buildShortCircuitedValidatedReview({
      candidates: {
        comments: [],
        reviewSummary: { body: "Nothing to flag.", whatChanged: "Docs" },
      },
      trustedHeadSha: TRUSTED,
      repo: "acme/web",
      prNumber: 7,
    });
    const parsed = parseValidatedReview(JSON.stringify(payload));
    expect(parsed.approved).toEqual([]);
    expect(parsed.findings).toEqual([]);
    expect(parsed.fixedFindings).toEqual([]);
    expect(parsed.approvedCount + parsed.rejectedCount).toBe(0);
    expect(parsed.summaryBody).toBe("Nothing to flag.");
    expect(parsed.summary.whatChanged).toBe("Docs");
    expect(parsed.commitId).toBe(TRUSTED);
    expect(isShortCircuitedValidatedReview(payload)).toBe(true);
  });

  it("prefers the trusted head over the model-written candidates head", () => {
    const candidates = { comments: [], meta: { headSha: MODEL } };
    const head = (trustedHeadSha?: string | null) =>
      parseValidatedReview(
        JSON.stringify(
          buildShortCircuitedValidatedReview({ candidates, trustedHeadSha }),
        ),
      ).commitId;
    expect(head(TRUSTED)).toBe(TRUSTED);
    expect(head(undefined)).toBe(MODEL);
    expect(head("not-a-sha")).toBe(MODEL);
    expect(
      parseValidatedReview(
        JSON.stringify(
          buildShortCircuitedValidatedReview({
            candidates: { comments: [], meta: { headSha: "HEAD" } },
          }),
        ),
      ).commitId,
    ).toBeNull();
  });

  it("does not mistake a Pass 2 review for a short circuit", () => {
    expect(
      isShortCircuitedValidatedReview({
        meta: { headSha: TRUSTED },
        results: [],
      }),
    ).toBe(false);
    expect(isShortCircuitedValidatedReview(null)).toBe(false);
  });

  it("writes the payload, creating missing directories", async () => {
    const dir = await mkdtemp(join(tmpdir(), "short-circuit-"));
    dirs.push(dir);
    const file = join(dir, "nested", "review_validated.json");
    await writeShortCircuitedValidatedReview(file, {
      candidates: { comments: [] },
      trustedHeadSha: TRUSTED,
    });
    const raw = await readFile(file, "utf8");
    expect(isShortCircuitedValidatedReview(JSON.parse(raw))).toBe(true);
    expect(parseValidatedReview(raw).commitId).toBe(TRUSTED);
  });
});
