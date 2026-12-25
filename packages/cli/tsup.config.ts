import { defineConfig } from "tsup";
import pkg from "./package.json";

export default defineConfig({
  // statusline-cli is a separate light binary: Claude Code runs it on every
  // turn, so it must start without loading commander/chalk/ora. limits-cli is
  // the limits-only refresh it spawns, kept as light for the same reason.
  entry: ["src/index.ts", "src/statusline-cli.ts", "src/limits-cli.ts"],
  format: ["esm"],
  target: "node18",
  dts: true,
  clean: true,
  splitting: false,
  // Bundle @ccclub/shared INTO the output (it's a workspace dep, not on npm),
  // and fzstd with it: it is only the fallback Zstandard decoder for Node
  // versions older than 22.15, not worth an install-time dependency.
  noExternal: ["@ccclub/shared", "fzstd"],
  define: {
    __VERSION__: JSON.stringify(pkg.version),
  },
  banner: {
    js: "#!/usr/bin/env node",
  },
});
