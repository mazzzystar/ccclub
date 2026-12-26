import { afterEach, describe, it, expect, vi } from "vitest";
import { aggregateDays, localDayKey, activityOgSvg, cumulativeSeries, gridTicks } from "./activity-core.js";
import { computeActivityStats as computeStats } from "@ccclub/shared";
import type { UsageBlock } from "@ccclub/shared";
import type { Env } from "./types.js";
import { OPEN_CLUB_CODE } from "./open-club.js";
import { userActivityRoute } from "./user-activity.js";

function block(blockStart: string, totalTokens: number, extra: Partial<UsageBlock> = {}): UsageBlock {
  return {
    blockStart,
    blockEnd: blockStart,
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    totalTokens,
    costUSD: extra.costUSD ?? 1,
    models: [],
    entryCount: 1,
    ...extra,
  };
}

describe("localDayKey / aggregateDays", () => {
  it("assigns a block to the viewer-local day, not the UTC day", () => {
    // 2026-08-17 23:30 UTC is already Aug 18 in UTC+8 (tz=480).
    const ms = Date.parse("2026-08-17T23:30:00Z");
    expect(localDayKey(ms, 0)).toBe("2026-08-17");
    expect(localDayKey(ms, 480)).toBe("2026-08-18");
    expect(localDayKey(ms, -480)).toBe("2026-08-17");
  });

  it("sums tokens, cost, and chats per day and skips non-ranked sources", () => {
    const days = aggregateDays([
      block("2026-08-17T01:00:00Z", 100, { chatCount: 2 }),
      block("2026-08-17T09:00:00Z", 50, { chatCount: 1 }),
      block("2026-08-18T01:00:00Z", 7),
      block("2026-08-18T02:00:00Z", 999, { source: "openclaw" as UsageBlock["source"] }),
    ], 0);

    expect(days.get("2026-08-17")).toMatchObject({ tokens: 150, chats: 3 });
    expect(days.get("2026-08-18")).toMatchObject({ tokens: 7 });
    expect(days.size).toBe(2);
  });
});

describe("computeStats", () => {
  const mk = (entries: Array<[string, number]>) =>
    new Map(entries.map(([d, tokens]) => [d, { d, tokens, cost: 0, chats: 0 }]));

  it("computes totals, peak day, and active days", () => {
    const s = computeStats(mk([["2026-08-01", 10], ["2026-08-02", 30], ["2026-08-05", 20]]), "2026-08-18");
    expect(s.totalTokens).toBe(60);
    expect(s.peakDay).toBe("2026-08-02");
    expect(s.peakDayTokens).toBe(30);
    expect(s.activeDays).toBe(3);
  });

  it("finds the longest streak across gaps", () => {
    const s = computeStats(mk([
      ["2026-08-01", 1], ["2026-08-02", 1], ["2026-08-03", 1], // 3
      ["2026-08-10", 1], ["2026-08-11", 1],                     // 2
    ]), "2026-08-18");
    expect(s.longestStreak).toBe(3);
    expect(s.currentStreak).toBe(0); // last activity a week ago
  });

  it("counts the current streak when it ends today", () => {
    const s = computeStats(mk([["2026-08-16", 1], ["2026-08-17", 1], ["2026-08-18", 1]]), "2026-08-18");
    expect(s.currentStreak).toBe(3);
    expect(s.longestStreak).toBe(3);
  });

  it("keeps the streak alive when today has no activity yet", () => {
    const s = computeStats(mk([["2026-08-16", 1], ["2026-08-17", 1]]), "2026-08-18");
    expect(s.currentStreak).toBe(2);
  });

  it("handles the empty and single-day cases", () => {
    expect(computeStats(mk([]), "2026-08-18").currentStreak).toBe(0);
    expect(computeStats(mk([]), "2026-08-18").peakDay).toBeNull();
    const one = computeStats(mk([["2026-08-18", 5]]), "2026-08-18");
    expect(one.currentStreak).toBe(1);
    expect(one.longestStreak).toBe(1);
  });
});

