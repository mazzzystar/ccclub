import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  AGENT_LABELS,
  AMP_DATA_DIR_ENV,
  ANTIGRAVITY_HOME_ENV,
  CLAUDE_CONFIG_DIR_ENV,
  CLAUDE_CONFIG_PROJECTS_DIR,
  CLAUDE_PROJECTS_DIR,
  CODEX_HOME_ENV,
  DEFAULT_AMP_DIR,
  DEFAULT_ANTIGRAVITY_CLI_DIR,
  DEFAULT_ANTIGRAVITY_DIR,
  DEFAULT_ANTIGRAVITY_IDE_DIR,
  DEFAULT_CODEX_DIR,
  DEFAULT_GEMINI_TMP_DIR,
  DEFAULT_GROK_DIR,
  DEFAULT_OPENCODE_DIR,
  DEFAULT_PI_AGENT_SESSIONS_DIR,
  GEMINI_DATA_DIR_ENV,
  GROK_HOME_ENV,
  OPENCODE_DATA_DIR_ENV,
  PI_AGENT_DIR_ENV,
} from "@ccclub/shared";
import type { AgentSource } from "@ccclub/shared";
import { displayPath, getClaudeSettingsPath, getDefaultClaudeSettingsPath } from "../claude-settings.js";
import { ConfigError, loadConfig } from "../config.js";
import type { CliConfig } from "../config.js";
import { canWriteFile } from "../fs-utils.js";
import { getHeartbeatPath, readHeartbeatJob } from "../heartbeat.js";
import type { HeartbeatJob } from "../heartbeat.js";
import { readHookStatus } from "../hook.js";
import type { HookStatus } from "../hook.js";
import { isUnknownTokenAnswer } from "../identity.js";
import { compareNpmVersions, extractPinnedVersion } from "../pin-version.js";
import { isRuntimeReady } from "../runtime.js";
import { getEffectiveSources } from "../sources/index.js";
import { existingDirectories, globFiles, parsePathList, statFile } from "../sources/shared.js";
import { getStatuslineState } from "../statusline-install.js";
import { theme } from "../theme.js";
import { fetchLatestVersion } from "../update-check.js";
import {
  SYNC_OVERDUE_MS,
  describeUploadFailure,
  explainUploadFailure,
  formatAge,
  readUploadState,
} from "../upload-state.js";
import type { UploadState } from "../upload-state.js";
import { getCurrentVersion } from "../version.js";
import { clientHeader } from "../client-header.js";

/**
 * "fail" means usage is not reaching the board, or will stop reaching it, and
 * makes the command exit 1. "warn" is worth acting on but syncs. "note" is
 * just how things are.
 */
export interface Check {
  level: "ok" | "note" | "warn" | "fail";
  label: string;
  detail: string;
  /** What fixes it: one command wherever there is one. */
  fix?: string;
}

const MIN_NODE_MAJOR = 18;

export function checkNode(version: string, execPath: string): Check {
  const label = "Node";
  const detail = `${version} at ${displayPath(execPath)}`;
  if (Number(/^v(\d+)/u.exec(version)?.[1]) >= MIN_NODE_MAJOR) return { level: "ok", label, detail };
  return { level: "fail", label, detail: `${detail} is too old; ccclub needs ${MIN_NODE_MAJOR} or newer`, fix: "install it from https://nodejs.org" };
}

export function checkVersion(current: string, latest: string | null): Check {
  const label = "ccclub";
  if (latest == null) return { level: "ok", label, detail: `${current} (could not ask npm for a newer one)` };
  const behind = (compareNpmVersions(latest, current) ?? 0) > 0;
  return behind
    ? { level: "warn", label, detail: `${current}, and ${latest} is out`, fix: "npm i -g ccclub@latest" }
    : { level: "ok", label, detail: `${current}, the latest` };
}

/** A pin this CLI would have moved forward by now, had the entrypoint been running. */
function isOldPin(pin: string | null, current: string): boolean {
  return pin == null || (compareNpmVersions(pin, current) ?? 0) < 0;
}

