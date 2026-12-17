import { PRICING_SNAPSHOT } from "./pricing-snapshot.js";

/** Price of one model in USD per million tokens. */
export interface ModelPricing {
  input: number;
  output: number;
  /**
   * Cache-write price (Anthropic 5-minute ephemeral rate). Providers without a
   * separate cache-write price use 0.
   */
  cacheCreation: number;
  cacheRead: number;
  /**
   * 1-hour ephemeral cache-write price. Anthropic charges 2× input for this
   * tier versus 1.25× for 5m writes. Absent means the standard rate applies.
   */
  cacheCreation1h?: number;
  /** Whole-request rates when the request's total input exceeds this model's threshold. */
  longContextThreshold?: number;
  inputLongContext?: number;
  outputLongContext?: number;
  cacheCreationLongContext?: number;
  cacheReadLongContext?: number;
  /** 1-hour cache-write price above the long-context threshold. */
  cacheCreation1hLongContext?: number;
  /**
   * Whole-request multipliers for a provider's service tiers: priority / fast
   * (Codex `service_tier = "priority"`, Claude fast mode), flex, and ultrafast.
   * Absent means the provider publishes no rate for that tier on this model,
   * and the request is priced at the standard rate.
   */
  fastMultiplier?: number;
  flexMultiplier?: number;
  ultrafastMultiplier?: number;
}

/** A provider service tier a request was served on. */
export type PricingTier = "standard" | "fast" | "flex" | "ultrafast";

/**
 * Whether a usage record is one model request or a total over several. The
 * long-context rate is chosen per request, from that request's own context
 * size — a sum over a turn's requests says nothing about any one of them.
 */
export type UsageGranularity = "request" | "aggregate";

/** Bump when the compact table gains pricing fields older clients did not emit. */
export const PRICING_TABLE_SCHEMA_VERSION = 4;

/**
 * The schema pinned background syncs of older CLIs still ask for. They reject
 * any table whose version does not start with this prefix, so the Worker keeps
 * publishing a projection of the current table under it (see
 * {@link projectLegacyPricingTable}) — otherwise every machine that has not
 * re-pinned would fall back to its bundled snapshot and stop learning new
 * models.
 */
export const LEGACY_PRICING_TABLE_SCHEMA_VERSION = 3;

/**
 * A versioned set of model prices. The same shape is used for the bundled
 * snapshot, the Worker's KV copy, the /api/pricing response, and the CLI's
 * local cache, so every layer can validate and swap tables freely.
 */
export interface PricingTable {
  /** Content hash of `models`; doubles as the HTTP ETag and change detector. */
  version: string;
  /** When the table content last changed (ISO 8601). */
  updatedAt: string;
  /** Provenance: "litellm" for live tables, "snapshot" for the bundled copy. */
  source: string;
  /** Normalized model ID (lowercase, no provider prefix) → price per MTok. */
  models: Record<string, ModelPricing>;
}

/**
 * How a model ID found its price. "variant" is an exact price for the model
 * the ID is a dated / effort / tier variant of ("gpt-6.3-astra-2026-12-01",
 * "gemini-4-neon-xhigh"); "family" is an estimate from a representative of the
 * model's family; "unpriced" means nothing matched and the usage costs $0.
 */
export type PricingMatchKind = "exact" | "variant" | "family" | "unpriced";

export interface ResolvedPricing {
  pricing: ModelPricing;
  match: PricingMatchKind;
}

export type CostCalculator = (
  model: string,
  inputTokens: number,
  outputTokens: number,
  cacheCreationTokens: number,
  cacheReadTokens: number,
  reasoningTokens?: number,
  /** Subset of cacheCreationTokens written with a 1-hour TTL. */
  cacheCreation1hTokens?: number,
  pricingTier?: PricingTier,
  granularity?: UsageGranularity,
) => number;

const ZERO_PRICING: ModelPricing = { input: 0, output: 0, cacheCreation: 0, cacheRead: 0 };

