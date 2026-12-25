import { chmod, mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const home = vi.hoisted(() => ({ path: "" }));
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, homedir: () => home.path };
});

const { checkHeartbeat, checkHook, checkNode, checkRuntime, checkServer, checkSources, checkUploads, checkVersion } =
  await import("../commands/doctor.js");
const { getPlist } = await import("../heartbeat.js");
const { canWriteFile } = await import("../fs-utils.js");
const { installHook, readHookStatus, updateManagedHooks } = await import("../hook.js");

const NOW = Date.parse("2026-12-01T10:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const ENVS = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "OPENCODE_DATA_DIR", "AMP_DATA_DIR", "PI_AGENT_DIR", "GROK_HOME", "GEMINI_DATA_DIR", "ANTIGRAVITY_HOME"];

beforeEach(async () => {
  home.path = await mkdtemp(join(tmpdir(), "ccclub-doctor-"));
  for (const env of ENVS) vi.stubEnv(env, "");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(home.path, { recursive: true, force: true });
});

describe("checkNode and checkVersion", () => {
  it("fails on a Node ccclub cannot run on, and only warns about an old ccclub", () => {
    expect(checkNode("v16.20.2", "/usr/local/bin/node").level).toBe("fail");
    expect(checkNode("v22.1.0", "/usr/local/bin/node").level).toBe("ok");
    expect(checkVersion("0.10.0", "0.10.1")).toMatchObject({ level: "warn", fix: "npm i -g ccclub@latest" });
    expect(checkVersion("0.10.1", "0.10.0").level).toBe("ok");
    expect(checkVersion("0.10.0", null).level).toBe("ok");
  });
});

describe("checkHeartbeat", () => {
  const running = { loaded: true, pid: null, lastExitCode: 0 };
  const always = () => true;
  const never = () => false;

  it("tells apart the ways a LaunchAgent stops doing its job", () => {
    const plist = getPlist("0.10.0");
    expect(checkHeartbeat(plist, running, "0.10.0", never, always).level).toBe("ok");
    expect(checkHeartbeat(null, running, "0.10.0", never, always)).toMatchObject({ level: "fail", detail: "not installed" });
    expect(checkHeartbeat(plist, { ...running, loaded: false }, "0.10.0", never, always)).toMatchObject({ level: "fail", fix: "ccclub hook" });
    expect(checkHeartbeat(plist, running, "0.10.0", never, never).detail).toContain("cannot find npx");
    expect(checkHeartbeat(plist, { ...running, lastExitCode: 127 }, "0.10.0", never, always).level).toBe("fail");
    expect(checkHeartbeat(plist, { ...running, lastExitCode: 1 }, "0.10.0", never, always).level).toBe("warn");
  });

  it("names an older pin and accepts a newer one", () => {
    expect(checkHeartbeat(getPlist("0.9.9"), running, "0.10.0", never, always)).toMatchObject({ level: "warn", detail: "loaded, but runs ccclub@0.9.9" });
    expect(checkHeartbeat(getPlist("0.11.0"), running, "0.10.0", never, always).level).toBe("ok");
  });
});

describe("the runtime copy", () => {
  const running = { loaded: true, pid: null, lastExitCode: 0 };

  it("makes the LaunchAgent independent of what its PATH can find", () => {
    const plist = getPlist("0.10.0");
    expect(checkHeartbeat(plist, running, "0.10.0", () => true, () => false).level).toBe("ok");
    // A plist from before there was one still depends on it.
    const old = plist.replace(/sh &?"?.*sync\.sh"? \|\| /u, "");
    expect(checkHeartbeat(old, running, "0.10.0", () => true, () => false).level).toBe("fail");
  });

  it("is reported only when missing, since syncs still work without it", () => {
    expect(checkRuntime(["0.10.0", null], () => true)).toEqual([]);
    expect(checkRuntime(["0.10.0"], () => false)).toMatchObject([{ level: "warn", fix: "ccclub hook" }]);
  });
});

describe("checkHook", () => {
  const settingsPath = () => join(home.path, ".claude", "settings.json");
  const check = () => checkHook(readHookStatus(settingsPath()), settingsPath(), "0.10.0");

  async function writeSettings(content: string): Promise<void> {
    await mkdir(dirname(settingsPath()), { recursive: true });
    await writeFile(settingsPath(), content);
  }

  it("reads what is installed", async () => {
    expect(check()).toMatchObject({ level: "fail", fix: "ccclub hook" });

    const settings: Record<string, unknown> = {};
    updateManagedHooks(settings, "0.10.0");
    await writeSettings(JSON.stringify(settings));
    expect(check()).toMatchObject({ level: "ok", detail: "ccclub@0.10.0 in ~/.claude/settings.json" });

    await writeSettings(JSON.stringify({ ...settings, disableAllHooks: true }));
    expect(check().level).toBe("warn");

    await writeSettings(JSON.stringify({ hooks: { Stop: (settings.hooks as Record<string, unknown>).Stop } }));
    expect(check()).toMatchObject({ level: "fail", detail: "not installed for SessionEnd in ~/.claude/settings.json" });

    await writeSettings("{ // comment\n}");
    expect(check()).toMatchObject({ level: "fail", detail: "cannot be installed: ~/.claude/settings.json is not valid JSON" });
  });

  it("does not send the owner of a read-only settings file round in circles", async () => {
    const store = join(home.path, "store");
    await mkdir(store);
    await mkdir(dirname(settingsPath()));
    await symlink(join(store, "settings.json"), settingsPath());
    const deploy = async (content: unknown) => {
      await chmod(store, 0o755);
      await writeFile(join(store, "settings.json"), JSON.stringify(content));
      await chmod(store, 0o555);
    };
    const checkStore = async () => checkHook(readHookStatus(settingsPath()), settingsPath(), "0.10.0", await canWriteFile(settingsPath()));

    try {
      await deploy({});
      expect(await installHook()).toBe(false);
      const found = await checkStore();
      expect(found).toMatchObject({ level: "fail", detail: "cannot be installed: ~/.claude/settings.json is read-only" });
      expect(found.fix).not.toContain("ccclub hook");

      // Following the advice settles it, for the installer as well.
      const command = found.fix?.split("hooks: ")[1];
      const groups = [{ hooks: [{ type: "command", command }] }];
      await deploy({ hooks: { Stop: groups, SessionEnd: groups } });
      expect((await checkStore()).level).toBe("ok");
      expect(await installHook({ force: true })).toBe(true);
    } finally {
      await chmod(store, 0o755);
    }
  });

  it("names an older pin", async () => {
    const settings = {};
    updateManagedHooks(settings, "0.9.9");
    await writeSettings(JSON.stringify(settings));
    expect(check()).toMatchObject({ level: "warn", detail: "installed, but runs ccclub@0.9.9" });
  });
});

describe("checkUploads", () => {
  it("fails once nothing gets through, not on the first hiccup", () => {
    const offline = { at: NOW, reason: "ENOTFOUND" };
    const levels = [
      { failures: 0, lastSuccessAt: NOW - HOUR },
      { failures: 0, lastSuccessAt: NOW - 25 * HOUR },
      { failures: 2, lastSuccessAt: NOW - HOUR, lastFailure: offline },
      { failures: 2, lastSuccessAt: NOW - 25 * HOUR, lastFailure: offline },
      { failures: 1, lastSuccessAt: NOW - HOUR, lastFailure: { at: NOW, reason: "HTTP 401 invalid token", status: 401 } },
      { failures: 0 },
    ].map((state) => checkUploads(state, NOW).level);
    expect(levels).toEqual(["ok", "fail", "warn", "fail", "fail", "fail"]);
  });

  it("does not call a machine broken that has no usage to upload", () => {
    expect(checkUploads({ failures: 0 }, NOW, false)).toMatchObject({ level: "note", detail: "nothing to upload yet" });
    expect(checkUploads({ failures: 0, lastSuccessAt: NOW - 25 * HOUR }, NOW, false).level).toBe("fail");
  });

  it("keeps a past failure as history", () => {
    const state = { failures: 0, lastSuccessAt: NOW - 5 * 60_000, lastFailure: { at: NOW - 3 * HOUR, reason: "ENOTFOUND" } };
    expect(checkUploads(state, NOW)).toMatchObject({ level: "ok", detail: "5m ago (last failure 3h ago: ENOTFOUND)" });
  });
});

describe("checkServer", () => {
  const config = { apiUrl: "https://ccclub.test", token: "t" };

  it("asks with one read, and separates unreachable from unrecognized", async () => {
    const calls: Array<[string, RequestInit | undefined]> = [];
    const answer = (status: number, body: unknown = { displayName: "Ann" }) => vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push([url, init]);
      return { ok: status === 200, status, json: async () => body } as unknown as Response;
    }));

    answer(200);
    expect((await checkServer(config)).map((check) => check.level)).toEqual(["ok", "ok"]);
    answer(401, { error: "invalid token" });
    expect((await checkServer(config))[1]).toMatchObject({ level: "fail", fix: "ccclub init" });
    answer(401, "<html>"); // a proxy's: a new identity would not help
    expect(await checkServer(config)).toMatchObject([{ level: "fail", detail: "https://ccclub.test answers HTTP 401" }]);
    answer(503);
    expect(await checkServer(config)).toMatchObject([{ level: "fail", detail: "https://ccclub.test answers HTTP 503" }]);
    expect(calls.every(([, init]) => init?.method === undefined && init?.body === undefined)).toBe(true);

    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } }); }));
    expect(await checkServer(config)).toMatchObject([{ level: "fail", detail: "cannot reach https://ccclub.test (ENOTFOUND)" }]);
  });
});

