import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSource, UsageSnapshot } from "@ccclub/shared";

// A silent sync that can tell nothing changed skips the scan. What these cover
// is the other side: that every kind of change does lead to one.

const home = vi.hoisted(() => ({ path: "" }));
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, homedir: () => home.path };
});

const spy = vi.hoisted(() => ({
  scans: 0,
  rankRefreshes: 0,
  limitsRefreshes: 0,
  version: "1.0.0",
  snapshot: null as UsageSnapshot | null,
  duringScan: null as (() => void) | null,
  globbed: [] as string[],
}));
vi.mock("../collector.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../collector.js")>();
  return {
    ...actual,
    collectUsageEntries: async (...args: Parameters<typeof actual.collectUsageEntries>) => {
      spy.scans++;
      const result = await actual.collectUsageEntries(...args);
      spy.duringScan?.();
      return result;
    },
  };
});
vi.mock("../sources/shared.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../sources/shared.js")>();
  return {
    ...actual,
    globFiles: async (...args: Parameters<typeof actual.globFiles>) => {
      const files = await actual.globFiles(...args);
      spy.globbed.push(...files);
      return files;
    },
  };
});
vi.mock("../version.js", () => ({ getCurrentVersion: () => spy.version }));
vi.mock("../hook.js", () => ({ isHookInstalled: () => true, installHook: async () => true, newerPinnedHookVersion: () => null, yieldHookToOlderPin: async () => false }));
vi.mock("../heartbeat.js", () => ({ isHeartbeatInstalled: () => true, installHeartbeat: async () => true, newerPinnedHeartbeatVersion: () => null }));
vi.mock("../runtime.js", () => ({ installRuntime: async () => true, pruneRuntimes: async () => {} }));
vi.mock("../statusline-install.js", () => ({ maybeAutoEnableStatusline: async () => {} }));
vi.mock("../statusline.js", () => ({ refreshRankCache: async () => { spy.rankRefreshes++; } }));
vi.mock("../usage-limits.js", () => ({
  refreshUsageLimits: async () => { spy.limitsRefreshes++; return { state: "fresh", snapshot: spy.snapshot, failure: null }; },
  recordLimitsOutcome: async () => {},
}));

const { loadConfig, saveConfig } = await import("../config.js");
const { getPricingCachePath } = await import("../pricing.js");
const { getLastUploadPath } = await import("../upload-state.js");
const { syncCommand } = await import("../commands/sync.js");
const { digestInputs } = await import("../idle.js");
const { inputListerFor } = await import("../sources/index.js");
const { collectUsageEntries } = await import("../collector.js");

const LOG_ENVS = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "OPENCODE_DATA_DIR", "AMP_DATA_DIR", "PI_AGENT_DIR", "GROK_HOME", "GEMINI_DATA_DIR", "ANTIGRAVITY_HOME", "T3CODE_HOME", "CCCLUB_SOURCES", "CURSOR_ACCESS_TOKEN"];
const HOUR = 60 * 60 * 1000;

let uploadOk: boolean;
let uploads: number;

const at = (...parts: string[]) => join(home.path, ...parts);

function write(path: string, content: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

const claudeLine = (id: string, output = 5) => `${JSON.stringify({
  type: "assistant",
  timestamp: "2026-08-01T00:00:01.000Z",
  sessionId: "s1",
  requestId: `r-${id}`,
  message: {
    id: `m-${id}`,
    model: "claude-sonnet-4-5-20250929",
    usage: { input_tokens: 10, output_tokens: output, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
  },
})}\n`;

const session = () => at(".claude", "projects", "p", "session.jsonl");

/** One background sync past the throttle. Returns whether it scanned. */
async function tick(options: { silent?: boolean; full?: boolean } = { silent: true }): Promise<boolean> {
  rmSync(at(".ccclub", "last-sync-time"), { force: true });
  const before = spy.scans;
  await syncCommand(options).catch(() => {});
  return spy.scans > before;
}

beforeEach(async () => {
  home.path = mkdtempSync(join(tmpdir(), "ccclub-idle-"));
  Object.assign(spy, { scans: 0, rankRefreshes: 0, limitsRefreshes: 0, version: "1.0.0", snapshot: null, duringScan: null, globbed: [] });
  uploadOk = true;
  uploads = 0;
  for (const env of LOG_ENVS) vi.stubEnv(env, "");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
    if (!String(input).endsWith("/api/sync")) return { ok: false, status: 503, statusText: "", json: async () => ({}) } as unknown as Response;
    uploads++;
    return { ok: uploadOk, status: uploadOk ? 200 : 500, statusText: "", json: async () => ({ synced: 1 }) } as unknown as Response;
  }));
  await saveConfig({ apiUrl: "https://ccclub.test", token: "t", userId: "u1", displayName: "Ann", groups: ["ABC234"] });
  write(session(), claudeLine("1"));
  write(at(".codex", "config.toml"), 'model = "gpt-5"\n');
  mkdirSync(at(".codex", "sessions"), { recursive: true });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(home.path, { recursive: true, force: true });
});

