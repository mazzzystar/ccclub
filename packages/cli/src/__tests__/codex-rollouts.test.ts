import { appendFile, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as zlib from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PRICING_SNAPSHOT, createCostCalculator } from "@ccclub/shared";
import type { PricingTable } from "@ccclub/shared";
import { collectUsageEntries } from "../collector.js";
import { createScanCacheFactory } from "../scan-cache.js";
import {
  codexConfigServiceTier,
  codexServiceTier,
  mayMatterToCodexScan,
  ownCodexEvents,
  parseCompactedRow,
  settleCodexEvents,
} from "../sources/codex.js";
import * as shared from "../sources/shared.js";

const tempDirs: string[] = [];

async function codexHome(): Promise<{ home: string; sessions: string }> {
  const home = await mkdtemp(join(tmpdir(), "ccclub-codex-"));
  tempDirs.push(home);
  const sessions = join(home, "sessions");
  await mkdir(sessions, { recursive: true });
  vi.stubEnv("CODEX_HOME", home);
  return { home, sessions };
}

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const zstdCompress = (zlib as unknown as { zstdCompressSync?: (data: Buffer) => Buffer }).zstdCompressSync;

const THREAD = "01a26942-20ba-78f3-bdae-49af6010fd33";
const ROLLOUT_2 = "01a26e8b-e212-7fb0-a577-d7a09b617159";

const at = (second: number) => new Date(Date.UTC(2026, 11, 13, 8, 0, second)).toISOString();

function meta(id: string, second: number, extra: Record<string, unknown> = {}) {
  return { timestamp: at(second), type: "session_meta", payload: { id, timestamp: at(second), ...extra } };
}

/** A token_count whose cumulative total is `total` after adding (input, output). */
function tokenCount(second: number, input: number, output: number, total: number, model = "gpt-6.3-astra") {
  return {
    timestamp: at(second),
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        model,
        last_token_usage: { input_tokens: input, output_tokens: output, total_tokens: input + output },
        total_token_usage: { input_tokens: total - output, output_tokens: output, total_tokens: total },
      },
    },
  };
}

const settings = (second: number, tier: string | undefined, threadId?: string) => ({
  timestamp: at(second),
  type: "event_msg",
  payload: {
    type: "thread_settings_applied",
    ...(threadId ? { thread_id: threadId } : {}),
    thread_settings: tier === undefined ? { model: "gpt-6.3-astra" } : { service_tier: tier },
  },
});

const jsonl = (rows: unknown[]) => rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
const totalTokens = (entries: Array<{ totalTokens: number }>) => entries.reduce((sum, entry) => sum + entry.totalTokens, 0);

