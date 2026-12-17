import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PRICING_SNAPSHOT,
  isCurrentPricingTable,
  parsePricingTable,
  projectLegacyPricingTable,
} from "@ccclub/shared";
import type { PricingTable } from "@ccclub/shared";
import type { Env } from "../types.js";
import { refreshPricingTable } from "../pricing-refresh.js";
import { LEGACY_PRICING_KV_KEY, PRICING_KV_KEY, pricingRoutes } from "./pricing.js";

function testEnv(initial: Record<string, unknown> = {}) {
  const values = new Map(Object.entries(initial).map(([key, value]) => [key, JSON.stringify(value)]));
  const gets: string[] = [];
  const puts: string[] = [];
  const KV = {
    async get(key: string, type?: string) {
      gets.push(key);
      const value = values.get(key) ?? null;
      return type === "json" && value != null ? JSON.parse(value) : value;
    },
    async put(key: string, value: string) {
      puts.push(key);
      values.set(key, value);
    },
  };
  return { env: { KV } as unknown as Env, values, gets, puts };
}

const PUBLISHED: PricingTable = {
  version: "v4-2-0badf00d",
  updatedAt: "2026-12-17T02:41:00.000Z",
  source: "litellm",
  models: {
    "gpt-6.3-astra": { input: 8, output: 40, cacheCreation: 10, cacheRead: 0.4, fastMultiplier: 2, flexMultiplier: 0.5 },
    "claude-opus-5-5": { input: 4, output: 20, cacheCreation: 5, cacheRead: 0.2, cacheCreation1h: 8 },
  },
};

afterEach(() => vi.unstubAllGlobals());

