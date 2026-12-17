import { describe, it, expect } from "vitest";
import { buildPricingTableFromLiteLLM } from "@ccclub/shared";

const UPDATED_AT = "2026-01-01T00:00:00.000Z";

const FEED = {
  sample_spec: { mode: "chat", input_cost_per_token: 1 },
  "gpt-5": {
    mode: "chat",
    input_cost_per_token: 0.00000125,
    output_cost_per_token: 0.00001,
    cache_read_input_token_cost: 1.25e-7,
  },
  "gpt-5-codex": {
    mode: "responses",
    input_cost_per_token: 0.00000125,
    output_cost_per_token: 0.00001,
    cache_read_input_token_cost: 1.25e-7,
  },
  "gpt-5.5": {
    mode: "responses",
    input_cost_per_token: 0.000005,
    output_cost_per_token: 0.00003,
    cache_read_input_token_cost: 0.0000005,
    input_cost_per_token_above_272k_tokens: 0.00001,
    output_cost_per_token_above_272k_tokens: 0.000045,
    cache_read_input_token_cost_above_272k_tokens: 0.000001,
  },
  "claude-sonnet-4-6": {
    mode: "chat",
    litellm_provider: "anthropic",
    input_cost_per_token: 0.000003,
    output_cost_per_token: 0.000015,
    cache_creation_input_token_cost: 0.00000375,
    cache_creation_input_token_cost_above_1hr: 0.000006,
    cache_read_input_token_cost: 3e-7,
  },
  "gpt-4o-mini-tts": {
    mode: "audio_speech",
    input_cost_per_token: 0.0000006,
    output_cost_per_token: 0.000012,
  },
  "llama-4-maverick": {
    mode: "chat",
    input_cost_per_token: 0.0000002,
    output_cost_per_token: 0.0000006,
  },
  "azure/gpt-5": {
    mode: "chat",
    input_cost_per_token: 0.005, // must lose to the bare "gpt-5" key
    output_cost_per_token: 0.005,
  },
  "vertex_ai/gemini-2.5-pro": {
    mode: "chat",
    input_cost_per_token: 0.00000125,
    output_cost_per_token: 0.00001,
  },
  "xai/grok-4.6": {
    mode: "chat",
    litellm_provider: "xai",
    input_cost_per_token: 0.000002,
    output_cost_per_token: 0.000006,
    cache_read_input_token_cost: 0.0000005,
    input_cost_per_token_above_200k_tokens: 0.000004,
    output_cost_per_token_above_200k_tokens: 0.000012,
    cache_read_input_token_cost_above_200k_tokens: 0.000001,
  },
  "xai/grok-4": {
    mode: "chat",
    litellm_provider: "xai",
    input_cost_per_token: 0.000003,
    output_cost_per_token: 0.000015,
    input_cost_per_token_above_128k_tokens: 0.000006,
    output_cost_per_token_above_128k_tokens: 0.00003,
    // A null 200k field must not invent a half-built higher tier.
    input_cost_per_token_above_200k_tokens: null,
  },
  "corrupt-gpt-model": {
    mode: "chat",
    input_cost_per_token: 5, // $5 per token — rejected as corrupt
    output_cost_per_token: 0.00001,
  },
};

