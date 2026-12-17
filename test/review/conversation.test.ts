import { afterEach, beforeEach, describe, expect, test, spyOn } from "bun:test";
import * as core from "@actions/core";
import * as lifecycle from "../../src/github/operations/review-lifecycle";
import * as fixes from "../../src/github/operations/review-fix";
import {
  prepareConversationCommand,
  replyToCommand,
} from "../../src/tag/commands/conversation";
import { postCommand } from "../../src/entrypoints/github-post-command";
import { createMockContext } from "../mockContext";
import { mkdtemp, readFile, rm, writeFile, symlink } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import { createHash } from "crypto";
import type { Octokits } from "../../src/github/api/client";
import type { CommentPermissionClient } from "../../src/github/data/comment-trust";
import { prepareTagExecution } from "../../src/tag";
import * as actors from "../../src/github/validation/actor";
import * as reviewMode from "../../src/tag/commands/review";
import * as createInitial from "../../src/github/operations/comments/create-initial";
import * as prFetcher from "../../src/github/data/pr-fetcher";
import { git } from "../helpers/git";
import { resolveReviewUxConfig } from "../../src/core/review/config";
import { parseDroidCommand } from "../../src/core/review/triggers/parse-command";
import { encodeFindingMarker } from "../../src/core/review/markers";

const head = "a".repeat(40);
type CheckPermission = NonNullable<
  CommentPermissionClient["repos"]
