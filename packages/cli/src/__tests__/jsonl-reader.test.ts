import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as zlib from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jsonArrayEnd, readAnchor, readJsonlFile, scanJsonl, toIsoTimestamp } from "../sources/shared.js";

const tempDirs: string[] = [];

async function tempFile(name: string, content: string | Buffer): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ccclub-reader-"));
  tempDirs.push(dir);
  const path = join(dir, name);
  await writeFile(path, content);
  return path;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function collect(file: string, options?: Parameters<typeof scanJsonl>[2]) {
  const rows: Array<{ value: unknown; terminated: boolean }> = [];
  const result = await scanJsonl(file, (value, _line, terminated) => {
    rows.push({ value, terminated });
  }, options);
  return { rows, ...result };
}

const zstdCompress = (zlib as unknown as { zstdCompressSync?: (data: Buffer) => Buffer }).zstdCompressSync;

describe("scanJsonl", () => {
  it("reads every row, skipping blank and malformed lines", async () => {
    const file = await tempFile("log.jsonl", '{"a":1}\n\n{not json}\r\n{"a":2}\r\n   \n{"a":3}\n');
    const { rows, error } = await collect(file);
    expect(error).toBeNull();
    expect(rows.map((row) => row.value)).toEqual([{ a: 1 }, { a: 2 }, { a: 3 }]);
  });

  it("hands over a final row that has no newline, and says it is unterminated", async () => {
    const file = await tempFile("log.jsonl", '{"a":1}\n{"a":2}');
    const { rows, endOffset } = await collect(file);
    expect(rows).toEqual([
      { value: { a: 1 }, terminated: true },
      { value: { a: 2 }, terminated: false },
    ]);
    // A resumed scan has to start after the last COMPLETE row.
    expect(endOffset).toBe('{"a":1}\n'.length);
  });

  it("reassembles rows that straddle read chunks", async () => {
    // Larger than the 4 MiB read buffer, with multi-byte text on the seams.
    const big = "é".repeat(3 * 1024 * 1024);
    const rows = [{ id: 1, text: big }, { id: 2, text: big }, { id: 3 }];
    const file = await tempFile("big.jsonl", rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    const { rows: read, error } = await collect(file);
    expect(error).toBeNull();
    expect(read.map((row) => (row.value as { id: number }).id)).toEqual([1, 2, 3]);
    expect((read[1].value as { text: string }).text).toBe(big);
  });

  it("never decodes a line the prefilter turns down", async () => {
    // The rejected line is not even valid JSON: proof it was not parsed.
    const file = await tempFile("log.jsonl", '{"keep":1}\nSKIP this is not json\n{"keep":2}\n');
    let seen = 0;
    const { rows } = await collect(file, {
      accept: (line) => !line.includes(Buffer.from("SKIP")),
      onLine: () => { seen++; },
    });
    expect(rows.map((row) => row.value)).toEqual([{ keep: 1 }, { keep: 2 }]);
    // Skipped rows still count as rows.
    expect(seen).toBe(3);
  });

  it("uses a custom parse and falls back to the full parse when it declines", async () => {
    const file = await tempFile("log.jsonl", '{"n":1}\n{"n":2}\n');
    const { rows } = await collect(file, {
      parse: (line) => (line.includes(Buffer.from('"n":1')) ? { custom: true } : undefined),
    });
    expect(rows.map((row) => row.value)).toEqual([{ custom: true }, { n: 2 }]);
  });

  it("resumes from a byte offset and reports where it stopped", async () => {
    const first = '{"a":1}\n{"a":2}\n';
    const file = await tempFile("log.jsonl", first);
    const initial = await collect(file);
    expect(initial.endOffset).toBe(first.length);

    await appendFile(file, '{"a":3}\n');
    const resumed = await collect(file, { start: initial.endOffset });
    expect(resumed.rows.map((row) => row.value)).toEqual([{ a: 3 }]);
    expect(resumed.endOffset).toBe(first.length + '{"a":3}\n'.length);
  });

  it("answers the error instead of throwing, keeping what it read", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ccclub-reader-"));
    tempDirs.push(dir);
    // A directory with a .jsonl name: the glob returns it and reading fails.
    expect((await collect(dir)).error).toBeInstanceOf(Error);
    expect(await readJsonlFile(join(dir, "missing.jsonl"), () => {})).toBeInstanceOf(Error);
  });

  it.skipIf(zstdCompress == null)("reads a Zstandard-compressed log", async () => {
    const lines = Array.from({ length: 5_000 }, (_, i) => JSON.stringify({ i, pad: "x".repeat(200) }));
    const file = await tempFile("log.jsonl.zst", zstdCompress!(Buffer.from(lines.join("\n") + "\n")));
    const { rows, error } = await collect(file);
    expect(error).toBeNull();
    expect(rows).toHaveLength(5_000);
    expect(rows[4_999].value).toMatchObject({ i: 4_999 });
  });

  it.skipIf(zstdCompress == null)("reads the same rows through the bundled decoder on older Node", async () => {
    const lines = Array.from({ length: 2_000 }, (_, i) => JSON.stringify({ i, text: `row ${i} ünïcödé` }));
    const file = await tempFile("log.jsonl.zst", zstdCompress!(Buffer.from(lines.join("\n") + "\n")));
    const native = await collect(file);
    vi.stubEnv("CCCLUB_FORCE_JS_ZSTD", "1");
    const fallback = await collect(file);
    expect(fallback.error).toBeNull();
    expect(fallback.rows).toEqual(native.rows);
  });

  it.skipIf(zstdCompress == null)("keeps the rows before a truncated compressed stream", async () => {
    const lines = Array.from({ length: 20_000 }, (_, i) => JSON.stringify({ i, pad: String(i).repeat(20) }));
    const compressed = zstdCompress!(Buffer.from(lines.join("\n") + "\n"));
    const file = await tempFile("cut.jsonl.zst", compressed.subarray(0, Math.floor(compressed.length / 2)));
    // Codex may still be writing the file. Whether the decoder reports the
    // short stream or simply stops, the read must not throw and must keep
    // the rows that did come through.
    const { rows } = await collect(file);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(20_000);
    expect(rows[0].value).toMatchObject({ i: 0 });
  });
});

