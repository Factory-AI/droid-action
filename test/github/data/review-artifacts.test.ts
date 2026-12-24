import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
  computeAndStoreDiff,
  fetchAndStoreComments,
  fetchAndStoreFillComments,
  storeDescription,
  computeReviewArtifacts,
} from "../../../src/github/data/review-artifacts";
import * as childProcess from "child_process";
import { spawnSync } from "child_process";
import * as fsPromises from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { git } from "../../helpers/git";

/** Answers each command by its command line, as a shell would show it. */
function mockCommands(answer: (cmd: string, opts?: any) => string) {
  return spyOn(childProcess, "execFileSync").mockImplementation(((
    file: string,
    args: readonly string[] = [],
    opts?: any,
  ) =>
    answer(
      [file, ...args].join(" "),
      opts,
    )) as typeof childProcess.execFileSync);
}

describe("review-artifacts", () => {
  let execSpy: ReturnType<typeof spyOn>;
  let writeFileSpy: ReturnType<typeof spyOn>;
  let mkdirSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    writeFileSpy = spyOn(fsPromises, "writeFile").mockResolvedValue();
    mkdirSpy = spyOn(fsPromises, "mkdir").mockResolvedValue(undefined);
  });

  afterEach(() => {
    execSpy?.mockRestore();
    writeFileSpy.mockRestore();
    mkdirSpy.mockRestore();
  });

  describe("computeAndStoreDiff", () => {
    it("computes diff via git merge-base and writes to disk", async () => {
      execSpy = mockCommands((cmd) => {
        if (cmd.includes("is-shallow-repository")) return "false\n";
        if (cmd.includes("fetch origin main")) return "";
        if (cmd.includes("merge-base")) return "abc123\n";
        if (cmd.includes("diff")) return "diff --git a/f.ts b/f.ts\n+line\n";
        return "";
      });

      const result = await computeAndStoreDiff("main", "/tmp/test");

      expect(result).toBe("/tmp/test/droid-prompts/pr.diff");
      expect(mkdirSpy).toHaveBeenCalledWith("/tmp/test/droid-prompts", {
        recursive: true,
      });
      const writeCall = writeFileSpy.mock.calls.find(
        (c: unknown[]) =>
          typeof c[0] === "string" && (c[0] as string).includes("pr.diff"),
      );
      expect(writeCall).toBeDefined();
      expect(writeCall![1]).toContain("diff --git");
    });

    it("falls back to gh pr diff when merge-base fails", async () => {
      execSpy = mockCommands((cmd, opts) => {
        if (cmd.includes("is-shallow-repository")) return "false\n";
        if (cmd.includes("merge-base")) throw new Error("no merge base");
        if (cmd.includes("gh pr diff")) {
          expect(opts?.env?.GH_TOKEN).toBe("test-token");
          return "diff from gh cli\n";
        }
        return "";
      });

      const result = await computeAndStoreDiff("main", "/tmp/test", {
        githubToken: "test-token",
        prNumber: 42,
      });

      expect(result).toBe("/tmp/test/droid-prompts/pr.diff");
      const writeCall = writeFileSpy.mock.calls.find(
        (c: unknown[]) =>
          typeof c[0] === "string" && (c[0] as string).includes("pr.diff"),
      );
      expect(writeCall![1]).toContain("diff from gh cli");
    });

    // actions/checkout may not have persisted a credential, so with a token
    // the fetches authenticate through gh instead.
    it("authenticates its fetches through gh when given a token", async () => {
      const fetches: { cmd: string; token?: string }[] = [];
      execSpy = mockCommands((cmd, opts) => {
        if (cmd.includes("is-shallow-repository")) return "true\n";
        if (cmd.includes(" fetch ")) {
          fetches.push({ cmd, token: opts?.env?.GH_TOKEN });
          return "";
        }
        if (cmd.includes("merge-base")) return "abc123\n";
        if (cmd.includes("diff")) return "diff --git a/f.ts b/f.ts\n";
        return "";
      });

      // The shallow check runs through the shared git runner.
      const shallow = spyOn(childProcess, "spawnSync").mockReturnValue({
        status: 0,
        stdout: "true\n",
        stderr: "",
      } as unknown as ReturnType<typeof childProcess.spawnSync>);
      try {
        await computeAndStoreDiff("main", "/tmp/test", {
          githubToken: "test-token",
          prNumber: 42,
        });
      } finally {
        shallow.mockRestore();
      }

      expect(fetches).toHaveLength(2);
      for (const fetch of fetches) {
        expect(fetch.cmd).toContain(
          "credential.helper=!gh auth git-credential",
        );
        expect(fetch.token).toBe("test-token");
      }
    });

    it("throws when merge-base fails and no fallback credentials", async () => {
      execSpy = mockCommands((cmd) => {
        if (cmd.includes("is-shallow-repository")) return "false\n";
        if (cmd.includes("merge-base")) throw new Error("no merge base");
        return "";
      });

      await expect(computeAndStoreDiff("main", "/tmp/test")).rejects.toThrow(
        "no fallback credentials",
      );
    });
  });

  describe("storeDescription", () => {
    it("writes PR title and body as markdown", async () => {
      const result = await storeDescription(
        "My Feature",
        "Adds cool stuff",
        "/tmp/test",
      );

      expect(result).toBe("/tmp/test/droid-prompts/pr_description.txt");
      const writeCall = writeFileSpy.mock.calls.find(
        (c: unknown[]) =>
          typeof c[0] === "string" &&
          (c[0] as string).includes("pr_description.txt"),
      );
      expect(writeCall).toBeDefined();
      expect(writeCall![1]).toBe("# My Feature\n\nAdds cool stuff");
    });

    it("handles empty body", async () => {
      await storeDescription("Title Only", "", "/tmp/test");

      const writeCall = writeFileSpy.mock.calls.find(
        (c: unknown[]) =>
          typeof c[0] === "string" &&
          (c[0] as string).includes("pr_description.txt"),
      );
      expect(writeCall![1]).toBe("# Title Only\n\n");
    });
  });

  describe("computeReviewArtifacts", () => {
    it("runs all three artifact computations in parallel", async () => {
      execSpy = mockCommands((cmd) => {
        if (cmd.includes("is-shallow-repository")) return "false\n";
        if (cmd.includes("merge-base")) return "abc123\n";
        if (cmd.includes("diff")) return "some diff\n";
        return "";
      });

      const mockOctokit = {
        rest: {
          issues: {
            listComments: () => Promise.resolve({ data: [] }),
          },
          pulls: {
            listReviewComments: () => Promise.resolve({ data: [] }),
          },
        },
      } as any;

      const result = await computeReviewArtifacts({
        baseRef: "main",
        tempDir: "/tmp/test",
        octokit: mockOctokit,
        owner: "owner",
        repo: "repo",
        prNumber: 99,
        title: "Test PR",
        body: "Test body",
        githubToken: "token",
      });

      expect(result.diffPath).toContain("pr.diff");
      expect(result.commentsPath).toContain("existing_comments.json");
      expect(result.descriptionPath).toContain("pr_description.txt");
    });
  });
});

