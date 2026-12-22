import * as childProcess from "child_process";
import * as fs from "fs";
import * as path from "path";
import {
  createGitRunner,
  FULL_COMMIT_SHA,
  gitConfigEnvironment,
  type GitRunner,
} from "../utils/git";
import { normalizeCollectionUri } from "./api/config";

export class CommitNotAvailableError extends Error {
  constructor(sha: string, label = "commit") {
    super(
      `${label} ${sha} is not available in the checkout. In Azure Pipelines, set \`fetchDepth: 0\` on the ` +
        '`checkout: self` step (and clear any "Shallow fetch" override in the pipeline settings).',
    );
    this.name = "CommitNotAvailableError";
  }
}

function run(git: GitRunner, args: string[], what: string): string {
  const result = git(args);
  if (result.status !== 0) {
    throw new Error(`git ${what} failed: ${result.stderr.trim()}`);
  }
  return result.stdout;
}

function hasCommit(git: GitRunner, sha: string): boolean {
  return git(["cat-file", "-e", `${sha}^{commit}`]).status === 0;
}

export function ensureCommit(
  git: GitRunner,
  sha: string,
  label?: string,
): void {
  if (!hasCommit(git, sha)) {
    throw new CommitNotAvailableError(sha, label);
  }
}

export function mergeBase(git: GitRunner, a: string, b: string): string {
  return run(git, ["merge-base", a, b], "merge-base").trim();
}

/**
 * Unified diff of the PR as Azure DevOps shows it: the iteration's source
 * commit against the merge base with the target.
 */
export function diffCommits(git: GitRunner, base: string, head: string) {
  return run(
    git,
    [
      "-c",
      "core.quotePath=false",
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--find-renames",
      base,
      head,
    ],
    "diff",
  );
}

const FETCH = ["fetch", "--no-tags", "--no-recurse-submodules", "--quiet"];

/** What the token-bearing git keeps of the runner's environment. */
const KEPT_FOR_FETCH = [
  "PATH",
  "LANG",
  "LC_ALL",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "GIT_SSL_CAINFO",
  "HTTPS_PROXY",
  "https_proxy",
  "NO_PROXY",
  "no_proxy",
];

/**
 * The pull request's repository under the organization URL, so the URL is
 * under the token header's scope whatever the names hold.
 */
export function repositoryFetchUrl(
  orgUrl: string,
  project: string | undefined,
  repository: string | undefined,
): string {
  if (new URL(orgUrl).protocol !== "https:") {
    throw new Error(
      `AZURE_DEVOPS_ORG_URL must be an https URL, not ${orgUrl}.`,
    );
  }
  // encodeURIComponent keeps dots, and dot segments are removed from URLs.
  for (const name of [project, repository]) {
    if (!name || name === "." || name === "..") {
      throw new Error(
        `Refusing "${name ?? ""}" as a project or repository name.`,
      );
    }
  }
  return `${normalizeCollectionUri(orgUrl)}/${encodeURIComponent(project!)}/_git/${encodeURIComponent(repository!)}`;
}

/**
 * Git in the new bare repository `dir`, reading no config but that
 * repository's own: no system or global config, and none of the caller's
 * GIT_CONFIG_*.
 */
