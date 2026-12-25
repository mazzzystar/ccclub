import { Command, Option } from "commander";
import { initCommand } from "./commands/init.js";
import { joinCommand } from "./commands/join.js";
import { syncCommand } from "./commands/sync.js";
import { rankCommand } from "./commands/rank.js";
import { profileCommand } from "./commands/profile.js";
import { projectAddCommand, projectListCommand, projectRemoveCommand } from "./commands/project.js";
import { showDataCommand } from "./commands/show-data.js";
import { createGroupCommand } from "./commands/group.js";
import { leaveCommand } from "./commands/leave.js";
import { hookCommand } from "./commands/hook.js";
import { statuslineCommand } from "./commands/statusline.js";
import { activityCommand } from "./commands/activity.js";
import { doctorCommand } from "./commands/doctor.js";
import { uninstallCommand } from "./commands/uninstall.js";
import { sourcesDisableCommand, sourcesEnableCommand, sourcesListCommand } from "./commands/sources.js";
import { reportConfigError } from "./config.js";
import { setClientCommand } from "./client-header.js";
import { startUpdateCheck } from "./update-check.js";
import { getCurrentVersion } from "./version.js";

const VERSION = getCurrentVersion();
// The doctor asks npm itself, and must not write the check's throttle file.
if (process.argv[2] !== "doctor") startUpdateCheck(VERSION);

const program = new Command();

// Keep the shorter -v alias while letting Commander own the standard -V/--version flags.
if (process.argv.slice(2).includes("-v")) {
  console.log(VERSION);
  process.exit(0);
}

program
  .name("ccclub")
  .description("Claude Code, Codex, OpenCode, Amp, Grok, Pi, Gemini CLI, Antigravity, and Cursor usage leaderboard among friends")
  .version(VERSION);

// Default command — just running `ccclub` shows the leaderboard
program
  .command("rank", { isDefault: true, hidden: true })
  .description("Show leaderboard")
  .option("-d, --days [days]", "Time window: 1 | 7 | 30 | all (default: today)")
  .addOption(new Option("-p, --period [period]").hideHelp())
  .option("-g, --group <code>", "Group invite code")
  .option("--global", "Show global public ranking")
  .addOption(new Option("--cache", "Include cache tokens in count (default)").hideHelp())
  .option("--no-cache", "Exclude cache tokens from token counts")
  .option("--all", "Show all members including those with no activity")
  .option("--json", "Output raw leaderboard data as JSON (for scripts and agents)")
  .action(rankCommand);

// --- Setup (one-time) ---

program
  .command("init")
  .description("Create a group and get started (first-time setup)")
  .option("-n, --name <name>", "Display name (skips the prompt)")
  .action(initCommand);

program
  .command("join")
  .description("Join a group with a 6-letter invite code")
  .argument("[invite-code]", "6-character invite code")
  .option("-n, --name <name>", "Display name, if this is your first group (skips the prompt)")
  .action((code: string | undefined, options: { name?: string }) => {
    if (!code) {
      console.log(`\n  Usage:  ccclub join <code>\n\n  Example:\n    ccclub join ABC123\n\n  Ask a friend for their 6-letter invite code, or create your own group:\n    ccclub init\n`);
      process.exitCode = 1;
      return;
    }
    return joinCommand(code, options);
  });

// --- Regular use ---

program
  .command("sync")
  .description("Upload local coding agent usage now (auto-sync also runs after setup)")
  .addOption(new Option("-s, --silent").hideHelp())
  .option("-f, --force", "Re-scan and upload all local usage logs")
  .addOption(new Option("--full", "Same as --force").hideHelp())
  .action((options: { silent?: boolean; full?: boolean; force?: boolean }) =>
    syncCommand({ ...options, full: options.full || options.force }),
  );

program
  .command("profile")
  .description("View or update your profile")
  .option("-n, --name <name>", "Set display name")
  .option("--avatar <url>", "Set avatar URL (empty to reset)")
  .option("--public", "Join the global board and let anyone open your profile page")
  .option("--private", "Leave the global board; your profile page opens only with a group's code")
  .option("--plan <plan>", "pro ($20) | max100 ($100) | max200 ($200) | api | none")
  .option("--url <url>", "Link your name to a URL (GitHub, website, etc.)")
  .action(profileCommand);

