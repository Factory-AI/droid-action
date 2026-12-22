import * as fs from "fs/promises";

export class InvalidCandidateEnvelopeError extends Error {}

/** The `comments` array of the candidates file Pass 1 wrote. */
export async function readCandidateComments(file: string): Promise<unknown[]> {
  const parsed: unknown = JSON.parse(await fs.readFile(file, "utf8"));
  const comments =
    parsed && typeof parsed === "object" && "comments" in parsed
      ? parsed.comments
      : undefined;
  if (!Array.isArray(comments)) {
    throw new InvalidCandidateEnvelopeError(
      "Missing or invalid 'comments' array in candidates",
    );
  }
  return comments;
}
