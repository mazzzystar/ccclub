import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { hookEntries, newestPinAheadOf, removeManagedHooks, updateManagedHooks, yieldToOlderPin, type ClaudeSettings } from "../hook.js";

const require = createRequire(import.meta.url);
// The CJS postinstall script can't import the ESM hook module, so it carries
// its own copy of the hook group. These tests pin the two together - a drifted
// timeout is how a plain reinstall silently reinstated the 30s kill deadline.
const postinstall = require("../../scripts/postinstall.cjs") as {
  buildHookGroup: (version: string, platform?: string) => unknown;
};

const CURRENT_COMMAND = "npx --yes ccclub@0.6.13 sync --silent";

describe("updateManagedHooks", () => {
  it("migrates stale commands without deleting unrelated hooks", () => {
    const settings: ClaudeSettings = {
      hooks: {
        SessionEnd: [
          null,
          {
            matcher: "",
            hooks: [
              { type: "command", command: "ccclub sync --silent", async: true },
              { type: "command", command: "notify-send done" },
            ],
          },
        ],
        Stop: [{
          hooks: [{ type: "command", command: "npx ccclub sync --silent" }],
        }],
      },
    };

    expect(updateManagedHooks(settings, "0.6.13")).toBe(true);
    expect(settings.hooks?.SessionEnd).toEqual([
      null,
      {
        matcher: "",
        hooks: [{ type: "command", command: "notify-send done" }],
      },
      installedGroup("0.6.13"),
    ]);
    expect(settings.hooks?.Stop).toEqual([installedGroup("0.6.13")]);
  });

  it("is idempotent once both events carry exactly the current entries", () => {
    const currentGroup = installedGroup("0.6.13");
    const settings: ClaudeSettings = {
      hooks: {
        SessionEnd: [structuredClone(currentGroup)],
        Stop: [structuredClone(currentGroup)],
      },
    };
    const before = structuredClone(settings);

    expect(updateManagedHooks(settings, "0.6.13")).toBe(false);
    expect(settings).toEqual(before);
  });

  it("re-pins an older timeout only when the version-pinned command changes", () => {
    // Only the command and matcher are compared, so raising the timeout does
    // not rewrite anybody's settings on its own. Existing installs pick the
    // new value up on the next release, through the normal re-pin path.
    const shortTimeout = () => {
      const group = installedGroup("0.6.13");
      for (const hook of group.hooks) hook.timeout = 30;
      return group;
    };
    const settings: ClaudeSettings = { hooks: { SessionEnd: [shortTimeout()], Stop: [shortTimeout()] } };

    expect(updateManagedHooks(settings, "0.6.13")).toBe(false);
    expect(JSON.stringify(settings)).toContain('"timeout":30');

    expect(updateManagedHooks(settings, "0.6.14")).toBe(true);
    expect(settings.hooks?.Stop).toEqual([installedGroup("0.6.14")]);
  });

  it("tolerates null and non-object entries inside a group's hooks array", () => {
    // These used to throw on `hook.command`, and the callers' outer catches
    // turned that into a permanently silent no-op of hook install.
    const settings: ClaudeSettings = {
      hooks: {
        SessionEnd: [{
          matcher: "",
          hooks: [null, "junk", { type: "command", command: "ccclub sync --silent" }],
        }],
        Stop: [],
      },
    };

    expect(() => updateManagedHooks(settings, "0.6.13")).not.toThrow();
    const json = JSON.stringify(settings.hooks?.SessionEnd);
    expect(json).toContain(CURRENT_COMMAND); // re-pinned
    expect(json).toContain('"junk"'); // unknown entries preserved
    expect(json).not.toContain('"ccclub sync --silent"'); // legacy removed
  });

  it("does not let 0.8.0 rewrite hooks already pinned to 0.9.3", () => {
    const currentGroup = pinnedGroup("0.9.3");
    const settings: ClaudeSettings = {
      hooks: {
        SessionEnd: [structuredClone(currentGroup)],
        Stop: [structuredClone(currentGroup)],
      },
    };
    const before = structuredClone(settings);

    expect(updateManagedHooks(settings, "0.8.0")).toBe(false);
    expect(settings).toEqual(before);
  });

  it("lets 0.9.3 replace hooks still pinned to 0.8.0", () => {
    const settings: ClaudeSettings = {
      hooks: {
        SessionEnd: [pinnedGroup("0.8.0")],
        Stop: [pinnedGroup("0.8.0")],
      },
    };

    expect(updateManagedHooks(settings, "0.9.3")).toBe(true);
    expect(JSON.stringify(settings.hooks)).toContain("ccclub@0.9.3");
    expect(JSON.stringify(settings.hooks)).not.toContain("ccclub@0.8.0");
  });

  it("upgrades only the stale event when the other event is already newer", () => {
    const settings: ClaudeSettings = {
      hooks: {
        SessionEnd: [pinnedGroup("0.9.4")],
        Stop: [pinnedGroup("0.8.0")],
      },
    };

    expect(updateManagedHooks(settings, "0.9.3")).toBe(true);
    expect(settings.hooks?.SessionEnd).toEqual([pinnedGroup("0.9.4")]);
    expect(JSON.stringify(settings.hooks?.Stop)).toContain("ccclub@0.9.3");
    expect(JSON.stringify(settings.hooks?.Stop)).not.toContain("ccclub@0.8.0");
  });
});

