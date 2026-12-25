import chalk from "chalk";
import type { RankingPeriod } from "@ccclub/shared";
import type { CliConfig } from "../config.js";
import { ensureGlobalInstall, printGlobalInstall } from "../global-install.js";
import type { GlobalInstall } from "../global-install.js";
import { installHeartbeat, readHeartbeatJob } from "../heartbeat.js";
import { installHook, readHookStatus } from "../hook.js";
import type { PinOptions } from "../pin-version.js";
import { startSpinner } from "../spinner.js";
import { maybeAutoEnableStatusline } from "../statusline-install.js";
import { acquireSyncLock } from "../sync-lock.js";
import { theme } from "../theme.js";
import { showGroupBoard } from "./rank.js";
import { collectRecentUsage, performSync, uploadRecentUsage } from "./sync.js";
import type { RecentUsage } from "./sync.js";

// Someone with years of logs used to wait minutes for a scan of all of them
// before seeing the board they came for. A board only shows recent days, so
// those are read and uploaded first, and the rest follows once it is on
// screen. With less than this left to read it is not worth doing in two steps.
const BACKFILL_MIN_BYTES = 256 * 1024 * 1024;

// The store behind the server takes one write per second for a given key, and
// both uploads write this user's record.
const UPLOAD_SPACING_MS = 1_200;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The start of the viewer's day, worked out the way the server does it. Exported for tests. */
export function startOfDay(now: number, tzOffsetMinutes = -new Date(now).getTimezoneOffset()): number {
  const shift = tzOffsetMinutes * 60_000;
  return Math.floor((now + shift) / DAY_MS) * DAY_MS - shift;
}

interface RecentBoard extends RecentUsage {
  period: RankingPeriod;
  sinceMs: number;
}

/**
 * What today's board, the default one, needs. Someone who has not coded yet
 * today would find themselves on it at $0, so they get the 7-day one.
 */
async function readForBoard(config: CliConfig): Promise<RecentBoard> {
  const today = startOfDay(Date.now());
  const recent = await collectRecentUsage(config, today);
  if (recent.blocks.length > 0) return { ...recent, period: "daily", sinceMs: today };
  const weekAgo = today - 6 * DAY_MS;
  const week = await collectRecentUsage(config, weekAgo);
  return { ...week, period: week.blocks.length > 0 ? "weekly" : "daily", sinceMs: weekAgo };
}

/**
 * What becomes of the rest of the history if the user leaves now. Only macOS
 * has a job of its own to finish it; elsewhere that falls to the Claude Code
 * hook, which never runs for someone who does not use Claude Code.
 * Exported for tests.
 */
export function backfillNote(jobRuns: boolean, hookRuns: boolean): string {
  if (jobRuns) return "You can close this terminal: background sync will finish it.";
  if (hookRuns) return "If you close this, it finishes the next time you use Claude Code.";
  return "Keep this open until it is done, or finish it later: npx ccclub sync";
}

/**
 * Everything between a new identity and a finished setup: background sync, the
 * usage a board shows, the board, then the rest of the history. `invite` makes
 * asking a friend to join the last thing on screen.
 */