function describePin(pin: string | null): string {
  return pin == null ? "an unpinned ccclub" : `ccclub@${pin}`;
}

export function checkHeartbeat(
  plist: string | null,
  job: HeartbeatJob,
  current: string,
  runtimeReady: (version: string) => boolean,
  exists: (path: string) => boolean = existsSync,
): Check {
  const label = "LaunchAgent";
  const fix = "ccclub hook";
  if (plist == null) return { level: "fail", label, detail: "not installed", fix };
  if (!job.loaded) return { level: "fail", label, detail: "installed but not loaded, so it never runs", fix };

  const pin = extractPinnedVersion(plist);
  // With its runtime in place it knows which Node to use. PATH only matters to
  // a plist from before there was one, and to the npx fallback.
  const direct = pin != null && plist.includes("/runtime/") && runtimeReady(pin);
  const path = /<key>PATH<\/key>\s*<string>([^<]*)<\/string>/u.exec(plist)?.[1] ?? "/usr/bin:/bin";
  const missing = direct ? undefined : ["npx", "node"].find((tool) => !path.split(":").some((dir) => exists(join(dir, tool))));
  if (missing != null || job.lastExitCode === 127) {
    return { level: "fail", label, detail: `cannot find ${missing ?? "npx"} on its PATH`, fix };
  }

  if (isOldPin(pin, current)) return { level: "warn", label, detail: `loaded, but runs ${describePin(pin)}`, fix };
  if (job.lastExitCode != null && job.lastExitCode !== 0) {
    return { level: "warn", label, detail: `loaded, but its last run exited ${job.lastExitCode}`, fix: "tail ~/.ccclub/sync.log" };
  }
  return { level: "ok", label, detail: `loaded, every 5 min, ${describePin(pin)}` };
}

export function checkHook(status: HookStatus, settingsPath: string, current: string, writable = true): Check {
  const label = "Claude hook";
  const fix = "ccclub hook";
  const file = displayPath(settingsPath);
  if (status.unreadable) {
    return { level: "fail", label, detail: `cannot be installed: ${file} is not valid JSON`, fix: `node -e 'JSON.parse(fs.readFileSync(process.argv[1]))' ${file}` };
  }
  if (status.missing.length > 0 && !writable) {
    // Unpinned: nothing here could move a pin forward in that file.
    return {
      level: "fail",
      label,
      detail: `cannot be installed: ${file} is read-only`,
      fix: `where you manage that file, add this async command to the ${status.missing.join(" and ")} hooks: npx --yes ccclub sync --silent`,
    };
  }
  if (status.missing.length > 0) {
    return { level: "fail", label, detail: `not installed for ${status.missing.join(" and ")} in ${file}`, fix };
  }
  if (status.disabled) {
    return { level: "warn", label, detail: "installed, but Claude Code is told to skip all hooks", fix: `remove "disableAllHooks" from ${file}` };
  }
  const old = status.pins.find((pin) => isOldPin(pin, current) && (writable || pin != null));
  if (old !== undefined) {
    return { level: "warn", label, detail: `installed, but runs ${describePin(old)}`, fix: writable ? fix : `update it where you manage ${file}, which is read-only` };
  }
  return { level: "ok", label, detail: `${status.pins.map(describePin).join(", ")} in ${file}` };
}

