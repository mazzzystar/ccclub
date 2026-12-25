import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The first `ccclub` after an upgrade re-uploads everything before it shows
// the board. That sync used to run outside any try, so a refused upload or a
// dead network ended in a Node stack trace instead of a leaderboard.

const home = vi.hoisted(() => ({ path: "" }));
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, homedir: () => home.path };
});
const { UploadRejectedError } = await import("../upload-state.js");
const sync = vi.hoisted(() => ({ error: null as Error | null }));
vi.mock("../commands/sync.js", () => ({
  needsFullSync: () => true,
  doSync: async () => { if (sync.error) throw sync.error; return "synced"; },
}));
vi.mock("../hook.js", () => ({ isHookInstalled: () => true, installHook: async () => true }));
vi.mock("../heartbeat.js", () => ({ isHeartbeatInstalled: () => true, installHeartbeat: async () => true }));
vi.mock("../statusline-install.js", () => ({ maybeAutoEnableStatusline: async () => "already-done" }));
vi.mock("../usage-limits.js", () => ({ fetchUsageLimits: async () => null }));

const { saveConfig } = await import("../config.js");
const { rankCommand } = await import("../commands/rank.js");

const BOARD = {
  group: { name: "Lab club", code: "ABC123", memberCount: 2 },
  period: "daily",
  start: "2026-12-01T00:00:00.000Z",
  end: "2026-12-02T00:00:00.000Z",
  rankings: [],
};

let out: string[];
let err: string[];

beforeEach(async () => {
  home.path = await mkdtemp(join(tmpdir(), "ccclub-rank-"));
  await mkdir(join(home.path, ".ccclub"));
  await saveConfig({ apiUrl: "https://ccclub.test", token: "t", userId: "u1", displayName: "Tester", groups: ["ABC123"] });
  out = [];
  err = [];
  vi.spyOn(console, "log").mockImplementation((...args) => { out.push(args.join(" ")); });
  vi.spyOn(console, "error").mockImplementation((...args) => { err.push(args.join(" ")); });
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL) =>
    ({ ok: String(url).includes("/api/rank/"), status: 200, json: async () => BOARD }) as unknown as Response));
  process.exitCode = undefined;
});

afterEach(async () => {
  process.exitCode = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await rm(home.path, { recursive: true, force: true });
});

describe("rank after a failed full sync", () => {
  it("shows the board and one line about the refused upload", async () => {
    sync.error = new UploadRejectedError(409, "client accounting format is outdated");

    await rankCommand({});

    const text = out.join("\n");
    expect(text).toContain("Lab club");
    expect(text).toContain("Not synced yet: this version is too old.");
    expect(text).toContain("npm i -g ccclub@latest");
    expect(process.exitCode).toBeUndefined();
  });

  it("keeps the complaint off stdout in JSON mode", async () => {
    sync.error = new UploadRejectedError(409, "client accounting format is outdated");

    await rankCommand({ json: true });

    expect(JSON.parse(out.join("\n"))).toMatchObject({ groups: [{ group: { code: "ABC123" } }] });
    expect(err).toEqual(["Sync failed: HTTP 409 client accounting format is outdated"]);
  });

  it("falls back to the last rank seen today when the server is out of reach", async () => {
    const offline = new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND ccclub.test"), { code: "ENOTFOUND" }) });
    sync.error = offline;
    vi.stubGlobal("fetch", vi.fn(async () => { throw offline; }));
    await writeFile(
      join(home.path, ".ccclub", "rank-cache.json"),
      JSON.stringify({ rank: 3, total: 12, costUSD: 19.02, fetchedAt: Date.now() }),
    );

    await rankCommand({});

    expect(err).toEqual(["Error: getaddrinfo ENOTFOUND ccclub.test"]);
    expect(out.join("\n")).toContain("Last seen <1m ago: #3/12 · $19.0 today");
    expect(process.exitCode).toBe(1);
  });
});
