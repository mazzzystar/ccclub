import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const home = vi.hoisted(() => ({ path: "" }));
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, homedir: () => home.path };
});

const { backgroundCommand, getRuntimeDir, installRuntime, isRuntimeReady, pruneRuntimes, uninstallRuntime } =
  await import("../runtime.js");
const { getCurrentVersion } = await import("../version.js");

// These start real shells, which takes its time on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const packageDir = fileURLToPath(new URL("../..", import.meta.url));
const launcher = join(packageDir, "scripts", "sync.sh");
const VERSION = getCurrentVersion();

let source: { bundle: string; launcher: string };

function write(path: string, content: string, mode = 0o644): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  chmodSync(path, mode);
  return path;
}

beforeEach(() => {
  home.path = mkdtempSync(join(tmpdir(), "ccclub-runtime-"));
  source = { bundle: write(join(home.path, "package", "sync-cli.js"), "// bundle\n"), launcher };
});

afterEach(() => {
  rmSync(home.path, { recursive: true, force: true });
});

describe("installRuntime", () => {
  it("copies the bundle, the launcher and the path of this Node, for the user only", async () => {
    expect(isRuntimeReady()).toBe(false);
    expect(await installRuntime(source)).toBe(true);

    const dir = getRuntimeDir();
    expect(readdirSync(dir).sort()).toEqual(["ccclub.mjs", "node-path", "sync.sh"]);
    expect(readFileSync(join(dir, "ccclub.mjs"), "utf-8")).toBe("// bundle\n");
    expect(statSync(readFileSync(join(dir, "node-path"), "utf-8").trim()).isFile()).toBe(true);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    for (const name of readdirSync(dir)) expect(statSync(join(dir, name)).mode & 0o777, name).toBe(0o600);
    expect(isRuntimeReady()).toBe(true);
  });

  it("writes only what changed, and repairs a damaged copy", async () => {
    await installRuntime(source);
    const bundle = join(getRuntimeDir(), "ccclub.mjs");
    const inode = statSync(bundle).ino;
    await installRuntime(source);
    expect(statSync(bundle).ino).toBe(inode);

    writeFileSync(bundle, "// bun");
    await installRuntime(source);
    expect(readFileSync(bundle, "utf-8")).toBe("// bundle\n");
  });

  it("only records the Node when it runs from the copy itself", async () => {
    expect(await installRuntime(null)).toBe(false);
    expect(existsSync(join(home.path, ".ccclub"))).toBe(false);

    await installRuntime(source);
    const nodePath = join(getRuntimeDir(), "node-path");
    writeFileSync(nodePath, "/gone/node\n");
    expect(isRuntimeReady()).toBe(false);
    expect(await installRuntime(null)).toBe(true);
    expect(isRuntimeReady()).toBe(true);
  });

  it("survives two installs at once, as init does them", async () => {
    expect(await Promise.all([installRuntime(source), installRuntime(source)])).toEqual([true, true]);
    expect(readdirSync(getRuntimeDir()).sort()).toEqual(["ccclub.mjs", "node-path", "sync.sh"]);
  });

  it("reports failure instead of throwing, so the entrypoints go through npx", async () => {
    write(join(home.path, ".ccclub", "runtime"), "in the way");
    expect(await installRuntime(source)).toBe(false);
  });

  it("does not outlive its version, or an uninstall", async () => {
    await installRuntime(source);
    const root = dirname(getRuntimeDir());
    mkdirSync(join(root, "0.0.0"));
    mkdirSync(join(root, "99.0.0"));

    await pruneRuntimes();
    expect(readdirSync(root).sort()).toEqual([VERSION, "99.0.0"].sort());
    await pruneRuntimes({ force: true });
    expect(readdirSync(root)).toEqual([VERSION]);
    await uninstallRuntime();
    expect(existsSync(root)).toBe(false);
  });
});

