import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { GitlabClient } from "../../src/gitlab/api/client";
import {
  factoryFixRunId,
  gitlabVariable,
  hostedActorSkipReason,
  parseGitlabContext,
  parseHostedGitlabSettings,
} from "../../src/gitlab/context";
import { resolvePostTarget } from "../../src/gitlab/operations/post-target";
import { updateReviewStatus } from "../../src/gitlab/operations/review-ux";
import {
  dispatchGitlabCommand,
  type CommandExecution,
} from "../../src/gitlab/operations/commands";
import { resolveReviewUxConfig } from "../../src/core/review/config";
import { run as prepareRun } from "../../src/entrypoints/gitlab-prepare";
import { run as finalizeRun } from "../../src/entrypoints/gitlab-update-comment-link";
import { run as postRun } from "../../src/entrypoints/gitlab-post-review";
import { normalizeFinding } from "../../src/core/review/validated/finding";
import { DROID_TRACKING_MARKER } from "../../src/gitlab/operations/tracking-note";
import * as droidSettings from "../../base-action/src/setup-droid-settings";
import type { GitlabMr, GitlabNote } from "../../src/gitlab/types";
import {
  json,
  notFound,
  startFakeServer,
  type FakeServer,
} from "../bitbucket/fake-server";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const mr: GitlabMr = {
  id: 70,
  iid: 7,
  project_id: 42,
  title: "Restore connection retries",
  description: "Restore retries after disconnection.",
  state: "opened",
  author: { id: 5, username: "author" },
  source_branch: "feat/retry",
  target_branch: "main",
  source_project_id: 42,
  target_project_id: 42,
  draft: false,
  work_in_progress: false,
  diff_refs: { head_sha: HEAD, base_sha: BASE, start_sha: BASE },
  web_url: "https://gitlab.com/group/repo/-/merge_requests/7",
  created_at: "2026-10-28T00:00:00Z",
  updated_at: "2026-10-28T00:00:00Z",
};
const note = (id: number, body: string, author = 1): GitlabNote => ({
  id,
  body,
  type: null,
  author: { id: author, username: author === 1 ? "droid-bot" : "author" },
  created_at: mr.created_at,
  updated_at: mr.updated_at,
  system: false,
  noteable_id: mr.id,
  noteable_iid: mr.iid,
  noteable_type: "MergeRequest",
  resolvable: false,
});

let server: FakeServer | undefined;
let savedEnv: NodeJS.ProcessEnv;
let tmp: string;

beforeEach(async () => {
  savedEnv = { ...process.env };
  for (const key of Object.keys(process.env))
    if (/^(CI_|GITLAB_|DROID_|REVIEW_|AUTOMATIC_|ALLOWED_)/.test(key))
      delete process.env[key];
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "gitlab-hosted-"));
});

afterEach(async () => {
  server?.stop();
  server = undefined;
  for (const key of Object.keys(process.env))
    if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  await fs.rm(tmp, { recursive: true, force: true });
});

const change = (file: string) => ({
  old_path: file,
  new_path: file,
  diff: "@@ -10 +10 @@\n-old code\n+new code\n",
});

