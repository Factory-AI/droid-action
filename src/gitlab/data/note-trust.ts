import type { GitlabClient } from "../api/client";
import { hasGitlabWriteAccess } from "../operations/review-ux";
import type { GitlabMember, GitlabNote, GitlabUser } from "../types";

function isUserId(id: number | undefined): id is number {
  return id !== undefined && Number.isSafeInteger(id) && id > 0;
}

/** Only note content and review metadata, never nested user profiles. */
export function gitlabNoteForModel(note: GitlabNote) {
  const { position } = note;
  return {
    id: note.id,
    body: note.body,
    author: { id: note.author.id },
    type: note.type,
    system: note.system,
    resolvable: note.resolvable,
    resolved: note.resolved,
    position: position && {
      old_path: position.old_path,
      old_line: position.old_line,
      new_path: position.new_path,
      new_line: position.new_line,
    },
  };
}

/** A project-scoped snapshot for one run, not for publication authorization. */
export class GitlabNoteTrust {
  private user?: Promise<GitlabUser>;
  private readonly members = new Map<number, Promise<GitlabMember>>();

  constructor(
    private readonly client: GitlabClient,
    private readonly projectId: string | number,
  ) {}

  currentUser(): Promise<GitlabUser> {
    return (this.user ??= Promise.resolve().then(() =>
      this.client.getCurrentUser(),
    ));
  }

  private async activeWriter(
    authorId: number | undefined,
  ): Promise<GitlabMember | undefined> {
    if (!isUserId(authorId)) return;
    let pending = this.members.get(authorId);
    if (!pending) {
      // Cache the pending lookup as well as its result, including failures.
      pending = Promise.resolve().then(() =>
        this.client.getMember(this.projectId, authorId),
      );
      this.members.set(authorId, pending);
    }
    const member = await pending;
    if (
      member?.id === authorId &&
      member.state === "active" &&
      (member.membership_state === undefined ||
        member.membership_state === "active") &&
      Number.isInteger(member.access_level) &&
      // The effective role and expires_at can come from different grants.
      hasGitlabWriteAccess({ access_level: member.access_level })
    )
      return member;
  }

  async mayTriggerCommand(authorId: number | undefined): Promise<boolean> {
    const member = await this.activeWriter(authorId);
    return member !== undefined && hasGitlabWriteAccess(member);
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
        return this.activeWriter(authorId).then(Boolean, () => false);
      }),
    );
    return notes.filter((_, index) => allowed[index]);
  }
}
