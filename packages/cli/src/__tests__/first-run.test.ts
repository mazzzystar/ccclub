import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, truncate, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { backfillNote, startOfDay } from "../commands/first-run.js";
import { backfillText } from "../commands/sync.js";

// Setup shows the board after reading only the recent logs and reads the rest
// afterwards. People close the terminal in between, so these run the real
// command in a process of its own and kill it there.

const CLI = fileURLToPath(new URL("../index.ts", import.meta.url));
const TSX = import.meta.resolve("tsx");
const DAY_MS = 24 * 60 * 60 * 1000;

let root: string;
let bin: string;
let server: Server;
let apiUrl: string;
/** Bodies of the uploads, exactly as sent. */
let uploads: string[];
/** Called when the board is asked for, before it is answered. */
let onBoard: () => void;
let status: number;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ccclub-first-run-"));
  uploads = [];
  onBoard = () => {};
  status = 200;

  // Setup installs a LaunchAgent and a global package. HOME does not contain
  // either of those commands, so they must not be the real ones.
  bin = join(root, "bin");
  await mkdir(bin);
  for (const name of ["launchctl", "npm", "npx", "security"]) {
    await writeFile(join(bin, name), "#!/bin/sh\nexit 0\n");
    await chmod(join(bin, name), 0o755);
  }

  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const path = new URL(req.url ?? "/", "http://localhost").pathname;
      const reply = (code: number, body: unknown) => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (path === "/api/sync") {
        uploads.push(Buffer.concat(chunks).toString("utf8"));
        return reply(status, status === 200 ? { synced: 1 } : { error: "refused" });
      }
      if (path === "/api/join" || path === "/api/init") return reply(200, { userId: "u1", groupCode: "ABC234", groupName: "Lab club" });
      if (path === "/api/rank/ABC234") {
        onBoard();
        const totalTokens = uploads.flatMap((body) => JSON.parse(body).blocks).reduce((sum, block) => sum + block.totalTokens, 0);
        return reply(200, {
          group: { name: "Lab club", code: "ABC234", memberCount: 1 },
          period: "daily",
          start: new Date().toISOString(),
          end: new Date().toISOString(),
          rankings: [{ rank: 1, userId: "u1", displayName: "Ann", totalTokens, costUSD: 1, chatCount: 0, models: [], entryCount: 1 }],
        });
      }
      reply(404, {});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
  await rm(root, { recursive: true, force: true });
});

function row(id: string, timestamp: number, tokens: number): string {
  return JSON.stringify({
    type: "assistant",
    timestamp: new Date(timestamp).toISOString(),
    sessionId: "s",
    requestId: `req_${id}`,
    message: { id: `msg_${id}`, model: "claude-sonnet-4-5", usage: { input_tokens: tokens, output_tokens: tokens } },
  }) + "\n";
}

/**
 * A home with one log from today and sixty older ones. The older ones end in
 * megabytes of nothing (sparse, so they take no disk) to be worth two passes.
 */
async function makeHome(name: string, now: number, padBytes = 5 * 1024 * 1024): Promise<string> {
  const home = join(root, name);
  const logs = join(home, ".claude", "projects", "p");
  await mkdir(logs, { recursive: true });
  for (let day = 1; day <= 60; day++) {
    const file = join(logs, `old-${day}.jsonl`);
    const then = now - day * DAY_MS;
    const content = row(`old-${day}`, then, day);
    await writeFile(file, content);
    if (padBytes > 0) await truncate(file, content.length + padBytes);
    await utimes(file, new Date(then), new Date(then));
  }
  // Today's session was resumed from yesterday's and repeats its last row.
  await writeFile(join(logs, "today.jsonl"), row("old-1", now - DAY_MS, 1) + row("today", now, 1000));
  return home;
}

