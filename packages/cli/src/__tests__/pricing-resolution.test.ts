import { describe, it, expect } from "vitest";
import {
  FAMILY_RULES,
  LEGACY_NEUTRAL_FAST_MULTIPLIER,
  PRICING_SNAPSHOT,
  createCostCalculator,
  isCurrentPricingTable,
  mergePricingTables,
  normalizeModelId,
  parsePricingTable,
  pricingFingerprint,
  projectLegacyPricingTable,
  resolveModelPricing,
} from "@ccclub/shared";
import type { PricingTable } from "@ccclub/shared";

const MTOK = 1_000_000;

describe("normalizeModelId", () => {
  it("lowercases and trims", () => {
    expect(normalizeModelId("  Claude-Sonnet-4-6 ")).toBe("claude-sonnet-4-6");
  });

  it("strips provider prefixes as reported by OpenCode", () => {
    expect(normalizeModelId("openai/gpt-5")).toBe("gpt-5");
    expect(normalizeModelId("openrouter/anthropic/claude-sonnet-4-6")).toBe("claude-sonnet-4-6");
  });

  it("strips the Pi marker", () => {
    expect(normalizeModelId("[pi] gpt-5")).toBe("gpt-5");
  });
});

describe("resolveModelPricing", () => {
  it("matches exact model IDs from the table", () => {
    const resolved = resolveModelPricing("claude-sonnet-4-5-20250929", PRICING_SNAPSHOT);
    expect(resolved.match).toBe("exact");
    expect(resolved.pricing).toEqual({
      input: 3,
      output: 15,
      cacheCreation: 3.75,
      cacheCreation1h: 6,
      cacheRead: 0.3,
    });
  });

  it("prices a dated, effort or tier variant as the model it is a variant of", () => {
    // Each of these is billed at the base model's rate; none needs a rule.
    for (const [variant, base] of [
      ["gpt-6.3-astra-2099-01-01", "gpt-6.3-astra"],
      ["claude-opus-5-5-20990101", "claude-opus-5-5"],
      ["gemini-4-neon-xhigh", "gemini-4-neon"],
      ["gemini-4-hydrogen-tiered-high", "gemini-4-hydrogen"],
      ["claude-sonnet-4-6-thinking", "claude-sonnet-4-6"],
      ["claude-opus-4-7[1m]", "claude-opus-4-7"],
      ["gpt-5.1-codex-mini-preview", "gpt-5.1-codex-mini"],
      ["grok-4.6-preview", "grok-4.6"],
    ]) {
      const resolved = resolveModelPricing(variant, PRICING_SNAPSHOT);
      expect(resolved.match, variant).toBe("variant");
      expect(resolved.pricing, variant).toEqual(PRICING_SNAPSHOT.models[base]);
    }
  });

  it("stops at the most specific priced model, not the shortest stem", () => {
    // "…-codex-mini-x" must not fall through to gpt-5.1-codex or gpt-5.1.
    const mini = resolveModelPricing("gpt-5.1-codex-mini-x-y", PRICING_SNAPSHOT);
    expect(mini.pricing).toEqual(PRICING_SNAPSHOT.models["gpt-5.1-codex-mini"]);
    const flashLite = resolveModelPricing("gemini-2.5-flash-lite-experimental", PRICING_SNAPSHOT);
    expect(flashLite.pricing).toEqual(PRICING_SNAPSHOT.models["gemini-2.5-flash-lite"]);
  });

  it("unwraps cloud marketplace IDs to the vendor model", () => {
    const bedrock = resolveModelPricing("us.anthropic.claude-sonnet-4-5-20250929-v1:0", PRICING_SNAPSHOT);
    expect(bedrock.match).toBe("variant");
    expect(bedrock.pricing).toEqual(PRICING_SNAPSHOT.models["claude-sonnet-4-5-20250929"]);
    const vertex = resolveModelPricing("claude-opus-4-7@default", PRICING_SNAPSHOT);
    expect(vertex.pricing.input).toBe(PRICING_SNAPSHOT.models["claude-opus-4-7"].input);
  });

  it("estimates a model newer than the table from its family", () => {
    const opus = resolveModelPricing("claude-opus-9", PRICING_SNAPSHOT);
    expect(opus.match).toBe("family");
    expect(opus.pricing).toEqual(PRICING_SNAPSHOT.models["claude-opus-5-5"]);

    // OpenAI's tier word carries the price class across generations.
    const astra = resolveModelPricing("gpt-9-astra", PRICING_SNAPSHOT);
    expect(astra.match).toBe("family");
    expect(astra.pricing).toEqual(PRICING_SNAPSHOT.models["gpt-6.3-astra"]);
    // …and only there: the word inside another vendor's model name is not a tier.
    expect(resolveModelPricing("solar-pro-3", PRICING_SNAPSHOT).match).toBe("unpriced");
    expect(resolveModelPricing("acme-sol-1", PRICING_SNAPSHOT).match).toBe("unpriced");
  });

  it("prices a model nothing recognizes at $0 instead of inventing a rate", () => {
    for (const model of ["mystery-model-9000", "big-pickle", "unknown", "<synthetic>"]) {
      const resolved = resolveModelPricing(model, PRICING_SNAPSHOT);
      expect(resolved.match, model).toBe("unpriced");
      expect(createCostCalculator(PRICING_SNAPSHOT)(model, MTOK, MTOK, MTOK, MTOK), model).toBe(0);
    }
  });

  it("prices the models people route coding agents to, not only the big three", () => {
    for (const model of ["glm-5.3", "kimi-k3", "minimax-m3", "deepseek-v4-flash", "qwen3-coder"]) {
      const resolved = resolveModelPricing(model, PRICING_SNAPSHOT);
      expect(resolved.match, model).toBe("exact");
      expect(resolved.pricing.input, model).toBeGreaterThan(0);
    }
  });

  it("keeps every family representative present in the snapshot", () => {
    for (const rule of FAMILY_RULES) {
      expect(PRICING_SNAPSHOT.models[rule.modelId], `missing snapshot entry for ${rule.modelId}`).toBeDefined();
    }
  });

  it("orders family rules by specificity regardless of declaration order", () => {
    for (let i = 1; i < FAMILY_RULES.length; i++) {
      expect(FAMILY_RULES[i - 1].pattern.length).toBeGreaterThanOrEqual(FAMILY_RULES[i].pattern.length);
    }
  });
});