/**
 * Family estimate for a model ID that is neither priced nor a variant of a
 * priced model — in practice a model newer than the table. Each pattern maps
 * to the current representative of that line, looked up in the active table
 * first and the bundled snapshot second. Dated and effort-suffixed IDs never
 * get this far: they resolve exactly, as variants of their base model.
 */
const FAMILY_REPRESENTATIVES: Record<string, string> = {
  fable: "claude-fable-5-2",
  mythos: "claude-fable-5-2",
  opus: "claude-opus-5-5",
  sonnet: "claude-sonnet-5-5",
  haiku: "claude-haiku-5-5",
  // OpenAI's tier names carry the price class across generations. Spelled
  // with the separator so "-sol" cannot claim a "solar-…" from someone else.
  "-astra": "gpt-6.3-astra",
  "-sol": "gpt-6.2-sol",
  "-terra": "gpt-6.1-terra",
  "-luna": "gpt-6-luna",
  "gpt-5.5": "gpt-5.5",
  "gpt-5.4-mini": "gpt-5.4-mini",
  "gpt-5.4-nano": "gpt-5.4-nano",
  "gpt-5.4": "gpt-5.4",
  "gpt-5.3-codex": "gpt-5.3-codex",
  "gpt-5.2-codex": "gpt-5.2-codex",
  "gpt-5.1-codex-mini": "gpt-5.1-codex-mini",
  "gpt-5.1-codex-max": "gpt-5.1-codex-max",
  "gpt-5.1-codex": "gpt-5.1-codex",
  "gpt-5-codex": "gpt-5-codex",
  "codex-mini": "gpt-5.1-codex-mini",
  "gpt-5-mini": "gpt-5-mini",
  "gpt-5-nano": "gpt-5-nano",
  "gpt-5": "gpt-5",
  gpt: "gpt-5",
  o3: "gpt-5",
  o4: "gpt-5",
  // Longest gemini stems first so flash / flash-lite variants do not fall
  // through to a pro price.
  "gemini-4": "gemini-4-neon",
  "gemini-3.8-flash": "gemini-3.8-flash",
  "gemini-3.5-flash-lite": "gemini-3.5-flash-lite",
  "gemini-3.5-flash": "gemini-3.5-flash",
  "gemini-3.1-pro": "gemini-3.1-pro-preview",
  "gemini-3.1-flash-lite": "gemini-3.1-flash-lite",
  "gemini-3-pro": "gemini-3-pro",
  "gemini-3-flash": "gemini-3-flash-preview",
  "gemini-2.5-flash-lite": "gemini-2.5-flash-lite",
  "gemini-2.5-flash": "gemini-2.5-flash",
  "gemini-2.5-pro": "gemini-2.5-pro",
  gemini: "gemini-2.5-pro",
  deepseek: "deepseek-chat",
  // Longest grok stems first so grok-4.6 / grok-4-1-fast do not fall through
  // to grok-4 ($3/$15) and overcount by an order of magnitude.
  "grok-3-mini-fast": "grok-3-mini-fast",
  "grok-4-1-fast": "grok-4-1-fast-reasoning",
  "grok-4.1-fast": "grok-4.1-fast-reasoning",
  "grok-code-fast-1": "grok-code-fast-1",
  "grok-3-mini": "grok-3-mini",
  "grok-code-fast": "grok-code-fast",
  "grok-4-fast": "grok-4-fast-reasoning",
  "grok-4.20": "grok-4.20-reasoning",
  "grok-4.6": "grok-4.6",
  "grok-4.5": "grok-4.5",
  "grok-4.3": "grok-4.3",
  "grok-3-fast": "grok-3-fast",
  "grok-4": "grok-4",
  "grok-3": "grok-3",
  glm: "glm-5.3",
  kimi: "kimi-k3",
  "qwen3-coder": "qwen3-coder",
  minimax: "minimax-m3",
};

/**
 * Family patterns ordered longest-first so the most specific stem always wins
 * ("gpt-5.1-codex-mini" before "gpt-5.1-codex" before "gpt-5"), regardless of
 * declaration order above.
 */
