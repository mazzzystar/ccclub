#!/usr/bin/env node
// The `ccclub` command. Kept out of the bundle it starts, and written in the
// syntax of a decade ago, so that a Node too old for that bundle can still
// parse this file and say so. Without it the first thing such a user saw was a
// stack trace about an import they had never heard of.
var version = process.versions.node;
if (parseInt(version, 10) < 18) {
  console.error("ccclub needs Node 18 or newer; this is Node " + version + ". Get it from https://nodejs.org");
  process.exit(1);
} else {
  import("../dist/index.js");
}