export function bareGitRunner(
  dir: string,
  env: NodeJS.ProcessEnv = process.env,
): GitRunner {
  const baseEnv: NodeJS.ProcessEnv = {
    HOME: dir,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
  for (const name of KEPT_FOR_FETCH) {
    if (env[name] !== undefined) baseEnv[name] = env[name];
  }
  return createGitRunner(dir, { baseEnv });
}

/** Read only the Computer's system route, outside the clone and without any
 * inherited Git configuration, trace settings, or credential variables. */
export function systemGitProxy(
  dir: string,
  orgUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const result = childProcess.spawnSync(
    "git",
    [
      "config",
      "--system",
      "--get-urlmatch",
      "http.proxy",
      `${normalizeCollectionUri(orgUrl)}/`,
    ],
    {
      cwd: dir,
      env: {
        ...(env.PATH !== undefined && { PATH: env.PATH }),
        HOME: dir,
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
      encoding: "utf8",
    },
  );
  if (result.status === 1 && !result.stderr && !result.stdout && !result.error)
    return undefined;
  if (
    result.status !== 0 ||
    result.error ||
    result.stderr ||
    !/^[^\r\n\0]*\n$/.test(result.stdout)
  ) {
    throw new Error(
      "Could not read the system Git proxy for the Azure DevOps organization.",
    );
  }
  return result.stdout.slice(0, -1);
}

/** The settings the one fetch with the token runs with. */
export function fetchAuthEnvironment(
  orgUrl: string,
  authorization: string,
  proxy?: string,
): Record<string, string> {
  const scope = `http.${normalizeCollectionUri(orgUrl)}/`;
  // Counted from 0: the runner passes none of the caller's GIT_CONFIG_*.
  const config = gitConfigEnvironment(
    [
      ["protocol.allow", "never"],
      ["protocol.https.allow", "always"],
      // A redirect would carry the header to wherever it points.
      ["http.followRedirects", "false"],
      [`${scope}.extraheader`, `AUTHORIZATION: ${authorization}`],
      ...(proxy !== undefined ? [[`${scope}.proxy`, proxy] as const] : []),
    ],
    {},
  );
  // An inherited bypass list must not disable the Computer's route.
  return proxy ? { ...config, NO_PROXY: "", no_proxy: "" } : config;
}

/**
 * Fetches the commits a hosted review reads into the new bare repository
 * `dir` (git `bare`), the only git process given the token.
 * The head is fetched by SHA, then through the merge ref, which
 * also carries a fork's commits and can trail a push, so each attempt waits
 * a little longer. The clone is only read: git there runs under config the
 * caller and the pull request's earlier sessions could shape, so no fetch or
 * other transport runs in it.
 */
export async function fetchReviewCommits(opts: {
  clone: GitRunner;
  bare: GitRunner;
  dir: string;
  url: string;
  authEnv: Record<string, string>;
  pullRequestId: number;
  headSha: string;
  commonSha?: string;
  targetSha: string;
  /** The clone's HEAD as before read it, as the session user. */
  cloneHead?: string;
  sleep?: (ms: number) => Promise<void>;
}): Promise<void> {
  const { clone, bare } = opts;
  if (
    clone([
      "config",
      "--get-regexp",
      "^(extensions\\.partialclone|remote\\..+\\.promisor)$",
    ]).status === 0
  ) {
    throw new Error(
      "The clone is a partial clone; hosted reviews need a full clone, whose reads never fetch without the token.",
    );
  }
  run(bare, ["init", "--bare", "--quiet", "."], "init");
  // A large repository's history comes from the clone's objects, not the
  // network. A shallow clone's commits lack their history, so the bare
  // repository would negotiate with history it does not have.
  if (
    clone(["rev-parse", "--is-shallow-repository"]).stdout.trim() === "false"
  ) {
    const objects = run(
      clone,
      ["rev-parse", "--path-format=absolute", "--git-path", "objects"],
      "rev-parse",
    ).trim();
    if (objects.includes("\n")) {
      throw new Error(
        "The clone's path holds a newline, which git's alternates file cannot name.",
      );
    }
    fs.writeFileSync(
      path.join(opts.dir, "objects/info/alternates"),
      `${objects}\n`,
    );
    // By default git lists an alternate's refs by running git there, which
    // would read the clone's config with the token's GIT_CONFIG_* in its
    // environment. The clone's HEAD is enough to negotiate with; this
    // process reads no refs or objects in the clone, so before reads it.
    run(bare, ["config", "core.alternateRefsCommand", "true"], "config");
    const head = opts.cloneHead ?? "";
    if (FULL_COMMIT_SHA.test(head) && hasCommit(bare, head)) {
      run(bare, ["update-ref", "refs/droid/have", head], "update-ref");
    }
  }
  const fetch = (refspec: string) =>
    bare([...FETCH, opts.url, refspec], opts.authEnv);
  const keep = (sha: string, name: string) => {
    if (!hasCommit(bare, sha)) return false;
    run(bare, ["update-ref", `refs/droid/${name}`, sha], "update-ref");
    return true;
  };
  const others =
    opts.commonSha &&
    opts.commonSha.toLowerCase() !== opts.targetSha.toLowerCase()
      ? [opts.commonSha, opts.targetSha]
      : [opts.targetSha];
  const unpinned = others.flatMap((sha, i) => {
    const name = `commit-${i}`;
    if (!hasCommit(bare, sha)) fetch(sha);
    return keep(sha, name) ? [] : [{ sha, name }];
  });

  const sleep =
    opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const attempts = 4;
  const errors: string[] = [];
  for (let attempt = 1; !hasCommit(bare, opts.headSha); attempt++) {
    if (attempt > attempts) {
      throw new Error(
        `Could not fetch pull request head ${opts.headSha} after ${attempts} attempts` +
          (errors.length ? `: ${errors.at(-1)}` : "."),
      );
    }
    if (attempt > 1) await sleep(2000 * (attempt - 1));
    for (const refspec of [
      opts.headSha,
      `refs/pull/${opts.pullRequestId}/merge`,
    ]) {
      const result = fetch(refspec);
      if (result.status !== 0) errors.push(result.stderr.trim());
      if (hasCommit(bare, opts.headSha)) break;
    }
  }
  run(bare, ["update-ref", "refs/droid/head", opts.headSha], "update-ref");
  // A server that serves nothing by SHA still sends them with the merge ref,
  // which the head may not have needed.
  if (unpinned.some(({ sha }) => !hasCommit(bare, sha))) {
    fetch(`refs/pull/${opts.pullRequestId}/merge`);
  }
  for (const { sha, name } of unpinned) {
    if (!keep(sha, name)) {
      throw new CommitNotAvailableError(
        sha,
        sha === opts.targetSha ? "target commit" : "commit",
      );
    }
  }
}

export function packReviewCommits(
  bare: GitRunner,
  dir: string,
  packFile: string,
) {
  // Every ref here: the head, the pinned commits and the clone's HEAD, whose
  // objects --local leaves out with everything else the clone has.
  const name = run(
    bare,
    ["pack-objects", "--all", "--local", "-q", path.join(dir, "review")],
    "pack-objects",
  ).trim();
  fs.renameSync(path.join(dir, `review-${name}.pack`), packFile);
}

/**
 * The PR build checks out the merge commit, whose line numbers can differ
 * from the source branch; the review anchors to source-branch lines.
 */
export function checkoutDetached(git: GitRunner, sha: string): void {
  run(git, ["checkout", "--quiet", "--detach", sha], "checkout");
}
