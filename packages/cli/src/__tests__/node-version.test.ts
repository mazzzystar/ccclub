import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkNode } from "../commands/doctor.js";

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf-8");
const entry = fileURLToPath(new URL("../../bin/ccclub.js", import.meta.url));

/** Start the `ccclub` command as if this were that Node. */
function startOn(version: string) {
  const pretend = `data:text/javascript,Object.defineProperty(process,"versions",{value:{...process.versions,node:"${version}"}})`;
  return spawnSync(process.execPath, ["--import", pretend, entry, "--version"], { encoding: "utf-8", env: {} });
}

describe("the Node ccclub needs", () => {
  it("is named in one line on an older one, with nothing loaded", () => {
    const { status, stdout, stderr } = startOn("16.20.2");
    expect(status).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe("ccclub needs Node 18 or newer; this is Node 16.20.2. Get it from https://nodejs.org\n");
  });

  it("does not turn away the oldest one it works on", () => {
    expect(startOn("18.20.8").stderr).not.toContain("needs Node");
  });

  it("is the same everywhere it is written down", () => {
    const major = Number(/^>=(\d+)$/.exec(JSON.parse(read("package.json")).engines.node)?.[1]);
    expect(read("bin/ccclub.js")).toContain(`parseInt(version, 10) < ${major})`);
    expect(read("scripts/sync.sh")).toContain(`parseInt(process.versions.node, 10) < ${major} ?`);
    expect(read("tsup.config.ts")).toContain(`target: "node${major}"`);
    expect(checkNode(`v${major}.0.0`, "node").level).toBe("ok");
    expect(checkNode(`v${major - 1}.0.0`, "node").level).toBe("fail");
  });

  it("is checked in syntax an old Node can parse", () => {
    // It has to get past the parser before it can say anything.
    expect(read("bin/ccclub.js").replace(/\/\/.*/g, "")).not.toMatch(/\b(const|let|await|async)\b|=>|`|\?\.|\?\?|^import /m);
  });
});
