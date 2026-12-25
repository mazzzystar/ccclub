import { mkdir, rm } from "node:fs/promises";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { existsSync, readFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { atomicWriteFile } from "./fs-utils.js";
import { extractPinnedVersion, isNewerPin, type PinOptions } from "./pin-version.js";
import { getCurrentVersion } from "./version.js";

const PLIST_NAME = "dev.ccclub.sync";
const LAUNCH_AGENTS_DIR = join(homedir(), "Library", "LaunchAgents");
const PLIST_PATH = join(LAUNCH_AGENTS_DIR, `${PLIST_NAME}.plist`);

/** Minimal XML text escaping — a homedir or node path can contain & or <. */
function xmlEscape(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * The bin directory of the running Node, in a spelling that survives routine
 * upgrades where one exists. Homebrew runs Node out of a versioned directory
 * (`<prefix>/Cellar/node/25.2.1/bin`) that the next `brew upgrade` deletes,
 * but keeps `<prefix>/opt/<formula>` pointing at the installed version — for
 * keg-only formulas such as node@22 too, which never appear in
 * `<prefix>/bin`. Pinning the versioned directory made every upgrade turn the
 * plist stale.
 *
 * nvm, fnm, asdf, mise and Volta have no equivalent launchd could use: their
 * stable entry points are a shell function, or shims that need the tool's own
 * environment. Those keep the versioned directory.
 * Mirrored in scripts/postinstall.cjs.
 * @internal exported for tests.
 */
export function stableNodeBinDir(
  execPath = process.execPath,
  exists: (path: string) => boolean = existsSync,
): string {
  const keg = /^(.+)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/u.exec(execPath);
  if (keg != null) {
    const optBin = `${keg[1]}/opt/${keg[2]}/bin`;
    if (exists(`${optBin}/node`)) return optBin;
  }
  return dirname(execPath);
}

/**
 * Build the LaunchAgent plist for the 5-minute heartbeat sync.
 * Mirrored in scripts/postinstall.cjs (which cannot import this ESM module);
 * heartbeat.test.ts asserts the two templates stay identical.
 * @internal exported only so the generated plist can be unit-tested.
 */
export function getPlist(version = getCurrentVersion()): string {
  const logPath = join(homedir(), ".ccclub", "sync.log");
  // Prepend the running Node's bin dir so launchd can resolve `npx`/`node`
  // even when Node is installed via a version manager (nvm/asdf/volta),
  // whose bin dir is not in the default system PATH. Fixes #18.
  const pathEnv = `${stableNodeBinDir()}:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${PLIST_NAME}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/env</string>
    <string>npx</string>
    <string>--yes</string>
    <string>ccclub@${xmlEscape(version)}</string>
    <string>sync</string>
    <string>--silent</string>
  </array>
  <key>StartInterval</key>
  <integer>300</integer>
  <key>StandardOutPath</key>
  <string>${xmlEscape(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(logPath)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xmlEscape(pathEnv)}</string>
  </dict>
</dict>
</plist>`;
}

/**
 * Keep the on-disk LaunchAgent when it already matches this CLI, or when it
 * is pinned to a newer release. Same-version PATH/template drift still
 * rewrites; an older binary must not treat a forward pin as stale.
 *
 * Deliberate trade-off: a NEWER pin whose template has drifted (a deleted
 * nvm bin dir, a yanked release) is not repaired by an older CLI running on
 * its own — only `options.force` from an explicit `ccclub init` / hook path
 * takes it back. Repairing it automatically would reopen the downgrade loop.
 * @internal exported for regression tests and the postinstall lockstep check.
 */
export function shouldKeepExistingPlist(
  existing: string,
  version = getCurrentVersion(),
  options: PinOptions = {},
): boolean {
  // Identical template is a no-op with or without force: rewriting it would
  // only churn a launchctl unload/load for a byte-identical file.
  if (existing === getPlist(version)) return true;
  if (options.force) return false;
  return isNewerPin(extractPinnedVersion(existing), version);
}

/**
 * The version the on-disk LaunchAgent is pinned to when it is ahead of this
 * CLI — i.e. the pin the guard above just refused to rewrite. Null when
 * there is no plist, no readable pin, or the pin is not ahead. Callers print
 * the notice; the predicates stay silent.
 */
export function newerPinnedHeartbeatVersion(version = getCurrentVersion()): string | null {
  if (!existsSync(PLIST_PATH)) return null;
  try {
    const pinned = extractPinnedVersion(readFileSync(PLIST_PATH, "utf-8"));
    return pinned != null && isNewerPin(pinned, version) ? pinned : null;
  } catch {
    return null;
  }
}

function isCurrentPlist(force = false): boolean {
  if (!existsSync(PLIST_PATH)) return false;
  try {
    return shouldKeepExistingPlist(readFileSync(PLIST_PATH, "utf-8"), getCurrentVersion(), { force });
  } catch {
    return false;
  }
}

function run(command: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

export interface HeartbeatJob {
  loaded: boolean;
  /** The job's main process while a run is in progress. */
  pid: number | null;
  lastExitCode: number | null;
}

/** What launchd itself says about the agent, whatever the plist on disk says. */
export async function readHeartbeatJob(): Promise<HeartbeatJob> {
  try {
    const out = await run("launchctl", ["print", `gui/${process.getuid?.() ?? 0}/${PLIST_NAME}`]);
    const read = (pattern: RegExp) => {
      const match = pattern.exec(out);
      return match == null ? null : Number(match[1]);
    };
    return {
      loaded: true,
      pid: read(/^\s*pid = (\d+)$/mu),
      lastExitCode: read(/^\s*last exit code = (\d+)/mu),
    };
  } catch {
    return { loaded: false, pid: null, lastExitCode: null }; // exits non-zero for an unknown service
  }
}

/**
 * Whether `pid` is `ancestor` or runs somewhere below it, given the output of
 * `ps -axo pid=,ppid=`. Mirrored in scripts/postinstall.cjs.
 * @internal exported for tests.
 */
export function runsUnder(psOutput: string, pid: number, ancestor: number): boolean {
  const parents = new Map<number, number>();
  for (const line of psOutput.split("\n")) {
    const [child, parent] = line.trim().split(/\s+/u).map(Number);
    if (child > 0) parents.set(child, parent);
  }
  const seen = new Set<number>();
  for (let current: number | undefined = pid; current != null && !seen.has(current); current = parents.get(current)) {
    if (current === ancestor) return true;
    seen.add(current);
  }
  return false;
}

/**
 * Whether this process is part of the heartbeat's own launchd job. The
 * environment cannot answer that: launchd sets XPC_SERVICE_NAME to the label
 * for the job's main process only, which is npx, and the ccclub it starts
 * reads "0" there, exactly like a terminal. So ask launchd which process the
 * job is and look for it among our ancestors.
 */
async function isInsideHeartbeatJob(): Promise<boolean> {
  const { pid } = await readHeartbeatJob();
  if (pid == null) return false;
  try {
    return runsUnder(await run("ps", ["-axo", "pid=,ppid="]), process.pid, pid);
  } catch {
    // The job is running and might be us. Skipping a reload costs nothing
    // until the next login; unloading ourselves costs the agent.
    return true;
  }
}

export async function installHeartbeat(options: PinOptions = {}): Promise<boolean> {
  // Only support macOS for now
  if (process.platform !== "darwin") {
    return false;
  }

  // Callers rely on the boolean contract: this must never throw. A rejection
  // here (unwritable LaunchAgents dir, plist path occupied by a directory)
  // used to propagate into doSync and silently abort the entire sync.
  try {
    if (isCurrentPlist(options.force)) {
      // The right file does not mean a running agent: it can have been
      // unloaded since. Only the explicit paths ask, as it costs a process.
      if (options.force && !(await readHeartbeatJob()).loaded) {
        await run("launchctl", ["load", PLIST_PATH]).catch(() => {});
      }
      return true; // already installed
    }

    // Ensure LaunchAgents directory exists
    if (!existsSync(LAUNCH_AGENTS_DIR)) {
      await mkdir(LAUNCH_AGENTS_DIR, { recursive: true });
    }

    const replacing = existsSync(PLIST_PATH);
    // On disk before launchd is touched, so nothing that goes wrong from here
    // on can leave the old definition behind.
    await atomicWriteFile(PLIST_PATH, getPlist());

    // Inside the heartbeat's own job, `launchctl unload` kills this very
    // process: the reload never happens and the agent stays unloaded until
    // something outside launchd puts it back, which for someone who does not
    // use Claude Code is never. The loaded definition has just proved that it
    // works, so leave it running; launchd reads the new file at next login.
    if (await isInsideHeartbeatJob()) return true;

    if (replacing) {
      try {
        await run("launchctl", ["unload", PLIST_PATH]);
      } catch {
        // Non-fatal: it may not be loaded yet.
      }
    }

    // Load the plist so the heartbeat starts immediately
    try {
      await run("launchctl", ["load", PLIST_PATH]);
    } catch {
      // Non-fatal: plist will be loaded on next login
    }

    return true;
  } catch {
    return false;
  }
}

/** Stop the heartbeat and delete its plist. True when neither is left. */
export async function uninstallHeartbeat(): Promise<boolean> {
  if (process.platform !== "darwin") return true;
  try {
    if (existsSync(PLIST_PATH)) {
      await run("launchctl", ["unload", PLIST_PATH]).catch(() => {});
      await rm(PLIST_PATH, { force: true });
    }
    // Also when only the file was gone: launchd keeps running what it loaded.
    if (!(await readHeartbeatJob()).loaded) return true;
    await run("launchctl", ["remove", PLIST_NAME]).catch(() => {});
    return !(await readHeartbeatJob()).loaded;
  } catch {
    return false;
  }
}

export function isHeartbeatInstalled(): boolean {
  return isCurrentPlist();
}

export function getHeartbeatPath(): string {
  return PLIST_PATH;
}
