import type { GitlabClient } from "../api/client";
import { hasGitlabWriteAccess } from "../operations/review-ux";
import type { GitlabNote, GitlabUser } from "../types";

function isUserId(id: number | undefined): id is number {
  return id !== undefined && Number.isSafeInteger(id) && id > 0;
}

/** A project-scoped snapshot for one run, not for publication authorization. */
export class GitlabNoteTrust {
  private user?: Promise<GitlabUser>;
  private readonly writers = new Map<number, Promise<boolean>>();

  constructor(
    private readonly client: GitlabClient,
    private readonly projectId: string | number,
  ) {}

  currentUser(): Promise<GitlabUser> {
    return (this.user ??= Promise.resolve().then(() =>
      this.client.getCurrentUser(),
    ));
  }

  isActiveWriter(authorId: number | undefined): Promise<boolean> {
    if (!isUserId(authorId)) return Promise.resolve(false);
    let writer = this.writers.get(authorId);
    if (!writer) {
      // Cache the pending lookup as well as its result, including failures.
      writer = Promise.resolve().then(async () => {
        const member = await this.client.getMember(this.projectId, authorId);
        return (
          member?.state === "active" &&
          (member.membership_state === undefined ||
            member.membership_state === "active") &&
          Number.isInteger(member.access_level) &&
          hasGitlabWriteAccess(member)
        );
      });
      this.writers.set(authorId, writer);
    }
    return writer;
  }

  async filter(notes: readonly GitlabNote[]): Promise<GitlabNote[]> {
    if (!notes.length) return [];
    const botId = await this.currentUser().then(
      (user) => user?.id,
      () => undefined,
    );
    const allowed = await Promise.all(
      notes.map((note) => {
        const authorId = note.author?.id;
        if (isUserId(botId) && authorId === botId) return true;
        return this.isActiveWriter(authorId).catch(() => false);
      }),
    );
    return notes.filter((_, index) => allowed[index]);
  }
}