export const FAMILY_RULES: ReadonlyArray<{ pattern: string; modelId: string }> =
  Object.entries(FAMILY_REPRESENTATIVES)
    .map(([pattern, modelId]) => ({ pattern, modelId }))
    .sort((a, b) => b.pattern.length - a.pattern.length || a.pattern.localeCompare(b.pattern));

/**
 * Canonical lookup key for a model ID as reported by agent logs: lowercase,
 * without the Pi "[pi] " marker or provider prefixes such as
 * "openai/gpt-5" (OpenCode) or "openrouter/anthropic/claude-…".
 */
export function normalizeModelId(model: string): string {
  let id = model.trim().toLowerCase();
  if (id.startsWith("[pi] ")) id = id.slice("[pi] ".length);
  const lastSlash = id.lastIndexOf("/");
  if (lastSlash !== -1) id = id.slice(lastSlash + 1);
  return id;
}

// Cloud marketplaces wrap the vendor's model ID: Bedrock as
// "us.anthropic.claude-sonnet-4-5-20250929-v1:0", Vertex as
// "claude-opus-4-7@default". The price is the vendor model's.
const VENDOR_STEM = /(?:^|\.)((?:claude|gpt|gemini|grok|deepseek|glm|kimi|qwen|minimax)-.*)$/;

/**
 * Progressively shorter spellings of one model ID, most specific first. Agents
 * decorate the model they call — a release date, a reasoning effort
 * ("gemini-4-neon-xhigh"), a serving tier ("gemini-4-hydrogen-tiered-high"), a
 * context marker ("claude-opus-4-7[1m]") — and the provider bills every one of
 * those at the base model's rate. Dropping trailing "-" segments until a
 * priced ID appears finds that base model without a rule per decoration.
 */
function modelIdVariants(id: string): string[] {
  const variants: string[] = [];
  let current = id.replace(/\[[^\]]*\]$/, "").replace(/[@:][^@:]*$/, "");
  const stem = VENDOR_STEM.exec(current);
  if (stem != null) current = stem[1];
  if (current !== id) variants.push(current);
  for (;;) {
    const cut = current.lastIndexOf("-");
    // Stop before the family word itself ("gpt", "claude"): that is a family
    // match, an estimate, and it is handled by the rules below.
    if (cut <= 0 || !current.slice(0, cut).includes("-")) break;
    current = current.slice(0, cut);
    variants.push(current);
  }
  return variants;
}

function representativePricing(modelId: string, table: PricingTable): ModelPricing {
  // FAMILY_RULES reference snapshot models by construction (enforced by tests),
  // so ZERO_PRICING is unreachable in practice.
  return table.models[modelId] ?? PRICING_SNAPSHOT.models[modelId] ?? ZERO_PRICING;
}

/**
 * Resolution order: exact table match → the base model the ID is a variant
 * of → family estimate → unpriced.
 *
 * A model nothing recognizes is priced at $0, not at some middle-of-the-road
 * guess. It used to be billed as Sonnet, which put a made-up cost on every
 * free and local model ("big-pickle", an Ollama tag) and on any provider the
 * table does not carry; ccusage reports those as unpriced too, and a
 * leaderboard is better off missing a cost than inventing one.
 */
export function resolveModelPricing(model: string, table: PricingTable): ResolvedPricing {
  const id = normalizeModelId(model);

  const exact = table.models[id];
  if (exact != null) return { pricing: exact, match: "exact" };

  for (const variant of modelIdVariants(id)) {
    const base = table.models[variant];
    if (base != null) return { pricing: base, match: "variant" };
  }

  for (const { pattern, modelId } of FAMILY_RULES) {
    // A tier word only means something on an OpenAI model.
    if (pattern.startsWith("-") && !id.startsWith("gpt-")) continue;
    if (id.includes(pattern)) {
      return { pricing: representativePricing(modelId, table), match: "family" };
    }
  }

  return { pricing: ZERO_PRICING, match: "unpriced" };
}