describe("createCostCalculator", () => {
  it("computes per-million costs across all four token kinds", () => {
    const calculate = createCostCalculator(PRICING_SNAPSHOT);
    // claude-opus-4-7: 5 + 25 + 6.25 + 0.5 per MTok
    expect(calculate("claude-opus-4-7", MTOK, MTOK, MTOK, MTOK)).toBeCloseTo(36.75);
  });

  it("prices reasoning tokens at the output rate", () => {
    const calculate = createCostCalculator(PRICING_SNAPSHOT);
    // gpt-5: output $10/MTok
    expect(calculate("gpt-5", 0, 0, 0, 0, MTOK)).toBeCloseTo(10);
  });

  it("prices the 1h subset at its tier without counting it twice", () => {
    const calculate = createCostCalculator(PRICING_SNAPSHOT);
    // Fable 5: total cache writes are 1 MTok, all at the $20/MTok 1h tier.
    expect(calculate("claude-fable-5", 0, 0, MTOK, 0, 0, MTOK)).toBeCloseTo(20);
  });

  it("clamps malformed 1h counts to the total cache-write count", () => {
    const calculate = createCostCalculator(PRICING_SNAPSHOT);
    expect(calculate("claude-fable-5", 0, 0, MTOK, 0, 0, 2 * MTOK)).toBeCloseTo(20);
  });

  it("uses prices from the given table over the snapshot", () => {
    const table = mergePricingTables(PRICING_SNAPSHOT, {
      version: "test",
      updatedAt: "2026-01-01T00:00:00.000Z",
      source: "litellm",
      models: { "gpt-5": { input: 2, output: 4, cacheCreation: 0, cacheRead: 0 } },
    });
    const calculate = createCostCalculator(table);
    expect(calculate("gpt-5", MTOK, MTOK, 0, 0)).toBeCloseTo(6);
  });

  it("applies whole-request long-context rates and the model fast multiplier", () => {
    const table = mergePricingTables(PRICING_SNAPSHOT, {
      version: "test",
      updatedAt: "2026-01-01T00:00:00.000Z",
      source: "litellm",
      models: {
        long: {
          input: 5,
          output: 30,
          cacheCreation: 6.25,
          cacheRead: 0.5,
          longContextThreshold: 272_000,
          inputLongContext: 10,
          outputLongContext: 45,
          cacheCreationLongContext: 12.5,
          cacheReadLongContext: 1,
          fastMultiplier: 2.5,
        },
      },
    });
    const calculate = createCostCalculator(table);

    // Total input is 50K uncached + 250K cached, so every bucket switches to
    // its long-context rate. Cost before fast mode is $0.795.
    expect(calculate("long", 50_000, 1_000, 0, 250_000)).toBeCloseTo(0.795);
    expect(calculate("long", 50_000, 1_000, 0, 250_000, 0, 0, "fast")).toBeCloseTo(1.9875);
    // The threshold is exclusive, matching OpenAI and ccusage.
    expect(calculate("long", 22_000, 1_000, 0, 250_000)).toBeCloseTo(0.265);
  });

  it("bills a service tier at the standard rate when the model publishes none", () => {
    const table: PricingTable = {
      version: "v4-test",
      updatedAt: "2026-07-13T00:00:00.000Z",
      source: "test",
      models: {
        plain: { input: 1, output: 0, cacheCreation: 0, cacheRead: 0 },
        tiered: {
          input: 1, output: 0, cacheCreation: 0, cacheRead: 0,
          fastMultiplier: 2, flexMultiplier: 0.5, ultrafastMultiplier: 6,
        },
      },
    };
    const calculate = createCostCalculator(table);
    // Guessing 2x for an unlisted model doubled exactly the newest models.
    for (const tier of ["fast", "flex", "ultrafast"] as const) {
      expect(calculate("plain", MTOK, 0, 0, 0, 0, 0, tier)).toBeCloseTo(1);
    }
    expect(calculate("tiered", MTOK, 0, 0, 0, 0, 0, "fast")).toBeCloseTo(2);
    expect(calculate("tiered", MTOK, 0, 0, 0, 0, 0, "flex")).toBeCloseTo(0.5);
    expect(calculate("tiered", MTOK, 0, 0, 0, 0, 0, "ultrafast")).toBeCloseTo(6);
    expect(calculate("tiered", MTOK, 0, 0, 0, 0, 0, "standard")).toBeCloseTo(1);
  });

  it("never moves a multi-request total to the long-context rate", () => {
    const table: PricingTable = {
      version: "v4-test",
      updatedAt: "2026-07-13T00:00:00.000Z",
      source: "test",
      models: {
        long: {
          input: 10, output: 50, cacheCreation: 0, cacheRead: 1,
          longContextThreshold: 272_000, inputLongContext: 20, outputLongContext: 75, cacheReadLongContext: 2,
        },
      },
    };
    const calculate = createCostCalculator(table);
    // Issue #28: two 150K requests sum to 300K, but neither crossed 272K.
    const asOneRequest = calculate("long", 100_000, 1_000, 0, 200_000);
    const asTurnTotal = calculate("long", 100_000, 1_000, 0, 200_000, 0, 0, "standard", "aggregate");
    expect(asOneRequest).toBeCloseTo(2.475);
    expect(asTurnTotal).toBeCloseTo(1.25);
  });

  it("applies Claude Haiku 5.5's 100K tier to the whole request, 1h writes included", () => {
    const calculate = createCostCalculator(PRICING_SNAPSHOT);
    // Under the threshold: base rates.
    expect(calculate("claude-haiku-5-5", 50_000, 10_000, 0, 40_000)).toBeCloseTo(
      (50_000 * 0.1 + 10_000 * 0.5 + 40_000 * 0.01) / MTOK,
    );
    // 60K fresh + 20K written (all 1h) + 40K read = 120K > 100K: long rates.
    expect(calculate("claude-haiku-5-5", 60_000, 10_000, 20_000, 40_000, 0, 20_000)).toBeCloseTo(
      (60_000 * 0.5 + 10_000 * 2.5 + 20_000 * 1 + 40_000 * 0.05) / MTOK,
    );
  });
});