describe("Codex rollout discovery", () => {
  it.skipIf(zstdCompress == null)("reads rollouts Codex has compressed", async () => {
    const { sessions } = await codexHome();
    const rows = [meta(THREAD, 0), tokenCount(1, 100, 10, 110), tokenCount(2, 200, 20, 330)];
    await writeFile(join(sessions, "plain.jsonl"), jsonl([meta("other", 0), tokenCount(5, 7, 1, 8)]));
    await writeFile(join(sessions, "packed.jsonl.zst"), zstdCompress!(Buffer.from(jsonl(rows))));

    const result = await collectUsageEntries({ sources: ["codex"] });

    // The compressed rollout used to be invisible — on a long-lived machine
    // that was most of a user's Codex history.
    expect(result.entries).toHaveLength(3);
    expect(totalTokens(result.entries)).toBe(110 + 220 + 8);
    // Compression does not change which session a rollout is.
    expect(new Set(result.entries.map((entry) => entry.sessionId))).toEqual(new Set(["plain", "packed"]));
    expect(result.warnings).toEqual([]);
  });

  it.skipIf(zstdCompress == null)("prefers the plain copy while Codex has both on disk", async () => {
    const { sessions } = await codexHome();
    // On resume Codex restores the plain file, appends, then deletes the .zst.
    await writeFile(join(sessions, "s.jsonl.zst"), zstdCompress!(Buffer.from(jsonl([meta(THREAD, 0), tokenCount(1, 100, 10, 110)]))));
    await writeFile(join(sessions, "s.jsonl"), jsonl([meta(THREAD, 0), tokenCount(1, 100, 10, 110), tokenCount(2, 50, 5, 165)]));

    const result = await collectUsageEntries({ sources: ["codex"] });
    expect(totalTokens(result.entries)).toBe(110 + 55);
  });

  it("counts every rollout file of a thread that spans several", async () => {
    const { sessions } = await codexHome();
    const day = join(sessions, "2026", "12", "13");
    await mkdir(day, { recursive: true });
    // First window: the file is named for the thread alone.
    await writeFile(join(day, `rollout-2026-12-13T08-00-00-${THREAD}.jsonl`), jsonl([
      meta(THREAD, 0),
      tokenCount(1, 100, 10, 110),
      tokenCount(2, 200, 20, 330),
    ]));
    // A later window of the SAME thread: `<thread>_<rollout>`. Its cumulative
    // counters carry on from the first file.
    await writeFile(join(day, `rollout-2026-12-13T09-00-00-${THREAD}_${ROLLOUT_2}.jsonl`), jsonl([
      meta(THREAD, 3600),
      tokenCount(3601, 400, 40, 770),
      tokenCount(3602, 800, 80, 1650),
    ]));

    const result = await collectUsageEntries({ sources: ["codex"] });

    // Keeping "the most complete copy" of the session dropped a whole file.
    expect(result.entries).toHaveLength(4);
    expect(totalTokens(result.entries)).toBe(110 + 220 + 440 + 880);
  });

  it("reads an old parent when only its fork falls in the window", async () => {
    const { sessions } = await codexHome();
    const parent = "01a00000-0000-7000-8000-000000000001";
    const old = join(sessions, `rollout-2026-12-13T07-00-00-${parent}.jsonl`);
    await writeFile(old, jsonl([meta(parent, -3600), tokenCount(-3500, 100, 10, 110), tokenCount(-3400, 200, 20, 330)]));
    await utimes(old, new Date(at(-3400)), new Date(at(-3400)));
    const unrelated = join(sessions, "rollout-2026-12-13T06-00-00-01a00000-0000-7000-8000-000000000002.jsonl");
    await writeFile(unrelated, jsonl([meta("01a00000-0000-7000-8000-000000000002", -7200), tokenCount(-7100, 5, 5, 10)]));
    await utimes(unrelated, new Date(at(-7100)), new Date(at(-7100)));
    // The fork restates the parent's two requests as of now, then adds its own.
    await writeFile(join(sessions, `rollout-2026-12-13T08-00-00-${THREAD}.jsonl`), jsonl([
      meta(THREAD, 0, { forked_from_id: parent }),
      tokenCount(1, 100, 10, 110),
      tokenCount(1, 200, 20, 330),
      tokenCount(60, 300, 30, 660),
    ]));

    const window = { sinceMs: Date.parse(at(0)), skippedBytes: 0 };
    const recent = await collectUsageEntries({ sources: ["codex"], window });
    const all = await collectUsageEntries({ sources: ["codex"] });

    const since = (entries: typeof all.entries) => entries.filter((entry) => entry.timestamp >= at(0));
    expect(since(recent.entries).map((entry) => entry.totalTokens)).toEqual([330]);
    expect(since(recent.entries)).toEqual(since(all.entries));
    expect(recent.entries.some((entry) => entry.totalTokens === 10)).toBe(false);
    expect(window.skippedBytes).toBeGreaterThan(0);
  });

  it("does not treat a continuation window as a fork of its thread's parent", async () => {
    const { sessions } = await codexHome();
    const parent = "01a00000-0000-7000-8000-000000000001";
    await writeFile(join(sessions, `rollout-2026-12-13T07-00-00-${parent}.jsonl`), jsonl([
      meta(parent, -3600),
      tokenCount(-3599, 100, 10, 110),
    ]));
    // The continuation repeats the thread's fork metadata, and happens to
    // open with a request whose usage equals the parent's first one.
    await writeFile(join(sessions, `rollout-2026-12-13T09-00-00-${THREAD}_${ROLLOUT_2}.jsonl`), jsonl([
      meta(THREAD, 3600, { forked_from_id: parent }),
      tokenCount(3601, 100, 10, 5_110),
    ]));

    const result = await collectUsageEntries({ sources: ["codex"] });
    expect(result.entries).toHaveLength(2);
    expect(result.warnings).toEqual([]);
  });
});

