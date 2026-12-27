import { createHash } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import chalk from "chalk";
import {
  reportConfigError,
  requireConfig,
  loadConfig,
  getLastSyncPath,
  getLastSyncTimePath,
  getSyncVersionPath,
  getSyncedUserPath,
} from "../config.js";
import type { CliConfig } from "../config.js";
import { collectUsageEntries } from "../collector.js";
import { getEffectiveSources, inputListerFor, resolveCollectSources } from "../sources/index.js";
import type { SourceCollection } from "../sources/index.js";
import type { LogWindow } from "../sources/shared.js";
import { aggregateToBlocks } from "../aggregator.js";
import { loadPricing, refreshPricingCache } from "../pricing.js";
import { refreshRankCache } from "../statusline.js";
import { createScanCacheFactory } from "../scan-cache.js";
import type { FileStat, ScanCacheFactory, SourceFileCache } from "../scan-cache.js";
import { AGENT_LABELS, AGENT_SOURCES, CCCLUB_CONFIG_DIR, pricingFingerprint } from "@ccclub/shared";
import type { AgentSource, SyncRequest, SyncResponse, UsageBlock } from "@ccclub/shared";
import { formatFetchError } from "../fetch-error.js";
import { recordLimitsOutcome, refreshUsageLimits } from "../usage-limits.js";
import { acquireSyncLock } from "../sync-lock.js";
import { installHook, isHookInstalled, newerPinnedHookVersion, yieldHookToOlderPin } from "../hook.js";
import { installHeartbeat, isHeartbeatInstalled, newerPinnedHeartbeatVersion } from "../heartbeat.js";
import { pinNotice } from "../pin-version.js";
import { installRuntime, pruneRuntimes } from "../runtime.js";
import { getCurrentVersion } from "../version.js";
import { maybeAutoEnableStatusline } from "../statusline-install.js";
import { appendCappedLog } from "../fs-utils.js";
import { digestInputs, nothingChanged, rememberInputs } from "../idle.js";
import {
  UploadRejectedError,
  describeUploadFailure,
  getLastUploadPath,
  recordUploadOutcome,
} from "../upload-state.js";
import type { UploadFailure } from "../upload-state.js";
import { clientHeader } from "../client-header.js";

// Bump this when the block format or accounting semantics change. It forces a
// one-time source replacement so corrected parsing can also delete obsolete
// historical blocks. Newly supported sources do NOT need a bump:
// filterBlocksToSync already uploads their full history.
// 20: Codex reads compressed and multi-file rollouts and compaction usage
// (most of a heavy user's Codex history was missing before), service tiers are
// priced per request, unknown models cost $0, and long-context rates follow
// each provider's own threshold.
const SYNC_FORMAT_VERSION = 20;

function getLastSyncBySourcePath(): string {
  return join(homedir(), CCCLUB_CONFIG_DIR, "last-sync-sources.json");
}

function getSyncLogPath(): string {
  return join(homedir(), CCCLUB_CONFIG_DIR, "sync.log");
}

/**
 * The Stop hook and the LaunchAgent both sync with --silent, which drops every
 * collector warning and exits 0. That is how two dangling symlinks under
 * ~/.claude/projects hid fifteen hours of unuploaded usage: the Claude source
 * came back empty, the single warning that said so was never printed, and
 * nothing recorded that the run had a complaint at all. Silent runs now leave
 * their warnings in ~/.ccclub/sync.log, one timestamped line each, so the next
 * time a source quietly drops there is something to read.
 */
async function logSilentWarnings(warnings: string[]): Promise<void> {
  const stamp = new Date().toISOString();
  await appendCappedLog(getSyncLogPath(), warnings.map((warning) => `${stamp} ${warning}\n`).join(""));
}

/**
 * Fingerprint of the prices behind the last upload — only the models this
 * machine's own usage names (see pricingFingerprint). Kept apart from the
 * `synced-pricing-version` file older CLIs wrote a whole-table version into,
 * so a pinned older CLI and this one never undo each other's marker.
 */
