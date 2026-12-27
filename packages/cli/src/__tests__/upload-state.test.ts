import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A refused or unsent upload under --silent used to leave nothing behind: exit
// code 0, an empty log, and the time of the last good sync overwritten with 0.

const home = vi.hoisted(() => ({ path: "" }));
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, homedir: () => home.path };
});
vi.mock("../hook.js", () => ({ isHookInstalled: () => true, installHook: async () => true, newerPinnedHookVersion: () => null, yieldHookToOlderPin: async () => false }));
vi.mock("../heartbeat.js", () => ({ isHeartbeatInstalled: () => true, installHeartbeat: async () => true, newerPinnedHeartbeatVersion: () => null }));
vi.mock("../statusline-install.js", () => ({ maybeAutoEnableStatusline: async () => {} }));
vi.mock("../statusline.js", () => ({ refreshRankCache: async () => {} }));
vi.mock("../usage-limits.js", () => ({
  refreshUsageLimits: async () => ({ state: "failed", snapshot: null, failure: { reason: "mocked", quiet: true } }),
  recordLimitsOutcome: async () => {},
}));
vi.mock("../pricing.js", async () => {
  const shared = await import("@ccclub/shared");
  return {
    loadPricing: async () => ({
      calculateCost: shared.createCostCalculator(shared.PRICING_SNAPSHOT),
      version: "test",
      table: shared.PRICING_SNAPSHOT,
    }),
    refreshPricingCache: async () => {},
  };
});

const { saveConfig } = await import("../config.js");
const { syncCommand } = await import("../commands/sync.js");
const {
  UploadRejectedError, describeUploadFailure, formatAge, getUploadStatePath, readUploadState, syncNotice,
} = await import("../upload-state.js");

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const START = Date.parse("2026-12-01T10:00:00.000Z");

let respond: () => Promise<Response>;
let uploads = 0;

const accept = async () => ({ ok: true, status: 200, json: async () => ({ synced: 1 }) }) as unknown as Response;
const reject = (status: number, error: string) => async () =>
  ({ ok: false, status, statusText: "", json: async () => ({ error }) }) as unknown as Response;
const unreachable = async () => {
  throw new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }) });
};

async function log(): Promise<string[]> {
  const path = join(home.path, ".ccclub", "sync.log");
  return existsSync(path) ? (await readFile(path, "utf-8")).trim().split("\n") : [];
}

/** One heartbeat tick, five minutes after the previous one unless told otherwise. */
async function tick(advanceMs = 5 * 60 * 1000 + 1): Promise<void> {
  vi.setSystemTime(Date.now() + advanceMs);
  await syncCommand({ silent: true });
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: START });
  home.path = await mkdtemp(join(tmpdir(), "ccclub-upload-"));
  uploads = 0;
  respond = accept;
  vi.stubGlobal("fetch", vi.fn(async () => { uploads++; return respond(); }));
  for (const env of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "OPENCODE_DATA_DIR", "AMP_DATA_DIR", "PI_AGENT_DIR", "GROK_HOME", "GEMINI_DATA_DIR", "ANTIGRAVITY_HOME", "T3CODE_HOME", "CCCLUB_SOURCES"]) {
    vi.stubEnv(env, "");
  }
  await saveConfig({ apiUrl: "https://ccclub.test", token: "t", userId: "u1", displayName: "Tester", groups: ["ABC123"] });
  const projects = join(home.path, ".claude", "projects");
  await mkdir(projects, { recursive: true });
  await writeFile(join(projects, "session.jsonl"), JSON.stringify({
    type: "assistant",
    timestamp: "2026-12-01T00:00:01.000Z",
    sessionId: "s1",
    requestId: "r1",
    message: { id: "m1", model: "claude-sonnet-4-5-20250929", usage: { input_tokens: 10, output_tokens: 5 } },
  }));
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(home.path, { recursive: true, force: true });
});

