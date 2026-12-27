import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `ccclub sync` is what doctor and the docs send people and agents to, so its
// exit code has to say whether it worked. The hook and the LaunchAgent run the
// same command with --silent and must keep getting 0.

const home = vi.hoisted(() => ({ path: "" }));
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, homedir: () => home.path };
});
vi.mock("../hook.js", () => ({ isHookInstalled: () => true, installHook: async () => true, newerPinnedHookVersion: () => null, yieldHookToOlderPin: async () => false }));
vi.mock("../heartbeat.js", () => ({ isHeartbeatInstalled: () => true, installHeartbeat: async () => true, newerPinnedHeartbeatVersion: () => null }));
vi.mock("../statusline-install.js", () => ({ maybeAutoEnableStatusline: async () => {} }));
vi.mock("../usage-limits.js", () => ({
  refreshUsageLimits: async () => ({ state: "failed", snapshot: null, failure: { reason: "mocked", quiet: true } }),
  recordLimitsOutcome: async () => {},
}));

const { saveConfig } = await import("../config.js");
const { syncCommand } = await import("../commands/sync.js");

let errors: string[];

/** Exit codes of a typed sync and of a silent one. */
async function exitCodes(): Promise<unknown[]> {
  const codes: unknown[] = [];
  for (const silent of [false, true]) {
    process.exitCode = undefined;
    await syncCommand({ silent, full: true });
    codes.push(process.exitCode);
  }
  return codes;
}

function serverAnswers(status: number): void {
  vi.stubGlobal("fetch", vi.fn(async () => ({
    ok: status === 200, status, statusText: "", headers: new Headers(), json: async () => (status === 200 ? { synced: 1 } : { error: "invalid token" }),
  }) as unknown as Response));
}

beforeEach(async () => {
  home.path = mkdtempSync(join(tmpdir(), "ccclub-exit-"));
  for (const env of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "OPENCODE_DATA_DIR", "AMP_DATA_DIR", "PI_AGENT_DIR", "GROK_HOME", "GEMINI_DATA_DIR", "ANTIGRAVITY_HOME", "T3CODE_HOME", "CCCLUB_SOURCES"]) {
    vi.stubEnv(env, "");
  }
  mkdirSync(join(home.path, ".claude", "projects"), { recursive: true });
  writeFileSync(join(home.path, ".claude", "projects", "s.jsonl"), JSON.stringify({
    type: "assistant",
    timestamp: new Date().toISOString(),
    sessionId: "s",
    requestId: "r",
    message: { id: "m", role: "assistant", model: "claude-sonnet-4-5", usage: { input_tokens: 10, output_tokens: 10 } },
  }));
  await saveConfig({ apiUrl: "https://ccclub.test", token: "t", userId: "u1", displayName: "Ann", groups: [] });
  errors = [];
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation((...args) => { errors.push(args.join(" ")); });
});

afterEach(() => {
  process.exitCode = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(home.path, { recursive: true, force: true });
});

describe("exit code of ccclub sync", () => {
  it("is 0 when the upload got through", async () => {
    serverAnswers(200);
    expect(await exitCodes()).toEqual([undefined, undefined]);
  });

  it("is 1 when the server refused it or could not be reached, but 0 with --silent", async () => {
    serverAnswers(401);
    expect(await exitCodes()).toEqual([1, undefined]);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed"); }));
    expect(await exitCodes()).toEqual([1, undefined]);
  });

  it("is 1, with a reason, when the lock cannot be taken", async () => {
    serverAnswers(200);
    const dir = join(home.path, ".ccclub");
    chmodSync(dir, 0o555);
    try {
      expect(await exitCodes()).toEqual([1, undefined]);
    } finally {
      chmodSync(dir, 0o755);
    }
    expect(errors).toEqual([expect.stringContaining("Sync failed: EACCES")]);
  });

  it("is 1, with a reason, when the sync could not even start", async () => {
    serverAnswers(200);
    const config = join(home.path, ".ccclub", "config.json");
    rmSync(config);
    mkdirSync(config); // reading it fails with EISDIR
    expect(await exitCodes()).toEqual([1, undefined]);
    expect(errors).toEqual([expect.stringContaining("~/.ccclub/config.json cannot be read (EISDIR)")]);
  });
});