function getSyncedPricingFingerprintPath(): string {
  return join(homedir(), CCCLUB_CONFIG_DIR, "synced-pricing-fingerprint");
}

export function needsPricingResync(hasSyncedUsage: boolean, storedVersion: string | null, currentVersion: string): boolean {
  return hasSyncedUsage && storedVersion !== currentVersion;
}

// An identical upload is skipped locally, but never for longer than this: a
// real request now and then lets the server's copy heal if it ever diverged
// (another machine on the same account, a restored backup).
const UPLOAD_REASSERT_MS = 60 * 60 * 1000;

/**
 * What an upload says, reduced to a digest. The heartbeat syncs every five
 * minutes whether or not anyone coded, and the newest block of every source
 * is always at or above its watermark — so an idle machine re-sent the same
 * blocks 288 times a day, each one costing the server two KV reads and a
 * parse of the user's whole history to conclude that nothing changed. The
 * machine that produced the payload is the cheapest place to notice that.
 * Exported for tests.
 */
export function uploadDigest(body: SyncRequest, account: { apiUrl: string; token: string }): string {
  const snapshot = body.usageSnapshot;
  return createHash("sha256")
    .update(JSON.stringify([
      account.apiUrl,
      account.token,
      body.syncFormatVersion,
      body.trackedSources,
      body.replaceSources ?? [],
      // The same two readings the server compares; snapshotAt is a clock.
      snapshot ? [snapshot.fiveHour, snapshot.sevenDay] : null,
      body.blocks,
    ]))
    .digest("hex");
}

interface LastUpload {
  digest?: unknown;
  at?: unknown;
}

/** Null when there is no record of one: whatever there is to send gets sent. */
async function readLastUpload(): Promise<LastUpload | null> {
  try {
    return JSON.parse(await readFile(getLastUploadPath(), "utf-8")) as LastUpload;
  } catch {
    return null;
  }
}

function isUploadRecent(last: LastUpload | null, nowMs: number): boolean {
  return typeof last?.at === "number" && nowMs >= last.at && nowMs - last.at < UPLOAD_REASSERT_MS;
}

/** Whether this exact upload already reached the server recently enough. Exported for tests. */
export function isRepeatUpload(
  last: LastUpload | null,
  digest: string,
  nowMs: number,
): boolean {
  return last?.digest === digest && isUploadRecent(last, nowMs);
}

/** The server has this format, from this user. */
async function markSynced(config: CliConfig): Promise<void> {
  if (config.userId) await writeFile(getSyncedUserPath(), config.userId);
  await writeFile(getSyncVersionPath(), String(SYNC_FORMAT_VERSION));
}

/** A machine that has not recorded a user yet was synced by an older CLI: as this one. */
function isSyncedAsAnotherUser(config: Pick<CliConfig, "userId">): boolean {
  try {
    return readFileSync(getSyncedUserPath(), "utf-8").trim() !== config.userId;
  } catch {
    return false;
  }
}

export function needsFullSync(config: Pick<CliConfig, "userId">): boolean {
  if (isSyncedAsAnotherUser(config)) return true;
  const path = getSyncVersionPath();
  if (!existsSync(path)) return true;
  try {
    return needsSyncFormatUpgrade(readFileSync(path, "utf-8").trim(), SYNC_FORMAT_VERSION);
  } catch { return true; }
}

export function needsSyncFormatUpgrade(stored: string, current: number): boolean {
  const parsed = Number(stored);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return true;
  // A newer client may already have upgraded this machine. Never let an older
  // binary interpret that forward version as a reason to replace history.
  return parsed < current;
}

// Throttle interval for silent (hook-triggered) syncs: 5 minutes.
// scripts/sync.sh applies the same rule first, without starting Node.
const THROTTLE_MS = 5 * 60 * 1000;