/**
 * Build a cost function bound to one pricing table. Resolution is memoized per
 * model string because log files repeat a handful of models millions of times.
 */
export function createCostCalculator(table: PricingTable): CostCalculator {
  const resolved = new Map<string, ModelPricing>();
  return (
    model,
    inputTokens,
    outputTokens,
    cacheCreationTokens,
    cacheReadTokens,
    reasoningTokens = 0,
    cacheCreation1hTokens = 0,
    pricingTier = "standard",
    granularity = "request",
  ) => {
    let pricing = resolved.get(model);
    if (pricing == null) {
      pricing = resolveModelPricing(model, table).pricing;
      resolved.set(model, pricing);
    }
    // cacheCreationTokens is the total write count. Price all writes at the
    // standard (5m) rate, then apply only the 1h premium to its 1h subset.
    // Clamping makes a malformed local log unable to bill more 1h tokens than
    // it reported as total cache writes.
    const oneHourTokens = Math.min(
      Math.max(cacheCreation1hTokens, 0),
      Math.max(cacheCreationTokens, 0),
    );
    // Long-context pricing is a whole-request tier, not a marginal band: once
    // one request's prompt (fresh input + cache writes + cache reads) passes
    // the model's threshold, every token of that request moves to the higher
    // rates. OpenAI draws the line at 272K, Gemini and older Claude models at
    // 200K, Claude Haiku 5.5 at 100K, xAI at 128K or 200K. A record that sums
    // several requests (a Grok turn) carries no per-request context size, so
    // it is priced at the base rates — the long tier only ever costs more,
    // which makes that the honest lower bound.
    const totalInputTokens = inputTokens + cacheCreationTokens + cacheReadTokens;
    const useLongContext = granularity === "request" &&
      pricing.longContextThreshold != null &&
      totalInputTokens > pricing.longContextThreshold;
    const inputPrice = useLongContext ? pricing.inputLongContext ?? pricing.input : pricing.input;
    const outputPrice = useLongContext ? pricing.outputLongContext ?? pricing.output : pricing.output;
    const cacheCreationPrice = useLongContext
      ? pricing.cacheCreationLongContext ?? pricing.cacheCreation
      : pricing.cacheCreation;
    const cacheReadPrice = useLongContext
      ? pricing.cacheReadLongContext ?? pricing.cacheRead
      : pricing.cacheRead;
    const oneHourPrice = useLongContext
      ? pricing.cacheCreation1hLongContext ?? (pricing.inputLongContext ?? pricing.input) * 2
      : pricing.cacheCreation1h ?? cacheCreationPrice;
    // A tier with no published rate for this model is billed as standard —
    // ccusage's rule. Guessing 2× for every unlisted model doubled the cost
    // of exactly the newest models, whose rates the feed had not caught up on.
    const tierMultiplier = pricingTier === "fast"
      ? pricing.fastMultiplier ?? 1
      : pricingTier === "flex"
        ? pricing.flexMultiplier ?? 1
        : pricingTier === "ultrafast"
          ? pricing.ultrafastMultiplier ?? 1
          : 1;

    return (
      (inputTokens * inputPrice +
        (outputTokens + reasoningTokens) * outputPrice +
        cacheCreationTokens * cacheCreationPrice +
        oneHourTokens * (oneHourPrice - cacheCreationPrice) +
        cacheReadTokens * cacheReadPrice) /
      1_000_000
    ) * tierMultiplier;
  };
}

/** The pricing fields in the fixed order every content hash is taken over. */
function pricingFingerprintRow(model: string, pricing: ModelPricing): unknown[] {
  return [
    model,
    pricing.input,
    pricing.output,
    pricing.cacheCreation,
    pricing.cacheCreation1h ?? null,
    pricing.cacheRead,
    pricing.longContextThreshold ?? null,
    pricing.inputLongContext ?? null,
    pricing.outputLongContext ?? null,
    pricing.cacheCreationLongContext ?? null,
    pricing.cacheReadLongContext ?? null,
    pricing.cacheCreation1hLongContext ?? null,
    pricing.fastMultiplier ?? null,
    pricing.flexMultiplier ?? null,
    pricing.ultrafastMultiplier ?? null,
  ];
}

