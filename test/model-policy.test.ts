import { afterEach, describe, expect, it } from "bun:test";
import {
  applyModelPolicyFallback,
  fetchModelPolicy,
  isCustomModel,
  isModelAllowedByPolicy,
  isModelPolicyError,
} from "../src/utils/model-policy";
import { resolveReviewConfig } from "../src/utils/review-depth";

const originalFetch = globalThis.fetch;
const originalApiKey = process.env.FACTORY_API_KEY;

function mockFetch(handler: () => Promise<Response> | Response) {
  globalThis.fetch = Object.assign(async () => handler(), {
    preconnect: () => {},
  }) as unknown as typeof fetch;
}

function managedSettingsResponse(
  modelPolicy: unknown,
  customModels?: unknown,
): Response {
  return new Response(
    JSON.stringify({ success: true, settings: { modelPolicy, customModels } }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalApiKey === undefined) {
    delete process.env.FACTORY_API_KEY;
  } else {
    process.env.FACTORY_API_KEY = originalApiKey;
  }
});

describe("isModelPolicyError", () => {
  it("matches the model policy 403 message with a straight apostrophe", () => {
    expect(
      isModelPolicyError(
        `403 {"detail":"This model is not available due to your organization's security settings."}`,
      ),
    ).toBe(true);
  });

  it("matches the model policy 403 message with a curly apostrophe", () => {
    expect(
      isModelPolicyError(
        "This model is not available due to your organization’s security settings.",
      ),
    ).toBe(true);
  });

  it("does not match unrelated errors", () => {
    expect(isModelPolicyError("500 Internal Server Error")).toBe(false);
    expect(isModelPolicyError(undefined)).toBe(false);
    expect(isModelPolicyError("")).toBe(false);
  });
});

describe("isModelAllowedByPolicy", () => {
  it("allows any model when there is no policy", () => {
    expect(isModelAllowedByPolicy("gpt-5.2", null)).toBe(true);
    expect(isModelAllowedByPolicy("gpt-5.2", undefined)).toBe(true);
  });

  it("denies models on the block list", () => {
    expect(
      isModelAllowedByPolicy("gpt-5.2", { blockedModelIds: ["gpt-5.2"] }),
    ).toBe(false);
  });

  it("allows everything when allowAllFactoryModels is true", () => {
    expect(
      isModelAllowedByPolicy("gpt-5.2", {
        allowAllFactoryModels: true,
        allowedModelIds: ["claude-opus-5"],
      }),
    ).toBe(true);
  });

  it("enforces a non-empty allow list", () => {
    const policy = { allowedModelIds: ["claude-opus-5", "kimi-k3"] };
    expect(isModelAllowedByPolicy("claude-opus-5", policy)).toBe(true);
    expect(isModelAllowedByPolicy("gpt-5.2", policy)).toBe(false);
  });

  it("allows a tier alias when the policy allows one of its models", () => {
    const policy = {
      allowedModelIds: ["gpt-5.6-sol", "glm-5.3-flash"],
      blockedModelIds: ["glm-5.3"],
    };
    expect(isModelAllowedByPolicy("openai-latest-balanced", policy)).toBe(true);
    expect(isModelAllowedByPolicy("oss-latest-fast", policy)).toBe(true);
  });

  it("denies a tier alias when the policy allows none of its models", () => {
    const policy = { allowedModelIds: ["gpt-5.6-sol"] };
    expect(isModelAllowedByPolicy("oss-latest-fast", policy)).toBe(false);
    expect(isModelAllowedByPolicy("anthropic-latest-premium", policy)).toBe(
      false,
    );
  });

  it("still enforces the policy on IDs that only resemble tier aliases", () => {
    const policy = { allowedModelIds: ["gpt-5.6-sol"] };
    expect(isModelAllowedByPolicy("openai-latest", policy)).toBe(false);
    expect(isModelAllowedByPolicy("openai-latest-ultra", policy)).toBe(false);
  });

  it("treats an empty allow list as unrestricted", () => {
    expect(isModelAllowedByPolicy("gpt-5.2", { allowedModelIds: [] })).toBe(
      true,
    );
  });

  it("allows an org custom model that is absent from the allow list", () => {
    const policy = {
      allowedModelIds: ["claude-opus-5"],
      customModelIds: ["custom:bedrock-sonnet-5-5", "bedrock-sonnet-5-5"],
    };
    expect(isModelAllowedByPolicy("bedrock-sonnet-5-5", policy)).toBe(true);
    expect(isModelAllowedByPolicy("custom:bedrock-sonnet-5-5", policy)).toBe(
      true,
    );
  });

  it("allows a custom: id even when the org lists no custom models", () => {
    expect(
      isModelAllowedByPolicy("custom:my-model", {
        allowedModelIds: ["claude-opus-5"],
      }),
    ).toBe(true);
  });

  it("denies custom models only when allowCustomModels is false", () => {
    const policy = {
      allowedModelIds: ["claude-opus-5"],
      allowCustomModels: false,
      customModelIds: ["bedrock-sonnet-5-5"],
    };
    expect(isModelAllowedByPolicy("bedrock-sonnet-5-5", policy)).toBe(false);
    expect(isModelAllowedByPolicy("custom:other", policy)).toBe(false);
    expect(isModelAllowedByPolicy("claude-opus-5", policy)).toBe(true);
  });

  it("keeps an allowed Factory model whose id a BYOK entry also uses", () => {
    // A proxy entry { id: "custom:openai-proxy-0", model: "gpt-5.2" } puts
    // "gpt-5.2" in customModelIds; with custom models disabled the Factory
    // allow list must still decide.
    const policy = {
      allowedModelIds: ["gpt-5.2"],
      allowCustomModels: false,
      customModelIds: ["custom:openai-proxy-0", "openai-proxy-0", "gpt-5.2"],
    };
    expect(isModelAllowedByPolicy("gpt-5.2", policy)).toBe(true);
    expect(isModelAllowedByPolicy("custom:openai-proxy-0", policy)).toBe(false);
  });

  it("still enforces the allow list on unknown non-custom ids", () => {
    const policy = {
      allowedModelIds: ["claude-opus-5"],
      customModelIds: ["bedrock-sonnet-5-5"],
    };
    expect(isModelAllowedByPolicy("bedrock-haiku-9", policy)).toBe(false);
  });
});

