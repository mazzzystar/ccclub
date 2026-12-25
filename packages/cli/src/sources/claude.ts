import { join, basename } from "node:path";
import { homedir } from "node:os";
import {
  CLAUDE_CONFIG_DIR_ENV,
  CLAUDE_CONFIG_PROJECTS_DIR,
  CLAUDE_PROJECTS_DIR,
} from "@ccclub/shared";
import type { RawClaudeJSONLEntry, UsageEntry } from "@ccclub/shared";
import type { SourceFileCache } from "../scan-cache.js";
import type { AgentSourceCollector, CollectorContext, SourceCollection, UsageFact, UsageTurn } from "./types.js";
import { priceUsageFact } from "./types.js";
import {
  asRecord,
  asNumber,
  asString,
  existingDirectories,
  globFiles,
  isOutsideWindow,
  jsonArrayEnd,
  parsePathList,
  readAnchor,
  readFailureWarning,
  scanJsonl,
  statFile,
  toIsoTimestamp,
  unreadableFilesWarnings,
} from "./shared.js";

function isProjectsPath(path: string): boolean {
  return basename(path) === "projects";
}

async function getClaudeProjectDirs(): Promise<string[]> {
  const envPaths = process.env[CLAUDE_CONFIG_DIR_ENV];
  const basePaths = parsePathList(
    envPaths,
    [join(homedir(), CLAUDE_CONFIG_PROJECTS_DIR), join(homedir(), CLAUDE_PROJECTS_DIR)],
  );
  const candidates = envPaths?.trim()
    ? basePaths.flatMap((path) => isProjectsPath(path) ? [path] : [join(path, "projects"), path])
    : basePaths;
  return existingDirectories(Array.from(new Set(candidates)));
}

/** RawClaudeJSONLEntry narrowed to the fields a usage record must carry. */
interface RawClaudeUsageEntry extends RawClaudeJSONLEntry {
  message: NonNullable<RawClaudeJSONLEntry["message"]> & {
    usage: NonNullable<NonNullable<RawClaudeJSONLEntry["message"]>["usage"]>;
  };
}

function isClaudeUsageEntry(value: unknown): value is RawClaudeUsageEntry {
  const entry = value as RawClaudeJSONLEntry;
  return entry?.type === "assistant" && typeof entry.timestamp === "string" && entry.message?.usage != null;
}

function isClaudeHumanTurn(value: unknown): value is RawClaudeJSONLEntry {
  const entry = value as RawClaudeJSONLEntry;
  if (entry?.type !== "user" || typeof entry.timestamp !== "string") return false;
  const content = entry.message?.content;
  return !(
    Array.isArray(content) &&
    content.length > 0 &&
    content.every((item) => asRecord(item)?.type === "tool_result")
  );
}

// Per-file parse result. Deduplication spans files (forks and sidechains
// replay records), so rows keep their dedup keys and are merged afterwards.
interface ClaudeUsageRow {
  entry: UsageFact;
  /** `message.id`; with the request ID it identifies one API response. */
  messageId?: string;
  isSidechain: boolean;
}

interface ClaudeFileScan {
  rows: ClaudeUsageRow[];
  turns: UsageTurn[];
}

// Bump whenever Claude parsing or dedup inputs change. Pricing is deliberately
// excluded: cached facts are repriced on every collection.
// v3: fast-mode requests carry their tier, and the cache is columnar and
// resumable (see PackedClaudeScan).
const CLAUDE_SCAN_VERSION = 3;

// ── Packed, resumable cache shape ──────────────────────────────
// The verbose rows cost ~450 bytes of JSON each, almost all of it repeated
// object keys plus keys derivable from the row's own fields; a heavy user's
// Claude cache was 395 MB that every sync read and parsed in full. Parallel
// columns hold the same information in roughly a quarter of the bytes, and
// `unpackClaudeScan` rebuilds the exact original rows.
//
// `offset` and `anchor` make the scan resumable. A Claude Code transcript is
// append-only, and a session in progress is the one file that changes between
// syncs — often hundreds of megabytes of it. Rather than re-reading all of
// that for the few kilobytes a turn appended, the next scan checks that the
// bytes just before `offset` are still the ones it saw (`anchor`) and reads
// only what came after.