export async function syncCommand(options: { silent?: boolean; full?: boolean }): Promise<void> {
  // When called silently (from hook), skip if last sync was < 5 minutes ago
  const timePath = getLastSyncTimePath();
  const throttled = Boolean(options.silent) && !options.full;
  if (throttled && existsSync(timePath)) {
    try {
      const ts = parseInt(readFileSync(timePath, "utf-8").trim(), 10);
      const age = Date.now() - ts;
      // Not when the stamp is in the future: the clock was set back, and that
      // must not stop every sync until it has caught up again.
      if (age >= 0 && age < THROTTLE_MS) return;
    } catch { /* proceed with sync */ }
  }

  try {
    const outcome = await doSync(options.full || false, options.silent);
    // Stamp after the fact, and only for a run that actually held the lock. A
    // run that found it held did no work, and stamping for it would silence
    // the next five minutes of hook syncs on the strength of somebody else's
    // — the exact way a woken machine used to stay stale for hours. Guarding
    // against concurrent invocations is the lock's job, not this stamp's.
    if (throttled && outcome === "synced") {
      try { writeFileSync(timePath, String(Date.now())); } catch { /* dir may not exist yet */ }
    }
    // Only for a sync somebody typed: Claude Code shows a failing Stop hook as
    // an error in the user's session, and launchd logs one every five minutes.
    if (!options.silent && outcome === "failed") process.exitCode = 1;
  } catch (err) {
    if (options.silent) {
      // If sync failed, clear throttle so next Stop event retries sooner
      try { writeFileSync(timePath, "0"); } catch { /* ignore */ }
      return;
    }
    if (reportConfigError(err)) return;
    // It never got as far as the upload, which reports its own failures.
    console.error(chalk.red(`Sync failed: ${formatFetchError(err)}`));
    process.exitCode = 1;
  }
}

/**
 * "synced" means this process held the sync lock and ran the sync through —
 * warnings, an empty upload and a server-side no-op all count. "skipped" means
 * it never got that far: no config, auto-sync turned off, or another process
 * was already syncing. "failed" has been reported to the user; a silent sync
 * throws instead.
 */
export type SyncOutcome = "synced" | "skipped" | "failed";

export async function doSync(firstSync = false, silent = false): Promise<SyncOutcome> {
  const config = silent ? await loadConfig() : await requireConfig();
  if (!config) return "skipped"; // Not initialized — nothing to sync
  // After `ccclub uninstall`, a hook an open Claude Code session still holds
  // can get here. A sync the user typed still runs, but installs nothing.
  const autoSync = config.autoSync !== false;
  if (silent && !autoSync) return "skipped";

  const lock = await acquireSyncLock();
  if (lock == null) {
    if (!silent) console.log(chalk.dim("  Sync already running; skipping duplicate."));
    return "skipped";
  }

  try {
    if (autoSync) await repairAutoSync(silent);
    return (await performSync(config, firstSync, silent)) ? "failed" : "synced";
  } finally {
    await lock.release();
  }
}

/** Put back, or bring to this version, whatever should be syncing on its own. */
async function repairAutoSync(silent: boolean): Promise<void> {
  // The user went back to an older version; this run is the last from here.
  if (silent && await yieldHookToOlderPin()) return;

  const version = getCurrentVersion();
  const pinnedAhead = newerPinnedHeartbeatVersion(version) ?? newerPinnedHookVersion(version);
  // Every time, not just when an entrypoint changes: this is what records a
  // Node that moved, and brings back a copy that somebody deleted.
  if (pinnedAhead == null) await installRuntime();

  // Running a newer CLI once must also pin background entrypoints to that
  // exact package version instead of resolving a globally installed binary.
  // Inside the lock: hook and heartbeat syncs run concurrently, and this is
  // a read-modify-write of ~/.claude/settings.json — unserialized, two
  // writers could drop each other's (or the user's) unrelated changes.
  await Promise.all([
    isHookInstalled() ? Promise.resolve(true) : installHook(),
    isHeartbeatInstalled() ? Promise.resolve(true) : installHeartbeat(),
  ]);
  if (pinnedAhead == null) await pruneRuntimes();

  // Refusing to re-pin is the right call but a silent one: say so once, so
  // an older binary running here does not look like it simply lost.
  if (!silent) {
    const notice = pinNotice(pinnedAhead, version);
    if (notice) console.log(chalk.dim(`  ${notice}`));
  }

  // Statusline setup converges here too. Its original enable had exactly
  // one shot — first init/join, and only if `npm install -g` succeeded that
  // day — so a machine that missed it stayed without a statusline forever.
  // The throttle keeps the `npm list -g` probe to once a day; every other
  // outcome short-circuits on local file reads.
  await maybeAutoEnableStatusline({ retryThrottleMs: 24 * 60 * 60 * 1000 });
}

