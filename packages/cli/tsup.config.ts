import { defineConfig } from "tsup";
import pkg from "./package.json";

export default defineConfig({
  // statusline-cli is a separate light binary: Claude Code runs it on every
  // turn, so it must start without loading commander/chalk/ora. limits-cli is
  // the limits-only refresh it spawns, kept as light for the same reason, and
  // sync-cli is the background sync.
  entry: ["src/index.ts", "src/statusline-cli.ts", "src/limits-cli.ts", "src/sync-cli.ts"],
  format: ["esm"],
  target: "node18",
  dts: true,
  clean: true,
  splitting: false,
  // Everything goes into the output, so each file runs on its own: sync-cli is
  // copied out of the package (see src/runtime.ts), and an npx install is one
  // small tarball instead of thirty.
  noExternal: [/.*/],
  define: {
    __VERSION__: JSON.stringify(pkg.version),
  },
  banner: {
    // Some of what is bundled is CommonJS and requires Node's own modules.
    js: `#!/usr/bin/env node
import { createRequire as __createRequire } from "node:module";
const require = __createRequire(import.meta.url);`,
  },
});
