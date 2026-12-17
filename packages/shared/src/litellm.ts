import { pricingTableVersion } from "./pricing.js";
import type { ModelPricing, PricingTable } from "./pricing.js";

/**
 * LiteLLM's community-maintained price feed — the same upstream ccusage uses,
 * so ccclub costs stay aligned with ccusage by construction.
 */
export const LITELLM_PRICING_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";

// The full feed lists ~7500 models (several MB). Coding agents only ever
// report these families; filtering keeps the distributed table small. The
// second group is what people actually point Claude Code, OpenCode and the
// rest at when they are not using the vendor's own model — leaving those out
// meant pricing every GLM / Kimi / Qwen / MiniMax token at a made-up rate.
const INCLUDED_MODEL_ID =
  /^(claude-|gpt-|o[0-9]|codex-|gemini-[0-9]|deepseek|grok-|glm-|kimi-|moonshot-|qwen|minimax-|devstral|codestral|mistral-|doubao-)/;

/**
 * The provider whose own list price a model family should carry. The feed
 * lists most models many times — once per cloud and reseller, each at that
 * host's price — and agent logs name the model, not the host. The vendor's
 * direct price is the reference everyone compares against (and what ccusage
 * uses), so it wins over whichever reseller happens to come first in the file.
 */
const DIRECT_PROVIDERS: ReadonlyArray<[RegExp, ReadonlySet<string>]> = [
  [/^claude-/, new Set(["anthropic"])],
  [/^(gpt-|o[0-9]|codex-)/, new Set(["openai", "text-completion-openai"])],
  [/^gemini-/, new Set(["gemini"])],
  [/^deepseek/, new Set(["deepseek"])],
  [/^grok-/, new Set(["xai"])],
  [/^glm-/, new Set(["zai"])],
  [/^(kimi-|moonshot-)/, new Set(["moonshot"])],
  [/^qwen/, new Set(["dashscope"])],
  [/^minimax-/, new Set(["minimax"])],
  [/^(devstral|codestral|mistral-)/, new Set(["mistral"])],
  [/^doubao-/, new Set(["volcengine"])],
];

/** 0 = the vendor's own listing, 1 = an unprefixed key, 2 = any other host. */
function sourceRank(id: string, key: string, provider: unknown): number {
  if (typeof provider === "string") {
    for (const [family, providers] of DIRECT_PROVIDERS) {
      if (family.test(id)) {
        if (providers.has(provider)) return 0;
        break;
      }
    }
  }
  return key.includes("/") ? 2 : 1;
}

// "chat" plus OpenAI's Responses API (Codex models). Excludes embeddings,
// audio, image, and rerank entries that happen to share a name prefix.
const INCLUDED_MODES = new Set(["chat", "responses"]);

// Feed prices are USD per token; reject anything above $0.01/token
// ($10k per MTok) as corrupt.
const MAX_PRICE_PER_TOKEN = 0.01;

interface RawLiteLLMEntry {
  mode?: unknown;
  litellm_provider?: unknown;
  input_cost_per_token?: unknown;
  output_cost_per_token?: unknown;
  cache_creation_input_token_cost?: unknown;
  cache_creation_input_token_cost_above_1hr?: unknown;
  cache_read_input_token_cost?: unknown;
  input_cost_per_token_priority?: unknown;
  input_cost_per_token_flex?: unknown;
  input_cost_per_token_ultrafast?: unknown;
  provider_specific_entry?: unknown;
}

const LONG_CONTEXT_INPUT_FIELD = /^input_cost_per_token_above_(\d+)k_tokens$/;