export function checkUploads(state: UploadState, now: number, hasLogs = true): Check {
  const label = "Last sync";
  const { lastSuccessAt, lastFailure, failures } = state;
  const when = lastSuccessAt != null ? `${formatAge(now - lastSuccessAt)} ago` : "never";

  if (failures > 0) {
    const { why, fix } = explainUploadFailure(lastFailure);
    // A refusal is an answer, and asking again gets the same one. A network
    // error may well be over by the next attempt.
    const refused = lastFailure?.status === 401 || lastFailure?.status === 409;
    const overdue = lastSuccessAt == null || now - lastSuccessAt > SYNC_OVERDUE_MS;
    return { level: refused || overdue ? "fail" : "warn", label, detail: `${when}; ${why}, ${failures} in a row`, fix: fix ?? "ccclub sync" };
  }
  if (lastSuccessAt == null && !hasLogs) {
    return { level: "note", label, detail: "nothing to upload yet" };
  }
  if (lastSuccessAt == null) return { level: "fail", label, detail: "none recorded yet", fix: "ccclub sync" };
  if (now - lastSuccessAt > SYNC_OVERDUE_MS) {
    return { level: "fail", label, detail: `${when}; nothing has been uploaded since`, fix: "ccclub sync" };
  }
  const history = lastFailure ? ` (last failure ${formatAge(now - lastFailure.at)} ago: ${lastFailure.reason})` : "";
  return { level: "ok", label, detail: `${when}${history}` };
}

/** Both entrypoints work without the runtime, only slower and with a registry to reach. */
export function checkRuntime(pins: Array<string | null>, runtimeReady: (version: string) => boolean): Check[] {
  const missing = pins.find((pin) => pin != null && !runtimeReady(pin));
  if (missing == null) return [];
  return [{ level: "warn", label: "Runtime", detail: `${describePin(missing)} is not in ~/.ccclub/runtime, so background syncs go through npx`, fix: "ccclub hook" }];
}

/** A read, so running the doctor changes nothing on the server either. */
export async function checkServer(config: Pick<CliConfig, "apiUrl" | "token">): Promise<Check[]> {
  const label = "Server";
  try {
    const res = await fetch(`${config.apiUrl}/api/profile`, {
      headers: { Authorization: `Bearer ${config.token}`, ...clientHeader() },
      signal: AbortSignal.timeout(10_000),
    });
    const reachable: Check = { level: "ok", label, detail: `${config.apiUrl} answers` };
    const body = (await res.json().catch(() => null)) as { displayName?: string } | null;
    if (isUnknownTokenAnswer(res.status, body)) {
      return [reachable, { level: "fail", label: "Identity", detail: "not recognized by the server", fix: "ccclub init" }];
    }
    if (!res.ok) return [{ level: "fail", label, detail: `${config.apiUrl} answers HTTP ${res.status}`, fix: `curl -i ${config.apiUrl}/api/health` }];
    return [reachable, { level: "ok", label: "Identity", detail: `recognized as ${body?.displayName ?? "you"}` }];
  } catch (err) {
    return [{ level: "fail", label, detail: `cannot reach ${config.apiUrl} (${describeUploadFailure(err).reason})`, fix: `curl -v ${config.apiUrl}/api/health` }];
  }
}

interface LogLocation {
  env: string;
  /** Used when the variable is unset, relative to the home directory. */
  defaults: string[];
  /** Directories under each root that hold logs; the root itself if omitted. */
  dirs?: (root: string) => string[];
  pattern: string;
}