export async function firstRun(config: CliConfig, options: { pin?: PinOptions; invite?: boolean } = {}): Promise<void> {
  const code = config.groups[0];
  const board = { inviteLink: !options.invite };

  // Before the background job exists: it starts at once, and would otherwise
  // race this process for the lock and scan everything first.
  const lock = await acquireSyncLock();
  try {
    const [hookOk, heartbeatOk] = await Promise.all([installHook(options.pin), installHeartbeat(options.pin)]);
    printAutoSync(hookOk, heartbeatOk);
    const globalInstall = ensureGlobalInstall();

    if (lock == null) {
      console.log(chalk.dim("  Another sync is already running, so your usage appears in a few minutes."));
      await showGroupBoard(config, code, board);
      await finishSetup(config, globalInstall, options.invite);
      process.exitCode = 1;
      return;
    }

    const spinner = startSpinner("Reading your recent usage...");
    let recent: RecentBoard | null = null;
    let uploadedAt = 0;
    try {
      recent = await readForBoard(config);
      if (recent.olderBytes >= BACKFILL_MIN_BYTES && recent.blocks.length > 0) {
        await uploadRecentUsage(config, recent.blocks);
        uploadedAt = Date.now();
      }
    } catch {
      // The full sync below tries the same again, and says what is wrong.
      recent = null;
    }
    spinner.stop();

    const own = recent && {
      period: recent.period,
      ownTokens: recent.blocks.reduce((sum, block) => sum + block.totalTokens, 0),
    };

    if (recent == null || recent.olderBytes < BACKFILL_MIN_BYTES) {
      const failure = await performSync(config, true);
      await showGroupBoard(config, code, { ...board, ...(failure ? {} : own) });
      await finishSetup(config, globalInstall, options.invite);
      if (failure) process.exitCode = 1;
      return;
    }

    await showGroupBoard(config, code, { ...board, ...own });
    // Shown now rather than at the end: whoever leaves during the backfill
    // has seen it, and nothing but the progress goes below it.
    const interactive = Boolean(process.stdout.isTTY);
    if (interactive) await finishSetup(config, globalInstall, options.invite);

    console.log("");
    if (!interactive) {
      console.log(`  Reading the rest of your history (${(recent.olderBytes / 1024 ** 3).toFixed(1)} GB)...`);
    }
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, uploadedAt + UPLOAD_SPACING_MS - Date.now())));
    const failure = await performSync(config, true, false, {
      sinceMs: recent.sinceMs,
      totalBytes: recent.olderBytes,
      note: backfillNote(
        // The plist can be in place without launchd running it, as over SSH.
        heartbeatOk && (await readHeartbeatJob()).loaded,
        hookOk && recent.usesClaudeCode && !readHookStatus().disabled,
      ),
    });
    if (failure) process.exitCode = 1;
    else if (!interactive || !options.invite) console.log(theme.success("✔") + " Your full history is synced.");
    if (!interactive) await finishSetup(config, globalInstall, options.invite);
  } finally {
    await lock?.release();
  }
}

/** What setup just installed outside ~/.ccclub, and how to take it back. */
function printAutoSync(hookOk: boolean, heartbeatOk: boolean): void {
  if (!hookOk) console.log(chalk.dim("  The Claude Code hook could not be installed. To see why: ccclub doctor"));
  const installed = [hookOk && "a Claude Code hook", heartbeatOk && "a background job every 5 minutes"].filter(Boolean);
  if (installed.length > 0) {
    console.log(chalk.dim(`  Auto-sync is on: ${installed.join(" and ")}.\n  To undo: ccclub uninstall`));
  }
  if (!heartbeatOk) {
    console.log(chalk.dim("  Other agents sync when Claude Code runs, or with: ccclub sync"));
  }
}

async function finishSetup(config: CliConfig, globalInstall: Promise<GlobalInstall>, invite = false): Promise<void> {
  const spinner = startSpinner("Installing the ccclub command...");
  const result = await globalInstall;
  // Claims the Claude Code statusline only when nothing else occupies it (an
  // existing cc-costline or custom command is never touched). A miss here is
  // not final: background sync retries.
  const statusline = await maybeAutoEnableStatusline({ checkGlobal: async () => result.ok });
  spinner.stop();

  console.log("");
  printGlobalInstall(result);
  if (statusline === "enabled") {
    console.log(chalk.dim("  The Claude Code statusline is on. To undo: ccclub statusline off"));
  }
  if (invite) {
    const code = config.groups[0];
    console.log(chalk.bold("\n  Invite a friend to compete:\n"));
    console.log(`    ${theme.link(`${config.apiUrl}/invite/${code}`)}`);
    console.log(chalk.dim("    or have them run: ") + theme.text(`npx ccclub join ${code}`));
  }
}
