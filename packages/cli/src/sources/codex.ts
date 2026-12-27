import { readFile } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import { homedir } from "node:os";
import {
  CODEX_HOME_ENV,
  DEFAULT_CODEX_DIR,
} from "@ccclub/shared";
import type { PricingTier, UsageEntry } from "@ccclub/shared";
import type { AgentSourceCollector, CollectorContext, SourceCollection, UsageFact, UsageTurn } from "./types.js";
import { priceUsageFact } from "./types.js";
import {
  asRecord,
  asString,
  existingDirectories,
  globFiles,
  isOutsideWindow,
  isZstdJsonl,
  parsePathList,
  readAnchor,
  readFailureWarning,
  scanJsonl,
  statFile,
  toIsoTimestamp,
  unreadableFilesWarnings,
} from "./shared.js";
import type { LogWindow } from "./shared.js";

// How Codex usage is counted
// ──────────────────────────
// This follows ccusage's Codex adapter rule for rule, because Codex's rollout
// format keeps moving and ccusage is where those moves get audited first. The
// rules that matter:
//
// • A rollout is `.jsonl`, or `.jsonl.zst` once Codex is done with it. One
//   thread can span several rollout files (`rollout-<time>-<thread>_<rollout>`).
//   Every file counts; nothing is "the" copy of a session.
// • Usage comes from `token_count` events — `last_token_usage` when the
//   cumulative total advanced, else the difference of cumulative totals — and
//   from `token_usage_record` rows that a `compacted` marker names (automatic
//   compaction, which a remote compaction never reports as a token_count).
// • A fork or spawned subagent starts with a copy of its parent's history.
//   The copied leading run is recognized by matching it against the parent's
//   own usage stream, and by the `thread_id` markers Codex 0.152+ stamps on
//   settings and usage-record rows; it is counted once, in the parent.
// • The same request can still reach several files (an archived copy, a fork
//   read without its parent). Identical events — same instant, model and token
//   counts — collapse across files unless they sit at different fork depths,
//   where a fork and its ancestor each really did send that request.

interface RawCodexUsage {
  /** The whole prompt; cached reads and cache writes are subsets of it. */
  input: number;
  cached: number;
  cacheWrite: number;
  /** Completion tokens; already includes reasoning. */
  output: number;
  reasoning: number;
  total: number;
}

interface CodexEvent extends RawCodexUsage {
  /** Canonical ISO timestamp. */
  timestamp: string;
  model: string;
  /** Service tier in force when the request ran, when the rollout recorded one. */
  tier?: PricingTier;
  /** Set on compaction usage taken from a `token_usage_record`. */
  responseId?: string;
  /** Set on a `token_count` that accounted for the usage record just before it. */
  recordResponseId?: string;
}

/** A row that names the thread it belongs to; separates copied history from own. */
interface CodexMarker {
  /** How many events the scan had produced when the marker was read. */
  at: number;
  /** A `token_usage_record` (true) or a `thread_settings_applied` (false). */
  record: boolean;
  threadId?: string;
}

interface CodexTurnMark {
  turn: UsageTurn;
  at: number;
  /** From `task_started` / `turn_started`; otherwise a `user_message` fallback. */
  task: boolean;
}

interface CodexFileScan {
  /** Thread ID from the first row's `session_meta`, when it is one. */
  threadId?: string;
  /** The thread this rollout's leading history was copied from. */
  parentId?: string;
  /** Parent in the fork tree, even when this file is a continuation window. */
  lineageParentId?: string;
  /** Timestamp of the first row: when the fork was made. */
  forkedAtMs?: number;
  /** Spawned as a subagent (never inherits the parent's usage records). */
  spawned: boolean;
  events: CodexEvent[];
  markers: CodexMarker[];
  turns: CodexTurnMark[];
}

// ── Packed cache shape ─────────────────────────────────────────
// Events are nearly all of the cache's bytes, and almost all of that is
// repetition: every event restates its object keys and its model. The cached
// form stores them as parallel columns instead — measured ~4.5x smaller — and
// unpack rebuilds the exact original objects. Timestamps stay ISO strings:
// converting 870k of them through toISOString on every load costs more than
// the bytes save.

const CODEX_TIERS: ReadonlyArray<PricingTier | undefined> = [undefined, "standard", "fast", "flex", "ultrafast"];

/**
 * Everything the scan carries from one row to the next. A rollout that is
 * still being written grows by a few rows between syncs while the file itself
 * runs to hundreds of megabytes; with this saved, the next scan picks up at
 * `offset` instead of re-reading all of it. Plain rollouts only — a
 * compressed one is finished and never changes.
 */
interface CodexResumeState {
  offset: number;
  /** See readAnchor: proves the bytes before `offset` are the ones scanned. */
  anchor: string;
  rowNumber: number;
  previousTotals: RawCodexUsage | null;
  currentModel?: string;
  currentTier?: PricingTier;
  compactedResponseIds: string[];
  pendingRecords: Array<[string, PendingRecord]>;
  emittedResponseIds: string[];
  latestRecordId?: string;
  latestRecordAwaitsSnapshot: boolean;
  seenFallbackTurns: string[];
}

export interface PackedCodexScan extends Omit<CodexFileScan, "events"> {
  resume?: CodexResumeState;
  packedEvents: {
    models: string[];
    timestamp: string[];
    model: number[];
    input: number[];
    cached: number[];
    cacheWrite: number[];
    output: number[];
    reasoning: number[];
    total: number[];
    /** Index into CODEX_TIERS; 0 = the rollout recorded no tier for this event. */
    tier: number[];
    /** Sparse: [event index, response ID]. */
    responseIds: Array<[number, string]>;
    recordResponseIds: Array<[number, string]>;
  };
}

export function packCodexScan(scan: CodexFileScan): PackedCodexScan {
  const cols: PackedCodexScan["packedEvents"] = {
    models: [],
    timestamp: [],
    model: [],
    input: [],
    cached: [],
    cacheWrite: [],
    output: [],
    reasoning: [],
    total: [],
    tier: [],
    responseIds: [],
    recordResponseIds: [],
  };
  const modelIndexByName = new Map<string, number>();
  scan.events.forEach((event, at) => {
    let model = modelIndexByName.get(event.model);
    if (model == null) {
      model = cols.models.length;
      cols.models.push(event.model);
      modelIndexByName.set(event.model, model);
    }
    cols.timestamp.push(event.timestamp);
    cols.model.push(model);
    cols.input.push(event.input);
    cols.cached.push(event.cached);
    cols.cacheWrite.push(event.cacheWrite);
    cols.output.push(event.output);
    cols.reasoning.push(event.reasoning);
    cols.total.push(event.total);
    cols.tier.push(Math.max(CODEX_TIERS.indexOf(event.tier), 0));
    if (event.responseId != null) cols.responseIds.push([at, event.responseId]);
    if (event.recordResponseId != null) cols.recordResponseIds.push([at, event.recordResponseId]);
  });
  const { events: _events, ...rest } = scan;
  return { ...rest, packedEvents: cols };
}

