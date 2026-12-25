import { existsSync, readdirSync, statSync, utimesSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Setup as a script or an agent runs it. Without a terminal, readline used to
// give up when stdin ended, and `ccclub init` exited 0 having done nothing.

const home = vi.hoisted(() => ({ path: "" }));
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, homedir: () => home.path };
});
const timers = vi.hoisted(() => ({ onWait: () => {} }));
vi.mock("node:timers/promises", () => ({ setTimeout: async () => timers.onWait() }));
const hook = vi.hoisted(() => ({ installs: true }));
vi.mock("../hook.js", () => ({ isHookInstalled: () => hook.installs, installHook: async () => hook.installs }));
vi.mock("../heartbeat.js", () => ({ isHeartbeatInstalled: () => true, installHeartbeat: async () => true }));
vi.mock("../statusline-install.js", () => ({ maybeAutoEnableStatusline: async () => "already-done" }));
const firstRun = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../commands/first-run.js", () => ({ firstRun }));

const { loadConfig, saveConfig } = await import("../config.js");
const { initCommand } = await import("../commands/init.js");
const { joinCommand } = await import("../commands/join.js");
const { resolveDisplayName } = await import("../prompt.js");

let requests: Array<{ path: string; body: Record<string, string> }>;
let output: string[];
/** Status the server gives each path; 200 unless listed. */
let statuses: Record<string, number>;
/** What it says with a 401. */
let unauthorized: { error: string };
let boards: Record<string, unknown>;

beforeEach(async () => {
  home.path = await mkdtemp(join(tmpdir(), "ccclub-setup-"));
  requests = [];
  output = [];
  statuses = {};
  unauthorized = { error: "invalid token" };
  boards = {};
  vi.stubEnv("CCCLUB_API_URL", "https://ccclub.test");
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    if (init?.method === "POST") requests.push({ path, body: JSON.parse(String(init.body)) });
    const status = statuses[path] ?? 200;
    const body = status === 200 ? boards[path] ?? { userId: "u1", groupCode: "ABC234", groupName: "Lab club" } : status === 401 ? unauthorized : { error: "refused" };
    return { ok: status === 200, status, json: async () => body } as unknown as Response;
  }));
  const record = (...args: unknown[]) => { output.push(args.join(" ")); };
  vi.spyOn(console, "log").mockImplementation(record);
  vi.spyOn(console, "error").mockImplementation(record);
  process.exitCode = undefined;
  firstRun.mockClear();
});

afterEach(async () => {
  process.exitCode = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(home.path, { recursive: true, force: true });
});

function pipe(content: string | null): PassThrough {
  const stream = new PassThrough();
  if (content != null) stream.end(content);
  return stream;
}

describe("resolveDisplayName without a terminal", () => {
  it("falls back to the prompt's default on an empty stdin, and says so", async () => {
    expect(await resolveDisplayName(undefined, "Git Name", pipe(""))).toBe("Git Name");
    expect(output.join("\n")).toContain('Using the name "Git Name"');
  });

  it("does not wait forever on a pipe nobody writes to", async () => {
    expect(await resolveDisplayName(undefined, "Git Name", pipe(null))).toBe("Git Name");
  });

  it("still takes a name from a pipe", async () => {
    expect(await resolveDisplayName(undefined, "Git Name", pipe("Piped Name\n"))).toBe("Piped Name");
  });

  it("lets --name win, and does not replace an empty one with a guess", async () => {
    expect(await resolveDisplayName(" Ann ", "Git Name", pipe("Piped\n"))).toBe("Ann");
    expect(await resolveDisplayName(" ", "Git Name", pipe(""))).toBeNull();
    expect(await resolveDisplayName(undefined, null, pipe(""))).toBeNull();
  });
});

describe("init and join with --name", () => {
  it("init registers and saves the identity", async () => {
    await initCommand({ name: "Ann" });
    expect(requests).toEqual([{ path: "/api/init", body: { token: expect.any(String), displayName: "Ann" } }]);
    expect(await loadConfig()).toMatchObject({ displayName: "Ann", groups: ["ABC234"] });
    expect(process.exitCode).toBeUndefined();
  });

  it("join registers and saves the identity", async () => {
    await joinCommand("abc234", { name: "Ann" });
    expect(requests[0]).toMatchObject({ path: "/api/join", body: { displayName: "Ann", inviteCode: "ABC234" } });
    expect(await loadConfig()).toMatchObject({ displayName: "Ann", groups: ["ABC234"] });
  });

  it("fails with what to pass when there is no name", async () => {
    await joinCommand("ABC234", { name: "" });
    expect(output.join("\n")).toContain('npx ccclub join ABC234 --name "<name>"');
    expect(process.exitCode).toBe(1);
    expect(requests).toEqual([]);
    expect(existsSync(join(home.path, ".ccclub", "config.json"))).toBe(false);
  });

  it("exits non-zero when the server refuses", async () => {
    statuses = { "/api/init": 500, "/api/join": 404 };
    await initCommand({ name: "Ann" });
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    await joinCommand("ABC234", { name: "Ann" });
    expect(process.exitCode).toBe(1);
  });
});

