import { exec } from "node:child_process";
import chalk from "chalk";
import { theme } from "./theme.js";

function run(cmd: string): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    exec(cmd, (err, stdout, stderr) =>
      resolve({ ok: !err, stdout: (stdout ?? "").trim(), stderr: (stderr ?? "").trim() }),
    );
  });
}

/** Check npm's global list, not PATH (npx temporarily adds itself to PATH). */
export async function isGloballyInstalled(): Promise<boolean> {
  const result = await run("npm list -g ccclub --depth=0");
  return result.stdout.includes("ccclub@");
}

export interface GlobalInstall {
  ok: boolean;
  /** This call installed it; it was not there before. */
  installed: boolean;
  /** The end of npm's own error output, when it failed. */
  errors: string[];
}

/**
 * Check if `ccclub` is globally installed (not just available via npx).
 * If not, install it globally so users can run `ccclub` directly.
 */
export async function ensureGlobalInstall(): Promise<GlobalInstall> {
  if (await isGloballyInstalled()) return { ok: true, installed: false, errors: [] };
  const result = await run("npm install -g ccclub");
  return { ok: result.ok, installed: result.ok, errors: result.stderr.split("\n").filter(Boolean).slice(-3) };
}

/**
 * How to run ccclub from here on. A failure prints npm's actual error: this
 * used to swallow everything, and a machine whose one `npm install -g` failed
 * here also lost its statusline with no trace of why.
 */
export function printGlobalInstall(result: GlobalInstall): void {
  if (result.ok) {
    const lead = result.installed ? "Installed the ccclub command. Run " : "Run ";
    console.log(chalk.dim(`  ${lead}`) + theme.text("ccclub") + chalk.dim(" to see this board again."));
    return;
  }
  console.log(theme.warning("  Could not install the ccclub command:"));
  for (const line of result.errors) console.log(chalk.dim(`    ${line}`));
  console.log(chalk.dim("  Until then use ") + theme.text("npx ccclub") + chalk.dim(". To retry: ") + theme.text("npm install -g ccclub"));
}