/** FNV-1a; stable across runtimes, and plenty for change detection. */
function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/** Content hash of a whole table's models, independent of key order. */
export function hashPricingModels(models: Record<string, ModelPricing>): string {
  return fnv1a(JSON.stringify(Object.keys(models).sort().map((key) => pricingFingerprintRow(key, models[key]))));
}

/**
 * A fingerprint of the prices that apply to `models` under `table` — the
 * RESOLVED price of each one, so a model that moves from a family estimate to
 * an exact row changes it, and nothing else in the table does.
 *
 * Sync used to compare whole-table versions, and the feed changes most days:
 * some provider somewhere adjusts a model nobody here has ever called, the
 * version moves, and every machine re-uploads its entire history to say the
 * same thing it said yesterday. Keying on the models actually present in the
 * user's own usage turns that into a re-upload only when a price that affects
 * them really changed.
 */
export function pricingFingerprint(table: PricingTable, models: Iterable<string>): string {
  const rows = Array.from(new Set(models))
    .sort()
    .map((model) => pricingFingerprintRow(model, resolveModelPricing(model, table).pricing));
  return `p${PRICING_TABLE_SCHEMA_VERSION}-${rows.length}-${fnv1a(JSON.stringify(rows))}`;
}

/** Whether a table contains every field understood by this build. */
export function isCurrentPricingTable(table: PricingTable): boolean {
  return table.version.startsWith(`v${PRICING_TABLE_SCHEMA_VERSION}-`);
}

/** The version string for a table of `models` at the current schema. */
export function pricingTableVersion(models: Record<string, ModelPricing>): string {
  return `v${PRICING_TABLE_SCHEMA_VERSION}-${Object.keys(models).length}-${hashPricingModels(models)}`;
}

/**
 * The current table as a schema-3 client understands it. Those clients drop
 * fields they do not know and apply the ones they do, so the projection keeps
 * the v3 field set and restores the one v3 convention that changed meaning:
 * a v3 client treats a MISSING fast multiplier as 2×, where a current client
 * treats it as "no fast rate published". Writing an explicit 1 would be read
 * as missing too, so models without a published rate carry the smallest value
 * above 1 the old parser accepts — a fast-mode request on them is then billed
 * at the standard rate there as well, instead of doubled.
 */
export function projectLegacyPricingTable(table: PricingTable): PricingTable {
  const models: Record<string, ModelPricing> = {};
  const rows: unknown[] = [];
  for (const key of Object.keys(table.models).sort()) {
    const current = table.models[key];
    const legacy: ModelPricing = {
      input: current.input,
      output: current.output,
      cacheCreation: current.cacheCreation,
      cacheRead: current.cacheRead,
    };
    if (current.cacheCreation1h != null) legacy.cacheCreation1h = current.cacheCreation1h;
    if (current.longContextThreshold != null) {
      legacy.longContextThreshold = current.longContextThreshold;
      if (current.inputLongContext != null) legacy.inputLongContext = current.inputLongContext;
      if (current.outputLongContext != null) legacy.outputLongContext = current.outputLongContext;
      if (current.cacheCreationLongContext != null) legacy.cacheCreationLongContext = current.cacheCreationLongContext;
      if (current.cacheReadLongContext != null) legacy.cacheReadLongContext = current.cacheReadLongContext;
    }
    legacy.fastMultiplier = current.fastMultiplier ?? LEGACY_NEUTRAL_FAST_MULTIPLIER;
    models[key] = legacy;
    // The exact row a schema-3 build hashed, so the version reads as native.
    rows.push([
      key,
      legacy.input,
      legacy.output,
      legacy.cacheCreation,
      legacy.cacheCreation1h ?? null,
      legacy.cacheRead,
      legacy.longContextThreshold ?? null,
      legacy.inputLongContext ?? null,
      legacy.outputLongContext ?? null,
      legacy.cacheCreationLongContext ?? null,
      legacy.cacheReadLongContext ?? null,
      legacy.fastMultiplier ?? null,
    ]);
  }
  return {
    version: `v${LEGACY_PRICING_TABLE_SCHEMA_VERSION}-${rows.length}-${fnv1a(JSON.stringify(rows))}`,
    updatedAt: table.updatedAt,
    source: table.source,
    models,
  };
}

