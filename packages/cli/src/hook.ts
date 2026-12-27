import { readFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { extractPinnedVersion, isNewerPin, type PinOptions } from "./pin-version.js";
import { backgroundCommand, installRuntime } from "./runtime.js";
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
// Looser than what hookEntries writes, so that a later version may change the
// front of the command and still be recognized by this one.
const RUNTIME_HOOK_COMMAND = /^sh "\$HOME\/\.ccclub\/runtime\/.+ \|\| npx --yes ccclub@[0-9A-Za-z][0-9A-Za-z.+-]* sync --silent$/u;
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

interface HookEntry {
  type: string;
  command: string;
  if?: string;
  async: boolean;
  timeout: number;
}

/**
 * The ccclub entries one event carries.
 *
 * Versions up to 0.10.0 recognize a ccclub hook by its exact command, the
 * plain npx one. Left with only the runtime command, an old global install or
 * a stray `npx ccclub@0.9.9` would not see it and add its own beside it, on
 * every run. So the npx command stays in the file as a second entry that never
 * fires: Claude Code evaluates `if` for tool events only, and does not run a
 * hook that has one on any other event. From 0.9.5 on, a CLI that finds a
 * newer pin there leaves the whole event alone. (A Claude Code too old to know
 * `if` runs both, and the second finds the first one's lock.)
 *
 * Windows keeps the npx command as its only hook: Claude Code runs hooks with
 * PowerShell there when Git Bash is not installed.
 * @internal exported for tests and the postinstall lockstep check.
 */
export function hookEntries(version: string, platform: NodeJS.Platform = process.platform): HookEntry[] {
  const npx = { type: "command", command: `npx --yes ccclub@${version} sync --silent` };
  const options = { async: true, timeout: HOOK_TIMEOUT_SECONDS };
  if (platform === "win32") return [{ ...npx, ...options }];
  return [
    { type: "command", command: backgroundCommand(version), ...options },
    { ...npx, if: "Never", ...options },
  ];
}

function isManagedHookCommand(command: string): boolean {
  return LEGACY_HOOK_COMMANDS.has(command) || VERSIONED_HOOK_COMMAND.test(command) || RUNTIME_HOOK_COMMAND.test(command);
}

interface ManagedHook {
  command: string;
  if?: unknown;
  /** Whether the group it sits in has a matcher, which ours always do. */
  matched: boolean;
}

function managedHooksForEvent(settings: ClaudeSettings, event: string): ManagedHook[] {
  const groups = settings.hooks?.[event];
  if (!Array.isArray(groups)) return [];

  const managed: ManagedHook[] = [];
  for (const group of groups) {
    const g = (
      group != null && typeof group === "object"
        ? group
        : {}
    ) as { matcher?: string; hooks?: Array<{ command?: string; if?: unknown }> };
    for (const hook of g.hooks ?? []) {
      // A null or non-object entry would throw here, and the outer catches
      // would turn that into a permanently silent no-op of hook install.
      if (hook == null || typeof hook !== "object") continue;
      if (hook.command == null || !isManagedHookCommand(hook.command)) continue;
      managed.push({ command: hook.command, if: hook.if, matched: g.matcher !== undefined });
    }
  }
  return managed;
}

function managedCommandsForEvent(settings: ClaudeSettings, event: string): string[] {
  return managedHooksForEvent(settings, event).map((hook) => hook.command);
}

function eventIsCurrent(settings: ClaudeSettings, event: string, entries: HookEntry[]): boolean {
  const managed = managedHooksForEvent(settings, event);
  return managed.length === entries.length &&
    managed.every((hook, at) => hook.matched && hook.command === entries[at].command && hook.if === entries[at].if);
}

function shouldRewriteEvent(
  settings: ClaudeSettings,
  event: string,
  version: string,
  entries: HookEntry[],
  force = false,
): boolean {
  // Exactly these entries already: nothing to write, force or not. Keeping
  // this ahead of the force check is what stops `ccclub hook` from churning
  // settings.json (and the launchctl reload on the heartbeat side).
  if (eventIsCurrent(settings, event, entries)) return false;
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
 * An event's groups without the hooks whose command `drop` picks, preserving
 * unrelated ones that happen to share a group with them.
 */
function withoutHooks(groups: unknown[], drop: (command: string) => boolean): unknown[] {
  return groups.flatMap((value) => {
    if (value == null || typeof value !== "object") return [value];
    const group = value as {
      matcher?: string;
      hooks?: Array<{ command?: string; [key: string]: unknown }>;
      [key: string]: unknown;
    };
    if (!Array.isArray(group.hooks)) return [group];
    const hooks = group.hooks.filter((hook) => typeof hook?.command !== "string" || !drop(hook.command));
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
    const rest = withoutHooks(settings.hooks[event], isManagedHookCommand);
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

function installEventHook(settings: ClaudeSettings, event: string, entries: HookEntry[]): void {
  if (!settings.hooks) settings.hooks = {};
  if (!Array.isArray(settings.hooks[event])) settings.hooks[event] = [];

  settings.hooks[event] = withoutHooks(settings.hooks[event], isManagedHookCommand);

  (settings.hooks[event] as unknown[]).push({ matcher: "", hooks: entries });
}

/** @internal Pure migration helper exported for regression tests. */
export function updateManagedHooks(
  settings: ClaudeSettings,
  version = getCurrentVersion(),
  options: PinOptions = {},
): boolean {
  const entries = hookEntries(version);
  let changed = false;
  for (const event of HOOK_EVENTS) {
    if (!shouldRewriteEvent(settings, event, version, entries, options.force)) continue;
    installEventHook(settings, event, entries);
    changed = true;
  }
  return changed;
}

/** The first release that leaves a newer pin alone unless told otherwise. */
const FIRST_GUARDED_VERSION = "0.9.5";

/**
 * Take this version's own hook out where somebody has gone back to an older
 * ccclub. Returns whether that is the case.
 *
 * `npx ccclub@0.10.0 hook` is how to do that, for instance because this
 * version turned out to be broken. It replaces every hook it recognizes, which
 * is the placeholder but not the runtime command beside it, and that one would
 * then re-pin everything forward on the next turn. No CLI from 0.9.5 on
 * replaces a newer pin on its own, so an older one next to a runtime command
 * with no placeholder left means a person asked for it. (Anything before 0.9.5
 * does it unasked, and is still overruled.)
 * @internal Pure; exported for tests.
 */
export function yieldToOlderPin(settings: ClaudeSettings, version: string): boolean {
  let yielded = false;
  for (const event of HOOK_EVENTS) {
    const managed = managedHooksForEvent(settings, event);
    const runtime = managed.filter((hook) => RUNTIME_HOOK_COMMAND.test(hook.command));
    const others = managed.filter((hook) => !runtime.includes(hook));
    if (runtime.length === 0 || others.length === 0) continue;
    // Not the hook of another version: that one is about to be replaced as in
    // any upgrade, and the older pin beside it is its own placeholder.
    if (runtime.some((hook) => extractPinnedVersion(hook.command) !== version)) continue;
    const asked = others.every((hook) => {
      const pin = extractPinnedVersion(hook.command);
      return hook.if === undefined && pin != null &&
        isNewerPin(version, pin) && !isNewerPin(FIRST_GUARDED_VERSION, pin);
    });
    if (!asked) continue;
    settings.hooks![event] = withoutHooks(settings.hooks![event], (command) => RUNTIME_HOOK_COMMAND.test(command));
    yielded = true;
  }
  return yielded;
}

/** Disk-reading wrapper around yieldToOlderPin. Never throws. */
export async function yieldHookToOlderPin(version = getCurrentVersion()): Promise<boolean> {
  try {
    const settingsPath = getClaudeSettingsPath();
    const settings = JSON.parse(await readFile(settingsPath, "utf-8")) as ClaudeSettings;
    if (!yieldToOlderPin(settings, version)) return false;
    await atomicWriteFile(settingsPath, JSON.stringify(settings, null, 2) + "\n");
    return true;
  } catch {
    return false;
  }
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
    // What the hook runs goes first, and before settings.json is read: Claude
    // Code writes that file too, so nothing slow belongs between the two.
    if (options.force || !isHookInstalled()) await installRuntime();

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
    const entries = hookEntries(version);
    return HOOK_EVENTS.every((event) => !shouldRewriteEvent(settings, event, version, entries));
  } catch {
    return false;
  }
}