const FLAG_SIDECHAIN = 1;
const FLAG_FAST = 2;

export interface PackedClaudeScan {
  /** Byte offset just past the last newline-terminated line that was read. */
  offset: number;
  /** Hex of the (up to) 64 bytes before `offset`; "" when nothing was read. */
  anchor: string;
  sessions: string[];
  models: string[];
  timestamp: string[];
  session: number[];
  model: number[];
  /** 0 stands for "absent" — shorter than null, and never a real ID. */
  messageId: Array<string | 0>;
  requestId: Array<string | 0>;
  input: number[];
  output: number[];
  cacheWrite: number[];
  cacheWrite1h: number[];
  cacheRead: number[];
  flags: number[];
  /** Sparse: row indexes that carry a provider-reported cost, and the costs. */
  reportedAt: number[];
  reportedCost: number[];
  turnTimestamp: string[];
  turnSession: number[];
  /**
   * Rows from a final line with no newline yet. Kept apart because a resumed
   * scan starts at `offset`, re-reads that line, and must not count it twice.
   */
  tail?: ClaudeFileScan;
}

/** Identity of a row that has no message ID to go by (very old transcripts). */
function anonymousRowKey(fact: Pick<UsageFact, "source" | "sessionId" | "timestamp" | "inputTokens" | "outputTokens" | "cacheCreationTokens" | "cacheReadTokens">): string {
  return [
    fact.source,
    fact.sessionId,
    fact.timestamp,
    fact.inputTokens,
    fact.outputTokens,
    fact.cacheCreationTokens,
    fact.cacheReadTokens,
  ].join(":");
}

/** @internal Exported for tests. */
export function packClaudeScan(
  scan: ClaudeFileScan,
  resume: { offset: number; anchor: string },
  tail?: ClaudeFileScan,
): PackedClaudeScan {
  const packed: PackedClaudeScan = {
    offset: resume.offset,
    anchor: resume.anchor,
    sessions: [],
    models: [],
    timestamp: [],
    session: [],
    model: [],
    messageId: [],
    requestId: [],
    input: [],
    output: [],
    cacheWrite: [],
    cacheWrite1h: [],
    cacheRead: [],
    flags: [],
    reportedAt: [],
    reportedCost: [],
    turnTimestamp: [],
    turnSession: [],
  };
  const sessionIndex = new Map<string, number>();
  const modelIndex = new Map<string, number>();
  const intern = (value: string, index: Map<string, number>, list: string[]): number => {
    let at = index.get(value);
    if (at == null) {
      at = list.length;
      list.push(value);
      index.set(value, at);
    }
    return at;
  };

  scan.rows.forEach((row, at) => {
    const fact = row.entry;
    packed.timestamp.push(fact.timestamp);
    packed.session.push(intern(fact.sessionId, sessionIndex, packed.sessions));
    packed.model.push(intern(fact.model, modelIndex, packed.models));
    packed.messageId.push(row.messageId ?? 0);
    packed.requestId.push(fact.requestId ?? 0);
    packed.input.push(fact.inputTokens);
    packed.output.push(fact.outputTokens);
    packed.cacheWrite.push(fact.cacheCreationTokens);
    packed.cacheWrite1h.push(fact.cacheCreation1hTokens ?? 0);
    packed.cacheRead.push(fact.cacheReadTokens);
    packed.flags.push((row.isSidechain ? FLAG_SIDECHAIN : 0) | (fact.pricingTier === "fast" ? FLAG_FAST : 0));
    if (fact.reportedCostUSD !== undefined) {
      packed.reportedAt.push(at);
      packed.reportedCost.push(fact.reportedCostUSD);
    }
  });
  for (const turn of scan.turns) {
    packed.turnTimestamp.push(turn.timestamp);
    // The key is `claude:<sessionId>:<timestamp>`; the session is all it adds.
    packed.turnSession.push(intern(turn.key.slice("claude:".length, -(turn.timestamp.length + 1)), sessionIndex, packed.sessions));
  }
  if (tail != null && (tail.rows.length > 0 || tail.turns.length > 0)) packed.tail = tail;
  return packed;
}