export function unpackCodexScan(packed: PackedCodexScan): CodexFileScan {
  const cols = packed.packedEvents;
  const events: CodexEvent[] = new Array(cols.timestamp.length);
  for (let at = 0; at < events.length; at++) {
    const event: CodexEvent = {
      timestamp: cols.timestamp[at],
      model: cols.models[cols.model[at]],
      input: cols.input[at],
      cached: cols.cached[at],
      cacheWrite: cols.cacheWrite[at],
      output: cols.output[at],
      reasoning: cols.reasoning[at],
      total: cols.total[at],
    };
    const tier = CODEX_TIERS[cols.tier[at]];
    if (tier != null) event.tier = tier;
    events[at] = event;
  }
  for (const [at, id] of cols.responseIds) events[at].responseId = id;
  for (const [at, id] of cols.recordResponseIds) events[at].recordResponseId = id;
  const { packedEvents: _packed, resume: _resume, ...rest } = packed;
  return { ...rest, events };
}

// Part of the per-file scan-cache key. Bump whenever parsing changes so an
// older cached shape is never reused.
// v7 reads compressed rollouts, every window of a multi-file thread, and
// compaction usage; records each event's service tier and cache writes; maps
// the auto-review alias to a model; and replaces the fork heuristics with
// ccusage's replay rules. None of that can be recovered from a v6 cache, so
// there is no import bridge: the first sync after upgrading rescans.
const CODEX_SCAN_VERSION = 7;

/** Codex's spelling of a service tier → ours. Undefined for a name we do not know. */
export function codexServiceTier(name: unknown): PricingTier | undefined {
  switch (typeof name === "string" ? name.trim().toLowerCase() : "") {
    case "priority":
    case "fast":
      return "fast";
    case "flex":
      return "flex";
    case "ultrafast":
      return "ultrafast";
    case "default":
    case "standard":
      return "standard";
    default:
      return undefined;
  }
}

