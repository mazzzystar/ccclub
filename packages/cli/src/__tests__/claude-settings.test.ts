import { existsSync, lstatSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Claude Code reads settings.json from CLAUDE_CONFIG_DIR when it is set. The
// collector knew that and the installers did not, so those users' logs were
// found while their hook sat in a file nothing reads.

const home = vi.hoisted(() => ({ path: "" }));
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, homedir: () => home.path };
});

const { getClaudeSettingsPath } = await import("../claude-settings.js");
const { installHook, isHookInstalled } = await import("../hook.js");
const { getStatuslineState, installStatusline } = await import("../statusline-install.js");

beforeEach(async () => {
  home.path = await mkdtemp(join(tmpdir(), "ccclub-claude-settings-"));
  vi.stubEnv("CLAUDE_CONFIG_DIR", "");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home.path, { recursive: true, force: true });
});

describe("getClaudeSettingsPath", () => {
  it("resolves the variable the way the Claude collector does", () => {
    const cases: Array<[string, string]> = [
      ["", join(home.path, ".claude", "settings.json")],
      [" , ", join(home.path, ".claude", "settings.json")],
      ["/work/claude", "/work/claude/settings.json"],
      ["~/claude-work", join(home.path, "claude-work", "settings.json")],
      ["/work/claude/projects", "/work/claude/settings.json"],
      ["/work/claude, /other", "/work/claude/settings.json"],
    ];
    for (const [value, expected] of cases) {
      vi.stubEnv("CLAUDE_CONFIG_DIR", value);
      expect(getClaudeSettingsPath()).toBe(expected);
    }
  });
});

describe("installing into the settings Claude Code reads", () => {
  it("puts the hook and the statusline under CLAUDE_CONFIG_DIR", async () => {
    const dir = join(home.path, "claude-work");
    vi.stubEnv("CLAUDE_CONFIG_DIR", dir);

    expect(isHookInstalled()).toBe(false);
    expect(await installHook()).toBe(true);
    expect(await installStatusline()).toBe(true);

    expect(isHookInstalled()).toBe(true);
    expect(await getStatuslineState()).toBe("ours");
    expect(existsSync(join(dir, "settings.json"))).toBe(true);
    expect(existsSync(join(home.path, ".claude"))).toBe(false);
  });

  it("keeps a symlinked settings.json a symlink", async () => {
    const dotfile = join(home.path, "dotfiles.json");
    const link = join(home.path, ".claude", "settings.json");
    await mkdir(join(home.path, ".claude"));
    await writeFile(dotfile, JSON.stringify({ model: "opus" }));
    await symlink(dotfile, link);

    await installHook();
    await installStatusline();

    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    const settings = JSON.parse(readFileSync(dotfile, "utf-8"));
    expect(settings.model).toBe("opus");
    expect(settings.hooks.Stop).toHaveLength(1);
    expect(settings.statusLine.command).toBe("ccclub-statusline");
  });
});