describe("isCustomModel", () => {
  it("recognizes the custom: prefix without a policy", () => {
    expect(isCustomModel("custom:foo", null)).toBe(true);
    expect(isCustomModel("foo", null)).toBe(false);
  });

  it("recognizes org custom model ids from the policy", () => {
    const policy = { customModelIds: ["bedrock-sonnet-5-5"] };
    expect(isCustomModel("bedrock-sonnet-5-5", policy)).toBe(true);
    expect(isCustomModel("gpt-5.2", policy)).toBe(false);
  });
});

describe("fetchModelPolicy", () => {
  it("parses the model policy from managed settings", async () => {
    mockFetch(() =>
      managedSettingsResponse({
        allowedModelIds: ["claude-opus-5"],
        allowAllFactoryModels: false,
      }),
    );

    const policy = await fetchModelPolicy("fk-test");
    expect(policy).toEqual({
      allowedModelIds: ["claude-opus-5"],
      blockedModelIds: undefined,
      allowAllFactoryModels: false,
      allowCustomModels: undefined,
      customModelIds: [],
      customBaseModelIds: [],
    });
  });

  it("collects every id a managed custom model can be addressed by", async () => {
    mockFetch(() =>
      managedSettingsResponse({ allowedModelIds: ["claude-opus-5"] }, [
        {
          id: "custom:bedrock-sonnet-5-5-0",
          model: "us.anthropic.claude-sonnet-5-5",
          displayName: "Bedrock Sonnet 5.5",
          apiKey: "[REDACTED]",
        },
        { model: "legacy-model" },
        "not-a-model",
        null,
      ]),
    );

    const policy = await fetchModelPolicy("fk-test");
    expect(policy?.customModelIds?.sort()).toEqual(
      [
        "custom:bedrock-sonnet-5-5-0",
        "bedrock-sonnet-5-5-0",
        "us.anthropic.claude-sonnet-5-5",
        "custom:us.anthropic.claude-sonnet-5-5",
        "legacy-model",
        "custom:legacy-model",
      ].sort(),
    );
  });

  it("parses allowCustomModels", async () => {
    mockFetch(() =>
      managedSettingsResponse({
        allowedModelIds: ["claude-opus-5"],
        allowCustomModels: false,
      }),
    );

    expect((await fetchModelPolicy("fk-test"))?.allowCustomModels).toBe(false);
  });

  it("returns null when the org has no model policy", async () => {
    mockFetch(() =>
      Response.json({ success: true, settings: { ideAutoConnect: true } }),
    );

    expect(await fetchModelPolicy("fk-test")).toBeNull();
  });

  it("returns null on non-OK responses", async () => {
    mockFetch(() => new Response("nope", { status: 401 }));

    expect(await fetchModelPolicy("fk-test")).toBeNull();
  });

  it("returns null on malformed payloads", async () => {
    mockFetch(() => new Response("not json", { status: 200 }));

    expect(await fetchModelPolicy("fk-test")).toBeNull();
  });

  it("returns null on network errors", async () => {
    mockFetch(() => {
      throw new Error("connection refused");
    });

    expect(await fetchModelPolicy("fk-test")).toBeNull();
  });
});