/**
 * Forget what this machine has uploaded. A new identity starts with nothing
 * on the server, so markers left by an earlier one would make every later
 * sync hold back the history from before them.
 */
export async function forgetSyncState(): Promise<void> {
  for (const path of [getSyncVersionPath(), getLastSyncBySourcePath(), getLastSyncPath()]) {
    await rm(path, { force: true });
  }
}

/** The recent part of this machine's usage, read without the rest. */
export interface RecentUsage {
  blocks: UsageBlock[];
  /** Bytes of older log this did not read. */
  olderBytes: number;
  /** Whether Claude Code has left any logs here, of whatever age. */
  usesClaudeCode: boolean;
}

/**
 * Read only what a board starting at `sinceMs` can show. Leaves no trace but
 * scan cache shards, which the full scan then does not have to read again.
 */
export async function collectRecentUsage(config: CliConfig, sinceMs: number): Promise<RecentUsage> {
  const window: LogWindow = { sinceMs, skippedBytes: 0 };
  const since = new Date(sinceMs).toISOString();
  const collectSources = resolveCollectSources(config);
  const { calculateCost } = await loadPricing();
  const { entries, humanTurns, sources } = await collectUsageEntries({
    sources: collectSources,
    calculateCost,
    openScanCache: createScanCacheFactory(undefined, { partial: true }),
    window,
    // The same limit for the sources that are asked over the network.
    lastSyncBySource: Object.fromEntries(collectSources.map((source) => [source, since])),
  });
  return {
    blocks: aggregateToBlocks(entries, humanTurns).filter((block) => block.blockStart >= since),
    olderBytes: window.skippedBytes,
    usesClaudeCode: sources.some((source) => source.source === "claude" && source.files > 0),
  };
}

/**
 * Put recent blocks on the server ahead of a full sync. Records nothing about
 * it: no watermark, no format version. Until a full sync has gone through,
 * this machine looks like one that never synced, so whichever sync comes next
 * (the one that follows, or the background one if this process is killed)
 * uploads everything and replaces what was sent here.
 */
export async function uploadRecentUsage(config: CliConfig, blocks: UsageBlock[]): Promise<void> {
  await postSync(config, {
    blocks,
    trackedSources: getEffectiveSources(config),
    syncFormatVersion: SYNC_FORMAT_VERSION,
  });
}

