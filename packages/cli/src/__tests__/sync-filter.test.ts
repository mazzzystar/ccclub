import { describe, it, expect } from "vitest";
import {
  filterBlocksToSync,
  isRepeatUpload,
  needsPricingResync,
  needsSyncFormatUpgrade,
  uploadDigest,
} from "../commands/sync.js";
import type { UsageBlock } from "@ccclub/shared";

const block = (source: UsageBlock["source"], blockStart: string): UsageBlock => ({
  source,
  blockStart,
  blockEnd: blockStart,
  inputTokens: 1,
  outputTokens: 1,
  cacheCreationTokens: 0,
  cacheReadTokens: 0,
  totalTokens: 2,
  costUSD: 0.1,
  models: ["m"],
  entryCount: 1,
});

const OLD = "2026-01-01T00:00:00.000Z";
const CUTOFF = "2026-06-01T00:00:00.000Z";
const NEW = "2026-07-01T00:00:00.000Z";

describe("filterBlocksToSync", () => {
  it("uploads the full history of a source with no sync marker yet", () => {
    // A newly supported source (or a tool the user just started using) must
    // not lose its history to the global cutoff.
    const blocks = [block("claude", OLD), block("claude", NEW), block("amp", OLD)];
    const result = filterBlocksToSync(blocks, {
      lastSync: CUTOFF,
      lastSyncBySource: { claude: CUTOFF },
      hasSourceState: true,
      firstSync: false,
    });
    expect(result).toEqual([block("claude", NEW), block("amp", OLD)]);
  });

  it("filters incrementally per source when markers exist", () => {
    const blocks = [block("codex", OLD), block("codex", NEW)];
    const result = filterBlocksToSync(blocks, {
      lastSync: CUTOFF,
      lastSyncBySource: { codex: CUTOFF },
      hasSourceState: true,
      firstSync: false,
    });
    expect(result).toEqual([block("codex", NEW)]);
  });

  it("keeps the global cutoff for installs that predate per-source markers", () => {
    const blocks = [block("codex", OLD), block("codex", NEW)];
    const result = filterBlocksToSync(blocks, {
      lastSync: CUTOFF,
      lastSyncBySource: {},
      hasSourceState: false,
      firstSync: false,
    });
    expect(result).toEqual([block("codex", NEW)]);
  });

  it("uploads everything on first or forced syncs", () => {
    const blocks = [block("claude", OLD)];
    expect(filterBlocksToSync(blocks, { lastSync: CUTOFF, lastSyncBySource: {}, hasSourceState: true, firstSync: true })).toEqual(blocks);
    expect(filterBlocksToSync(blocks, { lastSync: null, lastSyncBySource: {}, hasSourceState: false, firstSync: false })).toEqual(blocks);
  });

  it("treats sourceless legacy blocks as claude", () => {
    const legacy = block(undefined, NEW);
    const result = filterBlocksToSync([legacy, block(undefined, OLD)], {
      lastSync: CUTOFF,
      lastSyncBySource: { claude: CUTOFF },
      hasSourceState: true,
      firstSync: false,
    });
    expect(result).toEqual([legacy]);
  });
});

describe("filterBlocksToSync on a price change", () => {
  it("re-sends the whole history of log-scanned sources and leaves API-backed ones incremental", () => {
    const blocks = [
      block("claude", OLD),
      block("claude", NEW),
      block("codex", OLD),
      block("cursor", OLD),
      block("cursor", NEW),
    ];
    const result = filterBlocksToSync(blocks, {
      lastSync: CUTOFF,
      lastSyncBySource: { claude: CUTOFF, codex: CUTOFF, cursor: CUTOFF },
      hasSourceState: true,
      firstSync: false,
      // Cursor only fetched its recent window this run; its old blocks on the
      // server are all there is, and its costs are Cursor's own anyway.
      wholeSources: new Set(["claude", "codex"]),
    });
    expect(result).toEqual([
      block("claude", OLD),
      block("claude", NEW),
      block("codex", OLD),
      block("cursor", NEW),
    ]);
  });
});

