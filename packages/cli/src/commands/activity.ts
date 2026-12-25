import chalk from "chalk";
import { startSpinner } from "../spinner.js";
import { loadConfig } from "../config.js";
import { profileLink } from "../profile-link.js";
import { collectUsageEntries } from "../collector.js";
import { resolveCollectSources } from "../sources/index.js";
import { aggregateToBlocks } from "../aggregator.js";
import { loadPricing } from "../pricing.js";
import { createScanCacheFactory } from "../scan-cache.js";
import { acquireSyncLock } from "../sync-lock.js";
import { theme } from "../theme.js";
import { isRankedSource, computeActivityStats, activityLevelFor } from "@ccclub/shared";
import type { DayTotal, UsageBlock } from "@ccclub/shared";

// GitHub-style yearly heatmap of local coding-agent activity, computed from
// the same local logs the leaderboard syncs — works offline, nothing fetched.

const DAY_MS = 86_400_000;
const WEEKS = 53;

/** Machine-local calendar day, YYYY-MM-DD. */
export function localDayKeyOf(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Sum ranked blocks into machine-local days. keyOf is injectable for tests. */
export function buildDayTotals(
  blocks: UsageBlock[],
  keyOf: (d: Date) => string = localDayKeyOf,
): Map<string, DayTotal> {
  const days = new Map<string, DayTotal>();
  for (const block of blocks) {
    if (!isRankedSource(block.source)) continue;
    const date = new Date(block.blockStart);
    if (isNaN(date.getTime())) continue;
    const key = keyOf(date);
    const day = days.get(key) ?? { d: key, tokens: 0, cost: 0, chats: 0 };
    day.tokens += block.totalTokens || 0;
    day.cost += block.costUSD || 0;
    day.chats += block.chatCount || 0;
    days.set(key, day);
  }
  return days;
}

export interface HeatmapPaint {
  cell(level: number): string;
  future(): string;
  label(text: string): string;
}

const PLAIN_PAINT: HeatmapPaint = {
  cell: (level) => String(level),
  future: () => " ",
  label: (text) => text,
};

/**
 * Render the 53-week grid as terminal lines: a month-label header, seven
 * weekday rows (Sun..Sat, matching the web page), and a legend. Day keys are
 * treated as opaque calendar days; all arithmetic is UTC on purpose.
 */
export function heatmapLines(
  tokensByDay: Map<string, number>,
  todayKey: string,
  paint: HeatmapPaint = PLAIN_PAINT,
): string[] {
  const todayMs = Date.parse(`${todayKey}T00:00:00Z`);
  const weekStart = todayMs - new Date(todayMs).getUTCDay() * DAY_MS; // this week's Sunday
  const firstWeek = weekStart - (WEEKS - 1) * 7 * DAY_MS;

  // Month labels above the first full week of each month, greedily placed so
  // a label never collides with the previous one.
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  let header = "";
  let lastMonth = -1;
  for (let w = 0; w < WEEKS; w++) {
    const wk = new Date(firstWeek + w * 7 * DAY_MS);
    if (wk.getUTCMonth() !== lastMonth && wk.getUTCDate() <= 7) {
      lastMonth = wk.getUTCMonth();
      if (header.length <= w) {
        header = header.padEnd(w) + MONTHS[lastMonth];
        continue;
      }
    }
    header = header.padEnd(w + 1);
  }

  const GUTTER = 4;
  const lines: string[] = [" ".repeat(GUTTER) + paint.label(header.trimEnd())];
  const DOW = ["    ", "Mon ", "    ", "Wed ", "    ", "Fri ", "    "];
  for (let dow = 0; dow < 7; dow++) {
    let row = paint.label(DOW[dow]);
    for (let w = 0; w < WEEKS; w++) {
      const ms = firstWeek + (w * 7 + dow) * DAY_MS;
      if (ms > todayMs) {
        row += paint.future();
        continue;
      }
      const key = new Date(ms).toISOString().slice(0, 10);
      row += paint.cell(activityLevelFor(tokensByDay.get(key) ?? 0));
    }
    lines.push(row);
  }
  lines.push(
    " ".repeat(GUTTER) +
      paint.cell(1) + paint.cell(2) + paint.cell(3) + paint.cell(4) + paint.label("<100M  ") +
      paint.cell(5) + paint.cell(6) + paint.cell(7) + paint.cell(8) + paint.label("<1B  ") +
      paint.cell(9) + paint.cell(10) + paint.cell(11) + paint.cell(12) + paint.label("1B+"),
  );
  return lines;
}

export function formatTokensShort(n: number): string {
  if (n >= 1e12) return `${(n / 1e12).toFixed(1)}T`;
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(n);
}

const ANSI_PAINT: HeatmapPaint = {
  cell: (level) =>
    [
      chalk.hex("#3a3530")("·"),
      chalk.hex("#164430")("■"), chalk.hex("#1a6b3e")("■"), // green: everyday
      chalk.hex("#2aa155")("■"), chalk.hex("#46d371")("■"),
      chalk.hex("#4d3d12")("■"), chalk.hex("#8a6a16")("■"), // gold: heavy
      chalk.hex("#c79b1d")("■"), chalk.hex("#f7c72e")("■"),
      chalk.hex("#372560")("■"), chalk.hex("#57389c")("■"), // purple: legendary
      chalk.hex("#7e57d9")("■"), chalk.hex("#a97fff")("■"),
    ][level],
  future: () => " ",
  label: (text) => chalk.hex("#5a5550")(text),
};

export async function activityCommand(options: { json?: boolean } = {}): Promise<void> {
  const spinner = options.json || !process.stdout.isTTY ? null : startSpinner("Reading local usage logs...");

  const { calculateCost } = await loadPricing();
  const config = await loadConfig();

  // Same lock sync and show-data take. Two processes scanning at once write
  // the same shards and, on a large history, hold two copies of the entry
  // stream — the case that pushes a machine into GC thrash. A heatmap is
  // worth skipping for that.
  const lock = await acquireSyncLock();
  if (lock == null) {
    if (spinner) spinner.stop();
    const message = "A sync is already scanning local data. Try again in a moment.";
    // --json owns stdout, so its skip notice goes to stderr and callers
    // still parse whatever they receive.
    if (options.json) console.error(message);
    else console.log(theme.muted(`\n  ${message}\n`));
    return;
  }

  let collection: Awaited<ReturnType<typeof collectUsageEntries>>;
  try {
    collection = await collectUsageEntries({
      sources: resolveCollectSources(config),
      calculateCost,
      openScanCache: createScanCacheFactory(),
    });
  } finally {
    await lock.release();
  }
  const blocks = aggregateToBlocks(collection.entries, collection.humanTurns);
  if (spinner) spinner.stop();

  const days = buildDayTotals(blocks);
  const todayKey = localDayKeyOf(new Date());
  const stats = computeActivityStats(days, todayKey);

  if (options.json) {
    const list = [...days.values()].sort((a, b) => (a.d < b.d ? -1 : 1));
    console.log(JSON.stringify({ today: todayKey, stats, days: list }, null, 2));
    return;
  }

  if (days.size === 0) {
    console.log(theme.muted("\n  No local coding-agent usage found yet.\n"));
    return;
  }

  const name = config?.displayName ? `${config.displayName} — ` : "";
  console.log("");
  console.log("  " + theme.text(`${name}token activity`));
  console.log("");
  console.log(
    "  " +
      theme.title(formatTokensShort(stats.totalTokens)) + theme.muted(" total") +
      theme.muted("  ·  ") + theme.title(formatTokensShort(stats.peakDayTokens)) + theme.muted(` best day${stats.peakDay ? ` (${stats.peakDay})` : ""}`) +
      theme.muted("  ·  ") + theme.title(String(stats.activeDays)) + theme.muted(" active days") +
      theme.muted("  ·  ") + theme.title(String(stats.currentStreak)) + theme.muted(` day streak (best ${stats.longestStreak})`),
  );
  console.log("");

  const tokensByDay = new Map([...days.values()].map((d) => [d.d, d.tokens]));
  for (const line of heatmapLines(tokensByDay, todayKey, ANSI_PAINT)) {
    console.log("  " + line);
  }
  console.log("");
  if (config?.userId) {
    const link = profileLink(config);
    console.log(theme.muted("  Web version: ") + theme.link(link.url));
    console.log(theme.muted(link.carriesCode
      ? "  That link holds your group's invite code. For one anyone can open: ccclub profile --public"
      : "  It opens once your profile is public: ccclub profile --public"));
    console.log("");
  }
}
