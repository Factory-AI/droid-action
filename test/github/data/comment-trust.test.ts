import { expect, it } from "bun:test";
import {
  createCommentTrust,
  trustedComments,
} from "../../../src/github/data/comment-trust";

it("admits only identity-bound write-or-higher access on the target repository", async () => {
  const responses = new Map([
    ["write", { permission: "write", user: { id: 10, login: "write" } }],
    [
      "maintain",
      { permission: "maintain", user: { id: 11, login: "maintain" } },
    ],
    ["admin", { permission: "admin", user: { id: 12, login: "admin" } }],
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
    { id: 13, login: "read" },
    { id: 14, login: "triage" },
    { id: 99, login: "write" },
    { id: 19, login: "factory-droid[bot]" },
    { id: 10, login: "renamed" },
    { id: 10 },
    null,
  ];
  expect(await trustedComments(rows, (author) => author, trust)).toEqual(
    rows.slice(0, 3),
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
    expect(calls).toEqual(["one", "one", "two"]);
  },
);