/** The rows a packed scan holds, without its unterminated tail. @internal Exported for tests. */
export function unpackClaudeScan(packed: PackedClaudeScan): ClaudeFileScan {
  const source = "claude";
  const count = packed.timestamp.length;
  const rows: ClaudeUsageRow[] = new Array(count);
  for (let at = 0; at < count; at++) {
    const messageId = packed.messageId[at] || undefined;
    const requestId = packed.requestId[at] || undefined;
    const inputTokens = packed.input[at];
    const outputTokens = packed.output[at];
    const cacheCreationTokens = packed.cacheWrite[at];
    const cacheReadTokens = packed.cacheRead[at];
    const flags = packed.flags[at];
    const entry: UsageFact = {
      source,
      timestamp: packed.timestamp[at],
      sessionId: packed.sessions[packed.session[at]],
      requestId,
      model: packed.models[packed.model[at]],
      inputTokens,
      outputTokens,
      cacheCreationTokens,
      cacheCreation1hTokens: packed.cacheWrite1h[at],
      cacheReadTokens,
      totalTokens: inputTokens + outputTokens + cacheCreationTokens + cacheReadTokens,
    };
    if (flags & FLAG_FAST) entry.pricingTier = "fast";
    rows[at] = { entry, messageId, isSidechain: (flags & FLAG_SIDECHAIN) !== 0 };
  }
  for (let i = 0; i < packed.reportedAt.length; i++) {
    rows[packed.reportedAt[i]].entry.reportedCostUSD = packed.reportedCost[i];
  }
  const turns: UsageTurn[] = new Array(packed.turnTimestamp.length);
  for (let at = 0; at < turns.length; at++) {
    const timestamp = packed.turnTimestamp[at];
    turns[at] = { source, timestamp, key: `${source}:${packed.sessions[packed.turnSession[at]]}:${timestamp}` };
  }
  return { rows, turns };
}

// ── Line prefilter ─────────────────────────────────────────────
// Measured over 2 GB of real transcripts: 64% of the bytes are tool results
// echoed back as "user" rows, 20% are request snapshots, and only the 9% in
// assistant rows and typed prompts ever produce a usage row or a turn.
// Deciding from the raw bytes which lines to decode is what keeps a cold scan
// from spending nearly all of its time in JSON.parse on rows it then drops.
// Every needle only widens the set that gets parsed; what is parsed goes
// through the same exact checks as before.

const NEEDLE_ASSISTANT = Buffer.from('"assistant"');
const NEEDLE_USAGE = Buffer.from('"usage"');
const NEEDLE_USER_TYPE = Buffer.from('"type":"user"');
const NEEDLE_USER_TYPE_SPACED = Buffer.from('"type": "user"');
const NEEDLE_TOOL_RESULT = Buffer.from("tool_result");
const NEEDLE_STRING_CONTENT = Buffer.from('"content":"');
/** Below this a line is cheaper to parse than to reason about. */
const SMALL_LINE_BYTES = 16 * 1024;
/** How far into a row `message.content` can start (after the envelope fields). */
const CONTENT_PROBE_BYTES = 2048;

const NEEDLE_LEADING_TYPE = '{"type":"';
const OPEN_BRACE = 0x7b;

function mayBeHumanTurn(line: Buffer): boolean {
  if (line.length <= SMALL_LINE_BYTES) return true;
  // A big user row that never mentions a tool result is a typed prompt (with
  // a pasted file or image, at this size).
  if (!line.includes(NEEDLE_TOOL_RESULT)) return true;
  // A big user row that does is a tool result echoed back — megabytes of file
  // contents and command output, and never a turn. The exception is a typed
  // prompt whose text merely says "tool_result": its content is a string
  // rather than a list of blocks, which shows within the row's first bytes.
  const probe = line.length > CONTENT_PROBE_BYTES ? line.subarray(0, CONTENT_PROBE_BYTES) : line;
  return probe.includes(NEEDLE_STRING_CONTENT);
}