describe("silent sync and its upload outcome", () => {
  it("logs a failure once, again when the cause changes, and once when it ends", async () => {
    respond = reject(401, "invalid token");
    await tick();
    await tick();
    await tick();
    respond = unreachable;
    await tick();
    await tick();
    respond = accept;
    await tick();
    await tick();

    expect((await log()).map((line) => line.replace(/^\S+ /u, ""))).toEqual([
      "upload: HTTP 401 invalid token",
      "upload: ENOTFOUND",
      "upload: recovered after 5 failed attempts over 25 min",
    ]);
  });

  it("keeps the time of the last success through a run of failures", async () => {
    await tick();
    const success = Date.now();
    await writeFile(join(home.path, ".ccclub", "sync-version"), "0"); // forces the next upload

    respond = reject(409, "client accounting format is outdated");
    await tick();
    await tick();

    expect(readUploadState()).toMatchObject({
      lastSuccessAt: success,
      failures: 2,
      lastFailure: { status: 409, at: Date.now() },
    });
  });

  it("counts a skipped repeat upload as a success, so an idle machine never looks stale", async () => {
    await tick();
    expect(uploads).toBe(1);
    await tick();
    expect(uploads).toBe(1); // identical payload: nothing was sent
    expect(readUploadState().lastSuccessAt).toBe(Date.now());
    expect(await log()).toEqual([]);
  });

  it("does not take a sync that found no usage for a success", async () => {
    // The hook sees CLAUDE_CONFIG_DIR and is refused; the LaunchAgent does not
    // see it, finds nothing, and used to reset the failures each time.
    await tick();
    const success = Date.now();
    respond = reject(401, "invalid token");
    await writeFile(join(home.path, ".ccclub", "sync-version"), "0");
    await tick();
    const logs = join(home.path, ".claude", "projects");
    await rm(logs, { recursive: true });
    await tick();
    await tick(2 * DAY);

    const state = readUploadState();
    expect(state).toMatchObject({ lastSuccessAt: success, failures: 1 });
    expect(await log()).toHaveLength(1);
    expect(syncNotice(state, Date.now())).toMatchObject({ fix: "ccclub init" });
  });

  it("falls back to the last upload 0.10.0 recorded", async () => {
    await writeFile(join(home.path, ".ccclub", "last-upload.json"), JSON.stringify({ digest: "x", at: START - DAY }));
    expect(existsSync(getUploadStatePath())).toBe(false);
    expect(readUploadState()).toMatchObject({ lastSuccessAt: START - DAY, failures: 0 });
  });
});

describe("describeUploadFailure", () => {
  it("reduces each kind of failure to one line", () => {
    expect(describeUploadFailure(new UploadRejectedError(401, "invalid token"))).toEqual({ status: 401, reason: "HTTP 401 invalid token" });
    expect(describeUploadFailure(new DOMException("The operation was aborted", "TimeoutError"))).toEqual({ reason: "request timed out" });
    expect(describeUploadFailure(new Error("first\n  second"))).toEqual({ reason: "first second" });
  });
});

describe("syncNotice", () => {
  const now = START;

  it("stays quiet within a day of the last success, even while syncs are failing", () => {
    expect(syncNotice({ failures: 0 }, now)).toBeNull();
    expect(syncNotice({ failures: 0, lastSuccessAt: now - 23 * HOUR }, now)).toBeNull();
    expect(syncNotice({ failures: 9, lastSuccessAt: now - 23 * HOUR, since: now - 22 * HOUR, lastFailure: { at: now, reason: "ENOTFOUND" } }, now)).toBeNull();
  });

  it.each([
    [{ reason: "HTTP 401 invalid token", status: 401 }, "the server does not recognize this identity.", "ccclub init"],
    [{ reason: "HTTP 401 Unauthorized", status: 401 }, "upload failed (HTTP 401 Unauthorized).", "ccclub doctor"],
    [{ reason: "HTTP 409 outdated", status: 409 }, "this version is too old.", "npm i -g ccclub@latest"],
    [{ reason: "ENOTFOUND" }, "upload failed (ENOTFOUND).", "ccclub doctor"],
  ])("says why and what to run: %o", (failure, why, fix) => {
    const notice = syncNotice({ failures: 3, lastSuccessAt: now - 3 * DAY, since: now - 3 * DAY, lastFailure: { at: now, ...failure } }, now);
    expect(notice?.text).toBe(`Last synced 3d ago: ${why}`);
    expect(notice?.fix).toBe(fix);
  });

  it("does not blame an old failure that has since recovered", () => {
    const notice = syncNotice({ failures: 0, lastSuccessAt: now - 2 * DAY, lastFailure: { at: now - 9 * DAY, reason: "ENOTFOUND" } }, now);
    expect(notice?.text).toBe("Last synced 2d ago: nothing has been uploaded since.");
  });

  it("covers a machine that never got through at all", () => {
    const state = { failures: 40, since: now - 2 * DAY, lastFailure: { at: now, reason: "HTTP 401 invalid token", status: 401 } };
    expect(syncNotice(state, now)?.text).toBe("Not synced yet: the server does not recognize this identity.");
  });

  it("formats ages the way they are read", () => {
    expect([5_000, 4 * 60_000, 3 * HOUR, 47 * HOUR, 3 * DAY].map(formatAge)).toEqual(["<1m", "4m", "3h", "47h", "3d"]);
  });
});
