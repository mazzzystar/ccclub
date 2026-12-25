import { describe, expect, it, vi } from "vitest";
import type { GroupRecord, UsageBlock, UsageData } from "@ccclub/shared";
import type { Env } from "./types.js";
import {
  buildGroupRecap, dayOffsetMinutes, groupText, leadSentence, memberText, modelName, monthlyMix, summarizeMember, yearPeriod,
} from "./recap-core.js";
import type { MemberRecap, RecapMember } from "./recap-core.js";
import { LATIN_TEXT, fitEms, fontCoverage, needsCjk, ogTextFor } from "./og-cjk.js";
import { groupOgSvg, memberOgSvg } from "./recap-view.js";
import { recapRoute } from "./recap.js";
import { OPEN_CLUB_CODE } from "./open-club.js";
import { profileNotFoundHTML } from "./user-activity.js";

const YEAR = yearPeriod(2026);
const NOW = Date.UTC(2026, 11, 25, 12);
const HALF_HOUR = 1_800_000;

function block(start: string | number, extra: Partial<UsageBlock> = {}): UsageBlock {
  const ms = new Date(start).getTime();
  return {
    source: "claude",
    blockStart: new Date(ms).toISOString(),
    blockEnd: new Date(ms + HALF_HOUR).toISOString(),
    inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0,
    totalTokens: 1_000_000, costUSD: 1, models: [], entryCount: 1, chatCount: 1,
    ...extra,
  };
}

/** One block at noon UTC on each of `count` days. */
function days(from: string, count: number, extra: Partial<UsageBlock> = {}): UsageBlock[] {
  const start = Date.parse(`${from}T12:00:00Z`);
  return Array.from({ length: count }, (_, i) => block(start + i * 86_400_000, extra));
}

function member(name: string, blocks: UsageBlock[]): RecapMember {
  return { name, recap: summarizeMember(blocks, YEAR)! };
}

describe("summarizeMember", () => {
  it("is null without activity in the year, whatever the other years hold", () => {
    expect(summarizeMember([], YEAR)).toBeNull();
    expect(summarizeMember([...days("2025-11-01", 20), ...days("2027-01-02", 5)], YEAR)).toBeNull();
    expect(summarizeMember(days("2026-03-01", 3, { source: "openclaw" }), YEAR)).toBeNull();
    expect(summarizeMember(days("2026-03-01", 3, { totalTokens: 0, costUSD: 0, entryCount: 0 }), YEAR)).toBeNull();
  });

  it("counts only the year's own days of a streak that crosses New Year", () => {
    const recap = summarizeMember(days("2025-12-20", 20), YEAR)!; // through Jan 8
    expect(recap.activeDays).toBe(8);
    expect(recap.longestStreak).toBe(8);
    expect(recap.firstDay).toBe(0);
    const end = summarizeMember(days("2026-12-29", 10), YEAR)!;
    expect(end.activeDays).toBe(3);
    expect(end.lastDay).toBe(364);
  });

  it("gives each day to the agent that cost the most, and to volume when nothing was priced", () => {
    const recap = summarizeMember([
      block("2026-02-01T10:00:00Z", { costUSD: 1, totalTokens: 900 }),
      block("2026-02-01T11:00:00Z", { source: "codex", costUSD: 2, totalTokens: 10 }),
      block("2026-02-02T10:00:00Z", { costUSD: 0, totalTokens: 900 }),
      block("2026-02-02T11:00:00Z", { source: "codex", costUSD: 0, totalTokens: 10 }),
      block("2026-02-03T10:00:00Z", { source: "codex" }),
    ], YEAR)!;
    expect(recap.agents).toEqual([
      { source: "codex", mainDays: 2, daysUsed: 3 },
      { source: "claude", mainDays: 1, daysUsed: 2 },
    ]);
    expect(recap.dayAgents.slice(30, 35)).toBe(".010.");
    expect(recap.dayAgents).toHaveLength(365);
  });

  it("finds the biggest day and the longest run of unbroken half hours", () => {
    const recap = summarizeMember([
      ...[0, 1, 2, 4].map((slot) => block(Date.UTC(2026, 4, 5, 10) + slot * HALF_HOUR)),
      // A five-hour block from an early client says nothing about its half hours.
      block("2026-05-05T12:30:00Z", { blockEnd: "2026-05-05T17:30:00Z" }),
      block("2026-05-07T10:00:00Z", { totalTokens: 50_000_000 }),
    ], YEAR)!;
    expect(recap.longestRun).toBe(3);
    expect(recap.peakTokens).toBe(50_000_000);
    expect(recap.peakDay).toBe(126);
  });

  it("merges the dated and prefixed ids of one model", () => {
    expect(modelName("claude-sonnet-4-5-20250929")).toBe("claude-sonnet-4-5");
    expect(modelName("openrouter/anthropic/claude-sonnet-4-5")).toBe("claude-sonnet-4-5");
    expect(modelName("[pi] kimi-k3")).toBe("kimi-k3");
    expect(modelName("<synthetic>")).toBe("");
  });
});