describe("buildPricingTableFromLiteLLM", () => {
  it("converts per-token prices to USD per million tokens", () => {
    const table = buildPricingTableFromLiteLLM(FEED, UPDATED_AT);
    // No cache-write price in the feed: OpenAI bills those tokens as input.
    expect(table?.models["gpt-5"]).toEqual({
      input: 1.25,
      output: 10,
      cacheCreation: 1.25,
      cacheRead: 0.125,
      flexMultiplier: 0.5,
    });
    expect(table?.models["claude-sonnet-4-6"]).toEqual({
      input: 3,
      output: 15,
      cacheCreation: 3.75,
      cacheCreation1h: 6,
      cacheRead: 0.3,
    });
  });

  it("includes chat and responses modes only", () => {
    const table = buildPricingTableFromLiteLLM(FEED, UPDATED_AT);
    expect(table?.models["gpt-5-codex"]).toBeDefined();
    expect(table?.models["gpt-4o-mini-tts"]).toBeUndefined();
  });

  it("includes Grok models and reads provider-specific long-context bands from field names", () => {
    const table = buildPricingTableFromLiteLLM(FEED, UPDATED_AT);
    expect(table?.models["grok-4.6"]).toEqual({
      input: 2,
      output: 6,
      cacheCreation: 2,
      cacheRead: 0.5,
      longContextThreshold: 200_000,
      inputLongContext: 4,
      outputLongContext: 12,
      cacheReadLongContext: 1,
    });
    expect(table?.models["grok-4"]).toEqual({
      input: 3,
      output: 15,
      // xAI lists no write charge and reads cache at a quarter of input.
      cacheCreation: 3,
      cacheRead: 0.75,
      longContextThreshold: 128_000,
      inputLongContext: 6,
      outputLongContext: 30,
    });
  });

  it("keeps OpenAI long-context rates and ccusage-compatible tier multipliers", () => {
    const table = buildPricingTableFromLiteLLM(FEED, UPDATED_AT);
    expect(table?.models["gpt-5.5"]).toEqual({
      input: 5,
      output: 30,
      cacheCreation: 5,
      cacheRead: 0.5,
      longContextThreshold: 272_000,
      inputLongContext: 10,
      outputLongContext: 45,
      cacheReadLongContext: 1,
      fastMultiplier: 2.5,
      flexMultiplier: 0.5,
    });
  });

  it("reads tier multipliers off the feed's own priority / flex / ultrafast prices", () => {
    const table = buildPricingTableFromLiteLLM({
      "gpt-9-astra": {
        mode: "responses",
        litellm_provider: "openai",
        input_cost_per_token: 0.000008,
        output_cost_per_token: 0.00004,
        cache_read_input_token_cost: 4e-7,
        input_cost_per_token_priority: 0.000016,
        input_cost_per_token_flex: 0.000004,
        input_cost_per_token_ultrafast: 0.000048,
      },
      "claude-opus-9": {
        mode: "chat",
        litellm_provider: "anthropic",
        input_cost_per_token: 0.000004,
        output_cost_per_token: 0.00002,
        cache_creation_input_token_cost: 0.000005,
        cache_read_input_token_cost: 2e-7,
        provider_specific_entry: { us: 1.1, fast: 2 },
      },
      "claude-opus-4-6-20260115": {
        mode: "chat",
        litellm_provider: "anthropic",
        input_cost_per_token: 0.000005,
        output_cost_per_token: 0.000025,
      },
    }, UPDATED_AT);
    expect(table?.models["gpt-9-astra"]).toMatchObject({ fastMultiplier: 2, flexMultiplier: 0.5, ultrafastMultiplier: 6 });
    expect(table?.models["claude-opus-9"].fastMultiplier).toBe(2);
    // Claude fast mode on Opus 4.6 is 6x, for every dated release of it.
    expect(table?.models["claude-opus-4-6-20260115"].fastMultiplier).toBe(6);
    // No tier published and none curated: the field stays absent.
    expect(table?.models["claude-opus-9"]).not.toHaveProperty("flexMultiplier");
  });

  it("reads every provider's long-context threshold, 1h writes included", () => {
    const table = buildPricingTableFromLiteLLM({
      "claude-haiku-5-5": {
        mode: "chat",
        litellm_provider: "anthropic",
        input_cost_per_token: 1e-7,
        output_cost_per_token: 5e-7,
        cache_creation_input_token_cost: 1.25e-7,
        cache_creation_input_token_cost_above_1hr: 2e-7,
        cache_read_input_token_cost: 1e-8,
        input_cost_per_token_above_100k_tokens: 5e-7,
        output_cost_per_token_above_100k_tokens: 2.5e-6,
        cache_creation_input_token_cost_above_100k_tokens: 6.25e-7,
        cache_creation_input_token_cost_above_1hr_above_100k_tokens: 1e-6,
        cache_read_input_token_cost_above_100k_tokens: 5e-8,
        // Batch and priority variants of the same band are not thresholds.
        input_cost_per_token_above_100k_tokens_batches: 2.5e-7,
      },
      "gemini/gemini-3-pro": {
        mode: "chat",
        litellm_provider: "gemini",
        input_cost_per_token: 0.000002,
        output_cost_per_token: 0.000012,
        cache_read_input_token_cost: 2e-7,
        input_cost_per_token_above_200k_tokens: 0.000004,
        output_cost_per_token_above_200k_tokens: 0.000018,
      },
    }, UPDATED_AT);
    expect(table?.models["claude-haiku-5-5"]).toEqual({
      input: 0.1,
      output: 0.5,
      cacheCreation: 0.125,
      cacheCreation1h: 0.2,
      cacheRead: 0.01,
      longContextThreshold: 100_000,
      inputLongContext: 0.5,
      outputLongContext: 2.5,
      cacheCreationLongContext: 0.625,
      cacheReadLongContext: 0.05,
      cacheCreation1hLongContext: 1,
    });
    expect(table?.models["gemini-3-pro"]).toMatchObject({
      longContextThreshold: 200_000,
      inputLongContext: 4,
      outputLongContext: 18,
    });
  });

  it("takes a model's price from its own vendor, not whichever reseller is listed first", () => {
    const table = buildPricingTableFromLiteLLM({
      "azure_ai/deepseek-v4-flash": {
        mode: "chat", litellm_provider: "azure_ai", input_cost_per_token: 1.9e-7, output_cost_per_token: 9e-7,
      },
      "fireworks_ai/deepseek-v4-flash": {
        mode: "chat", litellm_provider: "fireworks_ai", input_cost_per_token: 1.4e-7, output_cost_per_token: 8e-7,
      },
      "deepseek/deepseek-v4-flash": {
        mode: "chat", litellm_provider: "deepseek", input_cost_per_token: 3e-7, output_cost_per_token: 1.2e-6,
      },
      // A free trial listing must never become the model's price.
      "openrouter/z-ai/glm-5.3": {
        mode: "chat", litellm_provider: "openrouter", input_cost_per_token: 0, output_cost_per_token: 0,
      },
      "sail/zai-org/GLM-5.3": {
        mode: "chat", litellm_provider: "sail", input_cost_per_token: 9.8e-7, output_cost_per_token: 3e-6,
      },
    }, UPDATED_AT);
    expect(table?.models["deepseek-v4-flash"]).toMatchObject({ input: 0.3, output: 1.2 });
    expect(table?.models["glm-5.3"]).toMatchObject({ input: 0.98, output: 3 });
  });

  it("fills in a provider's usual cache rates when the feed lists none", () => {
    const table = buildPricingTableFromLiteLLM({
      "claude-future": {
        mode: "chat", litellm_provider: "anthropic", input_cost_per_token: 0.000004, output_cost_per_token: 0.00002,
      },
      "gemini/gemini-4-future": {
        mode: "chat", litellm_provider: "gemini", input_cost_per_token: 0.000002, output_cost_per_token: 0.00001,
      },
      "deepseek/deepseek-v9": {
        mode: "chat", litellm_provider: "deepseek", input_cost_per_token: 0.000001, output_cost_per_token: 0.000002,
      },
    }, UPDATED_AT);
    // A missing rate used to mean $0, which made cache traffic free.
    expect(table?.models["claude-future"]).toMatchObject({ cacheCreation: 5, cacheRead: 0.4, cacheCreation1h: 8 });
    expect(table?.models["gemini-4-future"]).toMatchObject({ cacheCreation: 2, cacheRead: 0.1 });
    expect(table?.models["deepseek-v9"]).toMatchObject({ cacheCreation: 1, cacheRead: 0.02 });
  });

  it("filters out model families coding agents never report", () => {
    const table = buildPricingTableFromLiteLLM(FEED, UPDATED_AT);
    expect(table?.models["llama-4-maverick"]).toBeUndefined();
    expect(table?.models.sample_spec).toBeUndefined();
  });

  it("prefers bare model IDs over provider-prefixed duplicates", () => {
    const table = buildPricingTableFromLiteLLM(FEED, UPDATED_AT);
    expect(table?.models["gpt-5"]?.input).toBe(1.25);
  });

  it("keeps provider-prefixed models that have no bare entry, under the bare ID", () => {
    const table = buildPricingTableFromLiteLLM(FEED, UPDATED_AT);
    expect(table?.models["gemini-2.5-pro"]).toEqual({ input: 1.25, output: 10, cacheCreation: 1.25, cacheRead: 0.125 });
  });

  it("drops entries with corrupt prices", () => {
    const table = buildPricingTableFromLiteLLM(FEED, UPDATED_AT);
    expect(table?.models["corrupt-gpt-model"]).toBeUndefined();
  });

  it("produces a version hash that is stable across key order", () => {
    const reversed = Object.fromEntries(Object.entries(FEED).reverse());
    const a = buildPricingTableFromLiteLLM(FEED, UPDATED_AT);
    const b = buildPricingTableFromLiteLLM(reversed, UPDATED_AT);
    expect(a?.version).toBe(b?.version);
    expect(a?.version).toMatch(/^v4-\d+-[0-9a-f]{8}$/);
  });

  it("changes the version hash when a price changes", () => {
    const changed = {
      ...FEED,
      "gpt-5": { ...FEED["gpt-5"], output_cost_per_token: 0.00002 },
    };
    const a = buildPricingTableFromLiteLLM(FEED, UPDATED_AT);
    const b = buildPricingTableFromLiteLLM(changed, UPDATED_AT);
    expect(a?.version).not.toBe(b?.version);
  });

  it("changes the version hash when a 1h cache-write price changes", () => {
    const changed = {
      ...FEED,
      "claude-sonnet-4-6": {
        ...FEED["claude-sonnet-4-6"],
        litellm_provider: "custom",
        cache_creation_input_token_cost_above_1hr: 0.000007,
      },
    };
    const a = buildPricingTableFromLiteLLM(FEED, UPDATED_AT);
    const b = buildPricingTableFromLiteLLM(changed, UPDATED_AT);
    expect(a?.version).not.toBe(b?.version);
  });

  it("changes the version hash when long-context or fast pricing changes", () => {
    const changed = {
      ...FEED,
      "gpt-5.5": {
        ...FEED["gpt-5.5"],
        provider_specific_entry: { fast: 3 },
      },
    };
    const a = buildPricingTableFromLiteLLM(FEED, UPDATED_AT);
    const b = buildPricingTableFromLiteLLM(changed, UPDATED_AT);
    expect(a?.version).not.toBe(b?.version);
  });

  it("uses Anthropic's 2x-input rule instead of stale legacy 1h fields", () => {
    const table = buildPricingTableFromLiteLLM({
      "claude-opus-3-legacy": {
        mode: "chat",
        litellm_provider: "anthropic",
        input_cost_per_token: 0.000015,
        output_cost_per_token: 0.000075,
        cache_creation_input_token_cost: 0.00001875,
        cache_creation_input_token_cost_above_1hr: 0.000006,
        cache_read_input_token_cost: 0.0000015,
      },
    }, UPDATED_AT);
    expect(table?.models["claude-opus-3-legacy"]?.cacheCreation1h).toBe(30);
  });

  it("returns null for inputs that are not the feed at all", () => {
    expect(buildPricingTableFromLiteLLM(null, UPDATED_AT)).toBeNull();
    expect(buildPricingTableFromLiteLLM([], UPDATED_AT)).toBeNull();
    expect(buildPricingTableFromLiteLLM({ only: { mode: "embedding" } }, UPDATED_AT)).toBeNull();
  });
});
