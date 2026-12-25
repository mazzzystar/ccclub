import chalk from "chalk";
import { loadConfig, saveNewIdentity, setAutoSync, generateDeviceToken, getApiUrl, getDefaultDisplayName } from "../config.js";
import { installHook, isHookInstalled } from "../hook.js";
import { installHeartbeat, isHeartbeatInstalled } from "../heartbeat.js";
import { firstRun } from "./first-run.js";
import { forgetSyncState } from "./sync.js";
import { maybeAutoEnableStatusline } from "../statusline-install.js";
import { displayPath } from "../claude-settings.js";
import { checkIdentity } from "../identity.js";
import { formatFetchError } from "../fetch-error.js";
import { reportMissingName, resolveDisplayName } from "../prompt.js";
import { clientHeader } from "../client-header.js";
import { startSpinner } from "../spinner.js";
import type { CliConfig } from "../config.js";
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

  const spinner = startSpinner("Setting up...");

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

  await forgetSyncState();
  const config: CliConfig = {
    apiUrl,
    token,
    userId: data.userId,
    displayName,
    groups: [data.groupCode],
    ...(existing?.enabledSources ? { enabledSources: existing.enabledSources } : {}),
  };
  const backup = await saveNewIdentity(config, existing);
  spinner.succeed("ccclub initialized!");
  if (backup) console.log(chalk.dim(`  The previous identity is kept in ${displayPath(backup)}`));
  if (existing && existing.groups.length > 0) {
    console.log(chalk.dim(`  Rejoin the groups you were in: ${existing.groups.map((code) => `ccclub join ${code}`).join(" · ")}`));
  }

  await firstRun(config, { pin: { force: true }, invite: true });
}

function printHookFailure(): void {
  console.log(chalk.yellow("  The Claude Code hook could not be installed. To see why: ccclub doctor"));
}