describe("dayOffsetMinutes", () => {
  /** Sixty days of coding on every hour from `from` to `to`, local time at `offset`. */
  const workdays = (from: number, to: number, offset: number) => {
    const out: UsageBlock[] = [];
    for (let day = 0; day < 60; day++) {
      for (let hour = from; hour < to; hour++) out.push(block(Date.UTC(2026, 2, 1 + day, hour - offset)));
    }
    return out;
  };
  const offsetOf = (blocks: UsageBlock[]) => dayOffsetMinutes(blocks.map((b) => Date.parse(b.blockStart))) / 60;

  it("puts midnight inside the hours a member is idle", () => {
    expect(Math.abs(offsetOf(workdays(10, 26, 8)) - 8)).toBeLessThanOrEqual(1);
    expect(Math.abs(offsetOf(workdays(9, 23, -7)) - -7)).toBeLessThanOrEqual(2);
  });

  it("keeps an afternoon west of Greenwich on one day", () => {
    // 10:00 to 20:00 in UTC-7 crosses midnight UTC; in UTC it would count 61 days.
    expect(summarizeMember(workdays(10, 20, -7), YEAR)!.activeDays).toBe(60);
  });

  it("falls back to UTC when there is too little to read a rhythm from", () => {
    expect(dayOffsetMinutes([])).toBe(0);
    expect(offsetOf(days("2026-03-01", 10))).toBe(0);
  });
});

describe("buildGroupRecap", () => {
  it("adds members up and counts the days anyone was active", () => {
    const recap = buildGroupRecap([
      member("Ann", days("2026-03-01", 10)),
      member("Bo", days("2026-03-06", 20)),
    ], YEAR, NOW);
    expect(recap.members.map((m) => m.name)).toEqual(["Bo", "Ann"]);
    expect(recap.memberDays).toBe(30);
    expect(recap.coveredDays).toBe(25);
    expect(recap.tokens).toBe(30_000_000);
    expect(recap.elapsed).toBe(359);
    expect(recap.firstDay).toBe(59);
  });

  it("stops at the year's last day when it is read later", () => {
    expect(buildGroupRecap([member("Ann", days("2026-03-01", 10))], YEAR, Date.UTC(2027, 1, 1)).elapsed).toBe(365);
  });
});

describe("awards", () => {
  const awards = (...people: RecapMember[]) => buildGroupRecap(people, YEAR, NOW).awards;

  it("spreads the names and folds the streak into the most active member's line", () => {
    const list = awards(
      member("Ann", days("2026-01-01", 200)),
      member("Bo", days("2026-05-01", 40, { totalTokens: 9_000_000 })),
      member("Cy", days("2026-06-01", 30, { chatCount: 50 })),
    );
    expect(list.slice(0, 3)).toEqual([
      { label: "Most active days", names: ["Ann"], detail: "200 days, all in\u00a0a\u00a0row" },
      { label: "Biggest day", names: ["Bo"], detail: "9.0M tokens on May\u00a01" },
      { label: "Most turns", names: ["Cy"], detail: "1,500 turns" },
    ]);
    expect(new Set(list.flatMap((award) => award.names)).size).toBe(3);
  });

  it("credits both members of a tie, and nobody when three are level", () => {
    const two = awards(member("Ann", days("2026-02-01", 30)), member("Bo", days("2026-03-01", 30)));
    expect(two[0]).toEqual({ label: "Most active days", names: ["Ann", "Bo"], detail: "30 days" });
    const three = awards(...["Ann", "Bo", "Cy"].map((name, i) => member(name, days(`2026-0${i + 2}-01`, 30))));
    expect(three.map((award) => award.label)).not.toContain("Most active days");
  });

  it("does not single out members with a handful of days", () => {
    expect(awards(
      member("Ann", days("2026-01-01", 9, { totalTokens: 9e9 })),
      member("Bo", days("2026-05-01", 4)),
    )).toEqual([]);
    const list = awards(member("Ann", days("2026-01-01", 50)), member("Bo", days("2026-05-01", 4, { totalTokens: 9e9 })));
    expect(list.flatMap((award) => award.names)).not.toContain("Bo");
  });

  it("has none for a group of one", () => {
    expect(awards(member("Ann", days("2026-01-01", 200)))).toEqual([]);
  });

  it("measures days off from each member's own first day", () => {
    const list = awards(
      member("Ann", days("2026-01-01", 300)),
      member("Bo", days("2026-09-01", 115)),
    );
    expect(list).toContainEqual({ label: "Fewest days off", names: ["Bo"], detail: "115 of 116 days since Sep\u00a01" });
  });
});