// These two ship to the browser as serialized source (see activity-core.ts),
// so this is the only place they get exercised.
describe("cumulativeSeries", () => {
  const day = (d: string, tokens: number) => ({ d, tokens });

  it("carries the running total across idle days", () => {
    const pts = cumulativeSeries([day("2026-08-01", 10), day("2026-08-04", 5)], "2026-08-05", 0);
    expect(pts.map((p) => `${p.d}:${p.v}`)).toEqual([
      "2026-08-01:10", "2026-08-02:10", "2026-08-03:10", "2026-08-04:15", "2026-08-05:15",
    ]);
  });

  it("never goes backwards, whatever order the days arrive in", () => {
    const pts = cumulativeSeries([day("2026-08-04", 5), day("2026-08-01", 10), day("2026-08-02", 1)], "2026-08-04", 0);
    expect(pts.map((p) => p.v)).toEqual([10, 11, 11, 16]);
  });

  it("skips a user with fewer than two active days", () => {
    expect(cumulativeSeries([day("2026-08-01", 10)], "2026-08-05", 0)).toEqual([]);
    expect(cumulativeSeries([day("2026-08-01", 0), day("2026-08-02", 0)], "2026-08-05", 0)).toEqual([]);
    expect(cumulativeSeries([], "2026-08-05", 0)).toEqual([]);
  });

  it("ends on the all-time total when seeded with the days it wasn't given", () => {
    // What the page does: the API sends a window, the stats cover all time.
    const windowed = [day("2026-08-01", 10), day("2026-08-02", 5)];
    const allTime = 400;
    const carry = allTime - windowed.reduce((sum, d) => sum + d.tokens, 0);
    const pts = cumulativeSeries(windowed, "2026-08-02", carry);
    expect(pts[pts.length - 1].v).toBe(allTime);
    expect(pts[0].v).toBe(395);
  });

  it("ignores a negative seed and malformed days", () => {
    const junk = [null, { tokens: 5 }, { d: 7, tokens: 5 }, day("2026-08-01", 10), day("2026-08-02", 5)];
    const pts = cumulativeSeries(junk as Array<{ d: string; tokens: number }>, "2026-08-02", -7);
    expect(pts.map((p) => p.v)).toEqual([10, 15]);
  });

  it("adds string token counts instead of concatenating them", () => {
    const wire = [{ d: "2026-08-01", tokens: "5" }, { d: "2026-08-03", tokens: "7" }];
    const pts = cumulativeSeries(wire as unknown as Array<{ d: string; tokens: number }>, "2026-08-03", 0);
    expect(pts.map((p) => p.v)).toEqual([5, 5, 12]);
  });

  it("drops the oldest days, not the newest, when the span outruns the cap", () => {
    const start = Date.parse("2024-01-01T00:00:00Z");
    // Only the last 800 days are drawn; days 0 and 100 fall outside it.
    const days = [0, 100, 900, 1000].map((n) => day(new Date(start + n * 86_400_000).toISOString().slice(0, 10), 10));
    const today = days[days.length - 1].d;
    const pts = cumulativeSeries(days, today, 0);
    expect(pts.length).toBe(800);
    expect(pts[pts.length - 1].d).toBe(today);
    // Everything that fell off the front is still in the total.
    expect(pts[pts.length - 1].v).toBe(40);
    expect(pts[0].v).toBe(20);
  });

  it("returns nothing for dates it can't make sense of", () => {
    expect(cumulativeSeries([day("2026-08-01", 1), day("2026-08-02", 1)], "nonsense", 0)).toEqual([]);
    expect(cumulativeSeries([day("2026-08-08", 1), day("2026-08-09", 1)], "2026-08-01", 0)).toEqual([]);
  });

  it("steps one calendar day at a time across a DST boundary", () => {
    // US DST ends 2026-11-01; the series is UTC-keyed and shouldn't stutter.
    const pts = cumulativeSeries([day("2026-10-30", 1), day("2026-11-03", 1)], "2026-11-03", 0);
    expect(pts.map((p) => p.d)).toEqual([
      "2026-10-30", "2026-10-31", "2026-11-01", "2026-11-02", "2026-11-03",
    ]);
  });
});