describe("pricingFingerprint", () => {
  const table = (gpt5Input: number, other: number): PricingTable => ({
    version: `v4-${gpt5Input}-${other}`,
    updatedAt: "2026-07-13T00:00:00.000Z",
    source: "test",
    models: {
      "gpt-5": { input: gpt5Input, output: 10, cacheCreation: 0, cacheRead: 0.1 },
      "some-model-nobody-here-uses": { input: other, output: 1, cacheCreation: 0, cacheRead: 0 },
    },
  });

  it("ignores price changes on models the user never called", () => {
    expect(pricingFingerprint(table(1.25, 1), ["gpt-5"])).toBe(pricingFingerprint(table(1.25, 99), ["gpt-5"]));
  });

  it("changes when a model the user called is repriced", () => {
    expect(pricingFingerprint(table(1.25, 1), ["gpt-5"])).not.toBe(pricingFingerprint(table(2.5, 1), ["gpt-5"]));
  });

  it("follows the resolved price, so a variant picks up its base model's change", () => {
    expect(pricingFingerprint(table(1.25, 1), ["gpt-5-2099-01-01"]))
      .not.toBe(pricingFingerprint(table(2.5, 1), ["gpt-5-2099-01-01"]));
  });

  it("does not depend on the order or repetition of the model list", () => {
    expect(pricingFingerprint(table(1.25, 1), ["gpt-5", "x", "gpt-5"]))
      .toBe(pricingFingerprint(table(1.25, 1), ["x", "gpt-5"]));
  });
});

