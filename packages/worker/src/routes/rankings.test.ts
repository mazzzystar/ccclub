import { afterEach, describe, expect, it, vi } from "vitest";
import type { GroupRecord, MemberProject, RankResponse, UsageBlock, UsageData } from "@ccclub/shared";
import type { Env } from "../types.js";
import {
  GLOBAL_RANK_CACHE_MIN_AGE_MS,
  INCREMENTAL_MIN_MEMBERS,
  MISPRICED_MAX_IDLE_MS,
  RANK_CACHE_MIN_AGE_MS,
  RANK_FULL_REFRESH_MS,
  canServeCachedRanking,
  rankRoutes,
  parseTzOffset,
} from "./rankings.js";

function nowBlock(): UsageBlock {
  const start = new Date();
  return {
    source: "claude",
    blockStart: start.toISOString(),
    blockEnd: new Date(start.getTime() + 1_800_000).toISOString(),
    inputTokens: 100,
    outputTokens: 50,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 150,
    costUSD: 1,
    models: ["claude-sonnet-4"],
    entryCount: 1,
    chatCount: 1,
  };
}

/** Fake KV that records every key read and written, so a test can assert that
 *  a cache hit did no per-member fan-out at all. `getWithMetadata` counts as a
 *  read of its key exactly like `get`; `lists` counts listing calls. */
type PutRecord = { key: string; value: string; options?: KVNamespacePutOptions };

function testEnv(
  initial: Record<string, unknown>,
  metadata: Record<string, unknown> = {},
): { env: Env; values: Map<string, string>; meta: Map<string, unknown>; gets: string[]; puts: PutRecord[]; lists: string[] } {
  const values = new Map(Object.entries(initial).map(([key, value]) => [key, JSON.stringify(value)]));
  const meta = new Map(Object.entries(metadata));
  const gets: string[] = [];
  const puts: PutRecord[] = [];
  const lists: string[] = [];
  const read = (key: string, type?: string) => {
    gets.push(key);
    const value = values.get(key) ?? null;
    return type === "json" && value != null ? JSON.parse(value) : value;
  };
  const KV = {
    async get(key: string, type?: string) {
      return read(key, type);
    },
    async getWithMetadata(key: string, type?: string) {
      return { value: read(key, type), metadata: meta.get(key) ?? null };
    },
    async list({ prefix = "" }: { prefix?: string } = {}) {
      lists.push(prefix);
      const keys = [...values.keys()].filter((key) => key.startsWith(prefix)).sort()
        .map((name) => (meta.has(name) ? { name, metadata: meta.get(name) } : { name }));
      return { keys, list_complete: true };
    },
    async put(key: string, value: string, options?: KVNamespacePutOptions) {
      puts.push({ key, value, options });
      values.set(key, value);
      if (options?.metadata !== undefined) meta.set(key, options.metadata);
      else meta.delete(key);
    },
  } as unknown as KVNamespace;
  return { env: { KV }, values, meta, gets, puts, lists };
}

const executionCtx = {
  waitUntil() {},
  passThroughOnException() {},
} as unknown as ExecutionContext;

/** An execution context whose `waitUntil` work can actually be awaited, so the
 *  cache a handler writes in the background is there for the next request. */
function testCtx(): { ctx: ExecutionContext; settled: () => Promise<unknown> } {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(promise: Promise<unknown>) {
      pending.push(promise);
    },
    passThroughOnException() {},
  } as unknown as ExecutionContext;
  return { ctx, settled: () => Promise.all(pending) };
}

const projects: MemberProject[] = [{ name: "ccclub", url: "https://github.com/mazzzystar/ccclub" }, { name: "notes" }];

function group(members: GroupRecord["members"]): GroupRecord {
  return {
    name: "Test club",
    code: "ABCDEF",
    createdBy: "user-1",
    createdAt: "2026-07-24T00:00:00.000Z",
    members,
  };
}

const usage: UsageData = { blocks: [nowBlock()], lastSync: new Date().toISOString() };

describe("GET /rank/:code", () => {
  it("carries each member's projects and omits the field when empty", async () => {
    const { env } = testEnv({
      "group:ABCDEF": group([
        { userId: "user-1", displayName: "With", avatar: "", projects, joinedAt: "2026-07-24T00:00:00.000Z" },
        { userId: "user-2", displayName: "Without", avatar: "", projects: [], joinedAt: "2026-07-24T00:00:00.000Z" },
      ]),
      "usage:user-1": usage,
      "usage:user-2": usage,
    });

    const response = await rankRoutes.request("/rank/ABCDEF", {}, env, executionCtx);

    expect(response.status).toBe(200);
    const data = await response.json() as RankResponse;
    const byName = Object.fromEntries(data.rankings.map((r) => [r.displayName, r]));
    expect(byName.With.projects).toEqual(projects);
    expect(byName.Without.projects).toBeUndefined();
  });
});

