import * as core from "@actions/core";
import { execFileSync } from "child_process";
import { lstat, mkdtemp, readFile } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import { createOctokit, type Octokits } from "../github/api/client";
import { GITHUB_SERVER_URL } from "../github/api/config";
import { ghAuthenticatedGit } from "../github/data/pr-checkout";
import { listDroidThreads } from "../github/operations/review-lifecycle";
import { publishReviewFix } from "../github/operations/review-fix";
import { fixProposalSchema, type FixMode } from "../core/review/fix";
import { pluralize } from "../core/review/render/helpers";
import { parseSecurityReport } from "../core/review/security-report";
import { handleUpdatePRDescription } from "../mcp/github-pr-server";
import { DroidRunType } from "../run-type";
import { redactCredentials } from "../utils/redact-credentials";
import { replyToPullRequestComment } from "../github/operations/comments/reply";

export type PostCommandOptions = {
  owner: string;
  repo: string;
  prNumber: number;
  actor: string;
  mode: "fix" | "question" | "fill" | "security-full";
  expectedHead: string;
  fixMode: FixMode;
  outputPath: string;
  rootCommentId?: number;
  success: boolean;
};

/** Metadata is bound by immutable prepare outputs, never by the model's proposal. */
export async function postCommand(
  octokit: Octokits,
  options: PostCommandOptions,
): Promise<void> {
  const { owner, repo, prNumber } = options;
  const threads =
    options.mode === "fix" || options.mode === "question"
      ? await listDroidThreads({ octokit, owner, repo, prNumber })
      : [];
  const selected = options.rootCommentId
    ? threads.filter((thread) => thread.commentId === options.rootCommentId)
    : threads.filter((thread) => !thread.resolved);
  if (options.rootCommentId && !selected.length)
    throw new Error(
      "The selected comment is not a verified Droid finding on this PR",
    );
  let replyAttempted = false;
  const reply = async (body: string) => {
    replyAttempted = true;
    await replyToPullRequestComment({
      octokit,
      owner,
      repo,
      prNumber,
      body,
      type: options.rootCommentId ? "review" : "issue",
      commentId: options.rootCommentId ?? 0,
    });
  };
  try {
    if (!options.success)
      throw new Error(
        "Droid could not finish this request. Please retry the command.",
      );
    const stat = await lstat(options.outputPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4 * 1024 * 1024)
      throw new Error(
        "The command output is missing, too large, or not a regular file",
      );
    const text = await readFile(options.outputPath, "utf8");
    if (options.mode === "fill") {
      await handleUpdatePRDescription({
        owner,
        repo,
        prNumber,
        body: text,
        mode: "generated",
        octokit,
      });
      await reply("Droid updated its generated block in the PR description.");
    } else if (options.mode === "security-full") {
      await reply(
        `Full security report: ${await publishSecurityReport(octokit, options, text)}`,
      );
    } else if (options.mode === "question") {
      if (!options.rootCommentId)
        throw new Error(
          "Questions must be answered inside their verified Droid review thread",
        );
      if (!text.trim() || text.length > 60000)
        throw new Error("The thread answer is empty or too long");
      await reply(text);
    } else {
      if (!selected.some((thread) => !thread.resolved))
        throw new Error(
          "No selected Droid findings are still open; no fix was published",
        );
      const raw: unknown = JSON.parse(text);
      // A valid no-op is useful and must not create an empty commit.
      const noOp = fixProposalSchema
        .extend({ files: fixProposalSchema.shape.files.min(0).max(0) })
        .safeParse(raw);
      if (noOp.success) {
        await reply(
          `No fix was published.\n\n${redactCredentials(noOp.data.summary)}\n\n⚠️ Tests were not run.`,
        );
      } else {
        const result = await publishReviewFix(
          octokit,
          {
            owner,
            repo,
            prNumber,
            actor: options.actor,
            expectedHead: options.expectedHead,
            mode: options.fixMode,
            allowedPaths: [
              ...new Set(
                selected
                  .filter((thread) => !thread.resolved)
                  .map((thread) => thread.path),
              ),
            ],
          },
          raw,
        );
        await reply(result.body);
      }
    }
  } catch (error) {
    const message = redactCredentials(
      error instanceof Error ? error.message : String(error),
    );
    if (!replyAttempted)
      await reply(`Droid could not ${FAILURES[options.mode]}. ${message}`);
    throw new Error(message);
  }
}

const FAILURES: Record<PostCommandOptions["mode"], string> = {
  fix: "publish this fix",
  question: "answer this question",
  fill: "update the PR description",
  "security-full": "publish the security report",
};