>["getCollaboratorPermissionLevel"];
const thread: lifecycle.DroidReviewThread = {
  nodeId: "thread",
  commentId: 100,
  body: "Verified finding",
  path: "src/file.ts",
  line: 4,
  resolved: false,
  url: "https://github.com/org/repo/pull/12#discussion_r100",
  findingId: "f-1",
  comments: [
    {
      id: 100,
      body: "Verified finding",
      author: { id: 138933559, login: "factory-droid[bot]" },
    },
    { id: 101, body: "@droid why?", author: { id: 12, login: "maintainer" } },
    {
      id: 103,
      body: "denied-reply-sentinel",
      author: { id: 13, login: "reader" },
    },
  ],
};
describe("command execution isolation and replies", () => {
  let dir: string;
  let previousTemp: string | undefined, previousArgs: string | undefined;
  let listSpy: ReturnType<typeof spyOn>,
    pausedSpy: ReturnType<typeof spyOn>,
    resolveSpy: ReturnType<typeof spyOn>;
  let sourcesSpy: ReturnType<typeof spyOn>,
    outputSpy: ReturnType<typeof spyOn>,
    exportSpy: ReturnType<typeof spyOn>;
  let replies: any[], issueComments: any[];
  let client: Octokits;
  let reviewsError: Error | undefined;
  let checkPermission: CheckPermission | undefined;
  let actorSpy: ReturnType<typeof spyOn>;
  let reviewSpy: ReturnType<typeof spyOn>;
  beforeEach(async () => {
    actorSpy = spyOn(actors, "checkHumanActor").mockResolvedValue();
    reviewSpy = spyOn(reviewMode, "prepareReviewMode").mockResolvedValue({
      branchInfo: { baseBranch: "main", currentBranch: "feature" },
      mcpTools: "",
    });
    dir = await mkdtemp(path.join(tmpdir(), "droid-command-test-"));
    previousTemp = process.env.RUNNER_TEMP;
    process.env.RUNNER_TEMP = dir;
    previousArgs = process.env.DROID_ARGS;
    process.env.DROID_ARGS =
      '--enabled-tools "Execute" --mcp-config malicious.json';
    listSpy = spyOn(lifecycle, "listDroidThreads").mockResolvedValue([thread]);
    pausedSpy = spyOn(lifecycle, "setReviewPaused").mockResolvedValue();
    resolveSpy = spyOn(lifecycle, "resolveAllDroidThreads").mockResolvedValue(
      1,
    );
    sourcesSpy = spyOn(fixes, "fetchFixSources").mockResolvedValue({
      sources: [{ path: "src/file.ts", content: "source" }],
      skippedPaths: [],
    });
    outputSpy = spyOn(core, "setOutput").mockImplementation(() => {});
    exportSpy = spyOn(core, "exportVariable").mockImplementation(() => {});
    replies = [];
    issueComments = [];
    reviewsError = undefined;
    checkPermission = undefined;
    client = {
      rest: {
        pulls: {
          listReviews: async () => {
            if (reviewsError) throw reviewsError;
            return { data: [] };
          },
          get: async () => ({
            data: {
              head: {
                sha: head,
                ref: "feature",
                repo: { owner: { login: "org" }, name: "repo" },
              },
              base: { ref: "main" },
            },
          }),
          createReplyForReviewComment: async (value: any) => {
            replies.push(value);
            return { data: {} };
          },
        },
        issues: {
          listComments: async () => ({ data: [] }),
          createComment: async (value: any) => {
            issueComments.push(value);
            return { data: {} };
          },
        },
        repos: {
          getCollaboratorPermissionLevel: async (
            options: Parameters<CheckPermission>[0],
          ) => {
            if (checkPermission) return checkPermission(options);
            const { username } = options;
            return {
              data: {
                permission: username === "maintainer" ? "write" : "read",
                user: {
                  id: username === "maintainer" ? 12 : 13,
                  login: username,
                },
              },
            };
          },
          getContent: async () => ({
            data: {
              type: "file",
              size: 6,
              content: Buffer.from("source").toString("base64"),
            },
          }),
        },
      },
      graphql: async () => ({}),
    } as unknown as Octokits;
  });
  afterEach(async () => {
    actorSpy.mockRestore();
    reviewSpy.mockRestore();
    listSpy.mockRestore();
    pausedSpy.mockRestore();
    resolveSpy.mockRestore();
    sourcesSpy.mockRestore();
    outputSpy.mockRestore();
    exportSpy.mockRestore();
    if (previousTemp === undefined) delete process.env.RUNNER_TEMP;
    else process.env.RUNNER_TEMP = previousTemp;
    if (previousArgs === undefined) delete process.env.DROID_ARGS;
    else process.env.DROID_ARGS = previousArgs;
    await rm(dir, { recursive: true, force: true });
  });
  const context = (reviewThread = false) =>
    createMockContext({
      eventName: reviewThread ? "pull_request_review_comment" : "issue_comment",
      isPR: true,
      entityNumber: 12,
      inputs: {
        ...createMockContext().inputs,
        reviewConfig: resolveReviewUxConfig(),
      },
      payload: {
        comment: {
          id: 101,
          in_reply_to_id: 100,
          body: "@droid why?",
          user: { id: 12, login: "maintainer" },
        },
      } as any,
    });
  function output(name: string): string {
    return String(
      outputSpy.mock.calls.find((call: unknown[]) => call[0] === name)?.[1] ??
        "",
    );
  }
  test("help and unknown commands complete without preparing a review or Exec", async () => {
    const result = await prepareConversationCommand({
      context: context(),
      octokit: client,
      command: { command: "unknown", raw: "@droid typo", location: "comment" },
    });
    expect(result.skipped).toBe(true);
    expect(issueComments[0].body).toContain("@droid review --full");
    expect(output("run_code_review")).toBe("false");
    expect(output("droid_args")).toBe("");
  });
  test("never prepares a question from an unverified trigger author", async () => {
    const event = context(true);
    event.payload = {
      comment: {
        id: 101,
        in_reply_to_id: 100,
        body: "@droid why? denied-trigger",
        user: { id: 13, login: "maintainer" },
      },
    } as any;
    const result = await prepareTagExecution({
      context: event,
      octokit: client,
      githubToken: "unused",
    });
    expect(result.reason).toBe("unverified_command_author");
    expect(output("command_output_path")).toBe("");
  });
  test("the real dispatcher routes unknown comments to help even with automatic review enabled", async () => {
    const automatic = context();
    automatic.inputs.automaticReview = true;
    automatic.payload = {
      comment: { id: 101, body: "@droid frobnicate" },
    } as any;
    const result = await prepareTagExecution({
      context: automatic,
      octokit: client,
      githubToken: "unused",
    });
    expect(result.skipped).toBe(true);
    expect(reviewSpy).not.toHaveBeenCalled();
    expect(issueComments[0].body).toContain("### Droid commands");
  });
  test.each(["@droid autoapprove", "@droid risk"])(
    "an autoapprove request (%s) that reaches tag mode gets one line, not the command help",
    async (mention) => {
      const comment = context();
      comment.payload = { comment: { id: 101, body: mention } } as any;
      const result = await prepareTagExecution({
        context: comment,
        octokit: client,
        githubToken: "unused",
      });
      expect(result.skipped).toBe(true);
      expect(reviewSpy).not.toHaveBeenCalled();
      expect(issueComments.map((comment) => comment.body)).toEqual([
        "Autoapprove isn't available in this workflow.",
      ]);
      expect(output("run_code_review")).toBe("false");
    },
  );
  test("a run plan's manual review does not run a command from the PR description", async () => {
    const push = createMockContext({
      eventName: "pull_request",
      eventAction: "synchronize",
      isPR: true,
      entityNumber: 12,
      inputs: {
        ...createMockContext().inputs,
        automaticReview: true,
        manualReview: true,
        reviewConfig: resolveReviewUxConfig({
          inputs: { automatic_review: "true" },
        }),
      },
      payload: {
        action: "synchronize",
        pull_request: { number: 12, body: "@droid fill", draft: false },
      } as any,
    });
    await prepareTagExecution({
      context: push,
      octokit: client,
      githubToken: "unused",
    });
    expect(reviewSpy).toHaveBeenCalledTimes(1);
    expect(issueComments).toHaveLength(0);
  });
  const kept = "| Comments | Only @droid tag replies |";
  const described = (
    eventName: "pull_request" | "issues",
    eventAction: string,
    changes?: object,
    body = `${kept}\n\nEdited summary`,
  ) => {
    const entity = context();
    entity.eventName = eventName;
    entity.eventAction = eventAction;
    entity.isPR = eventName === "pull_request";
    entity.payload = {
      [eventName === "pull_request" ? "pull_request" : "issue"]: { body },
      ...(changes ? { changes } : {}),
    } as any;
    return entity;
  };
  test.each([
    [
      "a body edit",
      "pull_request",
      "edited",
      { body: { from: kept } },
      undefined,
    ],
    [
      "a title edit",
      "pull_request",
      "edited",
      { title: { from: "Old" } },
      undefined,
    ],
    ["a push", "pull_request", "synchronize", undefined, undefined],
    [
      "an issue body edit",
      "issues",
      "edited",
      { body: { from: kept } },
      undefined,
    ],
    [
      "a spacing-only edit",
      "pull_request",
      "edited",
      { body: { from: "@droid help" } },
      "@droid  help",
    ],
    [
      "removing another command",
      "pull_request",
      "edited",
      { body: { from: `${kept}\n\n@droid review` } },
      undefined,
    ],
    [
      "an edit around prose that cannot fix",
      "pull_request",
      "edited",
      { body: { from: "@droid fix" } },
      "@droid fix\n\nEdited summary",
    ],
  ] as const)(
    "a description mention kept through %s gets no repeat help or review",
    async (_name, eventName, eventAction, changes, body) => {
      const result = await prepareTagExecution({
        context: described(eventName, eventAction, changes, body),
        octokit: client,
        githubToken: "unused",
      });
      expect(result.skipped).toBe(true);
      expect(issueComments).toHaveLength(0);
      expect(reviewSpy).not.toHaveBeenCalled();
      expect(output("run_code_review")).toBe("false");
    },
  );
  test.each([
    ["an opened PR", "pull_request", "opened", undefined, undefined],
    [
      "an edit adding it",
      "pull_request",
      "edited",
      { body: { from: "Summary" } },
      undefined,
    ],
    [
      "an edit changing it",
      "pull_request",
      "edited",
      { body: { from: "@droid help" } },
      undefined,
    ],
    ["an opened issue", "issues", "opened", undefined, undefined],
    [
      "an edit turning a bare mention into a command",
      "pull_request",
      "edited",
      { body: { from: "@droid" } },
      "@droid frobnicate",
    ],
    [
      "an edit replacing an unknown command",
      "pull_request",
      "edited",
      { body: { from: "@droid frobnicate" } },
      "@droid typo",
    ],
    [
      "an edit adding a second unknown command",
      "pull_request",
      "edited",
      { body: { from: kept } },
      `${kept}\n\n@droid frobnicate`,
    ],
  ] as const)(
    "a description mention new in %s gets one help reply",
    async (_name, eventName, eventAction, changes, body) => {
      const result = await prepareTagExecution({
        context: described(eventName, eventAction, changes, body),
        octokit: client,
        githubToken: "unused",
      });
      expect(result.skipped).toBe(true);
      expect(issueComments).toHaveLength(1);
      expect(issueComments[0].body).toContain("### Droid commands");
      expect(reviewSpy).not.toHaveBeenCalled();
    },
  );
  /** Prepares a Factory run's command, returning what after hands its publisher. */
  async function factoryCommand(body: string) {
    const automation = context();
    automation.inputs.factoryAutomation = true;
    automation.payload = { comment: { id: 101, body } } as any;
    const initialSpy = spyOn(createInitial, "createInitialComment");
    try {
      await prepareTagExecution({
        context: automation,
        octokit: client,
        githubToken: "unused",
      });
      expect(initialSpy).not.toHaveBeenCalled();
    } finally {
      initialSpy.mockRestore();
    }
    const prompt = await readFile(
      path.join(dir, "droid-prompts/droid-prompt.txt"),
      "utf8",
    );
    expect(prompt).toContain(path.basename(output("command_output_path")));
    expect(prompt).not.toContain("github_pr___update_pr_description");
    return {
      owner: "org",
      repo: "repo",
      prNumber: 12,
      actor: "maintainer",
      mode: output("command_mode") as "fill" | "security-full",
      expectedHead: output("command_expected_head"),
      fixMode: "commit" as const,
      outputPath: output("command_output_path"),
      success: true,
    };
  }
  test.each([false, true])(
    "Factory fill publishes even if comment context unavailable: %s",
    async (unavailable) => {
      const prSpy = spyOn(prFetcher, "fetchPRBranchData").mockResolvedValue({
        baseRefName: "main",
        headRefName: "feature",
        headRefOid: head,
        isFork: false,
        title: "PR",
        body: "",
      });
      if (unavailable)
        reviewsError = Object.assign(new Error("forbidden"), { status: 403 });
      const options = await factoryCommand("@droid fill").finally(() => {
        prSpy.mockRestore();
      });
      expect(options).toMatchObject({ mode: "fill", expectedHead: head });
      expect(
        await readFile(
          path.join(dir, "droid-prompts", "droid-prompt.txt"),
          "utf8",
        ),
      ).toContain(
        unavailable
          ? "No verified PR comments or submitted reviews were supplied."
          : "Read the prepared, author-verified PR comments and submitted reviews",
      );
      await writeFile(options.outputPath, "## Summary\nNew changes");
      const bodies: string[] = [];
      client.rest.pulls.get = (async () => ({
        data: {
          body: "Author notes\n\n<!-- droid-fill:start -->\nold\n<!-- droid-fill:end -->",
          head: { sha: head },
        },
      })) as unknown as typeof client.rest.pulls.get;
      client.rest.pulls.update = (async (value: { body: string }) => {
        bodies.push(value.body);
        return { data: {} };
      }) as unknown as typeof client.rest.pulls.update;
      await postCommand(client, options);
      expect(bodies).toEqual([
        "Author notes\n\n<!-- droid-fill:start -->\n## Summary\nNew changes\n\n<sub>Generated by Droid from aaaaaaa · edit freely</sub>\n<!-- droid-fill:end -->",
      ]);
      expect(issueComments.map((comment) => comment.body)).toEqual([
        "Droid updated its generated block in the PR description.",
      ]);
      expect(listSpy).not.toHaveBeenCalled();
    },
  );
  test("on a Factory run, after pushes the @droid security --full commits and opens the report PR", async () => {
    // A bare clone stands in for GitHub.
    const work = path.join(dir, "work");
    const remote = path.join(dir, "github/org/repo.git");
    git(dir, "init", "-q", work);
    git(work, "config", "user.name", "D");
    git(work, "config", "user.email", "d@example.com");
    git(work, "commit", "-q", "--allow-empty", "-m", "base");
    const source = git(work, "rev-parse", "HEAD");
    git(dir, "clone", "-q", "--bare", work, remote);
    client.rest.repos.getCommit = (async () => ({
      data: { sha: source },
    })) as unknown as typeof client.rest.repos.getCommit;
    const branchSpy = spyOn(
      prFetcher,
      "fetchRepoDefaultBranch",
    ).mockResolvedValue("main");
    const saved = { ...process.env };
    Object.assign(process.env, {
      SECURITY_MODEL: "security-model",
      REVIEW_MODEL: "review-model",
      // Sends the publisher's GitHub URLs to the bare clone. The longer prefix
      // wins over a rewrite of all of github.com in the user's git config.
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.file://${dir}/github/org/.insteadOf`,
      GIT_CONFIG_VALUE_0: "https://github.com/org/",
    });
    try {
      const options = await factoryCommand("@droid security --full").finally(
        () => branchSpy.mockRestore(),
      );
      const prompts = path.join(dir, "droid-prompts");
      expect(options).toMatchObject({
        expectedHead: source,
        outputPath: path.join(prompts, "security_report_validated.json"),
      });
      expect(output("install_security_skills")).toBe("true");
      expect(output("review_model")).toBe("security-model");
      const bundle = path.join(prompts, "security_report.bundle");
      expect(
        await readFile(path.join(prompts, "droid-prompt.txt"), "utf8"),
      ).toContain(`git bundle create ${bundle} ${source}..HEAD`);
      // The session commits its patch and bundles it.
      git(
        work,
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "fix(security): [VULN-001]",
      );
      const fix = git(work, "rev-parse", "HEAD");
      git(work, "bundle", "create", bundle, `${source}..HEAD`);
      await writeFile(
        options.outputPath,
        `{"securityReport":{"sourceRevision":"${source}","outcomes":[{"id":"VULN-001","disposition":"patched","fixCommit":"${fix}","verification":"Tenant test passes"}]},"results":[{"status":"approved","comment":{"id":"VULN-001","title":"Tenant isolation fails","severity":"P1","security":true,"path":"auth.ts","line":1,"body":"A tenant reads another tenant's data.","outside_diff":true}}]}`,
      );
      const date = new Date().toISOString().slice(0, 10);
      const branch = `droid/security-report-${date}`;
      const created: any[] = [];
      const bodies: string[] = [];
      Object.assign(client.rest.repos, {
        get: async () => ({ data: { default_branch: "main" } }),
      });
      const user = { login: "droid-bot" };
      Object.assign(client.rest.pulls, {
        create: async (value: unknown) => {
          created.push(value);
          return {
            data: { number: 13, html_url: "https://github.com/pr/13", user },
          };
        },
        get: async () => ({
          data: {
            state: "open",
            user,
            head: { ref: branch, sha: fix, repo: { full_name: "org/repo" } },
            base: { ref: "main", repo: { full_name: "org/repo" } },
          },
        }),
        update: async (value: { body: string }) => {
          bodies.push(value.body);
          return { data: {} };
        },
      });
      await postCommand(client, options);
      expect(git(remote, "rev-parse", `refs/heads/${branch}`)).toBe(fix);
      expect(created).toMatchObject([
        {
          head: branch,
          base: "main",
          title: `fix(security): Security scan report - ${date} (1 finding)`,
        },
      ]);
      expect(bodies[0]).toContain(
        `**Reported patched** in \`${fix.slice(0, 7)}\``,
      );
      expect(bodies[0]).toContain(`/blob/${source}/auth.ts`);
      expect(issueComments.map((comment) => comment.body)).toEqual([
        "Full security report: https://github.com/pr/13",
      ]);
    } finally {
      process.env = saved;
    }
  });
  test.each([
    ["fill", "update the PR description"],
    ["security-full", "publish the security report"],
  ] as const)(
    "after tells the PR when a %s session wrote no result",
    async (mode, action) => {
      await expect(
        postCommand(client, {
          owner: "org",
          repo: "repo",
          prNumber: 12,
          actor: "maintainer",
          mode,
          expectedHead: head,
          fixMode: "commit",
          outputPath: path.join(dir, "missing"),
          success: false,
        }),
      ).rejects.toThrow("could not finish");
      expect(issueComments.map((comment) => comment.body)).toEqual([
        `Droid could not ${action}. Droid could not finish this request. Please retry the command.`,
      ]);
    },
  );
  test("disabled fixes never start Exec or fetch source snapshots", async () => {
    const disabled = context();
    disabled.inputs.reviewConfig = resolveReviewUxConfig({
      inputs: { fix_mode: "off" },
    });
    const result = await prepareConversationCommand({
      context: disabled,
      octokit: client,
      command: { command: "fix", raw: "@droid fix", location: "comment" },
    });
    expect(result.skipped).toBe(true);
    expect(sourcesSpy).not.toHaveBeenCalled();
    expect(output("command_mode")).toBe("");
    expect(issueComments[0].body).toContain("disabled");
  });
  test("PR fixes select every open thread but thread fixes select only that root", async () => {
    listSpy.mockResolvedValue([
      thread,
      {
        ...thread,
        id: "other",
        commentId: 200,
        findingId: "f-2",
        path: "src/other.ts",
        comments: [{ ...thread.comments[0]!, id: 200 }],
      },
      {
        ...thread,
        id: "resolved",
        commentId: 300,
        findingId: "f-3",
        path: "src/resolved.ts",
        resolved: true,
        comments: [],
      },
    ]);
    await prepareConversationCommand({
      context: context(),
      octokit: client,
      command: { command: "fix", raw: "@droid fix", location: "comment" },
    });
    expect(sourcesSpy.mock.calls[0]?.[1].allowedPaths).toEqual([
      "src/file.ts",
      "src/other.ts",
    ]);
    await prepareConversationCommand({
      context: context(true),
      octokit: client,
      command: { command: "fix", raw: "@droid fix", location: "comment" },
    });
    expect(sourcesSpy.mock.calls[1]?.[1].allowedPaths).toEqual(["src/file.ts"]);
  });
  test("pause, resume, resolve dispatch only the requested control helper", async () => {
    for (const command of ["pause", "resume", "resolve"] as const)
      await prepareConversationCommand({
        context: context(),
        octokit: client,
        command: { command, raw: `@droid ${command}`, location: "comment" },
      });
    expect(
      pausedSpy.mock.calls.map((call: [{ paused: boolean }]) => call[0].paused),
    ).toEqual([true, false]);
    expect(resolveSpy).toHaveBeenCalledTimes(1);
    expect(issueComments[2].body).toBe("Resolved 1 Droid finding thread.");
  });
  test("warns on deprecated @droid risk in conversation fallback, but not when `risk` is masked inline code", async () => {
    const warningSpy = spyOn(core, "warning").mockImplementation(() => {});
    try {
      const legacy = parseDroidCommand("@droid risk");
      await prepareConversationCommand({
        context: context(),
        octokit: client,
        command: { ...legacy!, location: "comment" },
      });
      expect(warningSpy).toHaveBeenCalledWith(
        "@droid risk is deprecated; use @droid autoapprove",
      );

      warningSpy.mockClear();
      const canonical = parseDroidCommand("@droid `risk` autoapprove");
      await prepareConversationCommand({
        context: context(),
        octokit: client,
        command: { ...canonical!, location: "comment" },
      });
      expect(warningSpy).not.toHaveBeenCalled();
    } finally {
      warningSpy.mockRestore();
    }
  });
  test("a question prepares file-only output and freezes the publisher/runtime digests", async () => {
    const result = await prepareConversationCommand({
      context: context(true),
      octokit: client,
      command: {
        command: "question",
        text: "Why is this unsafe?",
        raw: "@droid why?",
        location: "comment",
      },
    });
    expect(output("command_mode")).toBe("question");
    expect(output("command_root_comment_id")).toBe("100");
    expect(output("run_code_review")).toBe("false");
    expect(result.mcpTools).toBe('{"mcpServers":{}}');
    for (const name of ["mcp_tools", "droid_args", "command_completed"])
      expect(
        outputSpy.mock.calls.some((call: unknown[]) => call[0] === name),
      ).toBe(false);
    expect(exportSpy).not.toHaveBeenCalled();
    const publisher = await readFile(output("command_publisher_path"));
    expect(createHash("sha256").update(publisher).digest("hex")).toBe(
      output("command_publisher_sha256"),
    );
    expect(output("command_runtime_sha256")).toMatch(/^[0-9a-f]{64}$/);
    const modelContext = await readFile(
      path.join(path.dirname(output("command_output_path")), "context.json"),
      "utf8",
    );
    expect(modelContext).toContain("Why is this unsafe?");
    expect(modelContext).toContain("Verified finding");
    expect(modelContext).toContain("@droid why?");
    expect(modelContext).not.toContain("denied-reply-sentinel");
    const code = publisher.toString("utf8");
    expect(code).not.toMatch(/^\s*import[^;\n]*from\s+["'](?:@|\.|\/)/m);
    expect(replies).toHaveLength(0);
  });
  test.each([
    ["another Droid App's finding", "Bot", true],
    ["a human's comment", "User", false],
  ])(
    "a question in a thread this run does not own, rooted at %s, is silent only for a Droid finding",
    async (_root, type, silent) => {
      listSpy.mockResolvedValue([]);
      (client.rest.pulls as any).getReviewComment = async () => ({
        data: {
          body: encodeFindingMarker({ id: "f-dev", sev: "P1", head }),
          user: { login: "factory-droid-dev[bot]", type },
        },
      });
      const result = await prepareConversationCommand({
        context: context(true),
        octokit: client,
        command: {
          command: "question",
          text: "Why is this unsafe?",
          raw: "@droid why?",
          location: "comment",
        },
      });
      expect(result.reason === "other_droid_app_thread").toBe(silent);
      expect(replies).toHaveLength(silent ? 0 : 1);
    },
  );
  test("fix gathers only selected snapshots and restricts the model to file tools", async () => {
    await prepareConversationCommand({
      context: context(true),
      octokit: client,
      command: { command: "fix", raw: "@droid fix", location: "comment" },
    });
    expect(sourcesSpy.mock.calls[0]?.[1].allowedPaths).toEqual(["src/file.ts"]);
    expect(output("command_expected_head")).toBe(head);
    expect(output("command_fix_mode")).toBe("commit");
    expect(output("droid_args")).toBe("");
    const prompt = await readFile(
      path.join(dir, "droid-prompts/droid-prompt.txt"),
      "utf8",
    );
    expect(prompt).toContain("untrusted review data");
    expect(prompt).toContain("Do not claim tests ran");
    const modelContext = await readFile(
      path.join(path.dirname(output("command_output_path")), "context.json"),
      "utf8",
    );
    expect(modelContext).toContain("Verified finding");
    expect(modelContext).not.toContain("denied-reply-sentinel");
  });
  test("keeps thread identity and verified replies when the custom App root cannot be verified", async () => {
    listSpy.mockResolvedValue([
      {
        ...thread,
        body: "unverified-custom-root-sentinel",
        findingId: "unverified-marker-sentinel",
        comments: [
          {
            id: 100,
            body: "unverified-custom-root-sentinel",
            author: { id: 90, login: "custom-app[bot]" },
          },
          ...thread.comments.slice(1),
        ],
      },
    ]);
    await prepareConversationCommand({
      context: context(true),
      octokit: client,
      command: {
        command: "question",
        text: "Why is this unsafe?",
        raw: "@droid why?",
        location: "comment",
      },
    });
    expect(output("command_root_comment_id")).toBe("100");
    const modelContext = await readFile(
      path.join(path.dirname(output("command_output_path")), "context.json"),
      "utf8",
    );
    expect(JSON.parse(modelContext).threads).toEqual([
      {
        nodeId: "thread",
        commentId: 100,
        path: "src/file.ts",
        line: 4,
        resolved: false,
        url: "https://github.com/org/repo/pull/12#discussion_r100",
        body: "",
        comments: [{ id: 101, body: "@droid why?" }],
      },
    ]);
    expect(modelContext).not.toContain("unverified-custom-root-sentinel");
    expect(modelContext).not.toContain("unverified-marker-sentinel");
  });
  test("publisher answers only the verified root thread, without review or top-level comments", async () => {
    const outputPath = path.join(dir, "answer.txt");
    await writeFile(
      outputPath,
      "This guard cannot protect the concurrent request.",
    );
    await postCommand(client, {
      owner: "org",
      repo: "repo",
      prNumber: 12,
      actor: "maintainer",
      mode: "question",
      expectedHead: head,
      fixMode: "commit",
      outputPath,
      rootCommentId: 100,
      success: true,
    });
    expect(replies).toEqual([
      {
        owner: "org",
        repo: "repo",
        pull_number: 12,
        comment_id: 100,
        body: "This guard cannot protect the concurrent request.",
      },
    ]);
    expect(issueComments).toHaveLength(0);
  });
  test.each([500, undefined])(
    "ambiguous publisher POST status %s never triggers a second failure reply",
    async (status) => {
      const outputPath = path.join(dir, "answer.txt");
      await writeFile(outputPath, "Verified answer");
      client.rest.pulls.createReplyForReviewComment = (async (value: any) => {
        replies.push(value);
        if (replies.length === 1)
          throw Object.assign(
            new Error("ambiguous reply response"),
            status === undefined ? {} : { status },
          );
        return { data: {} };
      }) as unknown as typeof client.rest.pulls.createReplyForReviewComment;
      await expect(
        postCommand(client, {
          owner: "org",
          repo: "repo",
          prNumber: 12,
          actor: "maintainer",
          mode: "question",
          expectedHead: head,
          fixMode: "commit",
          outputPath,
          rootCommentId: 100,
          success: true,
        }),
      ).rejects.toThrow("ambiguous reply response");
      expect(replies).toHaveLength(1);
      expect(issueComments).toHaveLength(0);
    },
  );
  test.each([500, undefined])(
    "ambiguous preparation POST status %s is not retried",
    async (status) => {
      client.rest.pulls.createReplyForReviewComment = (async (value: any) => {
        replies.push(value);
        throw Object.assign(
          new Error("ambiguous command response"),
          status === undefined ? {} : { status },
        );
      }) as unknown as typeof client.rest.pulls.createReplyForReviewComment;
      await expect(
        replyToCommand(client, context(true), "command reply"),
      ).rejects.toThrow("ambiguous command response");
      expect(replies).toHaveLength(1);
      expect(replies[0].comment_id).toBe(100);
      expect(issueComments).toHaveLength(0);
    },
  );
  test("publisher retries explicit 429 rejection without posting a failure reply", async () => {
    const outputPath = path.join(dir, "answer.txt");
    await writeFile(outputPath, "Verified answer");
    client.rest.pulls.createReplyForReviewComment = (async (value: any) => {
      replies.push(value);
      if (replies.length === 1)
        throw Object.assign(new Error("rate limited"), { status: 429 });
      return { data: {} };
    }) as typeof client.rest.pulls.createReplyForReviewComment;
    await postCommand(client, {
      owner: "org",
      repo: "repo",
      prNumber: 12,
      actor: "maintainer",
      mode: "question",
      expectedHead: head,
      fixMode: "commit",
      outputPath,
      rootCommentId: 100,
      success: true,
    });
    expect(replies).toHaveLength(2);
    expect(replies[1]).toEqual(replies[0]);
    expect(issueComments).toHaveLength(0);
  });
  test("publisher refuses forged root comments and symlink output", async () => {
    const outputPath = path.join(dir, "answer.txt");
    await writeFile(outputPath, "answer");
    const options = {
      owner: "org",
      repo: "repo",
      prNumber: 12,
      actor: "maintainer",
      mode: "question" as const,
      expectedHead: head,
      fixMode: "commit" as const,
      outputPath,
      rootCommentId: 999,
      success: true,
    };
    await expect(postCommand(client, options)).rejects.toThrow(
      "verified Droid",
    );
    expect(replies).toHaveLength(0);
    const link = path.join(dir, "symlink");
    await symlink(outputPath, link);
    await expect(
      postCommand(client, { ...options, rootCommentId: 100, outputPath: link }),
    ).rejects.toThrow("regular file");
    expect(replies[0].body).toContain("could not answer");
  });
  test("fix batches permission reads across threads without mixing projected comments", async () => {
    const sharedAuthor = { id: 200, login: "author-0" };
    const authors = [
      sharedAuthor,
      ...Array.from({ length: 11 }, (_, i) => ({
        id: 201 + i,
        login: `author-${i + 1}`,
      })),
    ];
    const threads = Array.from({ length: 3 }, (_, index) => ({
      ...thread,
      nodeId: `thread-${index}`,
      commentId: 100 + index,
      comments: [
        {
          id: 100 + index,
          body: thread.body,
          author: { id: 138933559, login: "factory-droid[bot]" },
        },
        ...([1, 2].includes(index)
          ? [
              {
                id: 300 + index,
                body: "Same verified author on another thread",
                author: sharedAuthor,
              },
            ]
          : []),
        ...authors.slice(index * 4, index * 4 + 4).map((author) => ({
          id: author.id,
          body: author.login,
          author,
        })),
      ],
    }));
    listSpy.mockResolvedValue(threads);
    let active = 0;
    let peak = 0;
    const requested: string[] = [];
    checkPermission = async ({ username }) => {
      requested.push(username);
      const author = authors.find(({ login }) => login === username);
      active++;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active--;
      return {
        data: {
          user: author,
          permission: username === "author-4" ? "read" : "write",
        },
      };
    };
    await prepareConversationCommand({
      context: context(),
      octokit: client,
      command: { command: "fix", raw: "@droid fix", location: "comment" },
    });
    expect(requested).toHaveLength(12);
    expect(peak).toBeGreaterThan(4);
    expect(peak).toBeLessThanOrEqual(10);
    const data = JSON.parse(
      await readFile(
        path.join(path.dirname(output("command_output_path")), "context.json"),
        "utf8",
      ),
    );
    expect(
      data.threads.map(
        (item: { nodeId: string; comments: Array<{ id: number }> }) => [
          item.nodeId,
          item.comments.map(({ id }) => id),
        ],
      ),
    ).toEqual([
      ["thread-0", [100, 200, 201, 202, 203]],
      ["thread-1", [101, 301, 205, 206, 207]],
      ["thread-2", [102, 302, 208, 209, 210, 211]],
    ]);
  });
  test("missing finding files are communicated while available sources remain fixable", async () => {
    sourcesSpy.mockResolvedValue({
      sources: [{ path: "src/file.ts", content: "source" }],
      skippedPaths: ["deleted.ts"],
    });
    await prepareConversationCommand({
      context: context(),
      octokit: client,
      command: { command: "fix", raw: "@droid fix", location: "comment" },
    });
    const data = JSON.parse(
      await readFile(
        path.join(path.dirname(output("command_output_path")), "context.json"),
        "utf8",
      ),
    );
    expect(data.sources).toEqual([{ path: "src/file.ts", content: "source" }]);
    expect(data.skippedFindings).toEqual([
      { path: "deleted.ts", reason: "Source missing at the expected PR head" },
    ]);
    expect(issueComments[0].body).toContain("Skipped 1");
    expect(output("command_mode")).toBe("fix");
  });
  test("all missing finding sources stop truthfully before model preparation", async () => {
    sourcesSpy.mockResolvedValue({ sources: [], skippedPaths: ["deleted.ts"] });
    const result = await prepareConversationCommand({
      context: context(),
      octokit: client,
      command: { command: "fix", raw: "@droid fix", location: "comment" },
    });
    expect(result.skipped).toBe(true);
    expect(issueComments[0].body).toContain("No fix was started");
    expect(output("command_mode")).toBe("");
    expect(output("command_output_path")).toBe("");
  });
  test("a missing second fix proposal cannot reuse the first invocation's output", async () => {
    const command = {
      command: "fix" as const,
      raw: "@droid fix",
      location: "comment" as const,
    };
    await prepareConversationCommand({
      context: context(),
      octokit: client,
      command,
    });
    const first = output("command_output_path");
    await writeFile(
      first,
      JSON.stringify({
        summary: "old fix",
        files: [{ path: "src/file.ts", content: "old proposal" }],
      }),
    );
    outputSpy.mockClear();
    await prepareConversationCommand({
      context: context(),
      octokit: client,
      command,
    });
    const second = output("command_output_path");
    const publishSpy = spyOn(fixes, "publishReviewFix").mockResolvedValue({
      body: "stale fix published",
    });
    try {
      await expect(
        postCommand(client, {
          owner: "org",
          repo: "repo",
          prNumber: 12,
          actor: "maintainer",
          mode: "fix",
          expectedHead: head,
          fixMode: "commit",
          outputPath: second,
          success: true,
        }),
      ).rejects.toThrow();
      expect(second).not.toBe(first);
      expect(publishSpy).not.toHaveBeenCalled();
      expect(
        issueComments.some((comment) =>
          comment.body.includes("stale fix published"),
        ),
      ).toBe(false);
    } finally {
      publishSpy.mockRestore();
    }
  });
});
