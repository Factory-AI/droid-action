import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import {
  writeState,
  type BitbucketPrepareState,
} from "../../src/bitbucket/state";

let dir: string | undefined;
afterEach(async () => {
  delete process.env.DROID_STATE_FILE;
  if (dir) await fs.rm(dir, { recursive: true, force: true });
});

describe("writeState", () => {
  it("replaces the state file rather than rewriting it in place", async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "bb-state-"));
    const file = path.join(dir, "prepare-state.json");
    process.env.DROID_STATE_FILE = file;
    const first = { shouldRunReview: false, trackingCommentId: 99 };
    await writeState(first as BitbucketPrepareState);
    // A link to the first file shows whether the second write reused it,
    // which a step stopped mid-write would leave truncated.
    const earlier = path.join(dir, "earlier.json");
    await fs.link(file, earlier);
    await writeState({
      ...first,
      shouldRunReview: true,
    } as BitbucketPrepareState);
    expect(JSON.parse(await fs.readFile(earlier, "utf8"))).toEqual(first);
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toMatchObject({
      shouldRunReview: true,
    });
    expect((await fs.readdir(dir)).sort()).toEqual([
      "earlier.json",
      "prepare-state.json",
    ]);
  });
});
