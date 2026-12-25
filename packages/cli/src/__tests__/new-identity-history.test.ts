import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A new identity on a machine that has synced before starts with an empty
// history on the server and with markers on disk that say it is all there.

const home = vi.hoisted(() => ({ path: "" }));
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, homedir: () => home.path };
});
vi.mock("node:timers/promises", () => ({ setTimeout: async () => {} }));
vi.mock("../hook.js", () => ({ isHookInstalled: () => true, installHook: async () => true, newerPinnedHookVersion: () => null, yieldHookToOlderPin: async () => false, readHookStatus: () => ({ disabled: false }) }));
vi.mock("../heartbeat.js", () => ({ isHeartbeatInstalled: () => true, installHeartbeat: async () => true, newerPinnedHeartbeatVersion: () => null, readHeartbeatJob: async () => ({ loaded: true }) }));
vi.mock("../statusline-install.js", () => ({ maybeAutoEnableStatusline: async () => "already-done" }));
vi.mock("../global-install.js", () => ({ ensureGlobalInstall: async () => ({ ok: true }), printGlobalInstall: () => {} }));
vi.mock("../usage-limits.js", () => ({
  refreshUsageLimits: async () => ({ state: "failed", snapshot: null, failure: { reason: "mocked", quiet: true } }),
  recordLimitsOutcome: async () => {},
}));

const { saveConfig } = await import("../config.js");
const { initCommand } = await import("../commands/init.js");
const { joinCommand } = await import("../commands/join.js");
const { syncCommand } = await import("../commands/sync.js");

const file = (name: string) => join(home.path, ".ccclub", name);
let uploads: Array<{ token: string; blocks: number }>;
/** Runs while the server is answering an upload. */
let duringUpload: () => Promise<void>;

async function silentSync(): Promise<void> {
  rmSync(file("last-sync-time"), { force: true });
  await syncCommand({ silent: true });
}

beforeEach(async () => {
  home.path = mkdtempSync(join(tmpdir(), "ccclub-identity-"));
  for (const env of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "OPENCODE_DATA_DIR", "AMP_DATA_DIR", "PI_AGENT_DIR", "GROK_HOME", "GEMINI_DATA_DIR", "ANTIGRAVITY_HOME", "T3CODE_HOME", "CCCLUB_SOURCES"]) {
    vi.stubEnv(env, "");
  }
  const logs = join(home.path, ".claude", "projects", "p");
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, "s.jsonl"), Array.from({ length: 6 }, (_, i) => JSON.stringify({
    type: "assistant",
    timestamp: new Date(Date.now() - (i * 6 + 1) * 3_600_000).toISOString(),
    sessionId: "s",
    requestId: `r${i}`,
    message: { id: `m${i}`, role: "assistant", model: "claude-sonnet-4-5", usage: { input_tokens: 10, output_tokens: 10 } },
  })).join("\n"));

  uploads = [];
  duringUpload = async () => {};
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    const token = String((init?.headers as Record<string, string> | undefined)?.Authorization).slice(7);
    let status = 200;
    let body: unknown = {};
    if (path === "/api/init" || path === "/api/join") body = { userId: "new-user", groupCode: "ABC234" };
    if (path === "/api/profile") [status, body] = [401, { error: "invalid token" }];
    if (path === "/api/sync") {
      uploads.push({ token, blocks: JSON.parse(String(init?.body)).blocks.length });
      await duringUpload();
      body = { synced: 1 };
    }
    return { ok: status === 200, status, statusText: "", json: async () => body, headers: new Headers() } as unknown as Response;
  }));
  vi.spyOn(console, "log").mockImplementation(() => {});

  await saveConfig({ apiUrl: "https://ccclub.test", token: "old", userId: "old-user", displayName: "Ann", groups: ["XYZ234"] });
  const lastWeek = new Date(Date.now() - 7 * 24 * 3_600_000);
  utimesSync(file("config.json"), lastWeek, lastWeek);
  await silentSync();
  expect(uploads).toEqual([{ token: "old", blocks: 6 }]);
  uploads = [];
});

afterEach(() => {
  process.exitCode = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(home.path, { recursive: true, force: true });
});

const token = () => JSON.parse(readFileSync(file("config.json"), "utf-8")).token as string;

describe("history of a new identity", () => {
  it("is uploaded by the next sync when init's own could not run", async () => {
    writeFileSync(file("sync.lock"), "another sync");
    await initCommand({ name: "Ann" });
    expect(uploads).toEqual([]);

    rmSync(file("sync.lock"));
    await silentSync();
    expect(uploads).toEqual([{ token: token(), blocks: 6 }]);
  });

  it("survives a sync that was still running as the old one", async () => {
    // It finishes after init and writes its markers over the cleared ones.
    rmSync(file("last-upload.json"));
    duringUpload = async () => {
      duringUpload = async () => {};
      await initCommand({ name: "Ann" });
    };
    await silentSync();
    expect(uploads.map((upload) => upload.token)).toEqual(["old"]);

    await silentSync();
    expect(uploads[1]).toEqual({ token: token(), blocks: 6 });

    // And only once.
    rmSync(file("last-upload.json"));
    await silentSync();
    expect(uploads[2].blocks).toBeLessThan(6);
  });

  it("is uploaded when joining a group made the new user", async () => {
    await joinCommand("ABC234");
    await silentSync();
    expect(uploads).toEqual([{ token: "old", blocks: 6 }]);
  });

  it("is uploaded as well when the old config was deleted first", async () => {
    rmSync(file("config.json"));
    writeFileSync(file("sync.lock"), "another sync");
    await initCommand({ name: "Ann" });
    rmSync(file("sync.lock"));
    await silentSync();
    expect(uploads).toEqual([{ token: token(), blocks: 6 }]);
  });
});