describe("applyModelPolicyFallback", () => {
  const options = { flowLabel: "code review", modelInputName: "review_model" };

  it("keeps the model when it is allowed by the policy", async () => {
    process.env.FACTORY_API_KEY = "fk-test";
    mockFetch(() => managedSettingsResponse({ allowedModelIds: ["gpt-5.2"] }));

    const result = await applyModelPolicyFallback(
      { model: "gpt-5.2", reasoningEffort: "high" },
      options,
    );
    expect(result).toEqual({ model: "gpt-5.2", reasoningEffort: "high" });
  });

  it("drops the model and returns a note when the policy disallows it", async () => {
    process.env.FACTORY_API_KEY = "fk-test";
    mockFetch(() =>
      managedSettingsResponse({ allowedModelIds: ["claude-opus-5"] }),
    );

    const result = await applyModelPolicyFallback(
      { model: "gpt-5.2", reasoningEffort: "high" },
      options,
    );
    expect(result.model).toBeUndefined();
    expect(result.reasoningEffort).toBeUndefined();
    expect(result.fallbackNote).toContain("`gpt-5.2`");
    expect(result.fallbackNote).toContain("`review_model`");
  });

  it("keeps an org custom model under an allow list that omits it", async () => {
    process.env.FACTORY_API_KEY = "fk-test";
    mockFetch(() =>
      managedSettingsResponse({ allowedModelIds: ["claude-opus-5"] }, [
        { id: "custom:bedrock-sonnet-5-5", model: "anthropic.claude-sonnet" },
      ]),
    );

    const result = await applyModelPolicyFallback(
      { model: "bedrock-sonnet-5-5", reasoningEffort: "high" },
      options,
    );
    expect(result).toEqual({
      model: "bedrock-sonnet-5-5",
      reasoningEffort: "high",
    });
  });

  it("drops a custom: model when the org disables custom models", async () => {
    process.env.FACTORY_API_KEY = "fk-test";
    mockFetch(() =>
      managedSettingsResponse({ allowCustomModels: false }, [
        { id: "custom:bedrock-sonnet-5-5" },
      ]),
    );

    const result = await applyModelPolicyFallback(
      { model: "custom:bedrock-sonnet-5-5" },
      options,
    );
    expect(result.model).toBeUndefined();
    expect(result.fallbackNote).toContain("`custom:bedrock-sonnet-5-5`");
  });

  it("drops an unprefixed custom model under an allow list when custom models are disabled", async () => {
    process.env.FACTORY_API_KEY = "fk-test";
    mockFetch(() =>
      managedSettingsResponse(
        { allowedModelIds: ["claude-opus-5"], allowCustomModels: false },
        [{ id: "custom:bedrock-sonnet-5-5" }],
      ),
    );

    const result = await applyModelPolicyFallback(
      { model: "bedrock-sonnet-5-5" },
      options,
    );
    expect(result.model).toBeUndefined();
  });

  it("keeps the model when the policy lookup fails", async () => {
    process.env.FACTORY_API_KEY = "fk-test";
    mockFetch(() => {
      throw new Error("connection refused");
    });

    const result = await applyModelPolicyFallback(
      { model: "gpt-5.2", reasoningEffort: "high" },
      options,
    );
    expect(result).toEqual({ model: "gpt-5.2", reasoningEffort: "high" });
  });

  it("skips the check when there is no API key", async () => {
    delete process.env.FACTORY_API_KEY;
    let fetchCalled = false;
    mockFetch(() => {
      fetchCalled = true;
      return managedSettingsResponse({ allowedModelIds: ["claude-opus-5"] });
    });

    const result = await applyModelPolicyFallback(
      { model: "gpt-5.2" },
      options,
    );
    expect(result.model).toBe("gpt-5.2");
    expect(fetchCalled).toBe(false);
  });

  it("passes through when no model was requested", async () => {
    process.env.FACTORY_API_KEY = "fk-test";
    let fetchCalled = false;
    mockFetch(() => {
      fetchCalled = true;
      return managedSettingsResponse({ allowedModelIds: ["claude-opus-5"] });
    });

    const result = await applyModelPolicyFallback({}, options);
    expect(result.model).toBeUndefined();
    expect(fetchCalled).toBe(false);
  });
});

