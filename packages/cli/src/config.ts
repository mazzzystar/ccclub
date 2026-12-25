import { readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { homedir, userInfo } from "node:os";
import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { execSync } from "node:child_process";
import { CCCLUB_CONFIG_DIR, DEFAULT_API_URL } from "@ccclub/shared";

export interface CliConfig {
  apiUrl: string;
  token: string;        // device token
  userId: string;
  displayName: string;
  groups: string[];      // invite codes
  /**
   * Opt-in sources this machine collects on top of the defaults, written by
   * `ccclub sources enable <source>`. Config-derived on purpose: the
   * background LaunchAgent sync reads the same file, so enabling a source
   * once covers hook, heartbeat, and manual runs alike. Kept as strings —
   * this file is user-editable, and readers validate before collecting.
   */
  enabledSources?: string[];
  /**
   * False after `ccclub uninstall`: nothing syncs in the background, and
   * nothing puts the hook, the LaunchAgent or the statusline back. Every sync
   * reinstalls whatever is missing, so without this one still in flight, or
   * the next `npm i -g`, would undo the uninstall. Absent means on; `ccclub
   * init` and `ccclub hook` clear it. scripts/postinstall.cjs reads it too.
   */
  autoSync?: boolean;
}

function getConfigDir(): string {
  return join(homedir(), CCCLUB_CONFIG_DIR);
}

export function getConfigPath(): string {
  return join(getConfigDir(), "config.json");
}

export function getLastSyncPath(): string {
  return join(getConfigDir(), "last-sync");
}

export function getLastSyncTimePath(): string {
  return join(getConfigDir(), "last-sync-time");
}

/** Block format of the last upload; without this file the next sync is a full one. */
export function getSyncVersionPath(): string {
  return join(getConfigDir(), "sync-version");
}

/** Whose history the sync markers in this directory describe. */
export function getSyncedUserPath(): string {
  return join(getConfigDir(), "synced-user");
}

/** There is a config.json, and it cannot be used. */
export class ConfigError extends Error {
  /** Moves the file aside instead of overwriting it: the token may still be in there. */
  readonly fix = "repair it, or start over: mv ~/.ccclub/config.json ~/.ccclub/config.broken && ccclub init";

  constructor(problem: string) {
    super(`~/.ccclub/config.json ${problem}`);
    this.name = "ConfigError";
  }
}

/** Tell the user about a broken config. False when `err` is something else. */
export function reportConfigError(err: unknown): boolean {
  if (!(err instanceof ConfigError)) return false;
  console.error(`${err.message}.\n  To fix it, ${err.fix}`);
  process.exitCode = 1;
  return true;
}

/** Null when this machine is not set up. Throws ConfigError for a file that cannot be used. */
export async function loadConfig(): Promise<CliConfig | null> {
  const path = getConfigPath();
  if (!existsSync(path)) return null;
  let content: string;
  try {
    content = await readFile(path, "utf-8");
  } catch (err) {
    throw new ConfigError(`cannot be read (${(err as NodeJS.ErrnoException).code ?? String(err)})`);
  }
  let config: Partial<CliConfig> | null;
  try {
    config = JSON.parse(content) as Partial<CliConfig> | null;
  } catch {
    throw new ConfigError("is not valid JSON");
  }
  if (typeof config?.token !== "string" || typeof config.apiUrl !== "string") {
    throw new ConfigError("has no token or no server address");
  }
  return config as CliConfig;
}

export async function saveConfig(config: CliConfig): Promise<void> {
  const dir = getConfigDir();
  if (!existsSync(dir)) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
  await writeFile(getConfigPath(), JSON.stringify(config, null, 2), { mode: 0o600 });
}

/**
 * Save a config for a user the server has just created, and make sure the
 * next sync, whichever process runs it, uploads all of this machine's history.
 * The sync markers left by an earlier identity say that history is already
 * there; for the new one it is not, and an incremental sync would never go
 * back for it.
 *
 * Deleting the format marker is not enough on its own: a sync still running
 * as the old identity can write it back. The user it belongs to settles it.
 *
 * A token that gets replaced exists nowhere else, so the old file is copied
 * first. Returns where, or null if no token was replaced.
 */
export async function saveNewIdentity(config: CliConfig, previous: CliConfig | null): Promise<string | null> {
  let backup: string | null = null;
  if (previous != null && previous.token !== config.token) {
    backup = `${getConfigPath()}.bak-${new Date().toISOString().replace(/[:.]/gu, "-")}`;
    // "wx": never over an earlier backup.
    await writeFile(backup, await readFile(getConfigPath()), { mode: 0o600, flag: "wx" });
  }
  if (previous?.userId) await writeFile(getSyncedUserPath(), previous.userId);
  await rm(getSyncVersionPath(), { force: true });
  await saveConfig(config);
  return backup;
}

/** Record whether this machine may sync, and install its triggers, on its own. */
export async function setAutoSync(config: CliConfig, on: boolean): Promise<void> {
  if ((config.autoSync !== false) === on) return;
  if (on) delete config.autoSync;
  else config.autoSync = false;
  await saveConfig(config);
}

export function generateDeviceToken(): string {
  return randomBytes(32).toString("hex");
}

export function getApiUrl(): string {
  return process.env.CCCLUB_API_URL || DEFAULT_API_URL;
}

export function getDefaultDisplayName(): string | null {
  // 1. Try git global user name
  try {
    const name = execSync("git config --global user.name", {
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
    }).trim();
    if (name) return name;
  } catch {
    // git not available or not configured
  }

  // 2. Try macOS full name
  try {
    const name = execSync("id -F", {
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
    }).trim();
    if (name) return name;
  } catch {
    // Not macOS or command failed
  }

  // 3. Fall back to OS username
  try {
    const name = userInfo().username;
    if (name) return name;
  } catch {
    // userInfo() can throw on some platforms
  }

  return null;
}

export async function requireConfig(): Promise<CliConfig> {
  const config = await loadConfig();
  if (!config) {
    console.error('Not initialized. Run "ccclub init" or "ccclub join <code>" first.');
    process.exit(1);
  }
  return config;
}
