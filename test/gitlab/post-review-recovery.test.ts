import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resolveReviewUxConfig } from "../../src/core/review/config";
import {
  encodeFindingMarker,
  encodeReviewState,
  SUMMARY_MARKER,
  type ReviewStateFinding,
} from "../../src/core/review/markers";
import { normalizeFinding } from "../../src/core/review/validated/finding";
import { run as postRun } from "../../src/entrypoints/gitlab-post-review";
import type { GitlabNote } from "../../src/gitlab/types";
import {
  json,
  notFound,
  startFakeServer,
  type FakeServer,
} from "../bitbucket/fake-server";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const DROID = 1;
const HUMAN = 5;
const WEB = "https://gitlab.com/group/repo/-/merge_requests/7";
const finding = normalizeFinding({
  id: "f-retry",
  title: "Requests stop retrying",
  severity: "P1",
  path: "src/x.ts",
  line: 10,
  body: "A dropped connection remains unusable.",
});
const note = (
  id: number,
  body: string,
  author: number,
  extra: Partial<GitlabNote> = {},
): GitlabNote => ({
  id,
  body,
  type: "DiffNote",
  author: { id: author, username: author === DROID ? "droid" : "author" },
  created_at: "2026-10-28T00:00:00Z",
  updated_at: "2026-10-28T00:00:00Z",
  system: false,
  noteable_id: 70,
  noteable_iid: 7,
  noteable_type: "MergeRequest",
  resolvable: true,
  ...extra,
});

let server: FakeServer | undefined;
afterEach(() => server?.stop());

/** A GitLab MR whose saved state lost the record of one owned discussion. */
function setup(
  replies: GitlabNote[],
  resolved = true,
  saved: ReviewStateFinding[] = [],
) {
  const discussion = {
    id: "discussion-1",
    individual_note: false,
    notes: [
      note(
        10,
        `**${finding.title}**\n\n${encodeFindingMarker({ id: finding.id, sev: "P1", head: BASE })}`,
        DROID,
        {
          resolved,
          position: {
            new_path: "src/x.ts",
            old_path: "src/x.ts",
            new_line: 10,
          },
        },
      ),
      ...replies,
    ],
  };
  const notes = [
    note(
      1,
      `${SUMMARY_MARKER}\n${encodeReviewState({ head: saved.length ? BASE : "", findings: saved })}`,
      DROID,
      { type: null, resolvable: false },
    ),
  ];
  server = startFakeServer((req, url) => {
    if (url.pathname === "/api/v4/user")
      return json({ id: DROID, username: "droid" });
    if (url.pathname.endsWith("/merge_requests/7") && req.method === "GET")
      return json({
        id: 70,
        iid: 7,
        project_id: 42,
        title: "Restore connection retries",
        description: "Restore retries.",
        state: "opened",
        author: { id: HUMAN, username: "author" },
        source_branch: "feat/retry",
        target_branch: "main",
        source_project_id: 42,
        target_project_id: 42,
        draft: false,
        work_in_progress: false,
        diff_refs: { head_sha: HEAD, base_sha: BASE, start_sha: BASE },
        web_url: WEB,
      });
    if (url.pathname.endsWith("/merge_requests/7") && req.method === "PUT")
      return json({ id: 70, iid: 7, description: req.body.description });
    if (url.pathname.endsWith("/notes") && req.method === "GET")
      return json(notes);
    if (/\/notes\/\d+$/.test(url.pathname) && req.method === "PUT") {
      notes[0]!.body = req.body.body;
      return json(notes[0]);
    }
    if (url.pathname.endsWith("/notes") && req.method === "POST")
      return json(note(99, req.body.body, DROID));
    if (url.pathname.endsWith("/discussions") && req.method === "GET")
      return json([discussion]);
    if (url.pathname.endsWith("/discussions") && req.method === "POST")
      return json({
        id: "posted",
        individual_note: false,
        notes: [note(100, "posted", DROID)],
      });
    if (url.pathname.endsWith("/changes"))
      return json({
        changes: [
          {
            old_path: "src/x.ts",
            new_path: "src/x.ts",
            diff: "@@ -10 +10 @@\n-old code\n+new code\n",
          },
        ],
        diff_refs: { head_sha: HEAD, base_sha: BASE, start_sha: BASE },
      });
    if (/\/projects\/42$/.test(url.pathname))
      return json({
        id: 42,
        default_branch: "main",
        web_url: "https://gitlab.com/group/repo",
      });
    if (url.pathname.endsWith("/repository/branches/main"))
      return json({ name: "main", protected: false, commit: { id: BASE } });
    if (url.pathname.endsWith("/repository/tree")) return json([]);
    if (url.pathname.includes("/statuses/")) return json({ id: 4 });
    if (url.pathname.endsWith("/award_emoji") && req.method === "POST")
      return json({ id: 3 });
    return notFound();
  });
  return { requests: server.requests };
}

