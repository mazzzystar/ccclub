import { createReadStream } from "node:fs";
import { open, stat, readFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve, join } from "node:path";
import type { Transform } from "node:stream";
import * as zlib from "node:zlib";
import { AGENT_LABELS } from "@ccclub/shared";
import type { AgentSource } from "@ccclub/shared";

export function resolveHomePath(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

export function parsePathList(value: string | undefined, fallback: string[]): string[] {
  const raw = value?.trim()
    ? value.split(",").map((p) => p.trim()).filter(Boolean)
    : fallback;
  return Array.from(new Set(raw.map((p) => resolve(resolveHomePath(p)))));
}

export async function statFile(path: string): Promise<{ mtimeMs: number; size: number } | null> {
  try {
    const info = await stat(path);
    return { mtimeMs: info.mtimeMs, size: info.size };
  } catch {
    return null;
  }
}

/**
 * Limits a run to the logs written to since `sinceMs`. A row is logged after
 * the moment it is stamped with, so a file last written before then holds
 * nothing newer; the files that are read are read whole. What comes out is
 * complete from `sinceMs` on and has gaps before it, so the caller must drop
 * everything older.
 */
export interface LogWindow {
  sinceMs: number;
  /** Bytes of log passed over. The collectors add to it. */
  skippedBytes: number;
}

/** Whether to pass over this file, which is then counted as skipped. */
export function isOutsideWindow(window: LogWindow | undefined, stat: { mtimeMs: number; size: number }): boolean {
  if (window == null || stat.mtimeMs >= window.sinceMs) return false;
  window.skippedBytes += stat.size;
  return true;
}

/** How many offending paths one warning names before it just counts the rest. */
const UNREADABLE_SAMPLE = 3;

/**
 * Files a collector globbed but could not stat. The usual cause is a dangling
 * symlink — Claude Code removes a session directory and leaves the
 * `subagents/*.jsonl` links pointing at nothing — or a log rotated away in the
 * moment between the glob and the stat. `globFiles` returns those paths
 * happily, and opening one throws ENOENT; an exception escaping a collector
 * costs the ENTIRE source (collectAllUsageEntries turns it into an empty
 * result), so they are skipped instead. Skipping in silence is how a source
 * loses files with nobody the wiser, hence the warning.
 */
export function unreadableFilesWarnings(source: AgentSource, paths: string[]): string[] {
  if (paths.length === 0) return [];
  const shown = paths.slice(0, UNREADABLE_SAMPLE);
  const rest = paths.length - shown.length;
  return [
    `${AGENT_LABELS[source]}: skipped ${paths.length} unreadable file${paths.length === 1 ? "" : "s"}` +
      ` (deleted, or a symlink pointing at nothing): ${shown.join(", ")}` +
      `${rest > 0 ? `, and ${rest} more` : ""}`,
  ];
}

export async function existingDirectories(paths: string[]): Promise<string[]> {
  const results = await Promise.all(
    paths.map(async (path) => {
      try {
        return (await stat(path)).isDirectory() ? path : null;
      } catch {
        return null;
      }
    }),
  );
  return results.filter((path): path is string => path !== null);
}

export async function globFiles(directories: string[], pattern: string): Promise<string[]> {
  if (directories.length === 0) return [];
  // The heaviest dependency there is, and a sync that finds nothing changed
  // never gets here.
  const { glob } = await import("glob");
  const groups = await Promise.all(
    directories.map((cwd) => glob(pattern, { cwd, absolute: true }).catch(() => [])),
  );
  // Roots nest: with CLAUDE_CONFIG_DIR set, both <dir>/projects and <dir> are
  // offered as roots, so `**/*.jsonl` matches every log twice and the whole
  // corpus is read, parsed and cached twice. Dedup collapses the two matches
  // to one absolute path — dedup downstream already made the second pass
  // produce nothing but cost.
  return Array.from(new Set(groups.flat())).sort();
}

export async function readJsonFile(file: string): Promise<unknown | null> {
  try {
    return JSON.parse(await readFile(file, "utf-8")) as unknown;
  } catch {
    return null;
  }
}

/**
 * Stream one JSONL log, handing every parsable row to `onValue`. Answers the
 * error that ended the read early, or null for a clean pass to EOF — it never
 * throws, because one unreadable file must not cost a source every OTHER
 * file's usage, which is exactly what the source-level catch in
 * collectAllUsageEntries does with an escaping exception.
 *
 * Reads fail for ordinary reasons: the log is deleted between the stat and the
 * read (Claude Code prunes session directories while it works), a directory
 * carries a `.jsonl` name (EISDIR, and the glob returns it), or the file is
 * simply not readable (EACCES). Each yields the rows read so far plus an error
 * for the caller to surface as a warning.
 */
export async function readJsonlFile(
  file: string,
  onValue: (value: unknown, line: string) => void | Promise<void>,
): Promise<Error | null> {
  return (await scanJsonl(file, onValue)).error;
}

export interface JsonlScanOptions {
  /**
   * Decides from the raw bytes whether a line is worth decoding at all.
   * Agent logs are mostly payload — in a Claude Code transcript roughly nine
   * bytes in ten are tool output and request snapshots that carry no usage —
   * and `JSON.parse` on those bytes was the entire cost of a cold scan.
   * Returning false skips the UTF-8 decode and the parse. The buffer is only
   * valid for the duration of the call.
   */
  accept?: (line: Buffer) => boolean;
  /** Told about every non-empty line, accepted or not, before `accept` runs. */
  onLine?: () => void;
  /**
   * A cheaper way to get at an accepted line's value than decoding and parsing
   * all of it. Return undefined to fall back to the full parse. The buffer is
   * only valid for the duration of the call.
   */
  parse?: (line: Buffer) => unknown;
  /**
   * Byte offset to start from (plain files only). Lets a collector resume an
   * append-only log where its last scan stopped instead of re-reading it.
   */
  start?: number;
}

export interface JsonlScanResult {
  /** The error that ended the read early, or null for a clean pass to EOF. */
  error: Error | null;
  /**
   * Byte offset just past the last newline-terminated line. A writer that is
   * mid-line leaves an unterminated tail after it; that tail is still handed
   * to `onValue` (with `terminated: false`) so a log without a final newline
   * loses nothing, but a resumed scan has to start here, not at EOF.
   * Meaningless for compressed files.
   */
  endOffset: number;
}

const NEWLINE = 0x0a;
const CARRIAGE_RETURN = 0x0d;
const READ_CHUNK_BYTES = 4 * 1024 * 1024;

/** True for a Zstandard-compressed JSONL log (`*.jsonl.zst`). */
export function isZstdJsonl(file: string): boolean {
  return file.endsWith(".jsonl.zst");
}

type ZstdFactory = (options?: { chunkSize?: number }) => Transform;

// node:zlib gained Zstandard in 22.15 / 23.8. Older runtimes still in the
// supported range fall back to a bundled pure-JS decoder — several times
// slower, but Codex compresses every rollout it is done with, so not reading
// them at all silently loses most of a Codex user's history.
async function decompressZstd(file: string): Promise<AsyncIterable<Buffer>> {
  const native = (zlib as unknown as { createZstdDecompress?: ZstdFactory }).createZstdDecompress;
  const input = createReadStream(file, { highWaterMark: 1024 * 1024 });
  if (typeof native === "function" && process.env.CCCLUB_FORCE_JS_ZSTD !== "1") {
    // Large output chunks: the default 16 KiB splits nearly every row of an
    // agent log across two chunks, and each split row has to be stitched
    // back together before it can be read.
    const decoder = native({ chunkSize: READ_CHUNK_BYTES });
    // pipe() does not forward errors: a read failure has to end the decoder,
    // or the consumer waits forever on a stream that will never finish.
    input.on("error", (error) => decoder.destroy(error));
    return input.pipe(decoder) as AsyncIterable<Buffer>;
  }
  const { Decompress } = await import("fzstd");
  return (async function* () {
    let pending: Buffer[] = [];
    const decoder = new Decompress((data) => {
      pending.push(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
    });
    try {
      for await (const chunk of input as AsyncIterable<Buffer>) {
        decoder.push(chunk);
        const ready = pending;
        pending = [];
        yield* ready;
      }
      decoder.push(new Uint8Array(0), true);
      yield* pending;
    } finally {
      input.destroy();
    }
  })();
}

/**
 * Read one JSONL log line by line. Plain logs are read in large chunks
 * straight into a reusable buffer and split on the newline byte; `.jsonl.zst`
 * logs are decompressed on the way. Like {@link readJsonlFile} it never
 * throws — whatever ended the read early comes back in `error`, alongside
 * everything read up to that point.
 */
export async function scanJsonl(
  file: string,
  onValue: (value: unknown, line: string, terminated: boolean) => void | Promise<void>,
  options: JsonlScanOptions = {},
): Promise<JsonlScanResult> {
  const { accept, onLine, parse } = options;
  const start = Math.max(options.start ?? 0, 0);
  // Pieces of a line that straddles a chunk boundary, copied out of the
  // reusable read buffer before the next read overwrites it.
  let carry: Buffer[] = [];
  let carryBytes = 0;
  let consumed = start;
  let endOffset = start;

  // Deliberately not async: almost every line is skipped or handled
  // synchronously, and an await per line is millions of needless microtasks
  // on a large corpus. Only a collector callback that really returns a
  // promise is awaited.
  function handleLine(line: Buffer, terminated: boolean): void | Promise<void> {
    let end = line.length;
    if (end > 0 && line[end - 1] === CARRIAGE_RETURN) end--;
    if (end === 0) return;
    const body = end === line.length ? line : line.subarray(0, end);
    onLine?.();
    if (accept != null && !accept(body)) return;
    let text = "";
    let value: unknown;
    try {
      if (parse != null) value = parse(body);
      if (value === undefined) {
        text = body.toString("utf8");
        value = JSON.parse(text) as unknown;
      }
    } catch {
      // Malformed row (these are local tool logs and can be partially
      // written), blank padding, or a line past V8's string ceiling.
      return;
    }
    try {
      const pending = onValue(value, text, terminated);
      // A row the collector cannot digest costs that row, not the file.
      if (pending != null) return pending.catch(() => {});
    } catch {
      // Same, for a synchronous throw.
    }
  }

  // `reused` says the caller will overwrite the chunk's memory on its next
  // read, so a row's unfinished tail has to be copied out of it first.
  async function feed(chunk: Buffer, reused: boolean): Promise<void> {
    let pos = 0;
    for (;;) {
      const newline = chunk.indexOf(NEWLINE, pos);
      if (newline === -1) break;
      if (carryBytes > 0) {
        carry.push(chunk.subarray(pos, newline));
        const line = Buffer.concat(carry, carryBytes + newline - pos);
        carry = [];
        carryBytes = 0;
        const pending = handleLine(line, true);
        if (pending != null) await pending;
      } else {
        const pending = handleLine(chunk.subarray(pos, newline), true);
        if (pending != null) await pending;
      }
      pos = newline + 1;
      endOffset = consumed + pos;
    }
    if (pos < chunk.length) {
      const tail = chunk.subarray(pos);
      carry.push(reused ? Buffer.from(tail) : tail);
      carryBytes += chunk.length - pos;
    }
    consumed += chunk.length;
  }

  let handle: FileHandle | undefined;
  try {
    if (isZstdJsonl(file)) {
      for await (const chunk of await decompressZstd(file)) await feed(chunk, false);
    } else {
      handle = await open(file, "r");
      const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
      let position = start;
      for (;;) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
        if (bytesRead === 0) break;
        position += bytesRead;
        await feed(bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead), true);
      }
    }
    if (carryBytes > 0) {
      const pending = handleLine(Buffer.concat(carry, carryBytes), false);
      if (pending != null) await pending;
    }
    return { error: null, endOffset };
  } catch (error) {
    return { error: error instanceof Error ? error : new Error(String(error)), endOffset };
  } finally {
    await handle?.close().catch(() => {});
  }
}

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const OPEN_BRACKET = 0x5b;
const CLOSE_BRACKET = 0x5d;

