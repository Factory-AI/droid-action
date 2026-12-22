import {
  InvalidValidatedReviewError,
  parseValidatedReview,
} from "../../src/core/review/validated/parse";
import {
  LEGACY_INLINE_BODY,
  LEGACY_FALLBACK_BODY,
  legacyCandidatesFromPrompt,
  legacyValidatedFromPrompt,
} from "../helpers/legacy-review-contract";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "fs/promises";
import { chmodSync, existsSync, readFileSync } from "fs";
import * as os from "os";
import * as path from "path";
import {
  run as prepare,
  writePrepareError,
} from "../../src/entrypoints/bitbucket-prepare";
import { run as prepareValidator } from "../../src/entrypoints/bitbucket-prepare-validator";
import { run as postReview } from "../../src/entrypoints/bitbucket-post-review";
import { run as updateComment } from "../../src/entrypoints/bitbucket-update-comment-link";
import {
  BITBUCKET_TRACKING_MARKER,
  TRUNCATED_DIFF_NOTICE,
} from "../../src/bitbucket/operations/tracking-comment";
import { TRUNCATED_DIFF_NOTE } from "../../src/bitbucket/prompts";
import { stateFilePath } from "../../src/bitbucket/state";
import {
  REVIEW_CONFIG_KEYS,
  ReviewConfigError,
} from "../../src/core/review/config";
import {
  APP_TS_DC_DIFF,
  APP_TS_DIFF,
  json,
  notFound,
  startFakeServer,
  type FakeServer,
  type RecordedRequest,
} from "./fake-server";

/**
 * A minimal stateful Bitbucket (Cloud or Data Center) that keeps comments
 * in memory, so the steps see each other's writes like on a real server.
 */
type Fake = {
  server: FakeServer;
  /** `author` defaults to the job identity (BOT). */
  comments: Array<{
    id: number;
    body: string;
    parentId: number | null;
    author?: string;
  }>;
  draft: boolean;
  /** Cloud only: the fork the source branch lives in. */
  sourceRepo?: string;
  /** Make the "who am I" endpoint fail, like a Cloud access token. */
  identityUnknown?: boolean;
  /** Data Center only: mark the diff as truncated. */
  diffTruncated?: boolean;
  /** Contents of `.factory/skills/review-guidelines/SKILL.md` on `main`. */
  guidelines?: string;
  /** Return a Response to override the default for a request. */
  override?: (req: RecordedRequest) => Response | undefined;
};

const CLOUD_REPO = "/2.0/repositories/acme/web-app";
const DC_REPO = "/bitbucket/rest/api/1.0/projects/PLAT/repos/billing";
const FULL_SHA = "abcdef123456" + "0".repeat(28);
const FULL_BASE_SHA = "0123456789ab" + "0".repeat(28);
const BOT = "droid-bot";

function startCloud(fake: Omit<Fake, "server">): Fake {
  const state = fake as Fake;
  let nextId = 1000;
  state.server = startFakeServer((req, url) => {
    const override = state.override?.(req);
    if (override) return override;
    const p = url.pathname;
    if (p === "/api/organization/managed-settings") return json({}, 404);
    if (p === "/2.0/user") {
      return state.identityUnknown
        ? json({ type: "error", error: { message: "Token is invalid" } }, 401)
        : json({ uuid: `{${BOT}}` });
    }
    if (p === `${CLOUD_REPO}/pullrequests/42`) {
      return json({
        id: 42,
        title: "Add c",
        description: "Adds const c",
        state: "OPEN",
        draft: state.draft,
        author: { nickname: "ada" },
        source: {
          branch: { name: "feature/c" },
          commit: { hash: "abcdef123456" },
          ...(state.sourceRepo
            ? { repository: { full_name: state.sourceRepo } }
            : {}),
        },
        destination: {
          branch: { name: "main" },
          commit: { hash: "0123456789ab" },
        },
        links: {
          html: { href: "https://bitbucket.org/acme/web-app/pull-requests/42" },
        },
      });
    }
    if (p === `${CLOUD_REPO}/pullrequests/42/diff`)
      return new Response(APP_TS_DIFF);
    if (p === `${CLOUD_REPO}/pullrequests/42/commits`)
      return json({ values: [{ hash: FULL_SHA }] });
    if (p === `${CLOUD_REPO}/commit/abcdef123456`)
      return json({ hash: FULL_SHA });
    if (p === `${CLOUD_REPO}/commit/0123456789ab`)
      return json({ hash: FULL_BASE_SHA });
    if (
      p === `${CLOUD_REPO}/pullrequests/42/comments` &&
      req.method === "GET"
    ) {
      return json({
        values: state.comments.map((c) => ({
          id: c.id,
          content: { raw: c.body },
          user: { uuid: `{${c.author ?? BOT}}` },
          ...(c.parentId ? { parent: { id: c.parentId } } : {}),
        })),
      });
    }
    if (
      p === `${CLOUD_REPO}/pullrequests/42/comments` &&
      req.method === "POST"
    ) {
      const c = { id: nextId++, body: req.body.content.raw, parentId: null };
      state.comments.push(c);
      return json(
        { id: c.id, content: { raw: c.body }, user: { uuid: `{${BOT}}` } },
        201,
      );
    }
    const edit = /\/pullrequests\/42\/comments\/(\d+)$/.exec(p);
    if (edit && req.method === "DELETE") {
      const i = state.comments.findIndex((x) => x.id === Number(edit[1]));
      if (i < 0) return notFound();
      state.comments.splice(i, 1);
      return new Response(null, { status: 204 });
    }
    if (edit && req.method === "PUT") {
      const c = state.comments.find((x) => x.id === Number(edit[1]));
      if (!c) return notFound();
      c.body = req.body.content.raw;
      return json({ id: c.id, content: { raw: c.body } });
    }
    if (/\/commit\/[^/]+\/statuses\/build$/.test(p)) return json(req.body, 201);
    if (
      p === `${CLOUD_REPO}/src/main/.factory/skills/review-guidelines/SKILL.md`
    ) {
      return state.guidelines === undefined
        ? notFound()
        : new Response(state.guidelines);
    }
    return notFound();
  });
  return state;
}

function startDataCenter(fake: Omit<Fake, "server">): Fake {
  const state = fake as Fake;
  let nextId = 500;
  const versions = new Map<number, number>();
  state.server = startFakeServer((req, url) => {
    const override = state.override?.(req);
    if (override) return override;
    const p = url.pathname;
    const pr = `${DC_REPO}/pull-requests/12`;
    if (p === "/api/organization/managed-settings") return json({}, 404);
    if (p === "/bitbucket/plugins/servlet/applinks/whoami") {
      return state.identityUnknown ? notFound() : new Response(BOT);
    }
    if (p === pr) {
      return json({
        id: 12,
        title: "Tax rules",
        description: "Adds VAT",
        state: "OPEN",
        draft: state.draft,
        fromRef: { displayId: "feature/tax", latestCommit: "c".repeat(40) },
        toRef: { displayId: "main", latestCommit: "d".repeat(40) },
        links: {
          self: [
            {
              href: `${state.server.url}/bitbucket/projects/PLAT/repos/billing/pull-requests/12`,
            },
          ],
        },
      });
    }
    if (p === `${pr}/diff`) {
      return json({
        diffs: [APP_TS_DC_DIFF],
        truncated: state.diffTruncated === true,
      });
    }
    if (p === `${pr}/activities`) {
      return json({
        isLastPage: true,
        start: 0,
        values: state.comments.map((c) => ({
          action: "COMMENTED",
          commentAction: "ADDED",
          comment: {
            id: c.id,
            version: versions.get(c.id) ?? 0,
            text: c.body,
            author: { name: c.author ?? BOT },
          },
        })),
      });
    }
    if (p === `${pr}/comments` && req.method === "POST") {
      const c = { id: nextId++, body: req.body.text, parentId: null };
      state.comments.push(c);
      versions.set(c.id, 0);
      return json(
        { id: c.id, version: 0, text: c.body, author: { name: BOT } },
        201,
      );
    }
    const one = new RegExp(`^${pr}/comments/(\\d+)$`).exec(p);
    if (one) {
      const c = state.comments.find((x) => x.id === Number(one[1]));
      if (!c) return notFound();
      const version = versions.get(c.id) ?? 0;
      if (req.method === "GET")
        return json({ id: c.id, version, text: c.body });
      if (req.method === "DELETE") {
        if (url.searchParams.get("version") !== String(version))
          return json({ errors: [{ message: "stale" }] }, 409);
        state.comments.splice(state.comments.indexOf(c), 1);
        return new Response(null, { status: 204 });
      }
      if (req.body.version !== version)
        return json({ errors: [{ message: "stale" }] }, 409);
      c.body = req.body.text;
      versions.set(c.id, version + 1);
      return json({ id: c.id, version: version + 1, text: c.body });
    }
    if (/\/commits\/[^/]+\/builds$/.test(p))
      return new Response(null, { status: 204 });
    if (
      p === `${DC_REPO}/raw/.factory/skills/review-guidelines/SKILL.md` &&
      url.searchParams.get("at") === "refs/heads/main"
    ) {
      return state.guidelines === undefined
        ? notFound()
        : new Response(state.guidelines);
    }
    return notFound();
  });
  return state;
}

// Every variable the steps read, so none leaks in from the runner. A name
// listed twice would save the already-cleared value, hence the Set.
const ENV_KEYS = new Set([
  "DROID_WORK_DIR",
  "BITBUCKET_WORKSPACE",
  "BITBUCKET_REPO_SLUG",
  "BITBUCKET_PR_ID",
  "BITBUCKET_COMMIT",
  "BITBUCKET_BUILD_NUMBER",
  "BITBUCKET_GIT_HTTP_ORIGIN",
  "BITBUCKET_STEP_UUID",
  "BITBUCKET_PIPELINE_UUID",
  "BITBUCKET_API_URL",
  "BITBUCKET_VARIANT",
  "BITBUCKET_SERVER_URL",
  "BITBUCKET_PROJECT_KEY",
  "DROID_PR_URL",
  "CHANGE_URL",
  "CHANGE_ID",
  "BUILD_URL",
  "BUILD_TAG",
  "GIT_COMMIT",
  "DROID_BUILD_URL",
  "DROID_RUN_ID",
  "bamboo_repository_pr_key",
  "bamboo_resultsUrl",
  "bamboo_buildResultKey",
  "bamboo_planRepository_revision",
  "DROID_BITBUCKET_TOKEN",
  "DROID_BITBUCKET_USERNAME",
  "DROID_BITBUCKET_API_TOKEN",
  "FACTORY_API_KEY",
  "FACTORY_API_BASE_URL",
  "AUTOMATIC_REVIEW",
  "AUTOMATIC_SECURITY_REVIEW",
  "REVIEW_DEPTH",
  "REVIEW_MODEL",
  "REASONING_EFFORT",
  "INCLUDE_SUGGESTIONS",
  "REVIEW_DRAFTS",
  "BUILD_STATUS",
  "DROID_SETTINGS",
  "DROID_PROMPT_FILE",
  "DROID_STATE_FILE",
  "REVIEW_CANDIDATES_PATH",
  "REVIEW_VALIDATED_PATH",
  "REVIEW_POST_RESULTS_PATH",
  "DROID_RESOLVED_ENV_FILE",
  "DROID_SUCCESS",
  "DROID_ERROR_FILE",
  "DROID_ERROR_CODE",
  "DROID_PASS1_LOG",
  "DROID_PASS2_LOG",
  "BITBUCKET_HOSTED",
  "BITBUCKET_RUN_ID",
  "REVIEW_STATUS_KEY",
  "REVIEW_STATUS_NAME",
  "REVIEW_JOB_URL",
  "DROID_BOT_LOGIN",
  "DROID_TRIGGER_COMMENT_ID",
  "FACTORY_SKIP_FORK_STATUS",
  "REVIEW_DIFF_PATH",
  "REVIEW_CONFIG_JSON",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_KEY_0",
  "GIT_CONFIG_VALUE_0",
  "DROID_PREPARE_ERROR_FILE",
  // Hosted runs read every review setting under its upper-case name.
  ...REVIEW_CONFIG_KEYS.map((key) => key.toUpperCase()),
]);

let tmp: string;
let saved: Record<string, string | undefined>;
let fake: Fake | undefined;

const deps = {
  setupSettings: async () => {},
  downgradeModel: (m: string | undefined) => m,
  retryDelayMs: 0,
};

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "droid-bb-"));
  saved = {};
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  process.env.DROID_PROMPT_FILE = path.join(tmp, "droid-prompt.txt");
  // Not a git checkout, so the base-ref helper never reaches a real remote.
  process.env.DROID_WORK_DIR = tmp;
  process.env.FACTORY_API_KEY = "fk-test";
  process.env.DROID_BITBUCKET_TOKEN = "bb-secret";
});

async function writeErrorFile(text: string) {
  const file = path.join(tmp, "droid-error.txt");
  await fs.writeFile(file, text);
  process.env.DROID_ERROR_FILE = file;
}

afterEach(async () => {
  fake?.server.stop();
  fake = undefined;
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  await fs.rm(tmp, { recursive: true, force: true });
});

function useCloud(opts: Partial<Fake> = {}) {
  fake = startCloud({ comments: [], draft: false, ...opts });
  Object.assign(process.env, {
    BITBUCKET_WORKSPACE: "acme",
    BITBUCKET_REPO_SLUG: "web-app",
    BITBUCKET_PR_ID: "42",
    BITBUCKET_COMMIT: FULL_SHA,
    BITBUCKET_BUILD_NUMBER: "9",
    BITBUCKET_GIT_HTTP_ORIGIN: "http://bitbucket.org/acme/web-app",
    BITBUCKET_PIPELINE_UUID: "{pipe}",
    BITBUCKET_API_URL: `${fake.server.url}/2.0`,
    FACTORY_API_BASE_URL: fake.server.url,
  });
  return fake;
}

function useDataCenter(opts: Partial<Fake> = {}) {
  fake = startDataCenter({ comments: [], draft: false, ...opts });
  Object.assign(process.env, {
    CHANGE_ID: "12",
    CHANGE_URL: `${fake.server.url}/bitbucket/projects/PLAT/repos/billing/pull-requests/12`,
    BUILD_URL: "https://jenkins.example.com/job/billing/PR-12/1/",
    FACTORY_API_BASE_URL: fake.server.url,
  });
  return fake;
}

const reqs = (f: Fake, method: string, pathPart: string) =>
  f.server.requests.filter(
    (r) => r.method === method && r.path.includes(pathPart),
  );

