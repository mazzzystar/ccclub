import { Hono } from "hono";
import {
  PRICING_SNAPSHOT,
  PRICING_TABLE_SCHEMA_VERSION,
  isCurrentPricingTable,
  parsePricingTable,
  projectLegacyPricingTable,
} from "@ccclub/shared";
import type { PricingTable } from "@ccclub/shared";
import type { Env } from "../types.js";

/** KV key holding the latest table published by the daily refresh cron. */
export const PRICING_KV_KEY = `pricing:v${PRICING_TABLE_SCHEMA_VERSION}`;

/**
 * Where schema-3 builds of this Worker kept their table. The refresh cron
 * still writes the schema-3 projection here, so rolling the Worker back to
 * such a build finds a table it can read instead of falling to its snapshot.
 */
export const LEGACY_PRICING_KV_KEY = "pricing:current";

/** The table rarely changes more than once a day; an hour at the edge is plenty. */
const EDGE_TTL_SECONDS = 3600;

const app = new Hono<{ Bindings: Env }>();

async function loadActivePricingTable(env: Env): Promise<PricingTable> {
  const stored = await env.KV.get(PRICING_KV_KEY, "json");
  const parsed = stored != null ? parsePricingTable(stored) : null;
  // The bundled snapshot serves until the first cron run, and again if the
  // KV copy is ever unreadable or belongs to another table schema.
  return parsed != null && isCurrentPricingTable(parsed) ? parsed : PRICING_SNAPSHOT;
}

function edgeCache(): Cache | null {
  // Absent under vitest/node, and in any runtime without the Cache API.
  return (globalThis as { caches?: CacheStorage }).caches?.default ?? null;
}

// GET /api/pricing — compact model price table for CLI cost calculation.
// Clients revalidate with If-None-Match so an unchanged table costs one 304.
//
// `?schema=N` names the table shape the caller was built for. Background
// syncs are pinned to the exact CLI version that installed them and can stay
// on it for months; those builds accept only the schema they know, so a
// request that names none (they predate the parameter) or an older one gets
// the current prices projected into schema 3 rather than a table it would
// throw away.
app.get("/pricing", async (c) => {
  const current = c.req.query("schema") === String(PRICING_TABLE_SCHEMA_VERSION);
  const schema = current ? PRICING_TABLE_SCHEMA_VERSION : "legacy";

  // One KV read an hour per colo instead of one per request. Keyed on the
  // schema only, so stray query parameters cannot fan the cache out.
  const cache = edgeCache();
  const cacheKey = new Request(`${new URL(c.req.url).origin}/api/pricing?schema=${schema}`);
  let response = await cache?.match(cacheKey);

  if (response == null) {
    const active = await loadActivePricingTable(c.env);
    const table = current ? active : projectLegacyPricingTable(active);
    response = Response.json(table, {
      headers: {
        ETag: `"${table.version}"`,
        "Cache-Control": `public, max-age=${EDGE_TTL_SECONDS}`,
      },
    });
    if (cache != null) {
      const put = cache.put(cacheKey, response.clone()).catch(() => {
        // A full or unavailable cache is not worth failing a request over.
      });
      try {
        c.executionCtx.waitUntil(put);
      } catch {
        await put; // no execution context (direct fetch in tests)
      }
    }
  }

  const etag = response.headers.get("ETag");
  if (etag != null && c.req.header("If-None-Match") === etag) {
    return new Response(null, {
      status: 304,
      headers: { ETag: etag, "Cache-Control": `public, max-age=${EDGE_TTL_SECONDS}` },
    });
  }
  return response;
});

export { app as pricingRoutes };