// Every review path (GitLab prepare, GitHub review and validator) feeds the
// depth preset through this pre-flight when no review model is configured.
describe("applyModelPolicyFallback with the review depth preset", () => {
  const options = { flowLabel: "code review", modelInputName: "review_model" };

  for (const reviewDepth of ["deep", "shallow"]) {
    it(`drops the ${reviewDepth} preset when the allow list names no model it can resolve to`, async () => {
      process.env.FACTORY_API_KEY = "fk-test";
      mockFetch(() =>
        managedSettingsResponse({
          allowedModelIds: ["claude-opus-5-5", "claude-sonnet-5-5"],
        }),
      );

      const result = await applyModelPolicyFallback(
        resolveReviewConfig({ reviewDepth }),
        options,
      );
      expect(result.model).toBeUndefined();
      expect(result.reasoningEffort).toBeUndefined();
      expect(result.fallbackNote).toContain("`review_model`");
    });
  }

  it("drops the preset when the block list covers every model it can resolve to", async () => {
    process.env.FACTORY_API_KEY = "fk-test";
    mockFetch(() =>
      managedSettingsResponse({
        allowAllFactoryModels: true,
        blockedModelIds: ["gpt-6-luna", "gpt-5.6-luna", "gpt-5.4-mini"],
      }),
    );

    const result = await applyModelPolicyFallback(
      resolveReviewConfig({ reviewDepth: "shallow" }),
      options,
    );
    expect(result.model).toBeUndefined();
  });

  it("keeps the preset when the policy allows one model it can resolve to", async () => {
    process.env.FACTORY_API_KEY = "fk-test";
    mockFetch(() =>
      managedSettingsResponse({ allowedModelIds: ["gpt-5.6-terra"] }),
    );

    const result = await applyModelPolicyFallback(
      resolveReviewConfig({ reviewDepth: "deep" }),
      options,
    );
    expect(result).toEqual({
      model: "openai-latest-balanced",
      reasoningEffort: "medium",
    });
  });
  it("still admits a tier alias it has no candidate list for", async () => {
    process.env.FACTORY_API_KEY = "fk-test";
    mockFetch(() =>
      managedSettingsResponse({ allowedModelIds: ["claude-opus-5-5"] }),
    );

    const result = await applyModelPolicyFallback(
      { model: "newvendor-latest-fast" },
      options,
    );
    expect(result).toEqual({
      model: "newvendor-latest-fast",
      reasoningEffort: undefined,
    });
  });

  it("keeps the preset when the policy lookup fails", async () => {
    process.env.FACTORY_API_KEY = "fk-test";
    mockFetch(() => {
      throw new Error("connection refused");
    });

    const result = await applyModelPolicyFallback(
      resolveReviewConfig({ reviewDepth: "deep" }),
      options,
    );
    expect(result.model).toBe("openai-latest-balanced");
  });

  it("keeps the preset when the org has no model policy", async () => {
    process.env.FACTORY_API_KEY = "fk-test";
    mockFetch(() => Response.json({ success: true, settings: {} }));

    const result = await applyModelPolicyFallback(
      resolveReviewConfig({ reviewDepth: "shallow" }),
      options,
    );
    expect(result.model).toBe("openai-latest-fast");
  });

  it("keeps the preset when an org custom model runs one of its models", async () => {
    process.env.FACTORY_API_KEY = "fk-test";
    mockFetch(() =>
      managedSettingsResponse({ allowedModelIds: ["claude-opus-5-5"] }, [
        { id: "custom:azure-luna-0", model: "gpt-6-luna" },
      ]),
    );

    const result = await applyModelPolicyFallback(
      resolveReviewConfig({ reviewDepth: "shallow" }),
      options,
    );
    expect(result.model).toBe("openai-latest-fast");
  });

  it("drops a configured review_model tier alias the policy denies", async () => {
    process.env.FACTORY_API_KEY = "fk-test";
    mockFetch(() =>
      managedSettingsResponse({ allowedModelIds: ["gpt-6-luna"] }),
    );

    const result = await applyModelPolicyFallback(
      resolveReviewConfig({
        reviewModel: "anthropic-latest-balanced",
        reasoningEffort: "high",
      }),
      options,
    );
    expect(result.model).toBeUndefined();
    expect(result.reasoningEffort).toBeUndefined();
    expect(result.fallbackNote).toContain("`anthropic-latest-balanced`");
  });

  it("does not tell the user to remove a review_model input they never set", async () => {
    process.env.FACTORY_API_KEY = "fk-test";
    mockFetch(() =>
      managedSettingsResponse({ allowedModelIds: ["claude-opus-5-5"] }),
    );

    const result = await applyModelPolicyFallback(
      resolveReviewConfig({ reviewDepth: "deep" }),
      options,
    );
    expect(result.model).toBeUndefined();
    expect(result.fallbackNote).toContain("`openai-latest-balanced`");
    expect(result.fallbackNote).toContain("`review_model`");
    expect(result.fallbackNote).not.toContain("Remove the");
    expect(result.fallbackNote).not.toContain("recommended default");
  });
});