describe("gridTicks", () => {
  it("keeps 2 to 4 gridlines across every realistic total", () => {
    for (let exp = 3; exp <= 13; exp++) {
      for (const mantissa of [1, 1.3, 2, 2.5, 3, 4, 4.2, 5, 6.7, 8, 9.9]) {
        const total = Math.round(mantissa * 10 ** exp);
        const top = total * 1.08; // the headroom the chart draws with
        const ticks = gridTicks(top);
        expect(ticks.length, `total ${total}`).toBeGreaterThanOrEqual(2);
        expect(ticks.length, `total ${total}`).toBeLessThanOrEqual(4);
        expect(ticks[0]).toBe(0);
        expect(ticks[ticks.length - 1]).toBeLessThanOrEqual(top);
        // The top gridline has to be a useful reference, not a floor-hugger.
        expect(ticks[ticks.length - 1]).toBeGreaterThan(top / 2);
      }
    }
  });

  it("spaces ticks evenly on a 1, 2 or 5 step", () => {
    expect(gridTicks(1.24e9 * 1.08)).toEqual([0, 5e8, 1e9]);
    expect(gridTicks(4.2e9 * 1.08)).toEqual([0, 2e9, 4e9]);
    expect(gridTicks(300 * 1.08)).toEqual([0, 100, 200, 300]);
  });

  it("gives up rather than loop on a degenerate range", () => {
    expect(gridTicks(0)).toEqual([]);
    expect(gridTicks(-5)).toEqual([]);
  });
});

describe("activityOgSvg", () => {
  const base = {
    name: "jessy",
    avatarDataUri: null,
    avatarColor: "#4a8aaa",
    todayKey: "2026-08-18",
  };
  const stats = computeStats(new Map([["2026-08-18", { d: "2026-08-18", tokens: 5_000_000_000, cost: 0, chats: 0 }]]), "2026-08-18");

  it("renders the name, stats, and a full year of cells", () => {
    const svg = activityOgSvg({ ...base, stats, tokensByDay: new Map([["2026-08-18", 5_000_000_000]]) });
    expect(svg).toContain("jessy");
    expect(svg).toContain("5.0B");
    // 53 weeks × 7 days minus 4 future days (2026-08-18 is a Tuesday).
    expect((svg.match(/<rect x=/g) ?? []).length).toBe(371 - 4);
    // A 5B day hits the brightest purple.
    expect(svg).toContain("#a97fff");
  });

  it("falls back to an initial circle without an avatar", () => {
    const svg = activityOgSvg({ ...base, stats, tokensByDay: new Map() });
    expect(svg).toContain('fill="#4a8aaa"');
    expect(svg).toContain(">J</text>");
    expect(svg).not.toContain("<image");
  });
});

const PRIVATE_ID = "aaaaaaaaaaaaaaaa";
const PUBLIC_ID = "bbbbbbbbbbbbbbbb";
const JOINED = "2026-08-01T00:00:00.000Z";

/** One private and one public member of ABCDEF, and a group neither is in. */
function profileEnv() {
  const member = (userId: string, displayName: string, slug: string) =>
    ({ userId, displayName, slug, avatar: "", joinedAt: JOINED });
  const group = (code: string, members: unknown[]) =>
    ({ name: "Test Club", code, createdBy: PRIVATE_ID, createdAt: JOINED, members });
  const usage = { lastSync: JOINED, blocks: [block("2026-08-17T01:00:00Z", 100)] };
  const values = new Map<string, unknown>(Object.entries({
    public_users: [PUBLIC_ID],
    "slug:pat": PRIVATE_ID,
    "slug:olive": PUBLIC_ID,
    [`user_groups:${PRIVATE_ID}`]: ["ABCDEF"],
    [`user_groups:${PUBLIC_ID}`]: ["ABCDEF"],
    [`usage:${PRIVATE_ID}`]: usage,
    [`usage:${PUBLIC_ID}`]: usage,
    "group:ABCDEF": group("ABCDEF", [member(PRIVATE_ID, "Pat", "pat"), member(PUBLIC_ID, "Olive", "olive")]),
    "group:QQQQQQ": group("QQQQQQ", [member("cccccccccccccccc", "Stranger", "stranger")]),
  }));
  const reads: string[] = [];
  const KV = {
    async get(key: string) {
      reads.push(key);
      return values.get(key) ?? null;
    },
  } as unknown as KVNamespace;
  return { env: { KV } as Env, values, reads };
}

/** Everything a client can tell two responses apart by. */
async function seen(res: Response) {
  return { status: res.status, headers: [...res.headers], body: await res.text() };
}

