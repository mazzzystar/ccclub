import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const home = vi.hoisted(() => ({ path: "" }));
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, homedir: () => home.path };
});
vi.mock("../update-check.js", () => ({ startUpdateCheck: () => {}, fetchLatestVersion: async () => null }));

const realArgv = process.argv;

afterEach(() => {
  process.argv = realArgv;
  process.exitCode = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  rmSync(home.path, { recursive: true, force: true });
});

describe("a config.json that cannot be read", () => {
  it.each(["init", "hook", "sync", "rank"])("is reported by `ccclub %s`, not thrown at the user", async (command) => {
    home.path = mkdtempSync(join(tmpdir(), "ccclub-broken-"));
    mkdirSync(join(home.path, ".ccclub"));
    const path = join(home.path, ".ccclub", "config.json");
    writeFileSync(path, '{ "token": ');
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args) => { errors.push(args.join(" ")); });

    process.argv = ["node", "ccclub", command];
    vi.resetModules();
    await import("../index.js");
    await vi.waitFor(() => expect(process.exitCode).toBe(1), { timeout: 20_000 });

    expect(errors.join("\n")).toContain("~/.ccclub/config.json is not valid JSON.\n  You can repair it, or start over: ");
    // The token may still be in there.
    expect(readFileSync(path, "utf-8")).toBe('{ "token": ');
    expect(fetch).not.toHaveBeenCalled();
    // Each case loads the whole CLI from cold, which a busy machine does slowly.
  }, 30_000);
});
