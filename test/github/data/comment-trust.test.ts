import { afterEach, beforeEach, expect, it, spyOn } from "bun:test";
import {
  collectCommentPages,
  createCommentTrust,
  iterateCommentPages,
  trustedComments,
} from "../../../src/github/data/comment-trust";

let timeoutSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
  timeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
    handler: Parameters<typeof setTimeout>[0],
  ) => {
    if (typeof handler === "function") handler();
    return 0 as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout);
});
afterEach(() => timeoutSpy.mockRestore());

it("admits only identity-bound write-or-higher access on the target repository", async () => {
  const responses = new Map([
    ["write", { permission: "write", user: { id: 10, login: "write" } }],
    [
      "maintain",
      { permission: "maintain", user: { id: 11, login: "maintain" } },
    ],
    ["admin", { permission: "admin", user: { id: 12, login: "admin" } }],
    [
      "writer_octo",
      { permission: "write", user: { id: 20, login: "writer_octo" } },
    ],
    ["read", { permission: "read", user: { id: 13, login: "read" } }],
    ["triage", { permission: "triage", user: { id: 14, login: "triage" } }],
    [
      "factory-droid[bot]",
      { permission: "none", user: { id: 19, login: "factory-droid[bot]" } },
    ],
    ["renamed", { permission: "write", user: { id: 10, login: "new-name" } }],
  ]);
  const trust = createCommentTrust(
    {
      repos: {
        getCollaboratorPermissionLevel: async ({ owner, repo, username }) => {
          expect([owner, repo]).toEqual(["target", "base"]);
          return { data: responses.get(username) ?? {} };
        },
      },
    },
    "target",
    "base",
  );
  const rows = [
    { id: 10, login: "Write" },
    { id: 11, login: "maintain" },
    { id: 12, login: "admin" },
    { id: 20, login: "Writer_Octo" },
    { id: 13, login: "read" },
    { id: 14, login: "triage" },
    { id: 99, login: "write" },
    { id: 19, login: "factory-droid[bot]" },
    { id: 10, login: "renamed" },
    { id: 10 },
    { id: 99, login: "writer_octo" },
    null,
  ];
  expect(await trustedComments(rows, (author) => author, trust)).toEqual(
    rows.slice(0, 4),
  );
});

it.each([403, 404, 503])(
  "shares concurrent and failed decisions only inside one ingestion (%i)",
  async (status) => {
    const author = { id: 10, login: "writer" };
    let permission = "failure";
    const calls: string[] = [];
    const rest = {
      repos: {
        getCollaboratorPermissionLevel: async ({ repo }: { repo: string }) => {
          calls.push(repo);
          await Promise.resolve();
          if (permission === "failure")
            throw Object.assign(new Error("unavailable"), { status });
          return { data: { permission, user: author } };
        },
      },
    };
    const first = createCommentTrust(rest, "target", "one");
    expect(
      await Promise.all([first(author), first({ ...author, login: "WRITER" })]),
    ).toEqual([false, false]);
    permission = "write";
    expect(await first(author)).toBe(false);
    const next = createCommentTrust(rest, "target", "one");
    expect(await next(author)).toBe(true);
    permission = "read";
    expect(await next(author)).toBe(true);
    expect(await createCommentTrust(rest, "target", "two")(author)).toBe(false);
    expect(calls).toEqual(
      status === 503
        ? ["one", "one", "one", "one", "two"]
        : ["one", "one", "two"],
    );
  },
);

it("shares one permission retry across callers and accepts an identity-bound recovery", async () => {
  const author = { id: 20, login: "writer_octo" };
  let attempts = 0;
  const trust = createCommentTrust(
    {
      repos: {
        getCollaboratorPermissionLevel: async () => {
          if (++attempts === 1)
            throw Object.assign(new Error("unavailable"), { status: 503 });
          return { data: { permission: "write", user: author } };
        },
      },
    },
    "target",
    "base",
  );
  expect(await Promise.all([trust(author), trust(author)])).toEqual([
    true,
    true,
  ]);
  expect(attempts).toBe(2);
});

it("does not request permissions for route-shaped logins", async () => {
  const requested: string[] = [];
  const trust = createCommentTrust(
    {
      repos: {
        getCollaboratorPermissionLevel: async ({ username }) => {
          requested.push(username);
          return { data: {} };
        },
      },
    },
    "target",
    "base",
  );
  for (const login of [
    "writer/permission",
    "writer%2fadmin",
    "writer?role=admin",
  ])
    expect(await trust({ id: 20, login })).toBe(false);
  expect(requested).toEqual([]);
});

it("keeps successful and expected denied permission reads out of retry logs", async () => {
  const log = spyOn(console, "log").mockImplementation(() => {});
  const error = spyOn(console, "error").mockImplementation(() => {});
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const writer = { id: 20, login: "writer" };
    const requests: string[] = [];
    const trust = createCommentTrust(
      {
        repos: {
          getCollaboratorPermissionLevel: async ({ username }) => {
            requests.push(username);
            if (username === "temporarily-unavailable")
              throw Object.assign(new Error("unavailable"), { status: 503 });
            if (username !== writer.login)
              throw Object.assign(new Error("not found"), { status: 404 });
            return { data: { permission: "write", user: writer } };
          },
        },
      },
      "target",
      "base",
    );
    expect(await trust(writer)).toBe(true);
    expect(await trust({ id: 21, login: "outsider" })).toBe(false);
    expect(warn).not.toHaveBeenCalled();
    const unavailable = { id: 22, login: "temporarily-unavailable" };
    expect(await Promise.all([trust(unavailable), trust(unavailable)])).toEqual(
      [false, false],
    );
    expect(
      requests.filter((login) => login === unavailable.login),
    ).toHaveLength(3);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(log).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
    error.mockRestore();
    warn.mockRestore();
  }
});

it("retries only the failed comment page and keeps results in order", async () => {
  const firstPage = Array.from({ length: 100 }, (_, index) => index + 1);
  const requests: Array<{ page: number; per_page: number }> = [];
  const comments = await collectCommentPages(async (request) => {
    requests.push(request);
    if (requests.length === 2)
      throw Object.assign(new Error("unavailable"), { status: 503 });
    return { data: request.page === 1 ? firstPage : [101] };
  });
  expect(comments).toEqual([...firstPage, 101]);
  expect(requests).toEqual([
    { page: 1, per_page: 100 },
    { page: 2, per_page: 100 },
    { page: 2, per_page: 100 },
  ]);
});

it("does not request another page when the consumer stops on a full page", async () => {
  const pages: number[] = [];
  const fullPage = Array.from({ length: 100 }, (_, index) => index + 1);
  let match: number | undefined;
  for await (const comments of iterateCommentPages(async ({ page }) => {
    pages.push(page);
    return { data: page === 1 ? fullPage : [] };
  })) {
    match = comments.find((comment) => comment === 100);
    if (match !== undefined) break;
  }
  expect(match).toBe(100);
  expect(pages).toEqual([1]);
});