describe("leadSentence", () => {
  const mixOf = (...runs: Array<[string, number, UsageBlock["source"]]>) =>
    monthlyMix([summarizeMember(runs.flatMap(([from, count, source]) => days(from, count, { source })), YEAR)!], YEAR);

  it("names each agent's stretch", () => {
    expect(leadSentence(mixOf(["2026-01-01", 120, "claude"], ["2026-05-01", 60, "codex"], ["2026-07-01", 178, "claude"])))
      .toBe("Claude Code led until April, Codex in May and June, Claude Code since July.");
  });

  it("does not say since when the activity ended months ago", () => {
    expect(leadSentence(mixOf(["2026-02-01", 59, "claude"], ["2026-04-01", 91, "codex"])))
      .toBe("Claude Code led until March, Codex from April to June.");
  });

  it("lets no thin month name a leader", () => {
    expect(leadSentence(mixOf(["2026-01-05", 3, "opencode"], ["2026-03-01", 300, "claude"])))
      .toBe("Claude Code led since March.");
  });

  it("covers one agent, one month, and nothing", () => {
    expect(leadSentence(mixOf(["2026-02-01", 300, "codex"]))).toBe("Codex and nothing else.");
    expect(leadSentence(mixOf(["2026-02-01", 2, "codex"]))).toBe("");
    expect(leadSentence(monthlyMix([], YEAR))).toBe("");
  });
});

describe("text to paste", () => {
  it("reads on its own and ends with the link", () => {
    const recap = buildGroupRecap([
      member("Ann\u2028Lee", days("2026-01-01", 200)),
      member("王小明", days("2026-05-01", 40, { totalTokens: 9_000_000 })),
    ], YEAR, NOW);
    const lines = groupText("夜猫子 <club>", recap, "https://ccclub.dev/g/ABC123/2026").split("\n");
    expect(lines[0]).toBe("夜猫子 <club>, 2026 on ccclub");
    expect(lines[1]).toBe("2 people, 240 days of coding between them, 560.0M tokens.");
    expect(lines[2]).toBe("Most active days: Ann Lee, 200 days, all in a row.");
    expect(lines[lines.length - 1]).toBe("https://ccclub.dev/g/ABC123/2026");
    expect(lines.length).toBeLessThanOrEqual(7);
    expect(lines.join("")).not.toMatch(/\$|\u00a0/);
  });

  it("says since when for a year that did not start in January", () => {
    const recap = buildGroupRecap([member("Ann", days("2026-03-14", 100))], YEAR, NOW);
    expect(memberText("Ann", recap, "u")).toContain("Coded on 100 of 287 days since Mar 14, ");
  });
});

// ── Rendering ────────────────────────────────────────────────

const HOSTILE = `</pre><script>alert(1)</script>"'&`;

function usage(blocks: UsageBlock[]): UsageData {
  return { blocks, lastSync: "2026-12-25T00:00:00Z" };
}

function fakeEnv(values: Record<string, unknown>): { env: Env; gets: string[]; puts: Array<{ key: string; ttl?: number }> } {
  const gets: string[] = [];
  const puts: Array<{ key: string; ttl?: number }> = [];
  const store = new Map(Object.entries(values).map(([key, value]) => [key, typeof value === "string" ? value : JSON.stringify(value)]));
  const KV = {
    async get(key: string, type?: string) {
      gets.push(key);
      const value = store.get(key) ?? null;
      return type === "json" && value != null ? JSON.parse(value) : value;
    },
    async put(key: string, value: string, options?: KVNamespacePutOptions) {
      puts.push({ key, ttl: options?.expirationTtl });
      store.set(key, value);
    },
  };
  return { env: { KV: KV as unknown as KVNamespace }, gets, puts };
}

