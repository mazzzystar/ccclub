// Entry point for background syncs: `ccclub sync --silent`, and nothing else.
// Bundled into one self-contained file, because the LaunchAgent and the Claude
// Code hook run a copy of it from ~/.ccclub/runtime (see runtime.ts), where
// there is no node_modules to resolve anything from. Separate from the main
// CLI for the reason statusline-cli is: it starts every five minutes, and has
// no use for commander or the other commands.
import { setBackgroundSync } from "./client-header.js";
import { syncCommand } from "./commands/sync.js";

setBackgroundSync();
await syncCommand({ silent: true });
