import chalk from "chalk";
import { loadConfig, saveConfig, saveNewIdentity, generateDeviceToken, getApiUrl, getDefaultDisplayName } from "../config.js";
import type { CliConfig } from "../config.js";
import { firstRun } from "./first-run.js";
import { showGroupBoard } from "./rank.js";
import { forgetSyncState } from "./sync.js";
import { maybeAutoEnableStatusline } from "../statusline-install.js";
import { startSpinner } from "../spinner.js";
import { formatFetchError } from "../fetch-error.js";
import { reportMissingName, resolveDisplayName } from "../prompt.js";
import { clientHeader } from "../client-header.js";
import type { JoinResponse } from "@ccclub/shared";

/**
 * Accept whatever the user pastes: a bare code (any case) or a full invite /
 * dashboard URL ("https://ccclub.dev/invite/ABC123", "ccclub.dev/g/ABC123").
 * Returns the normalized uppercase code, or null when nothing code-like is in
 * the input.
 */
export function parseInviteCode(input: string): string | null {
  const trimmed = input.trim();
  if (trimmed === "") return null;
  const fromUrl = /(?:invite|g)\/([A-Za-z0-9]{4,12})/.exec(trimmed)?.[1];
  const candidate = fromUrl ?? trimmed;
  return /^[A-Za-z0-9]{4,12}$/.test(candidate) ? candidate.toUpperCase() : null;
}

export async function joinCommand(rawCode: string, options: { name?: string } = {}): Promise<void> {
  const inviteCode = parseInviteCode(rawCode);
  if (inviteCode == null) {
    console.error(chalk.red(`Couldn't find an invite code in "${rawCode}".`));
    console.log(chalk.dim("  Use the 6-letter code or the full link, e.g.:  ccclub join ABC123"));
    process.exitCode = 1;
    return;
  }

  const config = await loadConfig();
  const apiUrl = getApiUrl();
  let token: string;
  let displayName: string;

  if (config) {
    token = config.token;
    displayName = config.displayName;
    if (options.name !== undefined && options.name.trim() !== displayName) {
      console.log(chalk.dim(`Joining as "${displayName}". To change your name: ccclub profile --name "${options.name.trim()}"`));
    }
  } else {
    const name = await resolveDisplayName(options.name, getDefaultDisplayName());
    if (!name) {
      reportMissingName(`join ${inviteCode}`);
      return;
    }
    displayName = name;
    token = generateDeviceToken();
  }

  const spinner = startSpinner("Joining group...");

  let res: Response;
  try {
    res = await fetch(`${apiUrl}/api/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...clientHeader() },
      body: JSON.stringify({ token, displayName, inviteCode }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    spinner.fail(`Join failed: ${formatFetchError(err)}`);
    process.exitCode = 1;
    return;
  }

  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    spinner.fail(`Join failed: ${(err as { error: string }).error}`);
    process.exitCode = 1;
    return;
  }

  const data = (await res.json()) as JoinResponse;

  if (!config) {
    await forgetSyncState();
    const created: CliConfig = {
      apiUrl,
      token,
      userId: data.userId,
      displayName,
      groups: [data.groupCode],
    };
    await saveNewIdentity(created, null);
    spinner.succeed(`Joined "${data.groupName}"!`);
    await firstRun(created);
    return;
  }

  if (data.userId !== config.userId) {
    // The server had forgotten this token, and joining made a new user of it:
    // a newcomer as far as the server knows, with nothing uploaded yet and in
    // no group but this one.
    const others = config.groups.filter((code) => code !== data.groupCode);
    const recreated: CliConfig = { ...config, userId: data.userId, groups: [data.groupCode] };
    await saveNewIdentity(recreated, config);
    spinner.succeed(`Joined "${data.groupName}"!`);
    if (others.length > 0) {
      console.log(chalk.dim(`  Rejoin the groups you were in: ${others.map((code) => `ccclub join ${code}`).join(" · ")}`));
    }
    await firstRun(recreated);
    return;
  }
  if (!config.groups.includes(data.groupCode)) {
    config.groups.push(data.groupCode);
  }
  await saveConfig(config);
  spinner.succeed(`Joined "${data.groupName}"!`);

  if (config.autoSync === false) {
    console.log(chalk.dim("  Auto-sync is off on this machine. To turn it on: ccclub hook"));
  } else {
    // Repeat joiners from before the statusline (or whose first enable was
    // missed) get another chance here.
    const statusline = await maybeAutoEnableStatusline();
    if (statusline === "enabled") {
      console.log(chalk.dim('  ✓ Claude Code statusline enabled — model · 5h/7d limits · rank ("ccclub statusline off" to remove)'));
    } else if (statusline === "no-global") {
      console.log(chalk.dim('  Statusline needs a global install — run "npm install -g ccclub" and it will enable itself.'));
    }
  }

  // Their history is on the server already, so the new board has them on it.
  await showGroupBoard(config, data.groupCode);
}
