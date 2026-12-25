import { chmod, mkdir, mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, it, expect, afterEach } from "vitest";
import { atomicWriteFile, canWriteFile } from "../fs-utils.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ccclub-fsu-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("canWriteFile", () => {
  it("looks at the directory the write would happen in", async () => {
    const dir = await makeTempDir();
    const store = join(dir, "store");
    await mkdir(store);
    await writeFile(join(store, "settings.json"), "{}");
    const link = join(dir, "settings.json");
    symlinkSync(join(store, "settings.json"), link);
    expect(await canWriteFile(link)).toBe(true);

    await chmod(store, 0o555);
    expect(await canWriteFile(link)).toBe(false);
    await expect(atomicWriteFile(link, "x")).rejects.toThrow();
    await chmod(store, 0o755);

    // Setup creates the directory of a file nobody has made yet.
    expect(await canWriteFile(join(dir, "new", "settings.json"))).toBe(true);
  });
});

describe("atomicWriteFile", () => {
  it("writes the content and leaves no temp file", async () => {
    const dir = await makeTempDir();
    const path = join(dir, "settings.json");
    await writeFile(path, "old");

    await atomicWriteFile(path, '{"a":1}\n');

    expect(await readFile(path, "utf-8")).toBe('{"a":1}\n');
    expect(readdirSync(dir)).toEqual(["settings.json"]);
  });

  it("writes through a symlink, also a relative one whose target is missing", async () => {
    const dir = await makeTempDir();
    const link = join(dir, "settings.json");
    symlinkSync("dotfile.json", link);

    for (const content of ["first", "second"]) {
      await atomicWriteFile(link, content);
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(await readFile(join(dir, "dotfile.json"), "utf-8")).toBe(content);
    }
    expect(readdirSync(dir).sort()).toEqual(["dotfile.json", "settings.json"]);
  });

  it("keeps the mode of the file it replaces, whatever the umask", async () => {
    const dir = await makeTempDir();
    const path = join(dir, "real.json");
    const link = join(dir, "settings.json");
    await writeFile(path, "{}");
    symlinkSync(path, link);

    for (const mode of [0o600, 0o664]) {
      await chmod(path, mode);
      await atomicWriteFile(link, "{}");
      expect(statSync(path).mode & 0o777).toBe(mode);
    }
  });

  it("rethrows on failure so callers keep their error contracts, without litter", async () => {
    const dir = await makeTempDir();
    const path = join(dir, "no-such-dir", "settings.json");

    await expect(atomicWriteFile(path, "x")).rejects.toThrow();
    expect(existsSync(join(dir, "no-such-dir"))).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("a reader never observes a truncated file across repeated writes", async () => {
    const dir = await makeTempDir();
    const path = join(dir, "settings.json");
    await atomicWriteFile(path, JSON.stringify({ i: -1 }));

    for (let i = 0; i < 25; i++) {
      await atomicWriteFile(path, JSON.stringify({ i, pad: "x".repeat(500) }));
      expect(() => JSON.parse(readFileSync(path, "utf-8"))).not.toThrow();
    }
  });
});