/** @internal Exported for tests. */
export function mayCarryClaudeUsageOrTurn(line: Buffer): boolean {
  // A row that leads with its type (request snapshots, queue operations and
  // most bookkeeping rows do) says what it is in its first bytes.
  if (line.length > NEEDLE_LEADING_TYPE.length && line[0] === OPEN_BRACE) {
    const lead = line.toString("latin1", 0, Math.min(line.length, 48));
    if (lead.startsWith(NEEDLE_LEADING_TYPE)) {
      const end = lead.indexOf('"', NEEDLE_LEADING_TYPE.length);
      if (end !== -1) {
        const type = lead.slice(NEEDLE_LEADING_TYPE.length, end);
        if (type === "assistant") return line.includes(NEEDLE_USAGE);
        return type === "user" ? mayBeHumanTurn(line) : false;
      }
    }
  }

  // The bulk of a transcript: a tool result echoed back as a user row. Its
  // first bytes already show it — a user row, no assistant envelope, opening
  // on a tool_result block — so the megabytes after them are never touched.
  if (line.length > SMALL_LINE_BYTES) {
    const head = line.subarray(0, CONTENT_PROBE_BYTES);
    if (
      head.includes(NEEDLE_USER_TYPE) &&
      head.includes(NEEDLE_TOOL_RESULT) &&
      !head.includes(NEEDLE_ASSISTANT) &&
      !head.includes(NEEDLE_STRING_CONTENT)
    ) {
      return false;
    }
  }

  // A usage row: an assistant message with a usage object.
  if (line.includes(NEEDLE_USAGE) && line.includes(NEEDLE_ASSISTANT)) return true;
  // Otherwise only a user row can matter, as a human turn.
  if (!line.includes(NEEDLE_USER_TYPE) && !line.includes(NEEDLE_USER_TYPE_SPACED)) return false;
  return mayBeHumanTurn(line);
}

const NEEDLE_MESSAGE = Buffer.from('"message":{');
const NEEDLE_CONTENT_ARRAY = Buffer.from('"content":[');
const NEEDLE_USAGE_OBJECT = Buffer.from('"usage":{');
/** How far before `usage` the end of `content` can sit: a few short fields. */
const CONTENT_END_PROBE_BYTES = 512;
// `],"container":null,"stop_reason":"tool_use","stop_sequence":null,` — the
// bracket closing `content`, then nothing but plain scalar fields up to
// `usage`. Anchored at the end: the match must run right up to `usage`.
const CONTENT_END_CHAIN = /\](?:,"[A-Za-z_]+":(?:null|true|false|-?\d+(?:\.\d+)?|"[^"\\]*"))*,$/;

/**
 * Where `message.content` closes, found from the far end of the row. In a
 * Claude Code row the reply is followed by a handful of scalar fields and
 * then `usage`, so the closing bracket is the one that starts the run of
 * scalars leading up to it — a few hundred bytes from the end, however many
 * megabytes the reply is. Only trusted when `usage` appears exactly once
 * after the reply starts: a second one means something in or after the reply
 * also has a usage object, and then the array is walked instead.
 */
function contentEndFromTail(line: Buffer, open: number, usage: number): number {
  if (usage <= open || line.indexOf(NEEDLE_USAGE_OBJECT, open) !== usage) return -1;
  const from = Math.max(open + 1, usage - CONTENT_END_PROBE_BYTES);
  const chain = CONTENT_END_CHAIN.exec(line.toString("latin1", from, usage));
  return chain == null ? -1 : from + chain.index;
}
/** Rows this small parse faster whole than they can be trimmed. */
const TRIM_MIN_BYTES = 1024;

/**
 * Parse a usage row without its `message.content`. An assistant row is a
 * small envelope around the model's whole reply — thinking, text, and the
 * arguments of every tool call — and none of that reply is read here: the
 * scan needs the envelope and `message.usage`. Cutting the content array out
 * of the bytes before parsing leaves a few hundred bytes of JSON where there
 * were often tens of kilobytes.
 *
 * Returns undefined whenever the row is not confidently that shape, and the
 * caller parses it whole. Only an array-valued "content" key is ever removed,
 * and nothing the scan reads lives inside one, so a row this misjudges still
 * yields the same usage; a user row is recognized afterwards and sent back to
 * the full parse, because a human turn IS decided by its content.
 * @internal Exported for tests.
 */
export function parseClaudeRowWithoutContent(line: Buffer): unknown {
  if (line.length < TRIM_MIN_BYTES) return undefined;
  // No usage object, no usage row: most of what reaches here without one is
  // a small tool result, which the caller has to parse whole anyway to see
  // that it is not a turn. Trimming it first would only parse it twice.
  const usage = line.lastIndexOf(NEEDLE_USAGE_OBJECT);
  if (usage === -1) return undefined;
  const message = line.indexOf(NEEDLE_MESSAGE);
  if (message === -1) return undefined;
  const content = line.indexOf(NEEDLE_CONTENT_ARRAY, message);
  if (content === -1) return undefined;
  const open = content + NEEDLE_CONTENT_ARRAY.length - 1;
  let close = contentEndFromTail(line, open, usage);
  // Any other layout: walk the array itself, which is exact.
  if (close === -1) close = jsonArrayEnd(line, open);
  if (close === -1) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(`${line.toString("utf8", 0, open)}null${line.toString("utf8", close + 1)}`) as unknown;
  } catch {
    return undefined;
  }
  return (value as { type?: unknown } | null)?.type === "assistant" ? value : undefined;
}