describe("a background sync with nothing new", () => {
  it("skips the scan, but not the limits, the leaderboard cache or the success stamp", async () => {
    expect(await tick()).toBe(true);
    const before = { ...spy };
    expect(await tick()).toBe(false);
    expect(await tick()).toBe(false);

    expect(spy.limitsRefreshes).toBe(before.limitsRefreshes + 2);
    expect(spy.rankRefreshes).toBe(before.rankRefreshes + 2);
    expect(existsSync(at(".ccclub", "last-sync-time"))).toBe(true);
    expect(uploads).toBe(1);
  });

  it("scans and uploads again after an hour regardless", async () => {
    await tick();
    const last = JSON.parse(readFileSync(getLastUploadPath(), "utf-8")) as { digest: string; at: number };
    vi.useFakeTimers({ toFake: ["Date"], now: last.at + HOUR + 1 });
    expect(await tick()).toBe(true);
    expect(uploads).toBe(2);
  });

  it("never applies to a sync somebody asked for", async () => {
    await tick();
    expect(await tick({})).toBe(true);
    expect(await tick({ full: true })).toBe(true);
  });
});

describe("a background sync scans after", () => {
  const changes: Record<string, () => unknown> = {
    "a log that grew": () => appendFileSync(session(), claudeLine("2")),
    "a new log": () => write(at(".claude", "projects", "new", "deep", "s.jsonl"), claudeLine("3")),
    "a deleted log": () => rmSync(session()),
    "a renamed log": () => renameSync(session(), at(".claude", "projects", "p", "other.jsonl")),
    "a log rewritten at the same size": () => {
      write(session(), claudeLine("9"));
      utimesSync(session(), new Date(), new Date(Date.now() + 5_000));
    },
    "the first log of another agent": () => write(at(".codex", "sessions", "a.jsonl"), "{}\n"),
    "logs moved somewhere else": () => vi.stubEnv("CLAUDE_CONFIG_DIR", at("elsewhere")),
    "another Codex service tier": () => appendFileSync(at(".codex", "config.toml"), 'service_tier = "fast"\n'),
    "new prices": () => write(getPricingCachePath(), "{}"),
    "another version of ccclub": () => { spy.version = "1.0.1"; },
    "a narrower choice of sources": () => vi.stubEnv("CCCLUB_SOURCES", "claude"),
    "a source being turned on": async () => saveConfig({ ...(await loadConfig())!, enabledSources: ["cursor"] }),
    "another account": async () => saveConfig({ ...(await loadConfig())!, token: "other" }),
    "new usage limits": () => {
      spy.snapshot = { fiveHour: { utilization: 12, resetsAt: null }, sevenDay: null } as unknown as UsageSnapshot;
    },
    "a sync marker removed by hand": () => rmSync(at(".ccclub", "last-sync-sources.json")),
    "an upload by another version": () => write(getLastUploadPath(), JSON.stringify({ digest: "theirs", at: Date.now() })),
    "a format version from before": () => write(at(".ccclub", "sync-version"), "1"),
    "a damaged idle state": () => write(at(".ccclub", "idle-state.json"), "{"),
  };

  for (const [name, change] of Object.entries(changes)) {
    it(name, async () => {
      await tick();
      expect(await tick()).toBe(false);
      await change();
      expect(await tick()).toBe(true);
    });
  }

  it("a log that grew while the last scan was running", async () => {
    spy.duringScan = () => { appendFileSync(session(), claudeLine("late")); spy.duringScan = null; };
    await tick();
    expect(await tick()).toBe(true);
    expect(uploads).toBe(2);
    expect(await tick()).toBe(false);
  });

  it("an upload that failed", async () => {
    await tick();
    appendFileSync(session(), claudeLine("2"));
    uploadOk = false;
    expect(await tick()).toBe(true);
    expect(await tick()).toBe(true);
    uploadOk = true;
    expect(await tick()).toBe(true);
    expect(await tick()).toBe(false);
  });

  it("a run that found no usage, which says nothing about the server", async () => {
    // What a LaunchAgent run looks like where the logs are in a
    // CLAUDE_CONFIG_DIR that only the hook knows about.
    await tick();
    vi.stubEnv("CLAUDE_CONFIG_DIR", at("elsewhere"));
    const state = readFileSync(at(".ccclub", "upload-state.json"), "utf-8");
    expect(await tick()).toBe(true);
    expect(await tick()).toBe(true);
    expect(readFileSync(at(".ccclub", "upload-state.json"), "utf-8")).toBe(state);
    vi.stubEnv("CLAUDE_CONFIG_DIR", "");
    expect(await tick()).toBe(false);
  });

  it("every sync, while a source that is not read from files is on", async () => {
    vi.stubEnv("CCCLUB_SOURCES", "claude,cursor");
    await tick();
    expect(await tick()).toBe(true);
  });
});