/**
 * Index of the `]` that closes the JSON array opening at `open` (which must
 * hold `[`), or -1 when the line ends first. Brackets inside strings do not
 * count. The scan hops from string to string with the native byte search
 * instead of walking every byte, so megabytes of text inside the array cost
 * about as much as finding its quotes.
 */
export function jsonArrayEnd(line: Buffer, open: number): number {
  let depth = 0;
  let pos = open;
  const length = line.length;
  while (pos < length) {
    let quote = line.indexOf(QUOTE, pos);
    if (quote === -1) quote = length;
    for (let i = pos; i < quote; i++) {
      const byte = line[i];
      if (byte === OPEN_BRACKET) depth++;
      else if (byte === CLOSE_BRACKET && --depth === 0) return i;
    }
    if (quote === length) return -1;
    // Skip the string: its end is the next quote not preceded by an odd run
    // of backslashes.
    let close = quote;
    for (;;) {
      close = line.indexOf(QUOTE, close + 1);
      if (close === -1) return -1;
      let backslashes = 0;
      while (line[close - 1 - backslashes] === BACKSLASH) backslashes++;
      if ((backslashes & 1) === 0) break;
    }
    pos = close + 1;
  }
  return -1;
}

const ANCHOR_BYTES = 64;

/**
 * Hex of the (up to) 64 bytes that end at `offset` — a fingerprint of where a
 * scan stopped. An append-only log still has those exact bytes there the next
 * time; a file that was rewritten does not, and is then read from the start.
 * "" for offset 0, null when the bytes cannot be read.
 */
