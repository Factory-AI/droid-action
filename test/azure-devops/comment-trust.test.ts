import { afterAll, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { DROID_TRACKING_PROPERTY } from "../../src/azure-devops/operations/tracking-thread";
import { run as prepare } from "../../src/entrypoints/azure-devops-prepare";
import { run as prepareValidator } from "../../src/entrypoints/azure-devops-prepare-validator";
import { run as updateTracking } from "../../src/entrypoints/azure-devops-update-comment-link";
import { SERVICES_ENV, createFakeAdo, createPrRepo, json } from "./helpers";

const repo = createPrRepo();
afterAll(() => fs.rmSync(repo.dir, { recursive: true, force: true }));

it("shares only current-account comments across passes and checks raw tracking ownership independently", async () => {
  const primary = "9a3f0c2e-0000-4000-8000-00000000d01d";
  const secondary = "41113706-4320-4083-9150-925feb93fc22";
  const patAuthorization = `Basic ${Buffer.from(":example-pat").toString(
    "base64",
  )}`;
  const fake = createFakeAdo();
  let identityUnavailable = false;
  let finalizing = false;
  let authorizedId: string | undefined;
  fake.on("GET", "/contoso/_apis/connectionData", (request) => {
    if (identityUnavailable) return json({ message: "Not authorized" }, 403);
    const id =
      request.headers.Authorization === patAuthorization ? secondary : primary;
    return json({
      authenticatedUser: { id: finalizing ? secondary : id },
      ...(authorizedId === undefined
        ? {}
        : { authorizedUser: { id: authorizedId } }),
    });
  });
  fake.on("GET", "/pullRequests/17", () =>
    json({
      pullRequestId: 17,
      status: "active",
      title: "Review test",
      sourceRefName: "refs/heads/feature",
      targetRefName: "refs/heads/main",
    }),
  );
  const trackingThread = {
    id: 9,
    properties: { [DROID_TRACKING_PROPERTY]: { $value: "1" } },
    comments: [{ id: 1, content: "Tracking note", author: { id: primary } }],
  };
  fake.on("GET", "/threads/9", () => json(trackingThread));
  fake.on("GET", "/threads", (_request, url) => {
    if (url.searchParams.get("continuationToken") === "two") {
      return json({
        value: [
          {
            id: 3,
            comments: [
              {
                id: 1,
                content: "Earlier account finding",
                author: { id: primary },
              },
            ],
          },
        ],
      });
    }
    return json(
      {
        value: [
          trackingThread,
          {
            id: 2,
            threadContext: { filePath: "/untrusted-root-context.ts" },
            status: "closed",
            comments: [
              {
                id: 1,
                content: "Other account question",
                author: { id: secondary, displayName: "Droid" },
              },
              {
                id: 2,
                parentCommentId: 1,
                content: "Posting account reply",
                author: { id: primary.toUpperCase() },
              },
              { id: 3, content: "Unknown author" },
            ],
          },
        ],
      },
      200,
      { "x-ms-continuationtoken": "two" },
    );
  });
  fake.on("PATCH", "/threads/9/comments/1", () => json({ id: 1 }));
  fake.on("POST", "/threads", () => json({ id: 10, comments: [{ id: 1 }] }));
  fake.on("GET", "/iterations", () =>
    json({
      value: [
        {
          id: 1,
          sourceRefCommit: { commitId: repo.source },
          targetRefCommit: { commitId: repo.target },
          commonRefCommit: { commitId: repo.common },
        },
      ],
    }),
  );
  fake.on("GET", "/items", () => json({}, 404));
  const env = {
    ...SERVICES_ENV,
    SYSTEM_PULLREQUEST_SOURCECOMMITID: repo.source,
    BUILD_SOURCESDIRECTORY: repo.dir,
    DROID_PROMPT_FILE: path.join(repo.dir, "prompts", "prompt.txt"),
  };
  const inputs = {
    env,
    fetch: fake.fetch,
    resolveModel: async () => ({}),
    setupSettings: async () => {},
  };
  const state = await prepare(inputs);
  const artifact = fs.readFileSync(state.commentsPath!, "utf8");
  expect(JSON.parse(artifact)).toContainEqual({
    threadId: 2,
    status: null,
    filePath: null,
    line: null,
    side: null,
    comments: [
      {
        id: 2,
        author: null,
        content: "Posting account reply",
        publishedDate: null,
      },
    ],
  });
  expect(artifact).toContain("Earlier account finding");
  expect(artifact).not.toContain("Other account question");
  expect(artifact).not.toContain("Unknown author");
  expect(artifact).not.toContain("untrusted-root-context.ts");
  expect(state.trackingThreadId).toBe(9);
  expect(
    fake.requests.some(
      (r) => r.method === "PATCH" && r.url.includes("/threads/9/comments/1"),
    ),
  ).toBe(true);
  expect(fs.readFileSync(state.promptPath!, "utf8")).toContain(
    state.commentsPath!,
  );

  fs.writeFileSync(
    state.candidatesPath!,
    JSON.stringify({ comments: [{ path: "app.ts", line: 4, body: "x" }] }),
  );
  await prepareValidator(env);
  expect(fs.readFileSync(state.promptPath!, "utf8")).toContain(
    state.commentsPath!,
  );
  expect(fs.readFileSync(state.commentsPath!, "utf8")).toBe(artifact);
  const identityRequests = () =>
    fake.requests.filter((r) => r.url.endsWith("/_apis/connectionData"));
  expect(identityRequests()).toHaveLength(1);

  // The final write cannot reuse prepare's identity, even on the same job.
  finalizing = true;
  const beforeFinal = fake.requests.length;
  await updateTracking({ env, fetch: fake.fetch });
  expect(identityRequests()).toHaveLength(2);
  expect(
    fake.requests.slice(beforeFinal).filter((r) => r.method === "PATCH"),
  ).toEqual([]);
  finalizing = false;

  await prepare({
    ...inputs,
    env: { ...env, AZURE_DEVOPS_PAT: "example-pat" },
  });
  const patArtifact = fs.readFileSync(state.commentsPath!, "utf8");
  expect(patArtifact).toContain("Other account question");
  expect(patArtifact).not.toContain("Posting account reply");
  expect(identityRequests().at(-1)?.headers.Authorization).toBe(
    patAuthorization,
  );
  expect(identityRequests()).toHaveLength(3);

  identityUnavailable = true;
  const noIdentity = await prepare(inputs);
  expect(JSON.parse(fs.readFileSync(noIdentity.commentsPath!, "utf8"))).toEqual(
    [],
  );
  expect(noIdentity.shouldRunReview).toBe(true);
  expect(noIdentity.trackingThreadId).toBe(10);
  expect(identityRequests()).toHaveLength(4);

  identityUnavailable = false;
  for (const invalid of [secondary, "not-an-identity"]) {
    authorizedId = invalid;
    const beforePrepare = fake.requests.length;
    const ambiguous = await prepare(inputs);
    expect(
      JSON.parse(fs.readFileSync(ambiguous.commentsPath!, "utf8")),
    ).toEqual([]);
    expect(ambiguous.trackingThreadId).toBe(9);
    const beforeUpdate = fake.requests.length;
    await updateTracking({ env, fetch: fake.fetch });
    const trackingWrites = (start: number, end?: number) =>
      fake.requests
        .slice(start, end)
        .filter((r) => r.method !== "GET")
        .map((r) => [r.method, new URL(r.url).pathname.split("/threads/")[1]]);
    expect(trackingWrites(beforePrepare, beforeUpdate)).toEqual([
      ["PATCH", "9/comments/1"],
    ]);
    expect(trackingWrites(beforeUpdate)).toEqual([["PATCH", "9/comments/1"]]);
  }
  expect(identityRequests()).toHaveLength(8);
});