async function writeValidated(
  results: unknown[],
  summary = "Two real issues.",
) {
  if (process.env.BITBUCKET_HOSTED === "true") {
    await fs.writeFile(
      path.join(tmp, "review_candidates.json"),
      JSON.stringify({ comments: results.map(() => ({})) }),
    );
  }
  await fs.writeFile(
    path.join(tmp, "review_validated.json"),
    JSON.stringify({
      version: 1,
      results,
      reviewSummary: { status: "approved", body: summary },
    }),
  );
}

const VALIDATED = [
  {
    status: "approved",
    comment: {
      path: "src/app.ts",
      line: 3,
      side: "RIGHT",
      body: "[P1] c is unused",
    },
  },
  {
    status: "approved",
    comment: {
      path: "src/app.ts",
      line: null,
      old_line: 2,
      side: "LEFT",
      body: "[P2] b changed",
    },
  },
  {
    status: "approved",
    comment: {
      path: "src/app.ts",
      line: 40,
      side: "RIGHT",
      body: "[P2] far away",
    },
  },
  {
    status: "rejected",
    candidate: { path: "src/app.ts", line: 1, body: "nope" },
    reason: "false positive",
  },
];

describe("Bitbucket Cloud review steps", () => {
  it("anchors a CI run's comments from the state's diff, whatever REVIEW_DIFF_PATH names", async () => {
    const f = useCloud();
    await prepare(deps);
    const other = path.join(tmp, "other.diff");
    await fs.writeFile(
      other,
      "diff --git a/elsewhere.ts b/elsewhere.ts\n--- a/elsewhere.ts\n+++ b/elsewhere.ts\n@@ -1 +1 @@\n-a\n+b\n",
    );
    process.env.REVIEW_DIFF_PATH = other;
    await writeValidated(VALIDATED);
    await postReview({ retryDelayMs: 0 });
    const inline = reqs(f, "POST", "/pullrequests/42/comments")
      .map((r) => r.body.inline)
      .filter(Boolean);
    expect(inline).toEqual([
      { path: "src/app.ts", to: 3 },
      { path: "src/app.ts", from: 2 },
    ]);
  });

  it.each([
    ["names a missing file", null],
    ["names a valid older file", "[P1] an older finding"],
  ])(
    "posts a CI run's findings from the path prepare saved when REVIEW_VALIDATED_PATH %s",
    async (_, olderBody) => {
      const f = useCloud();
      await prepare(deps);
      await writeValidated(VALIDATED);
      const other = path.join(tmp, "older", "review_validated.json");
      if (olderBody) {
        await fs.mkdir(path.dirname(other), { recursive: true });
        await fs.writeFile(
          other,
          JSON.stringify({
            version: 1,
            results: [
              {
                status: "approved",
                comment: {
                  path: "src/app.ts",
                  line: 3,
                  side: "RIGHT",
                  body: olderBody,
                },
              },
            ],
            reviewSummary: { status: "approved", body: "Older run." },
          }),
        );
      }
      process.env.REVIEW_VALIDATED_PATH = other;
      await postReview({ retryDelayMs: 0 });
      const bodies = reqs(f, "POST", "/pullrequests/42/comments")
        .map((r) => r.body.content.raw as string)
        .filter((b) => !b.includes(BITBUCKET_TRACKING_MARKER));
      expect(bodies).toEqual([
        expect.stringContaining("c is unused"),
        expect.stringContaining("b changed"),
        expect.stringContaining("far away"),
      ]);
    },
  );

  it("runs prepare → post → final update against the API", async () => {
    const f = useCloud();
    process.env.BUILD_STATUS = "true";
    process.env.AUTOMATIC_SECURITY_REVIEW = "true";

    const state = await prepare(deps);

    expect(state).toMatchObject({
      shouldRunReview: true,
      prId: 42,
      repoFullName: "acme/web-app",
      headSha: FULL_SHA,
      sourceBranch: "feature/c",
      targetBranch: "main",
      securityReviewEnabled: true,
      target: {
        variant: "cloud",
        workspace: "acme",
        repoSlug: "web-app",
        prId: 42,
      },
    });
    // Every request authenticates with the configured token.
    for (const r of f.server.requests.filter((r) =>
      r.path.startsWith("/2.0"),
    )) {
      expect(r.headers.authorization).toBe("Bearer bb-secret");
    }

    const created = reqs(f, "POST", "/pullrequests/42/comments");
    expect(created).toHaveLength(1);
    expect(created[0]!.body.content.raw).toContain(BITBUCKET_TRACKING_MARKER);
    expect(created[0]!.body.content.raw).toContain(
      "Droid is reviewing this pull request",
    );
    expect(state.trackingCommentId).toBe(f.comments[0]!.id);

    const status = reqs(f, "POST", "/statuses/build");
    expect(status.map((r) => [r.path, r.body.state, r.body.key])).toEqual([
      [
        `${CLOUD_REPO}/commit/${FULL_SHA}/statuses/build`,
        "INPROGRESS",
        "droid-review",
      ],
    ]);
    expect(status[0]!.body.url).toBe(
      "http://bitbucket.org/acme/web-app/pipelines/results/9",
    );

    expect(await fs.readFile(state.diffPath!, "utf8")).toBe(APP_TS_DIFF);
    expect(await fs.readFile(state.descriptionPath!, "utf8")).toBe(
      "Title: Add c\n\nAdds const c\n",
    );
    const prompt = await fs.readFile(state.promptPath!, "utf8");
    expect(prompt).toContain("acme/web-app");
    expect(prompt).toContain(state.candidatesPath!);
    expect(prompt).toContain("security-reviewer");
    const shim = await fs.readFile(path.join(tmp, "resolved-env.sh"), "utf8");
    expect(shim).toContain("export RESOLVED_MODEL='openai-latest-balanced'");
    expect(shim).toContain(`export FACTORY_REVIEW_BASE_REF='${FULL_BASE_SHA}'`);
    expect(shim).toContain('"platform":"bitbucket"');
    expect(shim).toContain('"runId":"{pipe}"');
    expect(shim).not.toContain("bb-secret");

    await fs.writeFile(
      state.candidatesPath!,
      JSON.stringify({ comments: [{}, {}] }),
    );
    await prepareValidator();
    expect(await fs.readFile(state.promptPath!, "utf8")).toContain(
      "Phase 2 (validator)",
    );

    await writeValidated(VALIDATED);
    await postReview({ retryDelayMs: 0 });

    const posted = reqs(f, "POST", "/pullrequests/42/comments")
      .slice(1)
      .map((r) => r.body);
    expect(posted).toEqual([
      {
        content: { raw: "[P1] c is unused" },
        inline: { path: "src/app.ts", to: 3 },
      },
      {
        content: { raw: "[P2] b changed" },
        inline: { path: "src/app.ts", from: 2 },
      },
      { content: { raw: expect.stringContaining("`src/app.ts:40`") } },
    ]);
    const results = JSON.parse(
      await fs.readFile(path.join(tmp, "review_post_results.json"), "utf8"),
    );
    expect(results).toMatchObject({
      posted: 2,
      fallbackPosted: 1,
      approved: 3,
      rejected: 1,
      failed: 0,
    });

    const pass1 = path.join(tmp, "pass1.jsonl");
    await fs.writeFile(
      pass1,
      '{"type":"completion","session_id":"sess-1","numTurns":4,"durationMs":2000}\n',
    );
    process.env.DROID_PASS1_LOG = pass1;
    await updateComment({ retryDelayMs: 0 });

    const tracking = f.comments.find((c) => c.id === state.trackingCommentId)!;
    expect(tracking.body).toContain(
      "Droid finished reviewing this pull request",
    );
    expect(tracking.body).toContain("Two real issues.");
    expect(tracking.body).toContain(
      "2 inline comments posted · 1 posted as a regular comment",
    );
    expect(tracking.body).toContain("Security review: enabled");
    expect(tracking.body).toContain("pass 1 `sess-1`");
    expect(reqs(f, "POST", "/statuses/build").map((r) => r.body.state)).toEqual(
      ["INPROGRESS", "SUCCESSFUL"],
    );
  });

  it.each([
    ["Cloud with account lookup", useCloud, false],
    ["Cloud without account lookup", useCloud, true],
    ["Data Center", useDataCenter, false],
  ] as const)(
    "includes only the posting account's comments on %s",
    async (_, setup, identityUnknown) => {
      setup({
        identityUnknown,
        comments: [
          { id: 7, body: "Previous review observation.", parentId: null },
          { id: 8, body: "Thanks for reviewing.", parentId: 7, author: "ada" },
        ],
      });

      const state = await prepare(deps);
      const comments = JSON.parse(
        await fs.readFile(state.commentsPath!, "utf8"),
      );
      expect(comments.map(({ body }: { body: string }) => body)).toEqual([
        "Previous review observation.",
      ]);
    },
  );

  it("reuses the existing tracking comment instead of posting a new one", async () => {
    const f = useCloud({
      comments: [
        { id: 7, body: "nice", parentId: null },
        { id: 8, body: `${BITBUCKET_TRACKING_MARKER}\n\nold`, parentId: null },
      ],
    });

    const state = await prepare(deps);

    expect(state.trackingCommentId).toBe(8);
    expect(reqs(f, "POST", "/comments")).toHaveLength(0);
    expect(reqs(f, "PUT", "/comments/8")).toHaveLength(1);
    expect(f.comments[1]!.body).toContain("Droid is reviewing");
    expect(reqs(f, "POST", "/statuses/build")).toHaveLength(0);
  });

  it("does not adopt a tracking marker pasted by another user", async () => {
    const f = useCloud({
      comments: [
        {
          id: 8,
          body: `${BITBUCKET_TRACKING_MARKER}\n\nspoofed`,
          parentId: null,
          author: "mallory",
        },
      ],
    });

    const state = await prepare(deps);

    expect(state.trackingCommentId).toBe(1000);
    expect(reqs(f, "PUT", "/comments/8")).toHaveLength(0);
    expect(f.comments[0]!.body).toContain("spoofed");

    await updateComment({ retryDelayMs: 0 });
    expect(reqs(f, "PUT", "/comments/8")).toHaveLength(0);
    expect(f.comments[1]!.body).toContain("Droid finished reviewing");
  });

  it("keeps one tracking comment when the job identity is unknown, deleting only its own earlier ones", async () => {
    const tracker = (author?: string) => ({
      body: `${BITBUCKET_TRACKING_MARKER}\n\nold`,
      parentId: null,
      author,
    });
    const f = useCloud({
      identityUnknown: true,
      comments: [
        { id: 8, ...tracker() },
        { id: 9, ...tracker("mallory") },
        { id: 10, ...tracker() },
        { id: 11, body: "why?", parentId: 10, author: "ada" },
      ],
    });

    const state = await prepare(deps);

    expect(state.trackingCommentId).toBe(1000);
    expect(reqs(f, "PUT", "/comments/8")).toHaveLength(0);
    expect(reqs(f, "DELETE", "/comments").map((r) => r.path)).toEqual([
      `${CLOUD_REPO}/pullrequests/42/comments/8`,
    ]);
    expect(f.comments.map((c) => c.id)).toEqual([9, 10, 11, 1000]);
  });

  it("still reviews when an earlier tracking comment cannot be deleted", async () => {
    const f = useCloud({
      identityUnknown: true,
      comments: [
        { id: 8, body: `${BITBUCKET_TRACKING_MARKER}\nold`, parentId: null },
      ],
    });
    f.override = (req) =>
      req.method === "DELETE"
        ? json({ error: { message: "no" } }, 403)
        : undefined;

    const state = await prepare(deps);

    expect(state.shouldRunReview).toBe(true);
    expect(state.trackingCommentId).toBe(1000);
  });

  it("deletes earlier tracking comments before it first saves state in a CI run, as before", async () => {
    const f = useCloud({
      identityUnknown: true,
      comments: [
        { id: 8, body: `${BITBUCKET_TRACKING_MARKER}\nold`, parentId: null },
      ],
    });
    const stateExistedDuringDelete: boolean[] = [];
    f.override = (req) => {
      if (req.method === "DELETE") {
        stateExistedDuringDelete.push(existsSync(stateFilePath()));
      }
      return undefined;
    };
    await prepare(deps);
    expect(stateExistedDuringDelete).toEqual([false]);
  });

  it("looks up its own account only after listing the comments in a CI run, as before", async () => {
    const f = useCloud();
    f.override = (req) =>
      req.method === "GET" && req.path.includes("/pullrequests/42/comments")
        ? json({ error: { message: "no" } }, 403)
        : undefined;
    await expect(prepare(deps)).rejects.toThrow();
    expect(f.server.requests.filter((r) => r.path === "/2.0/user")).toEqual([]);
  });

  it("saves the new tracking comment before deleting earlier ones in a hosted run, so a run stopped then can still close it", async () => {
    let stateDuringDelete: string | null = null;
    const f = useHosted({
      identityUnknown: true,
      comments: [
        { id: 8, body: `${BITBUCKET_TRACKING_MARKER}\nold`, parentId: null },
      ],
      override: (req) => {
        if (req.method === "DELETE") {
          stateDuringDelete ??= readFileSync(stateFilePath(), "utf8");
        }
        return undefined;
      },
    });

    await prepare(deps);

    expect(stateDuringDelete).not.toBeNull();
    expect(JSON.parse(stateDuringDelete!)).toMatchObject({
      shouldRunReview: false,
      reason: "prepare-incomplete",
      trackingCommentId: 1000,
    });
    // The run stops there: the final step closes the new comment from
    // what was saved.
    await fs.writeFile(stateFilePath(), stateDuringDelete!);
    process.env.DROID_SUCCESS = "false";
    await updateComment({ retryDelayMs: 0 });
    expect(reqs(f, "PUT", "/comments/1000")).toHaveLength(1);
    expect(f.comments.find((c) => c.id === 1000)!.body).toContain(
      "The prepare step did not finish.",
    );
  });

  it("does not edit another user's comment when the state's tracking comment id is tampered with", async () => {
    const f = useCloud({
      comments: [
        {
          id: 8,
          body: `${BITBUCKET_TRACKING_MARKER}\n\nmallory's`,
          parentId: null,
          author: "mallory",
        },
      ],
    });
    const state = await prepare(deps);
    const statePath = stateFilePath();
    await fs.writeFile(
      statePath,
      JSON.stringify({ ...state, trackingCommentId: 8 }),
    );

    await updateComment({ retryDelayMs: 0 });

    expect(reqs(f, "PUT", "/comments/8")).toHaveLength(0);
    expect(f.comments[0]!.body).toContain("mallory's");
    expect(reqs(f, "POST", "/comments")).toHaveLength(2);
  });

  it("refuses to post when the state targets a different pull request", async () => {
    const f = useCloud();
    const state = await prepare(deps);
    const statePath = stateFilePath();
    await fs.writeFile(
      statePath,
      JSON.stringify({ ...state, target: { ...state.target, prId: 43 } }),
    );

    await expect(updateComment({ retryDelayMs: 0 })).rejects.toThrow(
      /different pull request/,
    );
    await writeValidated([]);
    await expect(postReview({ retryDelayMs: 0 })).rejects.toThrow(
      /different pull request/,
    );
    expect(reqs(f, "PUT", "/pullrequests/43")).toHaveLength(0);
    expect(
      f.server.requests.some((r) => r.path.includes("/pullrequests/43")),
    ).toBe(false);
  });

  it("skips draft pull requests unless REVIEW_DRAFTS is set", async () => {
    const f = useCloud({ draft: true });
    process.env.BUILD_STATUS = "true";

    const state = await prepare(deps);

    expect(state).toMatchObject({
      shouldRunReview: false,
      reason: "draft",
      trackingCommentId: null,
    });
    expect(reqs(f, "POST", "/comments")).toHaveLength(0);
    // A SUCCESSFUL status would still count once the draft is marked ready.
    expect(reqs(f, "POST", "/statuses/build")).toHaveLength(0);

    process.env.REVIEW_DRAFTS = "true";
    expect((await prepare(deps)).shouldRunReview).toBe(true);
  });

  it("makes no API calls outside a pull request build or with review disabled", async () => {
    const f = useCloud();
    delete process.env.BITBUCKET_PR_ID;
    expect(await prepare(deps)).toMatchObject({
      shouldRunReview: false,
      reason: "not-pull-request",
    });

    process.env.BITBUCKET_PR_ID = "42";
    process.env.AUTOMATIC_REVIEW = "false";
    expect(await prepare(deps)).toMatchObject({
      reason: "automatic-review-disabled",
    });
    expect(f.server.requests).toHaveLength(0);

    // Later steps no-op on a skipped state.
    await prepareValidator();
    await postReview();
    await updateComment();
    expect(f.server.requests).toHaveLength(0);
  });

  it("fails before touching the PR when FACTORY_API_KEY is missing", async () => {
    const f = useCloud();
    delete process.env.FACTORY_API_KEY;
    await expect(prepare(deps)).rejects.toThrow(/secured CI variable/);
    expect(reqs(f, "POST", "/comments")).toHaveLength(0);
  });

  it("treats a FACTORY_API_KEY Bamboo never expanded as missing", async () => {
    const f = useCloud();
    process.env.FACTORY_API_KEY = "${bamboo.FACTORY_API_KEY_SECRET}";
    await expect(prepare(deps)).rejects.toThrow(/Missing FACTORY_API_KEY/);
    expect(reqs(f, "POST", "/comments")).toHaveLength(0);
  });

  it("posts the build status on the full head SHA when the CI gives none", async () => {
    const f = useCloud();
    delete process.env.BITBUCKET_COMMIT;
    process.env.BUILD_STATUS = "true";

    const state = await prepare(deps);

    expect(state.headSha).toBe(FULL_SHA);
    expect(reqs(f, "POST", "/statuses/build").map((r) => r.path)).toEqual([
      `${CLOUD_REPO}/commit/${FULL_SHA}/statuses/build`,
    ]);
  });

  it("skips the build status rather than post it on an abbreviated SHA", async () => {
    const f = useCloud();
    delete process.env.BITBUCKET_COMMIT;
    process.env.BUILD_STATUS = "true";
    f.override = (req) =>
      req.path.endsWith("/commit/abcdef123456") ? notFound() : undefined;

    const state = await prepare(deps);

    expect(state.headSha).toBe("abcdef123456");
    expect(reqs(f, "POST", "/statuses/build")).toHaveLength(0);
  });

  it("creates the tracking comment before fetching the diff, so a diff failure shows on the PR", async () => {
    const f = useCloud();
    f.override = (req) =>
      req.path.endsWith("/pullrequests/42/diff")
        ? json({ type: "error", error: { message: "diff exploded" } }, 500)
        : undefined;

    await expect(prepare(deps)).rejects.toThrow(/diff exploded/);
    expect(f.comments).toHaveLength(1);
    expect(f.comments[0]!.body).toContain("Droid is reviewing");

    process.env.DROID_SUCCESS = "false";
    await writeErrorFile("bitbucket-prepare failed");
    await updateComment({ retryDelayMs: 0 });
    expect(f.comments[0]!.body).toContain("Droid encountered an error");
    expect(f.comments[0]!.body).toContain("bitbucket-prepare failed");
  });

  it("reports a prepare failure that happens after the tracking comment exists", async () => {
    const f = useCloud();
    await expect(
      prepare({
        ...deps,
        downgradeModel: () => {
          throw new Error("droid CLI missing");
        },
      }),
    ).rejects.toThrow("droid CLI missing");

    process.env.DROID_SUCCESS = "true";
    await updateComment({ retryDelayMs: 0 });

    expect(f.comments[0]!.body).toContain("Droid encountered an error");
    expect(f.comments[0]!.body).toContain("The prepare step did not finish.");
  });

  it("marks the review failed with error details and a FAILED build status", async () => {
    const f = useCloud();
    process.env.BUILD_STATUS = "true";
    await prepare(deps);

    process.env.DROID_SUCCESS = "false";
    await writeErrorFile("droid exec pass 1 (candidates) failed");
    await updateComment({ retryDelayMs: 0 });

    expect(f.comments[0]!.body).toContain("**Error details**");
    expect(f.comments[0]!.body).toContain(
      "droid exec pass 1 (candidates) failed",
    );
    expect(f.comments[0]!.body).toContain(
      "An unexpected error stopped the review. Check the job details, then re-run the pipeline to retry.",
    );
    expect(reqs(f, "POST", "/statuses/build").at(-1)!.body.state).toBe(
      "FAILED",
    );
  });

  it("explains the structured failure code a review pass logged", async () => {
    const f = useCloud();
    await prepare(deps);
    const pass1 = path.join(tmp, "pass1.jsonl");
    await fs.writeFile(
      pass1,
      '{"type":"error","source":"agent_loop","error_code":"usage_limit","message":"Quota reached"}\n',
    );
    process.env.DROID_PASS1_LOG = pass1;
    process.env.DROID_SUCCESS = "false";
    await writeErrorFile("droid exec pass 1 (candidates) failed");

    await updateComment({ retryDelayMs: 0 });

    const body = f.comments[0]!.body;
    expect(body).toContain(
      "A rate limit or usage quota stopped this review. Check your quota or wait for the limit to reset, then re-run the pipeline to retry.",
    );
    expect(body).toContain("droid exec pass 1 (candidates) failed");
    expect(body).not.toContain("@droid");
  });

  it("ignores DROID_ERROR_CODE outside a hosted run and uses the pass log's code", async () => {
    const f = useCloud();
    await prepare(deps);
    const pass1 = path.join(tmp, "pass1.jsonl");
    await fs.writeFile(
      pass1,
      '{"type":"error","source":"agent_loop","error_code":"timeout","message":"Timed out"}\n',
    );
    process.env.DROID_PASS1_LOG = pass1;
    process.env.DROID_SUCCESS = "false";
    process.env.DROID_ERROR_CODE = "usage_limit";
    await writeErrorFile("droid exec pass 1 (candidates) failed");

    await updateComment({ retryDelayMs: 0 });

    const body = f.comments[0]!.body;
    expect(body).toContain(
      "The review timed out before it could finish. Re-run the pipeline to retry.",
    );
    expect(body).not.toContain("quota");
  });

  it("never publishes a file the error path was symlinked to", async () => {
    const f = useCloud();
    await prepare(deps);
    // The review passes can write to the scratch directory.
    const secretFile = path.join(tmp, "credentials");
    await fs.writeFile(secretFile, "TOP SECRET CONTENTS");
    const errorFile = path.join(tmp, "droid-error.txt");
    await fs.symlink(secretFile, errorFile);
    process.env.DROID_ERROR_FILE = errorFile;
    process.env.DROID_SUCCESS = "false";

    await updateComment({ retryDelayMs: 0 });

    expect(f.comments[0]!.body).toContain("Droid encountered an error");
    expect(f.comments[0]!.body).not.toContain("TOP SECRET");
  });

  it("redacts credentials from the error details and every comment it posts", async () => {
    const f = useCloud();
    await prepare(deps);
    process.env.DROID_SUCCESS = "false";
    await writeErrorFile("curl failed: Authorization: Bearer bb-secret");

    await updateComment({ retryDelayMs: 0 });

    expect(f.comments[0]!.body).toContain("Bearer [REDACTED]");
    for (const r of f.server.requests) {
      expect(JSON.stringify(r.body ?? "")).not.toContain("bb-secret");
    }
  });

  it("fails the posting step when no approved comment reaches the PR", async () => {
    const f = useCloud();
    await prepare(deps);
    await writeValidated([VALIDATED[0]]);
    f.override = (req) =>
      req.method === "POST" && req.path.endsWith("/comments")
        ? json({ type: "error", error: { message: "Forbidden" } }, 403)
        : undefined;

    await expect(postReview({ retryDelayMs: 0 })).rejects.toThrow(
      /all 1 approved comments failed to post\. First error: .*Bitbucket API 403/,
    );
  });

  it("reports a failed review when Pass 1 left no usable candidates", async () => {
    const f = useCloud();
    process.env.BUILD_STATUS = "true";
    await prepare(deps);
    // Pass 1 wrote no candidates file.
    await prepareValidator();
    expect(
      await fs.readFile(path.join(tmp, "droid-prompt.txt"), "utf8"),
    ).toContain("No review findings to validate");

    const before = f.server.requests.length;
    await expect(postReview()).rejects.toThrow(
      /Pass 1 did not produce valid review candidates/,
    );
    expect(f.server.requests.length).toBe(before);

    // Even if the job script did not fail, the final report must.
    process.env.DROID_SUCCESS = "true";
    await updateComment({ retryDelayMs: 0 });
    expect(f.comments[0]!.body).toContain("Droid encountered an error");
    expect(f.comments[0]!.body).toContain(
      "Pass 1 did not produce valid review candidates",
    );
    expect(reqs(f, "POST", "/statuses/build").at(-1)!.body.state).toBe(
      "FAILED",
    );
  });

  it("anchors nothing inline on Cloud when the PR changed after the review", async () => {
    const f = useCloud();
    await prepare(deps);
    await writeValidated([VALIDATED[0]]);
    const moved = "9".repeat(40);
    f.override = (req) => {
      if (req.path === `${CLOUD_REPO}/pullrequests/42`) {
        return json({
          id: 42,
          title: "Add c",
          state: "OPEN",
          source: { branch: { name: "feature/c" }, commit: { hash: moved } },
          destination: {
            branch: { name: "main" },
            commit: { hash: "0123456789ab" },
          },
        });
      }
      return undefined;
    };

    await postReview({ retryDelayMs: 0 });

    const posted = reqs(f, "POST", "/pullrequests/42/comments").slice(1);
    expect(posted).toHaveLength(1);
    expect(posted[0]!.body.inline).toBeUndefined();
    expect(posted[0]!.body.content.raw).toContain(
      `reviewed at commit ${FULL_SHA.slice(0, 12)}; the pull request has changed since`,
    );
    expect(posted[0]!.body.content.raw).toContain("[P1] c is unused");
  });

  it("still anchors inline on Cloud when the PR head is unchanged", async () => {
    const f = useCloud();
    await prepare(deps);
    await writeValidated([VALIDATED[0]]);
    await postReview({ retryDelayMs: 0 });
    const posted = reqs(f, "POST", "/pullrequests/42/comments").slice(1);
    expect(posted[0]!.body.inline).toEqual({ path: "src/app.ts", to: 3 });
  });

  it("refuses to report success when Pass 2 wrote nothing", async () => {
    useCloud();
    const state = await prepare(deps);
    await fs.writeFile(state.candidatesPath!, JSON.stringify({ comments: [] }));
    await prepareValidator();
    await expect(postReview()).rejects.toThrow(/Pass 2 did not write/);
  });

  it("reports a missing Pass 2 file before a bad CI context, as before", async () => {
    useCloud();
    const state = await prepare(deps);
    await fs.writeFile(state.candidatesPath!, JSON.stringify({ comments: [] }));
    await prepareValidator();
    process.env.BITBUCKET_PR_ID = "not-a-number";
    await expect(postReview()).rejects.toThrow(/Pass 2 did not write/);
  });
  it("reads the review guidelines from the target branch into both passes", async () => {
    const f = useCloud({
      guidelines:
        "---\nname: review-guidelines\n---\n# Web rules\n- Flag swallowed errors.\n",
    });

    const state = await prepare(deps);

    const read = reqs(f, "GET", "/src/main/");
    expect(read.map((r) => r.path)).toEqual([
      `${CLOUD_REPO}/src/main/.factory/skills/review-guidelines/SKILL.md`,
    ]);
    const stored = path.join(tmp, "review_guidelines.md");
    expect(state.reviewGuidelines).toEqual({
      source: ".factory/skills/review-guidelines/SKILL.md@main",
      path: stored,
    });
    expect(await fs.readFile(stored, "utf8")).toBe(
      "# Web rules\n- Flag swallowed errors.",
    );
    const block =
      '<review-guidelines source=".factory/skills/review-guidelines/SKILL.md@main">\n# Web rules\n- Flag swallowed errors.\n</review-guidelines>';
    expect(await fs.readFile(state.promptPath!, "utf8")).toContain(block);

    await fs.writeFile(
      state.candidatesPath!,
      JSON.stringify({ version: 1, comments: [] }),
    );
    await prepareValidator();
    const validatorPrompt = await fs.readFile(state.promptPath!, "utf8");
    expect(validatorPrompt).toContain("Phase 2 (validator)");
    expect(validatorPrompt).toContain(block);
  });

  it("leaves the guidelines out when the target branch has none", async () => {
    const f = useCloud();

    const state = await prepare(deps);

    expect(reqs(f, "GET", "/src/main/")).toHaveLength(1);
    expect(state.reviewGuidelines).toBeNull();
    expect(await fs.readFile(state.promptPath!, "utf8")).not.toContain(
      "<review-guidelines",
    );
  });
});

