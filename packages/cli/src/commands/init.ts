import chalk from "chalk";
import ora from "ora";
import { loadConfig, saveNewIdentity, setAutoSync, generateDeviceToken, getApiUrl, getDefaultDisplayName } from "../config.js";
import { installHook, isHookInstalled } from "../hook.js";
import { installHeartbeat, isHeartbeatInstalled } from "../heartbeat.js";
import { doSync } from "./sync.js";
import { ensureGlobalInstall } from "../global-install.js";
import { maybeAutoEnableStatusline } from "../statusline-install.js";
import { displayPath } from "../claude-settings.js";
import { checkIdentity } from "../identity.js";
import { formatFetchError } from "../fetch-error.js";
import { reportMissingName, resolveDisplayName } from "../prompt.js";
import { theme } from "../theme.js";
import { clientHeader } from "../client-header.js";
import type { InitResponse } from "@ccclub/shared";

export async function initCommand(options: { name?: string } = {}): Promise<void> {
  const existing = await loadConfig();
  const identity = existing ? await checkIdentity(existing) : null;
  if (identity === "too-new") {
    console.log(chalk.yellow("The server does not know this machine's identity yet."));
    console.log("  It was set up moments ago, and that can take a minute to arrive. Nothing was changed.");
    console.log(chalk.dim("  Try again in a minute: ccclub init"));
    process.exitCode = 1;
    return;
  }
  if (existing && identity === "keep") {
    console.log(chalk.yellow("Already initialized!"));
    console.log(`  User: ${existing.displayName}`);
    console.log(`  Groups: ${existing.groups.join(", ") || "(none)"}`);
    if (options.name !== undefined && options.name.trim() !== existing.displayName) {
      console.log(chalk.dim(`  To change your name: ccclub profile --name "${options.name.trim()}"`));
    }
    await setAutoSync(existing, true);
    // Ensure hook is installed for users who initialized before hook support.
    // Typing `ccclub init` is explicit, so it force-repins over a NEWER pin
    // too — the way back when that release is yanked or its template broke.
    const hadHook = isHookInstalled();
    if (!(await installHook({ force: true }))) {
      printHookFailure();
      process.exitCode = 1;
    } else if (!hadHook) {
      console.log(chalk.green("  Auto-sync hook installed!"));
    }
    const hadHeartbeat = isHeartbeatInstalled();
    if (await installHeartbeat({ force: true }) && !hadHeartbeat) {
      console.log(chalk.green("  Background sync installed!"));
    }
    // ...and the statusline, whose one-shot enable at first init/join is
    // easy to have missed (e.g. the global install failed that day).
    const statusline = await maybeAutoEnableStatusline();
    if (statusline === "enabled") {
      console.log(chalk.green("  Claude Code statusline enabled!"));
    } else if (statusline === "no-global") {
      console.log(chalk.dim('  Statusline needs a global install — run "npm install -g ccclub" and it will enable itself.'));
    }
    console.log(chalk.dim('\n  Run "ccclub" to see the leaderboard'));
    return;
  }

  if (existing) {
    // Every upload with this token fails, so "already initialized" would be a
    // dead end. Nothing is lost locally: a first sync re-reads all the logs.
    console.log(chalk.yellow("The server does not recognize this machine's identity. Setting up a new one."));
  }

  const displayName = await resolveDisplayName(options.name, existing?.displayName ?? getDefaultDisplayName());
  if (!displayName) {
    reportMissingName("init");
    return;
  }

  const spinner = ora("Setting up...").start();

  const token = generateDeviceToken();
  const apiUrl = existing?.apiUrl ?? getApiUrl();

  let res: Response;
  try {
    res = await fetch(`${apiUrl}/api/init`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...clientHeader() },
      body: JSON.stringify({ token, displayName }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    spinner.fail(`Setup failed: ${formatFetchError(err)}`);
    process.exitCode = 1;
    return;
  }

  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    spinner.fail(`Setup failed: ${(err as { error: string }).error}`);
    process.exitCode = 1;
    return;
  }

  const data = (await res.json()) as InitResponse;

  const backup = await saveNewIdentity({
    apiUrl,
    token,
    userId: data.userId,
    displayName,
    groups: [data.groupCode],
    ...(existing?.enabledSources ? { enabledSources: existing.enabledSources } : {}),
  }, existing);

  // Install Claude Code hook and background sync (silent, best-effort)
  const [hookOk, heartbeatOk] = await Promise.all([
    installHook({ force: true }),
    installHeartbeat({ force: true }),
  ]);
  spinner.succeed("ccclub initialized!");

  if (backup) console.log(chalk.dim(`  The previous identity is kept in ${displayPath(backup)}`));
  printAutoSync(hookOk, heartbeatOk);
  console.log("");
  console.log(chalk.bold("  Invite friends to compete:"));
  console.log("");
  console.log(`    ${theme.link(`${apiUrl}/invite/${data.groupCode}`)}`);
  console.log("");
  console.log(chalk.dim(`    or: npx ccclub join ${data.groupCode}`));
  if (existing && existing.groups.length > 0) {
    console.log("");
    console.log(chalk.dim(`  Rejoin the groups you were in: ${existing.groups.map((code) => `ccclub join ${code}`).join(" · ")}`));
  }

  // First sync
  console.log("");
  await doSync(true);

  // Auto-install globally so `ccclub` works without npx
  const globalOk = await ensureGlobalInstall();

  // Claim the Claude Code statusline only when nothing else occupies it
  // (an existing cc-costline or custom command is never touched). Going
  // through maybeAutoEnableStatusline records the once-ever marker, and a
  // miss here is no longer final — background sync retries.
  const statusline = await maybeAutoEnableStatusline({ checkGlobal: async () => globalOk });
  if (statusline === "enabled") {
    console.log(chalk.dim('  ✓ Claude Code statusline enabled — model · 5h/7d limits · rank ("ccclub statusline off" to remove)'));
  }

  printQuickStart();
}

function printHookFailure(): void {
  console.log(chalk.yellow("  The Claude Code hook could not be installed. To see why: ccclub doctor"));
}

/** What setup just installed outside ~/.ccclub, and how to take it back. */
export function printAutoSync(hookOk: boolean, heartbeatOk: boolean): void {
  if (!hookOk) printHookFailure();
  const installed = [hookOk && "a Claude Code hook", heartbeatOk && "a background job every 5 minutes"].filter(Boolean);
  if (installed.length > 0) {
    console.log(chalk.dim(`  Auto-sync is on: ${installed.join(" and ")}. To undo: ccclub uninstall`));
  }
  if (!heartbeatOk) {
    console.log(chalk.dim('  Without the background job, other agents sync when Claude Code runs, or with "ccclub sync"'));
  }
}

function printQuickStart(): void {
  console.log("");
  console.log(chalk.dim("  Run ") + theme.text("ccclub") + chalk.dim(" to see the leaderboard. ") + theme.text("ccclub -h") + chalk.dim(" for all commands."));
  console.log("");
}
