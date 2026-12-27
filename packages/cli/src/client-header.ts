import type { Command } from "commander";
import { getCurrentVersion } from "./version.js";

let command = "unknown";
let mode = "unknown";

/**
 * Remember which command this process runs, by its registered name: what the
 * user typed after it may be a name or an invite code. Subcommands count as
 * their parent, so `project add` is `project`.
 */
export function setClientCommand(action: Command): void {
  let top = action;
  while (top.parent?.parent) top = top.parent;
  command = top.name();
  mode = action.opts<{ silent?: boolean }>().silent ? "background" : "typed";
}

/** The same for sync-cli, which is always this one and has no commander to ask. */
export function setBackgroundSync(): void {
  command = "sync";
  mode = "background";
}

/**
 * Sent with every request to the ccclub API, and to no other host. Installed
 * versions update rarely and background syncs fail unseen, so this is how the
 * server can tell which versions and systems have stopped reporting in. It
 * describes the software only. The Worker accepts a fixed list of values for
 * each field, in packages/worker/src/analytics.ts.
 */
export function clientHeader(): { "X-Ccclub-Client": string } {
  const node = process.versions.node.split(".")[0];
  return {
    "X-Ccclub-Client": `version=${getCurrentVersion()}; platform=${process.platform}; node=${node}; command=${command}; mode=${mode}`,
  };
}