// Tier multipliers the feed does not publish, kept in step with ccusage's
// audited tables (fast-, flex- and ultrafast-multiplier-overrides.json). The
// feed wins when it has an answer: it carries explicit priority / flex /
// ultrafast prices for current OpenAI models, and a provider_specific_entry
// for Claude's fast mode.
const FAST_MULTIPLIER_OVERRIDES: Record<string, number> = {
  "gpt-5.6-sol": 2,
  "gpt-5.6-terra": 2,
  "gpt-5.6-luna": 2,
  "gpt-5.5": 2.5,
  "gpt-5.4": 2,
  "gpt-5.3-codex": 2,
  "gpt-6-astra": 2,
  "gpt-6-sol": 2,
  "gpt-6.1-sol": 2,
  "gpt-6.1-terra": 2,
  "gpt-6-luna": 2,
};
// Claude fast mode by model line; matched as an ID prefix so dated releases
// ("claude-opus-4-6-20260115") inherit it.
const FAST_MULTIPLIER_PREFIX_OVERRIDES: ReadonlyArray<[string, number]> = [
  ["claude-opus-4-6", 6],
  ["claude-opus-4-7", 6],
  ["claude-opus-4-8", 2],
];
const FLEX_MULTIPLIER_OVERRIDES: Record<string, number> = Object.fromEntries([
  "gpt-6-astra", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-luna", "gpt-6-sol",
  "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5", "gpt-5.5-pro",
  "gpt-5.4", "gpt-5.4-mini", "gpt-5.4-nano", "gpt-5.4-pro", "gpt-5.2", "gpt-5.1",
  "gpt-5", "gpt-5-mini", "gpt-5-nano", "o3", "o4-mini",
].map((model) => [model, 0.5]));
const ULTRAFAST_MULTIPLIER_OVERRIDES: Record<string, number> = {
  "gpt-6-astra": 6,
  "gpt-6.1-sol": 6,
};

function perMillion(costPerToken: number): number {
  // Round to 8 decimals of $/MTok to strip float noise from the ×1e6 scaling.
  return Math.round(costPerToken * 1e6 * 1e8) / 1e8;
}

function roundPrice(perMTok: number): number {
  return Math.round(perMTok * 1e8) / 1e8;
}

function requiredPrice(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_PRICE_PER_TOKEN
    ? perMillion(value)
    : null;
}

/**
 * Cache rates as multiples of the input price, for rows where the feed lists
 * no cache price at all. Treating a missing rate as $0 made every cache write
 * and read on those models free; providers bill a write at (at least) the
 * input rate and a read at a published fraction of it. The fractions mirror
 * ccusage's curated per-vendor defaults, each taken from the vendor's own
 * pricing page. First match wins, so the specific lines come first.
 */
const CACHE_RATE_DEFAULTS: ReadonlyArray<[RegExp, { write: number; read: number }]> = [
  [/^claude-/, { write: 1.25, read: 0.1 }],
  [/^gpt-(5\.[6-9]|[6-9])/, { write: 1.25, read: 0.1 }],
  [/^(gpt-|o[0-9]|codex-)/, { write: 1, read: 0.1 }],
  [/^gemini-4/, { write: 1, read: 0.05 }],
  [/^gemini-/, { write: 1, read: 0.1 }],
  [/^deepseek/, { write: 1, read: 0.02 }],
  [/^grok-4\.5/, { write: 1, read: 0.15 }],
  [/^grok-/, { write: 1, read: 0.25 }],
  [/^(glm-|qwen|minimax-)/, { write: 1, read: 0.2 }],
];
const FALLBACK_CACHE_RATES = { write: 1, read: 0.1 };

function cacheRateDefaults(modelId: string): { write: number; read: number } {
  return CACHE_RATE_DEFAULTS.find(([family]) => family.test(modelId))?.[1] ?? FALLBACK_CACHE_RATES;
}

/** The feed's price when it has one, else `fallback`; null only for a corrupt value. */
function priceOr(value: unknown, fallback: number): number | null {
  return value == null ? fallback : requiredPrice(value);
}

/**
 * The model's long-context tier, read off the feed's own field names
 * (`input_cost_per_token_above_272k_tokens`, `…_above_200k_tokens`,
 * `…_above_100k_tokens`). The threshold is whatever the provider publishes:
 * 272K for OpenAI, 200K for Gemini and the Claude models that still have a
 * tier, 100K for Claude Haiku 5.5, 128K or 200K for Grok. When a model lists
 * several bands the lowest wins — entering the higher-price tier a little
 * early is the smaller error.
 */
