import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { escapeRegExp } from "../../../github/validation/trigger";
import {
  MAX_INCREMENTAL_PATHS,
  buildFocus,
  changedOwnPaths,
  importStem,
  importsModule,
  isTestPath,
  parseDiffFootprints,
  scanInterdiff,
} from "../incremental";
import {
  AutoapproveError,
  type AutoapproveIncremental,
  type AutoapproveIncrementalEvidence,
} from "../types";
import { git, type GitRepo } from "./git";
import { DIFF_OPTIONS } from "./inventory";

// Importers are searched for this many changed source files at most, in one
// `git grep`; the rest are listed without importers.
const MAX_IMPORTER_SEARCHES = 200;
const SOURCE_PATHSPECS = [
  "*.ts",
  "*.tsx",
  "*.js",
  "*.jsx",
  "*.mjs",
  "*.cjs",
  "*.mts",
  "*.cts",
];

/**
 * Writes what an incremental judgment reads next to the full evidence: the
 * pull request's own diff at the prior head, the head-tree changes since the
 * prior head on every path whose own change moved, and a focus list naming
 * the changed symbols, their importers, the tests that exercise them, and
 * the paths the prior verdict discussed. Paths the base alone changed are
 * left out, so a merge of the base into the branch is not mistaken for the
 * author's work.
 */
