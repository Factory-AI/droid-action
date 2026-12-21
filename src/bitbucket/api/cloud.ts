import {
  BitbucketApiError,
  BitbucketHttp,
  type BitbucketHttpOptions,
} from "./http";
import type {
  BitbucketBuildStatus,
  BitbucketClient,
  BitbucketComment,
  BitbucketDiff,
  BitbucketInlineAnchor,
  BitbucketPullRequest,
} from "../types";

export const BITBUCKET_CLOUD_API_URL = "https://api.bitbucket.org/2.0";

type CloudPage<T> = { values: T[]; next?: string };

async function nullOn404<T>(request: Promise<T>): Promise<T | null> {
  try {
    return await request;
  } catch (error) {
    if (error instanceof BitbucketApiError && error.status === 404) return null;
    throw error;
  }
}

export type CloudPullRequest = {
  id: number;
  title: string;
  description?: string | null;
  state: string;
  draft?: boolean;
  author?: { display_name?: string; nickname?: string } | null;
  source: {
    branch: { name: string };
    commit?: { hash: string } | null;
    repository?: { full_name?: string } | null;
  };
  destination: { branch: { name: string }; commit?: { hash: string } | null };
  links?: { html?: { href: string } };
};

export type CloudComment = {
  id: number;
  content: { raw: string };
  deleted?: boolean;
  created_on?: string;
  user?: { display_name?: string; nickname?: string; uuid?: string } | null;
  inline?: { path: string; from?: number | null; to?: number | null };
  parent?: { id: number };
};

function toComment(c: CloudComment): BitbucketComment {
  return {
    id: c.id,
    body: c.content?.raw ?? "",
    author: c.user?.nickname ?? c.user?.display_name ?? null,
    authorId: c.user?.uuid ?? null,
    createdAt: c.created_on ?? null,
    path: c.inline?.path ?? null,
    line: c.inline?.to ?? c.inline?.from ?? null,
    parentId: c.parent?.id ?? null,
  };
}

/**
 * Bitbucket Cloud REST 2.0 client bound to one pull request.
 * https://developer.atlassian.com/cloud/bitbucket/rest/api-group-pullrequests/
 */
export class BitbucketCloudClient implements BitbucketClient {
  readonly supportsMultiLineComments = true;
  readonly pinsAnchorsToCommits = false;
  private readonly http: BitbucketHttp;
  private readonly apiUrl: string;
  private readonly repoUrl: string;
  private readonly prUrl: string;

  constructor(
    options: BitbucketHttpOptions & {
      workspace: string;
      repoSlug: string;
      prId: number;
      apiUrl?: string;
    },
  ) {
    this.http = new BitbucketHttp(options);
    const base = (options.apiUrl || BITBUCKET_CLOUD_API_URL).replace(
      /\/+$/,
      "",
    );
    this.apiUrl = base;
    this.repoUrl = `${base}/repositories/${encodeURIComponent(options.workspace)}/${encodeURIComponent(options.repoSlug)}`;
    this.prUrl = `${this.repoUrl}/pullrequests/${options.prId}`;
  }

  /**
   * Access tokens cannot call /2.0/user ("Token is invalid or not supported
   * for this endpoint"), so their bot identity stays unknown.
   */
  async getCurrentUserId(): Promise<string | null> {
    try {
      const user = await this.http.json<{ uuid?: string }>(
        `${this.apiUrl}/user`,
      );
      return user?.uuid ?? null;
    } catch {
      return null;
    }
  }

  private srcUrl(filePath: string, ref: string): string {
    const encodedPath = filePath.split("/").map(encodeURIComponent).join("/");
    return `${this.repoUrl}/src/${encodeURIComponent(ref)}/${encodedPath}`;
  }

  async getFileAtRef(filePath: string, ref: string): Promise<string | null> {
    return nullOn404(this.http.text(this.srcUrl(filePath, ref)));
  }

  async getPullRequest({
    resolveBase = true,
    resolveCommits = true,
  } = {}): Promise<BitbucketPullRequest> {
    const pr = await this.http.json<CloudPullRequest>(this.prUrl);
    const shortHead = pr.source?.commit?.hash ?? null;
    const shortBase = resolveBase
      ? (pr.destination?.commit?.hash ?? null)
      : null;
    const [headSha, baseSha] = await Promise.all(
      [shortHead, shortBase].map((hash) =>
        hash && resolveCommits ? this.resolveCommitOrKeep(hash) : hash,
      ),
    );
    return {
      id: pr.id,
      ...(!resolveCommits && { state: pr.state }),
      title: pr.title ?? "",
      description: pr.description ?? "",
      draft: pr.draft === true,
      sourceBranch: pr.source?.branch?.name ?? "",
      targetBranch: pr.destination?.branch?.name ?? "",
      headSha: headSha ?? null,
      baseSha: baseSha ?? null,
      webUrl: pr.links?.html?.href ?? null,
      sourceRepoFullName: pr.source?.repository?.full_name ?? null,
    };
  }