const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;

function group(names: string[], name = "Night owls"): GroupRecord {
  return {
    name, code: "ABC123", createdBy: "u0", createdAt: "2026-01-01T00:00:00Z",
    members: names.map((displayName, i) => ({ userId: `u${i}`, displayName, avatar: "", joinedAt: "2026-01-01T00:00:00Z" })),
  };
}

const get = (path: string, env: Env) => recapRoute.request(path, {}, env, ctx);

describe("GET /g/:code/2026", () => {
  it("escapes names everywhere they appear", async () => {
    const { env } = fakeEnv({
      "group:ABC123": group([HOSTILE, "Bo"], HOSTILE),
      "usage:u0": usage(days("2026-01-01", 100)),
      "usage:u1": usage(days("2026-02-01", 50)),
    });
    const body = await (await get("/g/abc123/2026", env)).text();
    expect(body).not.toContain("alert(1)</script>");
    expect(body.match(/<script/g)).toHaveLength(1);
    expect(body).toContain("&lt;script&gt;alert(1)");
    expect(body).toContain('<meta name="robots" content="noindex" />');
  });

  it("reads every member once, then serves from one cached entry", async () => {
    const { env, gets, puts } = fakeEnv({
      "group:ABC123": group(["Ann", "Bo", "Cy"]),
      "usage:u0": usage(days("2026-01-01", 100)),
      "usage:u1": usage(days("2026-02-01", 50)),
    });
    expect((await get("/g/ABC123/2026", env)).status).toBe(200);
    expect(gets.filter((key) => key.startsWith("usage:"))).toHaveLength(3);
    expect(puts).toEqual([{ key: "recap:v1:2026:ABC123", ttl: 43_200 }]);
    gets.length = 0;
    await get("/g/ABC123/2026", env);
    // Cy has no history at all, which is an answer and not a miss.
    expect(gets).toEqual(["group:ABC123", "recap:v1:2026:ABC123"]);
    expect(puts).toHaveLength(1);
  });

  it("shows renames at once and reads only a newcomer's history", async () => {
    const values = {
      "group:ABC123": group(["Ann", "Bo"]),
      "usage:u0": usage(days("2026-01-01", 100)),
      "usage:u1": usage(days("2026-02-01", 50)),
      "usage:u2": usage(days("2026-03-01", 70)),
    };
    const { env, gets } = fakeEnv(values);
    await get("/g/ABC123/2026", env);
    await env.KV.put("group:ABC123", JSON.stringify(group(["Anna", "Bo", "Cy"])));
    gets.length = 0;
    const body = await (await get("/g/ABC123/2026", env)).text();
    expect(gets.filter((key) => key.startsWith("usage:"))).toEqual(["usage:u2"]);
    expect(body).toContain("Anna");
    expect(body).toContain("Cy");
  });

  it("links to members' own recaps the way the board links to profiles", async () => {
    const members = group(["Ann", "Bo"]);
    members.members[0].slug = "ann";
    const { env } = fakeEnv({
      "group:ABC123": members,
      [`group:${OPEN_CLUB_CODE}`]: members,
      "usage:u0": usage(days("2026-01-01", 100)),
      "usage:u1": usage(days("2026-02-01", 50)),
    });
    const res = await get("/g/ABC123/2026", env);
    expect(res.headers.get("Referrer-Policy")).toBe("strict-origin");
    const body = await res.text();
    expect(body).toContain('<a href="/u/ann/2026?g=ABC123">Ann</a>');
    expect(body).toContain('<a href="/u/u1/2026?g=ABC123">Bo</a>');
    expect(body).toContain('id="copy"');
    expect(body).not.toMatch(/gtag|googletagmanager|google-analytics|dataLayer/);
    const open = await (await get(`/g/${OPEN_CLUB_CODE}/2026`, env)).text();
    expect(open).toContain("<strong>Ann</strong>");
    expect(open).not.toContain("/u/");
  });

  it("answers for unknown groups and for groups without a 2026", async () => {
    const { env } = fakeEnv({ "group:ABC123": group(["Ann"]), "usage:u0": usage(days("2025-05-01", 30)) });
    expect((await get("/g/NOPE/2026", env)).status).toBe(404);
    const res = await get("/g/ABC123/2026", env);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Nobody here has synced any activity from this year.");
    expect((await get("/g/ABC123/2026/og.png", env)).status).toBe(404);
  });
});

