import { basename, dirname, join } from "node:path";
import { homedir } from "node:os";
import {
  ANTIGRAVITY_HOME_ENV,
  DEFAULT_ANTIGRAVITY_CLI_DIR,
  DEFAULT_ANTIGRAVITY_DIR,
  DEFAULT_ANTIGRAVITY_IDE_DIR,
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

const ANTIGRAVITY_SCAN_VERSION = 1;
const FALLBACK_MODEL = "gemini-2.5-pro";

// Antigravity appends reasoning-effort / tier suffixes to Gemini and Claude
// model IDs in transcript logs (e.g. `gemini-4-neon-xhigh`,
// `gemini-4-hydrogen-tiered-high`, `claude-sonnet-4-6-thinking`). Strip those
// only on Gemini/Claude stems so real LiteLLM keys such as `gpt-5.4-high` or
// `deepseek-v4-flash-thinking` stay intact.
const GEMINI_VARIANT_SUFFIX = /(?:-tiered)?-(?:minimal|low|medium|high|xhigh|thinking)$/i;
const CLAUDE_VARIANT_SUFFIX = /-thinking(?:-(?:minimal|low|medium|high|xhigh))?$/i;

interface AntigravityScanResult {
  facts: UsageFact[];
  turns: UsageTurn[];
}

function isBrainPath(path: string): boolean {
  return basename(path) === "brain";
}

/**
 * Antigravity data roots that other apps keep for the agents they run. T3
 * Code drives Antigravity over ACP with a data directory per provider
 * instance under its own home; the layout inside is Antigravity's.
 */
async function getHostedAntigravityDirs(): Promise<string[]> {
  const t3Homes = await existingDirectories(
    parsePathList(process.env.T3CODE_HOME, []).concat(join(homedir(), ".t3")),
  );
  const found = await Promise.all(
    Array.from(new Set(t3Homes)).map((home) =>
      globFiles([home], "{userdata,dev}/providers/antigravity/*/antigravity-acp/brain").catch(() => []),
    ),
  );
  return found.flat();
}

async function getAntigravityBrainDirs(): Promise<string[]> {
  const envPaths = process.env[ANTIGRAVITY_HOME_ENV];
  const basePaths = parsePathList(envPaths, [
    join(homedir(), DEFAULT_ANTIGRAVITY_DIR),
    join(homedir(), DEFAULT_ANTIGRAVITY_CLI_DIR),
    join(homedir(), DEFAULT_ANTIGRAVITY_IDE_DIR),
    // The ACP server's own root (what an editor integration talks to).
    join(homedir(), ".gemini", "antigravity-acp"),
  ]);
  const candidates = basePaths.map((dir) => (isBrainPath(dir) ? dir : join(dir, "brain")));
  // An explicit ANTIGRAVITY_HOME replaces every default, the hosted ones too.
  const hosted = envPaths?.trim() ? [] : await getHostedAntigravityDirs();
  return existingDirectories(Array.from(new Set([...candidates, ...hosted])));
}

async function listAntigravityTranscriptFiles(brainDirs: string[]): Promise<string[]> {
  // Match ONLY each conversation's compact `transcript.jsonl`, never
  // `**/*.jsonl`: every conversation directory also writes `transcript_full.jsonl`
  // and `chunks/transcript/*.jsonl` repeating the exact same steps.
  // Subagent conversations live in sibling `<conversation-id>` directories with
  // their own independent model calls, so scanning every conversation's
  // `transcript.jsonl` captures parent + subagent usage without double counting.
  return globFiles(brainDirs, "*/.system_generated/logs/transcript.jsonl");
}

function extractConversationId(file: string): string {
  // `<brain>/<conversation-id>/.system_generated/logs/transcript.jsonl`
  return basename(dirname(dirname(dirname(file)))) || "unknown";
}

/** @internal exported for tests. */
export function canonicalAntigravityModel(raw: string | undefined): string {
  const trimmed = raw?.trim();
  if (!trimmed) return FALLBACK_MODEL;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("gemini-")) {
    return trimmed.replace(GEMINI_VARIANT_SUFFIX, "") || FALLBACK_MODEL;
  }
  if (lower.startsWith("claude-")) {
    return trimmed.replace(CLAUDE_VARIANT_SUFFIX, "") || FALLBACK_MODEL;
  }
  return trimmed;
}

