import { afterEach, describe, expect, it, vi } from "vitest";
import type { GroupRecord, UsageBlock } from "@ccclub/shared";
import type { Env } from "./types.js";
import { dashboardRoute } from "./dashboard.js";
import { rankRoutes } from "./routes/rankings.js";

const executionCtx = {
  waitUntil() {},
  passThroughOnException() {},
} as unknown as ExecutionContext;

const ids = ["user-1", "user-2", "user-3"];
const group: GroupRecord = {
  name: "Test club",
  code: "ABCDEF",
  createdBy: "user-1",
  createdAt: "2026-07-24T00:00:00.000Z",
  members: ids.map((userId) => ({ userId, displayName: userId, avatar: "", joinedAt: "2026-07-24T00:00:00.000Z" })),
};

/**
 * Members' histories arrive a few milliseconds apart, and each one notes when
 * its blocks are first looked at, so a test can see whether a history was
 * reduced on arrival or parked in memory until the last one came in.
 */
function staggeredEnv(): { env: Env; events: string[] } {
  const events: string[] = [];
  const values: Record<string, unknown> = {
    "group:ABCDEF": group,
    public_users: ids,
    ...Object.fromEntries(ids.map((id) => [`user_groups:${id}`, ["ABCDEF"]])),
  };
  const read = async (key: string) => {
    if (!key.startsWith("usage:")) return values[key] ?? null;
    const id = key.slice("usage:".length);
    await new Promise((resolve) => setTimeout(resolve, 5 * (ids.indexOf(id) + 1)));
    events.push(`arrived ${id}`);
    let seen = false;
    return {
      get blocks(): UsageBlock[] {
        if (!seen) events.push(`reduced ${id}`);
        seen = true;
        return [];
      },
      lastSync: "",
    };
  };
  const KV = {
    get: read,
    async getWithMetadata(key: string) {
      return { value: await read(key), metadata: null };
    },
    async put() {},
  } as unknown as KVNamespace;
  return { env: { KV }, events };
}

describe("a recompute holds one member's history at a time", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["the group board", rankRoutes, "/rank/ABCDEF"],
    ["the global board", rankRoutes, "/rank/global"],
    ["the 30-day activity chart", rankRoutes, "/activity/ABCDEF?range=30d"],
    ["the group OG image", dashboardRoute, "/g/ABCDEF/og.png"],
  ])("for %s", async (_label, route, path) => {
    // The OG image cannot be rasterized under node; only its reads matter here.
    vi.stubGlobal("caches", { default: { match: async () => undefined, put: async () => {} } });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { env, events } = staggeredEnv();

    await route.request(path, {}, env, executionCtx);

    expect(events).toEqual(ids.flatMap((id) => [`arrived ${id}`, `reduced ${id}`]));
  });
});