it("keeps credential-like path segments out of the prompt artifacts", async () => {
  const tempDir = await fsPromises.mkdtemp(
    join(tmpdir(), "droid-review-diff-"),
  );
  const directory = "fixture-directory-to-redact";
  const previousToken = process.env.GITHUB_TOKEN;
  const previousLifecycle = process.env.REVIEW_LIFECYCLE_PATH;
  process.env.GITHUB_TOKEN = directory;
  process.env.REVIEW_LIFECYCLE_PATH = join(tempDir, "review_lifecycle.json");
  const original = `diff --git a/src/${directory}/x.ts b/src/${directory}/x.ts\n`;
  const exec = mockCommands((command) =>
    command.includes(" diff ") ? original : "false\n",
  );
  try {
    const result = await computeReviewArtifacts({
      baseRef: "main",
      tempDir,
      octokit: mockCommentPages([[]], [[]]),
      owner: "owner",
      repo: "repo",
      prNumber: 99,
      title: "Test PR",
      body: "Test body",
    });
    const diff = await fsPromises.readFile(result.diffPath, "utf8");
    expect(diff).toBe(
      "diff --git a/src/[REDACTED]/x.ts b/src/[REDACTED]/x.ts\n",
    );
    const manifest = await fsPromises.readFile(
      join(tempDir, "droid-prompts", "review_files.json"),
      "utf8",
    );
    expect(JSON.parse(manifest)).toEqual({
      reviewed: ["src/[REDACTED]/x.ts"],
      skipped: [],
    });
  } finally {
    exec.mockRestore();
    if (previousToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = previousToken;
    if (previousLifecycle === undefined)
      delete process.env.REVIEW_LIFECYCLE_PATH;
    else process.env.REVIEW_LIFECYCLE_PATH = previousLifecycle;
    await fsPromises.rm(tempDir, { recursive: true, force: true });
  }
});

// Red when computeReviewArtifacts stops preparing the base commit: the CLI,
// which reads without fetching, then skips the base's REVIEW.md. The diff
// comes from the API, so nothing else fetches the base.
it("makes the base commit's REVIEW.md readable offline when the diff came from the API", async () => {
  const root = await fsPromises.mkdtemp(join(tmpdir(), "droid-review-base-"));
  const origin = join(root, "origin");
  const checkout = join(root, "checkout");
  const previousCwd = process.cwd();
  const previousLifecycle = process.env.REVIEW_LIFECYCLE_PATH;
  process.env.REVIEW_LIFECYCLE_PATH = join(root, "review_lifecycle.json");
  const log = spyOn(console, "log").mockImplementation(() => {});
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const exec = mockCommands((command) => {
    if (!command.startsWith("gh pr diff")) throw new Error(command);
    return "diff --git a/REVIEW.md b/REVIEW.md\n";
  });
  try {
    await fsPromises.mkdir(origin);
    git(origin, "init", "-q", "-b", "main");
    git(origin, "config", "user.email", "test@example.com");
    git(origin, "config", "user.name", "Test");
    await fsPromises.writeFile(join(origin, "REVIEW.md"), "Base rule.");
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", "base");
    const base = git(origin, "rev-parse", "HEAD");
    git(origin, "checkout", "-q", "-b", "feature");
    await fsPromises.writeFile(join(origin, "REVIEW.md"), "Head rule.");
    git(origin, "commit", "-q", "-am", "head");
    git(
      root,
      "clone",
      "-q",
      "--depth=1",
      "--single-branch",
      "--branch",
      "feature",
      `file://${origin}`,
      checkout,
    );
    process.chdir(checkout);

    await computeReviewArtifacts({
      baseRef: "main",
      tempDir: join(root, "temp"),
      octokit: mockCommentPages([[]], [[]]),
      owner: "owner",
      repo: "repo",
      prNumber: 99,
      title: "Test PR",
      body: "Test body",
      githubToken: "token",
      headRevision: null,
      reviewBaseSha: base,
    });

    const read = spawnSync("git", ["cat-file", "blob", `${base}:REVIEW.md`], {
      cwd: checkout,
      encoding: "utf8",
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
    });
    expect(read.stdout).toBe("Base rule.");
  } finally {
    process.chdir(previousCwd);
    exec.mockRestore();
    log.mockRestore();
    warn.mockRestore();
    if (previousLifecycle === undefined)
      delete process.env.REVIEW_LIFECYCLE_PATH;
    else process.env.REVIEW_LIFECYCLE_PATH = previousLifecycle;
    await fsPromises.rm(root, { recursive: true, force: true });
  }
});

function mockCommentPages(
  issuePages: readonly (readonly unknown[])[],
  reviewPages: readonly (readonly unknown[])[],
): Parameters<typeof fetchAndStoreComments>[0] {
  const listComments =
    (pages: readonly (readonly unknown[])[]) =>
    async ({ page = 1 }: { page?: number }) => {
      const data = pages[page - 1];
      if (!data) throw new Error(`Unexpected comment page: ${page}`);
      return { data };
    };
  return {
    rest: {
      issues: { listComments: listComments(issuePages) },
      pulls: { listReviewComments: listComments(reviewPages) },
      repos: {
        getCollaboratorPermissionLevel: async ({
          username,
        }: {
          username: string;
        }) => ({
          data: {
            permission: "write",
            user: {
              login: username,
              id:
                username === "reviewer"
                  ? 11
                  : username === "first-page-author"
                    ? 12
                    : 13,
            },
          },
        }),
      },
    },
  } as unknown as Parameters<typeof fetchAndStoreComments>[0];
}

describe("fetchAndStoreComments", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fsPromises.mkdtemp(
      join(tmpdir(), "droid-review-comments-"),
    );
  });

  afterEach(async () => {
    await fsPromises.rm(tempDir, { recursive: true, force: true });
  });

  it("filters paginated fill issue comments and submitted reviews before writing model context", async () => {
    const denied = { login: "reader", id: 12 };
    const writer = { login: "reviewer", id: 11 };
    const calls: string[] = [];
    const client = {
      rest: {
        issues: {
          listComments: async ({ page }: { page: number }) => ({
            data:
              page === 1
                ? Array.from({ length: 100 }, (_, id) => ({
                    id,
                    user: denied,
                    body: "denied issue",
                  }))
                : [{ id: 101, user: writer, body: "approved issue" }],
          }),
        },
        pulls: {
          listReviews: async ({ page }: { page: number }) => ({
            data:
              page === 1
                ? Array.from({ length: 100 }, (_, id) => ({
                    id,
                    user: denied,
                    state: "COMMENTED",
                    body: "denied review",
                  }))
                : [
                    { id: 104, user: writer, state: "PENDING", body: "draft" },
                    {
                      id: 105,
                      user: writer,
                      state: "APPROVED",
                      body: "approved review",
                    },
                    {
                      id: 106,
                      user: null,
                      state: "COMMENTED",
                      body: "deleted author",
                    },
                    ...[null, "", " \n\t"].map((body, index) => ({
                      id: 107 + index,
                      user: { login: "bodyless", id: 13 },
                      state: "APPROVED",
                      body,
                    })),
                  ],
          }),
        },
        repos: {
          getCollaboratorPermissionLevel: async ({
            username,
          }: {
            username: string;
          }) => {
            calls.push(username);
            return {
              data: {
                user: username === "reviewer" ? writer : denied,
                permission: username === "reviewer" ? "write" : "read",
              },
            };
          },
        },
      },
    } as unknown as Parameters<typeof fetchAndStoreFillComments>[0];
    const file = await fetchAndStoreFillComments(
      client,
      "target",
      "base",
      9,
      tempDir,
    );
    if (!file) throw new Error("Expected a verified fill artifact");
    expect(JSON.parse(await fsPromises.readFile(file, "utf8"))).toEqual({
      issueComments: [{ id: 101, body: "approved issue" }],
      reviews: [{ id: 105, state: "APPROVED", body: "approved review" }],
    });
    expect(calls.sort()).toEqual(["reader", "reviewer"]);
  });

  it("writes only the exact metadata reduction and leaves API data unchanged", async () => {
    const retainedAuthor = {
      login: "reviewer",
      id: 11,
      node_id: "author-node",
      type: "User",
      site_admin: false,
      future_profile: { url: "https://example.invalid/profile-extra" },
    };
    const actorDecoration = {
      url: "https://example.invalid/users/reviewer",
      html_url: "https://example.invalid/reviewer",
      avatar_url: "https://example.invalid/avatar",
      gravatar_id: "gravatar-id",
      followers_url: "https://example.invalid/followers",
      following_url: "https://example.invalid/following{/other_user}",
      gists_url: "https://example.invalid/gists{/gist_id}",
      starred_url: "https://example.invalid/starred{/owner}{/repo}",
      subscriptions_url: "https://example.invalid/subscriptions",
      organizations_url: "https://example.invalid/orgs",
      repos_url: "https://example.invalid/repos",
      events_url: "https://example.invalid/events{/privacy}",
      received_events_url: "https://example.invalid/received_events",
    };
    const retainedOwner = { login: "app-owner", id: 12, type: "Organization" };
    const retainedApp = {
      id: 13,
      slug: "review-app",
      html_url: "https://example.invalid/apps/review-app",
      url: "https://example.invalid/api/apps/review-app",
      owner: retainedOwner,
    };
    const retainedReactions = {
      total_count: 2,
      "+1": 1,
      heart: 1,
      html_url: "https://example.invalid/unknown-reaction-field",
    };
    const retainedIssue = {
      id: 10,
      body: "See https://example.invalid/evidence\n<!-- review-state: open -->",
      url: "https://example.invalid/api/issues/comments/10",
      html_url: "https://example.invalid/pull/42#issuecomment-10",
      author_association: "MEMBER",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T01:00:00Z",
      user: retainedAuthor,
      performed_via_github_app: retainedApp,
      reactions: retainedReactions,
      future_metadata: {
        user: { avatar_url: "https://example.invalid/keep" },
        reactions: { url: "https://example.invalid/keep-reaction-link" },
      },
    };
    const issue = {
      ...retainedIssue,
      user: { ...retainedAuthor, ...actorDecoration },
      performed_via_github_app: {
        ...retainedApp,
        owner: { ...retainedOwner, ...actorDecoration },
      },
      reactions: {
        ...retainedReactions,
        url: "https://example.invalid/reactions",
      },
    };
    const retainedReview = {
      id: 20,
      body: "Inline review finding",
      url: "https://example.invalid/api/pulls/comments/20",
      html_url: "https://example.invalid/pull/42#discussion_r20",
      user: retainedAuthor,
      author_association: "COLLABORATOR",
      pull_request_review_id: 5,
      performed_via_github_app: retainedApp,
      path: "src/example.ts",
      diff_hunk: "@@ -1 +1 @@\n-old\n+new",
      line: null,
      start_line: null,
      original_line: 7,
      original_start_line: 6,
      side: "RIGHT",
      start_side: "RIGHT",
      commit_id: "current-commit",
      original_commit_id: "previous-commit",
      _links: {
        self: { href: "https://example.invalid/api/pulls/comments/20" },
      },
      reactions: { total_count: 1, eyes: 1 },
    };
    const review = {
      ...retainedReview,
      user: issue.user,
      performed_via_github_app: issue.performed_via_github_app,
      reactions: {
        ...retainedReview.reactions,
        url: "https://example.invalid/review-reactions",
      },
    };
    const reply = {
      id: 21,
      in_reply_to_id: 20,
      body: "Fixed in the next commit",
      user: retainedAuthor,
    };
    const raw = { issueComments: [issue], reviewComments: [review, reply] };
    const before = JSON.stringify(raw);
    const expected = JSON.stringify(
      {
        issueComments: [retainedIssue],
        reviewComments: [retainedReview, reply],
      },
      null,
      2,
    );

    const path = await fetchAndStoreComments(
      mockCommentPages([raw.issueComments], [raw.reviewComments]),
      "owner",
      "repo",
      42,
      tempDir,
    );

    expect(path).toBe(join(tempDir, "droid-prompts", "existing_comments.json"));
    expect(await fsPromises.readFile(path, "utf8")).toBe(expected);
    expect(JSON.stringify(raw)).toBe(before);
  });

  it("drops absent or invalid authors and retains authorized comments on later pages", async () => {
    const retainedActors = {
      user: { login: "first-page-author", id: 12 },
      performed_via_github_app: { id: 9, owner: { login: "page-app-owner" } },
    };
    const decoratedActors = {
      user: {
        ...retainedActors.user,
        url: "https://example.invalid/first-page-author",
      },
      performed_via_github_app: {
        ...retainedActors.performed_via_github_app,
        owner: {
          ...retainedActors.performed_via_github_app.owner,
          avatar_url: "https://example.invalid/first-page-app-owner",
        },
      },
    };
    const issueTail = Array.from({ length: 99 }, (_, i) => ({ id: 98 - i }));
    const reviewTail = Array.from({ length: 99 }, (_, i) => ({ id: 198 - i }));
    const firstIssuePage = Object.freeze([
      { id: 99, ...decoratedActors },
      ...issueTail,
    ]);
    const firstReviewPage = Object.freeze([
      { id: 199, ...decoratedActors },
      ...reviewTail,
    ]);
    const before = JSON.stringify([firstIssuePage, firstReviewPage]);
    const untouched = [
      { id: 200, user: null, performed_via_github_app: null, reactions: null },
      { id: 201, performed_via_github_app: { id: 7, owner: null } },
      { id: 202, performed_via_github_app: { id: 8 } },
      { id: 203, user: {}, performed_via_github_app: { owner: {} } },
      {
        id: 204,
        user: [{ url: "https://example.invalid/untouched" }],
        performed_via_github_app: { owner: "unchanged" },
        reactions: [],
      },
    ];
    const retainedLast = { id: 205, user: { login: "later-author", id: 13 } };
    const last = {
      ...retainedLast,
      user: { ...retainedLast.user, url: "https://example.invalid/author" },
    };

    const path = await fetchAndStoreComments(
      mockCommentPages(
        [firstIssuePage, [...untouched, last]],
        [firstReviewPage, [last]],
      ),
      "owner",
      "repo",
      42,
      tempDir,
    );

    expect(await fsPromises.readFile(path, "utf8")).toBe(
      JSON.stringify(
        {
          issueComments: [{ id: 99, ...retainedActors }, retainedLast],
          reviewComments: [{ id: 199, ...retainedActors }, retainedLast],
        },
        null,
        2,
      ),
    );
    expect(JSON.stringify([firstIssuePage, firstReviewPage])).toBe(before);
  });

  it("serializes valid redacted JSON for existing_comments.json and fill_comments.json", async () => {
    const envSecret = "synthetic-comment-token-secret";
    const multilineKey = "synthetic-comment-key-1\nsynthetic-comment-key-2";
    const previousGithubToken = process.env.GITHUB_TOKEN;
    const previousAppKey = process.env.APP_PRIVATE_KEY;
    process.env.GITHUB_TOKEN = envSecret;
    process.env.APP_PRIVATE_KEY = multilineKey;
    const writer = { login: "reviewer", id: 11 };
    const risky = [
      {
        id: 1,
        user: writer,
        body: "Missing required password:",
        future_metadata: { [envSecret]: "nested-secret-key" },
      },
      {
        id: 2,
        user: writer,
        body: 'Callback https://example.invalid/cb?token=synthetic_url_tok_99 and secret: synthetic_bare_val"tail',
      },
      {
        id: 3,
        user: writer,
        body: `Truncated:\n-----BEGIN RSA PRIVATE KEY-----\nsynthetic_pem_chunk\n${multilineKey}\n${envSecret}`,
      },
    ];
    const baseClient = mockCommentPages([risky], [risky]);
    const client = {
      rest: {
        ...baseClient.rest,
        pulls: {
          ...baseClient.rest.pulls,
          listReviews: async () => ({
            data: risky.map((c) => ({ ...c, state: "COMMENTED" })),
          }),
        },
      },
    } as unknown as Parameters<typeof fetchAndStoreComments>[0];

    try {
      const commentsPath = await fetchAndStoreComments(
        client,
        "owner",
        "repo",
        42,
        tempDir,
      );
      const fillPath = await fetchAndStoreFillComments(
        client,
        "owner",
        "repo",
        42,
        tempDir,
      );
      if (!fillPath) throw new Error("Expected fill_comments.json path");

      const commentsRaw = await fsPromises.readFile(commentsPath, "utf8");
      const fillRaw = await fsPromises.readFile(fillPath, "utf8");
      const commentsParsed = JSON.parse(commentsRaw);
      const fillParsed = JSON.parse(fillRaw);

      expect(commentsParsed.issueComments).toHaveLength(3);
      expect(commentsParsed.reviewComments).toHaveLength(3);
      expect(commentsParsed.issueComments[0].future_metadata).toEqual({
        "[REDACTED]": "nested-secret-key",
      });
      expect(fillParsed.issueComments).toHaveLength(3);
      expect(fillParsed.reviews).toHaveLength(3);
      for (const raw of [commentsRaw, fillRaw]) {
        for (const secret of [
          "synthetic_url_tok_99",
          "synthetic_bare_val",
          "synthetic_pem_chunk",
          "synthetic-comment-key-1",
          "synthetic-comment-key-2",
          envSecret,
        ]) {
          expect(raw).not.toContain(secret);
        }
      }
    } finally {
      if (previousGithubToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = previousGithubToken;
      if (previousAppKey === undefined) delete process.env.APP_PRIVATE_KEY;
      else process.env.APP_PRIVATE_KEY = previousAppKey;
    }
  });
});