export async function readAnchor(file: string, offset: number): Promise<string | null> {
  if (offset <= 0) return "";
  let handle: FileHandle | undefined;
  try {
    handle = await open(file, "r");
    const length = Math.min(ANCHOR_BYTES, offset);
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buffer, 0, length, offset - length);
    return bytesRead === length ? buffer.toString("hex") : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * Whether `needle` occurs in `line`. A named helper so prefilters read as
 * intent; Buffer#includes is a native memmem and runs at several GB/s.
 */
export function lineHas(line: Buffer, needle: Buffer): boolean {
  return line.includes(needle);
}

const READ_FAILURE = "could not finish reading";

/**
 * A file that existed at stat time and still could not be read through. The
 * rows collected before the failure are kept — half a log beats none — so the
 * warning says the file may be short rather than missing.
 */
export function readFailureWarning(source: AgentSource, path: string, error: Error): string {
  return `${AGENT_LABELS[source]}: ${READ_FAILURE} ${path} (${error.message}); its usage may be incomplete`;
}

/** Unlike the other warnings, one the next run may not have to repeat. */
export function isReadFailure(warning: string): boolean {
  return warning.includes(READ_FAILURE);
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function asNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

// The canonical ISO form Date#toISOString emits while the year fits four
// digits: exactly `YYYY-MM-DDTHH:mm:ss.sssZ`, 24 characters, fixed width.
const MIN_CANONICAL_MS = -62_167_219_200_000; // 0000-01-01T00:00:00.000Z
const MAX_CANONICAL_MS = 253_402_300_799_999; // 9999-12-31T23:59:59.999Z

/**
 * Every entry and turn timestamp the CLI produces is minted here, and the
 * sorts downstream lean on that: fixed-width canonical ISO strings compare
 * lexically exactly the way they compare chronologically. Outside the
 * four-digit-year range Date switches to its extended form
 * (`+055840-11-08T22:13:20.000Z`), whose leading `+` sorts before every real
 * timestamp — one such value would reorder the whole corpus around it. A log
 * carrying microseconds where milliseconds were expected is enough to mint
 * one, so those values are rejected at the source instead of being left to
 * corrupt the ordering of everything else.
 */
function canonicalIso(ms: number): string | null {
  return ms >= MIN_CANONICAL_MS && ms <= MAX_CANONICAL_MS ? new Date(ms).toISOString() : null;
}

/**
 * Chronological order for anything carrying a timestamp minted by
 * `toIsoTimestamp`. Canonical ISO is fixed-width, so lexical order is
 * chronological order, and skipping the date parse is worth roughly an order
 * of magnitude: 401 ms to sort a 320k-entry corpus becomes 35 ms.
 */
export function byTimestamp(a: { timestamp: string }, b: { timestamp: string }): number {
  return a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0;
}

// Already in canonical form, for a date every month has. Agent logs write
// exactly this, and recognizing it skips a Date round trip per record. Days
// 29–31 take the slow path so an impossible date ("02-30") is still judged by
// Date rather than waved through.
const CANONICAL_ISO = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|1\d|2[0-8])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{3}Z$/;

export function toIsoTimestamp(value: unknown): string | null {
  if (typeof value === "string") {
    if (value.length === 24 && CANONICAL_ISO.test(value)) return value;
    // NaN fails both comparisons, so an unparsable date returns null.
    return canonicalIso(new Date(value).getTime());
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    return canonicalIso(value < 10_000_000_000 ? value * 1000 : value);
  }

  return null;
}