interface ClaudeScanOutcome {
  scan: ClaudeFileScan;
  /** Rows from an unterminated final line; counted now, re-read on resume. */
  tail: ClaudeFileScan;
  endOffset: number;
  error: Error | null;
}

async function scanClaudeFile(file: string, start = 0): Promise<ClaudeScanOutcome> {
  const source = "claude";
  const scan: ClaudeFileScan = { rows: [], turns: [] };
  const tail: ClaudeFileScan = { rows: [], turns: [] };

  const { error, endOffset } = await scanJsonl(file, (value, _line, terminated) => {
    const into = terminated ? scan : tail;
    if (isClaudeHumanTurn(value)) {
      const timestamp = toIsoTimestamp(value.timestamp);
      if (timestamp == null) return;
      const sessionId = value.sessionId || "";
      into.turns.push({ source, timestamp, key: `${source}:${sessionId}:${timestamp}` });
      return;
    }

    if (!isClaudeUsageEntry(value)) return;
    const timestamp = toIsoTimestamp(value.timestamp);
    if (timestamp == null) return;

    const usage = value.message.usage;
    const sessionId = value.sessionId || "";
    const requestId = asString(value.requestId);
    const messageId = asString(value.message.id);
    const isSidechain = value.isSidechain === true || value.is_sidechain === true;

    const inputTokens = usage.input_tokens || 0;
    const outputTokens = usage.output_tokens || 0;
    const cacheCreationTokens = usage.cache_creation_input_tokens || 0;
    const cacheCreation1hTokens = Math.min(
      Math.max(asNumber(usage.cache_creation?.ephemeral_1h_input_tokens), 0),
      Math.max(cacheCreationTokens, 0),
    );
    const cacheReadTokens = usage.cache_read_input_tokens || 0;
    const model = value.message.model || "unknown";
    const reportedCostUSD = asNumber(value.costUSD);

    const entry: UsageFact = {
      source,
      timestamp,
      sessionId,
      requestId,
      model,
      inputTokens,
      outputTokens,
      cacheCreationTokens,
      cacheCreation1hTokens,
      cacheReadTokens,
      totalTokens: inputTokens + outputTokens + cacheCreationTokens + cacheReadTokens,
      ...(reportedCostUSD > 0 ? { reportedCostUSD } : {}),
      // Fast mode bills every token of the request at the model's fast rate
      // (2× on current models, 6× on Opus 4.6 / 4.7).
      ...(usage.speed === "fast" ? { pricingTier: "fast" as const } : {}),
    };
    into.rows.push({ entry, messageId, isSidechain });
  }, { accept: mayCarryClaudeUsageOrTurn, parse: parseClaudeRowWithoutContent, start });

  return { scan, tail, endOffset, error };
}

