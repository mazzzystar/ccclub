import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PRICING_SNAPSHOT, createCostCalculator } from "@ccclub/shared";
import { collectUsageEntries } from "../collector.js";
import { createScanCacheFactory } from "../scan-cache.js";
import {
  mayCarryClaudeUsageOrTurn,
  packClaudeScan,
  parseClaudeRowWithoutContent,
  unpackClaudeScan,
} from "../sources/claude.js";
import * as shared from "../sources/shared.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ccclub-claude-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const SESSION = "0b3f6c2e-0000-4000-8000-000000000001";

function assistantRow(index: number, extra: { content?: unknown[]; usage?: Record<string, unknown> } = {}) {
  return {
    parentUuid: `parent-${index}`,
    isSidechain: false,
    sessionId: SESSION,
    version: "2.1.316",
    message: {
      model: "claude-opus-5-5",
      id: `msg_${index}`,
      type: "message",
      role: "assistant",
      content: extra.content ?? [{ type: "text", text: `reply ${index}` }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: {
        input_tokens: 10 + index,
        output_tokens: 100 + index,
        cache_creation_input_tokens: 1_000,
        cache_read_input_tokens: 50_000,
        cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1_000 },
        ...extra.usage,
      },
    },
    requestId: `req_${index}`,
    type: "assistant",
    uuid: `uuid-${index}`,
    timestamp: new Date(Date.UTC(2026, 11, 1, 10, 0, index)).toISOString(),
  };
}

function userRow(index: number, content: unknown) {
  return {
    parentUuid: `parent-u-${index}`,
    isSidechain: false,
    sessionId: SESSION,
    type: "user",
    message: { role: "user", content },
    uuid: `uuid-u-${index}`,
    timestamp: new Date(Date.UTC(2026, 11, 1, 9, 0, index)).toISOString(),
  };
}

const line = (value: unknown) => Buffer.from(JSON.stringify(value));

describe("mayCarryClaudeUsageOrTurn", () => {
  it("accepts usage rows and typed prompts", () => {
    expect(mayCarryClaudeUsageOrTurn(line(assistantRow(1)))).toBe(true);
    expect(mayCarryClaudeUsageOrTurn(line(userRow(1, "please fix the bug")))).toBe(true);
    expect(mayCarryClaudeUsageOrTurn(line(userRow(2, [{ type: "text", text: "and this" }])))).toBe(true);
  });

  it("turns down rows that can be neither", () => {
    expect(mayCarryClaudeUsageOrTurn(line({ type: "api-request-blob", message: { role: "user", content: "x".repeat(50_000) } }))).toBe(false);
    expect(mayCarryClaudeUsageOrTurn(line({ type: "file-history-snapshot", snapshot: { a: 1 } }))).toBe(false);
    expect(mayCarryClaudeUsageOrTurn(line({ parentUuid: null, type: "attachment", attachment: { text: "x".repeat(20_000) } }))).toBe(false);
  });

  it("skips a large tool result without reading past its first bytes", () => {
    const toolResult = userRow(3, [
      { tool_use_id: "toolu_1", type: "tool_result", content: [{ type: "text", text: "x".repeat(200_000) }] },
    ]);
    expect(mayCarryClaudeUsageOrTurn(line(toolResult))).toBe(false);
  });

  it("still parses small tool results, where the exact check is cheap", () => {
    const small = userRow(4, [{ tool_use_id: "toolu_1", type: "tool_result", content: "ok" }]);
    expect(mayCarryClaudeUsageOrTurn(line(small))).toBe(true);
  });

  it("keeps a large typed prompt, even one that mentions tool_result", () => {
    expect(mayCarryClaudeUsageOrTurn(line(userRow(5, "paste: " + "y".repeat(100_000))))).toBe(true);
    expect(mayCarryClaudeUsageOrTurn(line(userRow(6, "why did tool_result fail? " + "z".repeat(100_000))))).toBe(true);
  });

  it("never turns down an assistant row for what its reply quotes", () => {
    // A reply whose tool call arguments look like a user tool-result row.
    const tricky = assistantRow(7, {
      content: [{
        type: "tool_use",
        id: "toolu_2",
        name: "Write",
        input: { type: "user", role: "user", note: "tool_result", body: "w".repeat(100_000) },
      }],
    });
    expect(mayCarryClaudeUsageOrTurn(line(tricky))).toBe(true);
  });
});

