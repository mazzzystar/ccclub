import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CCCLUB_CONFIG_DIR } from "@ccclub/shared";
import { compareNpmVersions } from "./pin-version.js";
import { getCurrentVersion } from "./version.js";

// What background syncs run: a copy of this package's own sync bundle, kept
// per version under ~/.ccclub/runtime. Nothing here downloads anything or
// chooses a version. A version gets there when that version runs and points
// the background entrypoints at itself, exactly as it used to pin them to its
// own `npx ccclub@<version>`, which is still what they do when the copy is
// missing.
//
// scripts/postinstall.cjs mirrors installRuntime and pruneRuntimes.

const BUNDLE = "ccclub.mjs";
const LAUNCHER = "sync.sh";
const NODE_PATH = "node-path";

function getRuntimeRoot(): string {
  return join(homedir(), CCCLUB_CONFIG_DIR, "runtime");
}

export function getRuntimeDir(version = getCurrentVersion()): string {
  return join(getRuntimeRoot(), version);
}

/**
 * The shell command both background entrypoints run. $HOME rather than the
 * path it stands for: people share settings.json between machines through a
 * dotfiles repository. Whatever goes wrong before a sync has started, npx
 * takes over. Mirrored in scripts/postinstall.cjs.
 */
export function backgroundCommand(version: string): string {
  return `sh "$HOME/${CCCLUB_CONFIG_DIR}/runtime/${version}/${LAUNCHER}" || npx --yes ccclub@${version} sync --silent`;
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

/** The Node that runs this process, spelled to outlive an upgrade if possible. */
function currentNodePath(): string {
  const node = join(stableNodeBinDir(), "node");
  if (existsSync(node)) return node;
  // `bunx --bun` and the like: leave it to the launcher to find a Node.
  return process.versions.bun == null ? process.execPath : "";
}

interface RuntimeSource {
  bundle: string;
  launcher: string;
}

/** The files to copy: those of the package this process was started from. */
function packagedSource(): RuntimeSource | null {
  // Every entry point is one bundled file in dist/, so this is dist/ itself.
  // It is something else when running from source, or from the runtime copy.
  const dist = dirname(fileURLToPath(import.meta.url));
  const source = { bundle: join(dist, "sync-cli.js"), launcher: join(dist, "..", "scripts", LAUNCHER) };
  return existsSync(source.bundle) && existsSync(source.launcher) ? source : null;
}

/** Replace `path` in one step, and only if its content differs. */
async function place(path: string, content: Buffer): Promise<void> {
  const existing = await readFile(path).catch(() => null);
  if (existing != null && existing.equals(content)) return;
  // Readable by nobody else, and a name of its own each time: init installs
  // the hook and the LaunchAgent side by side, and both come through here.
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, content, { flag: "wx", mode: 0o600 });
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Bring ~/.ccclub/runtime/<this version> up to date. Safe to call on every
 * sync: it writes only what changed. Never throws; false means background
 * syncs will go through npx.
 */
export async function installRuntime(source = packagedSource()): Promise<boolean> {
  if (process.platform === "win32") return false; // the hook there is still plain npx
  try {
    const dir = getRuntimeDir();
    // The runtime copy itself has nothing to copy from, only a Node to record.
    if (source == null && !existsSync(join(dir, LAUNCHER))) return false;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
    if (source != null) await place(join(dir, BUNDLE), await readFile(source.bundle));
    await place(join(dir, NODE_PATH), Buffer.from(`${currentNodePath()}\n`));
    // Last: without it the other two are never looked at.
    if (source != null) await place(join(dir, LAUNCHER), await readFile(source.launcher));
    return true;
  } catch {
    return false;
  }
}

/**
 * Drop the copies of older versions. A newer one stays unless `force`: this
 * CLI only takes its place on request (see PinOptions).
 */
export async function pruneRuntimes(options: { force?: boolean } = {}): Promise<void> {
  const current = getCurrentVersion();
  try {
    for (const version of await readdir(getRuntimeRoot())) {
      if (version === current) continue;
      if (!options.force && (compareNpmVersions(version, current) ?? -1) > 0) continue;
      await rm(join(getRuntimeRoot(), version), { recursive: true, force: true });
    }
  } catch {
    // Nothing there, or not ours to delete. It costs half a megabyte.
  }
}

export async function uninstallRuntime(): Promise<void> {
  await rm(getRuntimeRoot(), { recursive: true, force: true }).catch(() => {});
}

/** Whether background syncs of `version` run from its copy, without npx. */
export function isRuntimeReady(version = getCurrentVersion()): boolean {
  const dir = getRuntimeDir(version);
  try {
    if (!existsSync(join(dir, BUNDLE)) || !existsSync(join(dir, LAUNCHER))) return false;
    accessSync(readFileSync(join(dir, NODE_PATH), "utf-8").trim(), constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