describe("marking costs from an outdated price list", () => {
  const joinedAt = "2026-07-24T00:00:00.000Z";
  // What each generation of client leaves in a block: the 1h cache-write count
  // since 0.6.7, zero included, and nothing in its place before that.
  const oldBlock = nowBlock;
  const newBlock = (): UsageBlock => ({ ...nowBlock(), cacheCreation1hTokens: 0 });

  async function board(usages: Record<string, Partial<UsageData>>, period = "daily"): Promise<RankResponse> {
    const members = Object.keys(usages).map((userId) => ({ userId, displayName: userId, avatar: "", joinedAt }));
    const stored = Object.fromEntries(
      Object.entries(usages).map(([userId, data]) => [`usage:${userId}`, { lastSync: new Date().toISOString(), ...data }]),
    );
    const { env } = testEnv({ "group:ABCDEF": group(members), ...stored });
    return (await rankRoutes.request(`/rank/ABCDEF?period=${period}`, {}, env, executionCtx)).json();
  }
  const marked = (data: RankResponse) => data.rankings.filter((r) => r.mispriced).map((r) => r.userId).sort();

  it("marks only members whose costs are wrong, not everyone who is behind", async () => {
    const data = await board({
      "built-in-prices": { blocks: [oldBlock()] },
      "0.6.8-to-0.6.12": { blocks: [newBlock()] },
      "0.9.9-with-codex": { blocks: [{ ...newBlock(), source: "codex" }], syncFormatVersion: 19 },
      "other-uploader": { blocks: [oldBlock()], syncFormatVersion: 19 },
      "no-usage": { blocks: [] },
    });

    expect(marked(data)).toEqual(["built-in-prices"]);
    for (const row of data.rankings) {
      if (row.userId !== "built-in-prices") expect(row).not.toHaveProperty("mispriced");
    }
  });

  it("looks at the viewed period only", async () => {
    const lastWeek = new Date(Date.now() - 5 * 86_400_000).toISOString();
    const usages = { "user-1": { blocks: [{ ...oldBlock(), blockStart: lastWeek }] } };

    expect(marked(await board(usages, "daily"))).toEqual([]);
    expect(marked(await board(usages, "weekly"))).toEqual(["user-1"]);
  });

  it("leaves out all time, and members who stopped syncing", async () => {
    const blocks = [oldBlock()];
    expect(marked(await board({ "user-1": { blocks } }, "all-time"))).toEqual([]);

    const idle = (ms: number) => ({ blocks, lastSync: new Date(Date.now() - ms).toISOString() });
    expect(marked(await board({
      here: idle(MISPRICED_MAX_IDLE_MS - 60_000),
      gone: idle(MISPRICED_MAX_IDLE_MS + 60_000),
      never: { blocks, lastSync: "" },
    }))).toEqual(["here"]);
  });
});

describe("GET /rank/global", () => {
  it("carries projects resolved from the user's first group", async () => {
    const { env } = testEnv({
      public_users: ["user-1"],
      "user_groups:user-1": ["ABCDEF"],
      "group:ABCDEF": group([
        { userId: "user-1", displayName: "With", avatar: "", projects, joinedAt: "2026-07-24T00:00:00.000Z" },
      ]),
      "usage:user-1": usage,
    });

    const response = await rankRoutes.request("/rank/global", {}, env, executionCtx);

    expect(response.status).toBe(200);
    const data = await response.json() as RankResponse;
    expect(data.rankings[0].projects).toEqual(projects);
  });
});

