import { createInterface } from "node:readline";
import { createInterface as createPrompt } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import chalk from "chalk";

/** How long to wait for a name on a pipe that may never carry one. */
const PIPED_NAME_WAIT_MS = 1000;

/**
 * The first line of a stdin that is not a terminal, or "" when it is empty,
 * closed, or simply left open: an agent's shell often hands its child a pipe
 * nobody will ever write to.
 */
function readPipedLine(input: NodeJS.ReadableStream): Promise<string> {
  return new Promise((resolve) => {
    let line = "";
    const rl = createInterface({ input });
    const timer = setTimeout(() => rl.close(), PIPED_NAME_WAIT_MS);
    rl.once("line", (text) => {
      line = text.trim();
      rl.close();
    });
    rl.once("close", () => {
      clearTimeout(timer);
      resolve(line);
    });
  });
}

/**
 * The display name for a new identity: --name, else the answer to a prompt,
 * else (with no terminal to ask on) a piped line or the default the prompt
 * would have offered. Null when there is none.
 *
 * Setup used to always prompt. Without a terminal readline gives up as soon as
 * stdin ends, so an agent or a script running `ccclub init` got exit code 0
 * and no setup.
 */
export async function resolveDisplayName(
  flag: string | undefined,
  defaultName: string | null,
  input: NodeJS.ReadableStream & { isTTY?: boolean } = stdin,
): Promise<string | null> {
  if (flag !== undefined) return flag.trim() || null;

  if (input.isTTY) {
    const rl = createPrompt({ input, output: stdout });
    try {
      const prompt = defaultName ? `Your display name (${defaultName}): ` : "Your display name: ";
      return (await rl.question(chalk.bold(prompt))).trim() || defaultName;
    } finally {
      rl.close();
    }
  }

  const name = (await readPipedLine(input)) || defaultName;
  // Nobody was asked, and the whole group is about to see it.
  if (name) console.log(chalk.dim(`Using the name "${name}". To change it: ccclub profile --name "<name>"`));
  return name;
}

/** Setup cannot go on without a name: say what to pass, and fail for scripts. */
export function reportMissingName(command: string): void {
  console.error(chalk.red(`A display name is required. Pass one: npx ccclub ${command} --name "<name>"`));
  process.exitCode = 1;
}