function fakeGitlab(
  options: {
    draft?: boolean;
    command?: string;
    actorBot?: boolean;
    actorLookupFails?: boolean;
    head?: string | null;
    /** The merge request's changes, by head; src/x.ts's by default. */
    changes?: Record<string, ReturnType<typeof change>[]>;
    /** What a compare between two heads returns. */
    compare?: ReturnType<typeof change>[];
    /** The head the changes endpoint reports, when a push lands between reads. */
    changesHead?: string;
    /** Whether GitLab gives up on a compare, read per request. */
    compareTimesOut?: boolean;
  } = {},
) {
  // Read per request, so a test can move the head between runs.
  const live = () => ({
    ...mr,
    draft: options.draft ?? false,
    diff_refs: {
      ...mr.diff_refs,
      head_sha: "head" in options ? options.head : HEAD,
    },
  });
  const trigger = note(20, options.command ?? "@droid review", 5);
  const notes: GitlabNote[] = [trigger];
  server = startFakeServer((req, url) => {
    const p = url.pathname;
    if (p === "/api/v4/user") return json({ id: 1, username: "droid-bot" });
    // As GitLab does, only the single-user endpoint says whether it is a bot.
    if (p === "/api/v4/users")
      return json([{ id: 9, username: url.searchParams.get("username") }]);
    if (p === "/api/v4/users/9" && options.actorLookupFails)
      return json({ message: "403 Forbidden" }, 403);
    if (p === "/api/v4/users/9")
      return json({
        id: 9,
        username: process.env.GITLAB_ACTOR,
        bot: options.actorBot ?? false,
      });
    if (/\/members\/all\/5$/.test(p))
      return json({ id: 5, access_level: 30, state: "active" });
    if (p.endsWith("/merge_requests/7") && req.method === "GET")
      return json(live());
    if (p.endsWith("/merge_requests/7/changes")) {
      const diff_refs = {
        ...live().diff_refs,
        ...(options.changesHead ? { head_sha: options.changesHead } : {}),
      };
      return json({
        changes: options.changes?.[diff_refs.head_sha ?? ""] ?? [
          change("src/x.ts"),
        ],
        diff_refs,
      });
    }
    if (p.endsWith("/repository/compare"))
      return json({
        compare_timeout: options.compareTimesOut ?? false,
        diffs: options.compare ?? [],
      });
    if (p.endsWith("/notes/20")) return json(trigger);
    if (p.endsWith("/notes/99") && req.method === "GET")
      return json(
        notes.find((n) => n.id === 99) ?? note(99, DROID_TRACKING_MARKER),
      );
    if (p.endsWith("/notes") && req.method === "GET") return json(notes);
    if (p.endsWith("/notes") && req.method === "POST") {
      const created = note(99, req.body.body);
      notes.push(created);
      return json(created);
    }
    if (/\/notes\/\d+$/.test(p) && req.method === "PUT") {
      const updated = note(Number(p.split("/").at(-1)), req.body.body);
      const index = notes.findIndex((n) => n.id === updated.id);
      if (index >= 0) notes[index] = updated;
      return json(updated);
    }
    if (p.endsWith("/discussions") && req.method === "GET") return json([]);
    if (p.endsWith("/discussions") && req.method === "POST")
      return json({
        id: "posted-discussion",
        individual_note: false,
        notes: [note(100, "posted")],
      });
    if (p.includes("/repository/branches/"))
      return json({
        name: "main",
        protected: false,
        can_push: false,
        commit: { id: BASE },
      });
    if (p.endsWith("/repository/tree")) return json([]);
    if (p.includes("/repository/files/")) return notFound();
    if (p.includes("/statuses/")) return json({ id: 4 });
    if (p.endsWith("/award_emoji") && req.method === "GET") return json([]);
    if (p.endsWith("/award_emoji") && req.method === "POST")
      return json({ id: 3 });
    return notFound();
  });
  return server;
}

/** The variables a hosted before part receives (see gitlab/run-review.sh). */
function hostedEnv(extra: Record<string, string> = {}) {
  Object.assign(process.env, {
    GITLAB_HOSTED: "true",
    GITLAB_SERVER_URL: "https://gitlab.example",
    GITLAB_API_URL: `${server?.url ?? "https://gitlab.example"}/api/v4`,
    GITLAB_PROJECT_ID: "42",
    GITLAB_PROJECT_PATH: "group/repo",
    GITLAB_SOURCE_PROJECT_ID: "42",
    GITLAB_MR_IID: "7",
    GITLAB_HEAD_SHA: HEAD,
    GITLAB_EVENT_NAME: "merge_request",
    GITLAB_ACTOR: "author",
    GITLAB_RUN_ID: "run-1",
    GITLAB_TOKEN: "bot-token",
    REVIEW_JOB_URL: "https://app.factory.ai/runs/run-1",
    AUTOMATIC_REVIEW: "true",
    HOME: tmp,
    DROID_STATE_FILE: path.join(tmp, "state.json"),
    DROID_PROMPT_FILE: path.join(tmp, "prompts", "droid-prompt.txt"),
    DROID_RESOLVED_ENV_FILE: path.join(tmp, "resolved-env.sh"),
    ...extra,
  });
}

async function prepared() {
  const settings = spyOn(droidSettings, "setupDroidSettings").mockResolvedValue(
    undefined,
  );
  try {
    await prepareRun();
    // The session user's passes never read this process's profile.
    expect(settings).not.toHaveBeenCalled();
  } finally {
    settings.mockRestore();
  }
  return JSON.parse(await fs.readFile(process.env.DROID_STATE_FILE!, "utf8"));
}

