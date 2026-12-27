import { basename, join } from "node:path";
import { homedir } from "node:os";
import { DEFAULT_GEMINI_TMP_DIR, GEMINI_DATA_DIR_ENV } from "@ccclub/shared";
import type { UsageEntry } from "@ccclub/shared";
import type { AgentSourceCollector, CollectorContext, SourceCollection, UsageFact, UsageTurn } from "./types.js";
import { priceUsageFact } from "./types.js";
import {
  asRecord,
  asString,
  existingDirectories,
  globFiles,
  isOutsideWindow,
  parsePathList,
  readFailureWarning,
  readJsonFile,
  scanJsonl,
  statFile,
  toIsoTimestamp,
  unreadableFilesWarnings,
} from "./shared.js";

// Gemini CLI keeps one chat log per session under
// `~/.gemini/tmp/<project hash>/chats/`: a whole-session `session-*.json`
// document (`{ sessionId, messages: [...] }`) in older releases, a
// `session-*.jsonl` with one record per line in newer ones. Both carry the
// same per-response record:
//
//   { "id": …, "timestamp": …, "type": "gemini", "model": "gemini-3-pro-preview",
//     "tokens": { "input": 8541, "output": 23, "cached": 6413, "thoughts": 25,
//                 "tool": 0, "total": 8589 } }
//
// Antigravity lives under `~/.gemini/antigravity*` and is a separate source.
const GEMINI_SCAN_VERSION = 1;

interface GeminiScanResult {
  facts: UsageFact[];
  turns: UsageTurn[];
}

// Gemini CLI has renamed these fields between releases; the first alias that
// holds a number wins, the same order ccusage reads them in.
const INPUT_KEYS = ["input", "prompt", "input_tokens", "prompt_tokens"];
const OUTPUT_KEYS = ["output", "candidates", "output_tokens", "candidates_tokens"];
const CACHED_KEYS = ["cached", "cached_tokens"];
const THOUGHTS_KEYS = ["thoughts", "reasoning", "thoughts_tokens", "reasoning_tokens"];
const TOOL_KEYS = ["tool", "tool_tokens"];
const TOTAL_KEYS = ["total", "total_tokens"];

function tokenCount(tokens: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = tokens[key];
    if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.trunc(value));
  }
  return undefined;
}

async function getGeminiDataDirs(): Promise<string[]> {
  return existingDirectories(
    parsePathList(process.env[GEMINI_DATA_DIR_ENV], [join(homedir(), DEFAULT_GEMINI_TMP_DIR)]),
  );
}

/**
 * One response's usage. Gemini reports `input` INCLUDING the cached prompt
 * tokens whenever `total` equals input + output + thoughts + tool — the cached
 * share is then split out so it is billed at the cache-read rate rather than
 * twice. Tool-use prompt tokens are input; thoughts are billed as output and
 * travel as reasoning tokens.
 * @internal Exported for tests.
 */
export function geminiUsageFact(
  record: Record<string, unknown>,
  sessionId: string,
): UsageFact | null {
  const tokens = asRecord(record.tokens);
  const model = asString(record.model);
  const timestamp = toIsoTimestamp(record.timestamp ?? record.created_at);
  if (tokens == null || model == null || timestamp == null) return null;

  const input = tokenCount(tokens, INPUT_KEYS) ?? 0;
  const output = tokenCount(tokens, OUTPUT_KEYS) ?? 0;
  const cached = tokenCount(tokens, CACHED_KEYS) ?? 0;
  const thoughts = tokenCount(tokens, THOUGHTS_KEYS) ?? 0;
  const tool = tokenCount(tokens, TOOL_KEYS) ?? 0;
  const total = tokenCount(tokens, TOTAL_KEYS);

  const inclusiveTotal = input + output + thoughts + tool;
  const inputIncludesCache = cached > 0 && total === inclusiveTotal;
  const freshInput = (inputIncludesCache ? input - Math.min(input, cached) : input) + tool;
  const totalTokens = total ?? freshInput + output + cached + thoughts;
  if (freshInput === 0 && output === 0 && cached === 0 && thoughts === 0 && totalTokens === 0) return null;

  const messageId = asString(record.id);
  return {
    source: "gemini",
    timestamp,
    sessionId,
    requestId: messageId != null
      ? `gemini:${sessionId}:${messageId}`
      : ["gemini", sessionId, timestamp, model, freshInput, output, cached, thoughts].join(":"),
    model,
    inputTokens: freshInput,
    outputTokens: output,
    cacheCreationTokens: 0,
    cacheReadTokens: cached,
    reasoningTokens: thoughts,
    totalTokens,
  };
}