/** See {@link projectLegacyPricingTable}: "standard rate" in a dialect where 1 means "unset". */
export const LEGACY_NEUTRAL_FAST_MULTIPLIER = 1.000001;

/** Overlay a fetched table on top of a base so base-only models survive. */
export function mergePricingTables(base: PricingTable, overlay: PricingTable): PricingTable {
  return { ...overlay, models: { ...base.models, ...overlay.models } };
}

// Upper bound in USD per MTok. Nothing legitimate comes close; anything above
// is a corrupt or malicious table entry.
const MAX_PRICE_PER_MTOK = 10_000;

function asValidPrice(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_PRICE_PER_MTOK
    ? value
    : null;
}

function asValidPositive(value: unknown, max: number): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= max
    ? value
    : null;
}

/**
 * Validate an untrusted value (HTTP response, KV content, cache file) as a
 * PricingTable. Entries with invalid prices are dropped; returns null when the
 * envelope is malformed or no valid model remains.
 */
export function parsePricingTable(value: unknown): PricingTable | null {
  if (value == null || typeof value !== "object") return null;
  const { version, updatedAt, source, models } = value as Record<string, unknown>;
  if (typeof version !== "string" || version === "") return null;
  if (typeof updatedAt !== "string" || updatedAt === "") return null;
  if (models == null || typeof models !== "object" || Array.isArray(models)) return null;

  const validModels: Record<string, ModelPricing> = {};
  for (const [model, raw] of Object.entries(models as Record<string, unknown>)) {
    if (raw == null || typeof raw !== "object") continue;
    const entry = raw as Record<string, unknown>;
    const input = asValidPrice(entry.input);
    const output = asValidPrice(entry.output);
    const cacheCreation = asValidPrice(entry.cacheCreation);
    const cacheRead = asValidPrice(entry.cacheRead);
    if (input == null || output == null || cacheCreation == null || cacheRead == null) continue;
    const pricing: ModelPricing = { input, output, cacheCreation, cacheRead };
    const cacheCreation1h = asValidPrice(entry.cacheCreation1h);
    if (cacheCreation1h != null) pricing.cacheCreation1h = cacheCreation1h;
    const longContextThreshold = asValidPositive(entry.longContextThreshold, 10_000_000);
    const longContextFields: Array<[keyof ModelPricing, unknown]> = [
      ["inputLongContext", entry.inputLongContext],
      ["outputLongContext", entry.outputLongContext],
      ["cacheCreationLongContext", entry.cacheCreationLongContext],
      ["cacheReadLongContext", entry.cacheReadLongContext],
      ["cacheCreation1hLongContext", entry.cacheCreation1hLongContext],
    ];
    if (longContextThreshold != null) {
      pricing.longContextThreshold = longContextThreshold;
      for (const [field, rawPrice] of longContextFields) {
        const price = asValidPrice(rawPrice);
        if (price != null) Object.assign(pricing, { [field]: price });
      }
    }
    for (const field of ["fastMultiplier", "flexMultiplier", "ultrafastMultiplier"] as const) {
      const multiplier = asValidPositive(entry[field], 100);
      if (multiplier != null) pricing[field] = multiplier;
    }
    validModels[model.toLowerCase()] = pricing;
  }
  if (Object.keys(validModels).length === 0) return null;

  return {
    version,
    updatedAt,
    source: typeof source === "string" ? source : "unknown",
    models: validModels,
  };
}
