import { readFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { extractPinnedVersion, isNewerPin, type PinOptions } from "./pin-version.js";
import { getCurrentVersion } from "./version.js";
import { atomicWriteFile } from "./fs-utils.js";
import { getClaudeSettingsPath } from "./claude-settings.js";

const LEGACY_HOOK_COMMANDS = new Set([
  "ccclub sync --silent",
  "npx ccclub sync --silent",
  "npx --yes ccclub sync --silent",
  "npx ccclub@latest sync --silent",
  "npx --yes ccclub@latest sync --silent",
]);
const VERSIONED_HOOK_COMMAND = /^npx --yes ccclub@[0-9A-Za-z][0-9A-Za-z.+-]* sync --silent$/u;
const HOOK_EVENTS = ["SessionEnd", "Stop"] as const;

/**
 * The hook runs async, so this is a kill deadline, not a wait the user feels.
 * Thirty seconds was under what a first sync of a large history needs: the
 * cold scan is killed before the scan cache is written, so the next hook
 * starts from nothing and is killed again — a machine that never gets past
 * its first sync. It bites hardest away from macOS, where there is no
 * LaunchAgent heartbeat to do the cold scan out of band.
 */
const HOOK_TIMEOUT_SECONDS = 120;

export interface ClaudeSettings {
  hooks?: Record<string, unknown[]>;
  [key: string]: unknown;
}

function hookCommand(version: string): string {
  return `npx --yes ccclub@${version} sync --silent`;
}

function isManagedHookCommand(command: string | undefined): boolean {
  if (command == null) return false;
  return LEGACY_HOOK_COMMANDS.has(command) || VERSIONED_HOOK_COMMAND.test(command);
}

function eventHasCurrentHook(settings: ClaudeSettings, event: string, currentCommand: string): boolean {
  const hooks = settings.hooks?.[event];
  if (!Array.isArray(hooks)) return false;

  let currentCount = 0;
  for (const group of hooks) {
    const g = (
      group != null && typeof group === "object"
        ? group
        : {}
    ) as { matcher?: string; hooks?: Array<{ command?: string }> };
    for (const hook of g.hooks ?? []) {
      // A null or non-object entry would throw here, and the outer catches
      // would turn that into a permanently silent no-op of hook install.
      if (hook == null || typeof hook !== "object") continue;
      if (!isManagedHookCommand(hook.command)) continue;
      if (g.matcher === undefined || hook.command !== currentCommand) return false;
      currentCount++;
    }
  }
  return currentCount === 1;
}

function managedCommandsForEvent(settings: ClaudeSettings, event: string): string[] {
  const hooks = settings.hooks?.[event];
  if (!Array.isArray(hooks)) return [];

  const commands: string[] = [];
  for (const group of hooks) {
    const g = (
      group != null && typeof group === "object"
        ? group
        : {}
    ) as { hooks?: Array<{ command?: string }> };
    for (const hook of g.hooks ?? []) {
      if (hook == null || typeof hook !== "object") continue;
      if (!isManagedHookCommand(hook.command) || hook.command == null) continue;
      commands.push(hook.command);
    }
  }
  return commands;
}

function shouldRewriteEvent(
  settings: ClaudeSettings,
  event: string,
  version: string,
  currentCommand: string,
  force = false,
): boolean {
  // Exactly this command already: nothing to write, force or not. Keeping
  // this ahead of the force check is what stops `ccclub hook` from churning
  // settings.json (and the launchctl reload on the heartbeat side).
  if (eventHasCurrentHook(settings, event, currentCommand)) return false;
  if (force) return true;
  // Trade-off: any newer managed command leaves the WHOLE event alone, so a
  // legacy duplicate sitting next to a newer pin survives until the user runs
  // the explicit `ccclub hook`. Rewriting the event to clean it up is exactly
  // the backward re-pin this guard exists to prevent.
  return !managedCommandsForEvent(settings, event).some((command) =>
    isNewerPin(extractPinnedVersion(command), version),
  );
}

/**
 * The highest managed hook pin that is ahead of this CLI, or null when none
 * is — i.e. what an automatic path just refused to rewrite.
 * @internal Pure; exported so the notice decision is testable without disk.
 */
export function newestPinAheadOf(settings: ClaudeSettings, version: string): string | null {
  let newest: string | null = null;
  for (const event of HOOK_EVENTS) {
    for (const command of managedCommandsForEvent(settings, event)) {
      const pinned = extractPinnedVersion(command);
      if (pinned == null || !isNewerPin(pinned, version)) continue;
      if (newest == null || isNewerPin(pinned, newest)) newest = pinned;
    }
  }
  return newest;
}

/** Disk-reading wrapper around newestPinAheadOf. Never throws. */
export function newerPinnedHookVersion(version = getCurrentVersion()): string | null {
  try {
    const settingsPath = getClaudeSettingsPath();
    if (!existsSync(settingsPath)) return null;
    const settings = JSON.parse(readFileSync(settingsPath, "utf-8")) as ClaudeSettings;
    return newestPinAheadOf(settings, version);
  } catch {
    return null;
  }
}

/**
 * An event's groups without any ccclub-managed command, preserving unrelated
 * hooks that happen to share a group with one.
 */
function withoutManagedHooks(groups: unknown[]): unknown[] {
  return groups.flatMap((value) => {
    if (value == null || typeof value !== "object") return [value];
    const group = value as {
      matcher?: string;
      hooks?: Array<{ command?: string; [key: string]: unknown }>;
      [key: string]: unknown;
    };
    if (!Array.isArray(group.hooks)) return [group];
    const hooks = group.hooks.filter((hook) => !isManagedHookCommand(hook?.command));
    return hooks.length > 0 ? [{ ...group, hooks }] : [];
  });
}

/**
 * Drop every ccclub hook, and the containers that held nothing else. Returns
 * whether there was one.
 * @internal Pure; exported for tests.
 */
export function removeManagedHooks(settings: ClaudeSettings): boolean {
  let changed = false;
  for (const event of HOOK_EVENTS) {
    if (settings.hooks == null || managedCommandsForEvent(settings, event).length === 0) continue;
    const rest = withoutManagedHooks(settings.hooks[event]);
    if (rest.length > 0) settings.hooks[event] = rest;
    else delete settings.hooks[event];
    changed = true;
  }
  if (changed && settings.hooks != null && Object.keys(settings.hooks).length === 0) delete settings.hooks;
  return changed;
}

/** Take our hooks out of one settings file. False only when it could not be done. */
export async function uninstallHook(settingsPath = getClaudeSettingsPath()): Promise<boolean> {
  try {
    if (!existsSync(settingsPath)) return true;
    const settings = JSON.parse(await readFile(settingsPath, "utf-8")) as ClaudeSettings;
    if (removeManagedHooks(settings)) {
      await atomicWriteFile(settingsPath, JSON.stringify(settings, null, 2) + "\n");
    }
    return true;
  } catch {
    return false;
  }
}

function installEventHook(settings: ClaudeSettings, event: string, currentCommand: string): void {
  if (!settings.hooks) settings.hooks = {};
  if (!Array.isArray(settings.hooks[event])) settings.hooks[event] = [];

  settings.hooks[event] = withoutManagedHooks(settings.hooks[event]);

  (settings.hooks[event] as unknown[]).push({
    matcher: "",
    hooks: [
      {
        type: "command",
        command: currentCommand,
        async: true,
        timeout: HOOK_TIMEOUT_SECONDS,
      },
    ],
  });
}

/** @internal Pure migration helper exported for regression tests. */
export function updateManagedHooks(
  settings: ClaudeSettings,
  version = getCurrentVersion(),
  options: PinOptions = {},
): boolean {
  const currentCommand = hookCommand(version);
  let changed = false;
  for (const event of HOOK_EVENTS) {
    if (!shouldRewriteEvent(settings, event, version, currentCommand, options.force)) continue;
    installEventHook(settings, event, currentCommand);
    changed = true;
  }
  return changed;
}

export interface HookStatus {
  /** settings.json exists and cannot be parsed, so nothing can be installed. */
  unreadable: boolean;
  /** Events without a ccclub hook. */
  missing: string[];
  /** Versions the installed hooks run; null for one that is not pinned. */
  pins: Array<string | null>;
  /** The user turned every Claude Code hook off. */
  disabled: boolean;
}

/** What is installed, without changing any of it. */
export function readHookStatus(settingsPath = getClaudeSettingsPath()): HookStatus {
  let settings: ClaudeSettings = {};
  try {
    if (existsSync(settingsPath)) settings = JSON.parse(readFileSync(settingsPath, "utf-8")) as ClaudeSettings;
  } catch {
    return { unreadable: true, missing: [...HOOK_EVENTS], pins: [], disabled: false };
  }
  const commands = HOOK_EVENTS.map((event) => managedCommandsForEvent(settings, event));
  return {
    unreadable: false,
    missing: HOOK_EVENTS.filter((_event, index) => commands[index].length === 0),
    pins: Array.from(new Set(commands.flat().map(extractPinnedVersion))),
    disabled: settings.disableAllHooks === true,
  };
}

export async function installHook(options: PinOptions = {}): Promise<boolean> {
  try {
    const settingsPath = getClaudeSettingsPath();
    await mkdir(dirname(settingsPath), { recursive: true });

    let settings: ClaudeSettings = {};
    if (existsSync(settingsPath)) {
      const raw = await readFile(settingsPath, "utf-8");
      settings = JSON.parse(raw);
    }

    if (!updateManagedHooks(settings, getCurrentVersion(), options)) return true;

    try {
      await atomicWriteFile(settingsPath, JSON.stringify(settings, null, 2) + "\n");
      return true;
    } catch {
      // Not ours to write, but whoever does may have added the unpinned hook
      // that doctor suggests for such a file. That one is as good as installed.
      const { missing, pins } = readHookStatus(settingsPath);
      return missing.length === 0 && pins.every((pin) => pin == null);
    }
  } catch {
    return false;
  }
}

export function isHookInstalled(): boolean {
  try {
    const settingsPath = getClaudeSettingsPath();
    if (!existsSync(settingsPath)) return false;
    const raw = readFileSync(settingsPath, "utf-8");
    const settings = JSON.parse(raw) as ClaudeSettings;
    const version = getCurrentVersion();
    const currentCommand = hookCommand(version);
    return HOOK_EVENTS.every((event) => !shouldRewriteEvent(settings, event, version, currentCommand));
  } catch {
    return false;
  }
}