describe("join on a machine that is already set up", () => {
  it("shows the new board and scans nothing", async () => {
    await saveConfig({ apiUrl: "https://ccclub.test", token: "t", userId: "u1", displayName: "Ann", groups: ["XYZ234"] });
    boards = { "/api/rank/ABC234": { group: { name: "Lab club", code: "ABC234", memberCount: 1 }, start: "2026-12-01T00:00:00Z", end: "2026-12-02T00:00:00Z", rankings: [{ rank: 1, userId: "u1", displayName: "Ann", totalTokens: 1, costUSD: 1, chatCount: 0 }] } };

    await joinCommand("ABC234");

    expect(firstRun).not.toHaveBeenCalled();
    expect(await loadConfig()).toMatchObject({ groups: ["XYZ234", "ABC234"] });
    expect(output.join("\n")).toContain("https://ccclub.test/g/ABC234");
  });
});

describe("init on a machine that is already set up", () => {
  const OLD = { apiUrl: "https://ccclub.test", token: "old", userId: "u0", displayName: "Ann", groups: ["XYZ234"], enabledSources: ["cursor"] };

  it("keeps the identity, also when the server cannot be asked about it", async () => {
    await saveConfig(OLD);
    for (const status of [200, 503]) {
      statuses = { "/api/profile": status };
      await initCommand();
      expect(await loadConfig()).toEqual(OLD);
    }
    expect(requests).toEqual([]);
  });

  it("says so and exits non-zero when it cannot repair the hook", async () => {
    await saveConfig(OLD);
    hook.installs = false;
    await initCommand();
    hook.installs = true;
    expect(output.join("\n")).toContain("hook could not be installed. To see why: ccclub doctor");
    expect(process.exitCode).toBe(1);
  });

  const dir = () => join(home.path, ".ccclub");
  const HOUR = 60 * 60 * 1000;
  async function saveOld(ageMs: number): Promise<void> {
    await saveConfig(OLD);
    const written = new Date(Date.now() - ageMs);
    utimesSync(join(dir(), "config.json"), written, written);
  }

  it("does not give up an identity the server may not have caught up with", async () => {
    await saveOld(60_000);
    statuses = { "/api/profile": 401 };
    await initCommand({ name: "Ann" });
    expect(await loadConfig()).toEqual(OLD);
    expect(requests).toEqual([]);
    expect(output.join("\n")).toContain("Try again in a minute");
    expect(process.exitCode).toBe(1);
  });

  it("does not take one reading, or somebody else's 401, for an answer", async () => {
    await saveOld(HOUR);
    statuses = { "/api/profile": 401 };
    timers.onWait = () => { statuses = {}; };
    await initCommand({ name: "Ann" });
    timers.onWait = () => {};

    statuses = { "/api/profile": 401 };
    unauthorized = { error: "proxy login required" };
    await initCommand({ name: "Ann" });

    expect(await loadConfig()).toEqual(OLD);
    expect(requests).toEqual([]);
  });

  it("sets up a new one when the server no longer knows it, and keeps the old file", async () => {
    // What a 401 on upload tells the user to run. It used to answer "Already
    // initialized!" and leave them exactly where they were.
    await saveOld(HOUR);
    statuses = { "/api/profile": 401 };

    await initCommand({ name: "Ann" });

    const next = JSON.parse(await readFile(join(home.path, ".ccclub", "config.json"), "utf-8"));
    expect(next).toMatchObject({ displayName: "Ann", groups: ["ABC234"], enabledSources: ["cursor"] });
    expect(next.token).not.toBe("old");
    expect(output.join("\n")).toContain("ccclub join XYZ234");

    const backups = readdirSync(dir()).filter((name) => name.startsWith("config.json.bak-"));
    expect(backups).toHaveLength(1);
    const backup = join(dir(), backups[0]);
    expect(JSON.parse(await readFile(backup, "utf-8"))).toEqual(OLD);
    expect(statSync(backup).mode & 0o777).toBe(0o600);
    expect(output.join("\n")).toContain(`~/.ccclub/${backups[0]}`);
  });
});
