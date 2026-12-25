import { randomUUID } from "node:crypto";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { mkdir, open, readFile, rm, stat } from "node:fs/promises";
import { CCCLUB_CONFIG_DIR } from "@ccclub/shared";

const DEFAULT_STALE_MS = 10 * 60 * 1000;

export interface SyncLock {
  release(): Promise<void>;
}

export function getSyncLockPath(): string {
  return join(homedir(), CCCLUB_CONFIG_DIR, "sync.lock");
}

function isAlreadyExists(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "EEXIST";
}

/**
 * Whether the process that took the lock is known to be gone: a closed
 * terminal, or a hook killed at its deadline. Process IDs mean nothing on
 * another host (or container) sharing this home directory, so only a lock
 * taken on this one is judged. Older versions did not record the host.
 */
function isOwnerGone(owner: string): boolean {
  const [pid, , host] = owner.split(":");
  if (host !== hostname() || !/^\d+$/.test(pid)) return false;
  try {
    process.kill(Number(pid), 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ESRCH";
  }
}

async function removeIfStale(path: string, staleMs: number): Promise<boolean> {
  try {
    const info = await stat(path);
    if (Date.now() - info.mtimeMs <= staleMs && !isOwnerGone(await readFile(path, "utf8"))) return false;
    await rm(path, { force: true });
    return true;
  } catch {
    return true;
  }
}

/**
 * Acquire the cross-process sync lock with an atomic O_EXCL create. A lock
 * left by a killed process is recovered at once when that process can be seen
 * to be gone, and after ten minutes otherwise.
 */
export async function acquireSyncLock(
  path = getSyncLockPath(),
  staleMs = DEFAULT_STALE_MS,
): Promise<SyncLock | null> {
  await mkdir(dirname(path), { recursive: true });
  const owner = `${process.pid}:${randomUUID()}:${hostname()}`;

  for (let attempt = 0; attempt < 2; attempt++) {
    let handle: Awaited<ReturnType<typeof open>> | null = null;
    let created = false;
    try {
      handle = await open(path, "wx", 0o600);
      created = true;
      await handle.writeFile(owner, "utf8");
      await handle.close();
      handle = null;

      let released = false;
      return {
        async release() {
          if (released) return;
          released = true;
          try {
            if ((await readFile(path, "utf8")) === owner) {
              await rm(path, { force: true });
            }
          } catch {
            // The cache lock is best-effort cleanup; a missing file is fine.
          }
        },
      };
    } catch (error) {
      await handle?.close().catch(() => {});
      if (created) await rm(path, { force: true }).catch(() => {});
      if (!isAlreadyExists(error)) throw error;
      if (attempt === 0 && await removeIfStale(path, staleMs)) continue;
      return null;
    }
  }

  return null;
}
