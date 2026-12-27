import chalk from "chalk";
import { installHook, isHookInstalled, newerPinnedHookVersion } from "../hook.js";
import { installHeartbeat, isHeartbeatInstalled, newerPinnedHeartbeatVersion, readHeartbeatJob } from "../heartbeat.js";
import { loadConfig, setAutoSync } from "../config.js";
import { pinNotice } from "../pin-version.js";
import { installRuntime, isRuntimeReady, pruneRuntimes } from "../runtime.js";
import { getCurrentVersion } from "../version.js";

/** There is no heartbeat off macOS, so nothing there can be wrong with it. */
async function isHeartbeatRunning(): Promise<boolean> {
  return process.platform !== "darwin" || (isHeartbeatInstalled() && (await readHeartbeatJob()).loaded);
}

export async function hookCommand(): Promise<void> {
  const version = getCurrentVersion();
  const config = await loadConfig();
  if (config) await setAutoSync(config, true);
  // A pin ahead of this binary is what the automatic paths refuse to touch,
  // and both entrypoints carry one. Running this command by hand is the escape
  // hatch out of it — the sync path's notice points here — so it has to cover
  // both, and must not report "already set up" while changing nothing.
  const pinnedAhead = newerPinnedHeartbeatVersion(version) ?? newerPinnedHookVersion(version);

  // Also when both entrypoints are in place: they run without this, through
  // npx, so nothing else would point out that it is missing.
  const wasReady = process.platform === "win32" || isRuntimeReady();
  await installRuntime();

  if (pinnedAhead == null && wasReady && isHookInstalled() && await isHeartbeatRunning()) {
    console.log(chalk.green("  Auto-sync is already set up."));
    console.log(chalk.dim("  Usage syncs automatically when sessions end."));
    return;
  }

  const ok = await installHook({ force: true });
  // The LaunchAgent carries the same pin and needs the same escape hatch.
  // There is no heartbeat off macOS, so skip it silently there.
  if (process.platform === "darwin") await installHeartbeat({ force: true });
  await pruneRuntimes({ force: true });

  if (ok) {
    const notice = pinNotice(pinnedAhead, version, true);
    if (notice) {
      console.log(chalk.green("  Auto-sync updated!"));
      console.log(chalk.dim(`  ${notice}`));
    } else {
      console.log(chalk.green("  Auto-sync installed!"));
      console.log(chalk.dim("  Usage will sync automatically when sessions end."));
    }
  } else {
    console.log(chalk.red("  Failed to set up auto-sync."));
    console.log(chalk.dim("  To see why, run: ccclub doctor"));
    process.exitCode = 1;
  }
  if (!(await isHeartbeatRunning())) {
    console.log(chalk.yellow("  macOS did not start the background sync."));
    console.log(chalk.dim("  Allow it in System Settings > General > Login Items & Extensions."));
    process.exitCode = 1;
  }
}