function detectLongContextTier(entry: Record<string, unknown>): { threshold: number; suffix: string } | null {
  let best: { threshold: number; suffix: string } | null = null;
  for (const [key, value] of Object.entries(entry)) {
    const match = LONG_CONTEXT_INPUT_FIELD.exec(key);
    if (match == null) continue;
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    const kilotokens = Number(match[1]);
    if (!Number.isInteger(kilotokens) || kilotokens <= 0) continue;
    const threshold = kilotokens * 1000;
    if (best == null || threshold < best.threshold) {
      best = { threshold, suffix: `_above_${kilotokens}k_tokens` };
    }
  }
  return best;
}

/**
 * Whether a tier multiplier may be read off the feed's own per-tier prices
 * (`input_cost_per_token_priority` and friends), not only off the curated
 * tables above.
 *
 * This is the one place ccclub knowingly prices differently from ccusage,
 * which uses curated tables alone. The feed carries the provider's published
 * priority rate for a new model the day it ships; a hand-kept table lags, and
 * until it catches up every fast-mode request on that model is billed at half
 * its published price (gpt-6.3-astra, December 2026: 2x in the feed, absent
 * from the table). Set this to false for strict parity with ccusage's table.
 */
export const FEED_TIER_PRICES = true;

/**
 * A service tier's price as a multiple of the standard price, taken from the
 * feed's explicit per-tier input rate. Every tier the feed lists scales all
 * token kinds by the same factor, so the input ratio is the multiplier.
 */
function tierRatio(tierInput: unknown, standardInput: number): number | null {
  if (!FEED_TIER_PRICES) return null;
  if (typeof tierInput !== "number" || !Number.isFinite(tierInput) || tierInput <= 0 || standardInput <= 0) {
    return null;
  }
  const ratio = Math.round((tierInput * 1e6 / standardInput) * 1e4) / 1e4;
  return ratio > 0 && ratio <= 100 ? ratio : null;
}

function toModelPricing(modelId: string, entry: Record<string, unknown>): ModelPricing | null {
  const raw = entry as RawLiteLLMEntry;
  const input = requiredPrice(raw.input_cost_per_token);
  const output = requiredPrice(raw.output_cost_per_token);
  const defaults = cacheRateDefaults(modelId);
  // Anthropic's 5-minute ephemeral cache-write rate; long-lived (1h) cache
  // writes use a separate LiteLLM field when the provider supports them.
  const cacheCreation = input == null
    ? null
    : priceOr(raw.cache_creation_input_token_cost, roundPrice(input * defaults.write));
  const feedCacheCreation1h = raw.cache_creation_input_token_cost_above_1hr == null
    ? undefined
    : requiredPrice(raw.cache_creation_input_token_cost_above_1hr);
  const cacheRead = input == null
    ? null
    : priceOr(raw.cache_read_input_token_cost, roundPrice(input * defaults.read));
  const tier = detectLongContextTier(entry);
  const longContextRaw = tier == null ? [] : [
    entry[`input_cost_per_token${tier.suffix}`],
    entry[`output_cost_per_token${tier.suffix}`],
    entry[`cache_creation_input_token_cost${tier.suffix}`],
    entry[`cache_read_input_token_cost${tier.suffix}`],
    entry[`cache_creation_input_token_cost_above_1hr${tier.suffix}`],
  ];
  const longContextPrices = longContextRaw.map((value) => value == null ? undefined : requiredPrice(value));
  const hasInvalidLongContextPrice = longContextPrices.some((value) => value === null);
  if (
    input == null ||
    output == null ||
    cacheCreation == null ||
    feedCacheCreation1h === null ||
    cacheRead == null ||
    hasInvalidLongContextPrice
  ) return null;
  // ccusage and Anthropic price 1h writes at exactly 2× base input. Prefer
  // that invariant for Anthropic because LiteLLM has a few stale legacy rows
  // whose explicit above_1hr value belongs to a different model tier.
  const cacheCreation1h = raw.litellm_provider === "anthropic" && cacheCreation > 0
    ? input * 2
    : feedCacheCreation1h;
  const pricing: ModelPricing = { input, output, cacheCreation, cacheRead };
  if (cacheCreation1h !== undefined) pricing.cacheCreation1h = cacheCreation1h;
  if (tier != null && longContextPrices.some((value) => value !== undefined)) {
    pricing.longContextThreshold = tier.threshold;
    const [longInput, longOutput, longCacheCreation, longCacheRead, longCacheCreation1h] = longContextPrices;
    if (typeof longInput === "number") pricing.inputLongContext = longInput;
    if (typeof longOutput === "number") pricing.outputLongContext = longOutput;
    if (typeof longCacheCreation === "number") pricing.cacheCreationLongContext = longCacheCreation;
    if (typeof longCacheRead === "number") pricing.cacheReadLongContext = longCacheRead;
    if (typeof longCacheCreation1h === "number") pricing.cacheCreation1hLongContext = longCacheCreation1h;
  }

  const providerSpecific = entry.provider_specific_entry != null && typeof entry.provider_specific_entry === "object"
    ? entry.provider_specific_entry as Record<string, unknown>
    : {};
  const prefixFast = FAST_MULTIPLIER_PREFIX_OVERRIDES.find(([prefix]) => modelId.startsWith(prefix))?.[1];
  const fastMultiplier = requiredMultiplier(providerSpecific.fast) ??
    tierRatio(raw.input_cost_per_token_priority, input) ??
    FAST_MULTIPLIER_OVERRIDES[modelId] ??
    prefixFast;
  const flexMultiplier = requiredMultiplier(providerSpecific.flex) ??
    tierRatio(raw.input_cost_per_token_flex, input) ??
    FLEX_MULTIPLIER_OVERRIDES[modelId];
  const ultrafastMultiplier = tierRatio(raw.input_cost_per_token_ultrafast, input) ??
    ULTRAFAST_MULTIPLIER_OVERRIDES[modelId];
  // 1× is "no different from standard", which is what absent already means.
  if (fastMultiplier != null && fastMultiplier !== 1) pricing.fastMultiplier = fastMultiplier;
  if (flexMultiplier != null && flexMultiplier !== 1) pricing.flexMultiplier = flexMultiplier;
  if (ultrafastMultiplier != null && ultrafastMultiplier !== 1) pricing.ultrafastMultiplier = ultrafastMultiplier;
  return pricing;
}