describe("what a source lists", () => {
  const digest = (source: AgentSource) =>
    digestInputs({ apiUrl: "a", token: "t" }, { collected: [source], tracked: [source] }, inputListerFor);

  const layouts: Partial<Record<AgentSource, string[]>> = {
    claude: [".claude/projects/p/a.jsonl", ".claude/projects/p/s/subagents/b.jsonl", ".config/claude/projects/q/c.jsonl"],
    codex: [".codex/sessions/2026/08/01/a.jsonl", ".codex/sessions/2026/08/02/b.jsonl.zst", ".codex/archived_sessions/c.jsonl"],
    opencode: [".local/share/opencode/storage/message/s/m.json", ".local/share/opencode/opencode.db", ".local/share/opencode/opencode-dev.db"],
    amp: [".local/share/amp/threads/t.json"],
    pi: [".pi/agent/sessions/p/a.jsonl"],
    grok: [".grok/sessions/p/s/updates.jsonl"],
    gemini: [".gemini/tmp/hash/chats/a.json", ".gemini/tmp/hash/chats/b.jsonl"],
    antigravity: [".gemini/antigravity/brain/c/.system_generated/logs/transcript.jsonl", ".t3/userdata/providers/antigravity/x/antigravity-acp/brain/d/.system_generated/logs/transcript.jsonl"],
  };

  for (const [source, files] of Object.entries(layouts) as Array<[AgentSource, string[]]>) {
    it(`covers every file ${source} reads`, async () => {
      rmSync(at(".claude"), { recursive: true });
      for (const file of files) write(at(file), "{}\n");
      // One log kept elsewhere and linked in: what grows is the target.
      const linked = files[0].replace(/([^/]+)(\.jsonl?)$/u, source === "grok" || source === "antigravity" ? "$1$2" : "linked$2");
      if (linked !== files[0]) symlinkSync(write(at("target", "log"), "{}\n"), at(linked));

      await collectUsageEntries({ sources: [source] });
      const read = [...new Set(spy.globbed)].filter((path) => statSync(path).isFile());
      expect(read.length).toBe(files.length + (linked === files[0] ? 0 : 1));

      let previous = await digest(source);
      expect(await digest(source)).toBe(previous);
      for (const path of read) {
        appendFileSync(path, "{}\n");
        const next = await digest(source);
        expect(next, path).not.toBe(previous);
        previous = next;
      }
    });
  }

  it("notices an OpenCode write that is still in the write-ahead log", async () => {
    const sqlite = await import("node:sqlite").catch(() => null);
    if (sqlite == null) return;
    const path = at(".local", "share", "opencode", "opencode.db");
    mkdirSync(dirname(path), { recursive: true });
    const db = new sqlite.DatabaseSync(path);
    try {
      db.exec("PRAGMA journal_mode = WAL; CREATE TABLE message (id TEXT, data TEXT)");
      const before = await digest("opencode");
      const main = statSync(path);
      db.exec("INSERT INTO message VALUES ('m', '{}')");
      expect([statSync(path).mtimeMs, statSync(path).size]).toEqual([main.mtimeMs, main.size]);
      expect(await digest("opencode")).not.toBe(before);
    } finally {
      db.close();
    }
  });
});