describe("Codex service tiers", () => {
  const table: PricingTable = {
    version: "v4-test",
    updatedAt: "2026-12-01T00:00:00.000Z",
    source: "test",
    models: {
      "gpt-6.3-astra": {
        input: 8, output: 40, cacheCreation: 10, cacheRead: 0.4,
        fastMultiplier: 2, flexMultiplier: 0.5, ultrafastMultiplier: 6,
      },
    },
  };
  const calculateCost = createCostCalculator(table);
  const standard = (8 * 1_000 + 40 * 100) / 1_000_000;

  it("maps Codex's tier names", () => {
    expect(codexServiceTier("priority")).toBe("fast");
    expect(codexServiceTier("fast")).toBe("fast");
    expect(codexServiceTier("flex")).toBe("flex");
    expect(codexServiceTier("ultrafast")).toBe("ultrafast");
    expect(codexServiceTier("default")).toBe("standard");
    expect(codexServiceTier("Standard")).toBe("standard");
    expect(codexServiceTier("breakfast")).toBeUndefined();
    expect(codexServiceTier(null)).toBeUndefined();
  });

  it("prices each request at the tier the rollout recorded for it", async () => {
    const { home, sessions } = await codexHome();
    // config.toml says priority, but that is only for usage with no record.
    await writeFile(join(home, "config.toml"), 'service_tier = "priority"\n');
    await writeFile(join(sessions, "s.jsonl"), jsonl([
      meta(THREAD, 0),
      tokenCount(1, 1_000, 100, 1_100),           // before any settings row → config tier
      settings(2, "default"),
      tokenCount(3, 1_000, 100, 2_200),           // standard
      settings(4, "flex"),
      tokenCount(5, 1_000, 100, 3_300),           // flex
      settings(6, undefined),                     // no service_tier key: keeps flex
      tokenCount(7, 1_000, 100, 4_400),           // flex
      settings(8, "ultrafast"),
      tokenCount(9, 1_000, 100, 5_500),           // ultrafast
      settings(10, "something-new"),              // unrecognized: clears → config tier
      tokenCount(11, 1_000, 100, 6_600),
    ]));

    const result = await collectUsageEntries({ sources: ["codex"], calculateCost });
    const costs = result.entries
      .sort((a, b) => (a.timestamp < b.timestamp ? -1 : 1))
      .map((entry) => Math.round((entry.costUSD / standard) * 100) / 100);
    expect(costs).toEqual([2, 1, 0.5, 0.5, 6, 2]);
  });

  it("reads the tier the selected profile sets, not any profile that happens to exist", () => {
    expect(codexConfigServiceTier('service_tier = "priority"')).toBe("fast");
    expect(codexConfigServiceTier("service_tier = 'flex' # cheaper")).toBe("flex");
    expect(codexConfigServiceTier('service_tier_override = "fast"')).toBeUndefined();
    expect(codexConfigServiceTier('model = "gpt-6.3-astra"')).toBeUndefined();
    // An unselected profile used to make every request look like fast mode.
    expect(codexConfigServiceTier('service_tier = "standard"\n[profiles.fast]\nservice_tier = "priority"\n')).toBe("standard");
    expect(codexConfigServiceTier('[profiles.fast]\nservice_tier = "priority"\n')).toBeUndefined();
    expect(codexConfigServiceTier(
      'service_tier = "standard"\nprofile = "work"\n[profiles.work]\nservice_tier = "flex"\n[profiles.fast]\nservice_tier = "priority"\n',
    )).toBe("flex");
    // A selected profile without a tier inherits the top-level one.
    expect(codexConfigServiceTier('service_tier = "flex"\nprofile = "work"\n[profiles.work]\nmodel = "x"\n')).toBe("flex");
    expect(codexConfigServiceTier('profile = "a.b"\n[profiles."a.b"]\nservice_tier = "priority"\n')).toBe("fast");
    // Text inside a multi-line string is not configuration.
    expect(codexConfigServiceTier(
      'service_tier = "standard"\ninstructions = \'\'\'\nservice_tier = "flex"\n\'\'\'\n',
    )).toBe("standard");
  });

  it("bills a tier at the standard rate when the model publishes no rate for it", async () => {
    const { home, sessions } = await codexHome();
    await writeFile(join(home, "config.toml"), 'service_tier = "priority"\n');
    await writeFile(join(sessions, "s.jsonl"), jsonl([meta(THREAD, 0), tokenCount(1, 1_000, 100, 1_100, "gpt-some-new-model")]));
    const plain: PricingTable = {
      ...table,
      models: { "gpt-some-new-model": { input: 8, output: 40, cacheCreation: 8, cacheRead: 0.8 } },
    };
    const result = await collectUsageEntries({ sources: ["codex"], calculateCost: createCostCalculator(plain) });
    expect(result.entries[0].costUSD).toBeCloseTo(standard, 12);
  });
});

