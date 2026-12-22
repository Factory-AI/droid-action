import {
  authorizationHeader,
  azureDevopsSecretValues,
  type AzureDevopsAuth,
} from "../token";
import { redactDeep, redactSecrets } from "../../utils/redact-credentials";
import {
  AZURE_DEVOPS_DEFAULT_API_VERSION,
  normalizeCollectionUri,
} from "./config";
import type {
  AdoCreateThreadRequest,
  AdoComment,
  AdoConnectionData,
  AdoGitItem,
  AdoGitRef,
  AdoIteration,
  AdoIterationChange,
  AdoIterationChangesPage,
  AdoListResponse,
  AdoPullRequest,
  AdoPullRequestStatusRequest,
  AdoThread,
} from "../types";
import { authenticatedUserId, verifiedPostingAccountId } from "../identity";

/**
 * Azure DevOps puts the useful part of an error in the JSON body
 * (`{"message":"TF401027: You need the Git 'PullRequestContribute'
 * permission ..."}`), so surface that rather than the status text.
 */
function describeErrorBody(body: unknown): string {
  if (body === null || body === undefined || body === "") return "";
  if (typeof body === "object" && body !== null && "message" in body) {
    const message = (body as { message?: unknown }).message;
    if (typeof message === "string" && message.length > 0) return message;
  }
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return text.length > 300 ? `${text.slice(0, 300)}...` : text;
}

export class AzureDevopsApiError extends Error {
  status: number;
  body: unknown;
  method: string;
  url: string;

  constructor(
    status: number,
    method: string,
    url: string,
    statusText: string,
    body: unknown,
    secrets: readonly string[] = azureDevopsSecretValues(),
  ) {
    const safeBody = redactDeep(body, secrets);
    const detail = describeErrorBody(safeBody);
    super(
      redactSecrets(
        `Azure DevOps API ${status} on ${method} ${url}: ${statusText}${detail ? ` - ${detail}` : ""}`,
        secrets,
      ),
    );
    this.name = "AzureDevopsApiError";
    this.status = status;
    this.body = safeBody;
    this.method = method;
    this.url = url;
  }
}

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export type AzureDevopsClientOptions = {
  /** Required for hosted reviews; Azure Pipelines passes null. */
  checkHead:
    | ((client: AzureDevopsClient, pullRequestId: number) => Promise<boolean>)
    | null;
  /** e.g. https://dev.azure.com/org or https://ado.contoso.com/tfs/DefaultCollection */
  collectionUri: string;
  /** Project name or id. */
  project: string;
  /** Repository id (GUID) or name. */
  repositoryId: string;
  auth: AzureDevopsAuth;
  apiVersion?: string;
  fetch?: FetchLike;
  /** Retries after the first attempt for throttled or unavailable responses. */
  maxRetries?: number;
  /** Base for exponential backoff when the response has no Retry-After. */
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
};

type RequestOptions = (
  | { method?: "GET" }
  | { method: "POST"; pullRequestId: number }
  | {
      method: "PATCH";
      pullRequestId: number;
      stillOwned?: () => Promise<boolean>;
    }
) & {
  json?: unknown;
  query?: Record<string, string | number | undefined>;
  withApiVersion?: boolean;
  apiVersion?: string;
};

