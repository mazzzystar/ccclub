import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

// launchd stops a job by killing its processes, so a heartbeat that unloads
// its own LaunchAgent dies on the spot. launchctl is a fake here: the real one
// goes by the label inside the file, and would take down the developer's own
// agent whatever HOME says.

const LABEL = "dev.ccclub.sync";
const home = vi.hoisted(() => ({ path: "" }));
const launchd = vi.hoisted(() => ({
  /** Main process of the running job; null when it is not running. */
  pid: null as number | null,
  loaded: true,
  reloads: [] as Array<{ action: string; plist: string }>,
}));

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, homedir: () => home.path };
});
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const fs = await import("node:fs");
  return {
    ...actual,
    execFile: (file: string, args: string[], done: (err: Error | null, stdout: string) => void) => {
      if (file === "ps") return done(null, `${process.pid} ${process.ppid}\n${process.ppid} 1\n`);
      if (args[0] === "print") {
        if (!launchd.loaded) return done(new Error("Could not find service"), "");
        return done(null, `\tstate = running\n${launchd.pid == null ? "" : `\tpid = ${launchd.pid}\n`}\tlast exit code = 0\n`);
      }
      launchd.reloads.push({ action: args[0], plist: fs.readFileSync(args[1], "utf-8") });
      return done(null, "");
    },
  };
});

home.path = mkdtempSync(join(tmpdir(), "ccclub-heartbeat-"));
const { getHeartbeatPath, getPlist, installHeartbeat } = await import("../heartbeat.js");
const plistPath = getHeartbeatPath();
const realPlatform = process.platform;

beforeEach(() => {
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  launchd.pid = null;
  launchd.loaded = true;
  launchd.reloads.length = 0;
  rmSync(join(home.path, "Library"), { recursive: true, force: true });
  mkdirSync(join(home.path, "Library", "LaunchAgents"), { recursive: true });
});

afterAll(() => {
  Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
  vi.unstubAllEnvs();
  rmSync(home.path, { recursive: true, force: true });
});

describe("installHeartbeat", () => {
  it("rewrites a stale plist without unloading the job it is running in", async () => {
    // What ccclub sees there: npx is the job, this process is its child, and
    // the label is nowhere in the environment.
    vi.stubEnv("XPC_SERVICE_NAME", "0");
    launchd.pid = process.ppid;
    writeFileSync(plistPath, "stale");

    expect(await installHeartbeat()).toBe(true);

    expect(readFileSync(plistPath, "utf-8")).toBe(getPlist());
    expect(launchd.reloads).toEqual([]);
  });

  it("reloads from anywhere else, with the new plist already on disk", async () => {
    // A run is in progress, but it is somebody else's.
    launchd.pid = 999_999;
    writeFileSync(plistPath, "stale");

    expect(await installHeartbeat()).toBe(true);

    // The write comes first: whatever interrupts the reload, the next login
    // loads the new definition rather than the stale one.
    expect(launchd.reloads).toEqual([
      { action: "unload", plist: getPlist() },
      { action: "load", plist: getPlist() },
    ]);
  });

  it("loads an agent that went missing behind a current plist, when asked to", async () => {
    writeFileSync(plistPath, getPlist());
    launchd.loaded = false;

    await installHeartbeat();
    expect(launchd.reloads).toEqual([]);
    await installHeartbeat({ force: true });
    expect(launchd.reloads.map((call) => call.action)).toEqual(["load"]);
  });

  it("only loads when there was nothing to replace", async () => {
    expect(await installHeartbeat()).toBe(true);
    expect(existsSync(plistPath)).toBe(true);
    expect(launchd.reloads.map((call) => call.action)).toEqual(["load"]);
  });
});

describe("postinstall updateHeartbeat", () => {
  // The script resolves its paths from the real node:os at require time and
  // finds launchctl on PATH, so both point into the temp HOME.
  const require = createRequire(import.meta.url);
  const modulePath = require.resolve("../../scripts/postinstall.cjs");
  const bin = join(home.path, "bin");
  const callLog = join(home.path, "launchctl.log");
  mkdirSync(bin);

  vi.stubEnv("HOME", home.path);
  delete require.cache[modulePath];
  const postinstall = require(modulePath) as { updateHeartbeat: () => void };
  delete require.cache[modulePath];
  vi.unstubAllEnvs();

  function stubLaunchctl(jobPid: number): void {
    writeFileSync(
      join(bin, "launchctl"),
      `#!/bin/sh\nif [ "$1" = print ]; then echo "	pid = ${jobPid}"; else echo "$1" >> "${callLog}"; fi\n`,
      { mode: 0o755 },
    );
  }
  const reloads = () => (existsSync(callLog) ? readFileSync(callLog, "utf-8").trim().split("\n") : []);

  beforeEach(() => {
    rmSync(callLog, { force: true });
    writeFileSync(join(bin, "ps"), `#!/bin/sh\necho "${process.pid} ${process.ppid}"\n`, { mode: 0o755 });
    // Only the stubs: the real launchctl must not be reachable from here.
    vi.stubEnv("PATH", bin);
    writeFileSync(plistPath, "stale");
  });

  it("does not unload the job npx is installing from", () => {
    stubLaunchctl(process.ppid);
    postinstall.updateHeartbeat();
    expect(readFileSync(plistPath, "utf-8")).toContain(`<string>${LABEL}</string>`);
    expect(reloads()).toEqual([]);
  });

  it("still reloads on an ordinary npm install", () => {
    stubLaunchctl(999_999);
    postinstall.updateHeartbeat();
    expect(reloads()).toEqual(["unload", "load"]);
  });
});