describe("ranking cache age floor", () => {
  const members: GroupRecord["members"] = [
    { userId: "user-1", displayName: "One", avatar: "", joinedAt: "2026-07-24T00:00:00.000Z" },
    { userId: "user-2", displayName: "Two", avatar: "", joinedAt: "2026-07-24T00:00:00.000Z" },
  ];
  const cached: RankResponse = {
    group: { name: "Test club", code: "ABCDEF", memberCount: 2 },
    period: "daily",
    start: "2026-07-24T00:00:00.000Z",
    end: "2026-07-25T00:00:00.000Z",
    rankings: [],
  };

  function env(cacheAgeMs: number, lastSyncAgeMs: number) {
    const now = Date.now();
    return testEnv({
      "group:ABCDEF": group(members),
      "usage:user-1": usage,
      "usage:user-2": usage,
      "rank_cache:v12:ABCDEF:daily:0": { data: cached, computedAt: now - cacheAgeMs },
      "last_sync:ABCDEF": now - lastSyncAgeMs,
    });
  }

  it("serves a cache younger than the floor although the heartbeat's own sync invalidated it", async () => {
    // The shape this exists for: POST /api/sync bumped last_sync a second ago,
    // then the same client asked for the ranking.
    const { env: e, gets } = env(10_000, 0);

    const response = await rankRoutes.request("/rank/ABCDEF?period=daily", {}, e, executionCtx);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(cached);
    expect(gets.filter((key) => key.startsWith("usage:"))).toEqual([]);
    expect(gets.filter((key) => key.startsWith("group:"))).toEqual([]);
  });

  it("recomputes once the cache is past the floor and a sync is newer", async () => {
    const { env: e, gets } = env(120_000, 60_000);

    const response = await rankRoutes.request("/rank/ABCDEF?period=daily", {}, e, executionCtx);

    expect(response.status).toBe(200);
    const data = await response.json() as RankResponse;
    expect(data.rankings).toHaveLength(2);
    expect(gets.filter((key) => key.startsWith("usage:"))).toEqual(["usage:user-1", "usage:user-2"]);
  });

  it("keeps the original rule past the floor: a cache newer than the last sync still serves", async () => {
    const { env: e, gets } = env(120_000, 300_000);

    const response = await rankRoutes.request("/rank/ABCDEF?period=daily", {}, e, executionCtx);

    expect(await response.json()).toEqual(cached);
    expect(gets.filter((key) => key.startsWith("usage:"))).toEqual([]);
  });

  it("applies the same floor to /activity/:code", async () => {
    const now = Date.now();
    const activity = { range: "24h", start: "2026-07-24T00:00:00.000Z", end: "2026-07-25T00:00:00.000Z", series: [] };
    const { env: e, gets } = testEnv({
      "group:ABCDEF": group(members),
      "usage:user-1": usage,
      "usage:user-2": usage,
      "activity_cache:ABCDEF:24h:0": { data: activity, computedAt: now - 10_000 },
      "last_sync:ABCDEF": now,
    });

    const response = await rankRoutes.request("/activity/ABCDEF", {}, e, executionCtx);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(activity);
    expect(gets.filter((key) => key.startsWith("usage:"))).toEqual([]);
  });

  it("recomputes /activity/:code past the floor when a sync is newer", async () => {
    // The floor is a floor, not a lease: past it the original rule decides for
    // the activity board exactly as it does for the ranking.
    const now = Date.now();
    const stale = { range: "24h", start: "2026-07-24T00:00:00.000Z", end: "2026-07-25T00:00:00.000Z", series: [] };
    const { env: e, gets } = testEnv({
      "group:ABCDEF": group(members),
      "usage:user-1": usage,
      "usage:user-2": usage,
      "activity_cache:ABCDEF:24h:0": { data: stale, computedAt: now - 120_000 },
      "last_sync:ABCDEF": now - 60_000,
    });

    const response = await rankRoutes.request("/activity/ABCDEF", {}, e, executionCtx);

    expect(response.status).toBe(200);
    const data = await response.json() as { series: unknown[] };
    expect(data.series).toHaveLength(2);
    expect(gets.filter((key) => key.startsWith("usage:"))).toEqual(["usage:user-1", "usage:user-2"]);
  });

  it("writes the group board's cache under the versioned key with the 600 s TTL", async () => {
    const { env: e, puts } = testEnv({
      "group:ABCDEF": group(members),
      "usage:user-1": usage,
      "usage:user-2": usage,
    });
    const { ctx, settled } = testCtx();

    const response = await rankRoutes.request("/rank/ABCDEF?period=daily", {}, e, ctx);

    expect(response.status).toBe(200);
    await settled();
    expect(puts.map((put) => put.key)).toEqual(["rank_cache:v12:ABCDEF:daily:0"]);
    // Past the floor a cache newer than the last sync serves until it expires,
    // so the TTL is the only bound on staleness there — part of the contract,
    // not an incidental argument.
    expect(puts[0].options).toEqual({ expirationTtl: 600 });
  });

  it("a rank request inside the floor can predate the caller's own sync", async () => {
    // The deliberate trade, pinned so nobody has to rediscover it from a
    // support thread: the cached board says 0, the member's stored usage says
    // 1, the sync that produced the 1 is recorded as newer than the cache —
    // and the cache still wins because it is younger than the floor. This is
    // the clause that turns ~6,000 fan-outs a day into a handful, and its
    // price is a few seconds of lag on the caller's own number.
    const now = Date.now();
    const preSync: RankResponse = {
      ...cached,
      rankings: [
        {
          rank: 1,
          userId: "user-1",
          displayName: "One",
          avatar: "",
          costUSD: 0,
          totalTokens: 0,
          nonCacheTokens: 0,
          inputTokens: 0,
          outputTokens: 0,
          models: [],
          chatCount: 0,
          entryCount: 0,
        },
      ],
    };
    const { env: e, gets } = testEnv({
      "group:ABCDEF": group(members),
      "usage:user-1": usage,
      "usage:user-2": usage,
      "rank_cache:v12:ABCDEF:daily:0": { data: preSync, computedAt: now - 5_000 },
      "last_sync:ABCDEF": now - 200,
    });

    const response = await rankRoutes.request("/rank/ABCDEF?period=daily", {}, e, executionCtx);

    const data = await response.json() as RankResponse;
    expect(data.rankings[0].costUSD).toBe(0);
    expect(gets.filter((key) => key.startsWith("usage:"))).toEqual([]);
  });
});