describe("hosted GitLab context", () => {
  it("reads the hosted environment and ignores GitLab CI's variables", () => {
    hostedEnv({
      CI_PROJECT_ID: "666",
      CI_MERGE_REQUEST_IID: "13",
      CI_API_V4_URL: "https://ci.example/api/v4",
      DROID_BOT_LOGIN: "droid-bot",
      ALLOWED_BOTS: "renovate-bot, project_42_bot_abc",
    });
    const context = parseGitlabContext();
    expect(context.apiUrl).toBe(process.env.GITLAB_API_URL!);
    expect(context.serverUrl).toBe("https://gitlab.example");
    expect(context.project).toEqual({
      id: "42",
      path: "repo",
      pathWithNamespace: "group/repo",
      webUrl: "https://gitlab.example/group/repo",
    });
    expect(context.mr?.iid).toBe(7);
    expect(context.mr?.sourceBranchSha).toBe(HEAD);
    expect(context.commit.sha).toBe(HEAD);
    expect(context.jobId).toBe("run-1");
    expect(context.jobUrl).toBe("https://app.factory.ai/runs/run-1");
    expect(context.user.login).toBe("author");
    expect(context.hosted).toEqual({
      headSha: HEAD,
      botLogin: "droid-bot",
      allowedBots: ["renovate-bot", "project_42_bot_abc"],
    });
    expect(resolvePostTarget({})).toEqual({ projectId: "42", mrIid: 7 });
  });

  it("refuses a merge request IID that is not a positive number", () => {
    hostedEnv({ GITLAB_MR_IID: "7junk" });
    expect(() => parseGitlabContext()).toThrow("GITLAB_MR_IID");
  });

  it("gives Factory Fix links the CI job's ID only outside hosted mode", () => {
    process.env.CI_JOB_ID = "123";
    expect(factoryFixRunId()).toBe("123");
    hostedEnv();
    expect(factoryFixRunId()).toBeUndefined();
  });

  it("still reads GitLab CI's variables outside hosted mode", () => {
    Object.assign(process.env, {
      CI_PROJECT_ID: "12345",
      CI_PROJECT_PATH: "group/repo",
      CI_COMMIT_SHA: HEAD,
      CI_MERGE_REQUEST_IID: "42",
      CI_API_V4_URL: "https://ci.example/api/v4",
      CI_JOB_URL: "https://ci.example/job/1",
      GITLAB_PROJECT_ID: "42",
      GITLAB_MR_IID: "7",
      DROID_BOT_LOGIN: "droid-bot",
    });
    const context = parseGitlabContext();
    expect(context.project.id).toBe("12345");
    expect(context.mr?.iid).toBe(42);
    expect(context.apiUrl).toBe("https://ci.example/api/v4");
    expect(context.jobUrl).toBe("https://ci.example/job/1");
    expect(context.hosted).toBeNull();
    expect(gitlabVariable("CI_MERGE_REQUEST_IID")).toBe("42");
    expect(resolvePostTarget({})).toEqual({ projectId: "12345", mrIid: 42 });
  });

  it("takes allowed bots and Droid's own bot identity from the environment", () => {
    const settings = parseHostedGitlabSettings({
      GITLAB_HOSTED: "true",
      DROID_BOT_LOGIN: "droid-bot",
      ALLOWED_BOTS: "renovate-bot",
    })!;
    expect(
      hostedActorSkipReason(settings, { username: "droid-bot" }),
    ).toContain("Droid's own bot");
    expect(
      hostedActorSkipReason(settings, { username: "dependabot", bot: true }),
    ).toContain("not in ALLOWED_BOTS");
    expect(
      hostedActorSkipReason(settings, { username: "project_42_bot_1a2b" }),
    ).toContain("not in ALLOWED_BOTS");
    expect(
      hostedActorSkipReason(settings, { username: "renovate-bot", bot: true }),
    ).toBeNull();
    expect(hostedActorSkipReason(settings, { username: "author" })).toBeNull();
    expect(
      hostedActorSkipReason(
        parseHostedGitlabSettings({
          GITLAB_HOSTED: "true",
          ALLOWED_BOTS: "*",
        })!,
        { username: "dependabot", bot: true },
      ),
    ).toBeNull();
  });
});

describe("hosted GitLab commit status", () => {
  const input = { platform: "gitlab" as const, state: "in_progress" as const };
  const statuses = () =>
    (server?.requests ?? []).filter((r) => r.path.includes("/statuses/"));
  const STATUS_VARIABLES = [
    "GITLAB_HOSTED",
    "REVIEW_STATUS_NAME",
    "GITLAB_STATUS_SEND_REF",
    "FACTORY_SKIP_FORK_STATUS",
  ];
  async function statusWith(
    env: Record<string, string>,
    target: GitlabMr = mr,
  ) {
    for (const name of STATUS_VARIABLES) delete process.env[name];
    Object.assign(process.env, env);
    const client = new GitlabClient("t", `${server!.url}/api/v4`);
    await updateReviewStatus(client, 42, HEAD, input, true, "queued", target);
  }

  it("names the status from REVIEW_STATUS_NAME, defaulting to Droid Review", async () => {
    fakeGitlab();
    await statusWith({ REVIEW_STATUS_NAME: "Droid Review (Factory)" });
    await statusWith({});
    expect(statuses().map((r) => r.body.name)).toEqual([
      "Droid Review (Factory)",
      "Droid Review",
    ]);
  });

  it("sends the merge request ref only when hosted mode asks for it", async () => {
    fakeGitlab();
    await statusWith({ GITLAB_HOSTED: "true", GITLAB_STATUS_SEND_REF: "true" });
    await statusWith({ GITLAB_HOSTED: "true" });
    await statusWith({ GITLAB_STATUS_SEND_REF: "true" });
    expect(statuses().map((r) => r.body.ref)).toEqual([
      "refs/merge-requests/7/head",
      undefined,
      undefined,
    ]);
  });

  it("posts no status on a fork merge request with FACTORY_SKIP_FORK_STATUS", async () => {
    fakeGitlab();
    const fork = { ...mr, source_project_id: 99 };
    const skip = { GITLAB_HOSTED: "true", FACTORY_SKIP_FORK_STATUS: "true" };
    await statusWith(skip, fork);
    expect(statuses()).toHaveLength(0);
    await statusWith(skip, mr);
    await statusWith({ FACTORY_SKIP_FORK_STATUS: "true" }, fork);
    expect(statuses()).toHaveLength(2);
  });
});