describe("Codex usage accounting", () => {
  it("bills cache writes at their own rate and keeps them out of fresh input", async () => {
    const { sessions } = await codexHome();
    await writeFile(join(sessions, "s.jsonl"), jsonl([
      meta(THREAD, 0),
      {
        timestamp: at(1),
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            model: "gpt-6.3-astra",
            last_token_usage: {
              input_tokens: 1_000,
              cached_input_tokens: 600,
              cache_write_input_tokens: 300,
              output_tokens: 50,
              reasoning_output_tokens: 20,
              total_tokens: 1_050,
            },
          },
        },
      },
    ]));
    const result = await collectUsageEntries({ sources: ["codex"] });
    expect(result.entries[0]).toMatchObject({
      inputTokens: 100,
      cacheReadTokens: 600,
      cacheCreationTokens: 300,
      outputTokens: 50,
      reasoningTokens: 20,
      totalTokens: 1_050,
    });
    const p = PRICING_SNAPSHOT.models["gpt-6.3-astra"];
    // Reasoning is already inside output_tokens for Codex.
    expect(result.entries[0].costUSD).toBeCloseTo(
      (100 * p.input + 600 * p.cacheRead + 300 * p.cacheCreation + 50 * p.output) / 1_000_000,
      12,
    );
  });

  it("prices the auto-review alias as the model it was routed to on that date", async () => {
    const { sessions } = await codexHome();
    const autoReview = (timestamp: string) => ({
      timestamp,
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          model: "codex-auto-review",
          last_token_usage: { input_tokens: 1_000, output_tokens: 100, total_tokens: 1_100 },
        },
      },
    });
    await writeFile(join(sessions, "s.jsonl"), jsonl([
      meta(THREAD, 0),
      autoReview("2026-07-29T23:59:59.000Z"),
      autoReview("2026-07-30T00:00:00.000Z"),
    ]));
    const result = await collectUsageEntries({ sources: ["codex"] });
    expect(result.entries.map((entry) => entry.model).sort()).toEqual(["gpt-5.4", "gpt-5.6-luna"]);
    expect(result.entries.every((entry) => entry.costUSD > 0)).toBe(true);
  });

  it("counts a compaction request once: from its record when no snapshot covers it", async () => {
    const { sessions } = await codexHome();
    const record = (second: number, responseId: string, input: number, output: number) => ({
      timestamp: at(second),
      type: "token_usage_record",
      payload: {
        thread_id: THREAD,
        response_id: responseId,
        usage: { input_tokens: input, output_tokens: output, total_tokens: input + output },
      },
    });
    await writeFile(join(sessions, "s.jsonl"), jsonl([
      meta(THREAD, 0),
      { timestamp: at(0), type: "turn_context", payload: { model: "gpt-6.3-astra" } },
      // An ordinary request: its record is covered by the token_count after it.
      record(1, "resp_normal", 100, 10),
      tokenCount(2, 100, 10, 110),
      // A remote compaction: a record and a marker, and no token_count at all.
      record(3, "resp_remote", 5_000, 500),
      { timestamp: at(4), type: "compacted", payload: { message: "", compaction_response_id: "resp_remote" } },
      // A local compaction: the token_count between record and marker already has it.
      record(5, "resp_local", 7_000, 700),
      tokenCount(6, 7_000, 700, 7_810),
      { timestamp: at(7), type: "compacted", payload: { message: "", compaction_response_id: "resp_local" } },
      // A marker with no response (null) matches nothing.
      { timestamp: at(8), type: "compacted", payload: { message: "", compaction_response_id: null } },
    ]));

    const result = await collectUsageEntries({ sources: ["codex"] });

    expect(result.entries).toHaveLength(3);
    expect(totalTokens(result.entries)).toBe(110 + 5_500 + 7_700);
  });

  it("resumes a growing rollout instead of re-reading it", async () => {
    const { sessions } = await codexHome();
    const file = join(sessions, "s.jsonl");
    await writeFile(file, jsonl([meta(THREAD, 0), settings(0, "priority"), tokenCount(1, 100, 10, 110)]));
    const cacheDir = await mkdtemp(join(tmpdir(), "ccclub-codex-cache-"));
    tempDirs.push(cacheDir);
    const openScanCache = createScanCacheFactory(cacheDir);
    const first = await collectUsageEntries({ sources: ["codex"], openScanCache });
    expect(first.entries).toHaveLength(1);

    const scan = vi.spyOn(shared, "scanJsonl");
    // Cumulative-only rows: correct only if the baseline survived the resume.
    await appendFile(file, jsonl([{
      timestamp: at(5),
      type: "event_msg",
      payload: {
        type: "token_count",
        info: { total_token_usage: { input_tokens: 400, output_tokens: 40, total_tokens: 440 } },
      },
    }]));
    const grown = await collectUsageEntries({ sources: ["codex"], openScanCache });

    expect(scan.mock.calls.at(-1)?.[2]?.start).toBeGreaterThan(0);
    const fresh = await collectUsageEntries({ sources: ["codex"] });
    expect(grown.entries).toEqual(fresh.entries);
    // 440 cumulative − 110 already counted; model and tier carried over too.
    expect(grown.entries.find((entry) => entry.timestamp === at(5))).toMatchObject({
      model: "gpt-6.3-astra",
      inputTokens: 300,
      outputTokens: 30,
      totalTokens: 330,
    });
    expect(grown.entries.find((entry) => entry.timestamp === at(5))!.costUSD).toBeCloseTo(
      2 * createCostCalculator(PRICING_SNAPSHOT)("gpt-6.3-astra", 300, 30, 0, 0),
      12,
    );
  });
});

