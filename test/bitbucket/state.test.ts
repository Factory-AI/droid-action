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
  delete process.env.BITBUCKET_HOSTED;
  if (dir) await fs.rm(dir, { recursive: true, force: true });
});

describe("writeState", () => {
  it("writes through a symlinked state file outside a hosted run, so the stages sharing its target see the update", async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "bb-state-"));
    const shared = path.join(dir, "shared-state.json");
    const link = path.join(dir, "prepare-state.json");
    await fs.writeFile(shared, "{}");
    await fs.symlink(shared, link);
    process.env.DROID_STATE_FILE = link;
    await writeState({
      shouldRunReview: false,
      trackingCommentId: 99,
    } as BitbucketPrepareState);
    expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
    expect(JSON.parse(await fs.readFile(shared, "utf8"))).toMatchObject({
      trackingCommentId: 99,
    });
  });

  it("replaces the state file in a hosted run rather than rewriting it in place", async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "bb-state-"));
    const file = path.join(dir, "prepare-state.json");
    process.env.DROID_STATE_FILE = file;
    process.env.BITBUCKET_HOSTED = "true";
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
