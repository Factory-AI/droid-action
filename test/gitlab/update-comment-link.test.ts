import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from "bun:test";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { run } from "../../src/entrypoints/gitlab-update-comment-link";
import { DROID_TRACKING_MARKER } from "../../src/gitlab/operations/tracking-note";
import * as render from "../../src/core/review/render";
import { ReviewOutputBudgetError } from "../../src/core/review/render/budget";
import {
  json,
  notFound,
  startFakeServer,
  type FakeServer,
} from "../bitbucket/fake-server";

const ENV_KEYS = [
  "DROID_STATE_FILE",
  "DROID_PROMPT_FILE",
  "REVIEW_POST_RESULTS_PATH",
  "DROID_PASS1_LOG",
  "DROID_PASS2_LOG",
  "DROID_SUCCESS",
  "DROID_ERROR_DETAILS",
  "GITLAB_TOKEN",
  "OVERRIDE_GITLAB_TOKEN",
  "CI_API_V4_URL",
  "GITLAB_API_URL",
  "CI_PROJECT_ID",
  "CI_MERGE_REQUEST_IID",
  "DROID_ERROR_FILE",
  "REVIEW_UX_V2",
  "DROID_REVIEW_HEAD_SHA",
  "REVIEW_SUMMARY",
] as const;

let tmp: string;
let server: FakeServer;
let saved: Record<string, string | undefined>;

beforeEach(async () => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "droid-gl-ucl-"));
  server = startFakeServer((req, url) => {
    if (req.method === "PUT") return json({ id: 99 });
    if (url.pathname === "/api/v4/user")
      return json({ id: 1, username: "droid" });
    if (url.pathname.endsWith("/notes/99"))
      return json({ id: 99, body: DROID_TRACKING_MARKER, author: { id: 1 } });
    return notFound();
  });
  process.env.DROID_STATE_FILE = path.join(tmp, ".droid-state.json");
  process.env.DROID_PROMPT_FILE = path.join(tmp, "droid-prompt.txt");
  process.env.DROID_PASS1_LOG = path.join(tmp, "pass1.jsonl");
  process.env.DROID_PASS2_LOG = path.join(tmp, "pass2.jsonl");
  process.env.GITLAB_TOKEN = "gl-test";
  process.env.CI_API_V4_URL = `${server.url}/api/v4`;
  process.env.CI_PROJECT_ID = "4242";
  process.env.CI_MERGE_REQUEST_IID = "7";
});

afterEach(async () => {
  mock.restore();
  server.stop();
  await fs.rm(tmp, { recursive: true, force: true });
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

async function runWithState(extra: Record<string, unknown> = {}) {
  await fs.writeFile(
    process.env.DROID_STATE_FILE!,
    JSON.stringify({
      shouldRunReview: true,
      projectId: "4242",
      mrIid: 7,
      trackingNoteId: 99,
      ...extra,
    }),
  );
  await run();
  const puts = server.requests.filter((r) => r.method === "PUT");
  expect(puts).toHaveLength(1);
  expect(puts[0]!.path).toBe("/api/v4/projects/4242/merge_requests/7/notes/99");
  return puts[0]!.body.body as string;
}

describe("gitlab-update-comment-link", () => {
  it("reports success when the review ran through", async () => {
    const body = await runWithState();
    expect(body).not.toContain("Droid encountered an error");
  });

  it("reports a failure when Pass 1 left no usable candidates", async () => {
    const body = await runWithState({
      validatorSkippedReason: "review_candidates.json is not valid JSON",
    });
    expect(body).toContain("Droid encountered an error");
    expect(body).toContain(
      "Pass 1 did not produce valid review candidates (review_candidates.json is not valid JSON)",
    );
  });
  for (const mode of ["comment", "description"] as const)
    it(
      mode === "comment"
        ? "still sets the commit status and reaction when no summary fits"
        : "still sets the commit status and reaction when the state note cannot render in description mode",
      async () => {
        const head = "a".repeat(40);
        process.env.REVIEW_SUMMARY = mode;
        server.stop();
        server = startFakeServer((req, url) => {
          const p = url.pathname;
          if (p === "/api/v4/user") return json({ id: 1, username: "droid" });
          if (p === "/api/v4/projects/4242/merge_requests/7")
            return json({
              id: 700,
              iid: 7,
              project_id: 4242,
              description: "",
              target_branch: "main",
              web_url: "https://gitlab.example/g/p/-/merge_requests/7",
              diff_refs: {
                head_sha: head,
                base_sha: "b".repeat(40),
                start_sha: "b".repeat(40),
              },
            });
          if (p === "/api/v4/projects/4242/repository/branches/main")
            return json({ commit: { id: "e".repeat(40) } });
          if (p.endsWith("/notes/99") && req.method === "GET")
            return json({
              id: 99,
              body: DROID_TRACKING_MARKER,
              author: { id: 1 },
            });
          if (req.method === "POST" && p.includes("/statuses/"))
            return json({});
          if (req.method === "POST" && p.endsWith("/award_emoji"))
            return json({ id: 5 });
          if (req.method === "PUT") return json({ id: 99 });
          return notFound();
        });
        process.env.CI_API_V4_URL = `${server.url}/api/v4`;
        process.env.REVIEW_UX_V2 = "true";
        process.env.DROID_REVIEW_HEAD_SHA = head;
        process.env.REVIEW_POST_RESULTS_PATH = path.join(tmp, "results.json");
        await fs.writeFile(
          process.env.REVIEW_POST_RESULTS_PATH,
          JSON.stringify({
            posted: 0,
            fallbackPosted: 0,
            approved: 0,
            rejected: 0,
            failed: 0,
            skipped: 0,
            summaryBody: null,
            failures: [],
            renderInput: {
              state: "clean",
              head,
              findings: [],
              reviewState: { head, findings: [] },
            },
          }),
        );
        await fs.writeFile(
          process.env.DROID_STATE_FILE!,
          JSON.stringify({
            shouldRunReview: true,
            projectId: "4242",
            mrIid: 7,
            trackingNoteId: 99,
          }),
        );
        const warn = spyOn(console, "warn").mockImplementation(() => {});
        spyOn(render, "renderReviewSummary").mockImplementation(() => {
          throw new ReviewOutputBudgetError();
        });
        if (mode === "description")
          spyOn(render, "renderReviewStateNote").mockImplementation(() => {
            throw new ReviewOutputBudgetError();
          });
        await run();
        const sent = server.requests.filter((r) => r.method !== "GET");
        expect(sent.map((r) => `${r.method} ${r.path}`)).toEqual([
          `POST /api/v4/projects/4242/statuses/${head}`,
          "POST /api/v4/projects/4242/merge_requests/7/award_emoji",
        ]);
        expect(
          warn.mock.calls.some((call) =>
            String(call[0]).includes("could not render"),
          ),
        ).toBe(true);
      },
    );
});
