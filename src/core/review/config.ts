import {
  isMap,
  isNode,
  parseDocument,
  visit,
  YAMLSeq,
  type ParsedNode,
} from "yaml";
import { z } from "zod";
import { normalizeReviewDepth } from "../../utils/review-depth";
import type { ReviewPlatform } from "../../utils/review-session-tag";

const list = z.array(z.string().min(1).max(500)).max(200);
const sections = z.array(
  z.enum([
    "verdict",
    "findings",
    "changes",
    "details",
    "diagram",
    "risk",
    "effort",
  ]),
);
const checks = z.array(z.enum(["title", "description", "linked_issue"]));
const configSchema = z
  .object({
    review_depth: z.enum(["deep", "shallow"]).default("deep"),
    review_summary: z
      .enum(["comment", "description", "off"])
      .default("comment"),
    review_summary_sections: sections.default([
      "verdict",
      "findings",
      "changes",
      "details",
    ]),
    review_badges: z.enum(["image", "emoji", "text"]).default("image"),
    review_reactions: z.boolean().default(true),
    review_check_run: z.boolean().default(true),
    fail_on_severity: z.enum(["", "P0", "P1", "P2"]).default(""),
    review_incremental: z.boolean().default(true),
    review_auto_resolve: z.boolean().default(true),
    review_max_auto_runs: z.number().int().min(0).max(10000).default(0),
    show_dropped_findings: z.boolean().default(false),
    include_agent_prompts: z.boolean().default(true),
    fix_mode: z.enum(["commit", "pr", "off"]).default("commit"),
    review_diagram: z.enum(["auto", "off"]).default("auto"),
    review_severity_threshold: z.enum(["P0", "P1", "P2"]).default("P2"),
    review_ignore_paths: list.default([
      "**/*.lock",
      "**/*.lockb",
      "**/package-lock.json",
      "**/pnpm-lock.yaml",
      "**/go.sum",
      "**/dist/**",
      "**/build/**",
      "**/coverage/**",
      "**/*.generated.*",
      "**/generated/**",
    ]),
    review_auto_triggers: list.default([
      "opened",
      "reopened",
      "synchronize",
      "ready_for_review",
    ]),
    review_drafts: z.boolean().default(false),
    review_effort: z.boolean().default(false),
    review_category_chips: z.boolean().default(false),
    review_suggest_reviewers: z.boolean().default(false),
    review_pre_merge_checks: checks.default([]),
    automatic_review: z.boolean().default(false),
    automatic_security_review: z.boolean().optional(),
    security_severity_threshold: z
      .enum(["critical", "high", "medium", "low"])
      .default("medium"),
    security_block_on_critical: z.boolean().default(true),
    security_block_on_high: z.boolean().default(false),
  })
  .strict();

export type ReviewUxConfig = Omit<
  z.infer<typeof configSchema>,
  "automatic_security_review"
> & {
  automatic_security_review: boolean;
};
export type ReviewConfigInputs = Record<string, string | undefined>;
export const REVIEW_CONFIG_PATH = ".factory/review.yaml";
export const MAX_REVIEW_CONFIG_BYTES = 64 * 1024;
export const REVIEW_CONFIG_KEYS = Object.keys(configSchema.shape);

export class ReviewConfigError extends Error {
  constructor(message: string) {
    super(`Invalid ${REVIEW_CONFIG_PATH}: ${message}`);
    this.name = "ReviewConfigError";
  }
}

function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const result: Record<string, unknown> = Object.create(null);
  for (const [key, entry] of Object.entries(value)) result[key] = entry;
  return result;
}

const RULES_KEY = "rules";

const aliases: Record<string, string> = {
  depth: "review_depth",
  severity_threshold: "review_severity_threshold",
  ignore_paths: "review_ignore_paths",
  summary_sections: "review_summary_sections",
  badges: "review_badges",
  incremental: "review_incremental",
  auto_resolve: "review_auto_resolve",
  max_auto_runs: "review_max_auto_runs",
};

function normalizeFileConfig(value: unknown): Record<string, unknown> {
  const source = record(value);
  if (!source) throw new ReviewConfigError("expected a YAML mapping");
  const normalized: Record<string, unknown> = Object.create(null);
  for (const [key, entry] of Object.entries(source)) {
    // Factory's pull request rules share this file. Factory reads and
    // validates them; a review takes nothing from them, so whatever the key
    // holds is neither a setting nor an error here.
    if (key === RULES_KEY) continue;
    if (key === "auto_review") {
      const automatic = record(entry);
      if (
        !automatic ||
        Object.keys(automatic).some(
          (name) =>
            !["enabled", "security", "triggers", "drafts"].includes(name),
        )
      ) {
        throw new ReviewConfigError(
          "auto_review accepts enabled, security, triggers, and drafts",
        );
      }
      for (const [name, target] of Object.entries({
        enabled: "automatic_review",
        security: "automatic_security_review",
        triggers: "review_auto_triggers",
        drafts: "review_drafts",
      })) {
        if (automatic[name] !== undefined) {
          if (source[target] !== undefined)
            throw new ReviewConfigError(`duplicate setting ${target}`);
          normalized[target] = automatic[name];
        }
      }
      continue;
    }
    const target = Object.hasOwn(aliases, key) ? aliases[key]! : key;
    if (
      (key !== target && source[target] !== undefined) ||
      Object.hasOwn(normalized, target)
    ) {
      throw new ReviewConfigError(`duplicate setting ${target}`);
    }
    normalized[target] = entry;
  }
  return normalized;
}