const TOML_STRING_ASSIGNMENT = /^([A-Za-z0-9_.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/;
const TOML_TABLE_HEADER = /^\[\s*([^\]]+?)\s*\]/;

/**
 * The service tier a Codex `config.toml` selects: the top-level
 * `service_tier`, overridden by the `[profiles.<name>]` table the top-level
 * `profile` names. Tiers in profiles that are not selected do not count — a
 * leftover `[profiles.fast]` used to make every request look like fast mode.
 * A deliberately small reader, not a TOML parser: it only needs string
 * assignments, table headers, and to stay out of multi-line strings.
 */
export function codexConfigServiceTier(content: string): PricingTier | undefined {
  let table = "";
  let multiline: string | null = null;
  let topLevelTier: string | undefined;
  let profile: string | undefined;
  const profileTiers = new Map<string, string>();

  for (const rawLine of content.split(/\r?\n/)) {
    if (multiline != null) {
      if (rawLine.includes(multiline)) multiline = null;
      continue;
    }
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const opener = /=\s*("""|''')/.exec(line);
    if (opener != null) {
      // A multi-line string that does not close on its own line.
      if (!line.slice(opener.index + opener[0].length).includes(opener[1])) multiline = opener[1];
      continue;
    }
    const header = TOML_TABLE_HEADER.exec(line);
    if (header != null) {
      table = header[1].trim();
      continue;
    }
    const assignment = TOML_STRING_ASSIGNMENT.exec(line);
    if (assignment == null) continue;
    const key = assignment[1];
    const value = assignment[2] ?? assignment[3] ?? "";
    if (table === "") {
      if (key === "service_tier") topLevelTier = value;
      else if (key === "profile") profile = value;
    } else if (key === "service_tier") {
      const profileTable = /^profiles\.(?:"([^"]+)"|'([^']+)'|(.+))$/.exec(table);
      if (profileTable != null) profileTiers.set(profileTable[1] ?? profileTable[2] ?? profileTable[3], value);
    }
  }

  const selected = profile != null ? profileTiers.get(profile) : undefined;
  return codexServiceTier(selected ?? topLevelTier);
}

// `codex-auto-review` is a routing alias: the rollout never records which
// model actually answered. ccusage prices it on OpenAI's release timeline (the
// model the alias was routed to on that date) and so does this. It used to be
// priced at $0 here.
const AUTO_REVIEW_ALIAS = "codex-auto-review";
const AUTO_REVIEW_TIMELINE: ReadonlyArray<[since: string, model: string]> = [
  ["2026-07-30", "gpt-5.6-luna"],
  ["2026-03-05", "gpt-5.4"],
  ["2026-02-05", "gpt-5.3-codex"],
  ["2025-12-11", "gpt-5.2-codex"],
  ["2025-11-13", "gpt-5.1-codex"],
  ["2025-09-15", "gpt-5-codex"],
];
const FALLBACK_MODEL = "gpt-5";

function resolveCodexModel(model: string, timestamp: string): string {
  if (model !== AUTO_REVIEW_ALIAS) return model;
  const day = timestamp.slice(0, 10);
  return AUTO_REVIEW_TIMELINE.find(([since]) => day >= since)?.[1] ?? FALLBACK_MODEL;
}

interface CodexUsageSource {
  /** One configured CODEX_HOME. Each home prices and dedupes its own rollouts. */
  home: string;
  /** A physical usage directory: live sessions or archived sessions. */
  dir: string;
}

interface CodexUsageFile {
  source: CodexUsageSource;
  /** The path on disk: `….jsonl`, or `….jsonl.zst` once Codex compressed it. */
  file: string;
  /** Path of the rollout relative to its directory, without any `.zst`. */
  relativePath: string;
}

function getCodexHomes(): string[] {
  return parsePathList(process.env[CODEX_HOME_ENV], [join(homedir(), DEFAULT_CODEX_DIR)]);
}

async function getCodexUsageSources(): Promise<CodexUsageSource[]> {
  // Live sessions first: they win when an archive move leaves the same
  // relative path in both directories. Different CODEX_HOMEs stay independent.
  const homes = getCodexHomes();
  const candidates = homes.flatMap((home) => [
    { home, dir: join(home, "sessions") },
    { home, dir: join(home, "archived_sessions") },
  ]);
  const existing = new Set(await existingDirectories(candidates.map(({ dir }) => dir)));
  return candidates.filter(({ dir }) => existing.has(dir));
}

async function getCodexUsageFiles(sources: CodexUsageSource[]): Promise<CodexUsageFile[]> {
  const files: CodexUsageFile[] = [];
  const seenRollouts = new Set<string>();

  for (const source of sources) {
    // Codex compresses a rollout to `.jsonl.zst` once it is done with it —
    // on a long-lived machine that is nine files in ten, and reading only the
    // plain ones silently dropped almost all of a user's Codex history. On
    // resume Codex restores the plain file before deleting the compressed
    // one, so when both exist the plain copy is the live one.
    const [plain, compressed] = await Promise.all([
      globFiles([source.dir], "**/*.jsonl"),
      globFiles([source.dir], "**/*.jsonl.zst"),
    ]);
    const plainPaths = new Set(plain);
    const rollouts = plain.concat(compressed.filter((file) => !plainPaths.has(file.slice(0, -".zst".length))));
    for (const file of rollouts.sort()) {
      const logicalPath = isZstdJsonl(file) ? file.slice(0, -".zst".length) : file;
      const relativePath = relative(source.dir, logicalPath).split(sep).join("/");
      // The same relative path under sessions/ and archived_sessions/ is one
      // rollout caught mid-move; the live copy was listed first and wins.
      const rolloutKey = `${source.home}\0${relativePath}`;
      if (seenRollouts.has(rolloutKey)) continue;
      seenRollouts.add(rolloutKey);
      files.push({ source, file, relativePath });
    }
  }

  return files;
}

/**
 * The tier each Codex home's config selects, for usage whose rollout recorded
 * none (rollouts older than Codex 0.144, headless runs, the turns before the
 * first settings event). Each home prices only its own rollouts.
 */
async function getConfiguredTiers(homes: string[]): Promise<Map<string, PricingTier>> {
  const tiers = new Map<string, PricingTier>();
  await Promise.all(homes.map(async (home) => {
    try {
      const tier = codexConfigServiceTier(await readFile(join(home, "config.toml"), "utf8"));
      if (tier != null) tiers.set(home, tier);
    } catch {
      // Missing or unreadable config means standard pricing.
    }
  }));
  return tiers;
}

function tokenCount(record: Record<string, unknown>, keys: string[]): number {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.trunc(value);
  }
  return 0;
}

function hasTokenCount(record: Record<string, unknown>, keys: string[]): boolean {
  return keys.some((key) => typeof record[key] === "number" && Number.isFinite(record[key]));
}

/** Cached reads and cache writes can never exceed the prompt they are part of. */
function clampUsage(usage: RawCodexUsage): RawCodexUsage {
  const cached = Math.min(usage.cached, usage.input);
  return { ...usage, cached, cacheWrite: Math.min(usage.cacheWrite, usage.input - cached) };
}

function normalizeRawUsage(value: unknown): RawCodexUsage | null {
  const record = asRecord(value);
  if (record == null) return null;
  const input = tokenCount(record, ["input_tokens", "prompt_tokens", "input"]);
  const output = tokenCount(record, ["output_tokens", "completion_tokens", "output"]);
  const total = tokenCount(record, ["total_tokens"]);
  return clampUsage({
    input,
    cached: tokenCount(record, ["cached_input_tokens", "cache_read_input_tokens", "cached_tokens"]),
    cacheWrite: tokenCount(record, ["cache_write_input_tokens", "cache_creation_input_tokens"]),
    output,
    reasoning: tokenCount(record, ["reasoning_output_tokens", "reasoning_tokens"]),
    // OpenAI's output_tokens already contains the reasoning tokens, so a
    // missing (or zero) total is input + output.
    total: total > 0 ? total : input + output,
  });
}

function isUsageRecord(value: unknown): boolean {
  const record = asRecord(value);
  return record != null && hasTokenCount(record, [
    "input_tokens",
    "prompt_tokens",
    "input",
    "output_tokens",
    "completion_tokens",
    "output",
    "total_tokens",
  ]);
}

function sameUsage(a: RawCodexUsage, b: RawCodexUsage): boolean {
  return a.input === b.input &&
    a.cached === b.cached &&
    a.cacheWrite === b.cacheWrite &&
    a.output === b.output &&
    a.reasoning === b.reasoning &&
    a.total === b.total;
}

/** Nothing billable in it. The total alone does not count. */
function isEmptyUsage(usage: RawCodexUsage): boolean {
  return usage.input === 0 && usage.cached === 0 && usage.cacheWrite === 0 &&
    usage.output === 0 && usage.reasoning === 0;
}

function subtractUsage(current: RawCodexUsage, previous: RawCodexUsage | null): RawCodexUsage {
  if (previous == null) return current;
  return clampUsage({
    input: Math.max(current.input - previous.input, 0),
    cached: Math.max(current.cached - previous.cached, 0),
    cacheWrite: Math.max(current.cacheWrite - previous.cacheWrite, 0),
    output: Math.max(current.output - previous.output, 0),
    reasoning: Math.max(current.reasoning - previous.reasoning, 0),
    total: Math.max(current.total - previous.total, 0),
  });
}

function modelFromRecord(record: Record<string, unknown> | null): string | undefined {
  if (record == null) return undefined;
  return asString(record.model) ??
    asString(record.model_name) ??
    asString(asRecord(record.metadata)?.model);
}

function sessionIdForFile(sessionDir: string, file: string): string {
  // Compression does not change which session a rollout is.
  return relative(sessionDir, file).split(sep).join("/").replace(/\.jsonl(?:\.zst)?$/i, "");
}

function timestampMs(value: unknown): number | undefined {
  const iso = toIsoTimestamp(value);
  return iso == null ? undefined : Date.parse(iso);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROLLOUT_NAME = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-(.+)$/;

/**
 * `rollout-<time>-<thread>[_<rollout>]` → the thread and rollout IDs. A thread
 * that outgrew its first file continues in further rollout files that carry
 * both IDs; a file named for one ID is its own first rollout.
 */
function rolloutIdentity(file: string): { thread: string; rollout: string } | null {
  const name = basename(file).replace(/\.jsonl(?:\.zst)?$/i, "");
  const ids = ROLLOUT_NAME.exec(name)?.[1];
  if (ids == null) return null;
  const split = ids.indexOf("_");
  const thread = split === -1 ? ids : ids.slice(0, split);
  const rollout = split === -1 ? ids : ids.slice(split + 1);
  return UUID.test(thread) && UUID.test(rollout) ? { thread, rollout } : null;
}

/** What the first row says about where this rollout came from. */
function sessionMetadata(file: string, firstRow: Record<string, unknown>): Pick<
  CodexFileScan,
  "threadId" | "parentId" | "lineageParentId" | "forkedAtMs" | "spawned"
> {
  const payload = asString(firstRow.type) === "session_meta" ? asRecord(firstRow.payload) : null;
  const spawn = asRecord(asRecord(asRecord(payload?.source)?.subagent)?.thread_spawn);
  // Codex writes the spawning thread under `source.subagent.thread_spawn`; a
  // subagent rollout that only says so at the top level of its metadata is
  // the same thing.
  const spawnParentId = asString(spawn?.parent_thread_id) ??
    (payload?.thread_source === "subagent" ? asString(payload.parent_thread_id) : undefined);
  const threadId = asString(payload?.id);
  const lineageParentId = asString(payload?.forked_from_id) ?? spawnParentId;
  // A continuation window of the same thread (its file names the thread and a
  // different rollout) carries the thread's fork metadata forward but copies
  // no parent history of its own; neither does a rollout with a history base.
  const identity = rolloutIdentity(file);
  const isContinuation = identity != null && identity.thread !== identity.rollout && threadId === identity.thread;
  const parentId = payload?.history_base == null && !isContinuation ? lineageParentId : undefined;
  return {
    threadId,
    parentId,
    lineageParentId,
    forkedAtMs: timestampMs(firstRow.timestamp),
    spawned: spawnParentId != null,
  };
}

// ── Line prefilter ─────────────────────────────────────────────
// A rollout is mostly `response_item` rows — tool calls and their output,
// megabytes at a time — and none of them carries usage. Every Codex row opens
// with a short envelope (`{"timestamp":…,"ordinal":…,"type":…,"payload":{"type":…`),
// so the first few hundred bytes say whether the row is one the scan reads at
// all. Anything whose envelope cannot be made out is parsed, as before.
const CODEX_ENVELOPE_BYTES = 512;
const TOP_LEVEL_TYPE = /"type"\s*:\s*"([a-z_]+)"/;
const EVENT_PAYLOAD_TYPE = /"payload"\s*:\s*\{\s*"type"\s*:\s*"([a-z_]+)"/;
const RELEVANT_RECORD_TYPES = new Set(["session_meta", "turn_context", "token_usage_record", "compacted"]);
const RELEVANT_EVENT_TYPES = new Set([
  "task_started",
  "turn_started",
  "user_message",
  "token_count",
  "thread_settings_applied",
]);

/** @internal Exported for tests. */
export function mayMatterToCodexScan(line: Buffer): boolean {
  const envelope = line.toString("latin1", 0, Math.min(line.length, CODEX_ENVELOPE_BYTES));
  const type = TOP_LEVEL_TYPE.exec(envelope);
  if (type == null) return true;
  const payloadAt = envelope.indexOf('"payload"');
  // A "type" that only shows up inside the payload is not the row's own.
  if (payloadAt !== -1 && type.index > payloadAt) return true;
  if (type[1] !== "event_msg") return RELEVANT_RECORD_TYPES.has(type[1]);
  const event = EVENT_PAYLOAD_TYPE.exec(envelope);
  return event == null ? true : RELEVANT_EVENT_TYPES.has(event[1]);
}

interface PendingRecord {
  event: CodexEvent;
  /** The thread's cumulative usage as of this request, when recorded. */
  threadUsage: RawCodexUsage | null;
}

const NEEDLE_COMPACTED_TYPE = /^\{[^{]*"type"\s*:\s*"compacted"/;
const NEEDLE_COMPACTION_RESPONSE_ID = Buffer.from('"compaction_response_id"');
const COMPACTION_ID_VALUE = /^\s*:\s*"((?:[^"\\]|\\.)*)"/;

/**
 * A `compacted` row without parsing it. The row carries the whole replacement
 * history — megabytes, and more than half the bytes of a long rollout — and
 * the scan wants exactly one short string from it, which Codex writes after
 * the history. Returns undefined for any other row.
 * @internal Exported for tests.
 */
export function parseCompactedRow(line: Buffer): unknown {
  const envelope = line.toString("latin1", 0, Math.min(line.length, CODEX_ENVELOPE_BYTES));
  if (!NEEDLE_COMPACTED_TYPE.test(envelope)) return undefined;
  const key = line.lastIndexOf(NEEDLE_COMPACTION_RESPONSE_ID);
  if (key === -1) return { type: "compacted", payload: {} };
  const after = key + NEEDLE_COMPACTION_RESPONSE_ID.length;
  const value = COMPACTION_ID_VALUE.exec(line.toString("utf8", after, Math.min(line.length, after + 512)));
  // Not a string (null when the compaction was local): no response to match.
  if (value == null) return { type: "compacted", payload: {} };
  let id: unknown;
  try {
    id = JSON.parse(`"${value[1]}"`);
  } catch {
    return undefined;
  }
  return { type: "compacted", payload: { compaction_response_id: id } };
}

async function scanCodexFile(
  file: string,
  physicalSessionId: string,
  resumeFrom?: { base: CodexFileScan; state: CodexResumeState },
): Promise<{ scan: CodexFileScan; resume?: CodexResumeState; error: Error | null }> {
  const source = "codex";
  const scan: CodexFileScan = resumeFrom?.base ?? { spawned: false, events: [], markers: [], turns: [] };
  const from = resumeFrom?.state;
  let rowNumber = from?.rowNumber ?? 0;
  let sawFirstRow = rowNumber > 0;
  let sawUnterminatedRow = false;

  let previousTotals: RawCodexUsage | null = from?.previousTotals ?? null;
  let currentModel: string | undefined = from?.currentModel;
  // The service tier in force, from the latest `thread_settings_applied`.
  let currentTier: PricingTier | undefined = from?.currentTier;

  // Automatic compaction. Its request is written as a `token_usage_record`
  // and only counts once a `compacted` row names the same response — in
  // either order. A local compaction also emits a `token_count` that already
  // covers the request; a remote one does not, which is why records matter.
  const compactedResponseIds = new Set<string>(from?.compactedResponseIds);
  const pendingRecords = new Map<string, PendingRecord>(from?.pendingRecords);
  const emittedResponseIds = new Set<string>(from?.emittedResponseIds);
  let latestRecordId: string | undefined = from?.latestRecordId;
  let latestRecordAwaitsSnapshot = from?.latestRecordAwaitsSnapshot ?? false;

  const seenFallbackTurns = new Set<string>(from?.seenFallbackTurns);

  const { error, endOffset } = await scanJsonl(file, (value, _line, terminated) => {
    if (!terminated) sawUnterminatedRow = true;
    const record = asRecord(value);
    if (record == null) return;
    if (!sawFirstRow) {
      sawFirstRow = true;
      // Only the rollout's very first row describes it. A `session_meta`
      // further down is the parent's, copied in with its history.
      if (rowNumber === 1) Object.assign(scan, sessionMetadata(file, record));
    }

    const type = asString(record.type);
    const payload = asRecord(record.payload);

    if (type === "turn_context") {
      currentModel = modelFromRecord(payload) ?? currentModel;
      return;
    }

    if (type === "compacted") {
      const responseId = asString(payload?.compaction_response_id)?.trim();
      if (!responseId) return;
      compactedResponseIds.add(responseId);
      const pending = pendingRecords.get(responseId);
      if (pending != null && !emittedResponseIds.has(responseId)) {
        pendingRecords.delete(responseId);
        emittedResponseIds.add(responseId);
        scan.events.push(pending.event);
      }
      return;
    }

    if (type === "token_usage_record") {
      scan.markers.push({ at: scan.events.length, record: true, threadId: asString(payload?.thread_id)?.trim() || undefined });
      const responseId = asString(payload?.response_id)?.trim();
      if (payload == null || !responseId || emittedResponseIds.has(responseId)) return;
      const usage = normalizeRawUsage(payload.usage);
      const timestamp = toIsoTimestamp(record.timestamp);
      if (usage == null || !isUsageRecord(payload.usage) || timestamp == null || isEmptyUsage(usage)) return;
      // A record names its own model when it has one; it never changes the
      // model later turns are attributed to.
      const model = resolveCodexModel(modelFromRecord(payload) ?? currentModel ?? FALLBACK_MODEL, timestamp);
      const event: CodexEvent = { timestamp, model, ...usage, responseId };
      if (currentTier != null) event.tier = currentTier;
      latestRecordId = responseId;
      latestRecordAwaitsSnapshot = true;
      if (compactedResponseIds.has(responseId)) {
        emittedResponseIds.add(responseId);
        scan.events.push(event);
      } else if (!pendingRecords.has(responseId)) {
        pendingRecords.set(responseId, {
          event,
          threadUsage: isUsageRecord(payload.thread_token_usage) ? normalizeRawUsage(payload.thread_token_usage) : null,
        });
      }
      return;
    }

    if (type !== "event_msg" || payload == null) return;
    const eventType = payload.type;

    if (eventType === "thread_settings_applied") {
      scan.markers.push({ at: scan.events.length, record: false, threadId: asString(payload.thread_id)?.trim() || undefined });
      if (toIsoTimestamp(record.timestamp) == null) return;
      // Codex 0.144+ records tier changes in the rollout, so a session that
      // switched modes is priced turn by turn instead of by whatever
      // config.toml says today. A settings event without the key leaves the
      // tier alone (auto-review threads emit those); a tier we do not
      // recognize clears it rather than letting a stale one carry on.
      const recorded = asRecord(payload.thread_settings)?.service_tier;
      if (typeof recorded === "string") currentTier = codexServiceTier(recorded);
      return;
    }

    if (eventType === "task_started" || eventType === "turn_started") {
      const timestamp = toIsoTimestamp(payload.started_at ?? record.timestamp);
      if (timestamp == null) return;
      const turnId = asString(payload.turn_id);
      const key = turnId != null
        ? `${source}:${turnId}:${timestamp}`
        : `${source}:${physicalSessionId}:${timestamp}:${String(eventType)}`;
      scan.turns.push({ turn: { source, timestamp, key }, at: scan.events.length, task: true });
      return;
    }

    if (eventType === "user_message") {
      const timestamp = toIsoTimestamp(record.timestamp);
      if (timestamp == null) return;
      const key = `${source}:${physicalSessionId}:${timestamp}:user_message`;
      if (seenFallbackTurns.has(key)) return;
      seenFallbackTurns.add(key);
      scan.turns.push({ turn: { source, timestamp, key }, at: scan.events.length, task: false });
      return;
    }

    if (eventType !== "token_count") return;

    const info = asRecord(payload.info);
    const totalUsage = info != null && isUsageRecord(info.total_token_usage)
      ? normalizeRawUsage(info.total_token_usage)
      : null;
    // A repeated cumulative total is Codex re-emitting the same snapshot.
    const cumulativeAdvanced: boolean = totalUsage == null || previousTotals == null || !sameUsage(previousTotals, totalUsage);
    const lastUsage = cumulativeAdvanced && info != null && isUsageRecord(info.last_token_usage)
      ? normalizeRawUsage(info.last_token_usage)
      : null;
    const delta = lastUsage ?? (totalUsage != null ? subtractUsage(totalUsage, previousTotals) : null);
    // The baseline advances on every valid cumulative total, counted or not.
    if (totalUsage != null) previousTotals = totalUsage;

    let recordAwaitedSnapshot = false;
    if (cumulativeAdvanced) {
      recordAwaitedSnapshot = latestRecordAwaitsSnapshot;
      latestRecordAwaitsSnapshot = false;
    }

    const timestamp = toIsoTimestamp(record.timestamp);
    if (timestamp == null || delta == null || isEmptyUsage(delta)) return;

    // This token_count may be the snapshot that already covers the usage
    // record just before it — then the record must not be added on top.
    let recordResponseId: string | undefined;
    if (cumulativeAdvanced && latestRecordId != null) {
      const pending = pendingRecords.get(latestRecordId);
      if (
        pending != null && (
          sameUsage(pending.event, delta) ||
          (pending.threadUsage != null && totalUsage != null && sameUsage(pending.threadUsage, totalUsage))
        )
      ) {
        if (recordAwaitedSnapshot) recordResponseId = latestRecordId;
        pendingRecords.delete(latestRecordId);
        emittedResponseIds.add(latestRecordId);
      }
    }

    currentModel = modelFromRecord(payload) ?? modelFromRecord(info) ?? currentModel ?? FALLBACK_MODEL;
    const event: CodexEvent = { timestamp, model: resolveCodexModel(currentModel, timestamp), ...delta };
    if (currentTier != null) event.tier = currentTier;
    if (recordResponseId != null) event.recordResponseId = recordResponseId;
    scan.events.push(event);
  }, {
    accept: mayMatterToCodexScan,
    parse: parseCompactedRow,
    onLine: () => { rowNumber++; },
    start: from?.offset,
  });

  // Resumable only when the scan ended cleanly on a row boundary of a plain
  // file. A final row still being written would be counted now and again on
  // resume, so such a scan is cached as a one-off and redone in full.
  let resume: CodexResumeState | undefined;
  if (error == null && !sawUnterminatedRow && !isZstdJsonl(file) && endOffset > 0) {
    const anchor = await readAnchor(file, endOffset);
    if (anchor != null) {
      resume = {
        offset: endOffset,
        anchor,
        rowNumber,
        previousTotals,
        currentModel,
        currentTier,
        compactedResponseIds: Array.from(compactedResponseIds),
        pendingRecords: Array.from(pendingRecords),
        emittedResponseIds: Array.from(emittedResponseIds),
        latestRecordId,
        latestRecordAwaitsSnapshot,
        seenFallbackTurns: Array.from(seenFallbackTurns),
      };
    }
  }
  return { scan, resume, error };
}

// ── Fork replay ────────────────────────────────────────────────

/** Length of the longest prefix of `child` that `parent` ends with. */
function longestParentSuffixPrefix(parent: RawCodexUsage[], child: RawCodexUsage[]): number {
  const pattern = child.slice(0, Math.min(child.length, parent.length));
  if (pattern.length === 0) return 0;
  const failure = new Array<number>(pattern.length).fill(0);
  let matched = 0;
  for (let index = 1; index < pattern.length; index++) {
    while (matched > 0 && !sameUsage(pattern[index], pattern[matched])) matched = failure[matched - 1];
    if (sameUsage(pattern[index], pattern[matched])) matched++;
    failure[index] = matched;
  }
  matched = 0;
  for (let index = parent.length - pattern.length; index < parent.length; index++) {
    while (matched > 0 && !sameUsage(parent[index], pattern[matched])) matched = failure[matched - 1];
    if (sameUsage(parent[index], pattern[matched])) {
      matched++;
      if (matched === pattern.length) return matched;
    }
  }
  return matched;
}

/**
 * How many of the child's leading events are its parent's history: the common
 * prefix of the two streams, or — when the parent was compacted before the
 * fork, so only its tail was copied — the longest child prefix the parent's
 * stream ends with.
 */
function replayedParentLength(parent: RawCodexUsage[], child: RawCodexUsage[]): number {
  let prefix = 0;
  while (prefix < parent.length && prefix < child.length && sameUsage(parent[prefix], child[prefix])) prefix++;
  return Math.max(prefix, longestParentSuffixPrefix(parent, child));
}

/**
 * The events of a forked rollout that are its own, with the copied history
 * removed, plus how far into the event list that history reaches.
 * @internal Exported for tests.
 */
export function ownCodexEvents(
  scan: Pick<CodexFileScan, "threadId" | "spawned" | "events" | "markers">,
  parentUsage: RawCodexUsage[],
): { events: CodexEvent[]; ownFrom: number } {
  const childId = scan.threadId?.trim() || undefined;
  // Where the leading history is settled: at the first usage record that
  // names this thread (or, for a spawned subagent, any record without a
  // thread — spawns never inherit records), else at the end of the file.
  let ownStart: number | undefined;
  let foreignStart: number | undefined;
  let resolveAt = scan.events.length;
  for (const marker of scan.markers) {
    const isOwn = marker.threadId != null && marker.threadId === childId;
    if (isOwn) {
      ownStart ??= marker.at;
      if (marker.record) {
        resolveAt = marker.at;
        break;
      }
      continue;
    }
    if (marker.record && marker.threadId == null && scan.spawned) {
      resolveAt = marker.at;
      break;
    }
    if (marker.threadId != null && childId != null && ownStart === undefined) foreignStart ??= marker.at;
  }

  const windowEnd = ownStart ?? resolveAt;
  // Between the first row naming another thread and the first naming this
  // one, everything is a copy — proven by the markers, parent log or not.
  const copiedFrom = foreignStart !== undefined && ownStart !== undefined ? foreignStart : 0;
  const copiedTo = foreignStart !== undefined && ownStart !== undefined ? ownStart : 0;

  const leading: RawCodexUsage[] = [];
  for (let index = 0; index < windowEnd && leading.length < parentUsage.length; index++) {
    if (scan.events[index].responseId == null) leading.push(scan.events[index]);
  }
  let inherited = replayedParentLength(parentUsage, leading);

  const events: CodexEvent[] = [];
  let ownFrom = 0;
  scan.events.forEach((event, index) => {
    if (index >= resolveAt || event.responseId != null) {
      events.push(event);
    } else if (index < windowEnd && inherited > 0) {
      inherited--;
      ownFrom = index + 1;
    } else if (index >= copiedFrom && index < copiedTo) {
      ownFrom = index + 1;
    } else {
      events.push(event);
    }
  });
  return { events, ownFrom };
}

// ── Cross-file settlement ──────────────────────────────────────

interface Attribution {
  /** Index of the file that holds this copy; the lowest one keeps the credit. */
  file: number;
  event: CodexEvent;
  /** Recorded tier, merged over every copy of the request. */
  tier: PricingTier | undefined;
  /** How many events with this signature the file had seen, this one included. */
  rolloutCount: number;
}

// When copies of one request disagree on the tier, the most specific answer
// wins in this order (ccusage's merge_codex_service_tiers).
const TIER_PRECEDENCE: PricingTier[] = ["standard", "ultrafast", "fast", "flex"];

function mergeTiers(a: PricingTier | undefined, b: PricingTier | undefined): PricingTier | undefined {
  return TIER_PRECEDENCE.find((tier) => a === tier || b === tier);
}

function signatureOf(event: CodexEvent): string {
  return [event.timestamp, event.model, event.input, event.cached, event.cacheWrite, event.output, event.reasoning, event.total].join("|");
}

/**
 * Collapse the events of every rollout into the requests that were actually
 * sent. See the header of this file for the rules.
 * @internal Exported for tests.
 */
export function settleCodexEvents(
  files: Array<{ events: CodexEvent[]; threadId?: string; lineageParentId?: string }>,
): Attribution[] {
  // Compaction usage: one per response ID.
  const responses = new Map<string, Attribution>();
  // Recordless usage: first holder per (signature, occurrence) …
  const usage = new Map<string, Attribution>();
  // … and the same key seen in other files.
  const others = new Map<string, Attribution[]>();
  // Usage a record named: per signature, one per response ID.
  const recorded = new Map<string, Array<{ id: string; attribution: Attribution }>>();

  const parentOfThread = new Map<string, string>();
  files.forEach(({ threadId, lineageParentId }) => {
    if (threadId != null && lineageParentId != null && !parentOfThread.has(threadId)) {
      parentOfThread.set(threadId, lineageParentId);
    }
  });

  files.forEach(({ events }, file) => {
    const occurrences = new Map<string, { total: number; recordless: number }>();
    for (const event of events) {
      const attribution: Attribution = { file, event, tier: event.tier, rolloutCount: 0 };
      if (event.responseId != null) {
        const existing = responses.get(event.responseId);
        if (existing == null) responses.set(event.responseId, attribution);
        else existing.tier = mergeTiers(existing.tier, attribution.tier);
        continue;
      }
      const signature = signatureOf(event);
      let seen = occurrences.get(signature);
      if (seen == null) occurrences.set(signature, seen = { total: 0, recordless: 0 });
      const occurrence = seen.recordless;
      seen.total++;
      attribution.rolloutCount = seen.total;
      if (event.recordResponseId != null) {
        let requests = recorded.get(signature);
        if (requests == null) recorded.set(signature, requests = []);
        const request = requests.find((candidate) => candidate.id === event.recordResponseId);
        if (request == null) {
          requests.push({ id: event.recordResponseId, attribution });
        } else {
          request.attribution.tier = mergeTiers(request.attribution.tier, attribution.tier);
          request.attribution.rolloutCount = Math.max(request.attribution.rolloutCount, attribution.rolloutCount);
        }
        continue;
      }
      seen.recordless++;
      const key = `${signature}#${occurrence}`;
      if (!usage.has(key)) {
        usage.set(key, attribution);
      } else {
        let copies = others.get(key);
        if (copies == null) others.set(key, copies = []);
        copies.push(attribution);
      }
    }
  });

  function ancestors(file: number): string[] {
    const chain: string[] = [];
    let thread = files[file].threadId;
    while (thread != null) {
      const parent = parentOfThread.get(thread);
      if (parent == null || chain.includes(parent)) break;
      chain.push(parent);
      thread = parent;
    }
    return chain;
  }

  /**
   * Fork depth of each file among the files in play: how many of its
   * ancestors are among them. Matches at one depth never descend from one
   * another — they are copies; a fork and its ancestor both sent the request.
   */
  function forkDepths(matched: number[], related: number[]): number[] {
    const threads = new Set<string>();
    for (const file of matched.concat(related)) {
      const thread = files[file].threadId;
      if (thread != null) threads.add(thread);
    }
    return matched.map((file) => ancestors(file).filter((ancestor) => threads.has(ancestor)).length);
  }

  // A recordless occurrence can only be a copy of a named request at the same
  // fork depth: pair those off first.
  const pairingFiles = new Map<string, number[]>();
  for (const [signature, requests] of recorded) {
    const recordless: Array<{ occurrence: number; file: number; rolloutCount: number }> = [];
    for (let occurrence = 0; usage.has(`${signature}#${occurrence}`); occurrence++) {
      const key = `${signature}#${occurrence}`;
      for (const attribution of [usage.get(key)!, ...(others.get(key) ?? [])]) {
        recordless.push({ occurrence, file: attribution.file, rolloutCount: attribution.rolloutCount });
      }
    }
    if (recordless.length === 0) continue;

    const matched = requests.map((request) => request.attribution.file).concat(recordless.map((item) => item.file));
    const depths = forkDepths(matched, []);
    const namedDepths = depths.slice(0, requests.length);
    const recordlessDepths = depths.slice(requests.length);
    const depthOfFile = new Map<number, number>();
    recordless.forEach((item, index) => depthOfFile.set(item.file, recordlessDepths[index]));

    for (const depth of Array.from(new Set(recordlessDepths)).sort((a, b) => a - b)) {
      const named = namedDepths.filter((level) => level === depth).length;
      if (named === 0) continue;
      const atDepth = recordless.filter((_, index) => recordlessDepths[index] === depth);
      const recordlessCount = Math.max(0, ...atDepth.map((item) => item.occurrence + 1));
      const maxInRollout = Math.max(
        0,
        ...requests.filter((_, index) => namedDepths[index] === depth).map((request) => request.attribution.rolloutCount),
        ...atDepth.map((item) => item.rolloutCount),
      );
      const unmatched = Math.max(maxInRollout - named, 0);
      const paired = Math.max(recordlessCount - unmatched, 0);
      const isCopy = (attribution: Attribution): boolean => depthOfFile.get(attribution.file) === depth;
      for (let occurrence = 0; occurrence < paired; occurrence++) {
        const key = `${signature}#${occurrence}`;
        const first = usage.get(key);
        if (first != null && isCopy(first)) usage.delete(key);
        const copies = others.get(key);
        if (copies != null) {
          const kept = copies.filter((attribution) => !isCopy(attribution));
          if (kept.length === 0) others.delete(key);
          else others.set(key, kept);
        }
      }
    }
    pairingFiles.set(signature, matched);
  }

  // What is left under one key in several files: one request per fork depth.
  const settled: Attribution[] = [];
  for (const [key, copies] of others) {
    const first = usage.get(key);
    usage.delete(key);
    const matches = first != null ? [first, ...copies] : copies;
    const related = pairingFiles.get(key.slice(0, key.lastIndexOf("#"))) ?? [];
    const depths = forkDepths(matches.map((attribution) => attribution.file), related);
    const byDepth = new Map<number, Attribution>();
    matches.forEach((attribution, index) => {
      const kept = byDepth.get(depths[index]);
      if (kept == null) {
        byDepth.set(depths[index], attribution);
        return;
      }
      const tier = mergeTiers(kept.tier, attribution.tier);
      if (attribution.file < kept.file) byDepth.set(depths[index], attribution);
      byDepth.get(depths[index])!.tier = tier;
    });
    settled.push(...byDepth.values());
  }

  return [
    ...usage.values(),
    ...settled,
    ...Array.from(recorded.values()).flatMap((requests) => requests.map((request) => request.attribution)),
    ...responses.values(),
  ];
}

interface LoadedCodexScan {
  usageFile: CodexUsageFile;
  scan: CodexFileScan;
}

export async function collectCodexUsage(context: CollectorContext): Promise<SourceCollection> {
  const source = "codex";
  const [usageSources, configuredTiers] = await Promise.all([
    getCodexUsageSources(),
    getConfiguredTiers(getCodexHomes()),
  ]);
  const files = await getCodexUsageFiles(usageSources);
  const cache = await context.openScanCache?.<PackedCodexScan>(source, `parser=${CODEX_SCAN_VERSION}`);

  const loaded: LoadedCodexScan[] = [];
  const unreadable: string[] = [];
  const warnings: string[] = [];
  async function load(usageFile: CodexUsageFile, window?: LogWindow): Promise<void> {
    // A path that cannot be stat'ed is gone (deleted since the glob, or a
    // dangling symlink); reading it would throw ENOENT and cost the whole
    // source, not just this rollout.
    const stat = await statFile(usageFile.file);
    if (stat == null) {
      unreadable.push(usageFile.file);
      return;
    }
    if (isOutsideWindow(window, stat)) return;
    const packed = cache?.get(usageFile.file, stat);
    let scan = packed != null ? unpackCodexScan(packed) : undefined;
    if (scan == null) {
      // A rollout that only grew is resumed where the last scan stopped.
      const stale = cache?.getStale(usageFile.file);
      const state = stale?.data.resume;
      const resumeFrom = stale != null &&
          state != null &&
          stat.size > stale.stat.size &&
          state.offset <= stat.size &&
          (await readAnchor(usageFile.file, state.offset)) === state.anchor
        ? { base: unpackCodexScan(stale.data), state }
        : undefined;
      const scanned = await scanCodexFile(
        usageFile.file,
        sessionIdForFile(usageFile.source.dir, usageFile.file),
        resumeFrom,
      );
      scan = scanned.scan;
      // A partial parse stays out of the cache, which is keyed on this stat:
      // caching it would keep the gap until the file changed again.
      if (scanned.error != null) warnings.push(readFailureWarning(source, usageFile.file, scanned.error));
      else cache?.set(usageFile.file, stat, { ...packCodexScan(scan), resume: scanned.resume });
    }
    await cache?.checkpoint();
    loaded.push({ usageFile, scan });
  }
  for (const usageFile of files) await load(usageFile, context.window);
  if (context.window != null) await loadForkedFrom();

  /**
   * A fork opens with a copy of its parent's history, stamped with the time of
   * the fork, and only the parent's own log tells the copy from new usage. So
   * a window needs the ancestors of what it read, however old they are.
   */
  async function loadForkedFrom(): Promise<void> {
    const byThread = new Map<string, CodexUsageFile[]>();
    for (const usageFile of files) {
      const thread = rolloutIdentity(usageFile.file)?.thread;
      if (thread == null) continue;
      const key = `${usageFile.source.home}\0${thread}`;
      byThread.set(key, [...(byThread.get(key) ?? []), usageFile]);
    }
    const read = new Set(loaded.map((item) => item.usageFile));
    // Grows while it is walked: a parent can be a fork itself.
    for (const { usageFile, scan } of loaded) {
      if (scan.lineageParentId == null) continue;
      for (const parent of byThread.get(`${usageFile.source.home}\0${scan.lineageParentId}`) ?? []) {
        if (read.has(parent)) continue;
        read.add(parent);
        await load(parent);
      }
    }
    // Settlement credits the earliest file, so the order has to be the usual one.
    const order = new Map(files.map((usageFile, index) => [usageFile, index]));
    loaded.sort((a, b) => order.get(a.usageFile)! - order.get(b.usageFile)!);
  }

  // Parent lookup is per CODEX_HOME: the first rollout of the parent thread
  // that is not the child itself.
  const firstRolloutOfThread = new Map<string, LoadedCodexScan[]>();
  for (const item of loaded) {
    if (item.scan.threadId == null) continue;
    const key = `${item.usageFile.source.home}\0${item.scan.threadId}`;
    const rollouts = firstRolloutOfThread.get(key);
    if (rollouts == null) firstRolloutOfThread.set(key, [item]);
    else rollouts.push(item);
  }
  const parentStreams = new Map<LoadedCodexScan, { usage: RawCodexUsage[]; times: number[] }>();
  function parentStream(parent: LoadedCodexScan): { usage: RawCodexUsage[]; times: number[] } {
    let stream = parentStreams.get(parent);
    if (stream == null) {
      const replayable = parent.scan.events.filter((event) => event.responseId == null);
      stream = { usage: replayable, times: replayable.map((event) => Date.parse(event.timestamp)) };
      parentStreams.set(parent, stream);
    }
    return stream;
  }

  const missingParents: string[] = [];
  const turns: UsageTurn[] = [];
  const seenTurns = new Set<string>();
  const own = loaded.map((item) => {
    const { scan, usageFile } = item;
    let events = scan.events;
    let ownFrom = 0;
    if (scan.parentId != null) {
      const parent = firstRolloutOfThread
        .get(`${usageFile.source.home}\0${scan.parentId}`)
        ?.find((candidate) => candidate !== item);
      let parentUsage: RawCodexUsage[] = [];
      if (parent != null) {
        // Only what the parent had sent by the time of the fork can have
        // been copied into it.
        const stream = parentStream(parent);
        const forkedAt = scan.forkedAtMs;
        const cut = forkedAt == null ? -1 : stream.times.findIndex((time) => time > forkedAt);
        parentUsage = cut === -1 ? stream.usage : stream.usage.slice(0, cut);
      }
      ({ events, ownFrom } = ownCodexEvents(scan, parentUsage));
      if (parent == null && events.some((event) => event.responseId == null)) missingParents.push(usageFile.file);
    }

    // Turns before the rollout's own usage begins belong to the history it
    // copied. Real task boundaries are preferred; `user_message` rows are the
    // fallback for rollouts too old to have them.
    const ownTurns = scan.turns.filter((mark) => mark.at >= ownFrom);
    const taskTurns = ownTurns.filter((mark) => mark.task);
    for (const { turn } of taskTurns.length > 0 ? taskTurns : ownTurns) {
      if (seenTurns.has(turn.key)) continue;
      seenTurns.add(turn.key);
      turns.push(turn);
    }
    return { events, threadId: scan.threadId, lineageParentId: scan.lineageParentId };
  });

  if (missingParents.length > 0) {
    warnings.push(
      `Codex: ${missingParents.length} forked session${missingParents.length === 1 ? "" : "s"} could not be matched` +
        ` to a parent rollout (deleted or never synced to this machine), so history copied into` +
        ` ${missingParents.length === 1 ? "it" : "them"} may be counted twice: ${missingParents.slice(0, 3).join(", ")}` +
        `${missingParents.length > 3 ? `, and ${missingParents.length - 3} more` : ""}`,
    );
  }

  const entries: UsageEntry[] = [];
  const countedFiles = new Set<number>();
  // Once per rollout, not once per request: a long history has hundreds of
  // thousands of requests in a few hundred files.
  const sessionIds = loaded.map(({ usageFile }) => sessionIdForFile(usageFile.source.dir, usageFile.file));
  for (const { file, event, tier } of settleCodexEvents(own)) {
    countedFiles.add(file);
    const { usageFile } = loaded[file];
    const cacheReadTokens = event.cached;
    const cacheCreationTokens = event.cacheWrite;
    const inputTokens = Math.max(event.input - cacheReadTokens - cacheCreationTokens, 0);
    const fact: UsageFact = {
      source,
      timestamp: event.timestamp,
      sessionId: sessionIds[file],
      requestId: event.responseId ?? [
        event.timestamp,
        event.model,
        inputTokens,
        cacheReadTokens,
        event.output,
        event.reasoning,
        event.total,
      ].join(":"),
      model: event.model,
      inputTokens,
      outputTokens: event.output,
      cacheCreationTokens,
      cacheReadTokens,
      reasoningTokens: event.reasoning,
      totalTokens: event.total,
    };
    if (tier != null) fact.pricingTier = tier;
    entries.push(priceUsageFact(fact, context, configuredTiers.get(usageFile.source.home)));
  }

  await cache?.save();
  return {
    source,
    entries,
    turns,
    files: countedFiles.size,
    warnings: [...unreadableFilesWarnings(source, unreadable), ...warnings],
  };
}

export const codexCollector: AgentSourceCollector = {
  source: "codex",
  label: "Codex",
  collect: collectCodexUsage,
  async inputs(manifest) {
    for (const { dir } of await getCodexUsageSources()) manifest.tree(dir, /\.jsonl(\.zst)?$/i);
    // Not the file itself: Codex rewrites it for reasons of its own.
    manifest.fact("codex tiers", [...await getConfiguredTiers(getCodexHomes())].sort());
  },
};