describe("GET /rank/global caching", () => {
  it("serves the second call from cache with no fan-out", async () => {
    const { env, gets, puts } = testEnv({
      public_users: ["user-1"],
      "user_groups:user-1": ["ABCDEF"],
      "group:ABCDEF": group([
        { userId: "user-1", displayName: "With", avatar: "", projects, joinedAt: "2026-07-24T00:00:00.000Z" },
      ]),
      "usage:user-1": usage,
    });
    const { ctx, settled } = testCtx();

    const first = await rankRoutes.request("/rank/global", {}, env, ctx);
    expect(first.status).toBe(200);
    const firstData = await first.json() as RankResponse;
    await settled();
    expect(puts.map((put) => put.key)).toEqual(["rank_cache:v12:global:daily:0"]);
    // The TTL is the only bound on a "past the floor but computedAt >= lastSync"
    // serve, so it is part of the contract, not an incidental argument.
    expect(puts[0].options).toEqual({ expirationTtl: 600 });

    gets.length = 0;
    const second = await rankRoutes.request("/rank/global", {}, env, ctx);

    expect(second.status).toBe(200);
    expect(await second.json()).toEqual(firstData);
    expect(gets).toEqual(["rank_cache:v12:global:daily:0"]);
  });
});

describe("the global board's longer floor", () => {
  const cachedGlobal: RankResponse = {
    group: { name: "Global Rankings", code: "global", memberCount: 1 },
    period: "daily",
    start: "2026-09-29T00:00:00.000Z",
    end: "2026-09-30T00:00:00.000Z",
    rankings: [],
  };

  function globalEnv(cacheAgeMs: number) {
    return testEnv({
      public_users: ["user-1"],
      "user_groups:user-1": ["ABCDEF"],
      "group:ABCDEF": group([
        { userId: "user-1", displayName: "One", avatar: "", joinedAt: "2026-07-24T00:00:00.000Z" },
      ]),
      "usage:user-1": usage,
      "rank_cache:v12:global:daily:0": { data: cachedGlobal, computedAt: Date.now() - cacheAgeMs },
    });
  }

  it("serves an entry a group board would already have refused", async () => {
    // 200 s is well past RANK_CACHE_MIN_AGE_MS: this board holds its cache
    // longer precisely because it has no sync marker to fall back on.
    expect(GLOBAL_RANK_CACHE_MIN_AGE_MS).toBeGreaterThan(RANK_CACHE_MIN_AGE_MS);
    const { env, gets } = globalEnv(200_000);

    const response = await rankRoutes.request("/rank/global", {}, env, executionCtx);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(cachedGlobal);
    expect(gets.filter((key) => key.startsWith("usage:"))).toEqual([]);
    expect(gets.filter((key) => key.startsWith("user_groups:"))).toEqual([]);
  });

  it("recomputes once the entry is past 300 s", async () => {
    const { env, gets } = globalEnv(400_000);

    const response = await rankRoutes.request("/rank/global", {}, env, executionCtx);

    expect(response.status).toBe(200);
    const data = await response.json() as RankResponse;
    expect(data.rankings).toHaveLength(1);
    expect(gets).toContain("usage:user-1");
  });
});