function invalidConfig(error: z.ZodError): ReviewConfigError {
  return new ReviewConfigError(
    error.issues
      .map((issue) => {
        // Zod messages can include enum values and unknown keys from the file.
        const key = issue.path[0];
        const setting =
          typeof key === "string" && REVIEW_CONFIG_KEYS.includes(key)
            ? key
            : "root";
        return `${setting}: ${issue.code === "unrecognized_keys" ? "unknown configuration setting" : "invalid value"}`;
      })
      .join("; "),
  );
}

/**
 * The file's review settings, and whether it also has the `rules` key that
 * Factory reads. The caller supplies content fetched from the base commit,
 * never the checkout.
 */
function pruneRulesSubtree(
  document: ReturnType<typeof parseDocument>,
): boolean {
  if (!isMap(document.contents)) return false;
  const rulesIndex = document.contents.items.findIndex(
    (pair) => isNode(pair.key) && pair.key.toJSON() === RULES_KEY,
  );
  if (rulesIndex === -1) return false;
  const rulesPair = document.contents.items[rulesIndex]!;

  // Collect anchors referenced by review settings outside `rules`, then expand
  // transitively through any anchored subtrees declared inside `rules`.
  const needed = new Set<string>();
  for (const [index, pair] of document.contents.items.entries()) {
    if (index === rulesIndex || !isNode(pair.value)) continue;
    visit(pair.value, {
      Alias(_, node) {
        needed.add(node.source);
      },
    });
  }
  if (needed.size === 0 || !isNode(rulesPair.value)) {
    document.delete(RULES_KEY);
    return true;
  }

  const anchors = new Map<string, ParsedNode>();
  const anchorOrder: string[] = [];
  visit(rulesPair.value, {
    Node(_, node) {
      if ("anchor" in node && typeof node.anchor === "string" && node.anchor) {
        if (!anchors.has(node.anchor)) anchorOrder.push(node.anchor);
        anchors.set(node.anchor, node as ParsedNode);
      }
    },
  });
  const queue = [...needed];
  while (queue.length > 0) {
    const name = queue.pop()!;
    const target = anchors.get(name);
    if (!target) continue;
    visit(target, {
      Alias(_, node) {
        if (!needed.has(node.source)) {
          needed.add(node.source);
          queue.push(node.source);
        }
      },
    });
  }
  const nestedInKept = new Set<ParsedNode>();
  for (const name of anchorOrder) {
    if (!needed.has(name)) continue;
    const target = anchors.get(name)!;
    visit(target, {
      Node(_, node) {
        if (node !== target) nestedInKept.add(node as ParsedNode);
      },
    });
  }
  const kept = anchorOrder
    .filter((name) => needed.has(name))
    .map((name) => anchors.get(name)!)
    .filter((node) => !nestedInKept.has(node));
  if (kept.length === 0) {
    document.delete(RULES_KEY);
  } else {
    const seq = new YAMLSeq();
    seq.items = kept;
    rulesPair.value = seq;
  }
  return true;
}

export function parseReviewConfigFile(raw: string): {
  config: Record<string, unknown>;
  hasRules: boolean;
} {
  if (Buffer.byteLength(raw, "utf8") > MAX_REVIEW_CONFIG_BYTES)
    throw new ReviewConfigError("file exceeds 64 KiB");
  try {
    const document = parseDocument(raw, { uniqueKeys: true });
    if (document.errors.length)
      throw new ReviewConfigError("configuration is not valid YAML");
    // Prune the Factory-owned `rules` subtree before alias-limited JS
    // conversion while keeping any anchors referenced by review settings.
    const hasRules = pruneRulesSubtree(document);
    const value: unknown = document.toJS({ maxAliasCount: 20 });
    const config = normalizeFileConfig(value ?? {});
    const parsed = configSchema.partial().safeParse(config);
    if (!parsed.success) throw invalidConfig(parsed.error);
    // Whatever the key holds, an empty list included: what it means is
    // Factory's to say.
    return { config, hasRules };
  } catch (error) {
    if (error instanceof ReviewConfigError) throw error;
    // Parser errors can quote source values. Never leak raw config or secrets.
    throw new ReviewConfigError("configuration is not valid YAML");
  }
}

/** The review settings of `parseReviewConfigFile`. */
export function parseReviewConfigYaml(raw: string): Record<string, unknown> {
  return parseReviewConfigFile(raw).config;
}

const inputSchemas = Object.fromEntries(
  Object.entries(configSchema.shape).map(([key, value]) => {
    let schema: z.ZodTypeAny = value;
    while (schema instanceof z.ZodDefault || schema instanceof z.ZodOptional) {
      schema =
        schema instanceof z.ZodDefault
          ? schema.removeDefault()
          : schema.unwrap();
    }
    return [key, schema];
  }),
);

