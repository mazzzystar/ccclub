import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OPEN_CLUB_CODE } from "@ccclub/shared";

// Whoever only uses the terminal never sees the site's links to the 2026
// recap. The board ends on one, for as long as the site shows its own.

const home = vi.hoisted(() => ({ path: "" }));
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, homedir: () => home.path };
});
vi.mock("../commands/sync.js", () => ({ needsFullSync: () => false, doSync: async () => "synced" }));
vi.mock("../hook.js", () => ({ isHookInstalled: () => true, installHook: async () => true }));
vi.mock("../heartbeat.js", () => ({ isHeartbeatInstalled: () => true, installHeartbeat: async () => true }));
vi.mock("../statusline-install.js", () => ({ maybeAutoEnableStatusline: async () => "already-done" }));
vi.mock("../usage-limits.js", () => ({ fetchUsageLimits: async () => null }));
vi.mock("../update-check.js", () => ({ getUpdateResult: async () => null }));

const { saveConfig } = await import("../config.js");
const { rankCommand, showGroupBoard } = await import("../commands/rank.js");

const member = (userId: string, displayName: string, rank: number) => ({
  rank, userId, displayName, avatar: "", totalTokens: 1_000_000 / rank, inputTokens: 10, outputTokens: 10,
  costUSD: 12 / rank, models: ["claude-opus-5-5"], chatCount: 4, entryCount: 9,
});
const board = (code: string) => ({
  group: { name: "Lab club", code, memberCount: 2 },
  period: "daily",
  start: "2026-12-26T00:00:00.000Z",
  end: "2026-12-27T00:00:00.000Z",
  rankings: [member("u2", "Bo", 1), member("u1", "Tester", 2)],
});
const me = { apiUrl: "https://ccclub.test", token: "t", userId: "u1", displayName: "Tester" };

let out: string[];

/** What the board printed, without colours. */
const printed = () => out.join("\n").replace(/\u001b\[[0-9;]*m/g, "");

beforeEach(async () => {
  home.path = await mkdtemp(join(tmpdir(), "ccclub-recap-"));
  await mkdir(join(home.path, ".ccclub"));
  out = [];
  vi.spyOn(console, "log").mockImplementation((...args) => { out.push(args.join(" ")); });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL) => {
    const code = /\/api\/rank\/([^?]+)/.exec(String(url))?.[1];
    return { ok: code != null, status: 200, json: async () => board(code ?? "") } as unknown as Response;
  }));
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 11, 26, 12) });
  process.exitCode = undefined;
});

afterEach(async () => {
  process.exitCode = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await rm(home.path, { recursive: true, force: true });
});

describe("the line that leads to the year's recap", () => {
  it("stands under each board, set like the lines above it", async () => {
    await saveConfig({ ...me, groups: ["ABC123", OPEN_CLUB_CODE] });

    await rankCommand({});

    const text = printed();
    expect(text).toContain([
      "  Dashboard: https://ccclub.test/g/ABC123",
      "  Invite:    https://ccclub.test/invite/ABC123",
      "  Your 2026: https://ccclub.test/u/u1/2026?g=ABC123",
    ].join("\n"));
    // The open club's code opens nobody's own page: there it is the club's year.
    expect(text).toContain(`  2026:      https://ccclub.test/g/${OPEN_CLUB_CODE}/2026`);
    expect(text).not.toContain(`/u/u1/2026?g=${OPEN_CLUB_CODE}`);
  });

  it("is gone when the site's own links are, and never in what a script reads", async () => {
    await saveConfig({ ...me, groups: ["ABC123"] });

    await rankCommand({ json: true });
    expect(out.join("\n")).not.toContain("/2026");

    out = [];
    vi.setSystemTime(Date.UTC(2027, 1, 1));
    await rankCommand({});
    expect(printed()).toContain("  Invite:    https://ccclub.test/invite/ABC123");
    expect(printed()).not.toContain("/2026");
  });

  it("is left off the board shown right after setup", async () => {
    await showGroupBoard(me, "ABC123");

    expect(printed()).toContain("  Dashboard: https://ccclub.test/g/ABC123");
    expect(printed()).not.toContain("/2026");
  });
});