describe("canServeCachedRanking", () => {
  const now = 1_800_000_000_000;

  it("refuses an unusable computedAt", () => {
    expect(canServeCachedRanking(Number.NaN, 0, now)).toBe(false);
    expect(canServeCachedRanking(Number.POSITIVE_INFINITY, 0, now)).toBe(false);
  });

  it("refuses a future-dated entry rather than treating skew as freshness", () => {
    expect(canServeCachedRanking(now + 1, 0, now)).toBe(false);
  });

  it("serves just under the floor and recomputes at it", () => {
    expect(canServeCachedRanking(now - (RANK_CACHE_MIN_AGE_MS - 1), now, now)).toBe(true);
    expect(canServeCachedRanking(now - RANK_CACHE_MIN_AGE_MS, now, now)).toBe(false);
  });

  it("falls back to the original rule past the floor", () => {
    const past = now - RANK_CACHE_MIN_AGE_MS - 1;
    expect(canServeCachedRanking(past, past, now)).toBe(true); // computedAt >= lastSync
    expect(canServeCachedRanking(past, past + 1, now)).toBe(false);
  });

  it("treats a board with no sync marker as fresh only within the floor", () => {
    expect(canServeCachedRanking(now - 1_000, null, now)).toBe(true);
    expect(canServeCachedRanking(now - RANK_CACHE_MIN_AGE_MS, null, now)).toBe(false);
  });

  it("applies whichever floor it is handed", () => {
    const age200s = now - 200_000;
    expect(canServeCachedRanking(age200s, null, now)).toBe(false);
    expect(canServeCachedRanking(age200s, null, now, GLOBAL_RANK_CACHE_MIN_AGE_MS)).toBe(true);
    expect(canServeCachedRanking(now - 400_000, null, now, GLOBAL_RANK_CACHE_MIN_AGE_MS)).toBe(false);
  });

  it("reads the clock itself when no `now` is injected", () => {
    // Only worth a test if the default clock decides something, so straddle
    // the floor: an entry a hair inside it serves against a newer sync, one a
    // hair past it does not.
    expect(canServeCachedRanking(Date.now() - (RANK_CACHE_MIN_AGE_MS - 5_000), Date.now())).toBe(true);
    expect(canServeCachedRanking(Date.now() - RANK_CACHE_MIN_AGE_MS - 1, Date.now())).toBe(false);
  });
});