export async function writeIncrementalEvidence(input: {
  repo: GitRepo;
  evidenceDir: string;
  diffPath: string;
  mergeBase: string;
  headSha: string;
  incremental: AutoapproveIncremental;
}): Promise<AutoapproveIncrementalEvidence> {
  const { repo, incremental, headSha } = input;
  const { priorHeadSha, priorBaseSha } = incremental;
  try {
    await git(
      [
        "fetch",
        "--no-tags",
        "--no-recurse-submodules",
        "origin",
        priorBaseSha,
        priorHeadSha,
      ],
      repo,
    );
  } catch {
    // Both may already be here; they are verified below either way.
  }
  for (const sha of [priorBaseSha, priorHeadSha]) {
    const resolved = await git(
      ["rev-parse", "--verify", `${sha}^{commit}`],
      repo,
    );
    if (resolved !== sha) {
      throw new AutoapproveError(
        "pr_risk_prior_unresolved",
        "Autoapprove could not resolve the prior revisions",
      );
    }
  }
  const priorMergeBase = await git(
    ["merge-base", priorBaseSha, priorHeadSha],
    repo,
  );
  const priorDiffPath = join(input.evidenceDir, "own-diff-at-prior.patch");
  const interdiffPath = join(input.evidenceDir, "interdiff.patch");
  const focusPath = join(input.evidenceDir, "focus.json");
  await git(
    [
      "--no-pager",
      "diff",
      ...DIFF_OPTIONS,
      `--output=${priorDiffPath}`,
      priorMergeBase,
      priorHeadSha,
    ],
    repo,
  );
  const baseMoved = priorMergeBase !== input.mergeBase;
  const upstreamPaths = new Set(
    baseMoved
      ? (
          await git(
            [
              "--no-pager",
              "diff",
              "--name-only",
              "-z",
              priorMergeBase,
              input.mergeBase,
            ],
            repo,
            { raw: true },
          )
        )
          .split("\0")
          .filter(Boolean)
      : [],
  );
  const changed = changedOwnPaths(
    parseDiffFootprints(await readFile(priorDiffPath, "utf8")),
    parseDiffFootprints(await readFile(input.diffPath, "utf8")),
    upstreamPaths,
  );
  if (changed.length > MAX_INCREMENTAL_PATHS) {
    throw new AutoapproveError(
      "pr_risk_incremental_too_wide",
      "Too many paths changed since the prior verdict",
    );
  }
  const pathspecs = [
    ...new Set(
      changed.flatMap((entry) => [
        entry.path,
        ...(entry.previousPaths ??
          (entry.previousPath ? [entry.previousPath] : [])),
      ]),
    ),
  ].map((path) => `:(literal)${path}`);
  if (pathspecs.length === 0) {
    await writeFile(interdiffPath, "", "utf8");
  } else {
    await git(
      [
        "--no-pager",
        "diff",
        ...DIFF_OPTIONS,
        `--output=${interdiffPath}`,
        priorHeadSha,
        headSha,
        "--",
        ...pathspecs,
      ],
      repo,
    );
  }
  const importers = new Map<string, string[]>();
  const sources = changed.filter(
    (entry) =>
      entry.change !== "removed_from_pr" &&
      !isTestPath(entry.path) &&
      importStem(entry.path) !== null,
  );
  const searched = sources.slice(0, MAX_IMPORTER_SEARCHES).flatMap((entry) => {
    const stem = importStem(entry.path);
    return stem ? [{ path: entry.path, stem }] : [];
  });
  if (searched.length > 0) {
    const names = [
      ...new Set(searched.map(({ stem }) => stem.split("/").at(-1) ?? stem)),
    ];
    const includesIndex = searched.some(({ path }) =>
      /(?:^|\/)index\.[cm]?[jt]sx?$/i.test(path),
    );
    const namedPart = `[^'"]*\\b(${names
      .map(escapeRegExp)
      .join("|")})(/index)?(\\.[cm]?[jt]sx?)?`;
    const pattern = includesIndex
      ? `['"](${namedPart}|\\.{1,2}/?)['"]`
      : `['"]${namedPart}['"]`;
    let output = "";
    try {
      // One search for every stem: each match is printed as
      // `<rev>:<path>\0<matched specifier>`, so it can be attributed.
      output = await git(
        [
          "grep",
          "-o",
          "-z",
          "-E",
          "-e",
          pattern,
          headSha,
          "--",
          ...SOURCE_PATHSPECS,
        ],
        repo,
        { raw: true },
      );
    } catch (error) {
      // `git grep` exits 1 when nothing matches; anything else leaves the
      // focus list without importers, which the log should say.
      const cause = error instanceof Error ? error.cause : undefined;
      if (!(cause instanceof Error && "code" in cause && cause.code === 1)) {
        console.warn(
          `Autoapprove importer search failed: ${error instanceof Error ? error.message : "git grep failed"}`,
        );
      }
    }
    for (const line of output.split("\n")) {
      const separator = line.indexOf("\0");
      if (separator === -1) continue;
      const importer = line.slice(headSha.length + 1, separator);
      const specifier = line.slice(separator + 1).slice(1, -1);
      for (const { path, stem } of searched) {
        if (importer === path) continue;
        if (!importsModule(importer, specifier, stem)) continue;
        const list = importers.get(path) ?? [];
        if (!list.includes(importer)) list.push(importer);
        importers.set(path, list);
      }
    }
    for (const list of importers.values()) list.sort();
  }
  const dirs = [
    ...new Set(
      sources
        .map((entry) => entry.path.slice(0, entry.path.lastIndexOf("/") + 1))
        // A test beside a root-level file is not looked for.
        .filter(Boolean),
    ),
  ];
  const stems = new Set(
    sources.map((entry) =>
      (entry.path.split("/").at(-1) ?? "").replace(/\.[^.]+$/, ""),
    ),
  );
  const siblingTests =
    dirs.length === 0
      ? []
      : (
          await git(
            [
              "ls-tree",
              "-r",
              "--name-only",
              "-z",
              headSha,
              "--",
              ...dirs.map((dir) => `:(literal)${dir}`),
            ],
            repo,
            { raw: true },
          )
        )
          .split("\0")
          .filter((path) => {
            const name = path.split("/").at(-1) ?? "";
            const stem = name.replace(/\.(?:spec|test)\.[^.]+$/i, "");
            return isTestPath(path) && stem !== name && stems.has(stem);
          });
  const focus = buildFocus({
    priorHeadSha,
    baseMoved,
    changed,
    upstreamPaths,
    scanned: scanInterdiff(await readFile(interdiffPath, "utf8")),
    importers,
    siblingTests,
    prior: incremental.prior,
  });
  await writeFile(focusPath, `${JSON.stringify(focus, null, 2)}\n`, "utf8");
  return { interdiffPath, priorDiffPath, focusPath, focus };
}
