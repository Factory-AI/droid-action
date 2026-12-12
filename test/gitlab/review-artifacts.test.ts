import { describe, it, expect, beforeEach, afterEach, mock } from "bun:test";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import {
  buildDescriptionContent,
  buildDiffContent,
  computeReviewArtifacts,
} from "../../src/gitlab/data/review-artifacts";
import { GitlabApiError, type GitlabClient } from "../../src/gitlab/api/client";
import { GitlabNoteTrust } from "../../src/gitlab/data/note-trust";
import type { GitlabMember, GitlabNote } from "../../src/gitlab/types";

function fakeClient(opts: {
  mr?: object;
  changes?: object;
  notes?: object;
  getCurrentUser?: GitlabClient["getCurrentUser"];
  getMember?: GitlabClient["getMember"];
}): GitlabClient {
  return {
    getMr: async () => opts.mr ?? {},
    getMrChanges: async () => opts.changes ?? { changes: [] },
    listNotes: async () => opts.notes ?? [],
    getCurrentUser:
      opts.getCurrentUser ?? (async () => ({ id: 1, username: "droid" })),
    getMember: opts.getMember,
  } as unknown as GitlabClient;
}

function note(
  id: number,
  authorId: number,
  fields?: Partial<GitlabNote>,
): GitlabNote {
  return {
    id,
    type: null,
    body: `note ${id}`,
    author: { id: authorId, username: `user-${authorId}` },
    created_at: "",
    updated_at: "",
    system: false,
    noteable_id: 70,
    noteable_iid: 7,
    noteable_type: "MergeRequest",
    resolvable: false,
    ...fields,
  };
}

describe("buildDiffContent", () => {
  it("returns empty string when there are no changes", () => {
    expect(buildDiffContent({ changes: [] } as never)).toBe("");
  });

  it("emits a `diff --git` header per file using old/new paths", () => {
    const out = buildDiffContent({
      changes: [
        {
          old_path: "a/foo.ts",
          new_path: "a/foo.ts",
          diff: "@@ -1 +1 @@\n-old\n+new\n",
          a_mode: "",
          b_mode: "",
          new_file: false,
          renamed_file: false,
          deleted_file: false,
        },
        {
          old_path: "b/old.ts",
          new_path: "b/renamed.ts",
          diff: "@@ -1 +1 @@\n line\n",
          a_mode: "",
          b_mode: "",
          new_file: false,
          renamed_file: true,
          deleted_file: false,
        },
      ],
    } as never);
    expect(out).toContain("diff --git a/a/foo.ts b/a/foo.ts");
    expect(out).toContain("diff --git a/b/old.ts b/b/renamed.ts");
    expect(out).toContain("-old");
    expect(out).toContain("+new");
  });

  it("falls back to new_path when old_path is missing (new file)", () => {
    const out = buildDiffContent({
      changes: [
        {
          old_path: "",
          new_path: "src/new.ts",
          diff: "+content\n",
          a_mode: "",
          b_mode: "",
          new_file: true,
          renamed_file: false,
          deleted_file: false,
        },
      ],
    } as never);
    expect(out).toContain("diff --git a/src/new.ts b/src/new.ts");
  });
});

describe("buildDescriptionContent", () => {
  it("includes the title and description", () => {
    const out = buildDescriptionContent({
      title: "Add feature X",
      description: "Closes #1.",
    } as never);
    expect(out).toContain("Title: Add feature X");
    expect(out).toContain("Closes #1.");
  });

  it("tolerates a null description", () => {
    const out = buildDescriptionContent({
      title: "T",
      description: null,
    } as never);
    expect(out).toContain("Title: T");
  });
});