// Where each collector looks, for reporting only. A source missing from this
// table is left out of the report, never out of a sync.
const LOG_LOCATIONS: Partial<Record<AgentSource, LogLocation>> = {
  claude: {
    env: CLAUDE_CONFIG_DIR_ENV,
    defaults: [CLAUDE_CONFIG_PROJECTS_DIR, CLAUDE_PROJECTS_DIR],
    dirs: (root) => [root, join(root, "projects")],
    pattern: "**/*.jsonl",
  },
  codex: {
    env: CODEX_HOME_ENV,
    defaults: [DEFAULT_CODEX_DIR],
    dirs: (root) => [join(root, "sessions"), join(root, "archived_sessions")],
    pattern: "**/*.{jsonl,jsonl.zst}",
  },
  opencode: { env: OPENCODE_DATA_DIR_ENV, defaults: [DEFAULT_OPENCODE_DIR], pattern: "{opencode*.db,storage/message/**/*.json}" },
  amp: { env: AMP_DATA_DIR_ENV, defaults: [DEFAULT_AMP_DIR], dirs: (root) => [join(root, "threads")], pattern: "**/*.json" },
  pi: { env: PI_AGENT_DIR_ENV, defaults: [DEFAULT_PI_AGENT_SESSIONS_DIR], pattern: "**/*.jsonl" },
  grok: { env: GROK_HOME_ENV, defaults: [DEFAULT_GROK_DIR], dirs: (root) => [join(root, "sessions")], pattern: "**/updates.jsonl" },
  gemini: { env: GEMINI_DATA_DIR_ENV, defaults: [DEFAULT_GEMINI_TMP_DIR], pattern: "*/chats/*.{json,jsonl}" },
  antigravity: {
    env: ANTIGRAVITY_HOME_ENV,
    defaults: [DEFAULT_ANTIGRAVITY_DIR, DEFAULT_ANTIGRAVITY_CLI_DIR, DEFAULT_ANTIGRAVITY_IDE_DIR, ".gemini/antigravity-acp", ".t3"],
    dirs: (root) => [root, join(root, "brain")],
    // The second form is the instances T3 Code keeps under its own home.
    pattern: "{*,{userdata,dev}/providers/antigravity/*/antigravity-acp/brain/*}/.system_generated/logs/transcript.jsonl",
  },
};

const NO_LOGS = "No logs";

async function newestFileAge(directories: string[], pattern: string, now: number): Promise<number | null> {
  const files = await globFiles(directories, pattern);
  let newest: number | null = null;
  for (const file of files) {
    const info = await statFile(file);
    if (info != null && (newest == null || info.mtimeMs > newest)) newest = info.mtimeMs;
  }
  return newest == null ? null : Math.max(0, now - newest);
}

export async function checkSources(sources: AgentSource[], now: number, platform = process.platform): Promise<Check[]> {
  const checks: Check[] = [];
  const absent: string[] = [];
  for (const source of sources) {
    const label = AGENT_LABELS[source];
    const location = LOG_LOCATIONS[source];
    if (location == null) {
      if (source === "cursor") checks.push({ level: "note", label, detail: "fetched from Cursor's API, not from a log directory" });
      continue;
    }
    const custom = process.env[location.env]?.trim();
    const roots = parsePathList(custom, location.defaults.map((dir) => join(homedir(), dir)));
    if (custom && (await existingDirectories(roots)).length === 0) {
      checks.push({ level: "fail", label, detail: `${location.env} points at ${custom}, which does not exist`, fix: `unset ${location.env}` });
      continue;
    }
    const age = await newestFileAge(await existingDirectories(roots.flatMap(location.dirs ?? ((root) => [root]))), location.pattern, now);
    if (age == null) {
      absent.push(label);
      continue;
    }
    const detail = `newest log ${formatAge(age)} old`;
    // launchd starts the agent without the shell's environment.
    checks.push(custom && platform === "darwin"
      ? { level: "warn", label, detail: `${detail}, but the LaunchAgent cannot see ${location.env}`, fix: `launchctl setenv ${location.env} "$${location.env}"` }
      : { level: "ok", label, detail });
  }
  if (absent.length > 0) {
    checks.push(checks.length > 0
      ? { level: "note", label: NO_LOGS, detail: `${absent.join(", ")} (fine if you do not use them)` }
      : { level: "warn", label: NO_LOGS, detail: "none of the supported agents has written any on this machine" });
  }
  return checks;
}

function readPlist(): string | null {
  try {
    return readFileSync(getHeartbeatPath(), "utf-8");
  } catch {
    return null;
  }
}

/**
 * After `ccclub uninstall`. Versions up to 0.10.0 do not know the marker it
 * leaves and put back whatever they find missing, so look instead of trusting
 * the marker.
 */