// The server and the CLI read `allowAllFactoryModels: false` with no allowed
// ids as "deny every Factory model"; the managed-inference lock serves it.
describe("applyModelPolicyFallback when the policy denies every Factory model", () => {
  const options = { flowLabel: "code review", modelInputName: "review_model" };
  const denyAll = { allowAllFactoryModels: false, allowedModelIds: [] };

  it("drops the depth preset", async () => {
    process.env.FACTORY_API_KEY = "fk-test";
    mockFetch(() => managedSettingsResponse(denyAll));

    const result = await applyModelPolicyFallback(
      resolveReviewConfig({ reviewDepth: "deep" }),
      options,
    );
    expect(result.model).toBeUndefined();
    expect(result.reasoningEffort).toBeUndefined();
  });

  it("drops a concrete Factory model", async () => {
    process.env.FACTORY_API_KEY = "fk-test";
    mockFetch(() => managedSettingsResponse({ allowAllFactoryModels: false }));

    const result = await applyModelPolicyFallback(
      { model: "claude-opus-5-5" },
      options,
    );
    expect(result.model).toBeUndefined();
    expect(result.fallbackNote).toContain("`claude-opus-5-5`");
  });

  it("keeps a custom: model while custom models are on", async () => {
    process.env.FACTORY_API_KEY = "fk-test";
    mockFetch(() =>
      managedSettingsResponse({ ...denyAll, allowCustomModels: true }),
    );

    const result = await applyModelPolicyFallback(
      { model: "custom:bedrock-sonnet-5-5" },
      options,
    );
    expect(result.model).toBe("custom:bedrock-sonnet-5-5");
  });

  it("keeps the preset when an org custom model runs one of its models", async () => {
    process.env.FACTORY_API_KEY = "fk-test";
    mockFetch(() =>
      managedSettingsResponse(denyAll, [
        { id: "custom:azure-luna-0", model: "gpt-6-luna" },
      ]),
    );

    const result = await applyModelPolicyFallback(
      resolveReviewConfig({ reviewDepth: "shallow" }),
      options,
    );
    expect(result.model).toBe("openai-latest-fast");
  });

  it("still admits a model when allowAllFactoryModels is unset and the allow list is empty", async () => {
    process.env.FACTORY_API_KEY = "fk-test";
    mockFetch(() => managedSettingsResponse({ allowedModelIds: [] }));

    const result = await applyModelPolicyFallback(
      resolveReviewConfig({ reviewDepth: "deep" }),
      options,
    );
    expect(result.model).toBe("openai-latest-balanced");
  });

  it("keeps the model when the policy lookup fails", async () => {
    process.env.FACTORY_API_KEY = "fk-test";
    mockFetch(() => {
      throw new Error("connection refused");
    });

    const result = await applyModelPolicyFallback(
      { model: "claude-opus-5-5" },
      options,
    );
    expect(result.model).toBe("claude-opus-5-5");
  });
});