  // The destination may not know a private fork's commit. Match the PR's
  // abbreviation rather than assuming a particular commit list order.
  async getPullRequestHead(prefix: string): Promise<string | null> {
    let url = `${this.prUrl}/commits?pagelen=100&fields=next,values.hash`;
    let match: string | null = null;
    for (let page = 0; page < 100; page++) {
      const data = await this.http.json<CloudPage<{ hash: string }>>(url);
      for (const { hash } of data.values) {
        if (!hash.toLowerCase().startsWith(prefix)) continue;
        if (match !== null) return null;
        match = hash;
      }
      if (!data.next) return match;
      url = data.next;
    }
    throw new Error("Too many Bitbucket pull request commit pages.");
  }

  /** Full hash of the commit branch `name` points at. */
  async getBranchHead(name: string): Promise<string | null> {
    const branch = await this.http.json<{ target?: { hash?: string } }>(
      `${this.repoUrl}/refs/branches/${encodeURIComponent(name)}`,
    );
    return branch?.target?.hash ?? null;
  }

  /**
   * What `filePath` is at commit `sha`: `commit_file` for a file, whose
   * `attributes` name a symlink (`link`) or submodule (`subrepository`).
   * Null when nothing is there.
   */
  async getFileMeta(
    filePath: string,
    sha: string,
  ): Promise<{ type: string; attributes: string[]; size?: number } | null> {
    const meta = await nullOn404(
      this.http.json<{ type?: string; attributes?: string[]; size?: number }>(
        `${this.srcUrl(filePath, sha)}?format=meta`,
      ),
    );
    if (meta === null) return null;
    return {
      type: meta?.type ?? "",
      attributes: meta?.attributes ?? [],
      ...(typeof meta?.size === "number" && { size: meta.size }),
    };
  }

  /**
   * The PR payload abbreviates commit hashes to 12 characters, which the
   * build status endpoint does not accept reliably and git cannot be asked to
   * fetch; look the full hash up.
   */
  private async resolveCommit(hash: string): Promise<string> {
    if (hash.length >= 40) return hash;
    const commit = await this.http.json<{ hash?: string }>(
      `${this.repoUrl}/commit/${encodeURIComponent(hash)}`,
    );
    if (!commit?.hash || !commit.hash.startsWith(hash)) {
      throw new Error(`Bitbucket returned no full commit hash for ${hash}`);
    }
    return commit.hash;
  }

  async resolveCommitOrKeep(hash: string): Promise<string> {
    try {
      return await this.resolveCommit(hash);
    } catch (error) {
      console.warn(
        `Could not resolve the full hash of commit ${hash}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return hash;
    }
  }

  /**
   * The endpoint answers with a 302 to the diff resource; the HTTP layer
   * follows it with the credentials. Cloud does not truncate raw diffs.
   */
  async getDiff(): Promise<BitbucketDiff> {
    return {
      text: await this.http.text(`${this.prUrl}/diff`),
      truncated: false,
    };
  }

  async listComments(): Promise<BitbucketComment[]> {
    const out: BitbucketComment[] = [];
    let url: string | undefined = `${this.prUrl}/comments?pagelen=100`;
    // `next` is an absolute URL; a page cap guards against a server that
    // keeps handing back the same link.
    for (let page = 0; url && page < 100; page++) {
      const data: CloudPage<CloudComment> =
        await this.http.json<CloudPage<CloudComment>>(url);
      for (const c of data.values ?? []) {
        if (!c.deleted) out.push(toComment(c));
      }
      url = data.next;
    }
    return out;
  }

  async createComment(body: string): Promise<BitbucketComment> {
    const created = await this.http.json<CloudComment>(
      `${this.prUrl}/comments`,
      { method: "POST", json: { content: { raw: body } } },
    );
    return toComment(created);
  }

  async updateComment(
    commentId: number,
    body: string,
  ): Promise<BitbucketComment> {
    const updated = await this.http.json<CloudComment>(
      `${this.prUrl}/comments/${commentId}`,
      { method: "PUT", json: { content: { raw: body } } },
    );
    return toComment(updated);
  }

  async deleteComment(commentId: number): Promise<void> {
    await this.http.json(`${this.prUrl}/comments/${commentId}`, {
      method: "DELETE",
    });
  }

  /**
   * `to` addresses the new file (added and context lines), `from` the old
   * file (removed lines). `start_to`/`start_from` make it a range.
   */
  async createInlineComment(
    body: string,
    anchor: BitbucketInlineAnchor,
  ): Promise<BitbucketComment> {
    const inline: Record<string, unknown> = { path: anchor.path };
    if (anchor.lineType === "REMOVED") {
      inline.from = anchor.line;
      if (anchor.startLine !== null) inline.start_from = anchor.startLine;
    } else {
      inline.to = anchor.line;
      if (anchor.startLine !== null) inline.start_to = anchor.startLine;
    }
    const created = await this.http.json<CloudComment>(
      `${this.prUrl}/comments`,
      { method: "POST", json: { content: { raw: body }, inline } },
    );
    return toComment(created);
  }

  async setBuildStatus(
    commitSha: string,
    status: BitbucketBuildStatus,
  ): Promise<void> {
    await this.http.json(
      `${this.repoUrl}/commit/${encodeURIComponent(commitSha)}/statuses/build`,
      {
        method: "POST",
        json: {
          key: status.key,
          state: status.state,
          name: status.name,
          url: status.url,
          description: status.description,
          ...(status.refname ? { refname: status.refname } : {}),
        },
      },
    );
  }
}
