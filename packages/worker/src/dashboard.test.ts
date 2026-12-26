import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "./types.js";
import { dashboardRoute, guessTzOffset } from "./dashboard.js";
import { OPEN_CLUB_CODE } from "./open-club.js";
import { RANK_CACHE_MIN_AGE_MS, rankRoutes } from "./routes/rankings.js";

function testEnv(): Env {
  const KV = {
    async get() {
      return null;
    },
    async put() {},
  } as unknown as KVNamespace;
  return { KV };
}

async function dashboardPage(): Promise<string> {
  const response = await dashboardRoute.request("/g/ABCDEF", {}, testEnv());
  return await response.text();
}

function inlineScripts(page: string): string[] {
  return [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
}

/**
 * Deliberately weaker than the page's esc(): quotes survive, so the chip and
 * scoreline tests prove an attribute holds without leaning on quote escaping.
 */
function esc(s: string): string {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

type ChipApi = {
  projectChipHTML: (project: unknown) => string;
  projectsHTML: (row: unknown) => string;
  projectIconSrc: (url: string) => string;
  safeProjectUrl: (url: unknown) => string;
};

/**
 * Lift the project helpers out of the inline script and run them here, so the
 * escaping rules are exercised rather than eyeballed.
 */
function loadChipHelpers(script: string): ChipApi {
  const start = script.indexOf("var MAX_PROJECTS");
  const end = script.indexOf("function activeBadgeHTML");
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const source = script.slice(start, end);
  return new Function(
    "esc",
    source + "\nreturn { projectChipHTML: projectChipHTML, projectsHTML: projectsHTML, projectIconSrc: projectIconSrc, safeProjectUrl: safeProjectUrl };",
  )(esc) as ChipApi;
}

let cachedApi: ChipApi | null = null;
async function chipHelpers(): Promise<ChipApi> {
  if (!cachedApi) cachedApi = loadChipHelpers(inlineScripts(await dashboardPage()).join("\n"));
  return cachedApi;
}

type ScoreApi = {
  weekWinnersHTML: (days: unknown) => string;
  activeSplitHTML: (rows: unknown, now: number) => string;
};

/**
 * The same trick as the chip helpers, for the two lines above the table: run
 * the builders here so the scoreline is asserted rather than eyeballed.
 */
function loadScoreHelpers(script: string): ScoreApi {
  const start = script.indexOf("var AGENT_ORDER");
  const end = script.indexOf('document.querySelectorAll(".periods');
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return new Function(
    "esc",
    "ACTIVE_THRESHOLD_MS",
    script.slice(start, end) +
      "\nreturn { weekWinnersHTML: weekWinnersHTML, activeSplitHTML: activeSplitHTML };",
  )(esc, 15 * 60 * 1000) as ScoreApi;
}

let cachedScoreApi: ScoreApi | null = null;
async function scoreHelpers(): Promise<ScoreApi> {
  if (!cachedScoreApi) cachedScoreApi = loadScoreHelpers(inlineScripts(await dashboardPage()).join("\n"));
  return cachedScoreApi;
}

/** What a reader actually sees on the line, markup stripped. */
function readable(html: string): string {
  return html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

/** One resolved day, winners derived the way the worker derives them. */
function dayOf(date: string, counts: Array<[string, number]>) {
  const top = Math.max(...counts.map(([, users]) => users));
  return {
    day: date,
    winners: counts.filter(([, users]) => users === top).map(([source]) => source),
    counts: counts.map(([source, users]) => ({ source, users })),
  };
}

/** A member last seen a minute ago, working in `source`. */
function activeRow(source: string, now: number, agoMs = 60_000) {
  return { lastActiveAt: new Date(now - agoMs).toISOString(), lastActiveSource: source, agents: [source] };
}

describe("dashboard inline script", () => {
  it("parses — a stray backslash in the template would corrupt it", async () => {
    for (const script of inlineScripts(await dashboardPage())) {
      expect(() => new Function(script)).not.toThrow();
    }
  });

  it("styles chips without reserving space for members who have none", async () => {
    const page = await dashboardPage();
    expect(page).toContain(".project-line {");
    expect(page).toContain(".project-icon.errored + .project-letter { display: inline-flex; }");
  });
});

/** Enough of an element for the page's own script to write into. */
function fakeElement() {
  const listeners = new Map<string, () => void>();
  return {
    textContent: "",
    innerHTML: "",
    classList: { add() {}, remove() {}, toggle() {} },
    addEventListener: (type: string, fn: () => void) => void listeners.set(type, fn),
    querySelector: () => null,
    querySelectorAll: () => [],
    dispatch(type: string) {
      listeners.get(type)?.call(this);
    },
    click() {
      this.dispatch("click");
    },
  };
}

type Board = {
  text: (id: string) => string;
  html: (id: string) => string;
  click: (id: string) => Promise<void>;
  /** Paths fetched since the last call. */
  fetched: () => string[];
  /** Move the page's clock and let its interval timer fire on the way. */
  advance: (ms: number) => Promise<void>;
  setHidden: (hidden: boolean) => Promise<void>;
};

/** Run a served page's board script against a stub document and network. */
async function openPage(page: string, respond: (path: string) => unknown): Promise<Board> {
  const elements = new Map<string, ReturnType<typeof fakeElement>>();
  const byId = (id: string) => {
    if (!elements.has(id)) elements.set(id, fakeElement());
    return elements.get(id)!;
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const document = Object.assign(fakeElement(), {
    getElementById: byId,
    querySelectorAll: () => [],
    referrer: "",
    hidden: false,
  });
  const fetched: string[] = [];
  const fetch = async (path: string) => {
    fetched.push(path);
    const body = respond(path);
    if (body === undefined) throw new Error("offline");
    return { ok: true, status: 200, json: async () => body };
  };
  let now = Date.now();
  class PageDate extends Date {
    constructor(value?: number | string) {
      super(value ?? now);
    }
    static now() {
      return now;
    }
  }
  const timers: Array<{ fn: () => void; every: number; due: number }> = [];
  const setInterval = (fn: () => void, every: number) => timers.push({ fn, every, due: now + every });
  new Function("document", "fetch", "setInterval", "Date", inlineScripts(page).at(-1)!)(
    document,
    fetch,
    setInterval,
    PageDate,
  );
  await settle();
  return {
    text: (id) => byId(id).textContent,
    html: (id) => byId(id).innerHTML,
    click: async (id) => {
      byId(id).click();
      await settle();
    },
    fetched: () => fetched.splice(0),
    advance: async (ms) => {
      const end = now + ms;
      for (const timer of timers) {
        for (; timer.due <= end; timer.due += timer.every) {
          now = timer.due;
          timer.fn();
          await settle();
        }
      }
      now = end;
    },
    setHidden: async (hidden) => {
      document.hidden = hidden;
      document.dispatch("visibilitychange");
      await settle();
    },
  };
}

/** A board response for the local day containing `now`, one row per cost. */
function rankResponse(costs: number[], now = Date.now()) {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  return {
    group: { name: "Test Club", code: "ABCDEF", memberCount: Math.max(costs.length, 2) },
    period: "daily",
    start: start.toISOString(),
    end: new Date(start.getTime() + 86_400_000).toISOString(),
    rankings: costs.map((costUSD, i) => ({
      rank: i + 1,
      userId: `user${i}`,
      displayName: `Member ${i}`,
      avatar: "",
      totalTokens: 2_400_000,
      nonCacheTokens: 150_000,
      inputTokens: 0,
      outputTokens: 0,
      costUSD,
      chatCount: 3,
      entryCount: 3,
      models: [],
      agents: ["claude"],
      agentBreakdown: [],
    })),
  };
}

const EMPTY_CHART = { range: "24h", start: "2026-01-01T00:00:00.000Z", end: "2026-01-02T00:00:00.000Z", series: [] };

describe("the board on a phone", () => {
  it("keeps the cost column and drops the ones after it", async () => {
    const page = await dashboardPage();
    const phone = page.slice(page.indexOf("@media (max-width: 600px)"), page.indexOf("</style>"));
    expect(phone).toContain("table { min-width: 0; }");
    expect(phone).toContain("th:nth-child(n+4), td:nth-child(n+4) { display: none; }");
  });

  it("carries the token count inside the cost cell, following the cache toggle", async () => {
    const board = await openPage(await dashboardPage(), (path) =>
      path.startsWith("/api/rank/") ? rankResponse([12.5]) : EMPTY_CHART,
    );
    expect(board.html("content")).toContain('<td class="cost">$12.50<span class="cost-tokens">2.4M tok</span></td>');
    await board.click("cache-toggle");
    expect(board.html("content")).toContain('<span class="cost-tokens">150K tok</span>');
  });
});

describe("costs from an outdated price list", () => {
  const show = async (mark: boolean) => {
    const board = await openPage(await dashboardPage(), (path) => {
      if (!path.startsWith("/api/rank/")) return EMPTY_CHART;
      const rank = rankResponse([12.5, 3]);
      return mark ? { ...rank, rankings: rank.rankings.map((r, i) => (i === 1 ? { ...r, mispriced: true } : r)) } : rank;
    });
    return board.html("content");
  };

  it("marks the amount and explains it once, below the table", async () => {
    const content = await show(true);
    expect(content).toContain('<td class="cost">$12.50<span class="cost-tokens">');
    expect(content).toMatch(/\$3\.00<a class="cost-mark" href="#cost-note"[^>]*>\*<\/a><span class="cost-tokens">/);
    expect(content.match(/id="cost-note"/g)).toHaveLength(1);
    expect(content.indexOf('id="cost-note"')).toBeGreaterThan(content.indexOf("</table>"));
    expect(content).toContain("npx ccclub@latest");
  });

  it("adds nothing to a board without any", async () => {
    const content = await show(false);
    expect(content).not.toContain("cost-mark");
    expect(content.endsWith("</tbody></table></div>")).toBe(true);
  });
});

describe("board images", () => {
  async function avatarOf(avatar: string): Promise<string> {
    const board = await openPage(await dashboardPage(), (path) => {
      if (!path.startsWith("/api/rank/")) return EMPTY_CHART;
      const rank = rankResponse([1]);
      rank.rankings[0].avatar = avatar;
      return rank;
    });
    return /<img [^>]*>/.exec(board.html("content"))![0];
  }

  it("load late, at a known size, with the fallback still wired", async () => {
    const { projectChipHTML } = await chipHelpers();
    const chip = projectChipHTML({ name: "x", url: "https://x.dev" });
    for (const [img, size] of [[await avatarOf("https://x.dev/me.png"), 32], [chip, 12]] as const) {
      expect(img).toContain(`width="${size}" height="${size}" loading="lazy" decoding="async"`);
      expect(img).toContain('onerror="this.classList.add(&#39;errored&#39;)"');
    }
  });

  it("asks GitHub for a small avatar and leaves every other address as stored", async () => {
    const cases = [
      ["https://avatars.githubusercontent.com/u/1", "https://avatars.githubusercontent.com/u/1?s=96"],
      ["https://avatars.githubusercontent.com/u/1?s=460&v=4", "https://avatars.githubusercontent.com/u/1?s=96&amp;v=4"],
      ["https://github.com/octocat.png", "https://github.com/octocat.png?size=96"],
      ["https://github.com/octocat/x/raw/main/me.png", "https://github.com/octocat/x/raw/main/me.png"],
      ["https://cdn.example.com/me.png?sig=a%2Fb", "https://cdn.example.com/me.png?sig=a%2Fb"],
      ["https://avatars.githubusercontent.com.example.com/u/1", "https://avatars.githubusercontent.com.example.com/u/1"],
    ];
    for (const [stored, requested] of cases) {
      expect(await avatarOf(stored)).toContain(`<img src="${requested}"`);
    }
  });
});

describe("polling", () => {
  const MINUTE = 60_000;
  const online = (path: string) => (path.startsWith("/api/rank/") ? rankResponse([1]) : EMPTY_CHART);

  it("keeps refreshing a visible tab every five minutes", async () => {
    const board = await openPage(await dashboardPage(), online);
    expect(board.fetched()).toHaveLength(2);
    await board.advance(10 * MINUTE);
    expect(board.fetched()).toHaveLength(4);
  });

  it("asks for nothing while hidden and catches up on return", async () => {
    const board = await openPage(await dashboardPage(), online);
    board.fetched();
    await board.setHidden(true);
    await board.advance(60 * MINUTE);
    expect(board.fetched()).toEqual([]);
    await board.setHidden(false);
    expect(board.fetched()).toHaveLength(2);
  });

  it("does not refetch for a glance at another tab", async () => {
    const board = await openPage(await dashboardPage(), online);
    board.fetched();
    await board.setHidden(true);
    await board.advance(4 * MINUTE);
    await board.setHidden(false);
    expect(board.fetched()).toEqual([]);
  });

  it("keeps the board on screen when a refresh fails", async () => {
    let network = true;
    const board = await openPage(await dashboardPage(), (path) => (network ? online(path) : undefined));
    const shown = board.html("content");
    expect(shown).toContain("Member 0");
    network = false;
    await board.advance(5 * MINUTE);
    expect(board.html("content")).toBe(shown);

    const never = await openPage(await dashboardPage(), () => undefined);
    expect(never.html("content")).toContain("Couldn't load the leaderboard");
  });
});

describe("the board sent with the page", () => {
  const HERE = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const localTz = -new Date().getTimezoneOffset();
  // Far enough away that no calendar day starts at the same instant.
  const ELSEWHERE = localTz >= 0 ? "Pacific/Pago_Pago" : "Asia/Tokyo";
  const HOSTILE = "</script><script>alert(1)</script>";

  /** A group as the ranking API leaves it: records plus its own cache entry. */
  async function rankedGroup(apiPath = `/rank/ABCDEF?period=daily&tz=${localTz}`) {
    const now = new Date().toISOString();
    const values = new Map<string, string>(
      Object.entries({
        "group:ABCDEF": {
          name: "Test Club",
          code: "ABCDEF",
          createdBy: "user0",
          createdAt: now,
          members: [
            { userId: "user0", displayName: HOSTILE, joinedAt: now },
            { userId: "user1", displayName: "Ann", joinedAt: now },
          ],
        },
        "usage:user0": {
          lastSync: now,
          usageSnapshot: { fiveHour: 61, sevenDay: 17, snapshotAt: now },
          blocks: [{
            source: "claude", blockStart: now, blockEnd: now, inputTokens: 100, outputTokens: 50,
            cacheCreationTokens: 0, cacheReadTokens: 0, totalTokens: 150, costUSD: 7.25,
            models: ["claude-sonnet-4"], entryCount: 1, chatCount: 1,
          }],
        },
        public_users: ["user0"],
        "user_groups:user0": ["ABCDEF"],
      }).map(([key, value]) => [key, JSON.stringify(value)]),
    );
    const gets: string[] = [];
    const read = (key: string, type?: string) => {
      gets.push(key);
      const value = values.get(key) ?? null;
      return type === "json" && value != null ? JSON.parse(value) : value;
    };
    const KV = {
      get: async (key: string, type?: string) => read(key, type),
      getWithMetadata: async (key: string, type?: string) => ({ value: read(key, type), metadata: null }),
      put: async (key: string, value: string) => void values.set(key, value),
    } as unknown as KVNamespace;
    const work: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void work.push(p), passThroughOnException() {} } as unknown as ExecutionContext;
    await rankRoutes.request(apiPath, {}, { KV }, ctx);
    await Promise.all(work);
    const cacheKey = [...values.keys()].find((key) => key.startsWith("rank_cache:"))!;
    return {
      values,
      cacheKey,
      /** Rewrite the cached entry in place. */
      editEntry(edit: (entry: { computedAt: number; data: { start: string; end: string } }) => void) {
        const entry = JSON.parse(values.get(cacheKey)!);
        edit(entry);
        values.set(cacheKey, JSON.stringify(entry));
      },
      /** The page as sent to a visitor in `timezone`, and what it read. */
      async visit(timezone: string | undefined, path = "/g/ABCDEF") {
        gets.length = 0;
        const request = new Request(`https://ccclub.dev${path}`);
        if (timezone) Object.defineProperty(request, "cf", { value: { timezone } });
        const response = await dashboardRoute.request(request, undefined, { KV }, ctx);
        const page = await response.text();
        return { page, reads: gets.slice(), status: response.status };
      },
    };
  }

  const rankFetches = (board: Board) => board.fetched().filter((path) => path.startsWith("/api/rank/"));
  const fromApi = (path: string) => (path.startsWith("/api/rank/") ? rankResponse([99]) : EMPTY_CHART);

  it("renders what the ranking API cached, without asking for it again", async () => {
    const group = await rankedGroup();
    const { page, reads } = await group.visit(HERE);
    expect(reads).toEqual([group.cacheKey]);

    const board = await openPage(page, fromApi);
    expect(rankFetches(board)).toEqual([]);
    expect(board.text("title")).toBe("Test Club");
    expect(board.html("content")).toContain("$7.25");

    // Only the first load: the next refresh goes to the API.
    await board.advance(5 * 60_000);
    expect(rankFetches(board)).toHaveLength(1);
    expect(board.html("content")).toContain("$99.00");
  });

  it("follows the API's rule about a newer sync", async () => {
    const group = await rankedGroup();
    const computedAt = Date.now() - RANK_CACHE_MIN_AGE_MS - 5_000;
    group.editEntry((entry) => { entry.computedAt = computedAt; });

    group.values.set("last_sync:ABCDEF", `${computedAt - 1_000}:user0`);
    expect(rankFetches(await openPage((await group.visit(HERE)).page, fromApi))).toEqual([]);

    group.values.set("last_sync:ABCDEF", `${computedAt + 1_000}:user0`);
    const { page, reads } = await group.visit(HERE);
    expect(page).toContain("var inlineRank = null;");
    // One read more than the group record alone, never two.
    expect(reads).toEqual([group.cacheKey, "last_sync:ABCDEF"]);
    expect(page).toContain("<title>Test Club \u2014 ccclub</title>");
    expect(rankFetches(await openPage(page, fromApi))).toHaveLength(1);
  });

  it("adds one read on a miss and none when the time zone is unknown", async () => {
    const group = await rankedGroup();
    group.values.delete(group.cacheKey);
    const miss = await group.visit(HERE);
    expect(miss.reads).toEqual([group.cacheKey, "group:ABCDEF"]);
    expect(miss.page).toContain("var inlineRank = null;");
    expect((await group.visit(undefined)).reads).toEqual(["group:ABCDEF"]);
  });

  it("is not shown in a browser whose day starts elsewhere", async () => {
    const offset = guessTzOffset(ELSEWHERE, Date.now());
    const group = await rankedGroup(`/rank/ABCDEF?period=daily&tz=${offset}`);
    const { page } = await group.visit(ELSEWHERE);
    expect(page).not.toContain("var inlineRank = null;");
    const board = await openPage(page, fromApi);
    expect(rankFetches(board)).toHaveLength(1);
    expect(board.html("content")).not.toContain("$7.25");
  });

  it("is not shown when half an hour of offset shares the cache entry", async () => {
    const group = await rankedGroup();
    group.editEntry((entry) => {
      entry.data.start = new Date(Date.parse(entry.data.start) + 30 * 60_000).toISOString();
    });
    expect(rankFetches(await openPage((await group.visit(HERE)).page, fromApi))).toHaveLength(1);
  });

  it("never carries a day that is over", async () => {
    const group = await rankedGroup();
    group.editEntry((entry) => { entry.data.end = new Date(Date.now() - 1).toISOString(); });
    expect((await group.visit(HERE)).page).toContain("var inlineRank = null;");
  });

  it("is ignored by a page the browser kept from earlier", async () => {
    const page = (await (await rankedGroup()).visit(HERE)).page;
    const stale = page.replace(/var inlineRank = \{"at":\d+/, `var inlineRank = {"at":${Date.now() - 6 * 60_000}`);
    expect(stale).not.toBe(page);
    expect(rankFetches(await openPage(stale, fromApi))).toHaveLength(1);
  });

  it("cannot close its script, and leaves out what the page never shows", async () => {
    const { page } = await (await rankedGroup()).visit(HERE);
    expect(page).not.toContain(HOSTILE);
    expect(page).not.toContain("usageSnapshot");
    const board = await openPage(page, fromApi);
    expect(board.html("content")).toContain("&lt;/script&gt;");
  });

  it("covers the global board, whose entry is judged by age alone", async () => {
    const group = await rankedGroup(`/rank/global?period=daily&tz=${localTz}`);
    const fresh = await group.visit(HERE, "/g/global");
    expect(fresh.reads.filter((key) => key.startsWith("rank_cache:") || key.startsWith("last_sync:"))).toEqual([group.cacheKey]);
    expect(rankFetches(await openPage(fresh.page, fromApi))).toEqual([]);
    group.editEntry((entry) => { entry.computedAt = Date.now() - 6 * 60_000; });
    expect((await group.visit(HERE, "/g/global")).page).toContain("var inlineRank = null;");
  });

  it("reads offsets from zone names, and nothing from anything else", () => {
    const winter = Date.UTC(2026, 0, 15);
    expect(guessTzOffset("Asia/Shanghai", winter)).toBe(480);
    expect(guessTzOffset("Asia/Kolkata", winter)).toBe(330);
    expect(guessTzOffset("America/New_York", winter)).toBe(-300);
    expect(guessTzOffset("America/New_York", Date.UTC(2026, 6, 15))).toBe(-240);
    expect(guessTzOffset("UTC", winter)).toBe(0);
    for (const bad of [undefined, null, "", "Mars/Base", 8]) expect(guessTzOffset(bad, winter)).toBeNull();
  });
});

describe("project chips", () => {
  it("derives the owner avatar for GitHub projects", async () => {
    const { projectChipHTML } = await chipHelpers();
    const chip = projectChipHTML({ name: "ccclub", url: "https://github.com/mazzzystar/ccclub" });
    expect(chip).toContain('src="https://github.com/mazzzystar.png?size=32"');
    expect(chip).toContain('href="https://github.com/mazzzystar/ccclub"');
    expect(chip).toContain('target="_blank" rel="noopener"');
    expect(chip).toContain('onerror="this.classList.add(&#39;errored&#39;)"');
    expect(chip).toContain('<span class="project-letter">C</span>');
  });

  it("falls back to the site favicon for other https URLs", async () => {
    const { projectChipHTML, projectIconSrc } = await chipHelpers();
    expect(projectIconSrc("https://whispernotes.app/pricing")).toBe(
      "https://icons.duckduckgo.com/ip3/whispernotes.app.ico",
    );
    // github.com without an owner segment has no avatar to borrow.
    expect(projectIconSrc("https://github.com/")).toBe("");
    expect(projectChipHTML({ name: "Whisper Notes", url: "https://whispernotes.app" })).toContain(
      'src="https://icons.duckduckgo.com/ip3/whispernotes.app.ico"',
    );
  });

  it("renders a letter badge and plain text when there is no URL", async () => {
    const { projectChipHTML } = await chipHelpers();
    const chip = projectChipHTML({ name: "notes" });
    expect(chip).toBe('<span class="project-chip"><span class="project-letter">N</span><span class="project-name">notes</span></span>');
    expect(chip).not.toContain("<img");
    expect(chip).not.toContain("href");
  });

  it("drops URLs that are not https", async () => {
    const { projectChipHTML, safeProjectUrl } = await chipHelpers();
    for (const url of ["http://x.dev", "javascript:alert(1)", "//evil.dev", "data:text/html,x", 42, null]) {
      expect(safeProjectUrl(url)).toBe("");
    }
    // The chip degrades to plain text rather than linking something unvetted.
    expect(projectChipHTML({ name: "x", url: "javascript:alert(1)" })).not.toContain("href");
  });

  it("never lets a name or URL escape its attribute", async () => {
    const { projectChipHTML } = await chipHelpers();
    const chip = projectChipHTML({
      name: '"><img src=x onerror=alert(1)>',
      url: 'https://evil.dev/" onmouseover="alert(1)',
    });
    // The name only ever lands in text nodes, so its quotes stay inert.
    expect(chip).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(chip).not.toContain("<img src=x");
    // new URL() percent-encodes the quote before it reaches href/src.
    expect(chip).toContain('href="https://evil.dev/%22%20onmouseover=%22alert(1)"');
    expect(chip).not.toContain('onmouseover="alert(1)"');
  });

  it("shows at most five chips and nothing at all for an empty list", async () => {
    const { projectsHTML } = await chipHelpers();
    const many = Array.from({ length: 8 }, (_, i) => ({ name: `p${i}` }));
    expect((projectsHTML({ projects: many }).match(/project-chip/g) || []).length).toBe(5);
    expect(projectsHTML({ projects: [] })).toBe("");
    expect(projectsHTML({})).toBe("");
  });
});

describe("week winner row", () => {
  it("shows a 20:20 day as a draw, both icons in the slot", async () => {
    const { weekWinnersHTML } = await scoreHelpers();
    const html = weekWinnersHTML([dayOf("2026-08-17", [["claude", 20], ["codex", 20]])]);
    const slot = /<span class="ww-slot today tie"[^>]*>([\s\S]*?)<\/span>/.exec(html);
    expect(slot).not.toBeNull();
    expect(slot![1]).toContain("claude.svg");
    expect(slot![1]).toContain("codex.svg");
    // The counts still live in the tooltip, which is where they belong.
    expect(html).toContain('title="Mon Aug 17 \u00b7 Claude Code 20, Codex 20"');
  });

  it("shrinks the icons rather than overflowing a three-way draw", async () => {
    const { weekWinnersHTML } = await scoreHelpers();
    const html = weekWinnersHTML([dayOf("2026-08-17", [["claude", 1], ["codex", 1], ["grok", 1]])]);
    const slot = /<span class="ww-slot today tie tie-many"[^>]*>([\s\S]*?)<\/span>/.exec(html);
    expect(slot).not.toBeNull();
    expect((slot![1].match(/<img/g) || []).length).toBe(3);
  });

  it("still says nothing about a week nobody coded", async () => {
    const { weekWinnersHTML } = await scoreHelpers();
    expect(weekWinnersHTML([{ day: "2026-08-17", winners: [], counts: [] }])).toBe("");
    expect(weekWinnersHTML([])).toBe("");
  });
});

describe("active split", () => {
  it("says what the scoreline counted", async () => {
    const { activeSplitHTML } = await scoreHelpers();
    const now = Date.now();
    const rows = [
      ...Array.from({ length: 8 }, () => activeRow("claude", now)),
      ...Array.from({ length: 11 }, () => activeRow("codex", now)),
      // Yesterday's member is not part of "active".
      activeRow("codex", now, 60 * 60_000),
    ];
    expect(readable(activeSplitHTML(rows, now))).toBe("Claude 8 : 11 Codex by last activity");
  });

  it("gives the scoreline to any two agents, not only Claude Code and Codex", async () => {
    const { activeSplitHTML } = await scoreHelpers();
    const now = Date.now();
    const rows = [
      ...Array.from({ length: 3 }, () => activeRow("claude", now)),
      ...Array.from({ length: 2 }, () => activeRow("grok", now)),
    ];
    expect(readable(activeSplitHTML(rows, now))).toBe("Claude 3 : 2 Grok by last activity");

    const agyRows = [
      ...Array.from({ length: 2 }, () => activeRow("codex", now)),
      activeRow("antigravity", now),
    ];
    expect(readable(activeSplitHTML(agyRows, now))).toBe("Codex 2 : 1 Antigravity by last activity");
    expect(activeSplitHTML(agyRows, now)).toContain("/agent-icons/antigravity-light.svg");

    // Gemini CLI and Antigravity are separate harnesses, each with its own mark.
    const geminiRows = [
      ...Array.from({ length: 2 }, () => activeRow("gemini", now)),
      activeRow("antigravity", now),
    ];
    expect(readable(activeSplitHTML(geminiRows, now))).toBe("Gemini CLI 2 : 1 Antigravity by last activity");
    expect(activeSplitHTML(geminiRows, now)).toContain("/agent-icons/gemini-light.svg");
  });

  it("keeps a third agent on the line instead of rounding it away", async () => {
    const { activeSplitHTML } = await scoreHelpers();
    const now = Date.now();
    const rows = [
      ...Array.from({ length: 5 }, () => activeRow("claude", now)),
      ...Array.from({ length: 3 }, () => activeRow("codex", now)),
      activeRow("pi", now),
    ];
    expect(readable(activeSplitHTML(rows, now))).toBe("Claude 5 \u00b7 Codex 3 \u00b7 Pi 1 by last activity");
  });

  it("shows nothing when nobody is active", async () => {
    const { activeSplitHTML } = await scoreHelpers();
    const now = Date.now();
    expect(activeSplitHTML([activeRow("claude", now, 60 * 60_000)], now)).toBe("");
  });
});

describe("member-supplied text in the page", () => {
  it("cannot close the global board's JSON-LD script", async () => {
    const hostile = '</script><script>alert(1)</script>';
    const KV = {
      async get(key: string) {
        if (key !== "ssr_global:v1:weekly") return null;
        return {
          memberCount: 1,
          rankings: [{ rank: 1, userId: "aaaaaaaa", displayName: hostile, avatar: "", totalTokens: 1, costUSD: 1, chatCount: 1 }],
        };
      },
      async put() {},
    } as unknown as KVNamespace;

    const page = await (await dashboardRoute.request("/g/global", {}, { KV })).text();

    expect(page).not.toContain(hostile);
    const jsonLd = page.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
    expect(jsonLd).not.toBeNull();
    // Still the same data to anything that parses it.
    expect(JSON.parse(jsonLd![1]).itemListElement[0].name).toBe(hostile);
  });

  it("cannot break out of an avatar's src attribute", async () => {
    const script = inlineScripts(await dashboardPage()).join("\n");
    const slice = (from: string, to: string) => {
      const start = script.indexOf(from);
      const end = script.indexOf(to, start);
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      return script.slice(start, end);
    };
    // The page's real helpers, quote-escaping esc() included.
    const source =
      slice("function esc(s)", "// Activity chart") +
      slice("var MAX_PROJECTS", "function activeBadgeHTML") +
      slice("var AVATAR_COLORS", "var AGENT_ORDER");
    const api = new Function(source + "\nreturn { esc: esc, avatarHTML: avatarHTML };")() as {
      esc: (s: unknown) => string;
      avatarHTML: (userId: string, name: string, avatar: unknown, active: boolean) => string;
    };

    expect(api.esc(`a"b'c<d>&`)).toBe("a&quot;b&#39;c&lt;d&gt;&amp;");

    const hostile = api.avatarHTML("u1", "Mallory", 'https://x.test/a.png" onerror="alert(1)', false);
    // The quote arrives percent-encoded, so the payload stays inside src.
    expect(hostile).toContain('src="https://x.test/a.png%22%20onerror=%22alert(1)"');

    // Not https: the letter badge, never an <img>.
    for (const avatar of ["javascript:alert(1)", "http://x.test/a.png", "x\" onerror=\"alert(1)", 42, null]) {
      expect(api.avatarHTML("u1", "Mallory", avatar, false)).not.toContain("<img");
    }
    expect(api.avatarHTML("u1", "Ann", "https://avatars.githubusercontent.com/u/1?v=4", false))
      .toContain('<img src="https://avatars.githubusercontent.com/u/1?v=4&amp;s=96"');
  });
});

describe("links to members", () => {
  const board = (page: string) => openPage(page, (path) => (path.startsWith("/api/rank/") ? rankResponse([5]) : EMPTY_CHART));

  it("carry the group's code, which is what opens a private profile", async () => {
    const { html } = await board(await dashboardPage());
    expect(html("content")).toContain('<a href="/u/user0?g=ABCDEF" class="name-link">Member 0</a>');
  });

  it("carry none on the global board, where everyone is public", async () => {
    const page = await (await dashboardRoute.request("/g/global", {}, testEnv(), { waitUntil() {} } as unknown as ExecutionContext)).text();
    const { html } = await board(page);
    expect(html("content")).toContain('<a href="/u/user0" class="name-link">Member 0</a>');
  });
});

describe("the open club's board", () => {
  const page = async (code: string) => (await dashboardRoute.request(`/g/${code}`, {}, testEnv())).text();
  const chart = {
    range: "24h",
    start: "2026-01-01T00:00:00.000Z",
    end: "2026-01-02T00:00:00.000Z",
    series: [{ userId: "user0", displayName: "Member 0", avatar: "", totalCost: 5, buckets: [5, 0] }],
  };

  it("names members without linking to them, in the table and under the chart", async () => {
    const respond = (path: string) => (path.startsWith("/api/rank/") ? rankResponse([5]) : chart);
    const open = await openPage(await page(OPEN_CLUB_CODE), respond);
    const other = await openPage(await page("ABCDEF"), respond);
    for (const id of ["content", "chart"]) {
      expect(open.html(id)).toContain("Member 0");
      expect(open.html(id)).not.toContain("/u/");
      expect(other.html(id)).toContain('<a href="/u/user0?g=ABCDEF" class="name-link">Member 0</a>');
    }
  });

  it("says what it is, and no other board does", async () => {
    const note = "open club: a public board anyone can join and see.";
    expect(await page(OPEN_CLUB_CODE)).toContain(note);
    expect(await page("ABCDEF")).not.toContain(note);
    expect(await page("global")).not.toContain(note);
  });
});

describe("the link to a group's 2026", () => {
  afterEach(() => vi.useRealTimers());

  async function visit(path: string, now: string, headers = {}) {
    vi.useFakeTimers({ now: new Date(now), toFake: ["Date"] });
    const reads: string[] = [];
    const group = { name: "Night owls", members: [{ userId: "u0", displayName: "Ann" }] };
    const KV = {
      async get(key: string) {
        reads.push(key);
        return key === "group:ABCDEF" ? group : null;
      },
      async put() {},
    } as unknown as KVNamespace;
    const res = await dashboardRoute.request(path, { headers }, { KV }, { waitUntil() {} } as unknown as ExecutionContext);
    return { page: await res.text(), reads, vary: res.headers.get("Vary") };
  }

  it("follows the table until the end of January, at no extra read", async () => {
    const during = await visit("/g/abcdef", "2027-01-31T23:59:59Z");
    expect(during.page.match(/href="\/g\/ABCDEF\/2026"/g)).toHaveLength(1);
    expect(during.page.indexOf("/g/ABCDEF/2026")).toBeGreaterThan(during.page.indexOf('id="content"'));
    const after = await visit("/g/abcdef", "2027-02-01T00:00:00Z");
    expect(after.page).not.toContain("/2026");
    expect(during.reads).toEqual(after.reads);
  });

  it("is in Chinese for a Chinese reader, on a board that stays English", async () => {
    const { page, vary } = await visit("/g/ABCDEF", "2026-12-26T00:00:00Z", { "Accept-Language": "en-US,en;q=0.9,zh-CN;q=0.8" });
    expect(page).toContain('<p class="recap-link" lang="zh-CN"><a href="/g/ABCDEF/2026">这个群的 2026 \u2192</a></p>');
    expect(page).toContain('<html lang="en">');
    expect(vary).toBe("Accept-Language, Cookie");
    expect((await visit("/g/ABCDEF", "2026-12-26T00:00:00Z")).page).toContain("This group's 2026");
  });

  it("is on no board that has no recap", async () => {
    for (const path of ["/g/global", "/g/NOPE"]) {
      expect((await visit(path, "2026-12-25T00:00:00Z")).page).not.toContain('class="recap-link"');
    }
  });
});

describe("the code in a group page's address", () => {
  it("stays out of the referrer, except on the way to the global board", async () => {
    const response = await dashboardRoute.request("/g/ABCDEF", {}, testEnv());
    expect(response.headers.get("Referrer-Policy")).toBe("strict-origin");
    // The global board reads it to offer a way back to the group.
    expect(await response.text()).toContain('<a href="/g/global" class="global-link" referrerpolicy="same-origin">');
  });
});

describe("activity chart", () => {
  /** Run the page's chart code against a stub DOM and return what it drew. */
  async function drawChart(activity: unknown): Promise<{ html: string; url: string }> {
    const script = inlineScripts(await dashboardPage()).join("\n");
    const start = script.indexOf("// Activity chart");
    const end = script.indexOf("function refresh()");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const element = { innerHTML: "", addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] };
    const chart = { ...element };
    let url = "";
    const fetchStub = async (requested: string) => {
      url = requested;
      return { ok: true, json: async () => activity };
    };
    new Function("document", "fetch", "esc", "memberNameHTML", "IS_GLOBAL", "CODE", "period", script.slice(start, end) + "\nloadChart();")(
      { getElementById: (id: string) => (id === "chart" ? chart : { ...element }) },
      fetchStub,
      esc,
      (handle: string, name: string) => `[${handle}|${name}]`,
      false,
      "ABCDEF",
      "weekly",
    );
    await new Promise((resolve) => setTimeout(resolve));
    return { html: chart.innerHTML, url };
  }

  it("asks for bucketed activity and draws a point per bucket", async () => {
    const buckets = new Array(28).fill(0);
    buckets[0] = 4;
    buckets[27] = 2;
    const { html, url } = await drawChart({
      range: "7d",
      start: "2026-10-08T00:00:00.000Z",
      end: "2026-10-15T00:00:00.000Z",
      series: [{ userId: "user-1", displayName: "One", avatar: "", totalCost: 6, buckets }],
    });

    expect(url).toContain("/api/activity/ABCDEF?buckets=1&range=7d&tz=");
    const path = html.match(/id="chart-path-0" d="([^"]*)"/)![1];
    expect(path.split(" C")).toHaveLength(28);
    // The busiest bucket touches the top of the plot; half of it sits halfway.
    expect(path.startsWith("M10.0,8.0 ")).toBe(true);
    expect(path.endsWith(" 550.0,94.0")).toBe(true);
    expect(html).toContain('[user-1|One] $6.00');
  });
});