describe("parseClaudeRowWithoutContent", () => {
  it("yields the same envelope and usage as a full parse, minus the reply", () => {
    const row = assistantRow(1, {
      content: [
        { type: "thinking", thinking: 'nested ] and "quotes" \\ and [brackets]'.repeat(200) },
        { type: "tool_use", id: "toolu_3", name: "Bash", input: { command: "echo ']'", list: [1, [2, 3]] } },
      ],
    });
    const trimmed = parseClaudeRowWithoutContent(line(row)) as typeof row;
    expect(trimmed.message.content).toBeNull();
    expect({ ...trimmed, message: { ...trimmed.message, content: row.message.content } }).toEqual(row);
  });

  it("declines rows it should not trim", () => {
    // Too small to be worth it.
    expect(parseClaudeRowWithoutContent(line(assistantRow(2)))).toBeUndefined();
    // A user row: whether it is a turn is decided by its content.
    expect(parseClaudeRowWithoutContent(line(userRow(1, [{ type: "text", text: "t".repeat(5_000) }])))).toBeUndefined();
    // Not JSON at all.
    expect(parseClaudeRowWithoutContent(Buffer.from('"message":{"content":[' + "x".repeat(2_000)))).toBeUndefined();
  });

  it("handles a content array that is not followed by stop_reason", () => {
    const row = assistantRow(3, { content: [{ type: "text", text: "p".repeat(3_000) }] });
    const reordered = {
      ...row,
      message: {
        model: row.message.model,
        id: row.message.id,
        role: "assistant",
        usage: row.message.usage,
        content: row.message.content,
      },
    };
    const trimmed = parseClaudeRowWithoutContent(line(reordered)) as typeof reordered;
    expect(trimmed.message.usage).toEqual(row.message.usage);
    expect(trimmed.message.content).toBeNull();
  });
});

describe("packClaudeScan / unpackClaudeScan", () => {
  it("roundtrips rows, turns and the resume point", () => {
    const scan = {
      rows: [
        {
          entry: {
            source: "claude" as const,
            timestamp: "2026-12-01T10:00:00.000Z",
            sessionId: SESSION,
            requestId: "req_1",
            model: "claude-opus-5-5",
            inputTokens: 10,
            outputTokens: 20,
            cacheCreationTokens: 30,
            cacheCreation1hTokens: 30,
            cacheReadTokens: 40,
            totalTokens: 100,
            pricingTier: "fast" as const,
          },
          messageId: "msg_1",
          isSidechain: true,
        },
        {
          entry: {
            source: "claude" as const,
            timestamp: "2026-12-01T10:00:05.000Z",
            sessionId: "another-session",
            requestId: undefined,
            model: "claude-haiku-5-5",
            inputTokens: 1,
            outputTokens: 2,
            cacheCreationTokens: 0,
            cacheCreation1hTokens: 0,
            cacheReadTokens: 3,
            totalTokens: 6,
            reportedCostUSD: 0.5,
          },
          messageId: undefined,
          isSidechain: false,
        },
      ],
      turns: [{ source: "claude" as const, timestamp: "2026-12-01T09:59:00.000Z", key: `claude:${SESSION}:2026-12-01T09:59:00.000Z` }],
    };
    const packed = packClaudeScan(scan, { offset: 1234, anchor: "ab" });
    expect(packed.offset).toBe(1234);
    expect(packed.sessions).toEqual([SESSION, "another-session"]);
    expect(unpackClaudeScan(JSON.parse(JSON.stringify(packed)))).toEqual(scan);
  });
});