/**
 * Read `file`, resuming from the previous scan when the file only grew. The
 * result is what a from-scratch read would produce; the cache entry is
 * refreshed on the way unless the read failed partway.
 */
async function loadClaudeFile(
  file: string,
  stat: { mtimeMs: number; size: number },
  cache: SourceFileCache<PackedClaudeScan> | undefined,
): Promise<{ scan: ClaudeFileScan; error: Error | null }> {
  const hit = cache?.get(file, stat);
  if (hit != null) return { scan: withTail(unpackClaudeScan(hit), hit.tail), error: null };

  let base: ClaudeFileScan = { rows: [], turns: [] };
  let start = 0;
  const stale = cache?.getStale(file);
  if (
    stale != null &&
    stale.data.offset > 0 &&
    stat.size > stale.stat.size &&
    stale.data.offset <= stat.size &&
    (await readAnchor(file, stale.data.offset)) === stale.data.anchor
  ) {
    base = unpackClaudeScan(stale.data);
    start = stale.data.offset;
  }

  const parsed = await scanClaudeFile(file, start);
  const scan: ClaudeFileScan = start === 0
    ? parsed.scan
    : { rows: base.rows.concat(parsed.scan.rows), turns: base.turns.concat(parsed.scan.turns) };
  if (parsed.error == null) {
    // Never cache a parse that died partway: the cache is keyed on the
    // file's stat, so a truncated scan would outlive the failure that
    // caused it and keep the gap until the file changed again.
    const anchor = await readAnchor(file, parsed.endOffset);
    if (anchor != null) {
      cache?.set(file, stat, packClaudeScan(scan, { offset: parsed.endOffset, anchor }, parsed.tail));
    }
  }
  return { scan: withTail(scan, parsed.tail), error: parsed.error };
}

function withTail(scan: ClaudeFileScan, tail: ClaudeFileScan | undefined): ClaudeFileScan {
  if (tail == null || (tail.rows.length === 0 && tail.turns.length === 0)) return scan;
  return { rows: scan.rows.concat(tail.rows), turns: scan.turns.concat(tail.turns) };
}

function shouldReplaceEntry(candidate: UsageEntry, candidateIsSidechain: boolean, existing: UsageEntry, existingIsSidechain: boolean): boolean {
  if (candidateIsSidechain !== existingIsSidechain) {
    return existingIsSidechain;
  }
  if (candidate.totalTokens !== existing.totalTokens) {
    return candidate.totalTokens > existing.totalTokens;
  }
  return candidate.costUSD > existing.costUSD;
}