describe("GET /u/:handle/2026", () => {
  const people = (publicUsers: string[] = [], name = "Ann") => fakeEnv({
    "slug:ann": "u0",
    "user_groups:u0": ["ABC123"],
    "group:ABC123": group([name]),
    "group:OTHER1": group([]),
    [`group:${OPEN_CLUB_CODE}`]: group([name]),
    "usage:u0": usage(days("2026-01-01", 100)),
    public_users: publicUsers,
  }).env;

  it("escapes the name", async () => {
    const res = await get("/u/ann/2026?g=ABC123", people([], HOSTILE));
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain("alert(1)</script>");
  });

  it("answers for a private member exactly as for a handle nobody owns", async () => {
    const env = people();
    const answer = async (path: string) => {
      const res = await get(path, env);
      return { status: res.status, headers: [...res.headers], body: await res.text() };
    };
    for (const query of ["", "?g=OTHER1", "?g=NOPE", `?g=${OPEN_CLUB_CODE}`]) {
      const page = await answer(`/u/ann/2026${query}`);
      expect(page.status).toBe(404);
      expect(page).toEqual(await answer(`/u/nobody/2026${query}`));
      expect(page.body).toBe(String(await profileNotFoundHTML()));
      const image = await answer(`/u/ann/2026/og.png${query}`);
      expect(image.status).toBe(404);
      expect(image).toEqual(await answer(`/u/nobody/2026/og.png${query}`));
    }
  });

  it("opens a private member's recap with a group's code, uncached and with nothing to share", async () => {
    const res = await get("/u/ann/2026?g=abc123", people());
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(res.headers.get("Referrer-Policy")).toBe("strict-origin");
    const body = await res.text();
    expect(body).toContain('<meta property="og:image" content="https://ccclub.dev/u/ann/2026/og.png?g=ABC123" />');
    expect(body).toContain("Only people who share a group with Ann can open this page.");
    expect(body).toContain("<code>ccclub profile --public</code>");
    for (const gone of ['id="copy"', "download=", "<h2>Share</h2>", "og:url"]) expect(body).not.toContain(gone);
    // The preview image is the one place the code may appear.
    expect(body.replace(/<meta (property="og|name="twitter):image" [^>]*>/g, "")).not.toContain("ABC123");
  });

  it("lets a public member share, without the code they were reached by", async () => {
    const env = people(["u0"]);
    const plain = await get("/u/ann/2026", env);
    expect(plain.status).toBe(200);
    expect(plain.headers.get("Cache-Control")).toBeNull();
    const body = await plain.text();
    expect(body).toContain('id="copy"');
    expect(body).toContain("https://ccclub.dev/u/ann/2026</pre>");
    expect(body).not.toContain("profile --public");
    const viaGroup = await get("/u/ann/2026?g=ABC123", env);
    expect(viaGroup.headers.get("Referrer-Policy")).toBe("strict-origin");
    expect(await viaGroup.text()).toBe(body);
  });

  it("keeps a private member's image out of shared caches, even when it was already drawn", async () => {
    const drawn = new Response("png", { headers: { "Cache-Control": "public, max-age=3600" } });
    vi.stubGlobal("caches", { default: { match: async () => drawn.clone(), put: async () => {} } });
    const cacheControl = async (path: string, env: Env) => (await get(path, env)).headers.get("Cache-Control");
    expect(await cacheControl("/u/ann/2026/og.png?g=ABC123", people())).toBe("private, no-store");
    expect(await cacheControl("/u/ann/2026/og.png", people(["u0"]))).toBe("public, max-age=3600");
    vi.unstubAllGlobals();
  });
});

describe("share images", () => {
  const people = [
    member(HOSTILE, days("2026-01-01", 200)),
    member("王小明", days("2026-05-01", 40, { totalTokens: 9_000_000 })),
  ];

  it("escapes names and never prints an amount of money", () => {
    const recap = buildGroupRecap(people, YEAR, NOW);
    for (const svg of [
      groupOgSvg(recap, HOSTILE, LATIN_TEXT),
      memberOgSvg(buildGroupRecap(people.slice(0, 1), YEAR, NOW), HOSTILE, null, LATIN_TEXT),
    ]) {
      expect(svg).not.toContain("<script");
      expect(svg).toContain("&lt;script&gt;");
      expect(svg).not.toContain("$");
      expect(svg).not.toMatch(/NaN|undefined|Infinity/);
    }
  });

  it("puts a stand-in where a name cannot be drawn", () => {
    const svg = groupOgSvg(buildGroupRecap(people, YEAR, NOW), "夜猫子", LATIN_TEXT);
    expect(svg).toContain("Our group");
    expect(svg).toContain("A member");
  });

  it("draws a year of any length of history", () => {
    const one: MemberRecap = member("Ann", days("2026-12-25", 1)).recap;
    const svg = memberOgSvg(buildGroupRecap([{ name: "Ann", recap: one }], YEAR, NOW), "Ann", null, LATIN_TEXT);
    expect(svg).toContain("since Dec\u00a025");
  });
});

// ── CJK font ─────────────────────────────────────────────────

/** A font that is nothing but a format 4 cmap covering the given characters. */
function tinyFont(chars: string): Uint8Array {
  const codes = [...chars].map((ch) => ch.codePointAt(0)!).sort((a, b) => a - b).concat(0xffff);
  const n = codes.length;
  const view = new DataView(new ArrayBuffer(28 + 12 + 16 + n * 8));
  view.setUint16(4, 1);
  view.setUint32(12, 0x636d6170);
  view.setUint32(20, 28);
  view.setUint16(30, 1);
  view.setUint32(36, 12);
  const table = 40;
  view.setUint16(table, 4);
  view.setUint16(table + 6, n * 2);
  codes.forEach((code, i) => {
    view.setUint16(table + 14 + i * 2, code);
    view.setUint16(table + 16 + n * 2 + i * 2, code);
    view.setUint16(table + 16 + n * 4 + i * 2, (i + 1 - code) & 0xffff);
  });
  return new Uint8Array(view.buffer);
}

function assets(respond: () => Response | Promise<Response>): { fetcher: Fetcher; calls: string[] } {
  const calls: string[] = [];
  const fetcher = { fetch: async (url: string) => { calls.push(url); return respond(); } } as unknown as Fetcher;
  return { fetcher, calls };
}

describe("CJK text", () => {
  it("reads which characters a font has, and nothing from a broken file", () => {
    expect(fontCoverage(tinyFont("小王"))).toEqual(new Set(["小", "王"].map((ch) => ch.codePointAt(0)!)));
    expect(fontCoverage(new Uint8Array(3)).size).toBe(0);
    expect(fontCoverage(new TextEncoder().encode("<!DOCTYPE html><title>Not found</title>")).size).toBe(0);
  });

  it("fetches the font only for strings that need it", async () => {
    const { fetcher, calls } = assets(() => new Response(tinyFont("小王")));
    expect(needsCjk(["Zoë", "Юрий"])).toBe(false);
    expect(await ogTextFor(["Zoë"], fetcher)).toBe(LATIN_TEXT);
    expect(calls).toHaveLength(0);
    const text = await ogTextFor(["小王"], fetcher);
    expect(calls).toHaveLength(1);
    expect(text.fonts).toHaveLength(1);
    expect(text.fit("小王 & Zoë 🦊", "x")).toBe("小王 & Zoë");
    expect(text.fit("🦊", "x")).toBe("x");
  });

  it("falls back to Latin when the font cannot be had", async () => {
    const failing = [
      assets(() => new Response("no", { status: 404 })),
      assets(() => { throw new Error("offline"); }),
      assets(() => new Response("not a font")),
    ];
    for (const { fetcher } of failing) expect(await ogTextFor(["小王"], fetcher)).toBe(LATIN_TEXT);
    expect(await ogTextFor(["小王"], undefined)).toBe(LATIN_TEXT);
    expect(LATIN_TEXT.fit("小王 Lee", "x")).toBe("Lee");
  });

  it("cuts by width, where a CJK character counts double", () => {
    expect(fitEms("short", 10)).toBe("short");
    expect(fitEms("王".repeat(20), 10)).toBe(`${"王".repeat(9)}…`);
  });
});