describe.skipIf(process.platform === "win32")("sync.sh", () => {
  const FAKE_NODE = `#!/bin/sh\n[ "$1" = -e ] && exit 0\necho "$0 $*"\n`;
  let dir: string;
  let node: string;

  beforeEach(() => {
    dir = getRuntimeDir();
    write(join(dir, "ccclub.mjs"), "");
    cpSync(launcher, join(dir, "sync.sh"));
    node = write(join(home.path, "node", "bin", "node"), FAKE_NODE, 0o755);
    write(join(dir, "node-path"), `${node}\n`);
    write(join(home.path, "bin", "npx"), `#!/bin/sh\necho "npx $*"\n`, 0o755);
  });

  /** The command as the hook and the LaunchAgent run it. */
  function run(path = `${join(home.path, "bin")}:/usr/bin:/bin`): { out: string; status: number | null } {
    const result = spawnSync("/bin/sh", ["-c", backgroundCommand(VERSION)], { env: { HOME: home.path, PATH: path }, encoding: "utf-8" });
    return { out: result.stdout.trim(), status: result.status };
  }
  const stamp = (value: string) => write(join(home.path, ".ccclub", "last-sync-time"), value);
  const direct = () => `${node} ${join(dir, "ccclub.mjs")}`;
  const npx = `npx --yes ccclub@${VERSION} sync --silent`;

  it("starts the bundle with the recorded Node, and nothing else", () => {
    expect(run()).toEqual({ out: direct(), status: 0 });
  });

  it("does not start Node inside the five-minute window", () => {
    stamp(String(Date.now() - 60_000));
    expect(run()).toEqual({ out: "", status: 0 });
    stamp(String(Date.now() - 301_000));
    expect(run().out).toBe(direct());
  });

  it("syncs whenever the stamp is not a time in the past", () => {
    // 0 is what a failed sync leaves, so that the next one retries at once.
    for (const value of ["0", "", "garbage", "-5", "0123456789012", "99999999999999999999", String(Date.now() + 3_600_000)]) {
      stamp(value);
      expect(run(), value).toEqual({ out: direct(), status: 0 });
    }
  });

  it("falls back to npx when the copy is missing or cannot run", () => {
    write(node, "#!/bin/sh\nexit 1\n", 0o755);
    expect(run().out).toBe(npx);
    rmSync(join(dir, "ccclub.mjs"));
    expect(run().out).toBe(npx);
    rmSync(dir, { recursive: true });
    expect(run().out).toBe(npx);
  });

  it("finds the next Node once the recorded one is gone", () => {
    rmSync(node);
    const moved = write(join(home.path, "other", "node"), FAKE_NODE, 0o755);
    expect(run(`${dirname(moved)}:/usr/bin:/bin`).out).toBe(`${moved} ${join(dir, "ccclub.mjs")}`);
  });

  it.skipIf(existsSync("/usr/bin/node"))("finds one that is on no PATH, skipping any that is too old", () => {
    rmSync(node);
    // This machine may well have a Node in one of the fixed places.
    write(join(dir, "sync.sh"), readFileSync(launcher, "utf-8").replace(/\/(opt\/homebrew|usr\/local)\/bin\/node/gu, "/nowhere/node"));
    const versions = join(home.path, ".nvm", "versions", "node");
    write(join(versions, "v16.0.0", "bin", "node"), "#!/bin/sh\nexit 1\n", 0o755);
    const next = write(join(versions, "v24.0.0", "bin", "node"), FAKE_NODE, 0o755);
    expect(run().out).toBe(`${next} ${join(dir, "ccclub.mjs")}`);

    rmSync(versions, { recursive: true });
    expect(run().out).toBe(npx);
  });
});

describe("the postinstall mirror", () => {
  it("leaves the same files as installRuntime", async () => {
    // Built by hand: the real dist/ may not exist when the tests run.
    const installed = join(home.path, "node_modules", "ccclub");
    cpSync(join(packageDir, "scripts"), join(installed, "scripts"), { recursive: true });
    cpSync(join(packageDir, "package.json"), join(installed, "package.json"));
    write(join(installed, "dist", "sync-cli.js"), "// bundle\n");
    write(join(home.path, ".ccclub", "config.json"), "{}");
    mkdirSync(join(home.path, ".ccclub", "runtime", "0.0.0"), { recursive: true });
    const read = () => readdirSync(getRuntimeDir()).sort().map((name) => [name, readFileSync(join(getRuntimeDir(), name), "utf-8")]);

    execFileSync(process.execPath, [join(installed, "scripts", "postinstall.cjs")], { env: { HOME: home.path, PATH: "" } });
    const mirrored = read();
    expect(readdirSync(dirname(getRuntimeDir()))).toEqual([VERSION]);
    expect(statSync(getRuntimeDir()).mode & 0o777).toBe(0o700);

    rmSync(dirname(getRuntimeDir()), { recursive: true });
    await installRuntime(source);
    expect(mirrored).toEqual(read());
  });
});