export async function collectClaudeUsage(context: CollectorContext): Promise<SourceCollection> {
  const source = "claude";
  const projectDirs = await getClaudeProjectDirs();
  const files = await globFiles(projectDirs, "**/*.jsonl");
  const cache = await context.openScanCache?.<PackedClaudeScan>(source, `parser=${CLAUDE_SCAN_VERSION}`);

  // Cross-file dedup state; replayed records (forks, sidechains) collapse here.
  //
  // One API response is identified by (message ID, request ID). Claude Code
  // writes it once per content block and again in every fork, resume and
  // sidechain replay, so the same pair turns up many times; it is counted
  // once. A sidechain replay can also restate a message under a different
  // request ID — those collapse onto the message too.
  //
  // Each kept entry is "registered" under the pairs that resolve to it. Almost
  // every message has exactly one registration, so that case lives in two flat
  // structures (`firstIndexByMessage`, `firstRequestByIndex`) and only the
  // rare extra registration allocates. Keying a map on a concatenated
  // "message:…:request:…" string per row, as this used to, was the single
  // largest cost of a warm sync on a large history.
  const entries: UsageEntry[] = [];
  const turns: UsageTurn[] = [];
  const sidechainByEntryIndex: boolean[] = [];
  const firstIndexByMessage = new Map<string, number>();
  const firstRequestByIndex: string[] = [];
  const extraByMessage = new Map<string, Array<{ request: string; index: number }>>();
  const anonymousIndex = new Map<string, number>();
  const seenTurns = new Set<string>();

  function findExisting(row: ClaudeUsageRow): number | undefined {
    if (row.messageId == null) return anonymousIndex.get(anonymousRowKey(row.entry));
    const first = firstIndexByMessage.get(row.messageId);
    if (first === undefined) return undefined;
    const request = row.entry.requestId ?? "";
    if (firstRequestByIndex[first] === request) return first;
    const extra = extraByMessage.get(row.messageId);
    if (extra !== undefined) {
      for (const registration of extra) if (registration.request === request) return registration.index;
    }
    // Not this exact response, but the same message: a replay if either side
    // is a sidechain. Registration order is the order the entries were added.
    if (row.isSidechain || sidechainByEntryIndex[first]) return first;
    if (extra !== undefined) {
      for (const registration of extra) {
        if (sidechainByEntryIndex[registration.index]) return registration.index;
      }
    }
    return undefined;
  }

  function register(row: ClaudeUsageRow, index: number, isNewEntry: boolean): void {
    const request = row.entry.requestId ?? "";
    if (isNewEntry) firstRequestByIndex[index] = request;
    if (row.messageId == null) {
      anonymousIndex.set(anonymousRowKey(row.entry), index);
      return;
    }
    const first = firstIndexByMessage.get(row.messageId);
    if (first === undefined) {
      firstIndexByMessage.set(row.messageId, index);
      return;
    }
    if (first === index && firstRequestByIndex[first] === request) return;
    let extra = extraByMessage.get(row.messageId);
    if (extra === undefined) extraByMessage.set(row.messageId, extra = []);
    if (!extra.some((registration) => registration.request === request && registration.index === index)) {
      extra.push({ request, index });
    }
  }

  function mergeRow(row: ClaudeUsageRow, entry: UsageEntry): void {
    const existingIndex = findExisting(row);
    if (existingIndex !== undefined) {
      if (shouldReplaceEntry(entry, row.isSidechain, entries[existingIndex], sidechainByEntryIndex[existingIndex])) {
        entries[existingIndex] = entry;
        sidechainByEntryIndex[existingIndex] = row.isSidechain;
        register(row, existingIndex, false);
      }
      return;
    }

    sidechainByEntryIndex.push(row.isSidechain);
    entries.push(entry);
    register(row, entries.length - 1, true);
  }

  const unreadable: string[] = [];
  const warnings: string[] = [];

  for (const file of files) {
    // Stat before reading: a file that grows mid-read is cached under the
    // older stat and simply re-parses next run. A file that cannot be stat'ed
    // at all is skipped rather than read — the glob returns dangling symlinks
    // (Claude Code deletes a session directory and leaves its
    // `subagents/*.jsonl` links behind) and logs removed since the glob ran,
    // and opening one throws ENOENT out of this collector, which costs every
    // other file's usage too.
    const stat = await statFile(file);
    if (stat == null) {
      unreadable.push(file);
      continue;
    }
    if (isOutsideWindow(context.window, stat)) continue;
    const { scan, error } = await loadClaudeFile(file, stat, cache);
    if (error != null) warnings.push(readFailureWarning(source, file, error));
    await cache?.checkpoint();

    for (const row of scan.rows) mergeRow(row, priceUsageFact(row.entry, context));
    for (const turn of scan.turns) {
      if (seenTurns.has(turn.key)) continue;
      seenTurns.add(turn.key);
      turns.push(turn);
    }
  }

  await cache?.save();
  return {
    source,
    entries,
    turns,
    files: files.length - unreadable.length,
    warnings: [...unreadableFilesWarnings(source, unreadable), ...warnings],
  };
}

export const claudeCollector: AgentSourceCollector = {
  source: "claude",
  label: "Claude",
  collect: collectClaudeUsage,
  async inputs(manifest) {
    for (const dir of await getClaudeProjectDirs()) manifest.tree(dir, /\.jsonl$/i);
  },
};