function collectRecord(
  record: Record<string, unknown>,
  sessionId: string,
  into: GeminiScanResult,
): void {
  const type = asString(record.type);
  if (type === "user") {
    const timestamp = toIsoTimestamp(record.timestamp ?? record.created_at);
    if (timestamp == null) return;
    into.turns.push({
      source: "gemini",
      timestamp,
      key: ["gemini", sessionId, asString(record.id) ?? "", timestamp].join(":"),
    });
    return;
  }
  const fact = geminiUsageFact(record, sessionId);
  if (fact != null) into.facts.push(fact);
}

function sessionIdFromPath(file: string): string {
  return basename(file).replace(/\.jsonl?$/i, "");
}

async function scanGeminiChatFile(file: string): Promise<{ scan: GeminiScanResult; error: Error | null }> {
  const scan: GeminiScanResult = { facts: [], turns: [] };

  if (file.endsWith(".jsonl")) {
    // The session ID arrives on a header row; rows before it (there should be
    // none) fall back to the file name, which is unique per session too.
    let sessionId = sessionIdFromPath(file);
    const { error } = await scanJsonl(file, (value) => {
      const record = asRecord(value);
      if (record == null) return;
      sessionId = asString(record.sessionId) ?? asString(record.session_id) ?? sessionId;
      if (Array.isArray(record.messages)) {
        for (const message of record.messages) {
          const nested = asRecord(message);
          if (nested != null) collectRecord(nested, sessionId, scan);
        }
        return;
      }
      collectRecord(record, sessionId, scan);
    });
    return { scan, error };
  }

  const document = asRecord(await readJsonFile(file));
  // `logs.json` beside the chats is a bare array of prompts: no usage there.
  if (document == null) return { scan, error: null };
  const sessionId = asString(document.sessionId) ?? asString(document.session_id) ?? sessionIdFromPath(file);
  if (Array.isArray(document.messages)) {
    for (const message of document.messages) {
      const record = asRecord(message);
      if (record != null) collectRecord(record, sessionId, scan);
    }
  } else {
    collectRecord(document, sessionId, scan);
  }
  return { scan, error: null };
}

export async function collectGeminiUsage(context: CollectorContext): Promise<SourceCollection> {
  const source = "gemini";
  const dataDirs = await getGeminiDataDirs();
  const files = Array.from(new Set([
    ...await globFiles(dataDirs, "*/chats/*.json"),
    ...await globFiles(dataDirs, "*/chats/*.jsonl"),
  ])).sort();
  const cache = await context.openScanCache?.<GeminiScanResult>(source, `parser=${GEMINI_SCAN_VERSION}`);
  const entries: UsageEntry[] = [];
  const turns: UsageTurn[] = [];
  const seenFacts = new Set<string>();
  const seenTurns = new Set<string>();
  const unreadable: string[] = [];
  const warnings: string[] = [];

  for (const file of files) {
    const stat = await statFile(file);
    if (stat == null) {
      unreadable.push(file);
      continue;
    }
    if (isOutsideWindow(context.window, stat)) continue;
    let parsed = cache?.get(file, stat);
    if (parsed == null) {
      const scanned = await scanGeminiChatFile(file);
      parsed = scanned.scan;
      // A partial parse stays out of the cache, which is keyed on this stat.
      if (scanned.error != null) warnings.push(readFailureWarning(source, file, scanned.error));
      else cache?.set(file, stat, parsed);
    }

    // Gemini CLI rewrites a session's document as it grows and keeps
    // checkpoints of it, so the same response can sit in more than one file.
    for (const fact of parsed.facts) {
      const key = fact.requestId ?? "";
      if (seenFacts.has(key)) continue;
      seenFacts.add(key);
      entries.push(priceUsageFact(fact, context));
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

export const geminiCollector: AgentSourceCollector = {
  source: "gemini",
  label: "Gemini CLI",
  collect: collectGeminiUsage,
  async inputs(manifest) {
    for (const dir of await getGeminiDataDirs()) {
      for (const project of manifest.names(dir)) {
        const chats = join(dir, project, "chats");
        for (const name of manifest.names(chats)) {
          if (/\.jsonl?$/i.test(name)) manifest.file(join(chats, name));
        }
      }
    }
  },
};
