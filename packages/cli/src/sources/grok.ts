import { basename, dirname, join } from "node:path";
import { homedir } from "node:os";
import {
  DEFAULT_GROK_DIR,
  GROK_HOME_ENV,
} from "@ccclub/shared";
import type { UsageEntry } from "@ccclub/shared";
import type { AgentSourceCollector, CollectorContext, SourceCollection, UsageFact, UsageTurn } from "./types.js";
import { priceUsageFact } from "./types.js";
import {
  asNumber,
  asRecord,
  asString,
  existingDirectories,
  globFiles,
  isOutsideWindow,
  parsePathList,
  readFailureWarning,
  readJsonlFile,
  statFile,
  toIsoTimestamp,
  unreadableFilesWarnings,
} from "./shared.js";

// v2: usage comes from session turn_completed, not trimmed unified.jsonl.
const GROK_SCAN_VERSION = 3;
const FALLBACK_MODEL = "grok-4.6";

interface GrokScanResult {
  facts: UsageFact[];
  turns: UsageTurn[];
}

function getGrokHomes(): Promise<string[]> {
  const dirs = parsePathList(process.env[GROK_HOME_ENV], [join(homedir(), DEFAULT_GROK_DIR)]);
  return existingDirectories(dirs);
}

async function listGrokSessionFiles(homes: string[]): Promise<string[]> {
  const groups = await Promise.all(
    homes.map((home) => globFiles([join(home, "sessions")], "**/updates.jsonl")),
  );
  return groups.flat().sort();
}

function canonicalModel(raw: string | undefined): string {
  if (raw == null) return FALLBACK_MODEL;
  return raw.endsWith("-build") ? raw.slice(0, -"-build".length) || FALLBACK_MODEL : raw;
}

function modelFromUsage(usage: Record<string, unknown>): string {
  const modelUsage = asRecord(usage.modelUsage);
  if (modelUsage == null) return FALLBACK_MODEL;
  let bestKey: string | undefined;
  let bestTokens = -1;
  for (const [key, raw] of Object.entries(modelUsage)) {
    const rec = asRecord(raw);
    const tokens = rec == null
      ? 0
      : asNumber(rec.totalTokens) || asNumber(rec.inputTokens) + asNumber(rec.outputTokens);
    if (bestKey == null || tokens > bestTokens) {
      bestKey = key;
      bestTokens = tokens;
    }
  }
  return canonicalModel(bestKey);
}

async function scanGrokSessionFile(file: string): Promise<{ scan: GrokScanResult; error: Error | null }> {
  const source = "grok";
  const sessionId = basename(dirname(file));
  const facts: UsageFact[] = [];
  const turns: UsageTurn[] = [];

  const error = await readJsonlFile(file, (value) => {
    const record = asRecord(value);
    const update = asRecord(asRecord(record?.params)?.update);
    if (asString(update?.sessionUpdate) !== "turn_completed") return;

    const usage = asRecord(update?.usage);
    const timestamp = toIsoTimestamp(record?.timestamp);
    if (usage == null || timestamp == null) return;

    const promptTotal = Math.max(0, asNumber(usage.inputTokens));
    const cached = Math.min(Math.max(0, asNumber(usage.cachedReadTokens)), promptTotal);
    const inputTokens = promptTotal - cached;
    const outputTokens = Math.max(0, asNumber(usage.outputTokens));
    const cacheCreationTokens = Math.max(0, asNumber(usage.cacheCreationTokens));
    const reasoningTokens = Math.max(0, asNumber(usage.reasoningTokens));
    const reportedTotal = asNumber(usage.totalTokens);
    const totalTokens = Math.max(
      0,
      reportedTotal > 0 ? reportedTotal : promptTotal + outputTokens + cacheCreationTokens,
    );
    if (totalTokens === 0) return;

    const model = modelFromUsage(usage);
    const requestId = [
      source,
      sessionId,
      timestamp,
      model,
      inputTokens,
      outputTokens,
      cacheCreationTokens,
      cached,
      totalTokens,
    ].join(":");

    facts.push({
      source,
      timestamp,
      sessionId,
      requestId,
      model,
      inputTokens,
      outputTokens,
      cacheCreationTokens,
      cacheReadTokens: cached,
      reasoningTokens,
      totalTokens,
      // A turn's usage is the sum over every model call in it. The
      // long-context rate is a per-request rule, and summed input crosses the
      // threshold long before any single request does — pricing the sum
      // roughly doubled real Grok sessions (issue #28). Only a turn that was
      // exactly one call is known to be a single request.
      ...(asNumber(usage.modelCalls) === 1 ? {} : { granularity: "aggregate" as const }),
    });
    turns.push({
      source,
      timestamp,
      key: [source, sessionId, timestamp].join(":"),
    });
  });

  return { scan: { facts, turns }, error };
}

export async function collectGrokUsage(context: CollectorContext): Promise<SourceCollection> {
  const source = "grok";
  const homes = await getGrokHomes();
  const files = await listGrokSessionFiles(homes);
  const warnings: string[] = [];
  if (files.length === 0) {
    for (const home of homes) {
      if (await statFile(join(home, "logs", "unified.jsonl")) != null) {
        warnings.push(
          "Grok: found logs/unified.jsonl but no sessions/**/updates.jsonl; this Grok CLI is too old for session usage, so nothing was collected",
        );
        break;
      }
    }
  }
  const cache = await context.openScanCache?.<GrokScanResult>(source, `parser=${GROK_SCAN_VERSION}`);
  const entries: UsageEntry[] = [];
  const turns: UsageTurn[] = [];
  const seen = new Set<string>();
  const unreadable: string[] = [];

  for (const file of files) {
    // A path that cannot be stat'ed is gone (deleted since the glob, or a
    // dangling symlink); reading it would throw ENOENT and cost the whole
    // source, not just this file.
    const stat = await statFile(file);
    if (stat == null) {
      unreadable.push(file);
      continue;
    }
    if (isOutsideWindow(context.window, stat)) continue;
    let parsed = cache?.get(file, stat);
    if (parsed == null) {
      const scanned = await scanGrokSessionFile(file);
      parsed = scanned.scan;
      // A partial parse stays out of the cache, which is keyed on this stat:
      // caching it would keep the gap until the file changed again.
      if (scanned.error != null) warnings.push(readFailureWarning(source, file, scanned.error));
      else cache?.set(file, stat, parsed);
    }

    for (const fact of parsed.facts) {
      const entry = priceUsageFact(fact, context);
      const key = entry.requestId ?? "";
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push(entry);
    }
    turns.push(...parsed.turns);
  }

  await cache?.save();
  warnings.push(...unreadableFilesWarnings(source, unreadable));
  return { source, entries, turns, files: files.length - unreadable.length, warnings };
}

export const grokCollector: AgentSourceCollector = {
  source: "grok",
  label: "Grok",
  collect: collectGrokUsage,
  async inputs(manifest) {
    for (const home of await getGrokHomes()) manifest.tree(join(home, "sessions"), /^updates\.jsonl$/i);
  },
};