describe("hosted GitLab commands", () => {
  it("answers @droid fix that hosted runs review only, without running it", async () => {
    fakeGitlab({ command: "@droid fix" });
    const execute = mock<CommandExecution>(async () => "unused");
    const result = await dispatchGitlabCommand({
      client: new GitlabClient("t", `${server!.url}/api/v4`),
      projectId: 42,
      mr,
      config: resolveReviewUxConfig(),
      noteId: 20,
      execute,
      reviewOnly: true,
    });
    expect(result.handled).toBe(true);
    expect(execute).not.toHaveBeenCalled();
    const reply = server!.requests.find(
      (r) => r.method === "POST" && r.path.endsWith("/notes"),
    );
    expect(reply?.body.body).toContain("review commands only");
    expect(reply?.body.body).toContain("`@droid fix`");
  });

  it("lists only the commands a hosted run accepts in @droid help", async () => {
    fakeGitlab({ command: "@droid help" });
    await dispatchGitlabCommand({
      client: new GitlabClient("t", `${server!.url}/api/v4`),
      projectId: 42,
      mr,
      config: resolveReviewUxConfig(),
      noteId: 20,
      reviewOnly: true,
    });
    const reply = server!.requests.find(
      (r) => r.method === "POST" && r.path.endsWith("/notes"),
    )?.body.body;
    expect(reply).toContain("`@droid review`");
    expect(reply).not.toContain("`@droid fix`");
    expect(reply).not.toContain("`@droid fill`");
    expect(reply).not.toContain("in a Droid discussion");
    expect(reply).not.toContain("pipeline bridge");
  });

  it("prepares no session for a hosted @droid fix note", async () => {
    fakeGitlab({ command: "@droid fix" });
    hostedEnv({ GITLAB_EVENT_NAME: "note", DROID_TRIGGER_NOTE_ID: "20" });
    const state = await prepared();
    expect(state.shouldRunReview).toBe(false);
    expect(state.reason).toBe("command-handled");
    expect(
      server!.requests.find((r) => r.method === "POST")?.body.body,
    ).toContain("review commands only");
  });
});

describe("hosted GitLab drafts", () => {
  it("skips an automatic run on a draft and says how to run it anyway", async () => {
    fakeGitlab({ draft: true });
    hostedEnv();
    const state = await prepared();
    expect(state.shouldRunReview).toBe(false);
    expect(state.reason).toContain("draft MR");
    const summary = server!.requests.find(
      (r) => r.method === "POST" && r.path.endsWith("/notes"),
    );
    expect(summary?.body.body).toContain("draft MR");
    expect(summary?.body.body).toContain("@droid review");
  });

  it("reviews a draft with review_drafts", async () => {
    fakeGitlab({ draft: true });
    hostedEnv({
      REVIEW_DRAFTS: "true",
      REVIEW_STATUS_NAME: "Droid Review (Factory)",
      GITLAB_STATUS_SEND_REF: "true",
    });
    const state = await prepared();
    expect(state.shouldRunReview).toBe(true);
    const statuses = server!.requests.filter((r) =>
      r.path.includes("/statuses/"),
    );
    expect(
      statuses.map((r) => [r.body.state, r.body.name, r.body.ref]),
    ).toEqual([
      ["pending", "Droid Review (Factory)", "refs/merge-requests/7/head"],
      ["running", "Droid Review (Factory)", "refs/merge-requests/7/head"],
    ]);
    expect(await fs.readFile(process.env.DROID_PROMPT_FILE!, "utf8")).toContain(
      "group/repo",
    );
  });

  it("reviews a draft when a @droid review note asks for it", async () => {
    fakeGitlab({ draft: true, command: "@droid review" });
    hostedEnv({ GITLAB_EVENT_NAME: "note", DROID_TRIGGER_NOTE_ID: "20" });
    const state = await prepared();
    expect(state.shouldRunReview).toBe(true);
    expect(state.automatic).toBe(false);
    // after publishes a full-security report with it, and gets no note ID.
    expect(
      await fs.readFile(process.env.DROID_RESOLVED_ENV_FILE!, "utf8"),
    ).toContain("export DROID_TRIGGER_NOTE_ID='20'");
  });
});