describe("mayMatterToCodexScan / parseCompactedRow", () => {
  const row = (value: unknown) => Buffer.from(JSON.stringify(value));

  it("reads the rows that carry usage, turns, models and tiers", () => {
    expect(mayMatterToCodexScan(row(meta(THREAD, 0)))).toBe(true);
    expect(mayMatterToCodexScan(row(tokenCount(1, 1, 1, 2)))).toBe(true);
    expect(mayMatterToCodexScan(row(settings(1, "priority")))).toBe(true);
    expect(mayMatterToCodexScan(row({ timestamp: at(1), ordinal: 7, type: "turn_context", payload: { model: "x" } }))).toBe(true);
    expect(mayMatterToCodexScan(row({ timestamp: at(1), type: "token_usage_record", payload: {} }))).toBe(true);
    expect(mayMatterToCodexScan(row({ timestamp: at(1), type: "compacted", payload: {} }))).toBe(true);
    expect(mayMatterToCodexScan(row({ timestamp: at(1), type: "event_msg", payload: { type: "task_started" } }))).toBe(true);
  });

  it("skips tool traffic without parsing it", () => {
    const output = "o".repeat(100_000);
    expect(mayMatterToCodexScan(row({ timestamp: at(1), type: "response_item", payload: { type: "function_call_output", output } }))).toBe(false);
    expect(mayMatterToCodexScan(row({ timestamp: at(1), type: "event_msg", payload: { type: "item_completed", item: { output } } }))).toBe(false);
    expect(mayMatterToCodexScan(row({ timestamp: at(1), type: "world_state", payload: { output } }))).toBe(false);
  });

  it("parses anything whose envelope it cannot make out", () => {
    // payload first: the row's own type is somewhere past it.
    expect(mayMatterToCodexScan(Buffer.from('{"payload":{"type":"token_count","info":{}},"type":"event_msg"}'))).toBe(true);
    expect(mayMatterToCodexScan(Buffer.from('{"something":"else"}'))).toBe(true);
  });

  it("pulls the response ID out of a compacted row without parsing its history", () => {
    const history = Array.from({ length: 2_000 }, (_, i) => ({
      type: "message",
      content: `turn ${i} said "compaction_response_id": "not-this-one"`,
    }));
    const compacted = {
      timestamp: at(1),
      ordinal: 12,
      type: "compacted",
      payload: { message: "", replacement_history: history, window_number: 2, compaction_response_id: "resp_real" },
    };
    expect(parseCompactedRow(row(compacted))).toEqual({
      type: "compacted",
      payload: { compaction_response_id: "resp_real" },
    });
    expect(parseCompactedRow(row({ ...compacted, payload: { ...compacted.payload, compaction_response_id: null } })))
      .toEqual({ type: "compacted", payload: {} });
    // Not a compacted row: left to the ordinary parse.
    expect(parseCompactedRow(row(tokenCount(1, 1, 1, 2)))).toBeUndefined();
  });
});

