import { describe, expect, it } from "bun:test";
import {
  fixedInFromReply,
  fixedReplyBody,
  lastFixedIn,
} from "../../../src/core/review/state-retention";
import { recoveredDiscussionState } from "../../../src/gitlab/operations/review-ux";
import type { GitlabDiscussion, GitlabNote } from "../../../src/gitlab/types";

describe("fixed reply", () => {
  it("round-trips the short fix commit", () => {
    expect(fixedReplyBody("abc1234def5678")).toBe("✅ Fixed in abc1234.");
    expect(fixedInFromReply(fixedReplyBody("abc1234def5678"))).toBe("abc1234");
  });

  it("matches only the exact reply Droid writes", () => {
    for (const body of [
      "✅ Fixed in abc1234. Also renamed the helper.",
      "Fixed in abc1234.",
      "✅ Fixed in abc1234",
      "✅ Fixed in ABC1234.",
      "✅ Fixed in abc12345.",
      "> ✅ Fixed in abc1234.",
    ])
      expect(fixedInFromReply(body)).toBeUndefined();
  });

  it("takes the last fixed reply written by Droid", () => {
    expect(
      lastFixedIn([
        { body: "✅ Fixed in 1111111.", byDroid: true },
        { body: "✅ Fixed in 2222222.", byDroid: true },
        { body: "✅ Fixed in 3333333.", byDroid: false },
        { body: "Thanks", byDroid: true },
      ]),
    ).toBe("2222222");
    expect(
      lastFixedIn([{ body: "✅ Fixed in 3333333.", byDroid: false }]),
    ).toBeUndefined();
    expect(lastFixedIn([])).toBeUndefined();
  });
});

describe("recoveredDiscussionState", () => {
  const note = (author: number, body: string, resolved = true) =>
    ({
      id: 1,
      body,
      author: { id: author, username: "x" },
      resolved,
    }) as GitlabNote;
  const discussion = (...notes: GitlabNote[]): GitlabDiscussion => ({
    id: "d",
    individual_note: false,
    notes,
  });

  it("restores resolved only for a resolved discussion with Droid's fixed note", () => {
    const root = note(1, "finding");
    expect(
      recoveredDiscussionState(
        discussion(root, note(1, "✅ Fixed in abc1234.")),
        root,
        1,
      ),
    ).toBe("resolved");
    expect(
      recoveredDiscussionState(
        discussion(root, note(2, "✅ Fixed in abc1234.")),
        root,
        1,
      ),
    ).toBe("dismissed");
    expect(recoveredDiscussionState(discussion(root), root, 1)).toBe(
      "dismissed",
    );
    const open = note(1, "finding", false);
    expect(
      recoveredDiscussionState(
        discussion(open, note(1, "✅ Fixed in abc1234.")),
        open,
        1,
      ),
    ).toBe("open");
  });
});