describe("Bitbucket Data Center review steps (Jenkins)", () => {
  it("uses the created comment's author when the account lookup differs", async () => {
    useDataCenter({
      comments: [
        { id: 7, body: "Previous review observation.", parentId: null },
        { id: 8, body: "Thanks for reviewing.", parentId: null, author: "ada" },
      ],
      override: (req) =>
        req.path === "/bitbucket/plugins/servlet/applinks/whoami"
          ? new Response("other-account")
          : undefined,
    });

    const state = await prepare(deps);
    const comments = JSON.parse(await fs.readFile(state.commentsPath!, "utf8"));
    expect(comments.map(({ body }: { body: string }) => body)).toEqual([
      "Previous review observation.",
    ]);
  });

  it("reads the review guidelines from the target branch via the raw endpoint", async () => {
    const f = useDataCenter({ guidelines: "# Billing rules\n- Round VAT.\n" });

    const state = await prepare(deps);

    const read = reqs(f, "GET", "/raw/");
    expect(read.map((r) => r.path)).toEqual([
      `${DC_REPO}/raw/.factory/skills/review-guidelines/SKILL.md?at=refs%2Fheads%2Fmain`,
    ]);
    expect(state.reviewGuidelines).toEqual({
      source: ".factory/skills/review-guidelines/SKILL.md@main",
      path: path.join(tmp, "review_guidelines.md"),
    });
    const block =
      '<review-guidelines source=".factory/skills/review-guidelines/SKILL.md@main">\n# Billing rules\n- Round VAT.\n</review-guidelines>';
    expect(await fs.readFile(state.promptPath!, "utf8")).toContain(block);

    await fs.writeFile(
      state.candidatesPath!,
      JSON.stringify({ version: 1, comments: [] }),
    );
    await prepareValidator();
    expect(await fs.readFile(state.promptPath!, "utf8")).toContain(block);
  });
  it("fetches the base commit with the server-scoped credential in the environment", async () => {
    const f = useDataCenter();
    // A stand-in git that records each call and fails, like a fetch from a
    // Jenkins clone that kept no credentials.
    const bin = path.join(tmp, "bin");
    const log = path.join(tmp, "git-calls.log");
    await fs.mkdir(bin);
    await fs.writeFile(
      path.join(bin, "git"),
      `#!/bin/sh\n{ echo "--"; for a in "$@"; do echo "arg:$a"; done; env | grep '^GIT_CONFIG_'; } >> '${log}'\nexit 1\n`,
      { mode: 0o755 },
    );
    const savedPath = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${savedPath}`;
    let state;
    try {
      state = await prepare(deps);
    } finally {
      process.env.PATH = savedPath;
    }

    const calls = (await fs.readFile(log, "utf8"))
      .split("--\n")
      .filter(Boolean)
      .map((call) => {
        const lines = call.trim().split("\n");
        return {
          args: lines
            .filter((l) => l.startsWith("arg:"))
            .map((l) => l.slice(4)),
          env: lines.filter((l) => l.startsWith("GIT_CONFIG_")),
        };
      });
    const fetches = calls.filter((c) => c.args[0] === "fetch");
    expect(fetches.map((c) => c.args.at(-1))).toEqual([
      "d".repeat(40),
      "refs/heads/main",
    ]);
    for (const fetch of fetches) {
      expect(fetch.args.join(" ")).not.toContain("bb-secret");
      expect(fetch.env).toEqual(
        expect.arrayContaining([
          "GIT_CONFIG_COUNT=1",
          `GIT_CONFIG_KEY_0=http.${f.server.url}/bitbucket/.extraHeader`,
          "GIT_CONFIG_VALUE_0=Authorization: Bearer bb-secret",
        ]),
      );
    }

    expect(state.shouldRunReview).toBe(true);
    const shim = await fs.readFile(path.join(tmp, "resolved-env.sh"), "utf8");
    expect(shim).toContain(
      `export FACTORY_REVIEW_BASE_REF='${"d".repeat(40)}'`,
    );
    expect(shim).not.toContain("bb-secret");
    expect(shim).not.toContain("GIT_CONFIG");
    // Only a hosted run's run-review.sh reads these.
    expect(shim).not.toContain("DROID_PR_SOURCE_");
  });

  it("runs the full flow from CHANGE_URL with DC anchors and versioned updates", async () => {
    const f = useDataCenter();
    process.env.BUILD_STATUS = "true";

    const state = await prepare(deps);

    expect(state).toMatchObject({
      shouldRunReview: true,
      prId: 12,
      repoFullName: "PLAT/billing",
      headSha: "c".repeat(40),
      buildUrl: "https://jenkins.example.com/job/billing/PR-12/1/",
      target: {
        variant: "datacenter",
        serverUrl: `${f.server.url}/bitbucket`,
        projectKey: "PLAT",
        repoSlug: "billing",
      },
    });
    expect(
      reqs(f, "POST", "/pull-requests/12/comments")[0]!.body.text,
    ).toContain(BITBUCKET_TRACKING_MARKER);
    expect(reqs(f, "POST", "/builds")[0]).toMatchObject({
      path: `${DC_REPO}/commits/${"c".repeat(40)}/builds`,
    });
    // Required builds match on parent and ref, so both must be on the wire.
    expect(reqs(f, "POST", "/builds")[0]!.body).toEqual({
      key: "droid-review",
      state: "INPROGRESS",
      name: "Droid code review",
      url: "https://jenkins.example.com/job/billing/PR-12/1/",
      description: "Droid is reviewing",
      parent: "droid-review",
      ref: "refs/heads/feature/tax",
    });
    expect(await fs.readFile(state.diffPath!, "utf8")).toContain(
      "+const c = 4;",
    );

    await writeValidated(VALIDATED);
    await postReview({ retryDelayMs: 0 });

    const anchors = reqs(f, "POST", "/pull-requests/12/comments")
      .slice(1)
      .map((r) => r.body.anchor ?? null);
    expect(anchors).toEqual([
      {
        diffType: "EFFECTIVE",
        path: "src/app.ts",
        line: 3,
        lineType: "ADDED",
        fileType: "TO",
        fromHash: "d".repeat(40),
        toHash: "c".repeat(40),
      },
      {
        diffType: "EFFECTIVE",
        path: "src/app.ts",
        line: 2,
        lineType: "REMOVED",
        fileType: "FROM",
        fromHash: "d".repeat(40),
        toHash: "c".repeat(40),
      },
      null,
    ]);

    await updateComment({ retryDelayMs: 0 });
    const puts = reqs(f, "PUT", `/comments/${state.trackingCommentId}`);
    expect(puts).toHaveLength(1);
    expect(puts[0]!.body.version).toBe(0);
    expect(f.comments[0]!.body).toContain("Droid finished reviewing");
    expect(reqs(f, "POST", "/builds").at(-1)!.body).toMatchObject({
      state: "SUCCESSFUL",
      parent: "droid-review",
      ref: "refs/heads/feature/tax",
    });
  });

  it("tells both passes and the PR when the server truncated the diff", async () => {
    const f = useDataCenter({ diffTruncated: true });

    const state = await prepare(deps);

    expect(state.diffTruncated).toBe(true);
    expect(await fs.readFile(state.promptPath!, "utf8")).toStartWith(
      TRUNCATED_DIFF_NOTE,
    );
    await fs.writeFile(
      state.candidatesPath!,
      JSON.stringify({ comments: [{}] }),
    );
    await prepareValidator();
    const validator = await fs.readFile(state.promptPath!, "utf8");
    expect(validator).toStartWith(TRUNCATED_DIFF_NOTE);
    expect(validator).toContain("Phase 2 (validator)");

    await writeValidated([]);
    await postReview({ retryDelayMs: 0 });
    await updateComment({ retryDelayMs: 0 });
    expect(f.comments[0]!.body).toContain(TRUNCATED_DIFF_NOTICE);
  });

  it("does not flag a complete diff as truncated", async () => {
    const f = useDataCenter();
    const state = await prepare(deps);
    expect(state.diffTruncated).toBeUndefined();
    expect(await fs.readFile(state.promptPath!, "utf8")).not.toContain(
      TRUNCATED_DIFF_NOTE,
    );
    await updateComment({ retryDelayMs: 0 });
    expect(f.comments[0]!.body).not.toContain(TRUNCATED_DIFF_NOTICE);
  });

  it("posts no build status for a skipped draft", async () => {
    const f = useDataCenter({ draft: true });
    process.env.BUILD_STATUS = "true";

    expect(await prepare(deps)).toMatchObject({ reason: "draft" });
    expect(reqs(f, "POST", "/builds")).toHaveLength(0);
  });

  it("reuses the tracking comment found in the activity feed", async () => {
    const f = useDataCenter({
      comments: [
        {
          id: 3,
          body: `${BITBUCKET_TRACKING_MARKER}\nprevious run`,
          parentId: null,
        },
      ],
    });
    const state = await prepare(deps);
    expect(state.trackingCommentId).toBe(3);
    expect(reqs(f, "POST", "/comments")).toHaveLength(0);
    expect(reqs(f, "PUT", "/comments/3")[0]!.body).toMatchObject({
      version: 0,
    });
  });

  it("does not adopt a tracking comment another Data Center user wrote", async () => {
    const f = useDataCenter({
      comments: [
        {
          id: 3,
          body: `${BITBUCKET_TRACKING_MARKER}\nspoofed`,
          parentId: null,
          author: "mallory",
        },
      ],
    });
    const state = await prepare(deps);
    expect(state.trackingCommentId).toBe(500);
    expect(reqs(f, "PUT", "/comments/3")).toHaveLength(0);
  });

  it("deletes its own earlier tracking comment with the current version when whoami fails", async () => {
    const f = useDataCenter({
      identityUnknown: true,
      comments: [
        { id: 3, body: `${BITBUCKET_TRACKING_MARKER}\nold`, parentId: null },
        {
          id: 4,
          body: `${BITBUCKET_TRACKING_MARKER}\nspoofed`,
          parentId: null,
          author: "mallory",
        },
      ],
    });
    const state = await prepare(deps);
    expect(state.trackingCommentId).toBe(500);
    expect(f.comments.map((c) => c.id)).toEqual([4, 500]);
  });

  it("reports a clear 401 for a bad token", async () => {
    const f = useDataCenter();
    f.override = () =>
      json(
        {
          errors: [
            {
              message:
                "Authentication failed. Please check your credentials and try again.",
            },
          ],
        },
        401,
      );
    await expect(prepare(deps)).rejects.toThrow(
      /Bitbucket API 401: Unauthorized .*Authentication failed/,
    );
  });
});

describe("legacy platform contract through real Bitbucket pipeline", () => {
  for (const variant of ["Cloud", "Data Center"]) {
    it(`${variant} preserves the generated legacy contract through inline and outside-hunk fallback`, async () => {
      const f = variant === "Cloud" ? useCloud() : useDataCenter();
      process.env.INCLUDE_SUGGESTIONS = "true";
      process.env.AUTOMATIC_SECURITY_REVIEW = "true";
      const state = await prepare(deps);
      const candidatesPrompt = await fs.readFile(state.promptPath!, "utf8");
      const candidates = legacyCandidatesFromPrompt(candidatesPrompt, {
        path: "src/app.ts",
        inlineLine: 3,
        headSha: state.headSha!,
      });
      expect(candidates.comments).toHaveLength(2);
      expect(candidatesPrompt).toContain("suggestion block rules");
      await fs.writeFile(state.candidatesPath!, JSON.stringify(candidates));
      await prepareValidator();
      const validatorPrompt = await fs.readFile(state.promptPath!, "utf8");
      const validated = legacyValidatedFromPrompt(validatorPrompt, {
        path: "src/app.ts",
        inlineLine: 3,
        headSha: state.headSha!,
      });
      expect(validated.results).toHaveLength(2);
      const parsed = parseValidatedReview(JSON.stringify(validated));
      expect(parsed.approved).toHaveLength(2);
      expect(parsed.outsideDiff).toHaveLength(0);
      expect(parsed.skipped).toEqual([]);
      expect(parsed.approved.map((comment) => comment.body)).toEqual([
        LEGACY_INLINE_BODY,
        LEGACY_FALLBACK_BODY,
      ]);
      await fs.writeFile(state.validatedPath!, JSON.stringify(validated));
      const commentsPath =
        variant === "Cloud"
          ? "/pullrequests/42/comments"
          : "/pull-requests/12/comments";
      const before = reqs(f, "POST", commentsPath).length;
      await postReview({ retryDelayMs: 0 });
      const posted = reqs(f, "POST", commentsPath).slice(before);
      expect(posted).toHaveLength(2);
      const inline = posted[0]!.body;
      const fallback = posted[1]!.body;
      if (variant === "Cloud") {
        expect(inline.content.raw).toBe(LEGACY_INLINE_BODY);
        expect(inline.inline).toEqual({ path: "src/app.ts", to: 3 });
        expect(fallback).not.toHaveProperty("inline");
        expect(fallback.content.raw).toBe(
          "**`src/app.ts:40`** (could not be posted inline, so the finding is posted as a regular comment)\n\n" +
            LEGACY_FALLBACK_BODY,
        );
      } else {
        expect(inline.text).toBe(LEGACY_INLINE_BODY);
        expect(inline.anchor).toMatchObject({ path: "src/app.ts", line: 3 });
        expect(fallback).not.toHaveProperty("anchor");
        expect(fallback.text).toBe(
          "**`src/app.ts:40`** (could not be posted inline, so the finding is posted as a regular comment)\n\n" +
            LEGACY_FALLBACK_BODY,
        );
      }
      const results = JSON.parse(
        await fs.readFile(path.join(tmp, "review_post_results.json"), "utf8"),
      );
      expect(results).toMatchObject({
        posted: 1,
        fallbackPosted: 1,
        approved: 2,
        rejected: 0,
        failed: 0,
        skipped: 0,
        failures: [],
      });
      expect(results.summaryBody).toBe(validated.reviewSummary.body);
    });
  }
});

const MAIN_SHA = "9".repeat(40);
const CONFIG = `${CLOUD_REPO}/src/${MAIN_SHA}/.factory/review.yaml`;
const HOSTED_KEY = "factory-droid-review";

/**
 * A hosted run's environment against the Cloud fake: no Pipelines
 * variables, and the target branch's `.factory/review.yaml` served from the
 * API at main's commit (`null` for no file, `meta` for what Bitbucket says
 * is at that path).
 */
function useHosted(
  opts: Partial<Fake> & {
    reviewYaml?: string | null;
    meta?: { type: string; attributes: string[]; size?: number };
    env?: Record<string, string>;
  } = {},
) {
  const { reviewYaml = null, meta, env = {}, ...fakeOpts } = opts;
  const f = startCloud({
    comments: [],
    draft: false,
    ...fakeOpts,
    override: (req) => {
      if (req.path === `${CLOUD_REPO}/refs/branches/main`)
        return (
          fakeOpts.override?.(req) ??
          json({ name: "main", target: { hash: MAIN_SHA } })
        );
      if (req.path === `${CONFIG}?format=meta`) {
        if (reviewYaml === null && !meta) return notFound();
        return json(meta ?? { type: "commit_file", attributes: [] });
      }
      if (req.path === CONFIG)
        return reviewYaml === null ? notFound() : new Response(reviewYaml);
      return fakeOpts.override?.(req);
    },
  });
  fake = f;
  Object.assign(process.env, {
    BITBUCKET_HOSTED: "true",
    BITBUCKET_WORKSPACE: "acme",
    BITBUCKET_REPO_SLUG: "web-app",
    BITBUCKET_PR_ID: "42",
    BITBUCKET_COMMIT: FULL_SHA,
    BITBUCKET_RUN_ID: "run-1",
    BITBUCKET_API_URL: `${f.server.url}/2.0`,
    REVIEW_STATUS_KEY: HOSTED_KEY,
    REVIEW_STATUS_NAME: "Droid Review",
    REVIEW_JOB_URL: "https://app.factory.ai/automations/a1",
    FACTORY_API_BASE_URL: f.server.url,
    ...env,
  });
  return f;
}

const configReads = (f: Fake) =>
  f.server.requests.filter(
    (r) =>
      r.path.startsWith(`${CLOUD_REPO}/refs/branches/`) ||
      r.path.includes(".factory/review.yaml"),
  );

describe("Bitbucket hosted head checks", () => {
  const live = `${CLOUD_REPO}/pullrequests/42`;
  const moved = () =>
    json({
      id: 42,
      state: "OPEN",
      source: { commit: { hash: "b".repeat(40) } },
    });
  const statuses = (f: Fake) =>
    reqs(f, "POST", "/statuses/build").map((r) => r.body.state);
  const results = () => path.join(tmp, "review_post_results.json");

  it("admits an abbreviated fork head unavailable on the target", async () => {
    const f = useHosted({
      sourceRepo: "fork-ws/web-app",
      override: (req) =>
        req.path.endsWith("/commit/abcdef123456") ? notFound() : undefined,
    });
    expect((await prepare(deps)).shouldRunReview).toBe(true);
    expect(reqs(f, "GET", "/commit/abcdef123456")).toHaveLength(0);
  });

  it("refuses oversized settings from metadata before downloading", async () => {
    const f = useHosted({
      reviewYaml: "review_drafts: true",
      meta: { type: "commit_file", attributes: [], size: 65537 },
    });
    await expect(prepare(deps)).rejects.toThrow(/64 KiB/);
    expect(f.server.requests.some((r) => r.path === CONFIG)).toBe(false);
  });

  it.each([true, false])(
    "handles partial publication in hosted mode %s",
    async (hosted) => {
      const f = hosted ? useHosted() : useCloud();
      await prepare(deps);
      await writeValidated([VALIDATED[0], VALIDATED[1]]);
      f.override = (req) =>
        req.method === "POST" &&
        req.path.endsWith("/comments") &&
        req.body.content.raw.includes("b changed")
          ? json({}, 403)
          : undefined;
      if (hosted) await expect(postReview(deps)).rejects.toThrow(/1 of 2/);
      else await postReview(deps);
      expect(JSON.parse(await fs.readFile(results(), "utf8"))).toMatchObject({
        posted: 1,
        failed: 1,
      });
    },
  );

  it("reuses a replacement tracking comment after a failed status check", async () => {
    const f = useHosted();
    await prepare(deps);
    await postEmptyReview();
    f.comments.length = 0;
    f.override = (req) =>
      req.path === live && f.comments.length > 0 ? json({}, 403) : undefined;
    await expect(updateComment(deps)).rejects.toThrow(/head/);
    expect(f.comments).toHaveLength(1);
    f.override = undefined;
    await updateComment(deps);
    expect(f.comments).toHaveLength(1);
    expect(statuses(f)).toEqual(["INPROGRESS", "SUCCESSFUL"]);
  });

  it("requires a posting result for hosted success", async () => {
    const f = useHosted();
    await prepare(deps);
    await expect(updateComment(deps)).rejects.toThrow(/head/);
    expect(statuses(f)).toEqual(["INPROGRESS"]);
    expect(reqs(f, "PUT", "/comments")).toHaveLength(0);
  });

  it("reports a missing hosted key without CI instructions", async () => {
    useHosted();
    delete process.env.FACTORY_API_KEY;
    process.env.DROID_PREPARE_ERROR_FILE = path.join(tmp, "prepare-error");
    const error = await prepare(deps).catch((error) => error);
    await writePrepareError(error);
    expect(
      await fs.readFile(process.env.DROID_PREPARE_ERROR_FILE, "utf8"),
    ).toContain("hosted runner");
  });

  for (const status of ["SUCCESSFUL", "FAILED"]) {
    it.each([
      "current",
      "moved",
      "unreadable",
      "no identity",
      "no trusted head",
    ])(
      `checks the live head and saved identity before ${status}: %s`,
      async (kind) => {
        const f = useHosted();
        const state = await prepare(deps);
        if (status === "SUCCESSFUL") await postEmptyReview();
        process.env.DROID_SUCCESS = String(status === "SUCCESSFUL");
        if (kind === "no identity")
          await fs.writeFile(
            stateFilePath(),
            JSON.stringify({ ...state, postingAccountId: null }),
          );
        if (kind === "no trusted head") delete process.env.BITBUCKET_COMMIT;
        f.override = (req) => {
          if (req.path !== live) return;
          if (kind === "moved") return moved();
          if (kind === "unreadable") return json({}, 403);
        };
        if (kind === "current" || kind === "moved") await updateComment(deps);
        else await expect(updateComment(deps)).rejects.toThrow();
        expect(reqs(f, "GET", "/2.0/user")).toHaveLength(1);
        expect(reqs(f, "PUT", "/comments")).toHaveLength(
          kind === "current" ? 1 : 0,
        );
        expect(statuses(f)).toEqual(
          kind === "current" ? ["INPROGRESS", status] : ["INPROGRESS"],
        );
      },
    );
    it.each(["after tracking", "during retry"])(
      `checks before ${status} %s`,
      async (when) => {
        const f = useHosted();
        await prepare(deps);
        if (status === "SUCCESSFUL") await postEmptyReview();
        process.env.DROID_SUCCESS = String(status === "SUCCESSFUL");
        let changed = false;
        f.override = (req) => {
          if (changed && req.path === live) return moved();
          if (when === "after tracking" && req.method === "PUT") changed = true;
          if (
            when === "during retry" &&
            !changed &&
            req.path.endsWith("/statuses/build")
          ) {
            changed = true;
            return json({}, 429);
          }
        };
        await updateComment(deps);
        expect(changed).toBe(true);
        expect(statuses(f)).toEqual(
          when === "after tracking" ? ["INPROGRESS"] : ["INPROGRESS", status],
        );
      },
    );

    it.each(["different", "missing", "invalid", "state"])(
      `refuses ${status} with %s head evidence`,
      async (kind) => {
        const f = useHosted();
        const state = await prepare(deps);
        await writeValidated([]);
        await postReview(deps);
        const result = JSON.parse(await fs.readFile(results(), "utf8"));
        if (kind === "state") {
          await fs.writeFile(
            stateFilePath(),
            JSON.stringify({ ...state, headSha: "c".repeat(40) }),
          );
        } else {
          await fs.writeFile(
            results(),
            kind === "invalid"
              ? "{"
              : JSON.stringify({
                  ...result,
                  headSha: kind === "different" ? "c".repeat(40) : undefined,
                }),
          );
        }
        process.env.DROID_SUCCESS = String(status === "SUCCESSFUL");
        const before = f.server.requests.length;
        await expect(updateComment(deps)).rejects.toThrow();
        expect(f.server.requests).toHaveLength(before);
        expect(statuses(f)).toEqual(["INPROGRESS"]);
      },
    );

    it(`fails ${status} when a tracking write fails`, async () => {
      const f = useHosted();
      await prepare(deps);
      if (status === "SUCCESSFUL") await postEmptyReview();
      process.env.DROID_SUCCESS = String(status === "SUCCESSFUL");
      f.override = (req) => (req.method === "PUT" ? json({}, 403) : undefined);
      await expect(updateComment(deps)).rejects.toThrow(/403/);
      expect(statuses(f)).toEqual(["INPROGRESS"]);
    });
  }

  it.each([
    "missing validated",
    "unreadable validated",
    "missing candidates",
    "unreadable candidates",
    "malformed candidates",
    "invalid candidate array",
  ])("classifies %s as invalid hosted output", async (kind) => {
    const f = useHosted();
    await prepare(deps);
    await writeValidated([]);
    const file = path.join(
      tmp,
      kind.endsWith("validated")
        ? "review_validated.json"
        : "review_candidates.json",
    );
    await fs.unlink(file);
    if (kind.startsWith("unreadable")) await fs.mkdir(file);
    if (kind === "malformed candidates") await fs.writeFile(file, "{");
    if (kind === "invalid candidate array")
      await fs.writeFile(file, '{"comments":{}}');
    const before = f.server.requests.length;
    await expect(postReview(deps)).rejects.toBeInstanceOf(
      InvalidValidatedReviewError,
    );
    expect(f.server.requests).toHaveLength(before);
  });

  it.each(["missing", "abbreviated", "failed"])(
    "rejects a %s target head before settings and writes",
    async (kind) => {
      const f = useHosted({
        override: (req) =>
          req.path.endsWith("/refs/branches/main")
            ? json(
                {
                  target:
                    kind === "abbreviated"
                      ? { hash: MAIN_SHA.slice(0, 12) }
                      : {},
                },
                kind === "failed" ? 403 : 200,
              )
            : undefined,
      });
      await expect(prepare(deps)).rejects.toThrow();
      expect(configReads(f)).toHaveLength(1);
      expect(f.server.requests.filter((r) => r.method !== "GET")).toEqual([]);
    },
  );

  it("rechecks a redirected write before the second hop", async () => {
    let redirected = false;
    const destination = `${CLOUD_REPO}/pullrequests/42/comments/redirected`;
    const f = useHosted({
      override: (req) => {
        if (redirected && req.path === live) return moved();
        if (req.method === "POST" && req.path.endsWith("/comments")) {
          redirected = true;
          return new Response(null, {
            status: 307,
            headers: { location: destination },
          });
        }
      },
    });
    expect((await prepare(deps)).reason).toBe("head-moved");
    expect(redirected).toBe(true);
    expect(f.server.requests.some((req) => req.path === destination)).toBe(
      false,
    );
  });

  describe.skipIf(process.platform !== "linux")("hosted shell", () => {
    it("recovers an opened review after SIGTERM following the pending assignment", async () => {
      const f = useHosted();
      const prepared = await prepare(deps);
      expect(statuses(f)).toEqual(["INPROGRESS"]);
      const checkout = path.join(tmp, "checkout");
      expect(Bun.spawnSync(["git", "init", "-q", checkout]).exitCode).toBe(0);
      const script = path.resolve(
        import.meta.dir,
        "../../bitbucket/run-review.sh",
      );
      const env = {
        ...process.env,
        RUNNER_TEMP: tmp,
        HOME: tmp,
        SESSION_FACTORY_DIR: path.join(tmp, "session"),
        SESSION_USER: "",
        PATH: `${path.dirname(process.execPath)}:${process.env.PATH}`,
      };
      // Replay the real prepare result, then signal Bash during the first
      // successful command after it records the pending state.
      await fs.writeFile(
        path.join(tmp, "opened.json"),
        JSON.stringify(prepared, null, 2),
      );
      await fs.writeFile(
        path.join(tmp, "bun"),
        `#!/bin/bash
[[ "$1" == install ]] && exit 0
cp "$RUNNER_TEMP/opened.json" "$DROID_STATE_FILE"
`,
        { mode: 0o755 },
      );
      await fs.writeFile(
        path.join(tmp, "grep"),
        `#!/bin/bash
if [[ "$2" == *shouldRunReview* ]]; then
  kill -TERM "$PPID"
  exit 0
fi
exec /usr/bin/grep "$@"
`,
        { mode: 0o755 },
      );
      const before = Bun.spawnSync(["bash", script, "before"], {
        cwd: checkout,
        stderr: "pipe",
        env: { ...env, PATH: `${tmp}:/usr/bin:/bin` },
      });
      expect(before.signalCode, before.stderr.toString()).toBe("SIGTERM");
      const after = Bun.spawn(["bash", script, "after"], {
        cwd: checkout,
        env,
        stdout: "ignore",
        stderr: "pipe",
      });
      const stderr = await new Response(after.stderr).text();
      expect(await after.exited, stderr).toBe(1);
      expect(stderr).not.toContain("could not close the review");
      expect(
        f.comments.find((c) => c.id === prepared.trackingCommentId)?.body,
      ).toContain("Droid encountered an error");
      expect(statuses(f)).toEqual(["INPROGRESS", "FAILED"]);
      expect(existsSync(path.join(tmp, "bitbucket-review", "closed"))).toBe(
        true,
      );
    });

    it.each([
      "valid",
      "moved",
      "moved without save",
      "unreadable without save",
      "pending",
      "missing settings",
      "missing",
      "different",
      "broken",
      "missing state",
      "malformed state",
      "incomplete state",
      "invalid validator",
      "malformed severity",
      "missing validated",
      "missing candidates",
      "malformed candidates",
    ])("runs hosted after with %s evidence", async (kind) => {
      const f = useHosted();
      const prepared = await prepare(deps);
      const dir = path.join(tmp, "bitbucket-review");
      await fs.mkdir(dir);
      await fs.writeFile(path.join(dir, "state"), "");
      await fs.writeFile(
        path.join(dir, "prepare-state.json"),
        JSON.stringify(prepared),
      );
      await fs.copyFile(
        path.join(tmp, "resolved-env.sh"),
        path.join(dir, "resolved-env.sh"),
      );
      const damagedState = kind.endsWith(" state");
      const posting =
        !damagedState && !["missing", "different", "broken"].includes(kind);
      if (posting) {
        const prompts = path.join(tmp, "droid-prompts");
        await fs.mkdir(prompts);
        await writeValidated(
          kind === "malformed severity"
            ? [
                {
                  status: "approved",
                  comment: {
                    ...VALIDATED[0]!.comment,
                    severity: { toString: null },
                  },
                },
              ]
            : kind === "invalid validator"
              ? [VALIDATED[0], {}]
              : [],
        );
        for (const file of [
          "review_candidates.json",
          "review_validated.json",
        ]) {
          if (kind === "missing validated" && file === "review_validated.json")
            continue;
          if (
            kind === "missing candidates" &&
            file === "review_candidates.json"
          )
            continue;
          await fs.copyFile(path.join(tmp, file), path.join(prompts, file));
        }
        if (kind === "malformed candidates")
          await fs.writeFile(path.join(prompts, "review_candidates.json"), "{");
      } else {
        await postEmptyReview();
        const result = JSON.parse(await fs.readFile(results(), "utf8"));
        await fs.writeFile(
          path.join(dir, "review_post_results.json"),
          damagedState
            ? JSON.stringify(result)
            : kind === "broken"
              ? "{"
              : JSON.stringify({
                  ...result,
                  headSha: kind === "missing" ? undefined : "b".repeat(40),
                }),
        );
      }
      const stateFile = path.join(dir, "prepare-state.json");
      if (kind === "missing settings")
        await fs.writeFile(
          stateFile,
          JSON.stringify({ ...prepared, reviewConfig: undefined }),
        );
      const stopped = kind.startsWith("moved") || kind.startsWith("unreadable");
      if (stopped)
        f.override = (req) => {
          if (req.path !== live) return;
          if (kind.endsWith("without save")) chmodSync(dir, 0o555);
          return kind.startsWith("moved") ? moved() : json({}, 403);
        };
      if (kind === "missing state") await fs.unlink(stateFile);
      if (kind === "malformed state") await fs.writeFile(stateFile, "{");
      if (kind === "incomplete state") await fs.writeFile(stateFile, "{}");
      const before = f.server.requests.length;
      const after = () =>
        Bun.spawn(
          [
            "bash",
            path.resolve(import.meta.dir, "../../bitbucket/run-review.sh"),
            "after",
          ],
          {
            env: {
              ...process.env,
              RUNNER_TEMP: tmp,
              VALIDATE_RESULT: "succeeded",
              HOME: tmp,
              SESSION_USER: "",
              PATH: `${path.dirname(process.execPath)}:${process.env.PATH}`,
            },
            stdout: "ignore",
            stderr: "pipe",
          },
        );
      if (kind === "pending")
        await fs.mkdir(path.join(dir, "publication-pending"));
      const proc = after();
      if (kind === "pending") {
        expect(await proc.exited).toBe(1);
        expect(f.server.requests).toHaveLength(before);
        return;
      }
      if (kind === "valid") {
        expect(await proc.exited).toBe(0);
        expect(statuses(f)).toEqual(["INPROGRESS", "SUCCESSFUL"]);
        expect(existsSync(path.join(dir, "closed"))).toBe(true);
        return;
      }
      if (stopped) {
        const expected = kind === "moved" ? 0 : 1;
        const exit = await proc.exited;
        if (kind.endsWith("without save")) {
          await fs.chmod(dir, 0o755);
          expect(JSON.parse(await fs.readFile(stateFile, "utf8"))).toEqual(
            JSON.parse(JSON.stringify(prepared)),
          );
        }
        expect(exit).toBe(expected);
        expect(existsSync(path.join(dir, "review_post_results.json"))).toBe(
          false,
        );
        f.override = undefined;
        const count = f.server.requests.length;
        const retry = await after().exited;
        expect(f.server.requests).toHaveLength(count);
        expect(retry).toBe(expected);
        expect(f.server.requests.slice(before).map((r) => r.method)).toEqual([
          "GET",
        ]);
        return;
      }
      expect(await proc.exited).toBe(1);
      expect(await new Response(proc.stderr).text()).toContain(
        kind === "missing settings"
          ? "incomplete hosted"
          : posting
            ? "bitbucket-post-review failed: invalid hosted validator output."
            : "bitbucket-update-comment-link failed:",
      );
      expect(existsSync(path.join(dir, "closed"))).toBe(false);
      expect(f.server.requests).toHaveLength(before);
      if (damagedState) {
        await fs.writeFile(stateFile, JSON.stringify(prepared));
        expect(await after().exited).toBe(0);
        expect(existsSync(path.join(dir, "closed"))).toBe(true);
        expect(statuses(f)).toEqual(["INPROGRESS", "SUCCESSFUL"]);
        expect(reqs(f, "POST", "/comments")).toHaveLength(1);
      }
    });
  });
  it.each(["wrong PR", "unresolved", "missing"])(
    "fails on unreadable live head: %s",
    async (kind) => {
      const f = useHosted();
      await prepare(deps);
      await postEmptyReview();
      f.override = (req) => {
        if (kind === "unresolved")
          return req.path.includes("/commits") ||
            req.path.endsWith("/commit/abcdef123456")
            ? notFound()
            : undefined;
        if (req.path !== live) return;
        if (kind === "wrong PR")
          return json({ id: 43, source: { commit: { hash: FULL_SHA } } });
        return json({ id: 42 });
      };
      await expect(updateComment(deps)).rejects.toThrow();
      expect(statuses(f)).toEqual(["INPROGRESS"]);
      expect(reqs(f, "PUT", "/comments")).toHaveLength(0);
    },
  );

  it("does not retry an unreadable head as a general finding or a failed status", async () => {
    const f = useHosted();
    await prepare(deps);
    await writeValidated([VALIDATED[0]]);
    f.override = (req) => (req.path === live ? json({}, 403) : undefined);
    await expect(postReview(deps)).rejects.toThrow(/head/);
    f.override = undefined;
    process.env.DROID_SUCCESS = "false";
    await updateComment(deps);
    expect(reqs(f, "POST", "/comments")).toHaveLength(1);
    expect(statuses(f)).toEqual(["INPROGRESS"]);
  });

  it.each(["MERGED", "DECLINED"])(
    "skips before opening tracking if the PR becomes %s",
    async (state) => {
      let reads = 0;
      const f = useHosted({
        override: (req) => {
          if (req.path === live && ++reads > 1)
            return json({
              id: 42,
              state,
              source: { commit: { hash: FULL_SHA } },
            });
        },
      });
      expect((await prepare(deps)).shouldRunReview).toBe(false);
      expect(reqs(f, "POST", "/comments")).toHaveLength(0);
      expect(statuses(f)).toEqual([]);
    },
  );

  it.each(["current", "moved", "unreadable", "MERGED", "DECLINED"])(
    "checks the hosted head after fetch without reopening the review: %s",
    async (kind) => {
      const f = useHosted({
        override: (req) => {
          if (req.path !== live) return;
          if (kind === "moved") return moved();
          if (kind === "unreadable") return json({}, 403);
          if (kind === "MERGED" || kind === "DECLINED")
            return json({
              id: 42,
              state: kind,
              source: { commit: { hash: FULL_SHA } },
            });
        },
      });
      const proc = Bun.spawn(
        [
          process.execPath,
          "run",
          path.resolve(
            import.meta.dir,
            "../../src/entrypoints/bitbucket-prepare.ts",
          ),
          "--check-head",
        ],
        { env: { ...process.env }, stdout: "ignore", stderr: "inherit" },
      );
      expect(await proc.exited).toBe(
        kind === "current" ? 0 : kind === "unreadable" ? 1 : 78,
      );
      expect(
        f.server.requests.filter((r) => r.path === live && r.method === "GET"),
      ).toHaveLength(1);
      expect(reqs(f, "GET", "/pullrequests/42/commits")).toHaveLength(
        kind === "current" ? 1 : 0,
      );
      expect(reqs(f, "POST", "/comments")).toHaveLength(0);
      expect(reqs(f, "POST", "/statuses/build")).toHaveLength(0);
    },
  );

  it.each([
    ["null", null],
    ["invalid fixed", { status: "fixed" }],
    ["fixed", { status: "fixed", id: "x", evidence: "done" }],
    ["empty", {}],
    ["unknown", { status: "unknown" }],
  ] as const)(
    "rejects an unanswered %s validator slot before posting",
    async (_, entry) => {
      const f = useHosted();
      await prepare(deps);
      await writeValidated([VALIDATED[0], entry]);
      await expect(postReview(deps)).rejects.toThrow(/candidate/);
      expect(reqs(f, "POST", "/comments")).toHaveLength(1);
    },
  );

  it.each(["matched", "omitted", "malformed", "mismatched"])(
    "checks rejected candidate commit: %s",
    async (kind) => {
      const f = useHosted();
      await prepare(deps);
      const commit_id =
        kind === "omitted"
          ? undefined
          : kind === "matched"
            ? FULL_SHA
            : kind === "malformed"
              ? "bad"
              : "e".repeat(40);
      await writeValidated([
        VALIDATED[0],
        {
          ...VALIDATED[3],
          candidate: { ...VALIDATED[3]!.candidate, commit_id },
        },
      ]);
      if (kind === "matched" || kind === "omitted") {
        await postReview(deps);
        expect(reqs(f, "POST", "/comments")).toHaveLength(2);
      } else {
        await expect(postReview(deps)).rejects.toBeInstanceOf(
          InvalidValidatedReviewError,
        );
        expect(reqs(f, "POST", "/comments")).toHaveLength(1);
      }
    },
  );

  it.each(["outside", "meta", "comment"])(
    "rejects invalid hosted evidence: %s",
    async (kind) => {
      const f = useHosted();
      await prepare(deps);
      const batch = [
        VALIDATED[0],
        {
          status: "approved",
          comment: {
            path: "src/app.ts",
            title: "Title",
            body: "Bad",
            line: kind === "outside" ? undefined : 3,
            commit_id: kind === "comment" ? null : undefined,
          },
        },
      ];
      await writeValidated(batch);
      if (kind === "meta")
        await fs.writeFile(
          path.join(tmp, "review_validated.json"),
          JSON.stringify({ results: batch, meta: { headSha: "bad" } }),
        );
      await expect(postReview(deps)).rejects.toThrow(
        kind === "outside" ? /outside-diff/ : /prepared head/,
      );
      expect(reqs(f, "POST", "/comments")).toHaveLength(1);
    },
  );

  it("rejects mixed usable and unusable approvals before any finding write", async () => {
    const f = useHosted();
    await prepare(deps);
    await writeValidated([
      VALIDATED[0],
      { status: "approved", comment: { path: "src/app.ts", line: 3 } },
    ]);
    await expect(postReview(deps)).rejects.toThrow(
      /no usable path, body or line/,
    );
    expect(reqs(f, "POST", "/comments")).toHaveLength(1);
  });

  it.each(["wrong head", "missing answer", "extra answer"])(
    "rejects a validator mismatch: %s",
    async (kind) => {
      const f = useHosted();
      await prepare(deps);
      await writeValidated([VALIDATED[0]]);
      await fs.writeFile(
        path.join(tmp, "review_validated.json"),
        JSON.stringify({
          meta: { headSha: kind === "wrong head" ? "e".repeat(40) : FULL_SHA },
          results:
            kind === "wrong head"
              ? [VALIDATED[0]]
              : kind === "missing answer"
                ? []
                : [VALIDATED[0], VALIDATED[0]],
        }),
      );
      await expect(postReview(deps)).rejects.toThrow(/head|candidate/);
      expect(reqs(f, "POST", "/comments")).toHaveLength(1);
      expect(existsSync(results())).toBe(false);
    },
  );

  it("checks the right PR when two reviews share a commit and status key", async () => {
    let movedFirst = false;
    const f = useHosted({
      override: (req) => {
        if (req.path === live && movedFirst) return moved();
        if (req.path === `${CLOUD_REPO}/pullrequests/43`) {
          return json({
            id: 43,
            state: "OPEN",
            source: {
              branch: { name: "feature/c" },
              commit: { hash: FULL_SHA },
            },
            destination: {
              branch: { name: "main" },
              commit: { hash: FULL_BASE_SHA },
            },
          });
        }
        if (req.path.endsWith("/pullrequests/43/diff"))
          return new Response(APP_TS_DIFF);
        if (req.path.includes("/pullrequests/43/comments")) {
          if (req.method === "GET") return json({ values: [] });
          return json({
            id: 5000,
            content: req.body.content,
            user: { uuid: `{${BOT}}` },
          });
        }
      },
    });
    const first = await prepare(deps);
    process.env.BITBUCKET_PR_ID = "43";
    await prepare(deps);
    await postEmptyReview();
    movedFirst = true;
    await updateComment(deps);
    process.env.BITBUCKET_PR_ID = "42";
    await fs.writeFile(stateFilePath(), JSON.stringify(first));
    process.env.DROID_SUCCESS = "false";
    await updateComment(deps);
    expect(statuses(f)).toEqual(["INPROGRESS", "INPROGRESS", "SUCCESSFUL"]);
    expect(reqs(f, "PUT", "/pullrequests/42/comments")).toHaveLength(0);
  });

  it("permits two same-head comment runs to finish in reverse order but not after a push", async () => {
    const f = useHosted({ env: { DROID_TRIGGER_COMMENT_ID: "1" } });
    const first = await prepare(deps);
    process.env.DROID_TRIGGER_COMMENT_ID = "2";
    process.env.BITBUCKET_RUN_ID = "run-2";
    await prepare(deps);
    await postEmptyReview();
    await updateComment(deps);
    process.env.DROID_TRIGGER_COMMENT_ID = "1";
    process.env.BITBUCKET_RUN_ID = "run-1";
    await fs.writeFile(stateFilePath(), JSON.stringify(first));
    process.env.DROID_SUCCESS = "false";
    await updateComment(deps);
    f.override = (req) => (req.path === live ? moved() : undefined);
    await updateComment(deps);
    expect(statuses(f)).toEqual([
      "INPROGRESS",
      "INPROGRESS",
      "SUCCESSFUL",
      "FAILED",
    ]);
  });

  it.each(["tracking", "pending"])(
    "checks again on throttled %s",
    async (phase) => {
      let changed = false;
      const f = useHosted({
        override: (req) => {
          if (changed && req.path === live) return moved();
          if (
            !changed &&
            req.method === "POST" &&
            req.path.endsWith(
              phase === "tracking" ? "/comments" : "/statuses/build",
            )
          ) {
            changed = true;
            return json({}, 429);
          }
        },
      });
      expect(await prepare(deps)).toMatchObject({
        shouldRunReview: false,
        reason: "head-moved",
      });
      expect(reqs(f, "POST", "/comments")).toHaveLength(1);
      expect(statuses(f)).toEqual(phase === "tracking" ? [] : ["INPROGRESS"]);
    },
  );

  it.each(["second finding", "fallback", "retry", "empty batch"])(
    "stops on movement before %s even if the head returns",
    async (kind) => {
      const f = useHosted();
      await prepare(deps);
      await writeValidated(
        kind === "empty batch" ? [] : [VALIDATED[0], VALIDATED[0]],
      );
      let changed = kind === "empty batch";
      f.override = (req) => {
        if (changed && req.path === live) return moved();
        if (
          !changed &&
          req.method === "POST" &&
          req.path.endsWith("/comments")
        ) {
          changed = true;
          if (kind !== "second finding")
            return json({}, kind === "retry" ? 429 : 400);
        }
      };
      await postReview(deps);
      f.override = undefined;
      await updateComment(deps);
      expect(statuses(f)).toEqual(["INPROGRESS"]);
      expect(reqs(f, "POST", "/comments")).toHaveLength(
        kind === "empty batch" ? 1 : 2,
      );
      expect(existsSync(results())).toBe(false);
    },
  );

  it("records the posted head and closes a current run without another identity probe", async () => {
    const f = useHosted();
    await prepare(deps);
    await writeValidated([VALIDATED[0]]);
    await postReview(deps);
    await updateComment(deps);
    expect(statuses(f)).toEqual(["INPROGRESS", "SUCCESSFUL"]);
    expect(reqs(f, "GET", "/2.0/user")).toHaveLength(1);
    expect(JSON.parse(await fs.readFile(results(), "utf8")).headSha).toBe(
      FULL_SHA,
    );
  });
});

async function postEmptyReview() {
  await writeValidated([]);
  await postReview(deps);
}

describe("Bitbucket hosted review steps", () => {
  it.each(["hosted", "pipeline"])(
    "leaves settings setup to the correct owner in a %s run",
    async (mode) => {
      if (mode === "hosted") useHosted();
      else useCloud();
      const settings = '{"theme":"dark"}';
      process.env.DROID_SETTINGS = settings;
      const calls: (string | undefined)[] = [];
      const state = await prepare({
        ...deps,
        setupSettings: async (input) => {
          calls.push(input);
        },
      });
      expect(state.shouldRunReview).toBe(true);
      expect(calls).toEqual(mode === "hosted" ? [] : [settings]);
    },
  );

  it("reviews with the hosted status key, name and link, and no CI variables", async () => {
    const f = useHosted();
    const state = await prepare(deps);
    expect(state).toMatchObject({
      shouldRunReview: true,
      prId: 42,
      headSha: FULL_SHA,
      buildStatus: true,
    });
    const status = reqs(f, "POST", "/statuses/build");
    expect(
      status.map((r) => [
        r.path,
        r.body.state,
        r.body.key,
        r.body.name,
        r.body.url,
      ]),
    ).toEqual([
      [
        `${CLOUD_REPO}/commit/${FULL_SHA}/statuses/build`,
        "INPROGRESS",
        HOSTED_KEY,
        "Droid Review",
        "https://app.factory.ai/automations/a1",
      ],
    ]);
    // Prepare reuses the diff it fetched for the head check.
    expect(reqs(f, "GET", "/pullrequests/42/diff")).toHaveLength(1);
    const shim = await fs.readFile(path.join(tmp, "resolved-env.sh"), "utf8");
    expect(shim).toContain("export DROID_PR_SOURCE_BRANCH='feature/c'");
    expect(shim).toContain("export DROID_PR_SOURCE_REPO='acme/web-app'");
  });

  it("posts FAILED under the hosted key when a run fails after INPROGRESS", async () => {
    const f = useHosted();
    await prepare(deps);
    process.env.DROID_SUCCESS = "false";
    await writeErrorFile("The review session failed.");
    await updateComment({ retryDelayMs: 0 });
    const status = reqs(f, "POST", "/statuses/build");
    expect(status.map((r) => [r.body.state, r.body.key, r.body.name])).toEqual([
      ["INPROGRESS", HOSTED_KEY, "Droid Review"],
      ["FAILED", HOSTED_KEY, "Droid Review"],
    ]);
  });

  it("explains a failure code the caller passed and recommends a comment, not a pipeline", async () => {
    const f = useHosted();
    await prepare(deps);
    process.env.DROID_SUCCESS = "false";
    process.env.DROID_ERROR_CODE = "usage_limit";
    await writeErrorFile("The review session failed.");

    await updateComment({ retryDelayMs: 0 });

    const body = f.comments[0]!.body;
    expect(body).toContain(
      "A rate limit or usage quota stopped this review. Check your quota or wait for the limit to reset, then comment `@droid review` to retry.",
    );
    expect(body).not.toContain("pipeline");
  });

  it("skips a pull request that moved on from the event's head, before any status or comment", async () => {
    const f = useHosted({ env: { BITBUCKET_COMMIT: "f".repeat(40) } });
    expect(await prepare(deps)).toMatchObject({
      shouldRunReview: false,
      reason: "head-moved",
      trackingCommentId: null,
    });
    expect(reqs(f, "POST", "/statuses/build")).toHaveLength(0);
    expect(reqs(f, "POST", "/comments")).toHaveLength(0);
  });

  it("skips an automatic run on a draft with no status, after reading the file", async () => {
    const f = useHosted({ draft: true });
    expect(await prepare(deps)).toMatchObject({
      shouldRunReview: false,
      reason: "draft",
    });
    expect(configReads(f).length).toBeGreaterThan(0);
    expect(reqs(f, "GET", "/commit/0123456789ab")).toHaveLength(0);
    expect(reqs(f, "POST", "/statuses/build")).toHaveLength(0);
    expect(reqs(f, "POST", "/comments")).toHaveLength(0);
  });

  it("reviews a draft when the file sets review_drafts", async () => {
    useHosted({ draft: true, reviewYaml: "review_drafts: true\n" });
    expect(await prepare(deps)).toMatchObject({
      shouldRunReview: true,
      baseSha: FULL_BASE_SHA,
    });
  });

  it("reviews a draft for a @droid review comment", async () => {
    useHosted({ draft: true, env: { DROID_TRIGGER_COMMENT_ID: "555" } });
    expect(await prepare(deps)).toMatchObject({ shouldRunReview: true });
  });

  it("with automatic review off, skips an automatic run and reviews a comment run", async () => {
    const automatic = useHosted({ env: { AUTOMATIC_REVIEW: "false" } });
    expect(await prepare(deps)).toMatchObject({
      shouldRunReview: false,
      reason: "automatic-review-disabled",
    });
    expect(reqs(automatic, "POST", "/statuses/build")).toHaveLength(0);
    expect(reqs(automatic, "GET", "/commit/0123456789ab")).toHaveLength(0);
    automatic.server.stop();

    useHosted({
      env: { AUTOMATIC_REVIEW: "false", DROID_TRIGGER_COMMENT_ID: "555" },
    });
    expect(await prepare(deps)).toMatchObject({ shouldRunReview: true });
  });

  it("lets the target branch's file turn automatic review off, but not a comment run", async () => {
    const automatic = useHosted({ reviewYaml: "automatic_review: false\n" });
    expect(await prepare(deps)).toMatchObject({
      shouldRunReview: false,
      reason: "automatic-review-disabled",
    });
    expect(reqs(automatic, "POST", "/statuses/build")).toHaveLength(0);
    automatic.server.stop();

    useHosted({
      reviewYaml: "automatic_review: false\n",
      env: { DROID_TRIGGER_COMMENT_ID: "555" },
    });
    expect(await prepare(deps)).toMatchObject({ shouldRunReview: true });
  });

  it("keeps both CI skips, and reads no file, whatever the hosted variables say", async () => {
    const draft = useCloud({ draft: true });
    process.env.DROID_TRIGGER_COMMENT_ID = "555";
    process.env.DROID_BOT_LOGIN = BOT;
    expect(await prepare(deps)).toMatchObject({ reason: "draft" });
    expect(configReads(draft)).toHaveLength(0);
    draft.server.stop();

    useCloud();
    process.env.AUTOMATIC_REVIEW = "false";
    expect(await prepare(deps)).toMatchObject({
      reason: "automatic-review-disabled",
    });
  });

  it.each([
    [
      "an oversized file",
      "x".repeat(64 * 1024 + 1),
      undefined,
      "exceeds 64 KiB",
    ],
    ["an invalid file", "review_depth: thorough\n", undefined, "review_depth"],
    [
      "a symlink",
      "../secrets\n",
      { type: "commit_file", attributes: ["link"] },
      "symlink",
    ],
    [
      "a submodule",
      "",
      { type: "commit_file", attributes: ["subrepository"] },
      "submodule",
    ],
    [
      "a directory",
      "",
      { type: "commit_directory", attributes: [] },
      "must be a regular file",
    ],
  ])(
    "fails on %s before the draft check, posting nothing",
    async (_, reviewYaml, meta, message) => {
      const f = useHosted({ draft: true, reviewYaml, meta });
      const error = await prepare(deps).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ReviewConfigError);
      expect((error as Error).message).toContain(message);
      expect(reqs(f, "POST", "/statuses/build")).toHaveLength(0);
      expect(reqs(f, "POST", "/comments")).toHaveLength(0);
    },
  );

  it("takes settings the automation leaves out from the file, at the target branch's commit", async () => {
    const f = useHosted({
      reviewYaml: "review_depth: shallow\nautomatic_security_review: true\n",
    });
    expect(await prepare(deps)).toMatchObject({
      securityReviewEnabled: true,
    });
    const shim = await fs.readFile(path.join(tmp, "resolved-env.sh"), "utf8");
    expect(shim).toContain("export RESOLVED_MODEL='openai-latest-fast'");
    expect(shim).toContain("export RESOLVED_REASONING_EFFORT=''");
    expect(reqs(f, "GET", CONFIG).map((r) => r.path)).toEqual([
      `${CONFIG}?format=meta`,
      CONFIG,
    ]);
  });

  it("lets a setting the automation sets win over the file", async () => {
    useHosted({
      reviewYaml: "review_depth: shallow\nautomatic_security_review: true\n",
      env: { REVIEW_DEPTH: "deep", AUTOMATIC_SECURITY_REVIEW: "false" },
    });
    expect(await prepare(deps)).toMatchObject({
      securityReviewEnabled: false,
    });
    const shim = await fs.readFile(path.join(tmp, "resolved-env.sh"), "utf8");
    expect(shim).toContain("export RESOLVED_MODEL='openai-latest-balanced'");
    expect(shim).toContain("export RESOLVED_REASONING_EFFORT='medium'");
  });

  it("uses the defaults without a file", async () => {
    useHosted();
    expect(await prepare(deps)).toMatchObject({
      shouldRunReview: true,
      securityReviewEnabled: false,
    });
    const shim = await fs.readFile(path.join(tmp, "resolved-env.sh"), "utf8");
    expect(shim).toContain("export RESOLVED_MODEL='openai-latest-balanced'");
    expect(shim).toContain("export RESOLVED_REASONING_EFFORT='medium'");
  });

  it("finds its tracking comment by DROID_BOT_LOGIN when the token cannot say who it is", async () => {
    const f = useHosted({
      identityUnknown: true,
      comments: [
        { id: 7, body: `${BITBUCKET_TRACKING_MARKER}\nold`, parentId: null },
      ],
      env: { DROID_BOT_LOGIN: BOT },
    });
    expect(await prepare(deps)).toMatchObject({ trackingCommentId: 7 });
    expect(reqs(f, "POST", "/pullrequests/42/comments")).toHaveLength(0);
    expect(reqs(f, "PUT", "/pullrequests/42/comments/7")).toHaveLength(1);
  });

  it("takes its identity from DROID_BOT_LOGIN without asking the server", async () => {
    const f = useHosted({
      comments: [
        { id: 7, body: `${BITBUCKET_TRACKING_MARKER}\nold`, parentId: null },
      ],
      env: { DROID_BOT_LOGIN: BOT },
    });
    expect(await prepare(deps)).toMatchObject({ trackingCommentId: 7 });
    expect(f.server.requests.filter((r) => r.path.endsWith("/user"))).toEqual(
      [],
    );
  });

  it.each([
    ["keeps", "a CI run", false],
    ["drops", "a hosted run", true],
  ] as const)(
    "%s git configuration in the environment of %s's model probe",
    async (_, __, hosted) => {
      if (hosted) useHosted();
      else useCloud();
      // A stand-in droid that records the git configuration it was given.
      const bin = path.join(tmp, "bin");
      const log = path.join(tmp, "droid-env.log");
      await fs.mkdir(bin);
      await fs.writeFile(
        path.join(bin, "droid"),
        `#!/bin/sh\n{ echo probe; test ! -f .factory/mcp.json || echo project; env | grep -E '^GIT_CONFIG_(COUNT|KEY_0|VALUE_0)='; } >> '${log}'\nexit 0\n`,
        { mode: 0o755 },
      );
      Object.assign(process.env, {
        REVIEW_MODEL: "openai-latest-premium",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.extraheader",
        GIT_CONFIG_VALUE_0: "Authorization: Bearer x",
      });
      const savedPath = process.env.PATH;
      process.env.PATH = `${bin}${path.delimiter}${savedPath}`;
      const cwd = process.cwd();
      const clone = path.join(tmp, "clone");
      await fs.mkdir(path.join(clone, ".factory"), { recursive: true });
      await fs.writeFile(path.join(clone, ".factory/mcp.json"), "{}");
      process.chdir(clone);
      try {
        await prepare({ setupSettings: async () => {}, retryDelayMs: 0 });
      } finally {
        process.chdir(cwd);
        process.env.PATH = savedPath;
      }
      const lines = (await fs.readFile(log, "utf8")).trim().split("\n");
      expect(lines[0]).toBe("probe");
      expect(lines.slice(1).sort()).toEqual(
        hosted
          ? []
          : [
              "GIT_CONFIG_COUNT=1",
              "GIT_CONFIG_KEY_0=http.extraheader",
              "GIT_CONFIG_VALUE_0=Authorization: Bearer x",
              "project",
            ],
      );
    },
  );

  it("posts no build status on a fork with FACTORY_SKIP_FORK_STATUS, but still comments", async () => {
    const f = useHosted({
      sourceRepo: "fork-ws/web-app",
      env: { FACTORY_SKIP_FORK_STATUS: "true" },
    });
    expect(await prepare(deps)).toMatchObject({
      shouldRunReview: true,
      buildStatus: false,
    });
    const shim = await fs.readFile(path.join(tmp, "resolved-env.sh"), "utf8");
    expect(shim).toContain("export DROID_PR_SOURCE_REPO='fork-ws/web-app'");
    process.env.DROID_SUCCESS = "false";
    await updateComment({ retryDelayMs: 0 });
    expect(reqs(f, "POST", "/statuses/build")).toHaveLength(0);
    expect(reqs(f, "POST", "/pullrequests/42/comments")).toHaveLength(1);
  });

  it("posts a fork's build status without FACTORY_SKIP_FORK_STATUS", async () => {
    const f = useHosted({ sourceRepo: "fork-ws/web-app" });
    expect(await prepare(deps)).toMatchObject({ buildStatus: true });
    expect(reqs(f, "POST", "/statuses/build")).toHaveLength(1);
  });

  it("posts from the diff and validated copies the caller names", async () => {
    const f = useHosted();
    const state = await prepare(deps);
    // What the session could leave at the paths the state names.
    await fs.writeFile(state.diffPath!, "");
    const own = path.join(tmp, "own");
    await fs.mkdir(own);
    await fs.writeFile(path.join(own, "pr.diff"), APP_TS_DIFF);
    await fs.writeFile(
      path.join(own, "validated.json"),
      JSON.stringify({
        version: 1,
        results: [VALIDATED[0]],
        reviewSummary: { status: "approved", body: "One issue." },
      }),
    );
    process.env.REVIEW_DIFF_PATH = path.join(own, "pr.diff");
    process.env.REVIEW_CANDIDATES_PATH = path.join(own, "candidates.json");
    await fs.writeFile(
      process.env.REVIEW_CANDIDATES_PATH,
      JSON.stringify({ comments: [{}] }),
    );
    process.env.REVIEW_VALIDATED_PATH = path.join(own, "validated.json");
    await postReview({ retryDelayMs: 0 });
    const inline = reqs(f, "POST", "/pullrequests/42/comments").filter(
      (r) => r.body.inline,
    );
    expect(inline.map((r) => r.body.inline)).toEqual([
      { path: "src/app.ts", to: 3 },
    ]);
  });

  it("skips a pull request that moved on while its diff was fetched, before any status or comment", async () => {
    let diffServed = false;
    const f = useHosted({
      override: (req) => {
        if (req.path === `${CLOUD_REPO}/pullrequests/42/diff`) {
          diffServed = true;
          return undefined;
        }
        if (req.path === `${CLOUD_REPO}/pullrequests/42` && diffServed) {
          return json({
            id: 42,
            title: "Add c",
            state: "OPEN",
            source: {
              branch: { name: "feature/c" },
              commit: { hash: "fedcba987654" },
            },
            destination: {
              branch: { name: "main" },
              commit: { hash: "0123456789ab" },
            },
          });
        }
        return undefined;
      },
    });
    expect(await prepare(deps)).toMatchObject({
      shouldRunReview: false,
      reason: "head-moved",
      trackingCommentId: null,
    });
    expect(reqs(f, "GET", "/pullrequests/42/diff")).toHaveLength(1);
    expect(reqs(f, "POST", "/statuses/build")).toHaveLength(0);
    expect(reqs(f, "POST", "/comments")).toHaveLength(0);
    await expect(
      fs.readFile(path.join(tmp, "droid-prompt.txt")),
    ).rejects.toThrow();
  });

  it("names the source branch as refname on both of its build statuses", async () => {
    const f = useHosted();
    await prepare(deps);
    process.env.DROID_SUCCESS = "false";
    await updateComment({ retryDelayMs: 0 });
    expect(
      reqs(f, "POST", "/statuses/build").map((r) => [
        r.body.state,
        r.body.refname,
      ]),
    ).toEqual([
      ["INPROGRESS", "feature/c"],
      ["FAILED", "feature/c"],
    ]);
  });

  it.each([500, 403])(
    "still closes the review, with a warning, when the final build status is refused with %d",
    async (status) => {
      let statusDown = false;
      const f = useHosted({
        override: (req) =>
          statusDown && req.path.endsWith("/statuses/build")
            ? json({ error: { message: "refused" } }, status)
            : undefined,
      });
      await prepare(deps);
      await postEmptyReview();
      statusDown = true;
      const commentWrites = reqs(f, "PUT", "/comments/").length;
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        await updateComment({ retryDelayMs: 0 });
        expect(warn.mock.calls.flat().join("\n")).toContain(
          `build status: Bitbucket API ${status}`,
        );
      } finally {
        warn.mockRestore();
      }
      expect(reqs(f, "PUT", "/comments/").length).toBeGreaterThan(
        commentWrites,
      );
    },
  );

  it("still prepares the review when its INPROGRESS status cannot be posted", async () => {
    const f = useHosted({
      override: (req) =>
        req.path.endsWith("/statuses/build")
          ? json({ error: { message: "down" } }, 500)
          : undefined,
    });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await prepare(deps)).toMatchObject({ shouldRunReview: true });
    } finally {
      warn.mockRestore();
    }
    expect(reqs(f, "POST", "/statuses/build").length).toBeGreaterThan(0);
  });

  it("keeps a CI run's build status best-effort, with no refname", async () => {
    let statusDown = false;
    const f = useCloud({
      override: (req) =>
        statusDown && req.path.endsWith("/statuses/build")
          ? json({ error: { message: "down" } }, 500)
          : undefined,
    });
    process.env.BUILD_STATUS = "true";
    await prepare(deps);
    expect(reqs(f, "POST", "/statuses/build")[0]!.body).not.toHaveProperty(
      "refname",
    );
    statusDown = true;
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await updateComment({ retryDelayMs: 0 });
    } finally {
      warn.mockRestore();
    }
  });

  it.each(["docs/a b/file", "docs/a\u2028b", "docs/a\u2029b"])(
    "filters CRLF mode changes by the whole name %s",
    async (name) => {
      useHosted({
        reviewYaml: `review_ignore_paths: ['${name}']\n`,
        override: (req) =>
          req.path.endsWith("/diff")
            ? new Response(
                `diff --git a/${name} b/${name}\r\nold mode 100644\r\nnew mode 100755\r\n`,
              )
            : undefined,
      });
      expect((await prepare(deps)).reason).toBe("all-files-ignored");
    },
  );

  it("does not treat a literal backslash as a directory separator", async () => {
    useHosted({
      reviewYaml: "review_ignore_paths: ['docs/**']\n",
      override: (req) =>
        req.path.endsWith("/diff")
          ? new Response(
              'diff --git "a/docs\\\\file" "b/docs\\\\file"\nold mode 100644\nnew mode 100755\n',
            )
          : undefined,
    });
    expect((await prepare(deps)).shouldRunReview).toBe(true);
  });

  it("skips an ignored-only diff before setup, tracking or checkout", async () => {
    const f = useHosted({ reviewYaml: "review_ignore_paths: ['src/**']\n" });
    let setup = false;
    const state = await prepare({
      ...deps,
      setupSettings: async () => {
        setup = true;
      },
    });
    expect(state).toMatchObject({
      shouldRunReview: false,
      reason: "all-files-ignored",
    });
    expect(setup).toBe(false);
    expect(reqs(f, "GET", "/commit/0123456789ab")).toHaveLength(0);
    expect(reqs(f, "GET", "/comments")).toHaveLength(0);
    expect(reqs(f, "POST", "/comments")).toHaveLength(0);
    expect(reqs(f, "POST", "/statuses/build")).toHaveLength(0);
    expect(existsSync(path.join(tmp, "resolved-env.sh"))).toBe(false);
  });

  it("keeps expanded settings out of the child process environment", async () => {
    useHosted({
      reviewYaml: `review_auto_triggers:\n${Array.from(
        { length: 10 },
        (_, i) =>
          `  - &trigger${i} ${"界".repeat(500)}\n${`  - *trigger${i}\n`.repeat(9)}`,
      ).join("")}`,
    });
    const state = await prepare(deps);
    expect(
      Buffer.byteLength(JSON.stringify(state.reviewConfig)),
    ).toBeGreaterThan(128 * 1024);
    const child = Bun.spawnSync([
      "/bin/bash",
      "-c",
      '. "$1" && exec /usr/bin/true',
      "test",
      path.join(tmp, "resolved-env.sh"),
    ]);
    expect(child.exitCode).toBe(0);
  });

  it("leaves files matching review_ignore_paths out of the diff, and hands the settings on", async () => {
    const docs = [
      "diff --git a/docs/a.md b/docs/a.md",
      "--- a/docs/a.md",
      "+++ b/docs/a.md",
      "@@ -1 +1 @@",
      "-old",
      "+new",
      "",
    ].join("\n");
    useHosted({
      reviewYaml:
        "review_ignore_paths: ['docs/**']\nreview_severity_threshold: P1\n",
      override: (req) =>
        req.path === `${CLOUD_REPO}/pullrequests/42/diff`
          ? new Response(APP_TS_DIFF + docs)
          : undefined,
    });
    const state = await prepare(deps);
    expect(await fs.readFile(state.diffPath!, "utf8")).toBe(APP_TS_DIFF);
    expect(state.reviewConfig).toMatchObject({
      review_ignore_paths: ["docs/**"],
      review_severity_threshold: "P1",
    });
  });

  it("posts only findings at the severity threshold and off ignored paths", async () => {
    const f = useHosted({
      reviewYaml:
        "review_ignore_paths: ['lib/**']\nreview_severity_threshold: P1\n",
    });
    await prepare(deps);
    await writeValidated([
      ...VALIDATED,
      {
        status: "approved",
        comment: {
          path: "lib/x.ts",
          line: 1,
          side: "RIGHT",
          body: "[P0] ignored",
        },
      },
    ]);
    process.env.REVIEW_VALIDATED_PATH = path.join(tmp, "review_validated.json");
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      await postReview({ retryDelayMs: 0 });
    } finally {
      log.mockRestore();
    }
    const posted = reqs(f, "POST", "/pullrequests/42/comments").map(
      (r) => r.body.content.raw as string,
    );
    expect(
      posted.filter((b) => !b.includes(BITBUCKET_TRACKING_MARKER)),
    ).toEqual([expect.stringContaining("c is unused")]);
  });

  it("applies security_severity_threshold only to findings that carry a security severity (the Bitbucket passes emit none today), and counts only what it posts", async () => {
    const f = useHosted({ reviewYaml: "security_severity_threshold: high\n" });
    await prepare(deps);
    const security = (severity: string) => ({
      status: "approved",
      comment: {
        path: "src/app.ts",
        line: 3,
        side: "RIGHT",
        title: `Token leak rated ${severity}`,
        body: `Token leak rated ${severity}`,
        severity: "P1",
        security: true,
        security_severity: severity,
      },
    });
    const legacy = security("medium");
    await writeValidated([
      security("high"),
      security("medium"),
      {
        ...legacy,
        comment: { ...legacy.comment, title: undefined, severity: undefined },
      },
    ]);
    process.env.REVIEW_VALIDATED_PATH = path.join(tmp, "review_validated.json");
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      await postReview({ retryDelayMs: 0 });
    } finally {
      log.mockRestore();
    }
    const posted = reqs(f, "POST", "/pullrequests/42/comments").map(
      (r) => r.body.content.raw as string,
    );
    expect(
      posted.filter((b) => !b.includes(BITBUCKET_TRACKING_MARKER)),
    ).toEqual([expect.stringContaining("Token leak rated high")]);
    const results = JSON.parse(
      await fs.readFile(path.join(tmp, "review_post_results.json"), "utf8"),
    );
    expect(results.approved).toBe(1);
  });

  it("still posts a legacy [P1] [security] finding, which has no security severity, at security_severity_threshold critical", async () => {
    const f = useHosted({
      reviewYaml: "security_severity_threshold: critical\n",
    });
    const state = await prepare(deps);
    expect(state.reviewConfig).toMatchObject({
      security_severity_threshold: "critical",
    });
    await writeValidated([
      {
        status: "approved",
        comment: {
          path: "src/app.ts",
          line: 3,
          side: "RIGHT",
          body: "[P1] [security] Token written to the log",
        },
      },
    ]);
    process.env.REVIEW_VALIDATED_PATH = path.join(tmp, "review_validated.json");
    await postReview({ retryDelayMs: 0 });
    const posted = reqs(f, "POST", "/pullrequests/42/comments")
      .map((r) => r.body.content.raw as string)
      .filter((b) => !b.includes(BITBUCKET_TRACKING_MARKER));
    expect(posted).toEqual([
      expect.stringContaining("Token written to the log"),
    ]);
  });

  it.each([
    ["an automatic run", {}],
    ["a comment run", { DROID_TRIGGER_COMMENT_ID: "555" }],
  ])("fails %s on a malformed AUTOMATIC_REVIEW", async (_, env) => {
    const f = useHosted({ env: { AUTOMATIC_REVIEW: "flase", ...env } });
    const error = await prepare(deps).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ReviewConfigError);
    expect((error as Error).message).toContain("automatic_review");
    expect(reqs(f, "POST", "/statuses/build")).toHaveLength(0);
  });

  it.each<Record<string, string>>([
    { BITBUCKET_VARIANT: "datacenter" },
    { BITBUCKET_SERVER_URL: "https://bb.example.com" },
  ])("refuses Data Center settings (%o) before any request", async (env) => {
    const f = useHosted({ env });
    await expect(prepare(deps)).rejects.toThrow("Bitbucket Cloud only");
    expect(f.server.requests).toHaveLength(0);
  });

  it("fails when the file is there but its contents cannot be read", async () => {
    const f = useHosted({ meta: { type: "commit_file", attributes: [] } });
    const error = await prepare(deps).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ReviewConfigError);
    expect((error as Error).message).toContain("could not be read");
    expect(reqs(f, "POST", "/statuses/build")).toHaveLength(0);
    expect(reqs(f, "POST", "/comments")).toHaveLength(0);
  });

  it("links the review to the REVIEW_JOB_URL after gives, in the comment and the status", async () => {
    const f = useHosted();
    await prepare(deps);
    process.env.REVIEW_JOB_URL = "https://app.factory.ai/sessions/s1";
    await postEmptyReview();
    await updateComment({ retryDelayMs: 0 });
    const status = reqs(f, "POST", "/statuses/build");
    expect(status.map((r) => r.body.url)).toEqual([
      "https://app.factory.ai/automations/a1",
      "https://app.factory.ai/sessions/s1",
    ]);
    expect(fake!.comments[0]!.body).toContain(
      "https://app.factory.ai/sessions/s1",
    );
  });
});

describe("writePrepareError", () => {
  it("writes nothing outside a hosted run", async () => {
    const file = path.join(tmp, "prepare-error");
    process.env.DROID_PREPARE_ERROR_FILE = file;
    await writePrepareError(new ReviewConfigError("bad"));
    expect(await fs.stat(file).catch(() => null)).toBeNull();
  });

  it("writes a message meant for users as is, and hides any other", async () => {
    const file = path.join(tmp, "prepare-error");
    process.env.BITBUCKET_HOSTED = "true";
    process.env.DROID_PREPARE_ERROR_FILE = file;
    for (const [error, expected] of [
      [new ReviewConfigError("bad"), "Invalid .factory/review.yaml: bad\n"],
      [
        new Error('Bitbucket API 500: {"token":"x"}'),
        "Preparing the review failed; see the run's log.\n",
      ],
    ] as const) {
      await writePrepareError(error);
      expect(await fs.readFile(file, "utf8")).toBe(expected);
    }
  });
});
