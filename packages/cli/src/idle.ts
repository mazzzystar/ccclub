import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CCCLUB_CONFIG_DIR } from "@ccclub/shared";
import type { AgentSource, UsageSnapshot } from "@ccclub/shared";
import { atomicWriteFile } from "./fs-utils.js";
import { getLastUploadPath } from "./upload-state.js";
import { getPricingCachePath } from "./pricing.js";
import { getCurrentVersion } from "./version.js";

// Most background syncs find nothing new, and used to load, dedupe, price and
// aggregate the whole history to find that out. A list of everything that goes
// into the result is far cheaper to compare than the result is to compute.
//
// Two mistakes are possible. Scanning for nothing costs a few seconds of CPU.
// Skipping a scan that was due leaves somebody's numbers standing still with
// nothing to show for it. So whatever is not certain counts as a change, and
// even a machine where nothing ever changes is scanned once an hour (see
// UPLOAD_REASSERT_MS in commands/sync.ts), which bounds what a gap in this
// list can cost.

/**
 * Collects what one sync is about to read. Paths go in together with what they
 * hold, so an environment variable that points a source elsewhere shows up as
 * different paths and needs no entry of its own.
 */
export class InputManifest {
  private readonly lines: string[] = [];
  private readonly visited = new Set<string>();

  /** Something other than a file that the result depends on. */
  fact(name: string, value: unknown): void {
    this.lines.push(`${name}\0${JSON.stringify(value) ?? ""}`);
  }

  /** One file, whether or not it exists. */
  file(path: string): void {
    let state = "missing";
    try {
      const { mtimeMs, size } = statSync(path);
      state = `${mtimeMs}\0${size}`;
    } catch {
      // Absent, or a dangling link: either way it can turn into a file later.
    }
    this.lines.push(`${path}\0${state}`);
  }

  /** The entries of a directory a `*` would match. Empty if there is none. */
  names(dir: string): string[] {
    try {
      return readdirSync(dir).filter((name) => !name.startsWith("."));
    } catch {
      return [];
    }
  }

  /**
   * Every file below `dir` whose name matches, as `**` finds them: not in
   * hidden directories, and not through symlinked ones. `pattern` should ignore
   * case, because the globs do on macOS.
   */
  tree(dir: string, pattern: RegExp): void {
    // Roots nest: with CLAUDE_CONFIG_DIR set, both <dir>/projects and <dir>.
    if (this.visited.has(dir)) return;
    this.visited.add(dir);
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const path = `${dir}/${entry.name}`;
      if (pattern.test(entry.name)) this.file(path);
      if (entry.isDirectory()) this.tree(path, pattern);
    }
  }

  digest(): string {
    return createHash("sha256").update(this.lines.sort().join("\n")).digest("hex");
  }
}

/** A collector's own account of what it reads; see AgentSourceCollector.inputs. */
export type InputLister = (manifest: InputManifest) => void | Promise<void>;

/**
 * Everything that decides what a sync would send, as one digest. Null when
 * that cannot be told without asking: a source that is not read from files, or
 * a directory that cannot be listed.
 *
 * Take it BEFORE reading any of it. A log that grows during the scan then
 * differs from what was noted here, and the next sync scans again.
 */
export async function digestInputs(
  account: { apiUrl: string; token: string },
  sources: { collected: AgentSource[]; tracked: AgentSource[] },
  listerFor: (source: AgentSource) => InputLister | undefined,
): Promise<string | null> {
  try {
    const manifest = new InputManifest();
    // The version stands for the parsers, the accounting rules and the bundled
    // prices. Node decides which log formats can be read at all.
    manifest.fact("ccclub", getCurrentVersion());
    manifest.fact("node", process.versions.node);
    manifest.fact("account", [account.apiUrl, account.token]);
    manifest.fact("sources", sources);
    manifest.file(getPricingCachePath());
    for (const source of sources.collected) {
      const list = listerFor(source);
      if (list == null) return null;
      await list(manifest);
    }
    return manifest.digest();
  } catch {
    return null;
  }
}

/**
 * What the last sync left behind for the next one to continue from. Deleting
 * one of these files is how a sync gets repaired by hand, and an older CLI on
 * the same machine writes them too; both have to lead to a scan.
 */
function digestSyncMarkers(): string {
  const dir = join(homedir(), CCCLUB_CONFIG_DIR);
  const files = [
    ...["last-sync", "last-sync-sources.json", "sync-version", "synced-pricing-fingerprint"].map((name) => join(dir, name)),
    getLastUploadPath(),
  ];
  const hash = createHash("sha256");
  for (const file of files) {
    let content = "missing";
    try {
      content = readFileSync(file, "utf-8");
    } catch {
      // Told apart from an empty one.
    }
    hash.update(`${content}\0`);
  }
  return hash.digest("hex");
}

function limitsOf(snapshot: UsageSnapshot | null): unknown {
  return snapshot ? [snapshot.fiveHour, snapshot.sevenDay] : null;
}

function getIdleStatePath(): string {
  return join(homedir(), CCCLUB_CONFIG_DIR, "idle-state.json");
}

function describeState(inputs: string, snapshot: UsageSnapshot | null): string {
  return JSON.stringify({ inputs, markers: digestSyncMarkers(), limits: limitsOf(snapshot) });
}

/** Whether a sync now could only repeat the last one that went through. */
export function nothingChanged(inputs: string | null, snapshot: UsageSnapshot | null): boolean {
  if (inputs == null) return false;
  try {
    return readFileSync(getIdleStatePath(), "utf-8") === describeState(inputs, snapshot);
  } catch {
    return false;
  }
}

/** Note what a sync that just went through was based on. Never throws. */
export async function rememberInputs(inputs: string | null, snapshot: UsageSnapshot | null): Promise<void> {
  if (inputs == null) return;
  // Unwritable: the next sync scans, as it always used to.
  await atomicWriteFile(getIdleStatePath(), describeState(inputs, snapshot)).catch(() => {});
}
