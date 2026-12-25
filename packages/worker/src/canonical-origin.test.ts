import { describe, expect, it } from "vitest";
import worker from "./index.js";
import type { Env } from "./types.js";

const env = {
  KV: { async get() { return null; }, async put() {} } as unknown as KVNamespace,
} as Env;

async function request(url: string, init?: RequestInit): Promise<Response> {
  return await worker.fetch(new Request(url, init), env, {} as ExecutionContext);
}

describe("pages have one address", () => {
  const moved: [string, string][] = [
    ["http://ccclub.dev/", "https://ccclub.dev/"],
    ["http://ccclub.dev:8080/guides", "https://ccclub.dev/guides"],
    ["https://ccclub.dev:8443/codex-usage", "https://ccclub.dev/codex-usage"],
    ["http://ccclub.dev/llms.txt", "https://ccclub.dev/llms.txt"],
    ["http://ccclub.dev/g/global?period=weekly&tz=480", "https://ccclub.dev/g/global?period=weekly&tz=480"],
    // A path that looks like a host must not turn into one.
    ["http://ccclub.dev//example.com/", "https://ccclub.dev//example.com/"],
  ];
  for (const [from, to] of moved) {
    it(`${from} moves to ${to}`, async () => {
      for (const method of ["GET", "HEAD"]) {
        const res = await request(from, { method });
        expect(res.status).toBe(301);
        expect(res.headers.get("Location")).toBe(to);
      }
    });
  }

  it("serves the canonical address without a redirect", async () => {
    expect((await request("https://ccclub.dev/guides")).status).toBe(200);
  });

  it("does not loop when TLS ended before the Worker", async () => {
    const res = await request("http://ccclub.dev/guides", {
      headers: { "CF-Visitor": '{"scheme":"https"}' },
    });
    expect(res.status).toBe(200);
  });

  it("never redirects the API, whatever the scheme, port or method", async () => {
    for (const origin of ["http://ccclub.dev", "https://ccclub.dev:8443"]) {
      expect((await request(`${origin}/api/health`)).status).toBe(200);
      const post = await request(`${origin}/api/sync`, { method: "POST", body: "{}" });
      expect(post.status).toBe(401);
    }
  });

  it("leaves local development and other hosts alone", async () => {
    for (const origin of ["http://localhost:8787", "http://127.0.0.1:8787", "http://ccclub.example.workers.dev"]) {
      expect((await request(`${origin}/guides`)).status).toBe(200);
    }
  });
});