async function postSync(config: CliConfig, body: SyncRequest): Promise<SyncResponse> {
  const res = await fetch(`${config.apiUrl}/api/sync`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.token}`,
      ...clientHeader(),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({ error: res.statusText }));
    throw new UploadRejectedError(res.status, (errBody as { error?: string }).error ?? res.statusText);
  }
  return (await res.json()) as SyncResponse;
}

/** What a full sync shows while it works through a history too long to wait for. */
export interface Backfill {
  /** Files last written before this are the history; newer ones were already read. */
  sinceMs: number;
  totalBytes: number;
  /** Second line: what happens if the user leaves now. */
  note: string;
}

const GIGABYTE = 1024 ** 3;

/** Exported for tests. */
export function backfillText(doneBytes: number, backfill: Backfill): string {
  const total = backfill.totalBytes / GIGABYTE;
  const done = Math.min(doneBytes, backfill.totalBytes) / GIGABYTE;
  return `Reading the rest of your history: ${done.toFixed(1)} of ${total.toFixed(1)} GB\n  ${backfill.note}`;
}

/** Tell `onFile` about every log file once its contents are known, cached or freshly read. */
function observeScan(open: ScanCacheFactory, onFile: (stat: FileStat) => void): ScanCacheFactory {
  return async <T>(...args: Parameters<ScanCacheFactory>): Promise<SourceFileCache<T>> => {
    const cache = (await open(...args)) as SourceFileCache<T>;
    return {
      ...cache,
      get(file, stat) {
        const hit = cache.get(file, stat);
        if (hit !== undefined) onFile(stat);
        return hit;
      },
      set(file, stat, data) {
        cache.set(file, stat, data);
        onFile(stat);
      },
    };
  };
}

/**
 * Scan and upload; the caller holds the sync lock. Answers why the upload
 * failed, or null when the server has what this machine has. Throws that
 * failure instead when silent.
 */
export async function performSync(
  config: CliConfig,
  firstSync = false,
  silent = false,
  backfill?: Backfill,
): Promise<UploadFailure | null> {
  // Refresh the pricing cache in the background (no-op if under 24h old).
  // Cost calculation below uses the table already on disk; a fresh table
  // takes effect on the next sync. refreshPricingCache never throws.
  const pricingRefresh = refreshPricingCache(config.apiUrl);

  // Auto full-sync when block format version changes (e.g. chatCount added)
  if (!firstSync && needsFullSync(config)) {
    firstSync = true;
  }

  const log = silent ? () => {} : console.log;
  // Loaded only when there is somebody to look at it: most syncs run silently,
  // every five minutes, and this is a good part of what they would load.
  const spinner = silent ? null : (await import("../spinner.js")).startSpinner(backfill ? backfillText(0, backfill) : "Collecting usage data...");
  let openScanCache = createScanCacheFactory();
  if (spinner && backfill) {
    let doneBytes = 0;
    openScanCache = observeScan(openScanCache, (stat) => {
      if (stat.mtimeMs >= backfill.sinceMs) return;
      doneBytes += stat.size;
      spinner.text = backfillText(doneBytes, backfill);
    });
  }

  // Reporting trackedSources lets the server prune non-coding sources that
  // 0.6.0/0.6.1 uploaded; CCCLUB_SOURCES stays a per-run collection filter
  // and never affects it. Opt-in sources the user enabled belong in here too,
  // or the server's merge semantics would see this machine as no longer
  // tracking a source it is actively uploading.
  const trackedSources = getEffectiveSources(config);
  const collectSources = resolveCollectSources(config);

  // Before anything in it is read, prices included.
  const inputs = await digestInputs(config, { collected: collectSources, tracked: trackedSources }, inputListerFor);
  /** Set once a scan has seen everything there was; the next one can then be skipped. */
  let remember: (() => Promise<void>) | null = null;

  // Every way out of the block below without an exception leaves the server
  // holding what this machine has, the skipped uploads included. The one
  // exception is a run that found no usage at all: it asked the server
  // nothing. The LaunchAgent does not see CLAUDE_CONFIG_DIR, so on some
  // machines that is every run of it, in between hook syncs that fail.
  let failure: UploadFailure | null = null;
  let foundUsage = true;
  try {
    const lastSyncPath = getLastSyncPath();
    const pricingFingerprintPath = getSyncedPricingFingerprintPath();
    let syncedPricingFingerprint: string | null = null;
    try {
      syncedPricingFingerprint = (await readFile(pricingFingerprintPath, "utf-8")).trim() || null;
    } catch {
      // Existing users do one full, cached-token reprice after this upgrade.
    }

    let lastSyncBySource: Partial<Record<AgentSource, string>> = {};
    const hasSourceState = existsSync(getLastSyncBySourcePath());
    if (hasSourceState) {
      try {
        lastSyncBySource = JSON.parse(await readFile(getLastSyncBySourcePath(), "utf-8")) as Partial<Record<AgentSource, string>>;
      } catch {
        lastSyncBySource = {};
      }
    }

    // Before the scan, not alongside it. The two used to run in parallel, but
    // the scan blocks the event loop in stretches (1.8s of a 14s run measured;
    // on a loaded machine that same run takes minutes) and the limits request's
    // abort timer lives on that loop — so it fired on a request that had long
    // been answered, and the sync carried on with the stale cache. The request
    // is ~1s, and usually not made at all: the cache is rarely five minutes old.
    const limits = await refreshUsageLimits().catch(() => null);
    if (limits != null) await recordLimitsOutcome(limits);
    const usageSnapshot = limits?.snapshot ?? null;

    // Only in the background. Somebody who types `ccclub sync` may be doing it
    // because they do not believe the numbers.
    if (silent && !firstSync && nothingChanged(inputs, usageSnapshot) && isUploadRecent(await readLastUpload(), Date.now())) {
      // Other members may have moved even though this machine did not.
      await refreshRankCache(config);
      return null;
    }

    const { calculateCost, table: pricingTable } = await loadPricing();
    const { entries, humanTurns, sources, warnings, incomplete } = await collectUsageEntries({
      sources: collectSources,
      calculateCost,
      openScanCache,
      // API-backed sources narrow their query to what is new. A full sync
      // withholds the watermarks so they refetch everything — which is also
      // what makes clearing a source's marker a working repair.
      lastSyncBySource: firstSync ? undefined : lastSyncBySource,
    });
    if (!incomplete) remember = () => rememberInputs(inputs, usageSnapshot);
    // Before any early return below: a run with nothing to upload is exactly
    // the run whose warnings explain why.
    if ((silent || backfill) && warnings.length > 0) await logSilentWarnings(warnings);

    // A price that applies to THIS user's usage changed since the last
    // upload: history has to be re-sent at the new price. The feed changes
    // most days, nearly always for models this user has never called, and
    // comparing whole-table versions turned every such change into a full
    // re-upload by every machine. The scan above already repriced everything
    // from cached token counts, so knowing costs one pass over the model names.
    const pricingVersion = pricingFingerprint(pricingTable, new Set(entries.map((entry) => entry.model)));
    const repriced = !firstSync &&
      needsPricingResync(existsSync(lastSyncPath), syncedPricingFingerprint, pricingVersion);
    // A source read from its logs was read whole, so it can be re-sent and
    // replaced. An API-backed source on an ordinary sync fetched only its
    // recent window: replacing the server's copy with that would delete the
    // rest, and its costs are the provider's own, not the table's, anyway.
    const wholeSources = new Set(
      sources.filter((source) => !source.incremental).map((source) => source.source),
    );

    const populatedSources = sources.filter((source) => source.entries.length > 0);
    const replaceSources = firstSync || repriced
      ? sources.filter((source) => source.files > 0 && wholeSources.has(source.source)).map((source) => source.source)
      : [];
    const activeSources = populatedSources.map((source) => AGENT_LABELS[source.source]);
    if (spinner && !backfill) spinner.text = `Found ${entries.length} entries${activeSources.length > 0 ? ` from ${activeSources.join(", ")}` : ""}`;

    if (entries.length === 0 && replaceSources.length === 0) {
      foundUsage = false;
      if (spinner) spinner.warn("No usage data found for supported coding agents");
      if (!silent && warnings.length > 0) {
        for (const warning of warnings) log(chalk.dim(`  ${warning}`));
      }
      return null;
    }

    const allBlocks = aggregateToBlocks(entries, humanTurns);

    // Filter to blocks since last sync
    let lastSync: string | null = null;
    if (existsSync(lastSyncPath)) {
      lastSync = (await readFile(lastSyncPath, "utf-8")).trim() || null;
    }

    const blocksToSync = repriced
      ? filterBlocksToSync(allBlocks, { lastSync, lastSyncBySource, hasSourceState, firstSync, wholeSources })
      : filterBlocksToSync(allBlocks, { lastSync, lastSyncBySource, hasSourceState, firstSync });
    const nextLastSyncBySource = { ...lastSyncBySource };
    for (const source of replaceSources) delete nextLastSyncBySource[source];
    advanceSourceWatermarks(nextLastSyncBySource, allBlocks, sources);

    if (blocksToSync.length === 0 && replaceSources.length === 0) {
      if (spinner) spinner.succeed("Already up to date");
      // Merge instead of overwrite: a CCCLUB_SOURCES-filtered run must not
      // erase the sync markers of sources it did not collect.
      await writeFile(getLastSyncBySourcePath(), JSON.stringify(nextLastSyncBySource, null, 2));
      await markSynced(config);
      await writeFile(pricingFingerprintPath, pricingVersion);
      // Even with no new blocks, upload usage snapshot so others see fresh data
      if (usageSnapshot) {
        fetch(`${config.apiUrl}/api/usage`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.token}`, ...clientHeader() },
          body: JSON.stringify({ usageSnapshot }),
          signal: AbortSignal.timeout(8_000),
        }).catch(() => {});
      }
      await refreshRankCache(config);
      return null;
    }

    if (spinner && !backfill) spinner.text = `Uploading ${blocksToSync.length} blocks...`;

    const syncBody: SyncRequest = {
      blocks: blocksToSync,
      trackedSources,
      syncFormatVersion: SYNC_FORMAT_VERSION,
    };
    // A parser correction can make an old block disappear completely. Merging
    // by block key cannot delete that stale block, so full syncs replace every
    // source for which local log files were successfully scanned, even when
    // the corrected source now has zero billable entries.
    if (replaceSources.length > 0) syncBody.replaceSources = replaceSources;
    if (usageSnapshot) syncBody.usageSnapshot = usageSnapshot;

    // Nothing in this upload that the server does not already have from us.
    const digest = uploadDigest(syncBody, config);
    if (!firstSync && isRepeatUpload(await readLastUpload(), digest, Date.now())) {
      if (spinner) spinner.succeed("Already up to date");
      await writeFile(getLastSyncBySourcePath(), JSON.stringify(nextLastSyncBySource, null, 2));
      await markSynced(config);
      await writeFile(pricingFingerprintPath, pricingVersion);
      // Other members may have moved even though this machine did not.
      await refreshRankCache(config);
      if (!silent && warnings.length > 0) {
        for (const warning of warnings) log(chalk.dim(`  ${warning}`));
      }
      return null;
    }

    const data = await postSync(config, syncBody);

    // Save last sync timestamp and format version
    const latest = blocksToSync.at(-1);
    if (latest != null) await writeFile(lastSyncPath, latest.blockStart);
    await writeFile(getLastSyncBySourcePath(), JSON.stringify(nextLastSyncBySource, null, 2));
    await markSynced(config);
    await writeFile(pricingFingerprintPath, pricingVersion);
    await writeFile(getLastSyncTimePath(), String(Date.now()));
    // Remember what the NEXT run will want to send if nothing changes — not
    // what this one sent. With the watermarks just advanced, that is the
    // newest block of each source and no replacement; it is the payload an
    // idle heartbeat rebuilds every five minutes, and the one worth
    // recognizing.
    const idleBody: SyncRequest = {
      blocks: filterBlocksToSync(allBlocks, {
        lastSync: latest?.blockStart ?? lastSync,
        lastSyncBySource: nextLastSyncBySource,
        hasSourceState: true,
        firstSync: false,
      }),
      trackedSources,
      syncFormatVersion: SYNC_FORMAT_VERSION,
    };
    if (usageSnapshot) idleBody.usageSnapshot = usageSnapshot;
    await writeFile(getLastUploadPath(), JSON.stringify({ digest: uploadDigest(idleBody, config), at: Date.now() }));

    // The upload just changed today's numbers — refresh the statusline cache.
    await refreshRankCache(config);

    const totalTokens = blocksToSync.reduce((s, b) => s + b.totalTokens, 0);
    const totalCost = blocksToSync.reduce((s, b) => s + b.costUSD, 0);

    if (spinner && backfill) {
      spinner.stop();
    } else if (spinner) {
      spinner.succeed(`Synced ${data.synced} blocks`);
      log(chalk.dim(`  Tokens: ${totalTokens.toLocaleString()}  Cost: $${totalCost.toFixed(4)}`));
      if (warnings.length > 0) {
        for (const warning of warnings) log(chalk.dim(`  ${warning}`));
      }
    }
  } catch (err) {
    failure = describeUploadFailure(err);
    if (spinner) {
      spinner.fail(err instanceof UploadRejectedError ? `Sync failed: ${err.message}` : `Sync error: ${formatFetchError(err)}`);
    }
    if (silent) throw err; // Re-throw so hook caller can reset throttle
  } finally {
    if (foundUsage) {
      await recordUploadOutcome(failure);
      if (failure == null) await remember?.();
    }
    await pricingRefresh;
  }
  return failure;
}