describe("uploadDigest / isRepeatUpload", () => {
  const account = { apiUrl: "https://ccclub.test", token: "t0ken" };
  const body = (overrides: Record<string, unknown> = {}) => ({
    blocks: [block("claude", NEW)],
    trackedSources: ["claude" as const, "codex" as const],
    syncFormatVersion: 20,
    usageSnapshot: { fiveHour: 12, sevenDay: 40, snapshotAt: "2026-07-01T00:00:00.000Z" },
    ...overrides,
  });

  it("is the same for the same upload, whatever the snapshot's clock says", () => {
    const later = body({ usageSnapshot: { fiveHour: 12, sevenDay: 40, snapshotAt: "2026-07-01T00:05:00.000Z" } });
    expect(uploadDigest(body(), account)).toBe(uploadDigest(later, account));
  });

  it("changes with anything the server would store differently", () => {
    const base = uploadDigest(body(), account);
    expect(uploadDigest(body({ blocks: [{ ...block("claude", NEW), costUSD: 0.2 }] }), account)).not.toBe(base);
    expect(uploadDigest(body({ blocks: [block("claude", NEW), block("codex", NEW)] }), account)).not.toBe(base);
    expect(uploadDigest(body({ usageSnapshot: { fiveHour: 13, sevenDay: 40, snapshotAt: "x" } }), account)).not.toBe(base);
    expect(uploadDigest(body({ replaceSources: ["claude"] }), account)).not.toBe(base);
    expect(uploadDigest(body({ syncFormatVersion: 21 }), account)).not.toBe(base);
    expect(uploadDigest(body({ trackedSources: ["claude"] }), account)).not.toBe(base);
    // Another account, or another server, has never seen this upload.
    expect(uploadDigest(body(), { ...account, token: "other" })).not.toBe(base);
    expect(uploadDigest(body(), { ...account, apiUrl: "https://staging.test" })).not.toBe(base);
  });

  it("skips an identical upload, but re-asserts it within the hour", () => {
    const now = 1_800_000_000_000;
    expect(isRepeatUpload({ digest: "d", at: now - 5 * 60_000 }, "d", now)).toBe(true);
    expect(isRepeatUpload({ digest: "d", at: now - 61 * 60_000 }, "d", now)).toBe(false);
    expect(isRepeatUpload({ digest: "other", at: now - 60_000 }, "d", now)).toBe(false);
    expect(isRepeatUpload(null, "d", now)).toBe(false);
    // A clock that went backwards, or a mangled marker, never suppresses one.
    expect(isRepeatUpload({ digest: "d", at: now + 60_000 }, "d", now)).toBe(false);
    expect(isRepeatUpload({ digest: "d", at: "yesterday" }, "d", now)).toBe(false);
  });
});

describe("needsPricingResync", () => {
  it("replaces stored history only when an existing sync used another price table", () => {
    expect(needsPricingResync(false, null, "pricing-v2")).toBe(false);
    expect(needsPricingResync(true, null, "pricing-v2")).toBe(true);
    expect(needsPricingResync(true, "pricing-v1", "pricing-v2")).toBe(true);
    expect(needsPricingResync(true, "pricing-v2", "pricing-v2")).toBe(false);
  });
});

describe("needsSyncFormatUpgrade", () => {
  it("upgrades older formats without treating a future marker as a downgrade trigger", () => {
    expect(needsSyncFormatUpgrade("17", 18)).toBe(true);
    expect(needsSyncFormatUpgrade("18", 18)).toBe(false);
    expect(needsSyncFormatUpgrade("19", 18)).toBe(false);
  });

  it("rebuilds missing or corrupt format markers", () => {
    expect(needsSyncFormatUpgrade("", 18)).toBe(true);
    expect(needsSyncFormatUpgrade("not-a-version", 18)).toBe(true);
  });
});
