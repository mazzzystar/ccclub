import { access, appendFile, chmod, constants, mkdir, readlink, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

/**
 * The file a write to `path` should land in. People keep settings.json in a
 * dotfiles repository and link to it, and renaming over the link swaps it for
 * a regular file: the repository's copy stops changing, and the next deploy
 * of it takes our edits away.
 */
async function followLink(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    // Nothing there yet, or a link whose target is missing: create the target.
  }
  try {
    return resolve(dirname(path), await readlink(path));
  } catch {
    return path;
  }
}

/**
 * Rename-swap write for files other processes read while we write —
 * ~/.claude/settings.json above all: Claude Code reads it, and a plain write
 * truncates first, so a concurrent reader can see half a file. That misread
 * isn't hypothetical: an installer reading a torn settings.json classifies
 * the statusline as foreign and silently skips setup.
 *
 * Writes through a symlink rather than replacing it, and keeps the mode of
 * what it replaces: settings.json can hold API keys, and people make it 0600.
 *
 * Rethrows on failure (after cleaning up the temp file) so callers keep
 * their own error contracts.
 */
export async function atomicWriteFile(path: string, data: string): Promise<void> {
  const target = await followLink(path);
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    const mode = await stat(target).then((info) => info.mode & 0o777, () => null);
    // Created with it, so the content is never readable more widely than
    // before; chmod restores the bits a umask took off.
    await writeFile(tmp, data, { mode: mode ?? 0o666 });
    if (mode != null) await chmod(tmp, mode);
    await rename(tmp, target);
  } catch (err) {
    try { await rm(tmp, { force: true }); } catch { /* nothing to clean up */ }
    throw err;
  }
}

/**
 * Whether atomicWriteFile could write `path`, which takes a writable directory
 * around the real file. Settings managed by Nix or home-manager are a link
 * into a store nobody but its own tool can write.
 */
export async function canWriteFile(path: string): Promise<boolean> {
  const target = await followLink(path);
  try {
    await access(dirname(target), constants.W_OK);
    return true;
  } catch (err) {
    // A directory that is only missing gets created, unless a link names it.
    return target === path && (err as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/** Per-generation cap for a rolling diagnostic log. */
const LOG_MAX_BYTES = 256 * 1024;

/**
 * Append to a small diagnostic log, rotating so it can never grow without
 * bound: at the cap the current file becomes `<path>.1` (replacing the
 * previous generation) and a fresh one starts, which holds the pair to two
 * caps for good. Writing it must never be able to break the run that produced
 * the lines, so every failure here is swallowed — a diagnostic that can fail a
 * sync is worse than no diagnostic.
 */
export async function appendCappedLog(
  path: string,
  text: string,
  maxBytes = LOG_MAX_BYTES,
): Promise<void> {
  try {
    await mkdir(dirname(path), { recursive: true });
    const info = await stat(path).catch(() => null);
    if (info != null && info.size + Buffer.byteLength(text) > maxBytes) {
      await rename(path, `${path}.1`);
    }
    await appendFile(path, text);
  } catch {
    // Nothing to do and nowhere to say it: this IS the place complaints go.
  }
}