/**
 * Which blocks to upload. Incremental per source; a source with no sync
 * marker yet (newly supported by the CLI, or a tool the user just started
 * using) uploads its FULL history — falling back to the global cutoff would
 * silently skip everything older than the user's latest activity.
 * Exported for tests.
 */
export function filterBlocksToSync(
  allBlocks: UsageBlock[],
  state: {
    lastSync: string | null;
    lastSyncBySource: Partial<Record<AgentSource, string>>;
    hasSourceState: boolean;
    firstSync: boolean;
    /**
     * Sources to upload in full regardless of their watermark — the ones a
     * price change has to re-send. Others stay incremental.
     */
    wholeSources?: ReadonlySet<AgentSource>;
  },
): UsageBlock[] {
  if (!state.lastSync || state.firstSync) return allBlocks;
  const globalCutoff = new Date(state.lastSync).getTime();

  return allBlocks.filter((block) => {
    const source = block.source ?? "claude";
    if (state.wholeSources?.has(source)) return true;
    const sourceLastSync = state.lastSyncBySource[source];
    if (sourceLastSync == null) {
      // Pre-source-tracking installs have no marker file at all; keep the old
      // global-cutoff behavior for them instead of a surprise full upload.
      return state.hasSourceState ? true : new Date(block.blockStart).getTime() >= globalCutoff;
    }
    return new Date(block.blockStart).getTime() >= new Date(sourceLastSync).getTime();
  });
}

