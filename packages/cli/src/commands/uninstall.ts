import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import chalk from "chalk";
import { displayPath, getClaudeSettingsPath, getDefaultClaudeSettingsPath } from "../claude-settings.js";
import { ConfigError, loadConfig, setAutoSync } from "../config.js";
import type { CliConfig } from "../config.js";
import { uninstallHeartbeat } from "../heartbeat.js";
import { uninstallHook } from "../hook.js";
import { uninstallRuntime } from "../runtime.js";
import { clearAutoEnabled, getStatuslineState, uninstallStatusline } from "../statusline-install.js";
import { theme } from "../theme.js";

async function confirmed(): Promise<boolean> {
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    return (await rl.question(chalk.bold("  Stop syncing from this machine? [y/N] "))).trim().toLowerCase() === "y";
  } finally {
    rl.close();
  }
}

/** Take out everything ccclub put into files it does not own. */
export async function uninstallCommand(options: { yes?: boolean }): Promise<void> {
  if (!options.yes) {
    console.log(chalk.dim("\n  This removes the background sync, the Claude Code hook and ccclub's statusline."));
    if (!stdin.isTTY) {
      console.error(chalk.red("  Nothing was removed. To confirm, run: ccclub uninstall --yes"));
      process.exitCode = 1;
      return;
    }
    if (!(await confirmed())) {
      console.log(chalk.dim("  Cancelled."));
      return;
    }
  }

  // First of all: a sync that starts while the rest is being taken out would
  // otherwise find it missing and put it back.
  // Without a usable config there is nowhere to record it, but nothing syncs or
  // reinstalls either, so taking everything out still works.
  let config: CliConfig | null = null;
  let configProblem: string | null = null;
  try {
    config = await loadConfig();
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    configProblem = err.message;
  }
  if (config) await setAutoSync(config, false);

  const failures: string[] = [];
  if (!(await uninstallHeartbeat())) failures.push("The background sync could not be removed. Try again after logging in.");

  // Both files: with CLAUDE_CONFIG_DIR set for only some sessions, or set
  // after ccclub was installed, either can carry our entries.
  for (const path of new Set([getClaudeSettingsPath(), getDefaultClaudeSettingsPath()])) {
    const hadStatusline = (await getStatuslineState(path)) === "ours";
    const ok = await uninstallHook(path) && await uninstallStatusline(path);
    if (!ok) failures.push(`${displayPath(path)} could not be edited (invalid JSON, or read-only?). Remove the "ccclub" entries by hand.`);
    else if (hadStatusline) await clearAutoEnabled();
  }

  // After its callers: until they are gone, one would find it missing and fall
  // back to npx.
  await uninstallRuntime();

  if (failures.length > 0) {
    for (const failure of failures) console.log(theme.danger(`\n  ${failure}`));
    process.exitCode = 1;
  } else {
    console.log(theme.success("\n  ✓ Auto-sync removed") + chalk.dim(" — nothing runs in the background any more."));
    console.log(chalk.dim("    Restart any open Claude Code session, which may still have the hook, and update or remove"));
    console.log(chalk.dim("    older copies of ccclub: 0.10.0 and earlier put all of this back when they sync."));
  }

  console.log(chalk.dim("\n  Still there:"));
  if (configProblem) {
    console.log(theme.warning(`    ${configProblem}. If you repair it, run ccclub uninstall again`));
  }
  if (config && config.groups?.length > 0) {
    console.log(chalk.dim("    Your groups      ") + config.groups.join(", ") + chalk.dim(" still list you. Leave with: ") + theme.text("ccclub leave <code>"));
  }
  if (config) {
    console.log(chalk.dim("    ~/.ccclub        your identity. Leave your groups before deleting it"));
  }
  console.log(chalk.dim("    The command      ") + theme.text("npm uninstall -g ccclub"));
  if (config) console.log(chalk.dim("\n  To turn auto-sync back on: ccclub init"));
  console.log("");
}
