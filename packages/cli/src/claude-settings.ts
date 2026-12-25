import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { CLAUDE_CONFIG_DIR_ENV } from "@ccclub/shared";
import { parsePathList } from "./sources/shared.js";

/** Where Claude Code keeps its settings unless CLAUDE_CONFIG_DIR says otherwise. */
export function getDefaultClaudeSettingsPath(): string {
  return join(homedir(), ".claude", "settings.json");
}

/**
 * The settings.json Claude Code reads in this environment. CLAUDE_CONFIG_DIR
 * moves it along with the logs, so this reads the variable the way the Claude
 * collector does: it may be a list, and an entry may name the `projects`
 * directory itself. Claude Code only ever has one settings directory, so a
 * list means its first entry.
 *
 * The LaunchAgent does not see variables set in a shell profile and falls back
 * to the default file. That is harmless: the hook runs inside Claude Code,
 * with its environment, and keeps the file it was started from up to date.
 * Mirrored in scripts/postinstall.cjs.
 */
export function getClaudeSettingsPath(): string {
  const [first] = parsePathList(process.env[CLAUDE_CONFIG_DIR_ENV], []);
  if (first == null) return getDefaultClaudeSettingsPath();
  return join(basename(first) === "projects" ? dirname(first) : first, "settings.json");
}

/** For messages: the path with the home directory shortened to `~`. */
export function displayPath(path: string): string {
  const home = homedir();
  return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}