describe("checkSources", () => {
  async function writeLog(path: string, ageMs: number): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "{}");
    await utimes(path, new Date(NOW - ageMs), new Date(NOW - ageMs));
  }

  it("reports the newest log per source and folds the absent ones into one line", async () => {
    await writeLog(join(home.path, ".claude", "projects", "p", "old.jsonl"), 90 * HOUR);
    await writeLog(join(home.path, ".claude", "projects", "p", "new.jsonl"), 2 * HOUR);
    await writeLog(join(home.path, ".codex", "archived_sessions", "a.jsonl.zst"), 72 * HOUR);

    const checks = await checkSources(["claude", "codex", "amp", "grok"], NOW, "darwin");

    expect(checks).toEqual([
      { level: "ok", label: "Claude", detail: "newest log 2h old" },
      { level: "ok", label: "Codex", detail: "newest log 3d old" },
      { level: "note", label: "No logs", detail: expect.stringContaining("Amp, Grok") },
    ]);
  });

  it("catches a custom location that is wrong, or that launchd cannot see", async () => {
    vi.stubEnv("CODEX_HOME", join(home.path, "nowhere"));
    expect(await checkSources(["codex"], NOW, "darwin")).toMatchObject([{ level: "fail", fix: "unset CODEX_HOME" }]);

    await writeLog(join(home.path, "codex", "sessions", "a.jsonl"), HOUR);
    vi.stubEnv("CODEX_HOME", join(home.path, "codex"));
    expect(await checkSources(["codex"], NOW, "darwin")).toMatchObject([{ level: "warn", fix: 'launchctl setenv CODEX_HOME "$CODEX_HOME"' }]);
    expect(await checkSources(["codex"], NOW, "linux")).toMatchObject([{ level: "ok" }]);
  });
});