describe("projectLegacyPricingTable", () => {
  it("is accepted by a schema-3 client and rejected as current by this build", () => {
    const legacy = projectLegacyPricingTable(PRICING_SNAPSHOT);
    expect(legacy.version).toMatch(/^v3-\d+-[0-9a-f]{8}$/);
    expect(isCurrentPricingTable(legacy)).toBe(false);
    expect(parsePricingTable(legacy)).not.toBeNull();
    expect(Object.keys(legacy.models)).toEqual(Object.keys(PRICING_SNAPSHOT.models).sort());
  });

  it("spells 'no fast rate' the way a schema-3 client reads it", () => {
    const legacy = projectLegacyPricingTable({
      version: "v4-test",
      updatedAt: "2026-07-13T00:00:00.000Z",
      source: "test",
      models: {
        plain: { input: 1, output: 2, cacheCreation: 1, cacheRead: 0.1 },
        fast: { input: 1, output: 2, cacheCreation: 1, cacheRead: 0.1, fastMultiplier: 2, flexMultiplier: 0.5 },
      },
    });
    // A v3 client turns a missing or exactly-1 multiplier into 2x.
    expect(legacy.models.plain.fastMultiplier).toBe(LEGACY_NEUTRAL_FAST_MULTIPLIER);
    expect(legacy.models.fast.fastMultiplier).toBe(2);
    expect(legacy.models.fast).not.toHaveProperty("flexMultiplier");
  });

  it("gives the same version for the same prices", () => {
    expect(projectLegacyPricingTable(PRICING_SNAPSHOT).version)
      .toBe(projectLegacyPricingTable({ ...PRICING_SNAPSHOT, updatedAt: "2099-01-01T00:00:00.000Z" }).version);
  });
});

describe("parsePricingTable", () => {
  const validTable = {
    version: "1-abc",
    updatedAt: "2026-01-01T00:00:00.000Z",
    source: "litellm",
    models: { "gpt-5": { input: 1.25, output: 10, cacheCreation: 0, cacheRead: 0.125 } },
  };

  it("accepts a valid table and lowercases model keys", () => {
    const parsed = parsePricingTable({
      ...validTable,
      models: { "GPT-5": validTable.models["gpt-5"] },
    });
    expect(parsed?.models["gpt-5"]).toEqual(validTable.models["gpt-5"]);
  });

  it("preserves an optional 1h cache-write price, including zero", () => {
    const parsed = parsePricingTable({
      ...validTable,
      models: {
        free: { input: 1, output: 2, cacheCreation: 1.25, cacheCreation1h: 0, cacheRead: 0.1 },
      },
    });
    expect(parsed?.models.free.cacheCreation1h).toBe(0);
  });

  it("preserves validated long-context and fast pricing metadata", () => {
    const parsed = parsePricingTable({
      ...validTable,
      models: {
        long: {
          input: 5,
          output: 30,
          cacheCreation: 6.25,
          cacheRead: 0.5,
          longContextThreshold: 272_000,
          inputLongContext: 10,
          outputLongContext: 45,
          cacheCreationLongContext: 12.5,
          cacheReadLongContext: 1,
          fastMultiplier: 2.5,
        },
      },
    });
    expect(parsed?.models.long).toMatchObject({
      longContextThreshold: 272_000,
      inputLongContext: 10,
      outputLongContext: 45,
      cacheCreationLongContext: 12.5,
      cacheReadLongContext: 1,
      fastMultiplier: 2.5,
    });
  });

  it("rejects malformed envelopes", () => {
    expect(parsePricingTable(null)).toBeNull();
    expect(parsePricingTable("{}")).toBeNull();
    expect(parsePricingTable({ ...validTable, version: "" })).toBeNull();
    expect(parsePricingTable({ ...validTable, models: [] })).toBeNull();
  });

  it("drops entries with absurd or invalid prices and rejects empty results", () => {
    const parsed = parsePricingTable({
      ...validTable,
      models: {
        ok: { input: 1, output: 2, cacheCreation: 0, cacheRead: 0 },
        corrupt: { input: 1_000_000, output: 2, cacheCreation: 0, cacheRead: 0 },
        negative: { input: -1, output: 2, cacheCreation: 0, cacheRead: 0 },
        partial: { input: 1, output: 2 },
      },
    });
    expect(Object.keys(parsed?.models ?? {})).toEqual(["ok"]);

    expect(
      parsePricingTable({
        ...validTable,
        models: { corrupt: { input: Number.NaN, output: 2, cacheCreation: 0, cacheRead: 0 } },
      }),
    ).toBeNull();
  });
});