/** Distinguish a failed freshness read from an anchor Azure rejected. */
export class ReviewHeadCheckError extends Error {
  constructor(
    readonly stale: boolean,
    cause?: unknown,
  ) {
    super(
      stale
        ? "Pull request head changed"
        : `Could not recheck pull request head: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
}

export class TrackingOwnershipLost extends Error {}

type RawResponse<T> = { data: T; headers: Headers };

const CONTINUATION_HEADER = "x-ms-continuationtoken";
const ITERATION_CHANGES_PAGE_SIZE = 2000;
const MAX_PAGES = 1000;
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const MAX_RETRY_AFTER_MS = 30_000;

/**
 * A 5xx on a POST may arrive after Azure DevOps already created the thread,
 * so retrying it could duplicate a comment. A 429 means the request was
 * throttled before it ran, which is safe to retry for any method.
 */
function isRetryable(method: string, status: number): boolean {
  if (!RETRYABLE_STATUSES.has(status)) return false;
  return method !== "POST" || status === 429;
}

/** Retry-After is either delay-seconds or an HTTP date. */
function retryAfterMs(headers: Headers): number | null {
  const value = headers.get("Retry-After");
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - Date.now());
}

export class AzureDevopsClient {
  readonly collectionUri: string;
  readonly project: string;
  readonly repositoryId: string;
  readonly apiVersion: string;
  private readonly auth: AzureDevopsAuth;
  private readonly checkHead: AzureDevopsClientOptions["checkHead"];
  private readonly fetchImpl: FetchLike;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: AzureDevopsClientOptions) {
    this.collectionUri = normalizeCollectionUri(options.collectionUri);
    this.project = options.project;
    this.repositoryId = options.repositoryId;
    this.auth = options.auth;
    this.checkHead = options.checkHead;
    this.apiVersion = options.apiVersion ?? AZURE_DEVOPS_DEFAULT_API_VERSION;
    this.fetchImpl =
      options.fetch ?? ((url, init) => globalThis.fetch(url, init));
    this.maxRetries = options.maxRetries ?? 3;
    this.retryDelayMs = options.retryDelayMs ?? 1000;
    this.sleep =
      options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** `{collection}/{project}/_apis/git/repositories/{repo}` */
  repositoryApiUrl(): string {
    return (
      `${this.collectionUri}/${encodeURIComponent(this.project)}` +
      `/_apis/git/repositories/${encodeURIComponent(this.repositoryId)}`
    );
  }

  private pullRequestUrl(pullRequestId: number): string {
    return `${this.repositoryApiUrl()}/pullRequests/${pullRequestId}`;
  }

  private buildUrl(base: string, options: RequestOptions): string {
    const url = new URL(base);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    if (options.withApiVersion ?? true) {
      url.searchParams.set(
        "api-version",
        options.apiVersion ?? this.apiVersion,
      );
    }
    return url.toString();
  }

  private secrets(): string[] {
    return azureDevopsSecretValues(process.env, [this.auth.token]);
  }

  async isReviewCurrent(pullRequestId: number): Promise<boolean> {
    if (this.checkHead === null) return true;
    try {
      return await this.checkHead(this, pullRequestId);
    } catch (cause) {
      throw new ReviewHeadCheckError(false, cause);
    }
  }

  private async send<T>(
    base: string,
    options: RequestOptions = {},
  ): Promise<RawResponse<T>> {
    const method = options.method ?? "GET";
    const url = this.buildUrl(base, options);
    const secrets = this.secrets();
    const headers: Record<string, string> = {
      Authorization: authorizationHeader(this.auth),
      Accept: "application/json",
    };
    let body: string | undefined;
    if (options.json !== undefined) {
      headers["Content-Type"] = "application/json";
      // Thread and comment bodies carry model output, which can quote
      // anything a tool printed.
      body = JSON.stringify(redactDeep(options.json, secrets));
    }
    // A redirect to another host would carry the Authorization header.
    const init: RequestInit = { method, headers, body, redirect: "error" };

    const sendAttempt = async () => {
      if ("pullRequestId" in options) {
        if (
          options.method === "PATCH" &&
          options.stillOwned &&
          !(await options.stillOwned())
        )
          throw new TrackingOwnershipLost();
        if (!(await this.isReviewCurrent(options.pullRequestId))) {
          throw new ReviewHeadCheckError(true);
        }
      }
      return this.fetchImpl(url, init);
    };
    let response = await sendAttempt();
    for (
      let attempt = 0;
      attempt < this.maxRetries && isRetryable(method, response.status);
      attempt++
    ) {
      const delay = Math.min(
        retryAfterMs(response.headers) ?? this.retryDelayMs * 2 ** attempt,
        MAX_RETRY_AFTER_MS,
      );
      // Drain the body so the connection can be reused.
      await response.text().catch(() => "");
      console.warn(
        `Azure DevOps API ${response.status} on ${method}; retrying in ${delay}ms (${attempt + 1}/${this.maxRetries})`,
      );
      await this.sleep(delay);
      response = await sendAttempt();
    }
    const text = await response.text();

    if (!response.ok) {
      let parsed: unknown = text;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        // keep the raw text
      }
      throw new AzureDevopsApiError(
        response.status,
        method,
        url,
        response.statusText || "Request failed",
        parsed,
        secrets,
      );
    }

    if (response.status === 204 || text === "") {
      return { data: undefined as unknown as T, headers: response.headers };
    }

    // An invalid or expired PAT gets a 203 with the HTML sign-in page instead
    // of a 401, so a non-JSON success body is an auth failure in disguise.
    try {
      return { data: JSON.parse(text) as T, headers: response.headers };
    } catch {
      throw new AzureDevopsApiError(
        response.status,
        method,
        url,
        "Expected a JSON response but got something else (an invalid or expired token " +
          "makes Azure DevOps return its HTML sign-in page)",
        null,
        secrets,
      );
    }
  }

  private async request<T>(base: string, options?: RequestOptions) {
    return (await this.send<T>(base, options)).data;
  }

  /**
   * Follows the `x-ms-continuationtoken` response header, which Azure DevOps
   * uses for list endpoints that page, by echoing it back as the
   * `continuationToken` query parameter.
   */
  private async *pages<T>(
    base: string,
    query: RequestOptions["query"] = {},
    strict = false,
  ): AsyncGenerator<T[]> {
    let continuationToken: string | undefined;
    const seen = strict ? new Set<string>() : null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const { data, headers } = await this.send<AdoListResponse<T>>(base, {
        query: { ...query, continuationToken },
      });
      if (strict && !Array.isArray(data?.value)) {
        throw new Error("Azure DevOps returned an invalid list response.");
      }
      yield data?.value ?? [];
      const next = headers.get(CONTINUATION_HEADER);
      if (next && seen?.has(next)) {
        throw new Error("Azure DevOps returned an incomplete list.");
      }
      if (!next || next === continuationToken) return;
      seen?.add(next);
      continuationToken = next;
    }
    throw new Error(`Azure DevOps pagination did not terminate for ${base}`);
  }

  private async listAll<T>(base: string, strict = false): Promise<T[]> {
    const items: T[] = [];
    for await (const page of this.pages<T>(base, {}, strict))
      items.push(...page);
    return items;
  }

  getPullRequest(pullRequestId: number): Promise<AdoPullRequest> {
    return this.request<AdoPullRequest>(this.pullRequestUrl(pullRequestId));
  }

  /** Contents of a repository file on `branch`, or null when it does not exist there. */
  async getFileAtBranch(
    filePath: string,
    branch: string,
  ): Promise<string | null> {
    const item = await this.getItem(filePath, {
      versionType: "branch",
      version: branch,
    });
    return item?.content ?? null;
  }

  /** A file's entry and content at a commit, or null when it is not there. */
  getItemAtCommit(
    filePath: string,
    commitId: string,
  ): Promise<AdoGitItem | null> {
    return this.getItem(
      filePath,
      { versionType: "commit", version: commitId },
      { $format: "json" },
    );
  }

  private async getItem(
    filePath: string,
    descriptor: { versionType: "branch" | "commit"; version: string },
    extraQuery: Record<string, string> = {},
  ): Promise<AdoGitItem | null> {
    try {
      const item = await this.request<AdoGitItem>(
        `${this.repositoryApiUrl()}/items`,
        {
          query: {
            path: `/${filePath}`,
            "versionDescriptor.versionType": descriptor.versionType,
            "versionDescriptor.version": descriptor.version,
            includeContent: "true",
            ...extraQuery,
          },
        },
      );
      if (descriptor.versionType === "commit" && !item) {
        throw new Error("Azure DevOps returned no configuration item.");
      }
      return item;
    } catch (error) {
      if (error instanceof AzureDevopsApiError && error.status === 404) {
        const { body } = error;
        if (
          body !== null &&
          typeof body === "object" &&
          "typeKey" in body &&
          body.typeKey === "GitUnresolvableToCommitException"
        ) {
          throw error;
        }
        return null;
      }
      throw error;
    }
  }

  /** The commit `branch` points at, or null when the branch does not exist. */
  async getBranchCommitId(branch: string): Promise<string | null> {
    const name = `refs/heads/${branch}`;
    const pages = this.pages<AdoGitRef>(
      `${this.repositoryApiUrl()}/refs`,
      { filter: `heads/${branch}` },
      true,
    );
    for await (const refs of pages) {
      const ref = refs.find((ref) => ref.name === name);
      if (ref) return ref.objectId ?? null;
    }
    return null;
  }

  /** Pull request statuses graduated from preview in API version 7.0. */
  createPullRequestStatus(
    pullRequestId: number,
    status: AdoPullRequestStatusRequest,
  ): Promise<unknown> {
    return this.request(`${this.pullRequestUrl(pullRequestId)}/statuses`, {
      method: "POST",
      json: status,
      pullRequestId,
      apiVersion:
        Number(this.apiVersion) < 7
          ? `${this.apiVersion}-preview.1`
          : this.apiVersion,
    });
  }

  async listIterations(
    pullRequestId: number,
    options?: { strict: boolean },
  ): Promise<AdoIteration[]> {
    const iterations = await this.listAll<AdoIteration>(
      `${this.pullRequestUrl(pullRequestId)}/iterations`,
      options?.strict,
    );
    if (
      options?.strict &&
      iterations.some((it) => !Number.isSafeInteger(it?.id) || it.id <= 0)
    ) {
      throw new Error("Azure DevOps returned an invalid iteration.");
    }
    return iterations;
  }

  /**
   * Changes in one iteration relative to its merge base. The endpoint pages
   * with `$top`/`$skip` and reports the next window in `nextSkip`/`nextTop`.
   */
  async listIterationChanges(
    pullRequestId: number,
    iterationId: number,
  ): Promise<AdoIterationChange[]> {
    const base = `${this.pullRequestUrl(pullRequestId)}/iterations/${iterationId}/changes`;
    const entries: AdoIterationChange[] = [];
    let top = ITERATION_CHANGES_PAGE_SIZE;
    let skip = 0;
    for (let page = 0; page < MAX_PAGES; page++) {
      const data = await this.request<AdoIterationChangesPage>(base, {
        query: { $top: top, $skip: skip },
      });
      entries.push(...(data?.changeEntries ?? []));
      if (!data?.nextSkip || data.nextSkip <= skip) return entries;
      skip = data.nextSkip;
      top = data.nextTop || top;
    }
    throw new Error(`Azure DevOps pagination did not terminate for ${base}`);
  }

  /**
   * The identity this token acts as, which is the author of every thread
   * the pipeline creates. `connectionData` is unversioned; an api-version
   * query makes some Server versions reject it.
   */
  async getAuthenticatedUserId(): Promise<string | null> {
    return authenticatedUserId(await this.getConnectionData());
  }

  private getConnectionData() {
    return this.request<AdoConnectionData>(
      `${this.collectionUri}/_apis/connectionData`,
      { withApiVersion: false },
    );
  }

  /** Prepare derives its two identity decisions from one response. */
  async getPostingIdentities() {
    const data = await this.getConnectionData();
    return {
      trackingOwnerId: authenticatedUserId(data),
      postingAccountId: verifiedPostingAccountId(data),
    };
  }

  getThread(pullRequestId: number, threadId: number): Promise<AdoThread> {
    return this.request<AdoThread>(
      `${this.pullRequestUrl(pullRequestId)}/threads/${threadId}`,
    );
  }

  listThreads(pullRequestId: number): Promise<AdoThread[]> {
    return this.listAll<AdoThread>(
      `${this.pullRequestUrl(pullRequestId)}/threads`,
    );
  }

  createThread(
    pullRequestId: number,
    thread: AdoCreateThreadRequest,
  ): Promise<AdoThread> {
    return this.request<AdoThread>(
      `${this.pullRequestUrl(pullRequestId)}/threads`,
      { method: "POST", json: thread, pullRequestId },
    );
  }

  updateComment(
    pullRequestId: number,
    threadId: number,
    commentId: number,
    content: string,
    stillOwned?: () => Promise<boolean>,
  ): Promise<AdoComment> {
    return this.request<AdoComment>(
      `${this.pullRequestUrl(pullRequestId)}/threads/${threadId}/comments/${commentId}`,
      { method: "PATCH", json: { content }, pullRequestId, stillOwned },
    );
  }
}
