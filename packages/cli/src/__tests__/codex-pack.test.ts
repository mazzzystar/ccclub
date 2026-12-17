import { describe, it, expect } from "vitest";
import { packCodexScan, unpackCodexScan } from "../sources/codex.js";

function event(overrides: Record<string, unknown> = {}) {
  return {
    timestamp: "2026-07-27T09:04:11.366Z",
    model: "gpt-5.6-sol",
    input: 29_321,
    cached: 11_008,
    cacheWrite: 0,
    output: 627,
    reasoning: 223,
    total: 29_948,
    ...overrides,
  };
}

function scanWith(events: Array<Record<string, unknown>>) {
  return {
    threadId: "019fa2d1-0000-7000-8000-000000000000",
    parentId: undefined,
    lineageParentId: undefined,
    forkedAtMs: 1_785_300_000_000,
    spawned: false,
    events,
    markers: [{ at: 0, record: false, threadId: "019fa2d1-0000-7000-8000-000000000000" }],
    turns: [{
      turn: { source: "codex", timestamp: "2026-07-27T09:04:00.000Z", key: "codex:turn-1:2026-07-27T09:04:00.000Z" },
      at: 0,
      task: true,
    }],
  } as never;
}

describe("packCodexScan / unpackCodexScan", () => {
  it("roundtrips a typical scan exactly", () => {
    const scan = scanWith([
      event(),
      event({ timestamp: "2026-07-27T09:05:02.101Z", input: 900, total: 12_530, tier: "fast" }),
      event({ timestamp: "2026-07-27T09:06:40.000Z", model: "gpt-5.6-terra", tier: "standard" }),
    ]);
    const packed = packCodexScan(scan);
    expect(unpackCodexScan(packed)).toEqual(scan);
    expect(packed.packedEvents.models).toEqual(["gpt-5.6-sol", "gpt-5.6-terra"]);
    // 0 = the rollout recorded no tier, which is not the same as "standard".
    expect(packed.packedEvents.tier).toEqual([0, 2, 1]);
  });

  it("roundtrips an empty scan", () => {
    const scan = scanWith([]);
    expect(unpackCodexScan(packCodexScan(scan))).toEqual(scan);
  });

  it("keeps compaction and record IDs on the events they belong to", () => {
    const scan = scanWith([
      event(),
      event({ timestamp: "2026-07-27T09:05:00.000Z", responseId: "resp_compaction" }),
      event({ timestamp: "2026-07-27T09:06:00.000Z", recordResponseId: "resp_settled", cacheWrite: 512 }),
    ]);
    const packed = packCodexScan(scan);
    expect(packed.packedEvents.responseIds).toEqual([[1, "resp_compaction"]]);
    expect(packed.packedEvents.recordResponseIds).toEqual([[2, "resp_settled"]]);
    expect(unpackCodexScan(packed)).toEqual(scan);
  });

  it("is dramatically smaller than the object form", () => {
    const events = Array.from({ length: 500 }, (_, i) =>
      event({ timestamp: new Date(1_785_300_000_000 + i * 60_000).toISOString(), input: 1_000 + i }));
    const scan = scanWith(events);
    const packedBytes = JSON.stringify(packCodexScan(scan)).length;
    const plainBytes = JSON.stringify(scan).length;
    expect(unpackCodexScan(packCodexScan(scan))).toEqual(scan);
    expect(packedBytes).toBeLessThan(plainBytes * 0.5);
  });

  it("does not hand the resume state back as part of the scan", () => {
    const scan = scanWith([event()]);
    const packed = {
      ...packCodexScan(scan),
      resume: {
        offset: 10,
        anchor: "00",
        rowNumber: 1,
        previousTotals: null,
        compactedResponseIds: [],
        pendingRecords: [],
        emittedResponseIds: [],
        latestRecordAwaitsSnapshot: false,
        seenFallbackTurns: [],
      },
    };
    expect(unpackCodexScan(packed)).toEqual(scan);
  });
});