describe("who can open a profile", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const executionCtx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
  const get = (path: string, env: Env) => Promise.resolve(userActivityRoute.request(path, {}, env, executionCtx));
  const routes = [
    (handle: string) => `/u/${handle}`,
    (handle: string) => `/u/${handle}/og.png`,
    (handle: string) => `/api/user/${handle}/activity`,
  ];

  /** An edge cache already holding the image of every profile. */
  function stubImageCache() {
    const lookups: string[] = [];
    vi.stubGlobal("caches", {
      default: {
        async match(request: Request) {
          lookups.push(request.url);
          return new Response("png", { headers: { "Cache-Control": "public, max-age=3600" } });
        },
        async put() {},
      },
    });
    return lookups;
  }

  it("answers for a private member exactly as for a handle nobody has", async () => {
    const lookups = stubImageCache();
    const { env } = profileEnv();
    for (const route of routes) {
      for (const query of ["", "?g=", "?g=QQQQQQ", "?g=NOSUCH", "?g=global"]) {
        const unknown = await seen(await get(route("nobody") + query, env));
        expect(unknown.status).toBe(404);
        for (const handle of ["pat", "PAT", PRIVATE_ID]) {
          expect(await seen(await get(route(handle) + query, env)), route(handle) + query).toEqual(unknown);
        }
      }
    }
    expect(lookups).toEqual([]);
  });

  it("does the same reads before refusing either", async () => {
    const { env, reads } = profileEnv();
    await get("/u/nobody?g=QQQQQQ", env);
    const unknown = reads.splice(0).map((key) => key.replace("nobody", "*"));
    await get("/u/pat?g=QQQQQQ", env);
    expect(reads.map((key) => key.replace("pat", "*"))).toEqual(unknown);
  });

  it("opens a private profile to whoever holds a code of the member's group", async () => {
    stubImageCache();
    const { env } = profileEnv();
    for (const handle of ["pat", PRIVATE_ID]) {
      for (const code of ["ABCDEF", "abcdef"]) {
        for (const route of routes) {
          const res = await get(`${route(handle)}?g=${code}`, env);
          expect(res.status).toBe(200);
          expect(res.headers.get("Cache-Control")).toBe("private, no-store");
        }
        const page = await (await get(`/u/${handle}?g=${code}`, env)).text();
        expect(page).toContain('<meta property="og:title" content="Pat — ccclub activity" />');
        expect(page).toContain(`<meta property="og:image" content="https://ccclub.dev/u/${handle}/og.png?g=ABCDEF" />`);
        expect(page).toContain('<script src="/u/activity.js?v=2" data-group="ABCDEF" defer></script>');
      }
    }
  });

  it("does not take the open club's published code for a private member of it", async () => {
    stubImageCache();
    const { env, values } = profileEnv();
    const club = values.get("group:ABCDEF") as object;
    values.set(`group:${OPEN_CLUB_CODE}`, { ...club, code: OPEN_CLUB_CODE });
    for (const route of routes) {
      for (const code of [OPEN_CLUB_CODE, OPEN_CLUB_CODE.toLowerCase()]) {
        const unknown = await seen(await get(`${route("nobody")}?g=${code}`, env));
        expect(unknown.status).toBe(404);
        expect(await seen(await get(`${route("pat")}?g=${code}`, env))).toEqual(unknown);
        expect((await get(`${route("olive")}?g=${code}`, env)).status).toBe(200);
      }
      expect((await get(`${route("pat")}?g=ABCDEF`, env)).status).toBe(200);
    }
  });

  it("closes again when the member leaves the group", async () => {
    const { env, values } = profileEnv();
    const group = values.get("group:ABCDEF") as { members: Array<{ userId: string }> };
    group.members = group.members.filter((m) => m.userId !== PRIVATE_ID);
    expect((await get("/api/user/pat/activity?g=ABCDEF", env)).status).toBe(404);
  });

  it("ignores the code on a public profile", async () => {
    stubImageCache();
    const { env } = profileEnv();
    for (const route of routes) {
      const bare = await seen(await get(route("olive"), env));
      expect(bare.status).toBe(200);
      for (const code of ["ABCDEF", "QQQQQQ"]) {
        const coded = await seen(await get(`${route("olive")}?g=${code}`, env));
        // Only the way on to the recap keeps it, and only when Olive is in the group.
        expect(coded.body.replace("/u/olive/2026?g=ABCDEF", "/u/olive/2026")).toBe(bare.body);
        expect(coded.headers.filter(([name]) => name !== "referrer-policy")).toEqual(bare.headers);
      }
    }
    expect((await get("/u/olive/og.png", env)).headers.get("Cache-Control")).toContain("public");
  });

  it("leads on to the person's 2026 until the end of January, by the group it was opened through", async () => {
    const { env, values } = profileEnv();
    const club = values.get("group:ABCDEF") as object;
    values.set(`group:${OPEN_CLUB_CODE}`, { ...club, code: OPEN_CLUB_CODE });
    const link = async (path: string) => (await (await get(path, env)).text()).match(/<p class="recap-link">.*?<\/p>/)?.[0];
    const to = (href: string, name: string) => `<p class="recap-link"><a href="${href}">${name}'s 2026 \u2192</a></p>`;
    vi.useFakeTimers({ now: new Date("2027-01-31T23:59:59Z"), toFake: ["Date"] });
    expect(await link("/u/olive")).toBe(to("/u/olive/2026", "Olive"));
    expect(await link("/u/olive?g=QQQQQQ")).toBe(to("/u/olive/2026", "Olive"));
    expect(await link(`/u/olive?g=${OPEN_CLUB_CODE}`)).toBe(to(`/u/olive/2026?g=${OPEN_CLUB_CODE}`, "Olive"));
    expect(await link("/u/pat?g=abcdef")).toBe(to("/u/pat/2026?g=ABCDEF", "Pat"));
    vi.setSystemTime(new Date("2027-02-01T00:00:00Z"));
    expect(await link("/u/olive")).toBeUndefined();
  });

  it("names the person's 2026 in Chinese for a Chinese reader, person or group", async () => {
    const { env, values } = profileEnv();
    const link = async (path: string, headers = {}) =>
      (await (await userActivityRoute.request(path, { headers }, env, executionCtx)).text()).match(/<p class="recap-link".*?<\/p>/)?.[0];
    vi.useFakeTimers({ now: new Date("2026-12-26T00:00:00Z"), toFake: ["Date"] });
    const zh = '<p class="recap-link" lang="zh-CN"><a href="/u/olive/2026">Olive 的 2026 \u2192</a></p>';
    expect(await link("/u/olive", { "Accept-Language": "en-US,zh-CN;q=0.5" })).toBe(zh);
    expect(await link("/u/olive", { Cookie: "ccclub_lang=zh" })).toBe(zh);
    expect(await link("/u/olive?g=ABCDEF")).toContain("Olive's 2026");
    values.set("group:ABCDEF", { ...values.get("group:ABCDEF") as object, name: "示例小组" });
    expect(await link("/u/olive?g=ABCDEF")).toContain("Olive 的 2026");
    expect(await link("/u/olive")).toContain("Olive's 2026");
  });

  it("keeps the code out of the referrer, whoever the profile belongs to", async () => {
    const { env } = profileEnv();
    for (const handle of ["pat", "olive", "nobody"]) {
      expect((await get(`/u/${handle}?g=ABCDEF`, env)).headers.get("Referrer-Policy")).toBe("strict-origin");
    }
  });

  /** Run the page's script at an address and report what it asked for and where it ended up. */
  async function runScript(pathname: string, search: string, group: string | null) {
    const { env } = profileEnv();
    const js = await (await get("/u/activity.js", env)).text();
    const element = () => ({ innerHTML: "", style: {}, addEventListener() {} });
    const content = element();
    let requested = "";
    let address = pathname + search;
    new Function("document", "location", "history", "fetch", "window", js)(
      {
        currentScript: { getAttribute: () => group },
        getElementById: () => content,
        querySelector: (selector: string) => (selector === ".map" ? element() : null),
        createElement: element,
        body: { appendChild() {} },
      },
      { pathname, search },
      { replaceState: (_state: unknown, _title: string, url: string) => (address = url) },
      async (url: string) => {
        requested = url;
        return get(url, env);
      },
      { addEventListener() {} },
    );
    await vi.waitFor(() => expect(content.innerHTML).not.toBe(""));
    return { requested, address, html: content.innerHTML };
  }

  it("the page's script sends the code on and keeps it in the address", async () => {
    const byId = await runScript(`/u/${PRIVATE_ID}`, "?g=abcdef", "ABCDEF");
    expect(byId.requested).toMatch(/&g=ABCDEF$/);
    expect(byId.html).toContain("<h1>Pat</h1>");
    expect(byId.address).toBe("/u/pat?g=ABCDEF");
  });

  it("the page's script drops a code a public profile did not need", async () => {
    const coded = await runScript("/u/olive", "?g=ABCDEF", null);
    expect(coded.requested).not.toContain("ABCDEF");
    expect(coded.html).toContain("<h1>Olive</h1>");
    expect(coded.address).toBe("/u/olive");
    expect((await runScript("/u/olive", "?utm_source=x", null)).address).toBe("/u/olive?utm_source=x");
  });
});
