import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "./types.js";
import { dashboardRoute } from "./dashboard.js";
import { guidesRoute } from "./guides.js";
import { inviteRoute } from "./invite.js";
import { userActivityRoute } from "./user-activity.js";
import { OPEN_CLUB_CODE } from "./open-club.js";

const JOINED = "2026-01-01T00:00:00.000Z";

function testEnv(name: string, creator: string): Env {
  const group = {
    name,
    code: "ABCDEF",
    createdBy: "user0",
    createdAt: JOINED,
    members: [{ userId: "user0", displayName: creator, joinedAt: JOINED }],
  };
  const KV = {
    async get(key: string) {
      if (key === "group:ABCDEF") return group;
      // Enough of the creator for their profile to open with the group's code.
      if (key === "slug:ann") return "user0";
      if (key === "user_groups:user0") return ["ABCDEF"];
      return null;
    },
  } as unknown as KVNamespace;
  return { KV };
}

async function invitePage(name = "Test Club", creator = "Ann"): Promise<string> {
  return (await inviteRoute.request("/invite/ABCDEF", {}, testEnv(name, creator))).text();
}

describe("names on pages that get shared", () => {
  it("are escaped once, so an apostrophe reads as one", async () => {
    const page = await invitePage("Ann's club", "Ann O'Neil");
    expect(page).toContain('<div class="group-name">Ann&#39;s club</div>');
    expect(page).toContain("<strong>Ann O&#39;Neil</strong>");
    expect(page).toContain('<div class="member-names">Ann O&#39;Neil</div>');
    expect(page).toContain('content="Ann O&#39;Neil invites you to join Ann&#39;s club"');
    expect(page).not.toContain("&amp;#39;");

    const board = await (await dashboardRoute.request("/g/ABCDEF", {}, testEnv("Ann's club", "Ann"))).text();
    expect(board).toContain("<title>Ann&#39;s club \u2014 ccclub</title>");
    expect(board).not.toContain("&amp;#39;");
  });

  it("are still escaped", async () => {
    const hostile = '"><script>alert(1)</script>';
    const env = testEnv(hostile, hostile);
    expect(await (await inviteRoute.request("/invite/ABCDEF", {}, env)).text()).not.toContain("<script>alert(1)");
    expect(await (await dashboardRoute.request("/g/ABCDEF", {}, env)).text()).not.toContain("<script>alert(1)");
  });
});

describe("the invite page", () => {
  it("says what it is, where the command runs and what joining shares", async () => {
    const page = await invitePage();
    expect(page).toContain("An AI coding usage leaderboard, created by <strong>Ann</strong>");
    expect(page).toContain("Run it on the computer where you code.");
    expect(page).toContain(
      "Shares token counts, estimated cost, model names and activity times. Never prompts, code or file names.",
    );
  });

  it("says when the group is the open club, and only then", async () => {
    const club = { name: "Test Club", code: OPEN_CLUB_CODE, createdBy: "user0", createdAt: JOINED, members: [{ userId: "user0", displayName: "Ann", joinedAt: JOINED }] };
    const KV = { get: async (key: string) => (key === `group:${OPEN_CLUB_CODE}` ? club : null) } as unknown as KVNamespace;
    const page = await (await inviteRoute.request(`/invite/${OPEN_CLUB_CODE}`, {}, { KV })).text();
    expect(page).toContain("open club: a public board anyone can join and see.");
    expect(await invitePage()).not.toContain("open club");
  });

  it("keeps its code out of the next page's referrer", async () => {
    const response = await inviteRoute.request("/invite/ABCDEF", {}, testEnv("Test Club", "Ann"));
    expect(response.headers.get("Referrer-Policy")).toBe("strict-origin");
  });

  it("puts the board ahead of the command on a phone only", async () => {
    const page = await invitePage();
    const phone = page.indexOf("@media (max-width: 600px)");
    expect(phone).toBeGreaterThan(-1);
    expect(page.indexOf(".leaderboard-link { order: -1; }")).toBeGreaterThan(phone);
    expect(page.indexOf('class="leaderboard-link"')).toBeGreaterThan(page.indexOf('id="join-cmd"'));
  });
});

describe("the invite page's link to the group's 2026", () => {
  afterEach(() => vi.useRealTimers());

  it("is the last thing under the command until the end of January", async () => {
    vi.useFakeTimers({ now: new Date("2027-01-31T23:59:59Z"), toFake: ["Date"] });
    const during = await invitePage();
    expect(during.match(/href="\/g\/ABCDEF\/2026"/g)).toHaveLength(1);
    expect(during.indexOf("/g/ABCDEF/2026")).toBeGreaterThan(during.indexOf('class="leaderboard-link"'));
    vi.setSystemTime(new Date("2027-02-01T00:00:00Z"));
    expect(await invitePage()).not.toContain("/2026");
  });

  it("is in Chinese for a Chinese group, on a page that stays English", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-26T00:00:00Z"), toFake: ["Date"] });
    const page = await invitePage("示例小组");
    expect(page).toContain('<p class="recap-link" lang="zh-CN"><a href="/g/ABCDEF/2026">这个群的 2026 →</a></p>');
    expect(page).toContain("Join with one command");
    expect(await invitePage()).toContain("This group's 2026 →");
  });
});

describe("pages whose address is private", () => {
  it("load no analytics script, which would be handed the address", async () => {
    const env = testEnv("Test Club", "Ann");
    const google = /gtag|googletagmanager|google-analytics|dataLayer/;
    const pages = [
      await dashboardRoute.request("/g/ABCDEF", {}, env),
      await inviteRoute.request("/invite/ABCDEF", {}, env),
      await userActivityRoute.request("/u/ann?g=ABCDEF", {}, env),
    ];
    for (const page of pages) {
      expect(page.status).toBe(200);
      expect(await page.text()).not.toMatch(google);
    }
    expect(await (await guidesRoute.request("/guides", {}, env)).text()).toMatch(google);
  });

  it("include an invite that loads nothing from another host", async () => {
    expect(await invitePage()).not.toMatch(/<(img|script|iframe)\b[^>]*\bsrc="(https?:)?\/\//);
  });
});
