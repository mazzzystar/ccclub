import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Every sync puts back whatever of the hook, the LaunchAgent and the
// statusline it finds missing. That is what keeps syncing alive, and it is
// also why deleting them by hand never lasted longer than five minutes.

const home = vi.hoisted(() => ({ path: "" }));
const launchd = vi.hoisted(() => ({ loaded: false }));
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, homedir: () => home.path };
});
// The real launchctl goes by label and would stop the developer's own agent.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: (_file: string, args: string[], done: (err: Error | null, stdout: string) => void) => {
      if (args[0] === "load") launchd.loaded = true;
      if (args[0] === "unload" || args[0] === "remove") launchd.loaded = false;
      done(args[0] === "print" && !launchd.loaded ? new Error("Could not find service") : null, "");
    },
  };
});
vi.mock("../global-install.js", () => ({ isGloballyInstalled: async () => true, ensureGlobalInstall: async () => true }));
vi.mock("../usage-limits.js", () => ({
  fetchUsageLimits: async () => null,
  refreshUsageLimits: async () => ({ state: "failed", snapshot: null, failure: { reason: "mocked", quiet: true } }),
  recordLimitsOutcome: async () => {},
}));

// Paths under ~/.ccclub and ~/Library are resolved when the modules load.
home.path = mkdtempSync(join(tmpdir(), "ccclub-uninstall-"));
const { loadConfig, saveConfig } = await import("../config.js");
const { getHeartbeatPath } = await import("../heartbeat.js");
const { runChecks } = await import("../commands/doctor.js");
const { hookCommand } = await import("../commands/hook.js");
const { rankCommand } = await import("../commands/rank.js");
const { syncCommand } = await import("../commands/sync.js");
const { uninstallCommand } = await import("../commands/uninstall.js");

const settingsPath = join(home.path, ".claude", "settings.json");
const THEIRS = {
  model: "opus",
  hooks: {
    Stop: [{ matcher: "", hooks: [{ type: "command", command: "notify-send done" }] }],
    PreToolUse: [],
  },
};

let output: string[];
const realPlatform = process.platform;
const realIsTTY = process.stdin.isTTY;

const readSettings = () => JSON.parse(readFileSync(settingsPath, "utf-8"));
/** What is installed right now: hook, LaunchAgent file, LaunchAgent, statusline. */
function installed(): boolean[] {
  const settings = readFileSync(settingsPath, "utf-8");
  return [settings.includes("sync --silent"), existsSync(getHeartbeatPath()), launchd.loaded, settings.includes("ccclub-statusline")];
}

async function silentSync(): Promise<void> {
  rmSync(join(home.path, ".ccclub", "last-sync-time"), { force: true }); // past the throttle
  await syncCommand({ silent: true });
}

beforeEach(async () => {
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
  for (const dir of [".ccclub", ".claude", "Library", "work"]) rmSync(join(home.path, dir), { recursive: true, force: true });
  mkdirSync(join(home.path, ".claude"));
  writeFileSync(settingsPath, JSON.stringify(THEIRS));
  launchd.loaded = false;
  output = [];
  const record = (...args: unknown[]) => { output.push(args.join(" ")); };
  vi.spyOn(console, "log").mockImplementation(record);
  vi.spyOn(console, "error").mockImplementation(record);
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 503, statusText: "", json: async () => ({}), headers: new Headers() }) as unknown as Response));
  for (const env of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "OPENCODE_DATA_DIR", "AMP_DATA_DIR", "PI_AGENT_DIR", "GROK_HOME", "GEMINI_DATA_DIR", "ANTIGRAVITY_HOME", "T3CODE_HOME", "CCCLUB_SOURCES"]) {
    vi.stubEnv(env, "");
  }
  await saveConfig({ apiUrl: "https://ccclub.test", token: "t", userId: "u1", displayName: "Ann", groups: ["ABC234"] });
  await silentSync();
  expect(installed()).toEqual([true, true, true, true]);
});

