import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "./types.js";
import { recapRoute } from "./recap.js";

const DAY = 86_400_000;

function env(groupName: string, person = "Ann"): Env {
  const member = { userId: "u0", displayName: person, avatar: "", joinedAt: "2026-01-01T00:00:00Z" };
  const blocks = Array.from({ length: 60 }, (_, i) => ({
    source: "claude", blockStart: new Date(Date.UTC(2026, 0, 1, 12) + i * DAY).toISOString(), blockEnd: "",
    inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, totalTokens: 1e6, costUSD: 1, models: [], entryCount: 1, chatCount: 1,
  }));
  const values: Record<string, unknown> = {
    "group:ABC123": { name: groupName, code: "ABC123", createdBy: "u0", createdAt: "2026-01-01T00:00:00Z", members: [member] },
    "group:EMPTY1": { name: groupName, code: "EMPTY1", createdBy: "u1", createdAt: "2026-01-01T00:00:00Z", members: [{ ...member, userId: "u1" }] },
    "slug:ann": "u0",
    "user_groups:u0": ["ABC123"],
    "usage:u0": { blocks, lastSync: "2026-12-25T00:00:00Z" },
    public_users: ["u0"],
  };
  return { KV: { get: async (key: string) => values[key] ?? null, put: async () => {} } as unknown as KVNamespace };
}

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const ask = async (path: string, headers: Record<string, string> = {}, values = env("Night owls")) =>
  recapRoute.request(path, { headers }, values, ctx);