describe("Claude collection", () => {
  async function project(rows: unknown[]): Promise<{ home: string; file: string; cacheDir: string }> {
    const home = await makeTempDir();
    const dir = join(home, "projects", "p");
    await mkdir(dir, { recursive: true });
    const file = join(dir, `${SESSION}.jsonl`);
    await writeFile(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    vi.stubEnv("CLAUDE_CONFIG_DIR", home);
    return { home, file, cacheDir: await makeTempDir() };
  }

  it("prices fast-mode requests at the model's fast rate", async () => {
    await project([assistantRow(1), assistantRow(2, { usage: { speed: "fast" } })]);
    const calculateCost = createCostCalculator(PRICING_SNAPSHOT);
    const result = await collectUsageEntries({ sources: ["claude"], calculateCost });
    const [standard, fast] = result.entries.sort((a, b) => (a.timestamp < b.timestamp ? -1 : 1));
    // Opus 5.5 fast mode is 2x; the two rows differ by one token each way.
    expect(PRICING_SNAPSHOT.models["claude-opus-5-5"].fastMultiplier).toBe(2);
    expect(fast.costUSD).toBeGreaterThan(standard.costUSD * 1.99);
    expect(fast.costUSD).toBeCloseTo(
      2 * calculateCost("claude-opus-5-5", fast.inputTokens, fast.outputTokens, 1_000, 50_000, 0, 1_000),
      10,
    );
    // The tier is how the entry is priced, not part of what is uploaded.
    expect(fast).not.toHaveProperty("pricingTier");
  });

  it("counts a row the same whether it was trimmed, parsed whole, or read from cache", async () => {
    const big = assistantRow(1, { content: [{ type: "text", text: "q".repeat(50_000) }] });
    const { cacheDir } = await project([userRow(1, "hello"), big, assistantRow(2)]);
    const openScanCache = createScanCacheFactory(cacheDir);
    const cold = await collectUsageEntries({ sources: ["claude"], openScanCache });
    const hot = await collectUsageEntries({ sources: ["claude"], openScanCache });
    const uncached = await collectUsageEntries({ sources: ["claude"] });
    expect(cold.entries).toHaveLength(2);
    expect(cold.humanTurns).toHaveLength(1);
    expect(hot.entries).toEqual(cold.entries);
    expect(uncached.entries).toEqual(cold.entries);
    expect(hot.humanTurns).toEqual(cold.humanTurns);
  });

  it("reads only what was appended to a transcript that grew", async () => {
    const { file, cacheDir } = await project([userRow(1, "first"), assistantRow(1)]);
    const openScanCache = createScanCacheFactory(cacheDir);
    const first = await collectUsageEntries({ sources: ["claude"], openScanCache });
    expect(first.entries).toHaveLength(1);

    const scan = vi.spyOn(shared, "scanJsonl");
    await appendFile(file, JSON.stringify(userRow(2, "second")) + "\n" + JSON.stringify(assistantRow(2)) + "\n");
    const grown = await collectUsageEntries({ sources: ["claude"], openScanCache });

    expect(grown.entries).toHaveLength(2);
    expect(grown.humanTurns).toHaveLength(2);
    // Resumed past the rows it had already read…
    expect(scan.mock.calls.at(-1)?.[2]?.start).toBeGreaterThan(0);
    // …to exactly what a from-scratch read produces.
    const fresh = await collectUsageEntries({ sources: ["claude"] });
    expect(grown.entries).toEqual(fresh.entries);
    expect(grown.humanTurns).toEqual(fresh.humanTurns);
  });

  it("starts over when a transcript was rewritten rather than appended to", async () => {
    const { file, cacheDir } = await project([assistantRow(1), assistantRow(2)]);
    const openScanCache = createScanCacheFactory(cacheDir);
    expect((await collectUsageEntries({ sources: ["claude"], openScanCache })).entries).toHaveLength(2);

    // Longer than before, but different bytes where the old scan stopped.
    await writeFile(file, [assistantRow(7), assistantRow(8), assistantRow(9)].map((row) => JSON.stringify(row)).join("\n") + "\n");
    const rewritten = await collectUsageEntries({ sources: ["claude"], openScanCache });
    expect(rewritten.entries.map((entry) => entry.requestId).sort()).toEqual(["req_7", "req_8", "req_9"]);
  });

  it("does not count a half-written final row twice once it is completed", async () => {
    const complete = JSON.stringify(assistantRow(2));
    const { file, cacheDir } = await project([assistantRow(1)]);
    // The writer is mid-row: valid JSON so far, but no newline yet.
    await appendFile(file, complete);
    const openScanCache = createScanCacheFactory(cacheDir);
    const during = await collectUsageEntries({ sources: ["claude"], openScanCache });
    expect(during.entries).toHaveLength(2);
    // Cached and re-read without change: the unterminated row is still there.
    expect((await collectUsageEntries({ sources: ["claude"], openScanCache })).entries).toHaveLength(2);

    await appendFile(file, "\n" + JSON.stringify(assistantRow(3)) + "\n");
    const after = await collectUsageEntries({ sources: ["claude"], openScanCache });
    expect(after.entries.map((entry) => entry.requestId).sort()).toEqual(["req_1", "req_2", "req_3"]);
  });
});