function requiredMultiplier(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 100
    ? value
    : null;
}

/**
 * Convert the raw LiteLLM feed into a compact PricingTable: relevant model
 * families only, USD per million tokens, sorted keys, content-hash version.
 * Returns null when the input is not shaped like the feed at all.
 *
 * A model listed several times resolves to the vendor's own listing first,
 * then an unprefixed key ("gpt-5" over "azure/gpt-5"), then whichever other
 * host the feed lists first — see {@link DIRECT_PROVIDERS}.
 */
export function buildPricingTableFromLiteLLM(raw: unknown, updatedAt: string): PricingTable | null {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) return null;

  const chosen = new Map<string, { pricing: ModelPricing; rank: number }>();

  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (key === "sample_spec" || value == null || typeof value !== "object") continue;
    const entry = value as RawLiteLLMEntry;
    if (typeof entry.mode !== "string" || !INCLUDED_MODES.has(entry.mode)) continue;

    const id = key.slice(key.lastIndexOf("/") + 1).toLowerCase();
    if (!INCLUDED_MODEL_ID.test(id)) continue;
    const pricing = toModelPricing(id, value as Record<string, unknown>);
    if (pricing == null) continue;
    // A free listing of a model that is not free (a trial tier, a gateway
    // that bills elsewhere) must not become the model's price.
    const free = pricing.input === 0 && pricing.output === 0;

    const rank = sourceRank(id, key, entry.litellm_provider) + (free ? 10 : 0);
    const existing = chosen.get(id);
    if (existing == null || rank < existing.rank) chosen.set(id, { pricing, rank });
  }

  if (chosen.size === 0) return null;

  const sorted: Record<string, ModelPricing> = {};
  for (const key of Array.from(chosen.keys()).sort()) sorted[key] = chosen.get(key)!.pricing;

  return { version: pricingTableVersion(sorted), updatedAt, source: "litellm", models: sorted };
}