function getLatestBlockStartBySource(blocks: UsageBlock[]): Partial<Record<AgentSource, string>> {
  const latest: Partial<Record<AgentSource, string>> = {};
  for (const block of blocks) {
    const source = block.source ?? "claude";
    if (!AGENT_SOURCES.includes(source)) continue;
    if (latest[source] == null || block.blockStart > latest[source]) {
      latest[source] = block.blockStart;
    }
  }
  return latest;
}

/**
 * Move each source's watermark up to its newest block — except for a source
 * whose collector only got through part of its window. filterBlocksToSync
 * never looks below a watermark again, so advancing past a truncated read
 * would strand the blocks that read never reached, permanently. Holding the
 * marker makes the next run ask for the same window; blocks key on
 * source+blockStart and Cursor events on request id, so the repeat is free.
 *
 * A truncated run with NO previous marker (first sync, or a repaired one) has
 * nothing to hold: it advances anyway, or every later sync replays the same
 * fifty pages forever without ever reaching further back.
 * Exported for tests.
 */
export function advanceSourceWatermarks(
  markers: Partial<Record<AgentSource, string>>,
  allBlocks: UsageBlock[],
  collections: Array<Pick<SourceCollection, "source" | "truncated">>,
): Partial<Record<AgentSource, string>> {
  const truncated = new Set(
    collections.filter((collection) => collection.truncated).map((collection) => collection.source),
  );
  for (const [source, blockStart] of Object.entries(getLatestBlockStartBySource(allBlocks)) as Array<[AgentSource, string]>) {
    if (truncated.has(source) && markers[source] != null) continue;
    markers[source] = blockStart;
  }
  return markers;
}