afterEach(() => {
  Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
  Object.defineProperty(process.stdin, "isTTY", { value: realIsTTY, configurable: true });
  process.exitCode = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("ccclub uninstall", () => {
  it("takes out what it installed and leaves the rest of settings.json alone", async () => {
    await uninstallCommand({ yes: true });

    expect(installed()).toEqual([false, false, false, false]);
    expect(readSettings()).toEqual(THEIRS);
    expect(output.join("\n")).toContain("ccclub leave <code>");
    expect(process.exitCode).toBeUndefined();
  });

  it("stays uninstalled through syncs, the leaderboard and npm installs", async () => {
    await uninstallCommand({ yes: true });

    await silentSync();
    await syncCommand({});
    await rankCommand({});
    // postinstall as npm runs it. Its PATH holds no launchctl to reach.
    const script = fileURLToPath(new URL("../../scripts/postinstall.cjs", import.meta.url));
    execFileSync(process.execPath, [script], { env: { HOME: home.path, PATH: "" } });

    expect(installed()).toEqual([false, false, false, false]);
  });

  it("is not reported as off when an older ccclub has put things back", async () => {
    const autoSync = async () => (await runChecks()).find((check) => check.label === "Auto-sync");
    const settings = readFileSync(settingsPath, "utf-8");
    const plist = readFileSync(getHeartbeatPath(), "utf-8");

    await uninstallCommand({ yes: true });
    expect(output.join("\n")).toContain("Restart any open Claude Code session");
    expect(await autoSync()).toMatchObject({ level: "note" });

    // What a sync by 0.10.0, which does not know the marker, leaves behind.
    const old = (text: string) => text.replace(/ccclub@[\w.-]+/gu, "ccclub@0.10.0");
    writeFileSync(settingsPath, old(settings));
    writeFileSync(getHeartbeatPath(), old(plist));
    launchd.loaded = true;
    expect(await autoSync()).toMatchObject({ level: "fail", fix: "ccclub uninstall --yes" });
    expect((await autoSync())?.detail).toContain("ccclub@0.10.0 put the hook, the LaunchAgent and the statusline back");

    // One of them is enough, launchd's own copy included.
    writeFileSync(settingsPath, JSON.stringify(THEIRS));
    rmSync(getHeartbeatPath());
    expect((await autoSync())?.detail).toContain("an older ccclub put the LaunchAgent back");

    await uninstallCommand({ yes: true });
    expect(await autoSync()).toMatchObject({ level: "note" });
  });

  it("comes back in full with `ccclub hook`", async () => {
    await uninstallCommand({ yes: true });
    await hookCommand();
    expect((await loadConfig())?.autoSync).toBeUndefined();
    await silentSync();
    expect(installed()).toEqual([true, true, true, true]);
  });

  it("does its job when config.json is broken, and doctor says that it is", async () => {
    const configPath = join(home.path, ".ccclub", "config.json");
    for (const [content, problem] of [["{ \"token\": ", "is not valid JSON"], ["{}", "has no token or no server address"]]) {
      writeFileSync(configPath, content);
      const setup = (await runChecks()).find((check) => check.label === "Setup");
      expect(setup).toMatchObject({ level: "fail", detail: `~/.ccclub/config.json ${problem}` });
      expect(setup?.fix).toContain("mv ~/.ccclub/config.json");
    }

    await uninstallCommand({ yes: true });

    expect(installed()).toEqual([false, false, false, false]);
    expect(output.join("\n")).toContain("If you repair it, run ccclub uninstall again");
    expect(readFileSync(configPath, "utf-8")).toBe("{}");
  });

  it("removes nothing without a confirmation", async () => {
    await uninstallCommand({});
    expect(installed()).toEqual([true, true, true, true]);
    expect(output.join("\n")).toContain("ccclub uninstall --yes");
    expect(process.exitCode).toBe(1);
  });

  it("cleans the default settings as well when CLAUDE_CONFIG_DIR is set", async () => {
    vi.stubEnv("CLAUDE_CONFIG_DIR", join(home.path, "work"));
    await silentSync();
    const workSettings = join(home.path, "work", "settings.json");
    expect(readFileSync(workSettings, "utf-8")).toContain("sync --silent");

    await uninstallCommand({ yes: true });

    expect(JSON.parse(readFileSync(workSettings, "utf-8"))).toEqual({});
    expect(readSettings()).toEqual(THEIRS);
  });

  it("does not touch another statusline, and says when a file could not be edited", async () => {
    const theirs = { statusLine: { type: "command", command: "cc-costline render" } };
    writeFileSync(settingsPath, JSON.stringify(theirs));
    await uninstallCommand({ yes: true });
    expect(readSettings()).toEqual(theirs);

    writeFileSync(settingsPath, "{ // mine\n}");
    await uninstallCommand({ yes: true });
    expect(readFileSync(settingsPath, "utf-8")).toBe("{ // mine\n}");
    expect(output.join("\n")).toContain("~/.claude/settings.json could not be edited (invalid JSON, or read-only?)");
    expect(process.exitCode).toBe(1);
  });
});