function run(home: string, ...args: string[]): { child: ChildProcess; done: Promise<{ code: number | null; output: string }> } {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, PATH: `${bin}:${process.env.PATH}`, TZ: "UTC", CCCLUB_API_URL: apiUrl };
  for (const name of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "CCCLUB_SOURCES", "VITEST"]) delete env[name];
  const child = spawn(process.execPath, ["--import", TSX, CLI, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout?.on("data", (chunk) => { output += String(chunk); });
  child.stderr?.on("data", (chunk) => { output += String(chunk); });
  const done = new Promise<{ code: number | null; output: string }>((resolve) => {
    child.on("close", (code) => resolve({ code, output }));
  });
  return { child, done };
}

/** The upload a single scan of everything makes for the same logs. */
async function referenceUpload(now: number): Promise<string> {
  const home = await makeHome("reference", now);
  await mkdir(join(home, ".ccclub"));
  await writeFile(join(home, ".ccclub", "config.json"), JSON.stringify({ apiUrl, token: "t", userId: "u1", displayName: "Ann", groups: ["ABC234"] }));
  await run(home, "sync", "--silent").done;
  return uploads.splice(0).at(-1)!;
}

describe("first run on a long history", () => {
  it("uploads the recent usage, shows the board, then sends exactly what one full scan would", async () => {
    const now = Date.now();
    const reference = await referenceUpload(now);
    const uploadsAtBoard: number[] = [];
    onBoard = () => uploadsAtBoard.push(uploads.length);

    const { code, output } = await run(await makeHome("home", now), "join", "ABC234", "--name", "Ann").done;

    expect(code).toBe(0);
    expect(uploadsAtBoard[0]).toBe(1);
    expect(uploads).toHaveLength(2);
    const first = JSON.parse(uploads[0]);
    expect(first.blocks.map((block: { totalTokens: number }) => block.totalTokens)).toEqual([2000]);
    expect(first.replaceSources).toBeUndefined();
    expect(JSON.parse(reference).blocks).toHaveLength(61);
    expect(JSON.parse(reference).replaceSources).toContain("claude");
    expect(uploads[1]).toBe(reference);

    // What an agent or a script reads: the board, no spinner, no redraws.
    expect(output).toContain("Lab club");
    expect(output).toContain("/g/ABC234");
    expect(output).toContain("Your full history is synced.");
    expect(output).not.toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]|\u001b\[\d*[AGK]/u);
  }, 60_000);

  it("still sends everything when it is killed between the two", async () => {
    const now = Date.now();
    const reference = await referenceUpload(now);
    const home = await makeHome("home", now);
    // Left behind by an identity that is gone: must not count for the new one.
    const state = join(home, ".ccclub");
    await mkdir(state);
    await writeFile(join(state, "sync-version"), "20");
    await writeFile(join(state, "last-sync"), new Date(now).toISOString());
    await writeFile(join(state, "last-sync-sources.json"), JSON.stringify({ claude: new Date(now).toISOString() }));

    const setup = run(home, "join", "ABC234", "--name", "Ann");
    onBoard = () => setup.child.kill("SIGKILL");
    expect((await setup.done).code).toBeNull();
    onBoard = () => {};

    expect(uploads).toHaveLength(1);
    expect(existsSync(join(state, "sync-version"))).toBe(false);
    expect(existsSync(join(state, "last-sync"))).toBe(false);
    expect(existsSync(join(state, "last-sync-time"))).toBe(false);

    // What the hook and the background job run, straight away.
    await run(home, "sync", "--silent").done;
    expect(uploads).toHaveLength(2);
    expect(uploads[1]).toBe(reference);
    expect(await readFile(join(state, "sync-version"), "utf8")).toBe("20");
  }, 60_000);

  it("fails when the uploads are refused, and still says where the board is", async () => {
    status = 500;
    const { code, output } = await run(await makeHome("home", Date.now()), "join", "ABC234", "--name", "Ann").done;
    expect(code).toBe(1);
    expect(output).toContain("Sync failed: refused");
    expect(output).toContain("/g/ABC234");
  }, 60_000);
});

describe("first run on a short history", () => {
  it("scans once, uploads once, and ends init on the invite", async () => {
    const { code, output } = await run(await makeHome("home", Date.now(), 0), "init", "--name", "Ann").done;
    expect(code).toBe(0);
    expect(uploads).toHaveLength(1);
    expect(JSON.parse(uploads[0]).blocks).toHaveLength(61);
    expect(output.trimEnd().split("\n").at(-1)).toContain("npx ccclub join ABC234");
  }, 60_000);
});

describe("backfillNote", () => {
  it("says it is safe to leave only when something will finish the job", () => {
    expect(backfillNote(true, true)).toContain("background sync will finish it");
    expect(backfillNote(false, true)).toContain("the next time you use Claude Code");
    expect(backfillNote(false, false)).toContain("Keep this open");
  });
});

describe("startOfDay", () => {
  it("is the viewer's midnight, by the server's arithmetic", () => {
    const now = Date.parse("2026-12-25T20:10:00.000Z");
    expect(new Date(startOfDay(now, 0)).toISOString()).toBe("2026-12-25T00:00:00.000Z");
    expect(new Date(startOfDay(now, 540)).toISOString()).toBe("2026-12-25T15:00:00.000Z");
    expect(new Date(startOfDay(now, -480)).toISOString()).toBe("2026-12-25T08:00:00.000Z");
  });
});

describe("backfillText", () => {
  it("never claims more than there is", () => {
    const backfill = { sinceMs: 0, totalBytes: 2 * 1024 ** 3, note: "note" };
    expect(backfillText(1024 ** 3, backfill)).toBe("Reading the rest of your history: 1.0 of 2.0 GB\n  note");
    expect(backfillText(5 * 1024 ** 3, backfill)).toContain("2.0 of 2.0 GB");
  });
});