describe("postinstall hook group", () => {
  it("is byte-for-byte what installEventHook writes, timeout included", () => {
    const settings: ClaudeSettings = {};

    expect(updateManagedHooks(settings, "0.9.4")).toBe(true);
    for (const event of ["SessionEnd", "Stop"]) {
      expect(settings.hooks?.[event], event).toEqual([postinstall.buildHookGroup("0.9.4")]);
    }
    for (const platform of ["darwin", "linux", "win32"] as const) {
      expect(postinstall.buildHookGroup("0.9.4", platform)).toEqual({ matcher: "", hooks: hookEntries("0.9.4", platform) });
    }
  });
});

describe("hookEntries", () => {
  // Exactly what 0.6.13 to 0.10.0 look for. An entry that misses it is one
  // they do not know is ccclub's, and they add their own next to it.
  const PUBLISHED_PATTERN = /^npx --yes ccclub@[0-9A-Za-z][0-9A-Za-z.+-]* sync --silent$/u;

  it("runs the runtime copy, and keeps one entry older versions recognize but Claude Code never fires", () => {
    const [runtime, placeholder] = hookEntries("0.11.0", "darwin");
    expect(runtime.command).toBe(
      'sh "$HOME/.ccclub/runtime/0.11.0/sync.sh" || npx --yes ccclub@0.11.0 sync --silent',
    );
    expect(runtime.if).toBeUndefined();
    expect(placeholder.command).toMatch(PUBLISHED_PATTERN);
    expect(placeholder.if).toBeTruthy();
  });

  it("keeps the plain npx command on Windows, where the shell may be PowerShell", () => {
    expect(hookEntries("0.11.0", "win32")).toEqual(pinnedGroup("0.11.0").hooks);
  });

  it("is taken out whole, whichever version wrote it", () => {
    const theirs = { type: "command", command: "notify-send done" };
    const group = installedGroup("0.12.0");
    const settings: ClaudeSettings = { hooks: { Stop: [{ ...group, hooks: [...group.hooks, theirs] }] } };
    expect(removeManagedHooks(settings)).toBe(true);
    expect(settings.hooks).toEqual({ Stop: [{ matcher: "", hooks: [theirs] }] });
  });
});