const langOf = async (...args: Parameters<typeof ask>) => (await (await ask(...args)).text()).match(/<html lang="(zh|en)/)?.[1];

const ZH = { "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8" };
const EN = { "Accept-Language": "en-US,en;q=0.9" };

describe("the language of a recap", () => {
  const page = "/g/ABC123/2026";

  it("is the address's, then the saved one, then Chinese for whoever lists it, then the name's", async () => {
    const chinese = env("示例小组");
    expect(await langOf(`${page}?lang=en`, { ...ZH, Cookie: "ccclub_lang=zh" }, chinese)).toBe("en");
    expect(await langOf(`${page}?lang=zh`, { ...EN, Cookie: "ccclub_lang=en" })).toBe("zh");
    expect(await langOf(page, { ...ZH, Cookie: "ccclub_lang=en" }, chinese)).toBe("en");
    expect(await langOf(page, { ...EN, Cookie: "ccclub_lang=zh" })).toBe("zh");
    expect(await langOf(page, { "Accept-Language": "en-US,en;q=0.9,zh-Hans-US;q=0.1" })).toBe("zh");
    expect(await langOf(page, EN, chinese)).toBe("zh");
    expect(await langOf(page, {}, chinese)).toBe("zh");
    expect(await langOf(page, EN)).toBe("en");
    expect(await langOf(page)).toBe("en");
  });

  it("passes over what it does not speak", async () => {
    expect(await langOf(`${page}?lang=fr`, { Cookie: "ccclub_lang=ja", ...ZH })).toBe("zh");
    expect(await langOf(page, { "Accept-Language": "en,zh;q=0" })).toBe("en");
    expect(await langOf(page, { "Accept-Language": "zha,en" })).toBe("en");
  });

  it("follows a person's name, or the group's they are seen in", async () => {
    expect(await langOf("/u/ann/2026", {}, env("Night owls", "小明"))).toBe("zh");
    expect(await langOf("/u/ann/2026?g=ABC123", {}, env("示例小组"))).toBe("zh");
    expect(await langOf("/u/ann/2026", {}, env("示例小组"))).toBe("en");
  });

  it("never gives away whose name a refusal is hiding", async () => {
    const values = env("示例小组", "小明");
    const get = values.KV.get as unknown as (key: string) => Promise<unknown>;
    values.KV.get = (async (key: string) => (key === "public_users" ? [] : get(key))) as unknown as typeof values.KV.get;
    const refused = await ask("/u/ann/2026", {}, values);
    expect(refused.status).toBe(404);
    const body = await refused.text();
    expect(body).toContain('<html lang="en"');
    expect(body).toBe(await (await ask("/u/nobody/2026", {}, values)).text());
    expect(await langOf("/u/ann/2026", ZH, values)).toBe("zh");
  });
});

describe("the language switch", () => {
  const press = (path: string, form: Record<string, string>) =>
    recapRoute.request(path, { method: "POST", body: new URLSearchParams(form) }, env("Night owls"), ctx);

  it("is on every page, with the language in use marked, and again by the poster", async () => {
    for (const [path, times] of [["/g/ABC123/2026", 2], ["/u/ann/2026", 2], ["/g/EMPTY1/2026", 1], ["/g/NOPE/2026", 1], ["/u/nobody/2026", 1]] as const) {
      const en = await (await ask(path)).text();
      expect(en.match(/<form class="langs" method="post" action="\?"/g), path).toHaveLength(times);
      expect(en.match(/value="en" lang="en" aria-current="true"/g)).toHaveLength(times);
      expect((await (await ask(path, ZH)).text()).match(/value="zh" lang="zh-CN" aria-current="true"/g)).toHaveLength(times);
    }
  });

  it("saves the choice for a year and leads back to the same page without a language in its address", async () => {
    const res = await press("/u/ann/2026?g=ABC123&lang=en&c=dusk", { lang: "zh", at: "scan" });
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe("/u/ann/2026?g=ABC123&c=dusk#scan");
    expect(res.headers.get("Set-Cookie")).toBe("ccclub_lang=zh; Max-Age=31536000; Path=/; SameSite=Lax");
    expect((await press("/g/ABC123/2026", { lang: "en", at: "top" })).headers.get("Location")).toBe("/g/ABC123/2026");
    // A page loaded before the poster moved to the top still names it.
    expect((await press("/g/ABC123/2026", { lang: "en", at: "poster" })).headers.get("Location")).toBe("/g/ABC123/2026");
    expect((await press("/g/ABC123/2026", { lang: "fr" })).headers.get("Set-Cookie")).toBeNull();
  });

  it("is the only thing that does: an address naming a language changes nobody's", async () => {
    for (const path of ["/g/ABC123/2026?lang=zh", "/u/ann/2026?lang=zh", "/g/NOPE/2026?lang=zh", "/g/ABC123/2026"]) {
      expect((await ask(path)).headers.get("Set-Cookie")).toBeNull();
    }
  });
});

describe("the language of an image", () => {
  afterEach(() => vi.unstubAllGlobals());

  /** What an image was looked up as, in a cache that has every image. */
  async function image(path: string, headers: Record<string, string> = {}, values = env("Night owls")) {
    let key = "";
    vi.stubGlobal("caches", { default: { match: async (request: Request) => {
      key = new URL(request.url).pathname;
      return new Response("png", { headers: { "Cache-Control": "public, max-age=3600" } });
    } } });
    const res = await ask(path, headers, values);
    return { lang: key.match(/\/(zh|en)\/[^/]*$/)?.[1], vary: res.headers.get("Vary"), cache: res.headers.get("Cache-Control") };
  }

  it("follows the same rules, and an address that leaves it open is kept by no shared cache", async () => {
    for (const file of ["poster.png", "og.png"]) {
      for (const page of ["/g/ABC123/2026", "/u/ann/2026"]) {
        const open = { vary: "Accept-Language, Cookie", cache: "private, no-cache" };
        expect(await image(`${page}/${file}`, { ...EN, Cookie: "ccclub_lang=zh" })).toEqual({ lang: "zh", ...open });
        expect(await image(`${page}/${file}`, { ...ZH, Cookie: "ccclub_lang=en" })).toEqual({ lang: "en", ...open });
        expect(await image(`${page}/${file}`, {}, env("示例小组", "小明"))).toEqual({ lang: "zh", ...open });
        const named = { vary: null, cache: "public, max-age=3600" };
        expect(await image(`${page}/${file}?lang=en`, { ...ZH, Cookie: "ccclub_lang=zh" })).toEqual({ lang: "en", ...named });
      }
    }
    expect((await image("/u/ann/2026/poster.png?g=ABC123")).cache).toBe("private, no-store");
  });

  it("is named in every address the page uses, so page and image agree", async () => {
    const page = await (await ask("/g/ABC123/2026", {}, env("示例小组"))).text();
    expect(page).toContain('<meta property="og:image" content="https://ccclub.dev/g/ABC123/2026/og.png?lang=zh&amp;v=6" />');
    expect(page).toContain('<img src="/g/ABC123/2026/poster.png?lang=zh&amp;v=6"');
    expect(page).toContain('data-url="https://ccclub.dev/g/ABC123/2026"');
  });
});