async function scanAntigravityTranscriptFile(
  file: string,
): Promise<{ scan: AntigravityScanResult; error: Error | null }> {
  const source = "antigravity";
  const sessionId = extractConversationId(file);
  const facts: UsageFact[] = [];
  const turns: UsageTurn[] = [];

  const error = await readJsonlFile(file, (value) => {
    const record = asRecord(value);
    if (record == null) return;
    const type = asString(record.type);

    if (type === "USER_INPUT") {
      const timestamp = toIsoTimestamp(record.created_at);
      if (timestamp == null) return;
      const stepIndex = typeof record.step_index === "number" && Number.isFinite(record.step_index)
        ? String(record.step_index)
        : "";
      turns.push({
        source,
        timestamp,
        key: [source, sessionId, stepIndex, timestamp].join(":"),
      });
      return;
    }

    if (type !== "PLANNER_RESPONSE") return;
    const status = asString(record.status)?.toUpperCase();
    if (status === "RUNNING" || status === "PENDING") return;

    const timestamp = toIsoTimestamp(record.created_at);
    if (timestamp == null) return;

    // Antigravity reports `input_tokens` exclusive of `cache_read_tokens`
    // (uncached prompt tokens), matching ccclub's normalized UsageFact layout.
    const inputTokens = Math.max(0, asNumber(record.input_tokens));
    const outputTokens = Math.max(0, asNumber(record.output_tokens));
    const cacheReadTokens = Math.max(0, asNumber(record.cache_read_tokens));
    const cacheCreationTokens = Math.max(0, asNumber(record.cache_creation_tokens));
    const totalTokens = inputTokens + outputTokens + cacheCreationTokens + cacheReadTokens;
    if (totalTokens === 0) return;

    const model = canonicalAntigravityModel(asString(record.model));
    const stepIndex = typeof record.step_index === "number" && Number.isFinite(record.step_index)
      ? String(record.step_index)
      : "";
    const requestId = [
      source,
      sessionId,
      stepIndex,
      timestamp,
      model,
      inputTokens,
      outputTokens,
      cacheCreationTokens,
      cacheReadTokens,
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
      cacheReadTokens,
      totalTokens,
    });
  });

  return { scan: { facts, turns }, error };
}

export async function collectAntigravityUsage(context: CollectorContext): Promise<SourceCollection> {
  const source = "antigravity";
  const brainDirs = await getAntigravityBrainDirs();
  const files = await listAntigravityTranscriptFiles(brainDirs);
  const cache = await context.openScanCache?.<AntigravityScanResult>(source, `parser=${ANTIGRAVITY_SCAN_VERSION}`);
  const entries: UsageEntry[] = [];
  const turns: UsageTurn[] = [];
  const seenFacts = new Set<string>();
  const seenTurns = new Set<string>();
  const unreadable: string[] = [];
  const warnings: string[] = [];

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
      const scanned = await scanAntigravityTranscriptFile(file);
      parsed = scanned.scan;
      // A partial parse stays out of the cache, which is keyed on this stat:
      // caching it would keep the gap until the file changed again.
      if (scanned.error != null) warnings.push(readFailureWarning(source, file, scanned.error));
      else cache?.set(file, stat, parsed);
    }
    await cache?.checkpoint();

    for (const fact of parsed.facts) {
      const entry = priceUsageFact(fact, context);
      const key = entry.requestId ?? "";
      if (seenFacts.has(key)) continue;
      seenFacts.add(key);
      entries.push(entry);
    }
    for (const turn of parsed.turns) {
      if (seenTurns.has(turn.key)) continue;
      seenTurns.add(turn.key);
      turns.push(turn);
    }
  }

  await cache?.save();
  warnings.push(...unreadableFilesWarnings(source, unreadable));
  return { source, entries, turns, files: files.length - unreadable.length, warnings };
}

export const antigravityCollector: AgentSourceCollector = {
  source: "antigravity",
  label: "Antigravity",
  collect: collectAntigravityUsage,
  async inputs(manifest) {
    for (const dir of await getAntigravityBrainDirs()) {
      for (const conversation of manifest.names(dir)) {
        manifest.file(join(dir, conversation, ".system_generated", "logs", "transcript.jsonl"));
      }
    }
  },
};