describe("ownCodexEvents", () => {
  const usage = (n: number) => ({ input: n, cached: 0, cacheWrite: 0, output: 1, reasoning: 0, total: n + 1 });
  const event = (n: number, extra: Record<string, unknown> = {}) => ({
    timestamp: at(n),
    model: "gpt-6.3-astra",
    ...usage(n),
    ...extra,
  });

  it("drops the leading run that equals the start of the parent's stream", () => {
    const own = ownCodexEvents(
      { threadId: "child", spawned: false, events: [event(1), event(2), event(9)], markers: [] },
      [usage(1), usage(2), usage(3)],
    );
    expect(own.events.map((e) => e.input)).toEqual([9]);
    expect(own.ownFrom).toBe(2);
  });

  it("drops a leading run that equals the tail of a compacted parent", () => {
    const own = ownCodexEvents(
      { threadId: "child", spawned: false, events: [event(4), event(5), event(9)], markers: [] },
      [usage(1), usage(2), usage(3), usage(4), usage(5)],
    );
    expect(own.events.map((e) => e.input)).toEqual([9]);
  });

  it("drops rows the thread markers prove were copied, even with no parent log", () => {
    const own = ownCodexEvents(
      {
        threadId: "child",
        spawned: false,
        events: [event(1), event(2), event(3), event(4)],
        markers: [
          { at: 1, record: false, threadId: "parent" },   // from here: another thread's rows
          { at: 3, record: false, threadId: "child" },    // from here: this thread's own
        ],
      },
      [],
    );
    // Row 0 precedes any marker: unproven, so it is kept.
    expect(own.events.map((e) => e.input)).toEqual([1, 4]);
  });

  it("stops looking for copied history at the first usage record of its own thread", () => {
    const own = ownCodexEvents(
      {
        threadId: "child",
        spawned: false,
        events: [event(1), event(1), event(1)],
        markers: [{ at: 1, record: true, threadId: "child" }],
      },
      [usage(1), usage(1), usage(1)],
    );
    // Only the row before the record can be inherited.
    expect(own.events).toHaveLength(2);
  });

  it("never drops compaction usage, which is deduplicated by response ID instead", () => {
    const own = ownCodexEvents(
      { threadId: "child", spawned: false, events: [event(1, { responseId: "resp_c" }), event(1)], markers: [] },
      [usage(1)],
    );
    expect(own.events.map((e) => e.responseId)).toEqual(["resp_c"]);
  });
});

describe("settleCodexEvents", () => {
  const event = (second: number, extra: Record<string, unknown> = {}) => ({
    timestamp: at(second),
    model: "gpt-6.3-astra",
    input: 100,
    cached: 0,
    cacheWrite: 0,
    output: 10,
    reasoning: 0,
    total: 110,
    ...extra,
  });

  it("collapses the same request found in unrelated files", () => {
    // A rollout and its archived copy under another name.
    const settled = settleCodexEvents([
      { events: [event(1), event(2)], threadId: "a" },
      { events: [event(1), event(2)], threadId: "a-archived" },
    ]);
    expect(settled).toHaveLength(2);
    expect(settled.every((attribution) => attribution.file === 0)).toBe(true);
  });

  it("keeps identical requests a single rollout really sent twice", () => {
    expect(settleCodexEvents([{ events: [event(1), event(1)], threadId: "a" }])).toHaveLength(2);
  });

  it("counts a fork and its ancestor separately when both sent the same request", () => {
    const settled = settleCodexEvents([
      { events: [event(1)], threadId: "parent" },
      { events: [event(1)], threadId: "child", lineageParentId: "parent" },
      // Unrelated to either: a copy of the parent's, at the same depth.
      { events: [event(1)], threadId: "stranger" },
    ]);
    expect(settled).toHaveLength(2);
  });

  it("dedupes compaction usage by response ID across files", () => {
    const settled = settleCodexEvents([
      { events: [event(1, { responseId: "resp_1" })], threadId: "parent" },
      { events: [event(5, { responseId: "resp_1" })], threadId: "child", lineageParentId: "parent" },
    ]);
    expect(settled).toHaveLength(1);
    expect(settled[0].file).toBe(0);
  });

  it("pairs a recordless copy with the recorded request it is a copy of", () => {
    const settled = settleCodexEvents([
      { events: [event(1, { recordResponseId: "resp_1" })], threadId: "a" },
      // An archived copy written before records existed.
      { events: [event(1)], threadId: "a-archived" },
    ]);
    expect(settled).toHaveLength(1);
    expect(settled[0].event.recordResponseId).toBe("resp_1");
  });

  it("merges the tier recorded by any copy of a request", () => {
    const settled = settleCodexEvents([
      { events: [event(1)], threadId: "a" },
      { events: [event(1, { tier: "fast" })], threadId: "b" },
    ]);
    expect(settled).toHaveLength(1);
    expect(settled[0].tier).toBe("fast");
  });
});