describe("carrying member parts between recomputes", () => {
  const ids = Array.from({ length: INCREMENTAL_MIN_MEMBERS }, (_, i) => `user-${i + 1}`);
  const wide = group(ids.map((userId) => ({ userId, displayName: userId, avatar: "", joinedAt: "2026-07-24T00:00:00.000Z" })));
  const KEY = "rank_cache:v12:ABCDEF:daily:0";

  function usageCosting(cost: number): UsageData {
    return { blocks: [{ ...nowBlock(), costUSD: cost }], lastSync: new Date().toISOString() };
  }

  /** A wide group whose board has been computed once, with every member at version 1. */
  async function computedOnce() {
    const initial: Record<string, unknown> = { "group:ABCDEF": wide };
    const metadata: Record<string, unknown> = {};
    ids.forEach((id, i) => {
      initial[`usage:${id}`] = usageCosting(i + 1);
      metadata[`usage:${id}`] = { v: 1 };
    });
    const t = testEnv(initial, metadata);
    const { ctx, settled } = testCtx();
    await rankRoutes.request("/rank/ABCDEF?period=daily", {}, t.env, ctx);
    await settled();
    t.gets.length = 0;
    t.lists.length = 0;
    t.puts.length = 0;
    return { ...t, ctx, settled };
  }

  /** Age the cached board past the floor and record a newer sync by `userId`. */
  function syncLanded(t: Awaited<ReturnType<typeof computedOnce>>, userId: string | null, cacheAgeMs = 60_000) {
    const entry = JSON.parse(t.values.get(KEY)!);
    entry.computedAt = Date.now() - cacheAgeMs;
    t.values.set(KEY, JSON.stringify(entry));
    t.values.set("last_sync:ABCDEF", userId ? `${Date.now() - 1_000}:${userId}` : String(Date.now() - 1_000));
  }

  async function board(t: { env: Env }, ctx?: ExecutionContext) {
    const response = await rankRoutes.request("/rank/ABCDEF?period=daily", {}, t.env, ctx ?? executionCtx);
    expect(response.status).toBe(200);
    return await response.json() as RankResponse;
  }

  function costOf(data: RankResponse, userId: string) {
    return data.rankings.find((r) => r.userId === userId)?.costUSD;
  }

  it("reads only the member whose version moved", async () => {
    const t = await computedOnce();
    t.values.set("usage:user-3", JSON.stringify(usageCosting(50)));
    t.meta.set("usage:user-3", { v: 2 });
    syncLanded(t, null);

    const data = await board(t);

    expect(t.gets.filter((key) => key.startsWith("usage:"))).toEqual(["usage:user-3"]);
    expect(t.lists).toEqual(["usage:"]);
    expect(costOf(data, "user-3")).toBe(50);
    expect(data.rankings[0].userId).toBe("user-3");
  });

  it("matches a recompute from scratch field for field", async () => {
    const t = await computedOnce();
    t.values.set("usage:user-5", JSON.stringify(usageCosting(7.5)));
    t.meta.set("usage:user-5", { v: 2 });
    syncLanded(t, "user-5");

    const carried = await board(t);
    const fresh = testEnv({});
    for (const [key, value] of t.values) if (!key.startsWith("rank_cache:")) fresh.values.set(key, value);
    const scratch = await board(fresh);

    expect(carried).toEqual(scratch);
  });

  it("re-reads the member named by the sync marker even before the listing shows their write", async () => {
    // The CLI asks for its board right after its own sync; a listing can lag
    // that write, a read at the same location does not.
    const t = await computedOnce();
    t.values.set("usage:user-2", JSON.stringify(usageCosting(40)));
    syncLanded(t, "user-2");

    const data = await board(t);

    expect(t.gets.filter((key) => key.startsWith("usage:"))).toEqual(["usage:user-2"]);
    expect(costOf(data, "user-2")).toBe(40);
  });

  it("keeps the carried part when a read returns an older copy", async () => {
    const t = await computedOnce();
    t.values.set("usage:user-4", JSON.stringify(usageCosting(0)));
    t.meta.set("usage:user-4", { v: 0 });
    syncLanded(t, "user-4");

    const data = await board(t);

    expect(costOf(data, "user-4")).toBe(4);
  });

  it("reads every member once the parts are older than the full refresh", async () => {
    const t = await computedOnce();
    const entry = JSON.parse(t.values.get(KEY)!);
    entry.fullAt = Date.now() - RANK_FULL_REFRESH_MS - 1;
    t.values.set(KEY, JSON.stringify(entry));
    syncLanded(t, null);

    await board(t, t.ctx);
    await t.settled();

    expect(t.gets.filter((key) => key.startsWith("usage:"))).toHaveLength(ids.length);
    expect(t.lists).toEqual([]);
    expect(JSON.parse(t.values.get(KEY)!).fullAt).toBeGreaterThan(Date.now() - 5_000);
  });

  it("still carries parts that were last read in full hours ago", async () => {
    const t = await computedOnce();
    const entry = JSON.parse(t.values.get(KEY)!);
    entry.fullAt = Date.now() - 5 * 60 * 60_000;
    t.values.set(KEY, JSON.stringify(entry));
    syncLanded(t, "user-1");

    await board(t);

    expect(t.gets.filter((key) => key.startsWith("usage:"))).toEqual(["usage:user-1"]);
  });

  it("reads every member when the windows have moved", async () => {
    const t = await computedOnce();
    const entry = JSON.parse(t.values.get(KEY)!);
    entry.window = "yesterday's windows";
    t.values.set(KEY, JSON.stringify(entry));
    syncLanded(t, null);

    await board(t);

    expect(t.gets.filter((key) => key.startsWith("usage:"))).toHaveLength(ids.length);
  });

  it("keeps the first full read's time across carried recomputes", async () => {
    const t = await computedOnce();
    const fullAt = JSON.parse(t.values.get(KEY)!).fullAt;
    syncLanded(t, "user-1");

    await board(t, t.ctx);
    await t.settled();

    expect(JSON.parse(t.values.get(KEY)!).fullAt).toBe(fullAt);
  });

  it("carries the activity board's series the same way", async () => {
    const t = await computedOnce();
    const ACTIVITY = "activity_cache:ABCDEF:24h:0";
    await rankRoutes.request("/activity/ABCDEF", {}, t.env, t.ctx);
    await t.settled();
    const entry = JSON.parse(t.values.get(ACTIVITY)!);
    entry.computedAt = Date.now() - 60_000;
    t.values.set(ACTIVITY, JSON.stringify(entry));
    t.values.set("usage:user-6", JSON.stringify(usageCosting(99)));
    t.meta.set("usage:user-6", { v: 2 });
    t.values.set("last_sync:ABCDEF", String(Date.now() - 1_000));
    t.gets.length = 0;

    const response = await rankRoutes.request("/activity/ABCDEF", {}, t.env, executionCtx);
    const data = await response.json() as { series: Array<{ userId: string; totalCost: number }> };

    expect(t.gets.filter((key) => key.startsWith("usage:"))).toEqual(["usage:user-6"]);
    expect(data.series[0]).toMatchObject({ userId: "user-6", totalCost: 99 });
  });

  it("does not list for a group too small to be worth it", async () => {
    const { env, gets, lists } = testEnv({
      "group:ABCDEF": group(ids.slice(0, INCREMENTAL_MIN_MEMBERS - 1).map((userId) => ({ userId, displayName: userId, avatar: "", joinedAt: "2026-07-24T00:00:00.000Z" }))),
    });
    const { ctx, settled } = testCtx();
    await rankRoutes.request("/rank/ABCDEF?period=daily", {}, env, ctx);
    await settled();
    gets.length = 0;

    const entry = JSON.parse((await env.KV.get(KEY)) as string);
    entry.computedAt = Date.now() - 60_000;
    await env.KV.put(KEY, JSON.stringify(entry));
    await env.KV.put("last_sync:ABCDEF", String(Date.now() - 1_000));
    gets.length = 0;

    await rankRoutes.request("/rank/ABCDEF?period=daily", {}, env, executionCtx);

    expect(lists).toEqual([]);
    expect(gets.filter((key) => key.startsWith("usage:"))).toHaveLength(INCREMENTAL_MIN_MEMBERS - 1);
  });
});