describe("jsonArrayEnd", () => {
  const end = (text: string, open: number) => jsonArrayEnd(Buffer.from(text), open);

  it("finds the bracket that closes the array", () => {
    const text = '{"content":[1,[2,3],{"k":[4]}],"after":[5]}';
    const open = text.indexOf("[");
    expect(text.slice(open, end(text, open) + 1)).toBe('[1,[2,3],{"k":[4]}]');
  });

  it("ignores brackets and escaped quotes inside strings", () => {
    const text = JSON.stringify({ content: ["]", 'say "]" \\', "[[["], tail: 1 });
    const open = text.indexOf("[");
    expect(JSON.parse(text.slice(open, end(text, open) + 1))).toEqual(["]", 'say "]" \\', "[[["]);
  });

  it("returns -1 for an array that never closes", () => {
    expect(end('{"content":[1,"]"', 11)).toBe(-1);
    expect(end('{"content":[1,"unterminated', 11)).toBe(-1);
  });
});

describe("readAnchor", () => {
  it("fingerprints the bytes before an offset and notices a rewrite", async () => {
    const file = await tempFile("log.jsonl", "a".repeat(100) + "\n");
    const anchor = await readAnchor(file, 101);
    expect(anchor).toHaveLength(128);
    await appendFile(file, "more\n");
    expect(await readAnchor(file, 101)).toBe(anchor);
    await writeFile(file, "b".repeat(200) + "\n");
    expect(await readAnchor(file, 101)).not.toBe(anchor);
  });

  it("is empty at offset 0 and null past the end of the file", async () => {
    const file = await tempFile("log.jsonl", "short\n");
    expect(await readAnchor(file, 0)).toBe("");
    expect(await readAnchor(file, 10_000)).toBeNull();
  });
});

describe("toIsoTimestamp canonical fast path", () => {
  it("returns an already-canonical timestamp unchanged", () => {
    expect(toIsoTimestamp("2026-12-17T08:09:10.123Z")).toBe("2026-12-17T08:09:10.123Z");
  });

  it("still validates dates the fast path does not vouch for", () => {
    // Day 29+ depends on the month, so those go through Date.
    expect(toIsoTimestamp("2026-02-30T00:00:00.000Z")).toBe(
      Number.isNaN(new Date("2026-02-30T00:00:00.000Z").getTime())
        ? null
        : new Date("2026-02-30T00:00:00.000Z").toISOString(),
    );
    expect(toIsoTimestamp("2026-13-01T00:00:00.000Z")).toBeNull();
    expect(toIsoTimestamp("2026-12-17T25:00:00.000Z")).toBeNull();
    expect(toIsoTimestamp("2026-12-17T08:09:10Z")).toBe("2026-12-17T08:09:10.000Z");
  });
});
