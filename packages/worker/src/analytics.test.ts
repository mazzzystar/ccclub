import { describe, expect, it } from "vitest";
import type { UsageData, UserRecord } from "@ccclub/shared";
import { isBot, pageType, parseClient, referrerHost } from "./analytics.js";
import worker from "./index.js";
import type { Env } from "./types.js";

const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
const WECHAT = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.50 Language/zh_CN";
const CLIENT = "version=0.11.0; platform=darwin; node=22; command=sync; mode=background";
const CLIENT_BLOBS = ["0.11.0", "darwin", "22", "sync", "background"];
const NO_PAGE = ["", "", "", "", ""];

const user: UserRecord = {
  userId: "aaaaaaaaaaaaaaaa", displayName: "Private Name", slug: "private-handle", avatar: "", visibility: "private",
  createdAt: "2026-07-24T00:00:00.000Z",
};
const block = {
  source: "claude", blockStart: "2026-07-24T00:00:00.000Z", blockEnd: "2026-07-24T00:30:00.000Z",
  inputTokens: 1, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, totalTokens: 1, costUSD: 0, models: [], entryCount: 1,
};

interface Point { indexes: string[]; blobs: string[] }

function setup(events?: (point: Point) => void) {
  const stored: UsageData = { blocks: [], lastSync: "", syncFormatVersion: 18 };
  const values = new Map<string, string>(Object.entries({
    "token:secret-token": user,
    [`usage:${user.userId}`]: stored,
    [`user_groups:${user.userId}`]: ["ABCDEF"],
    "slug:private-handle": user.userId,
    "group:ABCDEF": { name: "Private Club", code: "ABCDEF", createdBy: user.userId, createdAt: user.createdAt, members: [{ ...user, joinedAt: user.createdAt }] },
  }).map(([key, value]) => [key, typeof value === "string" ? value : JSON.stringify(value)]));
  const ops: string[] = [];
  const points: Point[] = [];
  const env = {
    KV: {
      async get(key: string, type?: string) {
        ops.push(`get ${key}`);
        const value = values.get(key) ?? null;
        return type === "json" && value != null ? JSON.parse(value) : value;
      },
      async put(key: string, value: string) { ops.push(`put ${key}`); values.set(key, value); },
      async delete(key: string) { ops.push(`delete ${key}`); values.delete(key); },
    } as unknown as KVNamespace,
    EVENTS: { writeDataPoint: events ?? ((point: Point) => { points.push(point); }) } as unknown as AnalyticsEngineDataset,
  } as Env;
  const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
  const call = async (path: string, init: RequestInit = {}, cf?: object) => {
    const request = new Request(`https://ccclub.dev${path}`, init);
    if (cf) Object.defineProperty(request, "cf", { value: cf });
    return await worker.fetch(request, env, ctx);
  };
  const page = (path: string, headers: Record<string, string> = {}, method = "GET") =>
    call(path, { method, headers: { "User-Agent": CHROME, ...headers } }, { country: "DE" });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    call(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer secret-token", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  return { env, points, ops, page, post };
}

describe("page views", () => {
  it("record the type of page, and never which one", async () => {
    const { points, page } = setup();
    for (const path of ["/", "/zh", "/guides", "/codex-usage", "/blog", "/invite/ABCDEF", "/g/ABCDEF", "/g/global", "/u/private-handle?g=ABCDEF"]) {
      expect((await page(path, path === "/" ? { "Accept-Language": "en" } : {})).status).toBe(200);
    }
    expect(points.map((point) => point.blobs[0])).toEqual([
      "landing", "landing", "guide", "guide", "blog", "invite", "group", "global", "profile",
    ]);
    expect(points.every((point) => point.indexes.length === 1 && point.indexes[0] === "page")).toBe(true);
    expect(points[5].blobs).toEqual(["invite", "direct", "DE", "desktop", "none"]);
  });

  it("tell a recap from the board or profile it hangs off", () => {
    expect(pageType("/g/ABCDEF/2026")).toBe("recap");
    expect(pageType("/u/private-handle/2026")).toBe("recap");
    expect(pageType("/u/2026")).toBe("profile");
    expect(pageType("/privacy")).toBeNull();
  });

  it("record the referring host, the device and the in-app browser", async () => {
    const { points, page } = setup();
    await page("/invite/ABCDEF", { "User-Agent": WECHAT, Referer: "https://weixin110.qq.com/cgi-bin/x?url=ABCDEF" });
    await page("/g/ABCDEF", { Referer: "https://ccclub.dev/invite/ABCDEF" });
    expect(points.map((point) => point.blobs)).toEqual([
      ["invite", "weixin110.qq.com", "DE", "mobile", "wechat"],
      ["group", "internal", "DE", "desktop", "none"],
    ]);
  });

  it("skip crawlers, HEAD, redirects, missing pages and files", async () => {
    const { points, page } = setup();
    await page("/guides", { "User-Agent": "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)" });
    await page("/guides", { "User-Agent": "node" });
    await page("/guides", {}, "HEAD");
    await page("/g/GLOBAL");
    await page("/invite/ZZZZZZ");
    await page("/blog/no-such-post");
    await page("/u/activity.js");
    await page("/llms.txt");
    await page("/api/health");
    expect(points).toEqual([]);
  });

  it("count a phone whose maker is called Cubot, but no bot", () => {
    expect(isBot("Mozilla/5.0 (Linux; Android 14; CUBOT NOTE 50) AppleWebKit/537.36 Chrome/143.0 Mobile Safari/537.36")).toBe(false);
    expect(isBot("Mozilla/5.0 (iPhone; like Mac OS X) Mobile/15E148 (Applebot/0.1)")).toBe(true);
    expect(isBot("")).toBe(true);
  });
});

describe("the referrer", () => {
  it("is reduced to a short host name or a fixed word", () => {
    const cases: [string | undefined, string][] = [
      [undefined, "direct"],
      ["https://www.google.com/search?q=private", "www.google.com"],
      ["https://WWW.Google.CO.UK/", "google.co.uk"],
      ["https://recipient-1234.ct.mail.example.com/x", "mail.example.com"],
      ["https://user:password@example.com:8443/path", "example.com"],
      ["https://ccclub.dev/g/ABCDEF", "internal"],
      ["http://192.168.1.20/", "other"],
      ["http://[::1]/", "other"],
      ["http://intranet/", "other"],
      ["android-app://com.google.android.gm/", "other"],
      [`https://${"a".repeat(60)}.example.com/`, "other"],
      ["not a url", "other"],
    ];
    for (const [referrer, host] of cases) expect(referrerHost(referrer, "ccclub.dev"), referrer).toBe(host);
  });
});

describe("the client header", () => {
  it("is read field by field, and only known words get through", () => {
    expect(parseClient(CLIENT)).toEqual(CLIENT_BLOBS);
    expect(parseClient(undefined)).toEqual(Array(5).fill("unknown"));
    expect(parseClient("version=0.11.0; platform=plan9; node=22; command=Ann; mode=typed; user=Ann"))
      .toEqual(["0.11.0", "unknown", "22", "unknown", "typed"]);
    expect(parseClient("version=0.11.0-Ann; node=22222")).toEqual(Array(5).fill("unknown"));
    expect(parseClient(`${CLIENT}; ${"x".repeat(200)}`)).toEqual(Array(5).fill("unknown"));
  });
});

describe("API events", () => {
  it("record what became of an upload, with or without the client header", async () => {
    const { points, post } = setup();
    const upload = { blocks: [block], syncFormatVersion: 18 };
    await post("/api/sync", upload, { "X-Ccclub-Client": CLIENT });
    await post("/api/sync", upload);
    await post("/api/sync", { blocks: [{ ...block, blockStart: "x" }] });
    await post("/api/sync", { blocks: [block] });
    await post("/api/sync", upload, { Authorization: "Bearer wrong" });
    await post("/api/sync", "not json");
    expect(points.map((point) => [point.indexes[0], point.blobs[5]])).toEqual([
      ["sync", "stored"], ["sync", "unchanged"], ["sync", "invalid"], ["sync", "outdated"], ["sync", "unauthorized"], ["sync", "error"],
    ]);
    expect(points[0].blobs).toEqual([...NO_PAGE, "stored", ...CLIENT_BLOBS]);
    expect(points[1].blobs).toEqual([...NO_PAGE, "unchanged", ...Array(5).fill("unknown")]);

    const usageSnapshot = { fiveHour: 1, sevenDay: 2, snapshotAt: "2026-07-24T00:00:00.000Z" };
    await post("/api/usage", { usageSnapshot });
    await post("/api/usage", { usageSnapshot });
    await post("/api/usage", {});
    expect(points.slice(6).map((point) => [point.indexes[0], point.blobs[5]])).toEqual([
      ["usage", "stored"], ["usage", "unchanged"], ["usage", "invalid"],
    ]);
  });

  it("record setup steps that succeeded, and tell a repeat from the real thing", async () => {
    const { points, post } = setup();
    await post("/api/init", { token: "new-token", displayName: "Ann" });
    await post("/api/init", { token: "new-token", displayName: "Ann" });
    await post("/api/init", { token: "new-token" });
    await post("/api/join", { token: "third-token", displayName: "Bob", inviteCode: "ABCDEF" });
    await post("/api/join", { token: "third-token", displayName: "Bob", inviteCode: "ABCDEF" });
    await post("/api/join", { token: "third-token", displayName: "Bob", inviteCode: "ZZZZZZ" });
    await post("/api/group/create", { name: "Another Club" });
    await post("/api/leave", { inviteCode: "ABCDEF" });
    expect(points.map((point) => [point.indexes[0], point.blobs[5]])).toEqual([
      ["init", "stored"], ["init", "unchanged"], ["join", "stored"], ["join", "unchanged"], ["group_create", "stored"], ["leave", "stored"],
    ]);
  });
});

describe("recording", () => {
  it("never writes who or which group", async () => {
    const { points, page, post } = setup();
    const from = { Referer: "https://ccclub.dev/invite/ABCDEF", Cookie: "ccclub_lang=en", "CF-Connecting-IP": "203.0.113.7" };
    await page("/g/ABCDEF", from);
    await page("/u/private-handle?g=ABCDEF", from);
    await page("/invite/ABCDEF", from);
    await post("/api/sync", { blocks: [block], syncFormatVersion: 18 }, { ...from, "X-Ccclub-Client": "command=ABCDEF; version=secret-token" });
    await post("/api/join", { token: "secret-token", displayName: "Private Name", inviteCode: "ABCDEF" }, from);
    expect(points).toHaveLength(5);
    expect(JSON.stringify(points)).not.toMatch(/ABCDEF|secret-token|aaaaaaaa|private|club|203\.0|\/|Mozilla/i);
  });

  it("does not touch the response or KV when the dataset is absent or broken", async () => {
    const run = async (kind: "working" | "broken" | "absent") => {
      const { env, ops, page, post } = setup(kind === "broken" ? () => { throw new Error("no dataset"); } : undefined);
      if (kind === "absent") delete env.EVENTS;
      const responses = [
        await page("/invite/ABCDEF"),
        await post("/api/sync", { blocks: [block], syncFormatVersion: 18 }),
        await post("/api/sync", { blocks: [] }),
      ];
      return { ops, responses: await Promise.all(responses.map(async (res) => [res.status, [...res.headers], await res.text()])) };
    };
    const working = await run("working");
    expect(working.responses.map(([status]) => status)).toEqual([200, 200, 400]);
    expect(await run("broken")).toEqual(working);
    expect(await run("absent")).toEqual(working);
  });
});