describe("hosted GitLab actors", () => {
  it("does nothing for an event Droid's own bot sent", async () => {
    fakeGitlab();
    hostedEnv({ GITLAB_ACTOR: "droid-bot", DROID_BOT_LOGIN: "droid-bot" });
    const state = await prepared();
    expect(state.shouldRunReview).toBe(false);
    expect(state.reason).toContain("Droid's own bot");
    expect(server!.requests.filter((r) => r.method !== "GET")).toHaveLength(0);
  });

  it("opens nothing when it cannot tell whether the actor is a bot", async () => {
    fakeGitlab({ actorLookupFails: true });
    hostedEnv({ GITLAB_ACTOR: "release-automation" });
    await expect(prepared()).rejects.toThrow();
    expect(server!.requests.filter((r) => r.method !== "GET")).toHaveLength(0);
  });

  it("skips Droid's own bot by name, without its profile", async () => {
    fakeGitlab({ actorLookupFails: true });
    hostedEnv({ GITLAB_ACTOR: "droid-bot", DROID_BOT_LOGIN: "droid-bot" });
    expect((await prepared()).reason).toContain("Droid's own bot");
  });

  it("runs for a bot only when ALLOWED_BOTS names it", async () => {
    fakeGitlab({ actorBot: true });
    hostedEnv({ GITLAB_ACTOR: "renovate" });
    expect((await prepared()).reason).toContain("not in ALLOWED_BOTS");
    process.env.ALLOWED_BOTS = "renovate";
    expect((await prepared()).shouldRunReview).toBe(true);
  });
});

