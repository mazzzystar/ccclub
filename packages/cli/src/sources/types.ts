import { getAdditionalReasoningTokens } from "@ccclub/shared";
import type { AgentSource, CostCalculator, PricingTier, UsageEntry, UsageGranularity } from "@ccclub/shared";
import type { InputLister } from "../idle.js";
import type { ScanCacheFactory } from "../scan-cache.js";
import type { LogWindow } from "./shared.js";

/**
 * Dependencies handed to every collector. The cost calculator is injected so
 * cost logic lives in exactly one pricing table per run (local cache or
 * bundled snapshot), chosen by the command that starts collection.
 */
export interface CollectorContext {
  calculateCost: CostCalculator;
  /** When absent (tests, library use), collectors parse everything cold. */
  openScanCache?: ScanCacheFactory;
  /**
   * Last block start successfully synced per source, as an ISO timestamp.
   * Only sources that fetch from a remote API need it — a log scanner reads
   * the whole file anyway, and the scan cache already makes that cheap.
   * Deliberately absent on a full/forced sync so those sources refetch their
   * entire window; a source with no entry here has never synced.
   */
  lastSyncBySource?: Partial<Record<AgentSource, string>>;
  /** Read only the logs written to recently (see LogWindow). Absent: all of them. */
  window?: LogWindow;
}

/**
 * Pricing-independent usage parsed from one agent log record. Persisting facts
 * instead of calculated cost lets a new pricing table reprice history without
 * re-reading the original (potentially multi-GB) logs.
 */
export type UsageFact = Omit<UsageEntry, "costUSD"> & {
  /**
   * Provider-reported cost, when that source has historically treated it as
   * authoritative. Set it only when the number is meant to win: an explicit 0
   * is a real answer ("this request cost nothing"), not a missing value, so
   * collectors that cannot distinguish the two must leave this undefined.
   */
  reportedCostUSD?: number;
  /**
   * The provider service tier the request ran on, when the log records one
   * (Claude Code's `usage.speed`, Codex's `thread_settings_applied`). Absent
   * means the log does not say; the collector may then fall back to config.
   */
  pricingTier?: PricingTier;
  /**
   * "aggregate" when the record sums several model requests (a Grok turn).
   * Such a record is never moved to the long-context rate on its total.
   */
  granularity?: UsageGranularity;
};

export function priceUsageFact(
  fact: UsageFact,
  context: CollectorContext,
  /** Tier for a fact whose log recorded none (e.g. Codex's config.toml tier). */
  fallbackTier: PricingTier = "standard",
): UsageEntry {
  const calculated = context.calculateCost(
    fact.model,
    fact.inputTokens,
    fact.outputTokens,
    fact.cacheCreationTokens,
    fact.cacheReadTokens,
    getAdditionalReasoningTokens(fact.source, fact.reasoningTokens),
    fact.cacheCreation1hTokens || 0,
    fact.pricingTier ?? fallbackTier,
    fact.granularity ?? "request",
  );
  const reported = fact.reportedCostUSD;
  // Written out field by field rather than spread: this runs once per usage
  // record on every sync, and two object spreads per record were a visible
  // share of a warm run. Optional fields are only set when the fact has them,
  // so the entry has exactly the keys the spread used to produce.
  const entry: UsageEntry = {
    source: fact.source,
    timestamp: fact.timestamp,
    sessionId: fact.sessionId,
    requestId: fact.requestId,
    model: fact.model,
    inputTokens: fact.inputTokens,
    outputTokens: fact.outputTokens,
    cacheCreationTokens: fact.cacheCreationTokens,
    cacheReadTokens: fact.cacheReadTokens,
    totalTokens: fact.totalTokens,
    // Presence, not truthiness: a source that reports $0 (Cursor's included
    // requests) means it, and the pricing table would invent a cost instead.
    // A NEGATIVE report is not a price at all (a refund line, or a parser
    // reading the wrong field), so it counts as absent and the calculated
    // cost wins.
    costUSD: reported !== undefined && reported >= 0 ? reported : calculated,
  };
  if ("cacheCreation1hTokens" in fact) entry.cacheCreation1hTokens = fact.cacheCreation1hTokens;
  if ("reasoningTokens" in fact) entry.reasoningTokens = fact.reasoningTokens;
  return entry;
}

export interface UsageTurn {
  source: AgentSource;
  timestamp: string;
  key: string;
}

export interface SourceCollection {
  source: AgentSource;
  entries: UsageEntry[];
  turns: UsageTurn[];
  files: number;
  warnings: string[];
  /**
   * This run covered only part of the source's window — an API collector that
   * ran out of pages. Sync must not advance the source's watermark past a
   * partial read, or the blocks it never reached fall below the watermark and
   * are never asked for again.
   */
  truncated?: boolean;
  /**
   * This run only asked for what is newer than the source's watermark (an API
   * collector on an ordinary sync). The entries are then a recent window, not
   * the source's history, so sync must never treat them as a full replacement
   * for what the server already holds.
   */
  incremental?: boolean;
}

export interface AgentSourceCollector {
  source: AgentSource;
  label: string;
  collect(context: CollectorContext): Promise<SourceCollection>;
  /**
   * List everything collect() would read, so that a sync can tell that none of
   * it changed. Listing too much only costs a scan; a file that collect()
   * reads and this leaves out is a change nobody notices. Absent for a source
   * that is not read from local files, which then can never be skipped.
   */
  inputs?: InputLister;
}
