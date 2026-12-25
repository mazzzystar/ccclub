import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import chalk from "chalk";
import { startSpinner } from "../spinner.js";
import { requireConfig, saveConfig } from "../config.js";
import { formatFetchError } from "../fetch-error.js";
import { theme } from "../theme.js";
import { clientHeader } from "../client-header.js";
export async function createGroupCommand(): Promise<void> {
  const config = await requireConfig();
  const rl = createInterface({ input: stdin, output: stdout });

  try {
    const name = await rl.question(chalk.bold("Group name: "));
    if (!name.trim()) {
      console.error(chalk.red("Name cannot be empty"));
      return;
    }

    const spinner = startSpinner("Creating group...");

    let res: Response;
    try {
      res = await fetch(`${config.apiUrl}/api/group/create`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${config.token}`,
          ...clientHeader(),
        },
        body: JSON.stringify({ name: name.trim() }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      spinner.fail(`Failed: ${formatFetchError(err)}`);
      return;
    }

    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: res.statusText }));
      spinner.fail(`Failed: ${(err as { error: string }).error}`);
      return;
    }

    const data = (await res.json()) as { groupCode: string; groupName: string };

    // Save new group to config
    if (!config.groups.includes(data.groupCode)) {
      config.groups.push(data.groupCode);
      await saveConfig(config);
    }

    spinner.succeed(`Created "${data.groupName}"`);
    console.log("");
    console.log(`    ${theme.link(`${config.apiUrl}/invite/${data.groupCode}`)}`);
    console.log("");
    console.log(chalk.dim(`    or: npx ccclub join ${data.groupCode}`));
  } finally {
    rl.close();
  }
}
