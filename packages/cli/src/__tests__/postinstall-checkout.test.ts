import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const packageDir = fileURLToPath(new URL("../..", import.meta.url));
// These start processes, which takes its time on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const pkg = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf-8")) as { version: string; files: string[] };

// The script runs as npm runs it, in a process of its own. HOME is a temp
// directory and PATH holds only stubs: launchctl goes by the label inside a
// plist, so the real one would reach the developer's agent whatever HOME says.
let home: string;
let settingsPath: string;
let plistPath: string;
let calls: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ccclub-checkout-"));
  settingsPath = join(home, ".claude", "settings.json");
  plistPath = join(home, "Library", "LaunchAgents", "dev.ccclub.sync.plist");
  calls = join(home, "launchctl.log");
  for (const dir of [".claude", ".ccclub", "Library/LaunchAgents", "bin"]) mkdirSync(join(home, dir), { recursive: true });
  writeFileSync(join(home, ".ccclub", "config.json"), "{}");
  writeFileSync(plistPath, "<string>ccclub@0.0.1</string>");
  writeFileSync(settingsPath, JSON.stringify({
    hooks: { Stop: [{ matcher: "", hooks: [{ type: "command", command: "npx --yes ccclub@0.0.1 sync --silent" }] }] },
  }));
  writeFileSync(join(home, "bin", "launchctl"), `#!/bin/sh\necho "$1" >> "${calls}"\n[ "$1" != print ]\n`, { mode: 0o755 });
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function runPostinstall(dir: string): void {
  execFileSync(process.execPath, [join(dir, "scripts", "postinstall.cjs")], {
    env: { HOME: home, PATH: join(home, "bin") },
  });
}

describe("postinstall", () => {
  it("leaves the machine alone when it runs from a checkout", () => {
    const before = [settingsPath, plistPath].map((path) => readFileSync(path, "utf-8"));
    runPostinstall(packageDir);
    expect([settingsPath, plistPath].map((path) => readFileSync(path, "utf-8"))).toEqual(before);
    expect(existsSync(calls)).toBe(false);
  });

  it("still re-pins from an unpacked package", () => {
    // No node_modules in the path on purpose: yarn and bun unpack elsewhere.
    const installed = join(home, "unpacked");
    mkdirSync(installed);
    cpSync(join(packageDir, "scripts"), join(installed, "scripts"), { recursive: true });
    cpSync(join(packageDir, "package.json"), join(installed, "package.json"));

    runPostinstall(installed);

    expect(readFileSync(settingsPath, "utf-8")).toContain(`ccclub@${pkg.version}`);
    if (process.platform === "darwin") expect(readFileSync(plistPath, "utf-8")).toContain(`ccclub@${pkg.version}`);
  });

  it("relies on the tarball never carrying src", () => {
    expect(pkg.files.some((entry) => /^(\.\/)?src\b|^[.*]/u.test(entry))).toBe(false);
  });
});