describe("hosted GitLab heads", () => {
  it("reviews nothing, and changes nothing, for an event about an old head", async () => {
    fakeGitlab({ head: "c".repeat(40) });
    hostedEnv({ GITLAB_EVENT_NAME: "note", DROID_TRIGGER_NOTE_ID: "20" });
    const state = await prepared();
    expect(state.shouldRunReview).toBe(false);
    expect(state.reason).toContain(
      `moved on from ${HEAD} to ${"c".repeat(40)}`,
    );
    expect(server!.requests.filter((r) => r.method !== "GET")).toHaveLength(0);
  });

  it("fails, opening nothing, while GitLab has no diff for a new merge request", async () => {
    fakeGitlab({ head: null });
    hostedEnv({ GITLAB_MR_REF_WAIT_SECONDS: "0" });
    await expect(prepared()).rejects.toThrow("has not computed");
    expect(server!.requests.filter((r) => r.method !== "GET")).toHaveLength(0);
  });

  it("reviews nothing, and changes nothing, when the changes come from a newer head", async () => {
    const newer = "c".repeat(40);
    fakeGitlab({ changesHead: newer });
    hostedEnv({ GITLAB_EVENT_NAME: "note", DROID_TRIGGER_NOTE_ID: "20" });
    const state = await prepared();
    expect(state.shouldRunReview).toBe(false);
    expect(state.reason).toContain(`moved on from ${HEAD} to ${newer}`);
    expect(server!.requests.filter((r) => r.method !== "GET")).toHaveLength(0);
  });

  it("reads the merge request once when its head is current", async () => {
    fakeGitlab();
    hostedEnv();
    expect((await prepared()).shouldRunReview).toBe(true);
    const reads = server!.requests.filter(
      (r) => r.method === "GET" && r.path.endsWith("/merge_requests/7"),
    );
    expect(reads).toHaveLength(1);
  });

  it("leaves the summary of a newer head alone when closing an old head's review", async () => {
    const finalize = async (reviewedHead: string) => {
      fakeGitlab();
      hostedEnv({
        DROID_SUCCESS: "false",
        DROID_REVIEW_HEAD_SHA: reviewedHead,
        DROID_PASS1_LOG: path.join(tmp, "none"),
        DROID_PASS2_LOG: path.join(tmp, "none"),
        REVIEW_POST_RESULTS_PATH: path.join(tmp, "none.json"),
      });
      await fs.writeFile(
        process.env.DROID_STATE_FILE!,
        JSON.stringify({
          shouldRunReview: true,
          projectId: "42",
          mrIid: 7,
          trackingNoteId: 99,
          headSha: reviewedHead,
          reviewConfig: resolveReviewUxConfig(),
        }),
      );
      await finalizeRun();
      const writes = server!.requests.filter(
        (r) => r.method !== "GET" && r.path.includes("/notes"),
      );
      server!.stop();
      return writes;
    };
    expect(await finalize("c".repeat(40))).toHaveLength(0);
    expect(await finalize(HEAD)).toHaveLength(1);
  });
});
describe("hosted GitLab security-only automatic reviews", () => {
  const shim = () => fs.readFile(process.env.DROID_RESOLVED_ENV_FILE!, "utf8");

  it("runs a security-only review when only automatic security review is on", async () => {
    fakeGitlab();
    hostedEnv({ AUTOMATIC_REVIEW: "false", AUTOMATIC_SECURITY_REVIEW: "true" });
    const state = await prepared();
    expect(state.shouldRunReview).toBe(true);
    expect(state.automatic).toBe(true);
    expect(state.securityReviewEnabled).toBe(true);
    // after sources the shim, so this is what makes it drop other findings.
    expect(await shim()).toContain("export DROID_SECURITY_ONLY='true'");
    expect(await fs.readFile(process.env.DROID_PROMPT_FILE!, "utf8")).toContain(
      "This is a security-only automatic review.",
    );
  });

  it("keeps the general review when both automatic reviews are on", async () => {
    fakeGitlab();
    hostedEnv({ AUTOMATIC_SECURITY_REVIEW: "true" });
    const state = await prepared();
    expect(state.shouldRunReview).toBe(true);
    expect(state.securityReviewEnabled).toBe(true);
    expect(await shim()).toContain("export DROID_SECURITY_ONLY='false'");
  });

  it.each([
    ["off", { AUTOMATIC_SECURITY_REVIEW: "false" }],
    ["left unset", {}],
  ])(
    "skips when automatic review is off and security review is %s",
    async (_name, security: Record<string, string>) => {
      fakeGitlab();
      hostedEnv({ AUTOMATIC_REVIEW: "false", ...security });
      const state = await prepared();
      expect(state.shouldRunReview).toBe(false);
      expect(state.reason).toBe("automatic review is disabled");
    },
  );

  it("posts only security findings from a security-only automatic review", async () => {
    fakeGitlab();
    hostedEnv({
      AUTOMATIC_REVIEW: "false",
      AUTOMATIC_SECURITY_REVIEW: "true",
      REVIEW_POST_RESULTS_PATH: path.join(tmp, "results.json"),
    });
    const state = await prepared();
    // What gitlab/run-review.sh's after part sources before posting.
    const securityOnly = /export DROID_SECURITY_ONLY='(\w+)'/.exec(
      await shim(),
    )?.[1];
    process.env.DROID_SECURITY_ONLY = securityOnly;
    const general = normalizeFinding({
      id: "f-retry",
      title: "Requests stop retrying",
      severity: "P1",
      path: "src/x.ts",
      line: 10,
      body: "A dropped connection remains unusable.",
    });
    const security = {
      ...general,
      id: "f-token",
      title: "Token logged",
      security: true,
      securitySeverity: "high" as const,
    };
    await fs.writeFile(
      state.validatedPath,
      JSON.stringify({
        meta: { headSha: HEAD },
        results: [general, security].map((comment) => ({
          status: "approved",
          comment,
        })),
      }),
    );
    await postRun();
    const result = JSON.parse(
      await fs.readFile(path.join(tmp, "results.json"), "utf8"),
    );
    expect(
      result.renderInput.findings.map((f: { id: string }) => f.id),
    ).toEqual(["f-token"]);
    expect(result.renderInput.dropped).toEqual([
      expect.objectContaining({
        title: "Requests stop retrying",
        reason: "Not a security finding in a security-only review",
      }),
    ]);
  });
});
describe("hosted GitLab review coverage by scope", () => {
  const NEW = "d".repeat(40);
  const SECURITY_ONLY = {
    AUTOMATIC_REVIEW: "false",
    AUTOMATIC_SECURITY_REVIEW: "true",
  };
  const GENERAL = {
    AUTOMATIC_REVIEW: "true",
    AUTOMATIC_SECURITY_REVIEW: "false",
  };

  /** before, a session that found nothing, and after, as gitlab/run-review.sh runs them. */
  async function reviewRun(
    env: Record<string, string>,
    run: { results?: unknown[]; beforePost?: () => void } = {},
  ) {
    delete process.env.DROID_SECURITY_ONLY;
    hostedEnv({
      REVIEW_POST_RESULTS_PATH: path.join(tmp, "results.json"),
      DROID_PASS1_LOG: path.join(tmp, "none"),
      DROID_PASS2_LOG: path.join(tmp, "none"),
      ...env,
    });
    const state = await prepared();
    if (!state.shouldRunReview) return { state, diff: null };
    const diff = await fs.readFile(state.diffPath, "utf8");
    const resolved = await fs.readFile(
      process.env.DROID_RESOLVED_ENV_FILE!,
      "utf8",
    );
    for (const name of ["DROID_SECURITY_ONLY", "DROID_REVIEW_HEAD_SHA"])
      process.env[name] = new RegExp(`export ${name}='([^']*)'`).exec(
        resolved,
      )?.[1];
    await fs.writeFile(
      state.validatedPath,
      JSON.stringify({
        meta: { headSha: state.headSha },
        results: (run.results ?? []).map((comment) => ({
          status: "approved",
          comment,
        })),
      }),
    );
    run.beforePost?.();
    await postRun();
    await finalizeRun();
    return { state, diff };
  }

  it("reviews a head again in full for a general review after a security-only one", async () => {
    fakeGitlab();
    expect((await reviewRun(SECURITY_ONLY)).state.shouldRunReview).toBe(true);

    const general = await reviewRun(GENERAL);
    expect(general.state.shouldRunReview).toBe(true);
    expect(general.diff).toContain("src/x.ts");

    // Each scope still skips a head it has covered.
    expect((await reviewRun(GENERAL)).state.reason).toContain(
      "No new changes since",
    );
    expect((await reviewRun(SECURITY_ONLY)).state.reason).toContain(
      "No new changes since",
    );
  });

  it("reviews the whole merge request in a general review after a security-only review of an older head", async () => {
    const options: Parameters<typeof fakeGitlab>[0] = {
      changes: { [NEW]: [change("src/x.ts"), change("src/y.ts")] },
      compare: [change("src/y.ts")],
    };
    fakeGitlab(options);
    expect((await reviewRun(SECURITY_ONLY)).state.shouldRunReview).toBe(true);
    options.head = NEW;

    const general = await reviewRun({ ...GENERAL, GITLAB_HEAD_SHA: NEW });
    expect(general.diff).toContain("src/x.ts");
    expect(general.diff).toContain("src/y.ts");

    // A security-only review still reviews only what is new to it.
    const security = await reviewRun({
      ...SECURITY_ONLY,
      GITLAB_HEAD_SHA: NEW,
    });
    expect(security.diff).toContain("src/y.ts");
    expect(security.diff).not.toContain("src/x.ts");
  });

  it("counts an incremental review with security as security coverage only from a head security covered", async () => {
    const options: Parameters<typeof fakeGitlab>[0] = {
      changes: { [NEW]: [change("src/x.ts"), change("src/y.ts")] },
      compare: [change("src/y.ts")],
    };
    fakeGitlab(options);
    expect((await reviewRun(GENERAL)).state.shouldRunReview).toBe(true);
    options.head = NEW;
    const withSecurity = await reviewRun({
      AUTOMATIC_REVIEW: "true",
      AUTOMATIC_SECURITY_REVIEW: "true",
      GITLAB_HEAD_SHA: NEW,
    });
    expect(withSecurity.diff).not.toContain("src/x.ts");

    const security = await reviewRun({
      ...SECURITY_ONLY,
      GITLAB_HEAD_SHA: NEW,
    });
    expect(security.state.shouldRunReview).toBe(true);
    expect(security.diff).toContain("src/x.ts");
  });

  it("decides security coverage from the diff prepare reviewed, not the publisher's fallback", async () => {
    const options: Parameters<typeof fakeGitlab>[0] = {
      changes: { [NEW]: [change("src/x.ts"), change("src/y.ts")] },
      compare: [change("src/y.ts")],
    };
    fakeGitlab(options);
    expect((await reviewRun(GENERAL)).state.shouldRunReview).toBe(true);
    options.head = NEW;
    const withSecurity = await reviewRun(
      {
        AUTOMATIC_REVIEW: "true",
        AUTOMATIC_SECURITY_REVIEW: "true",
        GITLAB_HEAD_SHA: NEW,
      },
      { beforePost: () => (options.compareTimesOut = true) },
    );
    expect(withSecurity.diff).not.toContain("src/x.ts");
    options.compareTimesOut = false;

    const security = await reviewRun({
      ...SECURITY_ONLY,
      GITLAB_HEAD_SHA: NEW,
    });
    expect(security.state.shouldRunReview).toBe(true);
    expect(security.diff).toContain("src/x.ts");
  });

  it("counts a push after a review in another scope as a synchronize", async () => {
    const options: Parameters<typeof fakeGitlab>[0] = {
      compare: [change("src/y.ts")],
    };
    fakeGitlab(options);
    expect((await reviewRun(GENERAL)).state.shouldRunReview).toBe(true);
    options.head = NEW;
    const security = await reviewRun({
      ...SECURITY_ONLY,
      GITLAB_HEAD_SHA: NEW,
      REVIEW_AUTO_TRIGGERS: "synchronize",
    });
    expect(security.state.reason).toBeUndefined();
    expect(security.state.shouldRunReview).toBe(true);
  });

  const critical = normalizeFinding({
    id: "f-token",
    title: "Token logged",
    severity: "P1",
    path: "src/x.ts",
    line: 10,
    body: "The bearer token reaches the job log.",
    security: true,
    securitySeverity: "critical",
  });
  const lastStatus = () =>
    server!.requests.filter((r) => r.path.includes("/statuses/")).at(-1)?.body
      .state;

  it("keeps a security-only run's blocking status on a same-head skip", async () => {
    fakeGitlab();
    await reviewRun(SECURITY_ONLY, { results: [critical] });
    expect(lastStatus()).toBe("failed");
    const skipped = await reviewRun(SECURITY_ONLY);
    expect(skipped.state.reason).toContain("No new changes since");
    expect(lastStatus()).toBe("failed");
  });

  it("keeps a security classification through a general review of the same finding", async () => {
    fakeGitlab();
    await reviewRun(SECURITY_ONLY, { results: [critical] });
    expect(lastStatus()).toBe("failed");
    const general = await reviewRun(GENERAL, {
      results: [{ ...critical, security: false, securitySeverity: undefined }],
    });
    expect(general.state.shouldRunReview).toBe(true);
    expect(lastStatus()).toBe("failed");
  });

  it("keeps a security-only run's blocking status when a new head has the same patch", async () => {
    const options: Parameters<typeof fakeGitlab>[0] = {};
    fakeGitlab(options);
    await reviewRun(SECURITY_ONLY, { results: [critical] });
    expect(lastStatus()).toBe("failed");
    options.head = NEW;
    const skipped = await reviewRun({ ...SECURITY_ONLY, GITLAB_HEAD_SHA: NEW });
    expect(skipped.state.shouldRunReview).toBe(false);
    expect(lastStatus()).toBe("failed");
  });

  it("keeps a combined review's blocker when the MR returns to its head after another scope's review", async () => {
    const options: Parameters<typeof fakeGitlab>[0] = {
      changes: { [NEW]: [change("src/x.ts"), change("src/y.ts")] },
      compare: [change("src/y.ts")],
    };
    fakeGitlab(options);
    await reviewRun(
      { AUTOMATIC_REVIEW: "true", AUTOMATIC_SECURITY_REVIEW: "true" },
      { results: [critical] },
    );
    expect(lastStatus()).toBe("failed");
    options.head = NEW;
    await reviewRun({ ...SECURITY_ONLY, GITLAB_HEAD_SHA: NEW });
    // A force push returns the MR to the combined review's head.
    options.head = HEAD;
    const skipped = await reviewRun(GENERAL);
    expect(skipped.state.reason).toContain("No new changes since");
    expect(lastStatus()).toBe("failed");
  });

  it("keeps the blocker when scopes share a head but saw different patches", async () => {
    const options: Parameters<typeof fakeGitlab>[0] = {
      changes: { [HEAD]: [change("src/x.ts")] },
    };
    fakeGitlab(options);
    await reviewRun(GENERAL);
    // A retarget changes the patch of the same source commit.
    options.changes = {
      [HEAD]: [change("src/x.ts"), change("src/y.ts")],
      [NEW]: [change("src/x.ts"), change("src/y.ts")],
    };
    await reviewRun(SECURITY_ONLY, { results: [critical] });
    expect(lastStatus()).toBe("failed");
    // A metadata-only amend keeps the security review's patch.
    options.head = NEW;
    const skipped = await reviewRun({ ...SECURITY_ONLY, GITLAB_HEAD_SHA: NEW });
    expect(skipped.state.shouldRunReview).toBe(false);
    expect(lastStatus()).toBe("failed");
  });

  it("keeps the blocker on a skip of a head reviewed again after a later one", async () => {
    const options: Parameters<typeof fakeGitlab>[0] = {
      changes: { [NEW]: [change("src/x.ts"), change("src/y.ts")] },
      compare: [change("src/x.ts")],
    };
    fakeGitlab(options);
    await reviewRun(SECURITY_ONLY, { results: [critical] });
    options.head = NEW;
    await reviewRun({ ...SECURITY_ONLY, GITLAB_HEAD_SHA: NEW });
    // A force push returns the MR to HEAD, which is reviewed again.
    options.head = HEAD;
    expect((await reviewRun(SECURITY_ONLY)).state.shouldRunReview).toBe(true);
    expect(lastStatus()).toBe("failed");
    const skipped = await reviewRun(SECURITY_ONLY);
    expect(skipped.state.shouldRunReview).toBe(false);
    expect(lastStatus()).toBe("failed");
  });

  it("posts one discussion per id when two in-scope results repeat it", async () => {
    fakeGitlab();
    await reviewRun(GENERAL, {
      results: [critical, { ...critical, title: "Token reaches the log" }],
    });
    const posted = server!.requests.filter(
      (r) => r.method === "POST" && r.path.endsWith("/discussions"),
    );
    expect(posted).toHaveLength(1);
  });

  it("reconciles against the paths prepare reviewed, not the publisher's fallback", async () => {
    const options: Parameters<typeof fakeGitlab>[0] = {
      changes: { [NEW]: [change("src/x.ts"), change("src/y.ts")] },
      compare: [change("src/y.ts")],
    };
    fakeGitlab(options);
    await reviewRun(GENERAL);
    options.head = NEW;
    const posts = () =>
      server!.requests.filter(
        (r) => r.method === "POST" && r.path.endsWith("/discussions"),
      ).length;
    const before = posts();
    const run = await reviewRun(
      { ...GENERAL, GITLAB_HEAD_SHA: NEW },
      {
        // An optional suggestion on a path this increment did not change.
        results: [
          normalizeFinding({
            id: "f-naming",
            title: "Name the retry budget",
            severity: "P2",
            path: "src/x.ts",
            line: 10,
            body: "A named constant reads better.",
            optionalSuggestion: true,
          }),
        ],
        beforePost: () => (options.compareTimesOut = true),
      },
    );
    expect(run.diff).not.toContain("src/x.ts");
    expect(posts()).toBe(before);
  });

  it("posts only the security result when a correctness result repeats its id", async () => {
    fakeGitlab();
    await reviewRun(SECURITY_ONLY, {
      results: [
        critical,
        { ...critical, title: "Requests stop retrying", security: false },
      ],
    });
    const posted = server!.requests.filter(
      (r) => r.method === "POST" && r.path.endsWith("/discussions"),
    );
    expect(posted).toHaveLength(1);
    expect(JSON.stringify(posted[0]!.body)).toContain("Token logged");
  });
});