export async function checkUninstalled(): Promise<Check> {
  const label = "Auto-sync";
  const settingsPaths = [...new Set([getClaudeSettingsPath(), getDefaultClaudeSettingsPath()])];
  const plist = readPlist();
  const hookPins = settingsPaths.flatMap((path) => readHookStatus(path).pins);
  const statuslines = await Promise.all(settingsPaths.map((path) => getStatuslineState(path)));

  const back = [
    hookPins.length > 0 && "the hook",
    (plist != null || (process.platform === "darwin" && (await readHeartbeatJob()).loaded)) && "the LaunchAgent",
    statuslines.includes("ours") && "the statusline",
  ].filter((what) => what !== false);
  if (back.length === 0) {
    return { level: "note", label, detail: "off since ccclub uninstall; to turn it on, run ccclub hook" };
  }

  const pin = [...hookPins, plist == null ? null : extractPinnedVersion(plist)].find((version) => version != null);
  return {
    level: "fail",
    label,
    detail: `uninstalled, but ${pin == null ? "an older ccclub" : describePin(pin)} put ${new Intl.ListFormat("en-GB").format(back)} back. ` +
      "It is still installed, or an open Claude Code session still has its hook: update it or close the session, then",
    fix: "ccclub uninstall --yes",
  };
}

/** Every check, most fundamental first. Reads only. */
export async function runChecks(now = Date.now()): Promise<Check[]> {
  const current = getCurrentVersion();
  const latest = fetchLatestVersion();
  const config = await loadConfig().catch((err: unknown) => {
    if (err instanceof ConfigError) return err;
    throw err;
  });
  const checks = [checkNode(process.version, process.execPath), checkVersion(current, await latest)];
  if (config instanceof ConfigError) {
    return [...checks, { level: "fail", label: "Setup", detail: config.message, fix: config.fix }];
  }
  if (config == null) {
    return [...checks, { level: "fail", label: "Setup", detail: "this machine is not set up", fix: "ccclub init" }];
  }

  if (config.autoSync === false) {
    return [
      ...checks,
      await checkUninstalled(),
      ...await checkServer(config),
    ];
  }

  const settingsPath = getClaudeSettingsPath();
  const hook = readHookStatus(settingsPath);
  const plist = readPlist();
  checks.push(process.platform === "darwin"
    ? checkHeartbeat(plist, await readHeartbeatJob(), current, isRuntimeReady)
    : { level: "note", label: "Timer", detail: "macOS only; here usage syncs when Claude Code runs, or when you run ccclub sync" });
  checks.push(checkHook(hook, settingsPath, current, await canWriteFile(settingsPath)));
  if (process.platform !== "win32") {
    // An older pin is already reported above, and has no runtime to miss.
    const pins = [...hook.pins, plist && extractPinnedVersion(plist)];
    checks.push(...checkRuntime(pins.filter((pin) => !isOldPin(pin, current)), isRuntimeReady));
  }
  const sources = await checkSources(getEffectiveSources(config), now);
  checks.push(checkUploads(readUploadState(), now, !sources.some((check) => check.label === NO_LOGS && check.level === "warn")));
  checks.push(...await checkServer(config), ...sources);
  return checks;
}

const MARKS: Record<Check["level"], string> = {
  ok: theme.success("✓"),
  note: theme.muted("·"),
  warn: theme.warning("!"),
  fail: theme.danger("✗"),
};

export async function doctorCommand(): Promise<void> {
  const checks = await runChecks();
  const width = Math.max(...checks.map((check) => check.label.length));
  console.log("");
  for (const { level, label, detail, fix } of checks) {
    const line = `  ${MARKS[level]} ${theme.text(label.padEnd(width))}  ${theme.muted(detail)}`;
    console.log(fix ? `${line}  ${theme.muted("→")} ${theme.linkText(fix)}` : line);
  }

  const broken = checks.filter((check) => check.level === "fail").length;
  console.log(broken === 0
    ? theme.success("\n  No problems found.\n")
    : theme.danger(`\n  ${broken} problem${broken === 1 ? "" : "s"} found.\n`));
  if (broken > 0) process.exitCode = 1;
}