describe("applyModelPolicyFallback with selectors the tier-alias regex misses", () => {
  const options = { flowLabel: "code review", modelInputName: "review_model" };
  const denyAll = { allowAllFactoryModels: false, allowedModelIds: [] };

  it("drops openai-latest-medium under a deny-all policy even when an org custom model runs one of its models", async () => {
    process.env.FACTORY_API_KEY = "fk-test";
    mockFetch(() =>
      managedSettingsResponse(denyAll, [
        { id: "custom:azure-luna-0", model: "gpt-6-luna" },
      ]),
    );

    const result = await applyModelPolicyFallback(
      { model: "openai-latest-medium" },
      options,
    );
    expect(result.model).toBeUndefined();
  });

  it("drops a saved anthropic-latest-medium when the allow list names one of its models", async () => {
    process.env.FACTORY_API_KEY = "fk-test";
    mockFetch(() =>
      managedSettingsResponse({ allowedModelIds: ["claude-sonnet-5"] }),
    );

    const result = await applyModelPolicyFallback(
      { model: "anthropic-latest-medium" },
      options,
    );
    expect(result.model).toBeUndefined();
  });

  it("drops anthropic-latest-opus-tier when the policy allows none of its models", async () => {
    process.env.FACTORY_API_KEY = "fk-test";
    mockFetch(() =>
      managedSettingsResponse({ allowedModelIds: ["claude-sonnet-5"] }),
    );

    const result = await applyModelPolicyFallback(
      { model: "anthropic-latest-opus-tier" },
      options,
    );
    expect(result.model).toBeUndefined();
  });

  it("keeps a version wildcard under a deny-all policy while custom models are on", async () => {
    process.env.FACTORY_API_KEY = "fk-test";
    mockFetch(() =>
      managedSettingsResponse(denyAll, [
        { id: "custom:azure-sol-0", model: "gpt-5.6-sol" },
      ]),
    );

    const result = await applyModelPolicyFallback(
      { model: "gpt-*-sol" },
      options,
    );
    expect(result.model).toBe("gpt-*-sol");
  });

  it("drops a version wildcard under a deny-all policy when custom models are off", async () => {
    process.env.FACTORY_API_KEY = "fk-test";
    mockFetch(() =>
      managedSettingsResponse({ ...denyAll, allowCustomModels: false }),
    );

    const result = await applyModelPolicyFallback(
      { model: "gpt-*-sol" },
      options,
    );
    expect(result.model).toBeUndefined();
  });

  it("keeps the preset when an org custom model serves one of its models through baseModelId", async () => {
    process.env.FACTORY_API_KEY = "fk-test";
    mockFetch(() =>
      managedSettingsResponse(denyAll, [
        {
          id: "custom:azure-deployment-0",
          model: "azure-deployment",
          baseModelId: "gpt-6-luna",
        },
      ]),
    );

    const result = await applyModelPolicyFallback(
      resolveReviewConfig({ reviewDepth: "shallow" }),
      options,
    );
    expect(result.model).toBe("openai-latest-fast");
  });

  it("drops the preset when custom models are off, even if a custom model serves a candidate through baseModelId", async () => {
    process.env.FACTORY_API_KEY = "fk-test";
    mockFetch(() =>
      managedSettingsResponse({ ...denyAll, allowCustomModels: false }, [
        {
          id: "custom:azure-deployment-0",
          model: "azure-deployment",
          baseModelId: "gpt-6-luna",
        },
      ]),
    );

    const result = await applyModelPolicyFallback(
      resolveReviewConfig({ reviewDepth: "shallow" }),
      options,
    );
    expect(result.model).toBeUndefined();
  });
  for (const [label, policy] of [
    ["a deny-all policy", denyAll],
    ["an allow list of another model", { allowedModelIds: ["gpt-5.5"] }],
  ] as const) {
    it(`drops a concrete Factory model under ${label} when a custom model has it as baseModelId`, async () => {
      process.env.FACTORY_API_KEY = "fk-test";
      mockFetch(() =>
        managedSettingsResponse(policy, [
          {
            id: "custom:My-Sonnet-0",
            model: "my-deploy",
            baseModelId: "claude-sonnet-4-6",
          },
        ]),
      );

      const result = await applyModelPolicyFallback(
        { model: "claude-sonnet-4-6" },
        options,
      );
      expect(result.model).toBeUndefined();
    });
  }

  it("says the run may use a model set in droid_args", async () => {
    process.env.FACTORY_API_KEY = "fk-test";
    mockFetch(() =>
      managedSettingsResponse({ allowedModelIds: ["claude-opus-5-5"] }),
    );

    const result = await applyModelPolicyFallback(
      resolveReviewConfig({ reviewDepth: "deep" }),
      options,
    );
    expect(result.fallbackNote).toContain("unless `droid_args` sets a model");
    expect(result.fallbackNote).not.toContain("so Droid used");
  });
});
