import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CCCLUB_CONFIG_DIR } from "@ccclub/shared";
import { appendCappedLog, atomicWriteFile } from "./fs-utils.js";

// Background syncs run with --silent and exit 0 whatever happens, so a machine
// whose uploads were refused looked exactly like one whose owner had stopped
// coding, to the group and to the owner. This file is where a sync leaves how
// its upload went; `ccclub` reads it back and says so once it matters.

/** Past this without a successful sync, `ccclub` mentions it. */
export const SYNC_OVERDUE_MS = 24 * 60 * 60 * 1000;

/** The server answered, and the answer was no. */
export class UploadRejectedError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "UploadRejectedError";
  }
}

export interface UploadFailure {
  /** One line, no advice: it goes into a log and into other sentences. */
  reason: string;
  /** Present when the server refused the upload, absent when it never got there. */
  status?: number;
}

export interface UploadState {
  /**
   * When everything this machine had to say was last known to be on the
   * server. A sync that found nothing new to send counts, or an idle machine
   * would look broken.
   */
  lastSuccessAt?: number;
  /** Consecutive failed syncs; 0 once one succeeds. */
  failures: number;
  /** When the current run of failures began. */
  since?: number;
  /** The most recent failure. Kept after a recovery, as history. */
  lastFailure?: UploadFailure & { at: number };
}

export function getUploadStatePath(): string {
  return join(homedir(), CCCLUB_CONFIG_DIR, "upload-state.json");
}

/** Digest and time of the last upload that was actually sent; see isRepeatUpload. */
export function getLastUploadPath(): string {
  return join(homedir(), CCCLUB_CONFIG_DIR, "last-upload.json");
}

function readJson(path: string): Record<string, unknown> {
  try {
    const value = JSON.parse(readFileSync(path, "utf-8")) as unknown;
    return value != null && typeof value === "object" ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function asTime(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** A missing or malformed file reads as "nothing known". */
export function readUploadState(path = getUploadStatePath(), lastUploadPath = getLastUploadPath()): UploadState {
  const raw = readJson(path);
  const failure = raw.lastFailure as Partial<NonNullable<UploadState["lastFailure"]>> | null | undefined;
  const failedAt = asTime(failure?.at);
  return {
    // 0.10.0 recorded the uploads it sent but not this file, so the first run
    // after an upgrade still knows when the machine last got through.
    lastSuccessAt: asTime(raw.lastSuccessAt) ?? asTime(readJson(lastUploadPath).at),
    failures: typeof raw.failures === "number" && Number.isInteger(raw.failures) && raw.failures > 0 ? raw.failures : 0,
    since: asTime(raw.since),
    lastFailure: failedAt != null && typeof failure?.reason === "string"
      ? {
          at: failedAt,
          reason: failure.reason,
          ...(typeof failure.status === "number" ? { status: failure.status } : {}),
        }
      : undefined,
  };
}

/** Reduce whatever a sync threw to one plain line. */
export function describeUploadFailure(err: unknown): UploadFailure {
  if (err instanceof UploadRejectedError) {
    return { status: err.status, reason: oneLine(`HTTP ${err.status} ${err.message}`) };
  }
  if (!(err instanceof Error)) return { reason: oneLine(String(err)) };
  if (err.name === "TimeoutError" || err.name === "AbortError") return { reason: "request timed out" };
  // Node wraps network errors as TypeError("fetch failed") with the real one
  // in .cause. Not formatFetchError: its hints are laid out for a terminal.
  const cause = err.cause as { code?: unknown; message?: unknown } | undefined;
  const detail = typeof cause?.code === "string" ? cause.code
    : typeof cause?.message === "string" ? cause.message
    : err.message;
  return { reason: oneLine(detail) };
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 160);
}

/**
 * Keep the outcome of one sync, and say so in sync.log when a run of failures
 * starts, changes cause, or ends. As with recordLimitsOutcome, transitions and
 * not attempts: an offline laptop must not write a line every five minutes
 * all night. Never throws.
 */
export async function recordUploadOutcome(
  failure: UploadFailure | null,
  options: { statePath?: string; logPath?: string; now?: number } = {},
): Promise<void> {
  const statePath = options.statePath ?? getUploadStatePath();
  const logPath = options.logPath ?? join(homedir(), CCCLUB_CONFIG_DIR, "sync.log");
  const now = options.now ?? Date.now();
  const previous = readUploadState(statePath);

  let next: UploadState;
  let line: string | null = null;
  if (failure == null) {
    next = { lastSuccessAt: now, failures: 0, lastFailure: previous.lastFailure };
    if (previous.failures > 0) {
      const minutes = previous.since != null ? Math.max(0, Math.round((now - previous.since) / 60_000)) : null;
      line = `upload: recovered after ${previous.failures} failed attempt${previous.failures === 1 ? "" : "s"}` +
        (minutes != null ? ` over ${minutes} min` : "");
    }
  } else {
    next = {
      lastSuccessAt: previous.lastSuccessAt,
      failures: previous.failures + 1,
      since: previous.failures > 0 && previous.since != null ? previous.since : now,
      lastFailure: { at: now, ...failure },
    };
    if (previous.failures === 0 || previous.lastFailure?.reason !== failure.reason) line = `upload: ${failure.reason}`;
  }

  try {
    await atomicWriteFile(statePath, JSON.stringify(next));
  } catch {
    // Unwritable: the log line below is still worth trying.
  }
  if (line != null) await appendCappedLog(logPath, `${new Date(now).toISOString()} ${line}\n`);
}

/** "5m", "3h", "2d": how long ago, for one-line messages. */
export function formatAge(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

/** What went wrong in words, and the command that addresses it if one is known to. */
export function explainUploadFailure(failure: UploadFailure | undefined): { why: string; fix?: string } {
  if (failure == null) return { why: "nothing has been uploaded since" };
  // Only the server's own refusal; `ccclub init` cannot help against a proxy's.
  if (failure.status === 401 && failure.reason.endsWith(" invalid token")) return { why: "the server does not recognize this identity", fix: "ccclub init" };
  if (failure.status === 409) return { why: "this version is too old", fix: "npm i -g ccclub@latest" };
  return { why: `upload failed (${failure.reason})` };
}

/**
 * The line `ccclub` prints when this machine's numbers are out of date, or
 * null while there is nothing to say. `justFailed` is a sync the command
 * itself tried a moment ago: worth mentioning however recent the last success.
 */
export function syncNotice(
  state: UploadState,
  now: number,
  justFailed?: UploadFailure,
): { text: string; fix: string } | null {
  // A machine that never got through counts from its first failed attempt.
  const reference = state.lastSuccessAt ?? state.since;
  const overdue = reference != null && now - reference > SYNC_OVERDUE_MS;
  if (!overdue && justFailed == null) return null;

  const failure = justFailed ?? (state.failures > 0 ? state.lastFailure : undefined);
  const { why, fix } = explainUploadFailure(failure);
  const when = state.lastSuccessAt != null ? `Last synced ${formatAge(now - state.lastSuccessAt)} ago` : "Not synced yet";
  return { text: `${when}: ${why}.`, fix: fix ?? "ccclub doctor" };
}