function inputValue(key: string, raw: string): unknown {
  if (key === "review_depth") return normalizeReviewDepth(raw);
  const schema = inputSchemas[key];
  if (schema instanceof z.ZodBoolean) {
    if (raw !== "true" && raw !== "false")
      throw new ReviewConfigError(`${key} must be true or false`);
    return raw === "true";
  }
  if (key === "review_max_auto_runs") {
    if (!/^\d+$/.test(raw))
      throw new ReviewConfigError(`${key} must be a nonnegative integer`);
    return Number(raw);
  }
  if (schema instanceof z.ZodArray) {
    if (raw === "[]" || raw === "off") return [];
    return raw
      .split(/[,\n]/)
      .map((value) => value.trim())
      .filter(Boolean);
  }
  if (key === "fail_on_severity" && raw === "off") return "";
  return raw;
}

/** Precedence: built-in defaults < base-branch file < nonempty action inputs. */
export function resolveReviewUxConfig(
  options: {
    fileConfig?: Record<string, unknown>;
    inputs?: ReviewConfigInputs;
  } = {},
): ReviewUxConfig {
  const overrides: Record<string, unknown> = {};
  for (const key of REVIEW_CONFIG_KEYS) {
    const raw = options.inputs?.[key]?.trim();
    if (raw) overrides[key] = inputValue(key, raw);
  }
  const parsed = configSchema.safeParse({
    ...options.fileConfig,
    ...overrides,
  });
  if (!parsed.success) throw invalidConfig(parsed.error);
  return {
    ...parsed.data,
    automatic_security_review:
      parsed.data.automatic_security_review ?? parsed.data.automatic_review,
  };
}

export function reviewInputsFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): ReviewConfigInputs {
  return Object.fromEntries(
    REVIEW_CONFIG_KEYS.map((key) => [key, env[key.toUpperCase()]]),
  );
}

export function reviewConfigFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): ReviewUxConfig {
  if (env.REVIEW_CONFIG_JSON) {
    let bound: unknown;
    try {
      bound = JSON.parse(env.REVIEW_CONFIG_JSON);
    } catch {
      throw new ReviewConfigError("invalid immutable configuration output");
    }
    const config = record(bound);
    if (!config)
      throw new ReviewConfigError("invalid immutable configuration output");
    return resolveReviewUxConfig({ fileConfig: config });
  }
  return resolveReviewUxConfig({ inputs: reviewInputsFromEnvironment(env) });
}

export const DEFAULT_REVIEW_CHECK_NAME = "Droid Review";
export const DEFAULT_SECURITY_REVIEW_CHECK_NAME = "Droid Security Review";

/**
 * A default name counts as unset, so a run that passes it keeps the PR's
 * existing unnamed summary comment and its review state.
 */
export function reviewCheckNameFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const name = env.REVIEW_CHECK_NAME?.trim();
  if (
    !name ||
    name === DEFAULT_REVIEW_CHECK_NAME ||
    name === DEFAULT_SECURITY_REVIEW_CHECK_NAME
  )
    return undefined;
  return name;
}

export function reviewConfigEnvironment(
  config: ReviewUxConfig,
): Record<string, string> {
  return {
    ...Object.fromEntries(
      Object.entries(config).map(([key, value]) => [
        key.toUpperCase(),
        Array.isArray(value)
          ? value.length
            ? value.join(",")
            : "[]"
          : String(value),
      ]),
    ),
    REVIEW_CONFIG_JSON: JSON.stringify(config),
  };
}

export function shouldIgnoreReviewPath(
  filePath: string,
  config: Pick<ReviewUxConfig, "review_ignore_paths">,
): boolean {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  return config.review_ignore_paths.some((pattern) =>
    new Bun.Glob(pattern).match(normalized),
  );
}

const AUTO_TRIGGER_DESCRIPTIONS: Record<string, string> = {
  opened: "newly opened pull requests",
  reopened: "reopened pull requests",
  synchronize: "new pushes",
  ready_for_review: "pull requests marked ready for review",
  edited: "pull request edits",
};

export function automaticReviewSkipReason(options: {
  config: ReviewUxConfig;
  draft: boolean;
  eventAction?: string;
  manual: boolean;
  platform?: ReviewPlatform;
}): string | null {
  if (options.manual) return null;
  if (options.draft && !options.config.review_drafts)
    return "draft PR. Comment @droid review to run anyway.";
  if (
    options.eventAction &&
    !options.config.review_auto_triggers.includes(options.eventAction)
  ) {
    const { eventAction, platform } = options;
    // GitLab infers "opened" when it has no previous review, not from a webhook.
    const events =
      platform === "gitlab" && eventAction === "opened"
        ? "merge requests without a previous review"
        : Object.hasOwn(AUTO_TRIGGER_DESCRIPTIONS, eventAction)
          ? AUTO_TRIGGER_DESCRIPTIONS[eventAction]
          : `"${eventAction}" events`;
    return `automatic reviews of ${events} are turned off for this repository`;
  }
  return null;
}