async function post(results: unknown[]) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "droid-gl-rec-"));
  const keys = [
    "CI_PROJECT_ID",
    "CI_MERGE_REQUEST_IID",
    "CI_API_V4_URL",
    "GITLAB_TOKEN",
    "OVERRIDE_GITLAB_TOKEN",
    "DROID_STATE_FILE",
    "REVIEW_POST_RESULTS_PATH",
    "REVIEW_VALIDATED_PATH",
    "DROID_REVIEW_HEAD_SHA",
  ];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  Object.assign(process.env, {
    CI_PROJECT_ID: "42",
    CI_MERGE_REQUEST_IID: "7",
    CI_API_V4_URL: `${server!.url}/api/v4`,
    GITLAB_TOKEN: "test-token",
    DROID_STATE_FILE: path.join(directory, "state.json"),
    REVIEW_POST_RESULTS_PATH: path.join(directory, "results.json"),
  });
  try {
    await fs.writeFile(
      path.join(directory, "state.json"),
      JSON.stringify({
        shouldRunReview: true,
        projectId: "42",
        mrIid: 7,
        reviewConfig: resolveReviewUxConfig(),
        validatedPath: path.join(directory, "validated.json"),
      }),
    );
    await fs.writeFile(
      path.join(directory, "validated.json"),
      JSON.stringify({ meta: { headSha: HEAD }, results }),
    );
    await postRun();
    const result = JSON.parse(
      await fs.readFile(path.join(directory, "results.json"), "utf8"),
    );
    return result.renderInput.reviewState.findings.find(
      (entry: { id: string }) => entry.id === finding.id,
    );
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    await fs.rm(directory, { recursive: true, force: true });
  }
}

describe("GitLab recovery of an owned discussion missing from state", () => {
  it("restores a Droid-fixed discussion as resolved, without fixedIn", async () => {
    const t = setup([note(11, "✅ Fixed in 1234567.", DROID)]);
    const recovered = await post([]);
    expect(recovered.state).toBe("resolved");
    expect(recovered.threadId).toBe("discussion-1");
    expect(recovered.finding.fixedIn).toBeUndefined();
    expect(
      t.requests.some(
        (r) => r.method === "POST" && r.path.endsWith("/discussions"),
      ),
    ).toBe(false);
  });

  it("keeps a restored finding resolved when the model raises it again", async () => {
    const t = setup([note(11, "✅ Fixed in 1234567.", DROID)]);
    const recovered = await post([{ status: "approved", comment: finding }]);
    expect(recovered.state).toBe("resolved");
    expect(
      t.requests.some(
        (r) => r.method === "POST" && r.path.endsWith("/discussions"),
      ),
    ).toBe(false);
  });

  it("keeps a dismissal when another user wrote the fixed note", async () => {
    setup([note(11, "✅ Fixed in 1234567.", HUMAN)]);
    expect((await post([])).state).toBe("dismissed");
  });

  it("keeps an unresolved discussion open even with a fixed note", async () => {
    setup([note(11, "✅ Fixed in 1234567.", DROID)], false);
    expect((await post([])).state).toBe("open");
  });
});

describe("GitLab matching of a recurring finding by title", () => {
  it("keeps a dismissed finding with a long multibyte title dismissed when its candidate ID changes", async () => {
    const title =
      "重试请求时会丢失原始请求体，导致服务端收到空请求并返回错误".repeat(2);
    const t = setup([], true, [
      {
        id: finding.id,
        sev: "P1",
        state: "dismissed",
        threadId: "discussion-1",
        thread: "discussion-1",
        finding: { ...finding, title, threadId: "discussion-1" },
      },
    ]);
    const kept = await post([
      { status: "approved", comment: { ...finding, id: "f-renamed", title } },
    ]);
    expect(kept.state).toBe("dismissed");
    expect(
      t.requests.some(
        (r) => r.method === "POST" && r.path.endsWith("/discussions"),
      ),
    ).toBe(false);
  });
});