// Pushes the commits the session bundled to a new report branch, opens its PR
// and renders its description with the scan's own handler: the steps a full
// scan takes with its write token in Actions.
async function publishSecurityReport(
  octokit: Octokits,
  options: PostCommandOptions,
  text: string,
): Promise<string> {
  const { owner, repo, expectedHead, outputPath } = options;
  const { review } = parseSecurityReport(text, expectedHead);
  const date = new Date().toISOString().slice(0, 10);
  const branch = `droid/security-report-${date}`;
  const remote = `${GITHUB_SERVER_URL}/${owner}/${repo}.git`;
  const env = {
    ...process.env,
    GIT_DIR: await mkdtemp(path.join(tmpdir(), "security-report-")),
    GH_TOKEN: process.env.GITHUB_TOKEN,
  };
  const git = (...args: string[]) =>
    execFileSync("git", ghAuthenticatedGit(args), { env, stdio: "pipe" });
  git("init", "-q", "--bare");
  git("fetch", "-q", "--depth=1", remote, expectedHead);
  const bundle = path.join(path.dirname(outputPath), "security_report.bundle");
  git("fetch", "-q", bundle, "HEAD");
  git("push", "-q", remote, `FETCH_HEAD:refs/heads/${branch}`);
  const { data: repository } = await octokit.rest.repos.get({ owner, repo });
  const findings = pluralize(review.findings.length, "finding");
  const { data: pr } = await octokit.rest.pulls.create({
    owner,
    repo,
    head: branch,
    base: repository.default_branch,
    title: `fix(security): Security scan report - ${date} (${findings})`,
    body: "Droid is preparing the validated security report.",
  });
  // The handler takes the scan's context from the environment, where Actions
  // puts it for its MCP server.
  Object.assign(process.env, {
    DROID_EXEC_RUN_TYPE: DroidRunType.SecurityScan,
    SECURITY_REPORT_SOURCE_REVISION: expectedHead,
    SECURITY_REPORT_BRANCH: branch,
    SECURITY_REPORT_BASE_BRANCH: repository.default_branch,
    SECURITY_REPORT_AUTHOR: pr.user.login,
    SECURITY_REPORT_ACTOR: options.actor,
    SECURITY_REPORT_TRIGGER_NUMBER: String(options.prNumber),
  });
  await handleUpdatePRDescription({
    owner,
    repo,
    prNumber: pr.number,
    body: text,
    mode: "security-report",
    octokit,
  });
  return pr.html_url;
}

export async function run(): Promise<void> {
  const mode = process.env.COMMAND_MODE;
  const fixMode = process.env.COMMAND_FIX_MODE;
  const prNumber = Number(process.env.COMMAND_PR_NUMBER);
  const root = process.env.COMMAND_ROOT_COMMENT_ID;
  if (
    (mode !== "fix" &&
      mode !== "question" &&
      mode !== "fill" &&
      mode !== "security-full") ||
    (fixMode !== "commit" && fixMode !== "pr" && fixMode !== "off") ||
    !Number.isSafeInteger(prNumber) ||
    prNumber <= 0 ||
    !process.env.COMMAND_EXPECTED_HEAD ||
    !/^[0-9a-f]{40,64}$/i.test(process.env.COMMAND_EXPECTED_HEAD) ||
    !process.env.REPO_OWNER ||
    !process.env.REPO_NAME ||
    !process.env.COMMAND_ACTOR ||
    !process.env.COMMAND_OUTPUT_PATH ||
    !process.env.GITHUB_TOKEN ||
    (root && (!/^\d+$/.test(root) || !Number.isSafeInteger(Number(root))))
  )
    throw new Error("Missing or invalid trusted command outputs");
  await postCommand(createOctokit(process.env.GITHUB_TOKEN), {
    owner: process.env.REPO_OWNER,
    repo: process.env.REPO_NAME,
    prNumber,
    actor: process.env.COMMAND_ACTOR,
    expectedHead: process.env.COMMAND_EXPECTED_HEAD,
    mode,
    fixMode,
    outputPath: process.env.COMMAND_OUTPUT_PATH,
    ...(root ? { rootCommentId: Number(root) } : {}),
    success: process.env.DROID_SUCCESS === "true",
  });
}
if (import.meta.main)
  run().catch((error) => {
    core.setFailed(
      redactCredentials(error instanceof Error ? error.message : String(error)),
    );
    process.exitCode = 1;
  });