describe("GET /activity/:code?buckets=1", () => {
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  // 20:10 UTC is already tomorrow in India (+5:30) and still today in Los
  // Angeles, so a wrong day boundary shows up as a shifted window.
  const now = Date.parse("2026-10-14T20:10:00.000Z");

  type Series<T> = Array<{ userId: string; totalCost: number } & T>;
  type Raw = { start: string; end: string; series: Series<{ blocks: Array<{ t: string; cost: number }> }> };
  type Bucketed = { start: string; end: string; series: Series<{ buckets: number[] }> };

  afterEach(() => vi.useRealTimers());

  function at(ms: number, costUSD: number): UsageBlock {
    return { ...nowBlock(), blockStart: new Date(ms).toISOString(), blockEnd: new Date(ms + HOUR / 2).toISOString(), costUSD };
  }

  function boardEnv() {
    vi.useFakeTimers({ now, toFake: ["Date"] });
    // Two members with a block every half hour for 32 days, at costs that do
    // not add up exactly in floating point, and one who was never active.
    const history = (seed: number) => {
      const blocks: UsageBlock[] = [];
      const newest = Math.floor(now / (HOUR / 2)) * (HOUR / 2);
      for (let t = newest - 32 * DAY, i = seed; t <= newest; t += HOUR / 2, i++) blocks.push(at(t, (i % 7) * 0.1 + 0.0001));
      return { blocks, lastSync: "" };
    };
    return testEnv({
      "group:ABCDEF": group(["user-1", "user-2", "user-3"].map((userId) => ({
        userId, displayName: userId, avatar: "", joinedAt: "2026-07-24T00:00:00.000Z",
      }))),
      "usage:user-1": history(1),
      "usage:user-2": history(5),
      "usage:user-3": { blocks: [], lastSync: "" },
    });
  }

  async function activity<T>(env: Env, query: string, ctx = executionCtx): Promise<T> {
    const response = await rankRoutes.request(`/activity/ABCDEF?${query}`, {}, env, ctx);
    expect(response.status).toBe(200);
    return await response.json() as T;
  }

  /** How the dashboard used to slice raw blocks in the browser. */
  function sliceBlocks(raw: Raw, bucketCount: number): number[][] {
    const startMs = new Date(raw.start).getTime();
    const bucketMs = (new Date(raw.end).getTime() - startMs) / bucketCount;
    return raw.series.map((user) => {
      const buckets = new Array<number>(bucketCount).fill(0);
      for (const block of user.blocks) {
        const idx = Math.min(Math.floor((new Date(block.t).getTime() - startMs) / bucketMs), bucketCount - 1);
        if (idx >= 0) buckets[idx] += block.cost;
      }
      return buckets;
    });
  }

  it.each([["24h", 48], ["yesterday", 48], ["7d", 28], ["30d", 30]] as const)(
    "sums %s into %i slices exactly as slicing its raw blocks does",
    async (range, bucketCount) => {
      for (const tz of [0, 480, -420, 330, 345]) {
        const { env } = boardEnv();
        const raw = await activity<Raw>(env, `range=${range}&tz=${tz}`);
        const bucketed = await activity<Bucketed>(env, `range=${range}&tz=${tz}&buckets=1`);

        expect(raw.series).toHaveLength(2);
        expect([bucketed.start, bucketed.end]).toEqual([raw.start, raw.end]);
        expect(bucketed.series.map((s) => [s.userId, s.totalCost])).toEqual(raw.series.map((s) => [s.userId, s.totalCost]));
        expect(bucketed.series.map((s) => s.buckets)).toEqual(sliceBlocks(raw, bucketCount));
      }
    },
  );

  it("leaves the default response and its cache entry to the raw blocks", async () => {
    const { env, puts } = boardEnv();
    const { ctx, settled } = testCtx();
    await activity(env, "range=30d&buckets=1", ctx);
    const raw = await activity<Raw>(env, "range=30d", ctx);
    await settled();

    expect(Object.keys(raw.series[0])).toEqual(["userId", "displayName", "avatar", "totalCost", "blocks"]);
    expect(puts.map((put) => put.key)).toEqual(["activity_buckets:ABCDEF:30d:0", "activity_cache:ABCDEF:30d:0"]);
  });

  it("never serves one offset's days to another that shares its rounded hour", async () => {
    // +5:30 and +6:00 both round to hour 6. Buckets cut at one midnight cannot
    // be re-cut at the other, so they must not meet in one cache entry.
    const { env } = boardEnv();
    const { ctx, settled } = testCtx();
    const dhaka = await activity<Bucketed>(env, "range=30d&tz=360&buckets=1", ctx);
    await settled();
    const delhi = await activity<Bucketed>(env, "range=30d&tz=330&buckets=1", ctx);

    expect(dhaka.start).toBe("2026-09-15T18:00:00.000Z");
    expect(delhi.start).toBe("2026-09-15T18:30:00.000Z");
  });

  it("rounds an offset nobody lives at instead of giving it its own entry", async () => {
    const { env, puts } = boardEnv();
    const { ctx, settled } = testCtx();
    const odd = await activity<Bucketed>(env, "range=30d&tz=331&buckets=1", ctx);
    await settled();

    expect(odd.start).toBe("2026-09-15T18:30:00.000Z");
    expect(puts.map((put) => put.key)).toEqual(["activity_buckets:ABCDEF:30d:330"]);
  });

  it("re-reads only who changed, for the long ranges too", async () => {
    const ids = Array.from({ length: INCREMENTAL_MIN_MEMBERS }, (_, i) => `user-${i + 1}`);
    const initial: Record<string, unknown> = {
      "group:ABCDEF": group(ids.map((userId) => ({ userId, displayName: userId, avatar: "", joinedAt: "2026-07-24T00:00:00.000Z" }))),
    };
    const metadata: Record<string, unknown> = {};
    ids.forEach((id) => {
      initial[`usage:${id}`] = { blocks: [nowBlock()], lastSync: "" };
      metadata[`usage:${id}`] = { v: 1 };
    });
    const { env, values, gets } = testEnv(initial, metadata);
    const { ctx, settled } = testCtx();
    await activity(env, "range=30d&buckets=1", ctx);
    await settled();
    const KEY = "activity_buckets:ABCDEF:30d:0";
    values.set(KEY, JSON.stringify({ ...JSON.parse(values.get(KEY)!), computedAt: Date.now() - 60_000 }));
    values.set("usage:user-6", JSON.stringify({ blocks: [{ ...nowBlock(), costUSD: 99 }], lastSync: "" }));
    values.set("last_sync:ABCDEF", `${Date.now() - 1_000}:user-6`);
    gets.length = 0;

    const data = await activity<Bucketed>(env, "range=30d&buckets=1", ctx);

    expect(gets.filter((key) => key.startsWith("usage:"))).toEqual(["usage:user-6"]);
    expect(data.series[0]).toMatchObject({ userId: "user-6", totalCost: 99 });
    expect(data.series[0].buckets.at(-1)).toBe(99);
  });
});

describe("parseTzOffset", () => {
  it("keeps real offsets and clamps the rest to UTC−14…+14", () => {
    expect(parseTzOffset(undefined)).toBe(0);
    expect(parseTzOffset("480")).toBe(480);
    expect(parseTzOffset("-330")).toBe(-330);
    expect(parseTzOffset("999999")).toBe(840);
    expect(parseTzOffset("-999999")).toBe(-840);
    expect(parseTzOffset("abc")).toBe(0);
  });
});
