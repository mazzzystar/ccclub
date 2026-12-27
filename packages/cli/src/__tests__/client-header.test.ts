import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clientHeader, setBackgroundSync, setClientCommand } from "../client-header.js";
import { refreshPricingCache } from "../pricing.js";
import { refreshRankCache } from "../statusline.js";

afterEach(() => { vi.unstubAllGlobals(); });

/** The header after the CLI was started with these arguments. */
function headerFor(...args: string[]): string {
  const program = new Command();
  program.command("rank", { isDefault: true }).option("-g, --group <code>").action(() => {});
  program.command("join").argument("[code]").option("-n, --name <name>").action(() => {});
  program.command("sync").option("-s, --silent").action(() => {});
  program.command("project").command("add").argument("<name>").action(() => {});
  program.hook("preAction", (_program, action) => setClientCommand(action));
  program.parse(args, { from: "user" });
  return clientHeader()["X-Ccclub-Client"];
}

describe("the client header", () => {
  it("names the software and the command", () => {
    const node = process.versions.node.split(".")[0];
    expect(headerFor("sync")).toMatch(
      new RegExp(`^version=\\S+; platform=${process.platform}; node=${node}; command=sync; mode=typed$`),
    );
    expect(headerFor("sync", "--silent")).toContain("command=sync; mode=background");
    expect(headerFor("sync", "-s")).toContain("command=sync; mode=background");
    expect(headerFor()).toContain("command=rank; mode=typed");
  });

  it("says the same for a background sync, which does not go through the command line", () => {
    const expected = headerFor("sync", "--silent");
    headerFor("rank");
    setBackgroundSync();
    expect(clientHeader()["X-Ccclub-Client"]).toBe(expected);
  });

  it("never repeats what was typed after the command", () => {
    expect(headerFor("-g", "ABCDEF")).toContain("command=rank;");
    expect(headerFor("project", "add", "Secret Project")).toContain("command=project;");
    for (const args of [["-g", "ABCDEF"], ["join", "ABCDEF", "--name", "Ann"], ["project", "add", "Secret Project"], ["ABCDEF"]]) {
      expect(headerFor(...args)).not.toMatch(/ABCDEF|Ann|Secret/);
    }
  });

  it("goes out with the requests a sync makes on the side", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ccclub-header-"));
    const fetchMock = vi.fn(async (_url: string, _init: { headers: Record<string, string> }) => new Response("{}", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);
    const expected = headerFor("sync", "--silent");
    await refreshPricingCache("https://ccclub.test", join(dir, "pricing.json"));
    await refreshRankCache({ apiUrl: "https://ccclub.test", userId: "u", groups: ["ABCDEF"] }, join(dir, "rank.json"));
    expect(fetchMock.mock.calls.map(([, init]) => init.headers["X-Ccclub-Client"])).toEqual([expected, expected]);
    await rm(dir, { recursive: true, force: true });
  });

  // Read from the source, so that a request added later cannot forget the
  // header, or hand it to Anthropic, Cursor or npm.
  it("is on every request to the ccclub API and on no other", async () => {
    const root = join(import.meta.dirname, "..");
    const files = (await readdir(root, { recursive: true })).filter((file) => file.endsWith(".ts") && !file.includes("__tests__"));
    let ours = 0;
    let others = 0;
    for (const file of files) {
      const source = await readFile(join(root, file), "utf-8");
      for (const call of source.matchAll(/\bfetch\([\s\S]*?AbortSignal\.timeout/g)) {
        const request = call[0];
        if (/^fetch\(\s*`\$\{(config\.)?apiUrl\}\//.test(request)) {
          ours++;
          // pricing.ts builds its headers above the call.
          const sent = /headers,/.test(request) ? source : request;
          expect(sent, `${file}: ${request}`).toContain("clientHeader()");
        } else {
          others++;
          expect(request, file).not.toContain("clientHeader");
        }
      }
      if (/\bfetch\(/.test(source) && !source.includes("apiUrl}/")) expect(source, file).not.toContain("clientHeader");
    }
    expect(ours).toBeGreaterThanOrEqual(18);
    expect(others).toBeGreaterThanOrEqual(3);
  });
});
