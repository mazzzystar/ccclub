import chalk from "chalk";
import { AGENT_LABELS, getNonCacheTokens, resolveModelPricing } from "@ccclub/shared";
import type { PricingTable } from "@ccclub/shared";
import { collectUsageEntries } from "../collector.js";
import { aggregateToBlocks } from "../aggregator.js";
import { clientHeader } from "../client-header.js";
import { loadConfig } from "../config.js";
import { loadPricing } from "../pricing.js";
import { resolveCollectSources } from "../sources/index.js";
import { createScanCacheFactory } from "../scan-cache.js";
import { acquireSyncLock } from "../sync-lock.js";

export async function showDataCommand(): Promise<void> {
  console.log(chalk.bold("\n  What ccclub uploads:\n"));
  console.log(chalk.dim("  Only aggregated 30-minute block summaries. No conversation content,"));
  console.log(chalk.dim("  no file paths, no project names, no session details.\n"));
  console.log(chalk.dim("  Every request also names this software:"));
  console.log(chalk.dim(`  ${clientHeader()["X-Ccclub-Client"]}\n`));

  const lock = await acquireSyncLock();
  if (lock == null) {
    console.log(chalk.yellow("  A sync is already scanning local data. Try again in a moment."));
    return;
  }

  let collection: Awaited<ReturnType<typeof collectUsageEntries>>;
  let pricingTable: PricingTable;
  try {
    const { calculateCost, table } = await loadPricing();
    pricingTable = table;
    // Same source list sync would use, so this preview is the real payload.
    const config = await loadConfig();
    collection = await collectUsageEntries({
      sources: resolveCollectSources(config),
      calculateCost,
      openScanCache: createScanCacheFactory(),
    });
  } finally {
    await lock.release();
  }
  const { entries, humanTurns, sources, warnings } = collection;
  const blocks = aggregateToBlocks(entries, humanTurns);

  if (blocks.length === 0) {
    console.log(chalk.yellow("  No usage data found for supported coding agents."));
    for (const warning of warnings) console.log(chalk.dim(`  ${warning}`));
    return;
  }

  console.log(chalk.dim(`  Total entries found: ${entries.length}`));
  console.log(chalk.dim(`  Aggregated into: ${blocks.length} blocks\n`));
  console.log(chalk.bold("  Sources:\n"));
  for (const source of sources.filter((s) => s.entries.length > 0)) {
    console.log(chalk.dim(`    ${AGENT_LABELS[source.source]}: ${source.entries.length.toLocaleString()} entries from ${source.files.toLocaleString()} files/records`));
  }
  console.log("");

  // Show last 5 blocks as example
  const recent = blocks.slice(-5);
  console.log(chalk.bold("  Last 5 blocks (this is exactly what gets uploaded):\n"));

  for (const block of recent) {
    console.log(chalk.cyan(`  ${AGENT_LABELS[block.source ?? "claude"]} · ${block.blockStart.slice(0, 16)} → ${block.blockEnd.slice(11, 16)}`));
    console.log(chalk.dim(`    input: ${block.inputTokens.toLocaleString()}  output: ${block.outputTokens.toLocaleString()}  cache_create: ${block.cacheCreationTokens.toLocaleString()}  cache_create_1h: ${(block.cacheCreation1hTokens || 0).toLocaleString()}  cache_read: ${block.cacheReadTokens.toLocaleString()}`));
    if (block.reasoningTokens) {
      console.log(chalk.dim(`    reasoning: ${block.reasoningTokens.toLocaleString()}`));
    }
    console.log(chalk.dim(`    cost: $${block.costUSD.toFixed(4)}  calls: ${block.entryCount}  turns: ${block.chatCount || 0}  models: ${block.models.join(", ")}`));
  }

  const totalInput = blocks.reduce((s, b) => s + b.inputTokens, 0);
  const totalOutput = blocks.reduce((s, b) => s + b.outputTokens, 0);
  const totalReasoning = blocks.reduce((s, b) => s + (b.reasoningTokens || 0), 0);
  const totalNonCache = blocks.reduce((s, b) => s + getNonCacheTokens(b), 0);
  const totalCache = blocks.reduce((s, b) => s + b.cacheCreationTokens + b.cacheReadTokens, 0);
  const totalCost = blocks.reduce((s, b) => s + b.costUSD, 0);
  console.log(chalk.bold(`\n  All-time total: ${totalNonCache.toLocaleString()} non-cache tokens · $${totalCost.toFixed(2)}`));
  console.log(chalk.dim(`    input: ${totalInput.toLocaleString()}  output: ${totalOutput.toLocaleString()}  reasoning: ${totalReasoning.toLocaleString()}  cache: ${totalCache.toLocaleString()}`));

  // A model no provider publishes a price for is counted at $0. That is the
  // right number for a free or local model and an undercount for a paid one
  // the table has not met, so say which models it applied to.
  const unpriced = new Map<string, number>();
  for (const entry of entries) {
    if (entry.totalTokens === 0 || entry.costUSD > 0) continue;
    if (resolveModelPricing(entry.model, pricingTable).match !== "unpriced") continue;
    unpriced.set(entry.model, (unpriced.get(entry.model) ?? 0) + entry.totalTokens);
  }
  if (unpriced.size > 0) {
    const listed = Array.from(unpriced)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([model, tokens]) => `${model} (${tokens.toLocaleString()} tokens)`);
    console.log(chalk.dim(`\n  Counted at $0 — no published price: ${listed.join(", ")}${unpriced.size > 5 ? `, and ${unpriced.size - 5} more` : ""}`));
  }

  // Warnings were printed only when nothing at all was found, which is the one
  // case a user would already have noticed. A source that lost some of its
  // files prints a perfectly healthy-looking table above, and the numbers it
  // shows are exactly the ones about to be uploaded — so any complaint the
  // collectors made belongs next to them.
  if (warnings.length > 0) {
    console.log(chalk.yellow("\n  Warnings:"));
    for (const warning of warnings) console.log(chalk.dim(`    ${warning}`));
  }
}
