import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SOURCES, PRICING_SNAPSHOT, createCostCalculator } from "@ccclub/shared";
import { collectUsageEntries } from "../collector.js";
import { aggregateToBlocks } from "../aggregator.js";
import { createScanCacheFactory } from "../scan-cache.js";
import { geminiUsageFact } from "../sources/gemini.js";

const tempDirs: string[] = [];

async function geminiTmp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ccclub-gemini-"));
  tempDirs.push(dir);
  vi.stubEnv("GEMINI_DATA_DIR", dir);
  return dir;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function response(id: string, timestamp: string, tokens: Record<string, number>, model = "gemini-3-pro-preview") {
  return { id, timestamp, type: "gemini", content: "…", model, tokens };
}

const prompt = (id: string, timestamp: string) => ({ id, timestamp, type: "user", content: "do the thing" });

describe("geminiUsageFact", () => {
  it("splits cached tokens out of an input count that includes them", () => {
    // total = input + output + thoughts + tool, so `input` already holds `cached`.
    const fact = geminiUsageFact(
      response("m1", "2025-11-21T07:58:12.599Z", { input: 8541, output: 23, cached: 6413, thoughts: 25, tool: 0, total: 8589 }),
      "session-1",
    );
    expect(fact).toMatchObject({
      source: "gemini",
      model: "gemini-3-pro-preview",
      inputTokens: 2128,
      cacheReadTokens: 6413,
      outputTokens: 23,
      reasoningTokens: 25,
      totalTokens: 8589,
      requestId: "gemini:session-1:m1",
    });
  });

  it("leaves input alone when the total shows cached tokens were counted separately", () => {
    const fact = geminiUsageFact(
      response("m2", "2025-11-21T08:00:00.000Z", { input: 1000, output: 100, cached: 400, thoughts: 0, tool: 0, total: 1500 }),
      "session-1",
    );
    expect(fact).toMatchObject({ inputTokens: 1000, cacheReadTokens: 400, totalTokens: 1500 });
  });

  it("counts tool-use prompt tokens as input and reads the older field names", () => {
    const fact = geminiUsageFact(
      { id: "m3", timestamp: "2025-11-21T08:00:00.000Z", model: "gemini-2.5-flash", tokens: { prompt_tokens: 500, candidates_tokens: 50, tool_tokens: 30, thoughts_tokens: 5 } },
      "session-1",
    );
    expect(fact).toMatchObject({ inputTokens: 530, outputTokens: 50, reasoningTokens: 5, totalTokens: 585 });
  });

  it("ignores rows without usage, a model, or a usable time", () => {
    expect(geminiUsageFact(prompt("u1", "2025-11-21T08:00:00.000Z"), "s")).toBeNull();
    expect(geminiUsageFact({ id: "x", timestamp: "2025-11-21T08:00:00.000Z", tokens: { input: 1 } }, "s")).toBeNull();
    expect(geminiUsageFact({ id: "x", model: "gemini-2.5-pro", tokens: { input: 1 } }, "s")).toBeNull();
    expect(geminiUsageFact(response("m4", "2025-11-21T08:00:00.000Z", { input: 0, output: 0, cached: 0, total: 0 }), "s")).toBeNull();
  });
});

describe("Gemini CLI collection", () => {
  it("is collected by default", () => {
    expect(DEFAULT_SOURCES).toContain("gemini");
  });

  it("reads session documents and prices thoughts as output", async () => {
    const root = await geminiTmp();
    const chats = join(root, "89f163ebc93d", "chats");
    await mkdir(chats, { recursive: true });
    await writeFile(join(chats, "session-2025-11-21T07-53-a30e3646.json"), JSON.stringify({
      sessionId: "a30e3646-full-id",
      projectHash: "89f163ebc93d",
      startTime: "2025-11-21T07:53:00.000Z",
      messages: [
        prompt("u1", "2025-11-21T07:57:00.000Z"),
        response("m1", "2025-11-21T07:58:12.599Z", { input: 8541, output: 23, cached: 6413, thoughts: 25, tool: 0, total: 8589 }),
        prompt("u2", "2025-11-21T08:01:00.000Z"),
        response("m2", "2025-11-21T08:02:21.622Z", { input: 8923, output: 299, cached: 6437, thoughts: 820, tool: 0, total: 10042 }),
      ],
    }));
    // Gemini CLI also keeps a bare prompt array beside the chats: no usage.
    await writeFile(join(root, "89f163ebc93d", "logs.json"), JSON.stringify([{ sessionId: "x", message: "hi" }]));

    const calculateCost = createCostCalculator(PRICING_SNAPSHOT);
    const result = await collectUsageEntries({ sources: ["gemini"], calculateCost });

    expect(result.entries).toHaveLength(2);
    expect(result.humanTurns).toHaveLength(2);
    expect(result.entries.every((entry) => entry.sessionId === "a30e3646-full-id")).toBe(true);
    const p = PRICING_SNAPSHOT.models["gemini-3-pro-preview"];
    expect(result.entries[0].costUSD).toBeCloseTo(
      (2128 * p.input + 6413 * p.cacheRead + (23 + 25) * p.output) / 1_000_000,
      12,
    );
    const blocks = aggregateToBlocks(result.entries, result.humanTurns);
    expect(blocks.every((block) => block.source === "gemini")).toBe(true);
    expect(blocks.reduce((sum, block) => sum + (block.chatCount ?? 0), 0)).toBe(2);
  });

  it("reads the line-per-record format and counts a response once across checkpoints", async () => {
    const root = await geminiTmp();
    const chats = join(root, "project-b", "chats");
    await mkdir(chats, { recursive: true });
    const rows = [
      { sessionId: "jsonl-session", startTime: "2026-06-01T10:00:00.000Z" },
      prompt("u1", "2026-06-01T10:00:01.000Z"),
      response("m1", "2026-06-01T10:00:05.000Z", { input: 100, output: 10, cached: 0, total: 110 }, "gemini-4-neon"),
    ];
    await writeFile(join(chats, "session-a.jsonl"), rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    // A checkpoint of the same session, one response further along.
    await writeFile(join(chats, "session-a-checkpoint.jsonl"), [
      ...rows,
      response("m2", "2026-06-01T10:01:00.000Z", { input: 200, output: 20, cached: 0, total: 220 }, "gemini-4-neon"),
    ].map((row) => JSON.stringify(row)).join("\n") + "\n");

    const cacheDir = await mkdtemp(join(tmpdir(), "ccclub-gemini-cache-"));
    tempDirs.push(cacheDir);
    const openScanCache = createScanCacheFactory(cacheDir);
    const cold = await collectUsageEntries({ sources: ["gemini"], openScanCache });
    const hot = await collectUsageEntries({ sources: ["gemini"], openScanCache });

    expect(cold.entries.map((entry) => entry.totalTokens).sort((a, b) => a - b)).toEqual([110, 220]);
    expect(cold.humanTurns).toHaveLength(1);
    expect(hot.entries).toEqual(cold.entries);
    expect(cold.warnings).toEqual([]);
  });

  it("finds nothing, quietly, when Gemini CLI was never used", async () => {
    await geminiTmp();
    const result = await collectUsageEntries({ sources: ["gemini"] });
    expect(result.entries).toEqual([]);
    expect(result.warnings).toEqual([]);
  });
});