describe("GET /api/pricing", () => {
  it("serves the current schema to a client that asks for it", async () => {
    const { env } = testEnv({ [PRICING_KV_KEY]: PUBLISHED });
    const res = await pricingRoutes.request("/pricing?schema=4", {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("ETag")).toBe('"v4-2-0badf00d"');
    expect(await res.json()).toEqual(PUBLISHED);
  });

  it("serves a schema-3 projection to a client that names no schema", async () => {
    // Pinned background syncs of older CLIs: they predate the parameter and
    // throw away any table whose version is not v3-….
    const { env } = testEnv({ [PRICING_KV_KEY]: PUBLISHED });
    const res = await pricingRoutes.request("/pricing", {}, env);
    const table = parsePricingTable(await res.json());

    expect(table?.version).toMatch(/^v3-2-[0-9a-f]{8}$/);
    expect(res.headers.get("ETag")).toBe(`"${table?.version}"`);
    expect(isCurrentPricingTable(table!)).toBe(false);
    // Same prices, in the fields a schema-3 client reads.
    expect(table?.models["gpt-6.3-astra"]).toMatchObject({ input: 8, output: 40, fastMultiplier: 2 });
    expect(table?.models["gpt-6.3-astra"]).not.toHaveProperty("flexMultiplier");
    expect(table).toEqual(projectLegacyPricingTable(PUBLISHED));
  });

  it("treats an unknown or older schema number as legacy", async () => {
    const { env } = testEnv({ [PRICING_KV_KEY]: PUBLISHED });
    for (const query of ["?schema=3", "?schema=99", "?schema=abc"]) {
      const table = (await (await pricingRoutes.request(`/pricing${query}`, {}, env)).json()) as PricingTable;
      expect(table.version, query).toMatch(/^v3-/);
    }
  });

  it("answers 304 when the client already holds the table, per schema", async () => {
    const { env } = testEnv({ [PRICING_KV_KEY]: PUBLISHED });
    const current = await pricingRoutes.request("/pricing?schema=4", { headers: { "If-None-Match": '"v4-2-0badf00d"' } }, env);
    expect(current.status).toBe(304);
    expect(current.headers.get("ETag")).toBe('"v4-2-0badf00d"');

    const legacyVersion = projectLegacyPricingTable(PUBLISHED).version;
    const legacy = await pricingRoutes.request("/pricing", { headers: { "If-None-Match": `"${legacyVersion}"` } }, env);
    expect(legacy.status).toBe(304);
    // The other schema's ETag is a different table: no 304.
    const crossed = await pricingRoutes.request("/pricing", { headers: { "If-None-Match": '"v4-2-0badf00d"' } }, env);
    expect(crossed.status).toBe(200);
  });

  it("falls back to the bundled snapshot when KV holds nothing usable", async () => {
    // Nothing yet, or only the key an older build of this Worker wrote.
    for (const initial of [{}, { [LEGACY_PRICING_KV_KEY]: projectLegacyPricingTable(PUBLISHED) }, { [PRICING_KV_KEY]: { nope: true } }]) {
      const { env } = testEnv(initial);
      const table = (await (await pricingRoutes.request("/pricing?schema=4", {}, env)).json()) as PricingTable;
      expect(table.version).toBe(PRICING_SNAPSHOT.version);
    }
  });

  it("reads KV once per schema while the edge copy is fresh", async () => {
    const stored = new Map<string, Response>();
    vi.stubGlobal("caches", {
      default: {
        match: async (request: Request) => stored.get(request.url)?.clone(),
        put: async (request: Request, response: Response) => { stored.set(request.url, response); },
      },
    });
    const { env, gets } = testEnv({ [PRICING_KV_KEY]: PUBLISHED });

    await pricingRoutes.request("/pricing?schema=4", {}, env);
    await pricingRoutes.request("/pricing?schema=4", {}, env);
    const revalidated = await pricingRoutes.request("/pricing?schema=4&whatever=1", { headers: { "If-None-Match": '"v4-2-0badf00d"' } }, env);
    expect(revalidated.status).toBe(304);
    expect(gets).toEqual([PRICING_KV_KEY]);

    const legacy = await pricingRoutes.request("/pricing", {}, env);
    await pricingRoutes.request("/pricing?schema=3", {}, env);
    expect(((await legacy.json()) as PricingTable).version).toMatch(/^v3-/);
    expect(gets).toEqual([PRICING_KV_KEY, PRICING_KV_KEY]);
  });
});

describe("refreshPricingTable", () => {
  const FEED = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [
    `gpt-test-${i}`,
    { mode: "chat", litellm_provider: "openai", input_cost_per_token: (i + 1) * 1e-7, output_cost_per_token: (i + 1) * 1e-6 },
  ]));

  function stubFeed(feed: unknown): void {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(feed)));
  }

  it("publishes the table for current clients and its projection for a rolled-back Worker", async () => {
    stubFeed(FEED);
    const { env, values, puts } = testEnv();

    await refreshPricingTable(env);

    expect(puts.sort()).toEqual([LEGACY_PRICING_KV_KEY, PRICING_KV_KEY].sort());
    const current = parsePricingTable(JSON.parse(values.get(PRICING_KV_KEY)!))!;
    const legacy = parsePricingTable(JSON.parse(values.get(LEGACY_PRICING_KV_KEY)!))!;
    expect(isCurrentPricingTable(current)).toBe(true);
    expect(legacy.version).toMatch(/^v3-60-/);
    expect(legacy).toEqual(projectLegacyPricingTable(current));
  });

  it("writes nothing on a day the feed did not change", async () => {
    stubFeed(FEED);
    const { env, puts } = testEnv();
    await refreshPricingTable(env);
    puts.length = 0;

    await refreshPricingTable(env);
    expect(puts).toEqual([]);
  });

  it("keeps the published table when the feed comes back truncated", async () => {
    stubFeed({ "gpt-only-one": { mode: "chat", input_cost_per_token: 1e-6, output_cost_per_token: 1e-6 } });
    const { env, puts } = testEnv({ [PRICING_KV_KEY]: PUBLISHED });
    await refreshPricingTable(env);
    expect(puts).toEqual([]);
  });
});