describe("computeReviewArtifacts", () => {
  let tmp: string;
  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "droid-artifacts-"));
  });
  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it("writes mr.diff, existing_comments.json, mr_description.txt", async () => {
    const client = fakeClient({
      mr: {
        title: "Hello",
        description: "world",
        diff_refs: { base_sha: "b", head_sha: "h", start_sha: "s" },
      },
      changes: {
        changes: [
          {
            old_path: "x.ts",
            new_path: "x.ts",
            diff: "@@ -1 +1 @@\n+x\n",
            a_mode: "",
            b_mode: "",
            new_file: false,
            renamed_file: false,
            deleted_file: false,
          },
        ],
      },
      notes: [note(1, 1, { body: "hi" })],
    });

    const result = await computeReviewArtifacts({
      client,
      projectId: "42",
      mrIid: 7,
      outDir: tmp,
    });

    expect(result.diffPath).toBe(path.join(tmp, "mr.diff"));
    expect(result.commentsPath).toBe(path.join(tmp, "existing_comments.json"));
    expect(result.descriptionPath).toBe(path.join(tmp, "mr_description.txt"));

    const diff = await fs.readFile(result.diffPath, "utf8");
    expect(diff).toContain("diff --git a/x.ts b/x.ts");

    const comments = JSON.parse(await fs.readFile(result.commentsPath, "utf8"));
    expect(comments).toHaveLength(1);
    expect(comments[0].body).toBe("hi");

    const desc = await fs.readFile(result.descriptionPath, "utf8");
    expect(desc).toContain("Title: Hello");
    expect(desc).toContain("world");
  });

  it("writes only trusted notes in input order, including inline and system notes", async () => {
    const forgedBot = { id: 11, username: "droid", name: "Droid", bot: true };
    const active = (access_level: number): GitlabMember => ({
      access_level,
      state: "active",
    });
    const members = new Map<number, GitlabMember>([
      [2, active(30)],
      [3, active(40)],
      [4, active(50)],
      [5, active(20)],
      [6, { ...active(30), state: "blocked" }],
      [7, { ...active(30), state: "deactivated" }],
      [8, { ...active(30), membership_state: "awaiting" }],
      [12, { access_level: 40 }],
      // The selected direct row can be expired while the inherited role still grants access.
      [13, { ...active(30), expires_at: "2000-01-01" }],
      [14, { ...active(20), expires_at: null }],
      [15, { ...active(30), id: 999 }],
    ]);
    const getMember = mock<GitlabClient["getMember"]>(async (_, id) => {
      if (id === 9) throw new GitlabApiError(403, "Forbidden", null);
      if (id === 10) throw new Error("transport failure");
      const member = members.get(id);
      if (!member) throw new GitlabApiError(404, "Not found", null);
      return { id, ...member };
    });
    const resolver = {
      resolved_by: { id: 5, name: "Reporter resolver metadata" },
    };
    const notes = [
      note(1, 5, { system: true }),
      note(2, 2, { system: true }),
      note(3, 9),
      { ...note(4, 1, { type: "DiffNote" }), ...resolver },
      note(5, 11, { author: forgedBot }),
      note(6, 6),
      note(7, 7),
      note(8, 8),
      note(9, 3, { type: "DiffNote" }),
      note(10, 10),
      note(11, 10, { system: true }),
      note(12, 4),
      note(13, 2),
      note(14, 12),
      note(15, 13),
      note(16, 0),
      note(17, 14),
      note(18, 15),
    ];
    const client = fakeClient({ notes, getMember });
    const result = await computeReviewArtifacts({
      client,
      projectId: "42",
      mrIid: 7,
      outDir: tmp,
    });

    const comments = await fs.readFile(result.commentsPath, "utf8");
    expect(JSON.parse(comments).map(({ id }: GitlabNote) => id)).toEqual([
      2, 4, 9, 12, 13, 15,
    ]);
    expect(comments).not.toContain("Reporter resolver metadata");
    expect(comments).not.toContain("username");
    const expected = notes.filter(({ id }) =>
      [2, 4, 9, 12, 13, 15].includes(id),
    );
    expect(result.notes).toEqual(expected);
    expect(getMember.mock.calls.map(([project, id]) => [project, id])).toEqual(
      [5, 2, 9, 11, 6, 7, 8, 3, 10, 4, 12, 13, 14, 15].map((id) => ["42", id]),
    );
  });

  it("shares pending and failed lookups across overlapping contexts, not across runs", async () => {
    const getCurrentUser = mock(async () => ({ id: 1, username: "droid" }));
    let release!: () => void;
    let started!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const bothAuthorsStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const getMember = mock<GitlabClient["getMember"]>(async (_, id) => {
      if (id === 3) started();
      await pending;
      if (id === 3) throw new Error("transport failure");
      return { id, state: "active", access_level: 30 };
    });
    const client = fakeClient({ getCurrentUser, getMember });
    const trust = new GitlabNoteTrust(client, "42");
    const a = note(1, 2);
    const b = note(2, 3);
    const c = note(3, 2);
    const artifact = computeReviewArtifacts({
      client,
      projectId: "42",
      mrIid: 7,
      outDir: tmp,
      notes: [a, b],
      noteTrust: trust,
    });
    const thread = trust.filter([b, c]);
    await bothAuthorsStarted;
    release();
    expect((await artifact).notes).toEqual([a]);
    expect(await thread).toEqual([c]);
    expect(await trust.filter([b])).toEqual([]);
    expect(getCurrentUser).toHaveBeenCalledTimes(1);
    expect(getMember.mock.calls.map(([, id]) => id).sort()).toEqual([2, 3]);

    expect(await new GitlabNoteTrust(client, "42").filter([a, b])).toEqual([a]);
    expect(getMember.mock.calls.map(([, id]) => id).sort()).toEqual([
      2, 2, 3, 3,
    ]);
  });
});