const project = program
  .command("project")
  .description("What you're building — shown on the leaderboard (max 5)");

project
  .command("add")
  .description("Add a project (or update its URL)")
  .argument("<name>", "Project name (max 30 characters)")
  .option("--url <url>", "Link the project to an https:// URL")
  .action(projectAddCommand);

project
  .command("remove")
  .description("Remove a project")
  .argument("<name>", "Project name")
  .action(projectRemoveCommand);

project
  .command("list", { isDefault: true })
  .description("Show your projects")
  .action(projectListCommand);

program
  .command("create")
  .description("Create an additional group")
  .action(createGroupCommand);

program
  .command("leave")
  .description("Leave a group")
  .argument("[code]", "Group invite code")
  .action((code: string | undefined) => leaveCommand(code));

program
  .command("activity")
  .description("Your daily token activity as a GitHub-style heatmap")
  .option("--json", "Output day totals and stats as JSON")
  .action(activityCommand);

program
  .command("show-data")
  .description("Preview exactly what gets uploaded (privacy check)")
  .action(showDataCommand);

const sources = program
  .command("sources")
  .description("Which coding agents ccclub collects — and turn opt-in ones on");

sources
  .command("enable")
  .description("Turn on an opt-in source (cursor)")
  .argument("<source>", "Source name")
  .action(sourcesEnableCommand);

sources
  .command("disable")
  .description("Turn off an opt-in source")
  .argument("<source>", "Source name")
  .action(sourcesDisableCommand);

sources
  .command("list", { isDefault: true })
  .description("Show every source and whether it is collected")
  .action(sourcesListCommand);

program
  .command("statusline")
  .argument("[action]", "on | off")
  .description("Claude Code statusline: model · 5h/7d limits · rank")
  .action(statuslineCommand);

program
  .command("doctor")
  .description("Check why usage is not syncing, and how to fix it")
  .action(doctorCommand);

program
  .command("uninstall")
  .description("Stop auto-sync: remove the background job, the hook, and the statusline")
  .option("-y, --yes", "Skip the confirmation")
  .action(uninstallCommand);

// Internal — auto-installed, users don't need to run this
program
  .command("hook", { hidden: true })
  .description("Set up auto-sync hook")
  .action(hookCommand);

program.addHelpText("after", `
Setup:
  ccclub init             Create your group and enable auto-sync
  ccclub join <code>      Join a friend's group
  --name <name>           With init or join: set your name without the prompt

Supported agents:
  Claude Code, Codex, OpenCode, Amp, Grok, Pi, Gemini CLI, Antigravity — collected automatically
  Cursor — opt-in: ccclub sources enable cursor

Leaderboard options:
  -d <period>              Time window: 1 | 7 | 30 | all (default: today)
  -g <code>                Show a specific group
  --global                 Global public leaderboard
  --no-cache               Exclude cache tokens from token totals
  --all                    Show all members including inactive ones

Projects (max 5, shown under your name on the leaderboard):
  ccclub project add <name> [--url https://...]
  ccclub project remove <name>
  ccclub project list

Examples:
  $ npx ccclub init        First-time setup
  $ ccclub                 Show today's leaderboard (default)
  $ ccclub -d 1|7|30|all   Time window (default: today)
  $ ccclub --global        Global public leaderboard
  $ ccclub --json          Leaderboard as JSON (pipe to jq, feed to agents)
  $ ccclub show-data       Preview exactly what gets uploaded
  $ ccclub sources         Which agents are collected (and what is opt-in)
  $ ccclub statusline off  Remove the Claude Code statusline
  $ ccclub doctor          Check that syncing works, and how to fix it
  $ ccclub uninstall       Stop auto-sync and remove what it installed
`);

program.hook("preAction", (_program, action) => setClientCommand(action));
program.parseAsync().catch((err: unknown) => {
  // Any command can be the one that finds the config broken.
  if (!reportConfigError(err)) throw err;
});