describe("yieldToOlderPin", () => {
  /** What an older CLI leaves of `version`'s hook when it installs its own. */
  const replacedBy = (older: string, version = "0.11.0"): ClaudeSettings => ({
    hooks: { Stop: [{ matcher: "", hooks: [hookEntries(version, "darwin")[0]] }, pinnedGroup(older)] },
  });

  it("leaves the machine to an older version somebody went back to", () => {
    const settings = replacedBy("0.10.0");
    expect(yieldToOlderPin(settings, "0.11.0")).toBe(true);
    expect(settings.hooks).toEqual({ Stop: [pinnedGroup("0.10.0")] });
  });

  it("does not yield to a version that takes over without being asked", () => {
    const settings = replacedBy("0.9.4");
    const before = structuredClone(settings);
    expect(yieldToOlderPin(settings, "0.11.0")).toBe(false);
    expect(settings).toEqual(before);
  });

  it("does not take the entry its predecessor left for old versions as a request", () => {
    // Both are older pins next to a runtime command. Yielding here would leave
    // only the entry that never fires.
    const settings: ClaudeSettings = { hooks: { SessionEnd: [installedGroup("0.11.0")], Stop: [installedGroup("0.11.0")] } };
    const before = structuredClone(settings);
    expect(yieldToOlderPin(settings, "0.12.0")).toBe(false);
    expect(settings).toEqual(before);
    expect(updateManagedHooks(settings, "0.12.0")).toBe(true);
    expect(settings.hooks).toEqual({ SessionEnd: [installedGroup("0.12.0")], Stop: [installedGroup("0.12.0")] });
  });

  it("only ever takes out its own hook", () => {
    // 0.10.0 was put back over 0.11.0, and now 0.12.0 runs: a newer version
    // taking over as usual, not the one that was backed out of.
    expect(yieldToOlderPin(replacedBy("0.10.0", "0.11.0"), "0.12.0")).toBe(false);
  });

  it("has nothing to yield on an ordinary upgrade, or in its own hooks", () => {
    expect(yieldToOlderPin({ hooks: { Stop: [pinnedGroup("0.10.0")] } }, "0.11.0")).toBe(false);
    expect(yieldToOlderPin({ hooks: { Stop: [installedGroup("0.11.0")] } }, "0.11.0")).toBe(false);
    expect(yieldToOlderPin({}, "0.11.0")).toBe(false);
  });
});

describe("updateManagedHooks force", () => {
  it("re-pins a newer hook only when an explicit path forces it", () => {
    const settings: ClaudeSettings = {
      hooks: {
        SessionEnd: [pinnedGroup("0.9.5")],
        Stop: [pinnedGroup("0.9.5")],
      },
    };

    expect(updateManagedHooks(settings, "0.9.4")).toBe(false);
    expect(JSON.stringify(settings.hooks)).toContain("ccclub@0.9.5");

    expect(updateManagedHooks(settings, "0.9.4", { force: true })).toBe(true);
    expect(JSON.stringify(settings.hooks)).toContain("ccclub@0.9.4");
    expect(JSON.stringify(settings.hooks)).not.toContain("ccclub@0.9.5");
  });

  it("stays a no-op on the current command even under force", () => {
    const settings: ClaudeSettings = {
      hooks: {
        SessionEnd: [installedGroup("0.9.4")],
        Stop: [installedGroup("0.9.4")],
      },
    };
    const before = structuredClone(settings);

    expect(updateManagedHooks(settings, "0.9.4", { force: true })).toBe(false);
    expect(settings).toEqual(before);
  });
});

describe("newestPinAheadOf", () => {
  it("reports the highest pin ahead of this CLI, and null when none is", () => {
    const ahead: ClaudeSettings = {
      hooks: {
        SessionEnd: [pinnedGroup("0.9.5")],
        Stop: [pinnedGroup("0.10.0")],
      },
    };
    expect(newestPinAheadOf(ahead, "0.9.4")).toBe("0.10.0");

    const behind: ClaudeSettings = {
      hooks: {
        SessionEnd: [pinnedGroup("0.8.0")],
        Stop: [pinnedGroup("0.9.4")],
      },
    };
    expect(newestPinAheadOf(behind, "0.9.4")).toBeNull();
    expect(newestPinAheadOf({}, "0.9.4")).toBeNull();
  });
});

/** What this version writes. */
function installedGroup(version: string) {
  return { matcher: "", hooks: hookEntries(version) };
}

/** What versions up to 0.10.0 wrote. */
function pinnedGroup(version: string) {
  return {
    matcher: "",
    hooks: [{
      type: "command",
      command: `npx --yes ccclub@${version} sync --silent`,
      async: true,
      timeout: 120,
    }],
  };
}
